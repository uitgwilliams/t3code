#!/usr/bin/env python3
"""Render a concise GitHub job failure summary from Vitest reports and CI logs."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections.abc import Iterator
from pathlib import Path

ANSI_RE = re.compile(r"(?:\x1b|\^\[)\[[0-9;?]*[ -/]*[@-~]")
SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
MD_ESCAPE_RE = re.compile(r"([\\`*_\[\](){}#|+!~=])")
BACKTICK_RUN_RE = re.compile(r"`+")
URL_SCHEME_RE = re.compile(r"(https?)://", re.IGNORECASE)
WWW_AUTOLINK_RE = re.compile(r"(?i)\b(www)\.")
MAX_ITEMS_PER_STEP = 40
MAX_MSG_LEN = 200
MAX_TAIL_LINES = 20
MAX_TAIL_LINE_LEN = 500
MAX_SUMMARY_BYTES = 512 * 1024
GITHUB_SUMMARY_LIMIT = 1024 * 1024 - 1
TRUNCATION_NOTICE = "… (summary truncated to stay within size limit)\n"

# Patterns for structured extraction from step logs.
VP_RUN_HEADER_RE = re.compile(r"^~/([^$\s]+)\$")
VITEST_FAIL_RE = re.compile(
    r"^\s*FAIL\s+(?:(?:\|[^|\n]+\||\S+(?:\s+\([^)]+\))?)\s+)?"
    r"((?:\S+/)?[^\s:]+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s*>\s*(.+?)|\s*\[[^\]]+\])?\s*$"
)
VITEST_ARROW_FILE_RE = re.compile(
    r"^\s*(?:❯|\\u276f)\s+([^\s:()]+?\.(?:[cm]?[jt]sx?|py|rs))(?::(\d+)(?::(\d+))?)?"
)
VITEST_REPORT_PACKAGES = {
    "web-unit": "apps/web",
    "web-browser-1": "apps/web",
    "web-browser-2": "apps/web",
    "test-server": "apps/server",
}
VITEST_RULE = r"(?:[⎯─]|\\u(?:23af|2500)){3,}"
VITEST_SECTION_RE = re.compile(
    rf"^{VITEST_RULE} ([^\n]+) {VITEST_RULE}$",
    re.MULTILINE,
)
VITEST_ORIGIN_RE = re.compile(r'^This error originated in "(.+?)" test file\.', re.MULTILINE)
SAFE_OUTPUT_ESCAPE_RE = re.compile(r"\\x([89a-f][0-9a-f])|\\u([0-9a-f]{4})|\\U([0-9a-f]{8})")
TS_ERROR_COLON_RE = re.compile(
    r"^\s*([^\s:()]+\.(?:[cm]?[jt]sx?)):(\d+):(\d+)\s*-\s*error\s+(TS\d+):\s*(.+)$"
)
TS_ERROR_PAREN_RE = re.compile(
    r"^\s*([^\s:()]+\.(?:[cm]?[jt]sx?))\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$"
)
OXC_LOCATION_RE = re.compile(
    r"^\s*[╭┌]─\[\s*([^\]]+?\.(?:[cm]?[jt]sx?|jsonc?|css|md|ya?ml)):(\d+):(\d+)\s*\]"
)
OXC_DIAG_RE = re.compile(r"^\s*(?:×|\\u00d7)\s+(.+)$")
OXC_WARN_RE = re.compile(r"^\s*(?:!|⚠|\\u26a0)\s+(.+)$")
CARGO_TEST_FAIL_RE = re.compile(r"^test\s+(\S+)\s+\.\.\.\s+FAILED$")
CARGO_FMT_DIFF_RE = re.compile(r"^Diff in (.+?) at line (\d+):")
NODE_TEST_FAIL_RE = re.compile(r"^\s*(?:✖|\\u2716|not ok \d+\s+-)\s+(.+)$")
PY_UNITTEST_FAIL_RE = re.compile(r"^(?:FAIL|ERROR):\s+(.+)$")
KNIP_SECTION_RE = re.compile(
    r"^(Unused files|Unused dependencies|Unused devDependencies|Unlisted dependencies|Unresolved imports|Unused exports|Unused exported types|Duplicate exports|Configuration hints)\s*\(\d+\)$"
)
FILE_PATH_RE = re.compile(
    r"(?:apps|packages|scripts|native|infra|\.github)/[^\s:'\",()[\]]+\.[A-Za-z0-9]+(?::\d+(?::\d+)?)?"
)


def sanitize_text(text: str) -> str:
    return SURROGATE_RE.sub("\ufffd", text)


def collapse_inline(text: str) -> str:
    cleaned = " ".join(sanitize_text(text).split())
    return CONTROL_CHARS_RE.sub("", cleaned)


def escape_md(text: str) -> str:
    s = collapse_inline(text)
    s = MD_ESCAPE_RE.sub(r"\\\1", s)
    s = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    s = URL_SCHEME_RE.sub(r"\1\\://", s)
    s = WWW_AUTOLINK_RE.sub(r"\1\\.", s)
    s = s.replace("@", r"\@")
    return s


def md_code(text: str) -> str:
    s = truncate(text, MAX_TAIL_LINE_LEN)
    if not s:
        return ""
    max_ticks = max((len(m.group(0)) for m in BACKTICK_RUN_RE.finditer(s)), default=0)
    fence = "`" * (max_ticks + 1)
    if s.startswith("`") or s.endswith("`"):
        return f"{fence} {s} {fence}"
    return f"{fence}{s}{fence}"


def md_fenced_block(lines: list[str], info: str = "text") -> list[str]:
    cleaned = [sanitize_text(line[:MAX_TAIL_LINE_LEN]).replace("\r", "").replace("\n", " ") for line in lines]
    max_ticks = max(
        (len(m.group(0)) for line in cleaned for m in BACKTICK_RUN_RE.finditer(line)),
        default=0,
    )
    fence = "`" * max(3, max_ticks + 1)
    return [f"{fence}{info}", *cleaned, fence]


def strip_ansi(text: str) -> str:
    # Handle both raw ANSI escapes and backslash-escaped unicode from runner-safe-output.py.
    cleaned = ANSI_RE.sub("", sanitize_text(text))
    if "\r" in cleaned:
        cleaned = cleaned.split("\r")[-1]
    return cleaned


def truncate(text: str, limit: int = MAX_MSG_LEN) -> str:
    compact = collapse_inline(text)
    if len(compact) <= limit:
        return compact
    return compact[: limit - 1].rstrip() + "…"


def to_relpath(raw_path: str, workspace: Path | None) -> str:
    cleaned = raw_path.strip()
    if workspace is not None:
        ws_str = str(workspace.resolve())
        if cleaned.startswith(ws_str + "/"):
            return cleaned[len(ws_str) + 1 :]
        if cleaned.startswith(str(workspace) + "/"):
            return cleaned[len(str(workspace)) + 1 :]
    return cleaned


def qualify_pkg_path(raw_path: str, pkg_dir: str | None, workspace: Path | None) -> str:
    if raw_path.startswith(("/", "apps/", "packages/", "scripts/", "native/", "infra/", ".github/")):
        return raw_path
    if workspace is not None and workspace.is_dir():
        if pkg_dir and (workspace / pkg_dir / raw_path).exists():
            return f"{pkg_dir}/{raw_path}"
        matches: list[str] = []
        for parent in ("apps", "packages", "infra"):
            parent_dir = workspace / parent
            if not parent_dir.is_dir():
                continue
            for child in sorted(parent_dir.iterdir()):
                if child.is_dir() and (child / raw_path).exists():
                    matches.append(f"{parent}/{child.name}/{raw_path}")
        if (workspace / "scripts" / raw_path).exists():
            matches.append(f"scripts/{raw_path}")
        if len(matches) == 1:
            return matches[0]
        if (workspace / raw_path).exists():
            return raw_path
    if pkg_dir:
        return f"{pkg_dir}/{raw_path}"
    return raw_path


def dedupe_preserve(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def vitest_path(path: str, pkg_dir: str, workspace: Path | None) -> str:
    return qualify_pkg_path(to_relpath(path, workspace).removeprefix("./"), pkg_dir, None)


def vitest_item(path: str, name: str = "", message: str = "") -> str:
    details = escape_md(truncate(": ".join(filter(None, (name, message)))))
    return " — ".join(filter(None, (md_code(path), details)))


def vitest_log_extras(log_text: str) -> Iterator[tuple[str, str | None, str]]:
    def decode_char(match: re.Match[str]) -> str:
        value = int(match.group(1) or match.group(2) or match.group(3), 16)
        return chr(value) if 0x80 <= value <= 0x10FFFF else match.group(0)

    log = "\n".join(strip_ansi(line) for line in log_text.splitlines())
    sections = VITEST_SECTION_RE.split(log)
    in_unhandled = False
    for heading, block in zip(sections[1::2], sections[2::2]):
        block = SAFE_OUTPUT_ESCAPE_RE.sub(decode_char, block)
        if heading.startswith("Failed Suites"):
            in_unhandled = False
            pending = []
            for line in block.splitlines():
                failed = VITEST_FAIL_RE.match(line)
                if failed:
                    pending.append(failed.groups())
                elif pending:
                    for path, describe in pending:
                        yield path, describe or "", line.strip()
                    pending.clear()
            for path, describe in pending:
                yield path, describe or "", ""
        elif heading == "Unhandled Errors":
            in_unhandled = True
        elif heading.startswith(("Failed Tests ", "Async Leaks ")) or heading == "Source Errors":
            in_unhandled = False
        elif in_unhandled:
            origin = VITEST_ORIGIN_RE.search(block)
            arrow = next(filter(None, map(VITEST_ARROW_FILE_RE.match, block.splitlines())), None)
            path = origin.group(1) if origin else arrow.group(1) if arrow else ""
            message = next(iter(block.strip().splitlines()), "")
            yield path, None, ": ".join(filter(None, (heading, message)))


def parse_vitest_report(
    report_path: Path, log_text: str, pkg_dir: str, workspace: Path | None
) -> list[str] | None:
    items: list[str] = []
    reported: set[tuple[str, str]] = set()
    failed_without_details: set[str] = set()
    try:
        files = json.loads(report_path.read_text(encoding="utf-8"))["testResults"]
        if not isinstance(files, list) or not files:
            return None
        for result in files:
            name, status = result["name"], result["status"]
            message, tests = result["message"], result["assertionResults"]
            if not isinstance(name, str) or not name.strip() or not isinstance(status, str):
                return None
            if not isinstance(message, str) or not isinstance(tests, list):
                return None
            path = vitest_path(name, pkg_dir, workspace)

            has_failed_test = False
            for test in tests:
                if not isinstance(test["status"], str):
                    return None
                if test["status"] != "failed":
                    continue
                ancestors, title, messages = test["ancestorTitles"], test["title"], test["failureMessages"]
                if not isinstance(ancestors, list) or not isinstance(messages, list):
                    return None
                name = " > ".join([*ancestors, title])
                error = next(iter(messages[0].splitlines()), "") if messages else ""
                items.append(vitest_item(path, name, error))
                reported.add((path, collapse_inline(" > ".join(ancestors))))
                has_failed_test = True
            if status == "failed":
                if message:
                    items.append(vitest_item(path, message=message))
                    reported.add((path, ""))
                elif not has_failed_test:
                    failed_without_details.add(path)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return None

    reported_files = {path for path, _ in reported}
    extras = []
    for raw_path, describe, message in vitest_log_extras(log_text):
        path = vitest_path(raw_path, pkg_dir, workspace) if raw_path else ""
        if describe is None:
            if path in reported_files:
                continue
        elif (path, collapse_inline(describe)) in reported:
            continue
        else:
            failed_without_details.discard(path)
        extras.append(vitest_item(path, describe or "", message))

    items.extend(md_code(path) for path in sorted(failed_without_details - reported_files))
    items.extend(dedupe_preserve(extras))
    return items


def parse_log_failures(key: str, log_text: str, workspace: Path | None) -> tuple[list[str], list[str]]:
    """Return (structured_items, fallback_tail_lines)."""
    lines = [strip_ansi(line) for line in log_text.splitlines()]
    items: list[str] = []
    seen_identities: set[tuple[str, ...]] = set()
    pkg_dir: str | None = None
    last_oxc_diag: str | None = None
    in_knip_section: str | None = None
    oxfmt_candidates: list[str] = []

    def add_item(identity: tuple[str, ...], display: str) -> None:
        if identity not in seen_identities:
            seen_identities.add(identity)
            items.append(display)

    for line in lines:
        stripped = line.strip()
        if not stripped:
            in_knip_section = None
            continue

        header_match = VP_RUN_HEADER_RE.match(stripped)
        if header_match:
            pkg_dir = header_match.group(1)
            continue

        # Vitest FAIL lines.
        vitest_fail = VITEST_FAIL_RE.match(line)
        if vitest_fail:
            rel = qualify_pkg_path(to_relpath(vitest_fail.group(1), workspace), pkg_dir, workspace)
            test_name = (vitest_fail.group(2) or "").strip()
            entry = f"{md_code(rel)} — {escape_md(truncate(test_name))}" if test_name else md_code(rel)
            add_item(("vitest", rel, collapse_inline(test_name)), entry)
            continue

        # TypeScript / effect-tsgo errors (ignore suggestions/warnings).
        ts_match = TS_ERROR_COLON_RE.match(line) or TS_ERROR_PAREN_RE.match(line)
        if ts_match:
            rel = qualify_pkg_path(to_relpath(ts_match.group(1), workspace), pkg_dir, workspace)
            loc = f"{rel}:{ts_match.group(2)}:{ts_match.group(3)}"
            code = ts_match.group(4)
            msg = ts_match.group(5)
            add_item(
                ("ts", loc, code, collapse_inline(msg)),
                f"{md_code(loc)} — {escape_md(code)}: {escape_md(truncate(msg))}",
            )
            continue

        # Oxlint diagnostics: `× rule: msg` followed by `╭─[file:line:col]` (skip `!` warnings).
        if OXC_WARN_RE.match(line):
            last_oxc_diag = None
            continue

        oxc_diag = OXC_DIAG_RE.match(line)
        if oxc_diag:
            last_oxc_diag = collapse_inline(oxc_diag.group(1))
            continue

        oxc_loc = OXC_LOCATION_RE.match(line)
        if oxc_loc and last_oxc_diag:
            rel = to_relpath(oxc_loc.group(1), workspace)
            loc = f"{rel}:{oxc_loc.group(2)}:{oxc_loc.group(3)}"
            add_item(("oxc", loc, last_oxc_diag), f"{md_code(loc)} — {escape_md(truncate(last_oxc_diag))}")
            last_oxc_diag = None
            continue

        # Oxfmt unformatted files list: file paths immediately preceding `Format issues found`.
        if "Format issues found" in stripped and oxfmt_candidates:
            for candidate in oxfmt_candidates:
                add_item(("oxfmt", candidate), f"{md_code(candidate)} — formatting")
            oxfmt_candidates = []
            continue
        if key in ("lint", "lint-fmt") and re.match(r"^(?:apps|packages|scripts|native|infra|\.github)/\S+\.[A-Za-z0-9]+$", stripped):
            oxfmt_candidates.append(stripped)
            continue

        # Knip sections.
        knip_sec = KNIP_SECTION_RE.match(stripped)
        if knip_sec:
            in_knip_section = knip_sec.group(1)
            continue
        if in_knip_section and not stripped.startswith(("Configuration", "$ ")):
            add_item(
                ("knip", in_knip_section, collapse_inline(stripped)),
                f"{escape_md(in_knip_section)}: {md_code(truncate(stripped))}",
            )
            continue

        # Cargo fmt / cargo test.
        cargo_fmt = CARGO_FMT_DIFF_RE.match(stripped)
        if cargo_fmt:
            rel = to_relpath(cargo_fmt.group(1), workspace)
            add_item(
                ("cargo-fmt", rel, cargo_fmt.group(2)),
                f"{md_code(f'{rel}:{cargo_fmt.group(2)}')} — rustfmt diff",
            )
            continue

        cargo_test = CARGO_TEST_FAIL_RE.match(stripped)
        if cargo_test:
            add_item(("cargo-test", cargo_test.group(1)), f"{md_code(cargo_test.group(1))} — FAILED")
            continue

        # Node --test and Python unittest.
        if key in ("test-release", "test-preview", "test-ci-summary", "test-ci-lanes"):
            node_fail = NODE_TEST_FAIL_RE.match(line)
            if node_fail and not node_fail.group(1).startswith("failing tests"):
                msg = node_fail.group(1)
                add_item(("node-test", collapse_inline(msg)), escape_md(truncate(msg)))
                continue
            py_fail = PY_UNITTEST_FAIL_RE.match(stripped)
            if py_fail:
                msg = py_fail.group(1)
                add_item(("py-test", collapse_inline(msg)), escape_md(truncate(msg)))
                continue

        # Build / Vite / Rolldown / general error lines mentioning a file.
        if any(tok in stripped for tok in ("error during build", "[UNRESOLVED_IMPORT]", "Could not resolve", "ERROR:", "##[error]", "Error:")):
            if "Process completed with exit code" in stripped:
                continue
            # Ignore mock test fixture strings in non-build test logs unless nothing else matched.
            if key.startswith(("test-", "web-")):
                continue
            paths = FILE_PATH_RE.findall(stripped)
            if paths:
                rel_path = to_relpath(paths[0], workspace)
                add_item(
                    ("error", rel_path, collapse_inline(stripped)),
                    f"{md_code(rel_path)} — {escape_md(truncate(stripped))}",
                )
            else:
                add_item(("error", "", collapse_inline(stripped)), escape_md(truncate(stripped)))

    # Secondary check for Vitest `❯ file:line:col` lines if `FAIL` lines weren't captured.
    if not items and key.startswith(("test-", "web-")):
        for line in lines:
            arrow = VITEST_ARROW_FILE_RE.match(line)
            if arrow:
                rel = qualify_pkg_path(to_relpath(arrow.group(1), workspace), pkg_dir, workspace)
                loc = f"{rel}:{arrow.group(2)}" if arrow.group(2) else rel
                add_item(("vitest-arrow", loc), md_code(loc))

    # Secondary check for file paths in build/lint/i18n/graphql logs when no error regex matched.
    if not items:
        found_paths = dedupe_preserve(
            [to_relpath(m, workspace) for line in lines for m in FILE_PATH_RE.findall(line)]
        )
        for path in found_paths[:MAX_ITEMS_PER_STEP]:
            add_item(("path", path), md_code(path))

    tail = [
        line.rstrip()
        for line in lines
        if line.strip() and not line.strip().startswith("##[")
    ][-MAX_TAIL_LINES:]

    return items, tail


def load_failed_steps(reports_dir: Path) -> list[tuple[str, str, int]]:
    steps: list[tuple[str, str, int]] = []
    seen_keys: set[str] = set()
    tsv = reports_dir / "failed-steps.tsv"
    if tsv.is_file():
        for raw in tsv.read_text(encoding="utf-8", errors="replace").splitlines():
            parts = raw.split("\t")
            if len(parts) >= 3:
                key, label = parts[0], parts[1]
                try:
                    code = int(parts[2])
                except ValueError:
                    code = 1
                if key not in seen_keys:
                    seen_keys.add(key)
                    steps.append((key, label, code))

    return steps


def render_summary(job: str, reports_dir: Path, workspace: Path | None) -> str:
    return render_steps(job, reports_dir, workspace, use_vitest=True)


def render_steps(
    job: str, reports_dir: Path, workspace: Path | None, *, use_vitest: bool
) -> str:
    failed_steps = load_failed_steps(reports_dir)
    if not failed_steps:
        return ""

    out = [f"## {escape_md(truncate(job, MAX_TAIL_LINE_LEN))} failure summary\n\n"]
    remaining_bytes = MAX_SUMMARY_BYTES - len((out[0] + TRUNCATION_NOTICE).encode("utf-8"))
    for key, label, exit_code in failed_steps:
        log_path = reports_dir / f"{key}.log"
        has_log = log_path.is_file()
        log_text = log_path.read_text(encoding="utf-8", errors="replace") if has_log else ""
        items = None
        tail: list[str] = []
        if use_vitest and (pkg_dir := VITEST_REPORT_PACKAGES.get(key)):
            items = parse_vitest_report(reports_dir / f"vitest-{key}.json", log_text, pkg_dir, workspace)
        if not items and has_log:
            items, tail = parse_log_failures(key, log_text, workspace)

        step = [f"### {escape_md(truncate(label, MAX_TAIL_LINE_LEN))} (exit {exit_code})", ""]
        if items:
            step.extend(f"- {item}" for item in items[:MAX_ITEMS_PER_STEP])
            if len(items) > MAX_ITEMS_PER_STEP:
                step.append(f"- … and {len(items) - MAX_ITEMS_PER_STEP} more")
        elif tail:
            step.extend(md_fenced_block(tail))
        elif has_log or items is not None:
            step.append("- No failure output captured.")
        else:
            step.append("- Step failed before writing a log.")
        section = sanitize_text("\n".join(step) + "\n\n")
        remaining_bytes -= len(section.encode("utf-8"))
        if remaining_bytes < 0:
            out.append(TRUNCATION_NOTICE)
            break
        out.append(section)

    return "".join(out).rstrip() + "\n"


def warn(message: str) -> None:
    try:
        print(f"failure-summary: {sanitize_text(message)}", file=sys.stderr, flush=True)
    except OSError:
        silence_failed_stream(sys.stderr, sys.__stderr__)


def silence_failed_stream(stream, original_stream) -> None:
    if stream is original_stream:
        # Prevent Python's shutdown flush from repeating a failed buffered write.
        try:
            with open(os.devnull, "wb") as sink:
                os.dup2(sink.fileno(), stream.fileno())
            stream.flush()
        except (OSError, ValueError):
            pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Write GitHub job failure summary.")
    parser.add_argument("--job", required=True, help="Job display name")
    parser.add_argument("--reports-dir", required=True, help="Directory holding step logs")
    parser.add_argument("--workspace", default="", help="Workspace root for relative paths")
    parser.add_argument("--summary", default="", help="Path to $GITHUB_STEP_SUMMARY (stdout if omitted)")
    args = parser.parse_args(argv)

    workspace = Path(args.workspace) if args.workspace else None
    reports_dir = Path(args.reports_dir)
    try:
        markdown = render_summary(args.job, reports_dir, workspace)
    except Exception as exc:
        warn(f"could not render summary ({type(exc).__name__}); using step logs")
        try:
            markdown = render_steps(args.job, reports_dir, workspace, use_vitest=False)
        except Exception as fallback_exc:
            warn(f"could not render step logs ({type(fallback_exc).__name__})")
            return 0
    if not markdown:
        return 0

    if args.summary:
        summary_path = Path(args.summary)
        try:
            summary_path.parent.mkdir(parents=True, exist_ok=True)
            with summary_path.open("ab") as fh:
                size = os.fstat(fh.fileno()).st_size
                prefix = b"\n" if size else b""
                data = prefix + markdown.encode("utf-8")
                if size + len(data) > GITHUB_SUMMARY_LIMIT:
                    data = prefix + TRUNCATION_NOTICE.encode("utf-8")
                if size + len(data) <= GITHUB_SUMMARY_LIMIT:
                    fh.write(data)
        except OSError as exc:
            warn(f"failed to write summary to {summary_path}: {exc}")
    else:
        stdout_encoding = getattr(sys.stdout, "encoding", None) or "utf-8"
        safe_out = markdown.encode(stdout_encoding, errors="replace").decode(
            stdout_encoding, errors="replace"
        )
        try:
            sys.stdout.write(safe_out)
            sys.stdout.flush()
        except OSError as exc:
            warn(f"failed to write summary to stdout: {exc}")
            silence_failed_stream(sys.stdout, sys.__stdout__)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
