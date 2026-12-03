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
SAFE_OUTPUT_ESCAPE_RE = re.compile(r"\\x([89a-f][0-9a-f])|\\u([0-9a-f]{4})|\\U([0-9a-f]{8})")
MAX_ITEMS_PER_STEP = 40
MAX_MSG_LEN = 200
MAX_TAIL_LINES = 20

# Patterns for structured extraction from step logs when no complete Vitest JSON report exists.
VP_RUN_HEADER_RE = re.compile(r"^~/([^$\s]+)\$")
VITEST_FAIL_RE = re.compile(
    r"^\s*FAIL\s+(?:(?:\S+\s+(?:\([^)]+\)\s+)?)?)((?:\S+/)?[^\s:]+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s*> ?(.+)|\s*\[[^\]]+\]\s*|\s*)$"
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
OXC_DIAG_RE = re.compile(r"^\s*(?:×|\\xd7|\\u00d7)\s+(.+)$")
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
    # Strip raw and caret-rendered ANSI escape sequences and progress carriage returns.
    cleaned = ANSI_RE.sub("", sanitize_text(text))
    if "\r" in cleaned:
        cleaned = cleaned.split("\r")[-1]
    return cleaned


def _unescape_safe_output_match(match: re.Match[str]) -> str:
    hex_digits = match.group(1) or match.group(2) or match.group(3)
    codepoint = int(hex_digits, 16)
    if match.group(2) and codepoint < 0x100:
        return match.group(0)
    if match.group(3) and (codepoint < 0x10000 or codepoint > 0x10FFFF):
        return match.group(0)
    if 0xD800 <= codepoint <= 0xDFFF:
        return "\ufffd"
    return chr(codepoint)


def unescape_safe_output(text: str) -> str:
    """Reverse runner-safe-output.py's ascii backslashreplace escaping for non-ASCII chars."""
    return SAFE_OUTPUT_ESCAPE_RE.sub(_unescape_safe_output_match, text)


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


def _exact_identity_text(text: str) -> str:
    # Preserve exact decoded text (whitespace, literal escapes, full length) for dedupe;
    # normalization and truncation are display-only.
    return strip_ansi(text)


def _infer_pkg_dir(file_paths: list[str]) -> str | None:
    prefixes: set[str] = set()
    for path in file_paths:
        if not path or path == "<unknown>" or path.startswith("/"):
            continue
        parts = path.split("/")
        if len(parts) >= 3 and parts[0] in ("apps", "packages", "infra"):
            prefixes.add(f"{parts[0]}/{parts[1]}")
        elif len(parts) >= 2 and parts[0] == "scripts":
            prefixes.add("scripts")
        else:
            return None
    if len(prefixes) == 1:
        return next(iter(prefixes))
    return None


def _parse_optional_int(data: dict, key: str) -> int | None:
    if key not in data:
        return None
    val = data[key]
    if isinstance(val, bool) or not isinstance(val, int) or val < 0:
        raise TypeError(f"Expected non-negative int for {key}")
    return val


def _is_complete_vitest_report(
    *,
    declared_failed_tests: int | None,
    declared_failed_suites: int | None,
    extracted_failed_tests: int,
    accounted_failed_suites: int,
    extracted_items_count: int,
    has_unusable_failures: bool,
    has_unaccounted_describe_suite: bool = False,
) -> bool:
    if extracted_items_count == 0 or has_unusable_failures or has_unaccounted_describe_suite:
        return False
    if declared_failed_tests is None or declared_failed_suites is None:
        return False
    if declared_failed_tests == 0 and declared_failed_suites == 0:
        return False
    if extracted_failed_tests < declared_failed_tests:
        return False
    if accounted_failed_suites < declared_failed_suites:
        return False
    return True


def parse_vitest_json(report_path: Path, workspace: Path | None) -> dict | None:
    try:
        data = json.loads(report_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or "testResults" not in data:
            return None
        test_results = data["testResults"]
        if not isinstance(test_results, list):
            return None

        raw_success = data.get("success")
        if raw_success is not None and not isinstance(raw_success, bool):
            return None

        declared_failed_tests = _parse_optional_int(data, "numFailedTests")
        declared_failed_suites = _parse_optional_int(data, "numFailedTestSuites")
        declared_passed_tests = _parse_optional_int(data, "numPassedTests")

        failures: list[str] = []
        fallback_items: list[str] = []
        item_keys: set[tuple[str, str]] = set()
        known_describe_keys: set[tuple[str, str]] = set()
        describe_keys_in_failed_files: set[tuple[str, str]] = set()
        failed_describe_keys: set[tuple[str, str]] = set()
        known_test_keys: set[tuple[str, str]] = set()
        failed_files: set[str] = set()
        failed_file_keys: set[str] = set()
        fallback_failed_file_keys: set[str] = set()
        reasonless_suite_indices: dict[str, int] = {}
        # Vitest 5 counts each failed file and each failed describe block (including duplicate names)
        # in numFailedTestSuites, without emitting suite IDs on assertionResults.
        accounted_suites_count = 0
        accounted_file_keys: set[str] = set()
        suite_files: list[str] = []
        suite_file_keys: set[str] = set()
        files_with_ancestor_titles: set[str] = set()
        extracted_failed_tests = 0
        has_unusable_failures = False

        for suite in test_results:
            if not isinstance(suite, dict):
                return None
            raw_suite_name = suite.get("name")
            if raw_suite_name is None:
                file_path = "<unknown>"
                suite_has_name = False
            elif isinstance(raw_suite_name, str):
                stripped_name = to_relpath(raw_suite_name, workspace)
                suite_has_name = bool(stripped_name)
                file_path = stripped_name or "<unknown>"
            else:
                return None
            file_key = _exact_identity_text(file_path)
            if suite_has_name:
                suite_files.append(file_path)
                suite_file_keys.add(file_key)

            assertions = suite.get("assertionResults")
            if assertions is None:
                assertions = []
            elif not isinstance(assertions, list):
                return None

            file_accounted = file_key in accounted_file_keys
            suite_has_assertion_fail = False
            for assertion in assertions:
                if not isinstance(assertion, dict):
                    return None

                raw_full_name = assertion.get("fullName")
                raw_title = assertion.get("title")
                raw_ancestors = assertion.get("ancestorTitles")
                if raw_ancestors is None:
                    has_ancestor_titles = False
                    exact_ancestors: list[str] = []
                    raw_ancestors_count = 0
                elif isinstance(raw_ancestors, list) and all(isinstance(a, str) for a in raw_ancestors):
                    has_ancestor_titles = True
                    exact_ancestors = [a for a in raw_ancestors if a.strip()]
                    raw_ancestors_count = len(raw_ancestors)
                else:
                    return None

                exact_full_name = (
                    raw_full_name
                    if isinstance(raw_full_name, str) and raw_full_name.strip()
                    else ""
                )
                exact_title = (
                    raw_title
                    if isinstance(raw_title, str) and raw_title.strip()
                    else ""
                )

                if has_ancestor_titles and exact_title:
                    dedupe_name = " > ".join([*exact_ancestors, exact_title])
                elif exact_full_name:
                    dedupe_name = exact_full_name
                elif exact_ancestors and exact_title:
                    dedupe_name = " > ".join([*exact_ancestors, exact_title])
                elif exact_title:
                    dedupe_name = exact_title
                else:
                    dedupe_name = ""

                if suite_has_name:
                    if has_ancestor_titles:
                        files_with_ancestor_titles.add(file_key)
                    if has_ancestor_titles and exact_ancestors:
                        for depth in range(1, len(exact_ancestors) + 1):
                            describe_key = (
                                file_key,
                                _exact_identity_text(" > ".join(exact_ancestors[:depth])),
                            )
                            known_describe_keys.add(describe_key)
                            if suite.get("status") != "passed":
                                describe_keys_in_failed_files.add(describe_key)
                    if dedupe_name:
                        known_test_keys.add((file_key, _exact_identity_text(dedupe_name)))

                if assertion.get("status") != "failed":
                    continue
                suite_has_assertion_fail = True

                if exact_full_name:
                    name = exact_full_name
                elif exact_ancestors and exact_title:
                    name = " > ".join([*exact_ancestors, exact_title])
                elif exact_title:
                    name = exact_title
                else:
                    name = ""

                raw_messages = assertion.get("failureMessages")
                if raw_messages is None:
                    raw_messages = []
                elif not isinstance(raw_messages, list):
                    return None
                reason = first_meaningful_line(raw_messages)

                has_usable_name = bool(name)
                if not has_usable_name and not reason:
                    has_unusable_failures = True
                    fallback_items.append(f"{md_code(file_path)} — {escape_md('<unnamed>')}")
                    fallback_failed_file_keys.add(file_key)
                    continue

                if not has_usable_name or not suite_has_name:
                    has_unusable_failures = True
                else:
                    extracted_failed_tests += 1
                    if not file_accounted:
                        accounted_suites_count += 1
                        accounted_file_keys.add(file_key)
                        file_accounted = True
                    accounted_suites_count += raw_ancestors_count
                    if has_ancestor_titles and exact_ancestors:
                        for depth in range(1, len(exact_ancestors) + 1):
                            failed_describe_keys.add(
                                (file_key, _exact_identity_text(" > ".join(exact_ancestors[:depth])))
                            )

                display_name = name or "<unnamed>"
                failed_files.add(file_path)
                failed_file_keys.add(file_key)
                entry = f"{md_code(file_path)} — {escape_md(strip_ansi(display_name))}"
                if reason:
                    entry += f" ({md_code(reason)})"
                failures.append(entry)

                if suite_has_name and dedupe_name:
                    item_keys.add((file_key, _exact_identity_text(dedupe_name)))

            if suite.get("status") == "failed":
                raw_suite_msg = suite.get("message", "")
                if raw_suite_msg is None:
                    raw_suite_msg = ""
                elif not isinstance(raw_suite_msg, str):
                    return None
                reason = first_meaningful_line([raw_suite_msg])
                if not suite_has_assertion_fail or reason:
                    suite_label = "suite/hook error" if assertions else "suite failed to load"
                    entry = f"{md_code(file_path)} — {suite_label}"
                    if reason:
                        entry += f" ({md_code(reason)})"
                    if not suite_has_name and not reason:
                        has_unusable_failures = True
                        fallback_items.append(entry)
                        fallback_failed_file_keys.add(file_key)
                    else:
                        failed_files.add(file_path)
                        failed_file_keys.add(file_key)
                        if suite_has_name and assertions and not suite_has_assertion_fail and not reason:
                            reasonless_suite_indices[file_key] = len(failures)
                            has_unusable_failures = True
                        failures.append(entry)
                        if suite_has_name:
                            if not file_accounted:
                                accounted_suites_count += 1
                                accounted_file_keys.add(file_key)
                                file_accounted = True
                            item_keys.add((file_key, ""))
                        else:
                            has_unusable_failures = True

        has_declared_failures = (
            (declared_failed_tests is not None and declared_failed_tests > 0)
            or (declared_failed_suites is not None and declared_failed_suites > 0)
        )
        success = (
            (raw_success if raw_success is not None else True)
            and not has_declared_failures
            and len(failures) == 0
            and len(fallback_items) == 0
        )
        distinct_failed_suites_count = len(accounted_file_keys) + len(failed_describe_keys)
        has_unaccounted_describe_suite = (
            declared_failed_suites is not None
            and distinct_failed_suites_count < declared_failed_suites
            and bool(describe_keys_in_failed_files - failed_describe_keys)
        )
        is_complete = _is_complete_vitest_report(
            declared_failed_tests=declared_failed_tests,
            declared_failed_suites=declared_failed_suites,
            extracted_failed_tests=extracted_failed_tests,
            accounted_failed_suites=accounted_suites_count,
            extracted_items_count=len(failures),
            has_unusable_failures=has_unusable_failures,
            has_unaccounted_describe_suite=has_unaccounted_describe_suite,
        )

        return {
            "success": success,
            "num_failed_tests": declared_failed_tests if declared_failed_tests is not None else 0,
            "num_passed_tests": declared_passed_tests,
            "num_failed_files": len(failed_file_keys),
            "declared_failed_tests": declared_failed_tests,
            "declared_failed_suites": declared_failed_suites,
            "extracted_failed_tests": extracted_failed_tests,
            "accounted_suites_count": accounted_suites_count,
            "distinct_failed_suites_count": distinct_failed_suites_count,
            "has_unaccounted_describe_suite": has_unaccounted_describe_suite,
            "accounted_file_keys": accounted_file_keys,
            "known_describe_keys": known_describe_keys,
            "failed_describe_keys": failed_describe_keys,
            "known_test_keys": known_test_keys,
            "reasonless_suite_indices": reasonless_suite_indices,
            "failed_files": failed_files,
            "failed_file_keys": failed_file_keys,
            "fallback_failed_file_keys": fallback_failed_file_keys,
            "suite_files": suite_files,
            "suite_file_keys": suite_file_keys,
            "files_with_ancestor_titles": files_with_ancestor_titles,
            "item_keys": item_keys,
            "items": failures,
            "fallback_items": fallback_items,
            "is_complete": is_complete,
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


def _parse_log_failure_entries(
    key: str,
    log_text: str,
    workspace: Path | None,
    *,
    default_pkg_dir: str | None = None,
    known_raw_vitest_keys: set[tuple[str, str]] | None = None,
    known_raw_file_keys: set[str] | None = None,
) -> tuple[list[tuple[str, tuple[str, ...], tuple[str, str] | None, str | None]], list[str]]:
    """Return (structured_entries, fallback_tail_lines).

    Each structured entry is (display, exact_identity, vitest_key, file_path).
    """
    is_safe_output = log_text.isascii()
    raw_vitest_keys = known_raw_vitest_keys or set()
    raw_file_keys = known_raw_file_keys or set()
    lines = [strip_ansi(line) for line in log_text.splitlines()]
    entries: list[tuple[str, tuple[str, ...], tuple[str, str] | None, str | None]] = []
    seen_identities: set[tuple[str, ...]] = set()
    pkg_dir: str | None = default_pkg_dir
    last_oxc_diag: str | None = None
    in_knip_section: str | None = None
    oxfmt_candidates: list[str] = []

    def add_entry(
        identity: tuple[str, ...],
        display: str,
        vitest_key: tuple[str, str] | None = None,
        file_path: str | None = None,
    ) -> None:
        if identity not in seen_identities:
            seen_identities.add(identity)
            entries.append((display, identity, vitest_key, file_path))

    for line in lines:
        stripped = line.strip()
        if not stripped:
            in_knip_section = None
            continue

        header_match = VP_RUN_HEADER_RE.match(stripped)
        if header_match:
            pkg_dir = header_match.group(1)
            continue

        # Vitest FAIL lines (used by multi-package `Test` and fallback for partial/crashed shards).
        vitest_fail = VITEST_FAIL_RE.match(line)
        if vitest_fail:
            raw_path_token = vitest_fail.group(1)
            raw_name_token = vitest_fail.group(2) or ""
            raw_rel = qualify_pkg_path(to_relpath(raw_path_token, workspace), pkg_dir, workspace)
            raw_rel_key = _exact_identity_text(raw_rel)
            if is_safe_output and raw_rel_key not in raw_file_keys:
                rel = qualify_pkg_path(
                    to_relpath(unescape_safe_output(raw_path_token), workspace), pkg_dir, workspace
                )
            else:
                rel = raw_rel
            exact_rel = _exact_identity_text(rel)
            raw_name = raw_name_token if raw_name_token.strip() else ""
            raw_name_key = _exact_identity_text(raw_name)
            if is_safe_output and raw_name and (exact_rel, raw_name_key) not in raw_vitest_keys:
                test_name = unescape_safe_output(raw_name_token)
            else:
                test_name = raw_name
            display = f"{md_code(rel)} — {escape_md(truncate(test_name))}" if test_name else md_code(rel)
            exact_name = _exact_identity_text(test_name)
            add_entry(("vitest", exact_rel, exact_name), display, (exact_rel, exact_name), rel)
            continue

        # TypeScript / effect-tsgo errors (ignore suggestions/warnings).
        ts_match = TS_ERROR_COLON_RE.match(line) or TS_ERROR_PAREN_RE.match(line)
        if ts_match:
            rel = qualify_pkg_path(to_relpath(ts_match.group(1), workspace), pkg_dir, workspace)
            loc = f"{rel}:{ts_match.group(2)}:{ts_match.group(3)}"
            code = ts_match.group(4)
            msg = ts_match.group(5)
            add_entry(
                ("ts", _exact_identity_text(loc), code, _exact_identity_text(msg)),
                f"{md_code(loc)} — {escape_md(code)}: {escape_md(truncate(msg))}",
            )
            continue

        # Oxlint diagnostics: `× rule: msg` followed by `╭─[file:line:col]` (skip `!` warnings).
        if OXC_WARN_RE.match(line):
            last_oxc_diag = None
            continue

        oxc_diag = OXC_DIAG_RE.match(line)
        if oxc_diag:
            last_oxc_diag = oxc_diag.group(1)
            continue

        oxc_loc = OXC_LOCATION_RE.match(line)
        if oxc_loc and last_oxc_diag:
            rel = to_relpath(oxc_loc.group(1), workspace)
            loc = f"{rel}:{oxc_loc.group(2)}:{oxc_loc.group(3)}"
            add_entry(
                ("oxc", _exact_identity_text(loc), _exact_identity_text(last_oxc_diag)),
                f"{md_code(loc)} — {escape_md(truncate(last_oxc_diag))}",
            )
            last_oxc_diag = None
            continue

        # Oxfmt unformatted files list: file paths immediately preceding `Format issues found`.
        if "Format issues found" in stripped and oxfmt_candidates:
            for candidate in oxfmt_candidates:
                add_entry(("oxfmt", _exact_identity_text(candidate)), f"{md_code(candidate)} — formatting")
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
            add_entry(
                ("knip", in_knip_section, _exact_identity_text(stripped)),
                f"{escape_md(in_knip_section)}: {md_code(truncate(stripped))}",
            )
            continue

        # Cargo fmt / cargo test.
        cargo_fmt = CARGO_FMT_DIFF_RE.match(stripped)
        if cargo_fmt:
            rel = to_relpath(cargo_fmt.group(1), workspace)
            add_entry(
                ("cargo-fmt", _exact_identity_text(rel), cargo_fmt.group(2)),
                f"{md_code(f'{rel}:{cargo_fmt.group(2)}')} — rustfmt diff",
            )
            continue

        cargo_test = CARGO_TEST_FAIL_RE.match(stripped)
        if cargo_test:
            add_entry(
                ("cargo-test", _exact_identity_text(cargo_test.group(1))),
                f"{md_code(cargo_test.group(1))} — FAILED",
            )
            continue

        # Node --test and Python unittest.
        if key in ("test-release", "test-preview"):
            node_fail = NODE_TEST_FAIL_RE.match(line)
            if node_fail and not node_fail.group(1).startswith("failing tests"):
                msg = node_fail.group(1)
                add_entry(("node-test", _exact_identity_text(msg)), escape_md(truncate(msg)))
                continue
            py_fail = PY_UNITTEST_FAIL_RE.match(stripped)
            if py_fail:
                msg = py_fail.group(1)
                add_entry(("py-test", _exact_identity_text(msg)), escape_md(truncate(msg)))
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
                add_entry(
                    ("error", _exact_identity_text(rel_path), _exact_identity_text(stripped)),
                    f"{md_code(rel_path)} — {escape_md(truncate(stripped))}",
                )
            else:
                add_entry(("error", "", _exact_identity_text(stripped)), escape_md(truncate(stripped)))

    # Secondary check for Vitest `❯ file:line:col` lines if `FAIL` lines weren't captured.
    if not entries and key.startswith(("test-", "web-")):
        for line in lines:
            arrow = VITEST_ARROW_FILE_RE.match(line)
            if arrow:
                raw_path_token = arrow.group(1)
                raw_rel = qualify_pkg_path(to_relpath(raw_path_token, workspace), pkg_dir, workspace)
                raw_rel_key = _exact_identity_text(raw_rel)
                if is_safe_output and raw_rel_key not in raw_file_keys:
                    rel = qualify_pkg_path(
                        to_relpath(unescape_safe_output(raw_path_token), workspace), pkg_dir, workspace
                    )
                else:
                    rel = raw_rel
                loc = f"{rel}:{arrow.group(2)}" if arrow.group(2) else rel
                exact_rel = _exact_identity_text(rel)
                vitest_key = (exact_rel, "") if not arrow.group(2) else None
                add_entry(("vitest-arrow", _exact_identity_text(loc)), md_code(loc), vitest_key, rel)

    # Secondary check for file paths in build/lint/i18n/graphql logs when no error regex matched.
    if not entries:
        found_paths = dedupe_preserve(
            [to_relpath(m, workspace) for line in lines for m in FILE_PATH_RE.findall(line)]
        )
        for path in found_paths[:MAX_ITEMS_PER_STEP]:
            exact_path = _exact_identity_text(path)
            vitest_key = (exact_path, "") if ":" not in path else None
            add_entry(("path", exact_path), md_code(path), vitest_key, path.split(":", 1)[0])

    tail = [
        line.rstrip()
        for line in lines
        if line.strip() and not line.strip().startswith("##[")
    ][-MAX_TAIL_LINES:]

    return entries, tail


def parse_log_failures(key: str, log_text: str, workspace: Path | None) -> tuple[list[str], list[str]]:
    """Return (structured_items, fallback_tail_lines)."""
    entries, tail = _parse_log_failure_entries(key, log_text, workspace)
    return [display for display, _, _, _ in entries], tail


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
        if vitest_data and (vitest_data["items"] or vitest_data["fallback_items"]):
            merged_items = list(vitest_data["items"])
            merged_failed_file_keys = set(vitest_data["failed_file_keys"])
            merged_accounted_suites = (
                vitest_data["distinct_failed_suites_count"]
                if vitest_data["has_unaccounted_describe_suite"]
                else vitest_data["accounted_suites_count"]
            )
            merged_accounted_file_keys = set(vitest_data["accounted_file_keys"])
            merged_accounted_describes = set(vitest_data["failed_describe_keys"])
            reasonless_suite_indices = vitest_data["reasonless_suite_indices"]
            suppressed_indices: set[int] = set()
            added_log_test_failures = 0
            log_entries: list[tuple[str, tuple[str, ...], tuple[str, str] | None, str | None]] = []
            log_tail: list[str] = []

            log_path = reports_dir / f"{key}.log"
            if log_path.is_file():
                log_text = log_path.read_text(encoding="utf-8", errors="replace")
                default_pkg_dir = _infer_pkg_dir(vitest_data["suite_files"])
                known_raw_vitest_keys = (
                    vitest_data["item_keys"]
                    | vitest_data["known_test_keys"]
                    | vitest_data["known_describe_keys"]
                )
                log_entries, log_tail = _parse_log_failure_entries(
                    key,
                    log_text,
                    workspace,
                    default_pkg_dir=default_pkg_dir,
                    known_raw_vitest_keys=known_raw_vitest_keys,
                    known_raw_file_keys=vitest_data["suite_file_keys"],
                )
                seen_identities: set[tuple[str, ...]] = set()
                seen_vitest_keys = set(vitest_data["item_keys"])
                for display, identity, vitest_key, file_path in log_entries:
                    if vitest_key is not None:
                        if vitest_key in seen_vitest_keys:
                            continue
                    elif identity in seen_identities:
                        continue

                    if vitest_data["is_complete"]:
                        # Vitest JSON omits describe-level hook errors and can look complete from
                        # failure counts alone; still merge suite/hook errors from the step log.
                        if identity[0] != "vitest" or vitest_key is None:
                            continue
                        file_key, name_key = vitest_key
                        is_complete_suite_or_hook = (
                            name_key == ""
                            or (file_key, name_key) in vitest_data["known_describe_keys"]
                            or (
                                file_key in vitest_data["files_with_ancestor_titles"]
                                and (file_key, name_key) not in vitest_data["known_test_keys"]
                            )
                        )
                        if not is_complete_suite_or_hook:
                            continue
                        seen_identities.add(identity)
                        seen_vitest_keys.add(vitest_key)
                        if file_key not in merged_accounted_file_keys:
                            merged_accounted_file_keys.add(file_key)
                            merged_accounted_suites += 1
                        if name_key:
                            parts = [p for p in name_key.split(" > ") if p.strip()]
                            for depth in range(1, len(parts) + 1):
                                prefix_key = (file_key, " > ".join(parts[:depth]))
                                if prefix_key not in merged_accounted_describes:
                                    merged_accounted_describes.add(prefix_key)
                                    merged_accounted_suites += 1
                            item_text = f"{display} (suite/hook error)"
                        elif file_key in vitest_data["failed_file_keys"]:
                            item_text = f"{display} — suite/hook error"
                        else:
                            item_text = display
                        if file_path:
                            merged_failed_file_keys.add(_exact_identity_text(file_path))
                        merged_items.append(item_text)
                        continue

                    seen_identities.add(identity)
                    item_text = display
                    if vitest_key is not None:
                        seen_vitest_keys.add(vitest_key)
                        file_key, name_key = vitest_key
                        if file_key not in merged_accounted_file_keys:
                            merged_accounted_file_keys.add(file_key)
                            merged_accounted_suites += 1
                        if name_key:
                            all_declared_tests_accounted = (
                                vitest_data["declared_failed_tests"] is not None
                                and (vitest_data["extracted_failed_tests"] + added_log_test_failures)
                                >= vitest_data["declared_failed_tests"]
                            )
                            is_suite_or_hook_error = (
                                (
                                    (file_key, name_key) in vitest_data["known_describe_keys"]
                                    and (
                                        (file_key, name_key) not in vitest_data["known_test_keys"]
                                        or all_declared_tests_accounted
                                    )
                                )
                                or vitest_data["declared_failed_tests"] == 0
                                or (
                                    all_declared_tests_accounted
                                    and vitest_data["declared_failed_suites"] is not None
                                    and merged_accounted_suites < vitest_data["declared_failed_suites"]
                                )
                            )
                            parts = [p for p in name_key.split(" > ") if p.strip()]
                            if is_suite_or_hook_error:
                                for depth in range(1, len(parts) + 1):
                                    prefix_key = (file_key, " > ".join(parts[:depth]))
                                    if prefix_key not in merged_accounted_describes:
                                        merged_accounted_describes.add(prefix_key)
                                        merged_accounted_suites += 1
                                item_text = f"{display} (suite/hook error)"
                                if file_key in reasonless_suite_indices:
                                    suppressed_indices.add(reasonless_suite_indices[file_key])
                            else:
                                added_log_test_failures += 1
                                merged_accounted_suites += max(0, len(parts) - 1)
                    if file_path:
                        merged_failed_file_keys.add(_exact_identity_text(file_path))
                    merged_items.append(item_text)

            if suppressed_indices:
                merged_items = [
                    item for idx, item in enumerate(merged_items) if idx not in suppressed_indices
                ]

            if not merged_items and vitest_data["fallback_items"]:
                merged_items = list(vitest_data["fallback_items"])
                merged_failed_file_keys.update(vitest_data["fallback_failed_file_keys"])

            total_test_failures = vitest_data["extracted_failed_tests"] + added_log_test_failures
            failed_tests_count = max(vitest_data["declared_failed_tests"] or 0, total_test_failures)
            failed_files_count = len(merged_failed_file_keys)
            passed_suffix = (
                f" ({vitest_data['num_passed_tests']} passed)"
                if vitest_data["num_passed_tests"] is not None
                else ""
            )
            out.append(
                f"Failed: **{failed_tests_count}** test(s) across **{failed_files_count}** file(s){passed_suffix}."
            )
            out.append("")
            for item in merged_items[:MAX_ITEMS_PER_STEP]:
                out.append(f"- {item}")
            remaining = len(merged_items) - MAX_ITEMS_PER_STEP
            if remaining > 0:
                out.append(f"- … and {remaining} more")
            out.append("")

            still_short = (
                (
                    vitest_data["declared_failed_tests"] is not None
                    and total_test_failures < vitest_data["declared_failed_tests"]
                )
                or (
                    vitest_data["declared_failed_suites"] is not None
                    and merged_accounted_suites < vitest_data["declared_failed_suites"]
                )
            )
            if not vitest_data["is_complete"] and log_tail and (still_short or not log_entries):
                out.extend(md_fenced_block(log_tail, "text"))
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
        elif vitest_data and (
            (vitest_data["declared_failed_tests"] or 0) > 0
            or (vitest_data["declared_failed_suites"] or 0) > 0
        ):
            failed_tests_count = vitest_data["declared_failed_tests"] or 0
            failed_suites_count = vitest_data["declared_failed_suites"] or 0
            passed_suffix = (
                f" ({vitest_data['num_passed_tests']} passed)"
                if vitest_data["num_passed_tests"] is not None
                else ""
            )
            out.append(
                f"Failed: **{failed_tests_count}** test(s) across **{failed_suites_count}** suite(s){passed_suffix}."
            )
            out.append("")
            out.append("- Report contained no failure details and no log was captured.")
            out.append("")
        else:
            out.append("- Step failed before writing a report or log.")
            out.append("")

    return sanitize_text("\n".join(out).rstrip() + "\n")


def _silence_std_stream(stream: object, real_stream: object) -> None:
    # Redirect the underlying fd to devnull and drain buffered data so Python's shutdown
    # flush does not retry a failed write (e.g. /dev/full) and exit with status 120.
    if stream is not real_stream:
        return
    try:
        fd = stream.fileno()  # type: ignore[attr-defined]
        devnull_fd = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(devnull_fd, fd)
        finally:
            os.close(devnull_fd)
        stream.flush()  # type: ignore[attr-defined]
    except (AttributeError, OSError, ValueError):
        pass


def _warn(message: str) -> None:
    try:
        print(message, file=sys.stderr)
        sys.stderr.flush()
    except OSError:
        _silence_std_stream(sys.stderr, sys.__stderr__)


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
        try:
            summary_path.parent.mkdir(parents=True, exist_ok=True)
            with summary_path.open("a", encoding="utf-8", errors="replace") as fh:
                if summary_path.exists() and summary_path.stat().st_size > 0:
                    fh.write("\n")
                fh.write(markdown)
        except OSError as exc:
            _warn(
                f"failure-summary: failed to write summary to {sanitize_text(str(summary_path))}: {sanitize_text(str(exc))}"
            )
            return 0
    else:
        stdout_encoding = getattr(sys.stdout, "encoding", None) or "utf-8"
        safe_out = markdown.encode(stdout_encoding, errors="replace").decode(
            stdout_encoding, errors="replace"
        )
        try:
            sys.stdout.write(safe_out)
            sys.stdout.flush()
        except OSError as exc:
            _warn(f"failure-summary: failed to write summary to stdout: {sanitize_text(str(exc))}")
            _silence_std_stream(sys.stdout, sys.__stdout__)
            return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
