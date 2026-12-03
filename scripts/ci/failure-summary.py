#!/usr/bin/env python3
"""Render a concise GitHub job failure summary from Vitest JSON reports and step logs."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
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

# Patterns for structured extraction from step logs when no Vitest JSON report exists.
VP_RUN_HEADER_RE = re.compile(r"^~/([^$\s]+)\$")
VITEST_FAIL_RE = re.compile(
    r"^\s*FAIL\s+(?:(?:\S+\s+(?:\([^)]+\)\s+)?)?)((?:\S+/)?[^\s:]+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s*>\s*(.+))?$"
)
VITEST_ARROW_FILE_RE = re.compile(
    r"^\s*(?:❯|\\u276f)\s+([^\s:()]+?\.(?:[cm]?[jt]sx?|py|rs))(?::(\d+)(?::(\d+))?)?"
)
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
    s = collapse_inline(text)
    if not s:
        return ""
    max_ticks = max((len(m.group(0)) for m in BACKTICK_RUN_RE.finditer(s)), default=0)
    fence = "`" * (max_ticks + 1)
    if s.startswith("`") or s.endswith("`"):
        return f"{fence} {s} {fence}"
    return f"{fence}{s}{fence}"


def md_fenced_block(lines: list[str], info: str = "text") -> list[str]:
    cleaned = [sanitize_text(line).replace("\r", "").replace("\n", " ") for line in lines]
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


def first_meaningful_line(messages: list[object]) -> str:
    for msg in messages:
        if msg is None:
            continue
        for raw_line in sanitize_text(str(msg)).splitlines():
            line = strip_ansi(raw_line).strip()
            if line:
                return truncate(line)
    return ""


def _parse_optional_int(data: dict, key: str) -> int:
    if key not in data:
        return 0
    val = data[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise TypeError(f"Expected int for {key}")
    return val


def parse_vitest_json(report_path: Path, workspace: Path | None) -> dict | None:
    try:
        data = json.loads(report_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or "testResults" not in data:
            return None
        test_results = data["testResults"]
        if not isinstance(test_results, list):
            return None

        failures: list[str] = []
        failed_files: set[str] = set()
        for suite in test_results:
            if not isinstance(suite, dict):
                return None
            raw_suite_name = suite.get("name", "<unknown>")
            if raw_suite_name is None:
                raw_suite_name = "<unknown>"
            elif not isinstance(raw_suite_name, str):
                return None
            file_path = to_relpath(raw_suite_name, workspace)

            assertions = suite.get("assertionResults")
            if assertions is None:
                assertions = []
            elif not isinstance(assertions, list):
                return None

            suite_has_assertion_fail = False
            for assertion in assertions:
                if not isinstance(assertion, dict):
                    return None
                if assertion.get("status") != "failed":
                    continue
                suite_has_assertion_fail = True
                failed_files.add(file_path)
                raw_name = assertion.get("fullName")
                if not isinstance(raw_name, str) or not raw_name.strip():
                    raw_name = assertion.get("title")
                name = (
                    raw_name.strip()
                    if isinstance(raw_name, str) and raw_name.strip()
                    else "<unnamed>"
                )
                raw_messages = assertion.get("failureMessages")
                if raw_messages is None:
                    raw_messages = []
                elif not isinstance(raw_messages, list):
                    return None
                reason = first_meaningful_line(raw_messages)
                entry = f"{md_code(file_path)} — {escape_md(strip_ansi(name))}"
                if reason:
                    entry += f" ({md_code(reason)})"
                failures.append(entry)

            if suite.get("status") == "failed" and not suite_has_assertion_fail:
                failed_files.add(file_path)
                raw_suite_msg = suite.get("message", "")
                if raw_suite_msg is None:
                    raw_suite_msg = ""
                elif not isinstance(raw_suite_msg, str):
                    return None
                reason = first_meaningful_line([raw_suite_msg])
                entry = f"{md_code(file_path)} — suite failed to load"
                if reason:
                    entry += f" ({md_code(reason)})"
                failures.append(entry)

        return {
            "success": bool(data.get("success", len(failures) == 0)),
            "num_failed_tests": _parse_optional_int(data, "numFailedTests"),
            "num_passed_tests": _parse_optional_int(data, "numPassedTests"),
            "num_failed_suites": len(failed_files),
            "items": failures,
        }
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError, TypeError):
        return None


def dedupe_preserve(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def parse_log_failures(key: str, log_text: str, workspace: Path | None) -> tuple[list[str], list[str]]:
    """Return (structured_items, fallback_tail_lines)."""
    lines = [strip_ansi(line) for line in log_text.splitlines()]
    items: list[str] = []
    pkg_dir: str | None = None
    last_oxc_diag: str | None = None
    in_knip_section: str | None = None
    oxfmt_candidates: list[str] = []

    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not stripped:
            in_knip_section = None
            continue

        header_match = VP_RUN_HEADER_RE.match(stripped)
        if header_match:
            pkg_dir = header_match.group(1)
            continue

        # Vitest FAIL lines (used by multi-package `Test` and fallback for crashed shards).
        vitest_fail = VITEST_FAIL_RE.match(line)
        if vitest_fail:
            rel = qualify_pkg_path(to_relpath(vitest_fail.group(1), workspace), pkg_dir, workspace)
            test_name = (vitest_fail.group(2) or "").strip()
            entry = f"{md_code(rel)} — {escape_md(truncate(test_name))}" if test_name else md_code(rel)
            items.append(entry)
            continue

        # TypeScript / effect-tsgo errors (ignore suggestions/warnings).
        ts_match = TS_ERROR_COLON_RE.match(line) or TS_ERROR_PAREN_RE.match(line)
        if ts_match:
            rel = qualify_pkg_path(to_relpath(ts_match.group(1), workspace), pkg_dir, workspace)
            loc = f"{rel}:{ts_match.group(2)}:{ts_match.group(3)}"
            items.append(
                f"{md_code(loc)} — {escape_md(ts_match.group(4))}: {escape_md(truncate(ts_match.group(5)))}"
            )
            continue

        # Oxlint diagnostics: `× rule: msg` followed by `╭─[file:line:col]` (skip `!` warnings).
        if OXC_WARN_RE.match(line):
            last_oxc_diag = None
            continue

        oxc_diag = OXC_DIAG_RE.match(line)
        if oxc_diag:
            last_oxc_diag = truncate(oxc_diag.group(1))
            continue

        oxc_loc = OXC_LOCATION_RE.match(line)
        if oxc_loc and last_oxc_diag:
            rel = to_relpath(oxc_loc.group(1), workspace)
            loc = f"{rel}:{oxc_loc.group(2)}:{oxc_loc.group(3)}"
            items.append(f"{md_code(loc)} — {escape_md(last_oxc_diag)}")
            last_oxc_diag = None
            continue

        # Oxfmt unformatted files list: file paths immediately preceding `Format issues found`.
        if "Format issues found" in stripped and oxfmt_candidates:
            for candidate in oxfmt_candidates:
                items.append(f"{md_code(candidate)} — formatting")
            oxfmt_candidates = []
            continue
        if key == "lint" and re.match(r"^(?:apps|packages|scripts|native|infra|\.github)/\S+\.[A-Za-z0-9]+$", stripped):
            oxfmt_candidates.append(stripped)
            continue

        # Knip sections.
        knip_sec = KNIP_SECTION_RE.match(stripped)
        if knip_sec:
            in_knip_section = knip_sec.group(1)
            continue
        if in_knip_section and not stripped.startswith(("Configuration", "$ ")):
            items.append(f"{escape_md(in_knip_section)}: {md_code(truncate(stripped))}")
            continue

        # Cargo fmt / cargo test.
        cargo_fmt = CARGO_FMT_DIFF_RE.match(stripped)
        if cargo_fmt:
            rel = to_relpath(cargo_fmt.group(1), workspace)
            items.append(f"{md_code(f'{rel}:{cargo_fmt.group(2)}')} — rustfmt diff")
            continue

        cargo_test = CARGO_TEST_FAIL_RE.match(stripped)
        if cargo_test:
            items.append(f"{md_code(cargo_test.group(1))} — FAILED")
            continue

        # Node --test and Python unittest.
        if key in ("test-release", "test-preview"):
            node_fail = NODE_TEST_FAIL_RE.match(line)
            if node_fail and not node_fail.group(1).startswith("failing tests"):
                items.append(escape_md(truncate(node_fail.group(1))))
                continue
            py_fail = PY_UNITTEST_FAIL_RE.match(stripped)
            if py_fail:
                items.append(escape_md(truncate(py_fail.group(1))))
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
                items.append(f"{md_code(to_relpath(paths[0], workspace))} — {escape_md(truncate(stripped))}")
            else:
                items.append(escape_md(truncate(stripped)))

    # Secondary check for Vitest `❯ file:line:col` lines if `FAIL` lines weren't captured.
    if not items and key.startswith(("test-", "web-")):
        for line in lines:
            arrow = VITEST_ARROW_FILE_RE.match(line)
            if arrow:
                rel = to_relpath(arrow.group(1), workspace)
                loc = f"{rel}:{arrow.group(2)}" if arrow.group(2) else rel
                items.append(md_code(loc))

    # Secondary check for file paths in build/lint/i18n/graphql logs when no error regex matched.
    if not items:
        found_paths = dedupe_preserve(
            [to_relpath(m, workspace) for line in lines for m in FILE_PATH_RE.findall(line)]
        )
        for path in found_paths[:MAX_ITEMS_PER_STEP]:
            items.append(md_code(path))

    tail = [
        line.rstrip()
        for line in lines
        if line.strip() and not line.strip().startswith("##[")
    ][-MAX_TAIL_LINES:]

    return dedupe_preserve(items), tail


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

    # Also catch any failing Vitest JSON report even if failed-steps.tsv wasn't written.
    if reports_dir.is_dir():
        for report in sorted(reports_dir.glob("vitest-*.json")):
            key = report.stem.removeprefix("vitest-")
            if key in seen_keys:
                continue
            parsed = parse_vitest_json(report, None)
            if parsed and not parsed["success"]:
                seen_keys.add(key)
                steps.append((key, key, 1))

    return steps


def render_summary(job: str, reports_dir: Path, workspace: Path | None) -> str:
    failed_steps = load_failed_steps(reports_dir)
    if not failed_steps:
        return ""

    out: list[str] = [f"## {escape_md(job)} failure summary", ""]
    for key, label, exit_code in failed_steps:
        out.append(f"### {escape_md(label)} (exit {exit_code})")
        out.append("")

        json_report = reports_dir / f"vitest-{key}.json"
        vitest_data = parse_vitest_json(json_report, workspace) if json_report.is_file() else None
        if vitest_data and vitest_data["items"]:
            failed_count = vitest_data["num_failed_tests"] or len(vitest_data["items"])
            out.append(
                f"Failed: **{failed_count}** test(s) across **{vitest_data['num_failed_suites']}** file(s) "
                f"({vitest_data['num_passed_tests']} passed)."
            )
            out.append("")
            for item in vitest_data["items"][:MAX_ITEMS_PER_STEP]:
                out.append(f"- {item}")
            remaining = len(vitest_data["items"]) - MAX_ITEMS_PER_STEP
            if remaining > 0:
                out.append(f"- … and {remaining} more")
            out.append("")
            continue

        log_path = reports_dir / f"{key}.log"
        if log_path.is_file():
            log_text = log_path.read_text(encoding="utf-8", errors="replace")
            items, tail = parse_log_failures(key, log_text, workspace)
            if items:
                for item in items[:MAX_ITEMS_PER_STEP]:
                    out.append(f"- {item}")
                remaining = len(items) - MAX_ITEMS_PER_STEP
                if remaining > 0:
                    out.append(f"- … and {remaining} more")
                out.append("")
            elif tail:
                out.extend(md_fenced_block(tail, "text"))
                out.append("")
            else:
                out.append("- No failure output captured.")
                out.append("")
        else:
            out.append("- Step failed before writing a report or log.")
            out.append("")

    return sanitize_text("\n".join(out).rstrip() + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Write GitHub job failure summary.")
    parser.add_argument("--job", required=True, help="Job display name")
    parser.add_argument("--reports-dir", required=True, help="Directory holding step logs and JSON reports")
    parser.add_argument("--workspace", default="", help="Workspace root for relative paths")
    parser.add_argument("--summary", default="", help="Path to $GITHUB_STEP_SUMMARY (stdout if omitted)")
    args = parser.parse_args(argv)

    workspace = Path(args.workspace) if args.workspace else None
    markdown = sanitize_text(render_summary(args.job, Path(args.reports_dir), workspace))
    if not markdown:
        return 0

    if args.summary:
        summary_path = Path(args.summary)
        summary_path.parent.mkdir(parents=True, exist_ok=True)
        with summary_path.open("a", encoding="utf-8", errors="replace") as fh:
            if summary_path.exists() and summary_path.stat().st_size > 0:
                fh.write("\n")
            fh.write(markdown)
    else:
        stdout_encoding = getattr(sys.stdout, "encoding", None) or "utf-8"
        safe_out = markdown.encode(stdout_encoding, errors="replace").decode(
            stdout_encoding, errors="replace"
        )
        sys.stdout.write(safe_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
