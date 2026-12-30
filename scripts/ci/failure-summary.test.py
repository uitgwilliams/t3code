#!/usr/bin/env python3
"""Unit tests for scripts/ci/failure-summary.py and scripts/ci/run-step.sh."""

from __future__ import annotations

import contextlib
import errno
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
SUMMARY_SCRIPT = SCRIPT_DIR / "failure-summary.py"
RUN_STEP_SCRIPT = SCRIPT_DIR / "run-step.sh"
# Captured through run-step.sh --safe-output with the workflow's three reporters.
VITEST_FIXTURES = SCRIPT_DIR / "fixtures" / "vitest-5.1.1"


def load_summary_module():
    spec = importlib.util.spec_from_file_location("failure_summary", SUMMARY_SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


summary = load_summary_module()


class FailureSummaryTests(unittest.TestCase):
    def test_passing_run_writes_no_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "web-unit.log").write_text("all tests passed\n", encoding="utf-8")
            self.assertEqual(summary.render_summary("Check", reports, None), "")

    def test_multi_package_vitest_log_qualifies_package_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text("test-packages\tTest\t1\n", encoding="utf-8")
            (reports / "test-packages.log").write_text(
                "\n".join(
                    [
                        "~/apps/mobile$ vp test run --project unit --project react",
                        "\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[42m unit \x1b[49m\x1b[39m src/state/thread-task-permissions.test.ts > mobile task permissions > blocks submission",
                    ]
                ),
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, Path("/work/t3code"))
            self.assertIn(
                "`apps/mobile/src/state/thread-task-permissions.test.ts` — mobile task permissions &gt; blocks submission",
                md,
            )

    def test_typecheck_ignores_suggestions_and_reports_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text("typecheck\tTypecheck\t1\n", encoding="utf-8")
            (reports / "typecheck.log").write_text(
                "\n".join(
                    [
                        "~/scripts$ effect-tsgo tsrs --noEmit",
                        "update-release-package-versions.ts:17:69 - suggestion TS377141: Add brand.",
                        "sign-macos.ts:11:5 - error TS2322: Type 'number' is not assignable to type 'string'.",
                        "Found 1 error in sign-macos.ts:11",
                    ]
                ),
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, Path("/work/t3code"))
            self.assertIn("`scripts/sign-macos.ts:11:5` — TS2322:", md)
            self.assertNotIn("TS377141", md)

    def test_lint_parses_oxlint_and_oxfmt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text("lint\tCheck\t1\n", encoding="utf-8")
            (reports / "lint.log").write_text(
                "\n".join(
                    [
                        "apps/web/src/Foo.tsx",
                        "Format issues found in above 1 files.",
                        "  ! eslint(no-console): Warning only.",
                        "   ╭─[apps/web/src/WarnOnly.tsx:10:1]",
                        "  × eslint(no-unused-vars): Variable 'x' is declared but never used.",
                        "   ╭─[apps/web/src/Bar.tsx:42:7]",
                    ]
                ),
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, Path("/work/t3code"))
            self.assertIn("`apps/web/src/Foo.tsx` — formatting", md)
            self.assertIn("`apps/web/src/Bar.tsx:42:7` — eslint\\(no-unused-vars\\):", md)
            self.assertNotIn("WarnOnly.tsx", md)

    def test_lint_fmt_and_python_unittest_keys_parse_failures(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text(
                "lint-fmt\tCheck formatting\t1\ntest-ci-lanes\tTest CI parallel lanes\t1\n",
                encoding="utf-8",
            )
            (reports / "lint-fmt.log").write_text(
                "apps/web/src/Unformatted.tsx\nFormat issues found in above 1 files.\n",
                encoding="utf-8",
            )
            (reports / "test-ci-lanes.log").write_text(
                "FAIL: test_timeout (run-lanes.RunLanesTests)\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, Path("/work/t3code"))
            self.assertIn("`apps/web/src/Unformatted.tsx` — formatting", md)
            self.assertIn("test\\_timeout \\(run-lanes.RunLanesTests\\)", md)

    def test_parallel_vitest_log_resolves_workspace_owner_despite_interleaving(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = root / "ws"
            (ws / "apps/mobile/src/state").mkdir(parents=True)
            (ws / "apps/mobile/src/state/foo.test.ts").write_text("", encoding="utf-8")
            (ws / "packages/other").mkdir(parents=True)
            reports = root / "reports"
            reports.mkdir()
            (reports / "failed-steps.tsv").write_text("test-packages\tTest\t1\n", encoding="utf-8")
            (reports / "test-packages.log").write_text(
                "\n".join(
                    [
                        "~/apps/mobile$ vp test run",
                        "~/packages/other$ vp test run",
                        " FAIL  unit  src/state/foo.test.ts > suite > case",
                    ]
                ),
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, ws)
            self.assertIn("`apps/mobile/src/state/foo.test.ts` — suite &gt; case", md)
            self.assertNotIn("packages/other/src/state/foo.test.ts", md)

    def test_knip_and_build_and_crash_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text(
                "knip\tCheck unused code\t1\n"
                "build-desktop\tBuild desktop pipeline\t1\n"
                "lint\tCheck\t134\n"
                "missing-log\tMissing log step\t1\n",
                encoding="utf-8",
            )
            (reports / "knip.log").write_text(
                "Unused files (1)\nscripts/unused-helper.ts\n", encoding="utf-8"
            )
            (reports / "build-desktop.log").write_text(
                "error during build:\nCould not resolve './missing' in apps/desktop/src/main.ts\n",
                encoding="utf-8",
            )
            (reports / "lint.log").write_text(
                "error: Linting could not start\nLinting failed before analysis started\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, Path("/work/t3code"))
            self.assertIn("Unused files: `scripts/unused-helper.ts`", md)
            self.assertIn("`apps/desktop/src/main.ts`", md)
            self.assertIn("Linting failed before analysis started", md)
            self.assertIn("- Step failed before writing a log.", md)

    def test_run_step_records_failure_preserves_exit_code_and_sanitizes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ, CI_REPORTS_DIR=tmp)

            ok = subprocess.run(
                ["bash", str(RUN_STEP_SCRIPT), "ok-step", "Passing step", "python3", "-c", "print('hi')"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok.returncode, 0)
            self.assertFalse((Path(tmp) / "failed-steps.tsv").exists())

            fail = subprocess.run(
                [
                    "bash",
                    str(RUN_STEP_SCRIPT),
                    "--safe-output",
                    "bad-step",
                    "Failing step",
                    "python3",
                    "-c",
                    "import sys; sys.stdout.write('boom \\U0001f680\\n'); sys.exit(7)",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(fail.returncode, 7)
            tsv = (Path(tmp) / "failed-steps.tsv").read_text(encoding="utf-8")
            self.assertEqual(tsv, "bad-step\tFailing step\t7\n")
            log_text = (Path(tmp) / "bad-step.log").read_text(encoding="utf-8")
            self.assertIn(r"boom \U0001f680", log_text)

    def test_markdown_and_html_injection_is_neutralized_and_fences_are_safe(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text(
                "web-unit\tTest [Web](https://evil.test) <b>1</b>\t1\n"
                "tail-step\tTail step\t1\n",
                encoding="utf-8",
            )
            (reports / "web-unit.log").write_text(
                " FAIL  /work/t3code/apps/web/src/evil`file.test.ts > "
                "breaks # Injected Heading [click](https://evil.test) "
                "<img src=x onerror=alert(1)> | col1 | col2 | www.evil.test a@b.test\n",
                encoding="utf-8",
            )
            (reports / "tail-step.log").write_text(
                "first line\n````\n# injected outside fence\n```text\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check <script>", reports, Path("/work/t3code"))
            self.assertIn("## Check &lt;script&gt; failure summary", md)
            self.assertIn(
                "### Test \\[Web\\]\\(https\\://evil.test\\) &lt;b&gt;1&lt;/b&gt; (exit 1)",
                md,
            )
            # No raw HTML tags, markdown links, headings, or table pipes injected into bullets.
            self.assertNotIn("<img", md)
            self.assertNotIn("<script>", md)
            self.assertNotIn("[click](https://evil.test)", md)
            self.assertNotIn("\n# Injected Heading", md)
            self.assertIn("\\# Injected Heading", md)
            self.assertIn("\\| col1 \\| col2 \\|", md)
            self.assertIn("www\\.evil.test", md)
            self.assertIn("a\\@b.test", md)
            # Backticks inside file path and code spans use longer code delimiters.
            self.assertIn("``apps/web/src/evil`file.test.ts``", md)
            self.assertEqual(
                summary.md_code("bad ``inline`` `code` <script>alert(1)</script>"),
                "```bad ``inline`` `code` <script>alert(1)</script>```",
            )
            self.assertEqual(summary.md_code("`wrapped`"), "`` `wrapped` ``")
            # Tail containing 4 backticks uses a 5-backtick outer fence.
            self.assertIn("`````text\nfirst line\n````\n# injected outside fence\n```text\n`````", md)

    def test_lone_surrogate_and_invalid_utf8_do_not_crash_writer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            out_file = reports / "summary.md"
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_bytes(
                b" FAIL  /work/t3code/apps/web/src/surrogate.test.ts > bad \xff byte\n"
            )

            rc = summary.main(
                [
                    "--job",
                    "Check \ud800 lone \udfff surrogate",
                    "--reports-dir",
                    str(reports),
                    "--workspace",
                    "/work/t3code",
                    "--summary",
                    str(out_file),
                ]
            )
            self.assertEqual(rc, 0)
            written = out_file.read_text(encoding="utf-8")
            self.assertIn("## Check \ufffd lone \ufffd surrogate failure summary", written)
            self.assertIn("`apps/web/src/surrogate.test.ts` — bad \ufffd byte", written)

    def test_run_step_propagates_sanitizer_and_tee_failures_without_masking_command(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = root / "bin"
            fake_bin.mkdir()

            # Case 1: command succeeds, sanitizer fails -> must fail with sanitizer status.
            san_reports = root / "san-only"
            fake_python = fake_bin / "python3"
            fake_python.write_text("#!/bin/sh\ncat >/dev/null\nexit 19\n", encoding="utf-8")
            fake_python.chmod(0o755)
            env_san = dict(
                os.environ,
                CI_REPORTS_DIR=str(san_reports),
                PATH=f"{fake_bin}:{os.environ['PATH']}",
            )
            san_only = subprocess.run(
                ["bash", str(RUN_STEP_SCRIPT), "--safe-output", "san-fail", "Sanitizer fail", "true"],
                env=env_san,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(san_only.returncode, 19)
            self.assertEqual(
                (san_reports / "failed-steps.tsv").read_text(encoding="utf-8"),
                "san-fail\tSanitizer fail\t19\n",
            )

            # Case 2: command fails with 7 AND sanitizer fails with 19 -> must keep command's 7.
            both_reports = root / "san-both"
            env_both = dict(env_san, CI_REPORTS_DIR=str(both_reports))
            both_fail = subprocess.run(
                [
                    "bash",
                    str(RUN_STEP_SCRIPT),
                    "--safe-output",
                    "both-fail",
                    "Both fail",
                    "sh",
                    "-c",
                    "echo boom; exit 7",
                ],
                env=env_both,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(both_fail.returncode, 7)
            self.assertEqual(
                (both_reports / "failed-steps.tsv").read_text(encoding="utf-8"),
                "both-fail\tBoth fail\t7\n",
            )

            # Case 3: command succeeds, tee fails -> must fail with tee status.
            fake_python.unlink()
            fake_tee = fake_bin / "tee"
            fake_tee.write_text("#!/bin/sh\ncat >/dev/null\nexit 23\n", encoding="utf-8")
            fake_tee.chmod(0o755)
            tee_reports = root / "tee-only"
            env_tee = dict(
                os.environ,
                CI_REPORTS_DIR=str(tee_reports),
                PATH=f"{fake_bin}:{os.environ['PATH']}",
            )
            tee_only = subprocess.run(
                ["bash", str(RUN_STEP_SCRIPT), "tee-fail", "Tee fail", "true"],
                env=env_tee,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(tee_only.returncode, 23)
            self.assertEqual(
                (tee_reports / "failed-steps.tsv").read_text(encoding="utf-8"),
                "tee-fail\tTee fail\t23\n",
            )

            # Case 4: command fails with 7 AND tee fails with 23 -> must keep command's 7.
            tee_both_reports = root / "tee-both"
            env_tee_both = dict(env_tee, CI_REPORTS_DIR=str(tee_both_reports))
            tee_both = subprocess.run(
                [
                    "bash",
                    str(RUN_STEP_SCRIPT),
                    "tee-both",
                    "Tee both",
                    "sh",
                    "-c",
                    "echo boom; exit 7",
                ],
                env=env_tee_both,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(tee_both.returncode, 7)
            self.assertEqual(
                (tee_both_reports / "failed-steps.tsv").read_text(encoding="utf-8"),
                "tee-both\tTee both\t7\n",
            )

    def test_dedupe_uses_untruncated_identity_for_long_titles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            shared_prefix = "suite > " + "a" * 195
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        f" FAIL  /work/t3code/apps/web/src/long.test.ts > {shared_prefix} first case",
                        f" FAIL  /work/t3code/apps/web/src/long.test.ts > {shared_prefix} second case",
                        f" FAIL  /work/t3code/apps/web/src/long.test.ts > {shared_prefix} first case",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, Path("/work/t3code"))
            bullets = [line for line in md.splitlines() if line.startswith("- `apps/web/src/long.test.ts` — ")]
            self.assertEqual(len(bullets), 2)
            for bullet in bullets:
                self.assertTrue(bullet.endswith("…"))

    def test_summary_write_oserror_warns_and_exits_zero(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                " FAIL  /work/t3code/apps/web/src/full.test.ts > disk full case\n",
                encoding="utf-8",
            )

            out_file = reports / "summary.md"
            real_open = Path.open

            def failing_open(path_self: Path, *args, **kwargs):
                if path_self == out_file:
                    raise OSError(errno.ENOSPC, "No space left on device")
                return real_open(path_self, *args, **kwargs)

            err = io.StringIO()
            with (
                mock.patch.object(Path, "open", autospec=True, side_effect=failing_open),
                contextlib.redirect_stderr(err),
            ):
                rc = summary.main(
                    [
                        "--job",
                        "Check",
                        "--reports-dir",
                        str(reports),
                        "--workspace",
                        "/work/t3code",
                        "--summary",
                        str(out_file),
                    ]
                )
            self.assertEqual(rc, 0)
            self.assertIn("failure-summary:", err.getvalue())
            self.assertIn("No space left on device", err.getvalue())

            if Path("/dev/full").exists():
                proc = subprocess.run(
                    [
                        "python3",
                        "-B",
                        str(SUMMARY_SCRIPT),
                        "--job",
                        "Check",
                        "--reports-dir",
                        str(reports),
                        "--workspace",
                        "/work/t3code",
                        "--summary",
                        "/dev/full",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0)
                self.assertIn("failure-summary:", proc.stderr)


class VitestReportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.reports = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.workspace = Path("/work/t3code")
        self.report = self.reports / "vitest-web-unit.json"
        self.log = self.reports / "web-unit.log"
        (self.reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
        self.report.write_bytes((VITEST_FIXTURES / self.report.name).read_bytes())
        self.log.write_bytes((VITEST_FIXTURES / self.log.name).read_bytes())

    def render(self) -> str:
        return summary.render_summary("Check", self.reports, self.workspace)

    def write_report(self, *paths: str, status: str) -> None:
        results = [
            {
                "name": str(self.workspace / "apps/web" / path),
                "status": status,
                "message": "",
                "assertionResults": [{"status": "passed"}],
            }
            for path in paths
        ]
        self.report.write_text(json.dumps({"testResults": results}), encoding="utf-8")

    def test_real_vitest_report_and_log_list_each_failure_once(self) -> None:
        md = self.render()
        bullets = [line for line in md.splitlines() if line.startswith("- ")]
        for file in ("import-failure", "after-all", "nested-hook", "plain-failure", "unhandled"):
            with self.subTest(file=file):
                self.assertEqual(sum(f"{file}.test.ts" in line.split(" — ", 1)[0] for line in bullets), 1)
        self.assertIn(
            "- `apps/web/src/import-failure.test.ts` — Cannot find module",
            md,
        )
        for file, details in (
            ("after-all", "top-level cleanup failed"),
            ("nested-hook", "outer &gt; inner: Error: nested cleanup failed"),
            ("plain-failure", r"outer &gt; inner &gt; reports &lt;unsafe&gt; &amp; \[text\]: AssertionError:"),
            ("unhandled", "Unhandled Rejection: Error: unhandled fixture rejection"),
        ):
            self.assertIn(f"{summary.md_code(f'apps/web/src/{file}.test.ts')} — {details}", md)
        self.assertEqual(len(bullets), 5)
        self.assertNotIn("<unsafe>", md)

    def test_report_works_without_log(self) -> None:
        self.log.unlink()
        md = self.render()
        self.assertIn("top-level cleanup failed", md)
        self.assertIn("src/nested-hook.test.ts", md)
        self.assertIn("AssertionError:", md)
        self.assertNotIn("unhandled fixture rejection", md)

    def test_suite_log_only_fills_missing_describe_paths(self) -> None:
        fixture = json.loads(self.report.read_text(encoding="utf-8"))
        results = fixture["testResults"]
        nested = next(result for result in results if result["name"].endswith("/nested-hook.test.ts"))
        plain = next(result for result in results if result["name"].endswith("/plain-failure.test.ts"))
        failed_test = plain["assertionResults"][0]
        for ancestors, includes_hook in ((["outer", "other"], True), (["outer", "inner"], False)):
            with self.subTest(ancestors=ancestors):
                nested["assertionResults"].append(dict(failed_test, ancestorTitles=ancestors))
                self.report.write_text(json.dumps(fixture), encoding="utf-8")
                self.assertEqual("nested cleanup failed" in self.render(), includes_hook)
                nested["assertionResults"].pop()

    def test_missing_empty_and_malformed_reports_use_log_only(self) -> None:
        self.report.unlink()
        log_only = self.render()
        self.assertIn("src/import-failure.test.ts", log_only)
        self.assertNotIn("Cannot find module", log_only)
        for broken in ("", "{", "{}", '{"testResults":[]}', '{"testResults":[null]}'):
            with self.subTest(broken=broken):
                self.report.write_text(broken, encoding="utf-8")
                self.assertEqual(self.render(), log_only)

    def test_browser_unhandled_errors_are_reported_when_json_passes(self) -> None:
        self.write_report("bsrc/window-error.test.ts", status="passed")
        rule = r"\u23af" * 6
        for heading in ("Error", "Unhandled Error", "Teardown Error", "Coverage Error", "RPC Error"):
            with self.subTest(heading=heading):
                self.log.write_text(
                    f"{rule} Unhandled Errors {rule}\n\n"
                    "Vitest caught 1 unhandled error during the test run.\n\n"
                    f"{rule} {heading} {rule}\n"
                    "Error: browser window error\n"
                    'This error originated in "bsrc/window-error.test.ts" test file.\n',
                    encoding="utf-8",
                )
                self.assertIn(
                    f"- `apps/web/bsrc/window-error.test.ts` — {heading}: Error: browser window error",
                    self.render(),
                )

    def test_passing_report_falls_back_to_log_tail(self) -> None:
        self.write_report("src/passing.test.ts", status="passed")
        self.log.write_text("Process exited before teardown completed\n", encoding="utf-8")
        self.assertIn("```text\nProcess exited before teardown completed\n```", self.render())

    def test_grouped_failed_suites_share_the_error_message(self) -> None:
        self.write_report("src/one.test.ts", "src/two.test.ts", status="failed")
        rule = r"\u23af" * 6
        self.log.write_text(
            f"{rule} Failed Suites 2 {rule}\n\n"
            " FAIL  |unit| src/one.test.ts > first\n"
            " FAIL  |unit| src/two.test.ts > second\n"
            "Error: shared cleanup failed\n",
            encoding="utf-8",
        )
        md = self.render()
        self.assertIn("- `apps/web/src/one.test.ts` — first: Error: shared cleanup failed", md)
        self.assertIn("- `apps/web/src/two.test.ts` — second: Error: shared cleanup failed", md)

    def test_browser_project_label_preserves_failed_suite_details(self) -> None:
        self.write_report("bsrc/nested-hook.test.ts", status="failed")
        rule = r"\u23af" * 6
        self.log.write_text(
            f"{rule} Failed Suites 1 {rule}\n\n"
            " FAIL  |browser (chromium)| bsrc/nested-hook.test.ts > outer > inner\n"
            "Error: browser cleanup failed\n",
            encoding="utf-8",
        )
        self.assertIn(
            "- `apps/web/bsrc/nested-hook.test.ts` — outer &gt; inner: Error: browser cleanup failed",
            self.render(),
        )

    def test_main_recovers_from_unexpected_render_crash(self) -> None:
        stdout, stderr = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(summary, "render_summary", side_effect=RuntimeError),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            result = summary.main(
                ["--job", "Check", "--reports-dir", str(self.reports), "--workspace", str(self.workspace)]
            )
        self.assertEqual(result, 0)
        self.assertIn("using step logs", stderr.getvalue())
        self.assertIn("src/plain-failure.test.ts", stdout.getvalue())
        self.assertNotIn("Cannot find module", stdout.getvalue())

    def test_report_bullets_are_capped_and_existing_summary_stays_under_limit(self) -> None:
        fixture = json.loads(self.report.read_text(encoding="utf-8"))
        failed = next(result for result in fixture["testResults"] if result["message"])
        fixture["testResults"] = [dict(failed, name=f"src/case-{index}.test.ts") for index in range(60)]
        self.report.write_text(json.dumps(fixture), encoding="utf-8")
        self.log.unlink()
        md = self.render()
        self.assertEqual(sum(line.startswith("- ") for line in md.splitlines()), 41)
        self.assertIn("- … and 20 more", md)

        (self.reports / "summary.md").write_bytes(b"x" * (1024 * 1024 - 100))
        destination = self.reports / "summary.md"
        self.assertEqual(
            summary.main(["--job", "Check", "--reports-dir", str(self.reports), "--summary", str(destination)]),
            0,
        )
        self.assertLess(destination.stat().st_size, 1024 * 1024)
        self.assertTrue(destination.read_text(encoding="utf-8").endswith(summary.TRUNCATION_NOTICE))


if __name__ == "__main__":
    unittest.main()
