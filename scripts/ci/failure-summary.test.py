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


def load_summary_module():
    spec = importlib.util.spec_from_file_location("failure_summary", SUMMARY_SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


summary = load_summary_module()


class FailureSummaryTests(unittest.TestCase):
    def test_vitest_json_lists_failed_tests_and_suite_load_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            workspace = Path("/work/t3code")
            report = {
                "success": False,
                "numFailedTests": 1,
                "numFailedTestSuites": 2,
                "numPassedTests": 5008,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/components/files/AttachmentFilePreview.office.browser.test.tsx",
                        "status": "failed",
                        "assertionResults": [
                            {"fullName": "passing test", "status": "passed", "failureMessages": []},
                            {
                                "fullName": "AttachmentFilePreview unlocks protected docx",
                                "status": "failed",
                                "failureMessages": [
                                    "\x1b[31mAssertionError: expected undefined to contain 'ok'\x1b[39m\n    at line 1135"
                                ],
                            },
                        ],
                    },
                    {
                        "name": "/work/t3code/apps/web/src/broken.test.ts",
                        "status": "failed",
                        "message": "SyntaxError: Unexpected token",
                        "assertionResults": [],
                    },
                ],
            }
            (reports / "vitest-web-browser-1.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text(
                "web-browser-1\tTest Web (browser 1/2)\t1\n", encoding="utf-8"
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("## Check failure summary", md)
            self.assertIn("### Test Web \\(browser 1/2\\) (exit 1)", md)
            self.assertIn("Failed: **1** test(s) across **2** file(s) (5008 passed).", md)
            self.assertIn(
                "`apps/web/src/components/files/AttachmentFilePreview.office.browser.test.tsx` — AttachmentFilePreview unlocks protected docx (`AssertionError: expected undefined to contain 'ok'`)",
                md,
            )
            self.assertIn(
                "`apps/web/src/broken.test.ts` — suite failed to load (`SyntaxError: Unexpected token`)",
                md,
            )

    def test_passing_run_writes_no_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "vitest-web-unit.json").write_text(
                json.dumps({"success": True, "numFailedTests": 0, "numPassedTests": 10, "testResults": []}),
                encoding="utf-8",
            )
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
                "lint\tCheck\t134\n",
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
            report = {
                "success": False,
                "numFailedTests": 1,
                "numFailedTestSuites": 1,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/evil`file.test.ts",
                        "status": "failed",
                        "assertionResults": [
                            {
                                "fullName": (
                                    "breaks\n# Injected Heading\n[click](https://evil.test) "
                                    "<img src=x onerror=alert(1)> | col1 | col2 | www.evil.test a@b.test"
                                ),
                                "status": "failed",
                                "failureMessages": [
                                    "bad ``inline`` `code` <script>alert(1)</script>\nsecond line"
                                ],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text(
                "web-unit\tTest [Web](https://evil.test) <b>1</b>\t1\n"
                "tail-step\tTail step\t1\n",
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
            self.assertNotIn("<script>", md.split("``bad", 1)[0])
            self.assertNotIn("[click](https://evil.test)", md)
            self.assertNotIn("\n# Injected Heading", md)
            self.assertIn("\\# Injected Heading", md)
            self.assertIn("\\| col1 \\| col2 \\|", md)
            self.assertIn("www\\.evil.test", md)
            self.assertIn("a\\@b.test", md)
            # Backticks inside file path and failure message use longer code delimiters.
            self.assertIn("``apps/web/src/evil`file.test.ts``", md)
            self.assertIn("(```bad ``inline`` `code` <script>alert(1)</script>```)", md)
            # Tail containing 4 backticks uses a 5-backtick outer fence.
            self.assertIn("`````text\nfirst line\n````\n# injected outside fence\n```text\n`````", md)

    def test_malformed_and_partial_vitest_json_falls_back_to_log(self) -> None:
        bad_payloads: list[bytes] = [
            b'{"success": false, "testResults": [',
            b'{"success": false, "testResults": "\xff\xfe"}',
            json.dumps({"success": False, "testResults": None}).encode("utf-8"),
            json.dumps({"success": False, "testResults": "not-a-list"}).encode("utf-8"),
            json.dumps(
                {
                    "success": False,
                    "testResults": [{"name": "a.test.ts", "assertionResults": 123}],
                }
            ).encode("utf-8"),
            json.dumps(
                {
                    "success": False,
                    "testResults": [
                        {
                            "name": "a.test.ts",
                            "assertionResults": [
                                {"status": "failed", "fullName": "t", "failureMessages": "not-a-list"}
                            ],
                        }
                    ],
                }
            ).encode("utf-8"),
            json.dumps(
                {
                    "success": False,
                    "testResults": [
                        {
                            "name": "a.test.ts",
                            "assertionResults": [
                                {"status": "failed", "ancestorTitles": "not-a-list", "title": "t"}
                            ],
                        }
                    ],
                }
            ).encode("utf-8"),
            json.dumps(
                {
                    "success": False,
                    "numFailedTests": "not-an-int",
                    "testResults": [],
                }
            ).encode("utf-8"),
            json.dumps(
                {
                    "success": False,
                    "numFailedTests": -1,
                    "testResults": [],
                }
            ).encode("utf-8"),
            json.dumps(
                {
                    "success": False,
                    "numFailedTestSuites": -1,
                    "testResults": [],
                }
            ).encode("utf-8"),
        ]
        for idx, payload in enumerate(bad_payloads):
            with self.subTest(idx=idx), tempfile.TemporaryDirectory() as tmp:
                reports = Path(tmp)
                (reports / "vitest-web-unit.json").write_bytes(payload)
                (reports / "failed-steps.tsv").write_text("web-unit\tTest Web\t1\n", encoding="utf-8")
                (reports / "web-unit.log").write_text(
                    " FAIL  apps/web/src/fallback.test.ts > falls back cleanly\n",
                    encoding="utf-8",
                )

                self.assertIsNone(
                    summary.parse_vitest_json(reports / "vitest-web-unit.json", Path("/work/t3code"))
                )
                md = summary.render_summary("Check", reports, Path("/work/t3code"))
                self.assertIn("`apps/web/src/fallback.test.ts` — falls back cleanly", md)

    def test_lone_surrogate_in_vitest_json_does_not_crash_writer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            out_file = reports / "summary.md"
            raw_json = (
                '{"success": false, "numFailedTests": 1, "numFailedTestSuites": 1, "numPassedTests": 0, '
                '"testResults": [{"name": "/work/t3code/apps/web/src/surrogate.test.ts", '
                '"status": "failed", "assertionResults": [{'
                '"fullName": "handles \\ud800 lone surrogate", '
                '"status": "failed", '
                '"failureMessages": ["bad \\udfff char"]'
                "}]}]}"
            )
            (reports / "vitest-web-unit.json").write_text(raw_json, encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web\t1\n", encoding="utf-8")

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
            written = out_file.read_text(encoding="utf-8")
            self.assertIn("handles \ufffd lone surrogate", written)
            self.assertIn("`bad \ufffd char`", written)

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

    def test_vitest_5_nested_describe_complete_report_counts_files_and_skips_log(self) -> None:
        workspace = Path("/work/t3code")

        # Realistic Vitest 5.1.1 JSON: 1 file + 1 describe block => numFailedTestSuites == 2.
        with self.subTest("single_describe_block"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 2,
                "numPassedTestSuites": 0,
                "numFailedTestSuites": 2,
                "numPendingTestSuites": 0,
                "numTotalTests": 2,
                "numPassedTests": 1,
                "numFailedTests": 1,
                "numPendingTests": 0,
                "numTodoTests": 0,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/cart.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["cart"],
                                "fullName": "cart calculates subtotal",
                                "status": "passed",
                                "title": "calculates subtotal",
                                "failureMessages": [],
                            },
                            {
                                "ancestorTitles": ["cart"],
                                "fullName": "cart applies discount",
                                "status": "failed",
                                "title": "applies discount",
                                "failureMessages": ["AssertionError: expected 90 to be 85"],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                " FAIL  apps/web/src/sentinel.test.ts > log fallback must not run\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertTrue(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **1** test(s) across **1** file(s) (1 passed).", md)
            self.assertIn(
                "- `apps/web/src/cart.test.ts` — cart applies discount (`AssertionError: expected 90 to be 85`)",
                md,
            )
            self.assertNotIn("sentinel.test.ts", md)

        # Realistic Vitest 5.1.1 JSON: 1 file + nested describe("outer", describe("inner")) => numFailedTestSuites == 3.
        with self.subTest("nested_describe_blocks"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 3,
                "numPassedTestSuites": 0,
                "numFailedTestSuites": 3,
                "numPendingTestSuites": 0,
                "numTotalTests": 1,
                "numPassedTests": 0,
                "numFailedTests": 1,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/nested.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["outer", "inner"],
                                "fullName": "outer inner fails cleanly",
                                "status": "failed",
                                "title": "fails cleanly",
                                "failureMessages": ["AssertionError: expected 1 to be 2"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                " FAIL  apps/web/src/sentinel.test.ts > log fallback must not run\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertTrue(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **1** test(s) across **1** file(s) (0 passed).", md)
            self.assertNotIn("across **3** file(s)", md)
            self.assertNotIn("sentinel.test.ts", md)

        # Partial nested-describe report missing a second crashed file still triggers log merge.
        with self.subTest("nested_describe_plus_missing_crashed_file"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 4,
                "numFailedTestSuites": 4,  # nested.test.ts + outer + inner + broken.test.ts
                "numFailedTests": 1,
                "numPassedTests": 2,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/nested.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["outer", "inner"],
                                "fullName": "outer inner fails cleanly",
                                "status": "failed",
                                "title": "fails cleanly",
                                "failureMessages": ["AssertionError: expected 1 to be 2"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  apps/web/src/nested.test.ts > outer > inner > fails cleanly",
                        " FAIL  apps/web/src/broken.test.ts [ apps/web/src/broken.test.ts ]",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertFalse(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **1** test(s) across **2** file(s) (2 passed).", md)
            self.assertEqual(md.count("apps/web/src/nested.test.ts"), 1)
            self.assertIn("- `apps/web/src/broken.test.ts`", md)

    def test_dedupe_preserves_distinct_arrow_and_space_titles(self) -> None:
        workspace = Path("/work/t3code")

        # Partial JSON has `it("a b")`; log also has distinct `describe("a") > it("b")` (or `it("a > b")`).
        with self.subTest("space_title_in_json_arrow_title_in_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/titles.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": [],
                                "title": "a b",
                                "fullName": "a b",
                                "status": "failed",
                                "failureMessages": ["AssertionError: space title"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/titles.test.ts > a b",
                        " FAIL  unit  src/titles.test.ts > a > b",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            self.assertIn("- `apps/web/src/titles.test.ts` — a b (`AssertionError: space title`)", md)
            self.assertIn("- `apps/web/src/titles.test.ts` — a &gt; b", md)
            self.assertEqual(md.count("apps/web/src/titles.test.ts"), 2)

        # Reverse: partial JSON has `describe("a", () => it("b"))` (even with empty failureMessages);
        # log also has distinct `it("a b")`.
        with self.subTest("describe_in_json_space_title_in_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/titles.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["a"],
                                "title": "b",
                                "fullName": "a b",
                                "status": "failed",
                                "failureMessages": [],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/titles.test.ts > a > b",
                        " FAIL  unit  src/titles.test.ts > a b",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            self.assertEqual(md.count("- `apps/web/src/titles.test.ts` — a b"), 2)
            self.assertNotIn("a &gt; b", md)

    def test_safe_output_escaped_unicode_log_dedupes_against_vitest_json(self) -> None:
        workspace = Path("/work/t3code")

        with self.subTest("unicode_title_and_file_in_partial_report"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 2,  # café.test.ts + describe("café")
                "numPassedTests": 4,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/café.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["café"],
                                "title": "handles café 🚀",
                                "fullName": "café handles café 🚀",
                                "status": "failed",
                                "failureMessages": ["AssertionError: espresso mismatch"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            raw_log = (
                " FAIL  unit  src/café.test.ts > café > handles café 🚀\n"
                " FAIL  unit  src/café.test.ts > café > handles naïve tea\n"
            )
            # Match runner-safe-output.py's exact ascii backslashreplace transform.
            safe_log = raw_log.encode("ascii", "backslashreplace").decode("ascii")
            (reports / "web-unit.log").write_text(safe_log, encoding="utf-8")

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (4 passed).", md)
            self.assertEqual(md.count("handles café 🚀"), 1)
            self.assertIn(
                "- `apps/web/src/café.test.ts` — café handles café 🚀 (`AssertionError: espresso mismatch`)",
                md,
            )
            self.assertIn("- `apps/web/src/café.test.ts` — café &gt; handles naïve tea", md)
            self.assertNotIn(r"\xe9", md)
            self.assertNotIn(r"\U0001f680", md)

        with self.subTest("unicode_suite_load_error_in_partial_report"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 0,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/café.test.ts",
                        "status": "failed",
                        "message": "SyntaxError: bad token",
                        "assertionResults": [],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            raw_log = (
                " FAIL  apps/web/src/café.test.ts [ apps/web/src/café.test.ts ]\n"
                " FAIL  apps/web/src/naïve.test.ts [ apps/web/src/naïve.test.ts ]\n"
            )
            safe_log = raw_log.encode("ascii", "backslashreplace").decode("ascii")
            (reports / "web-unit.log").write_text(safe_log, encoding="utf-8")

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **0** test(s) across **2** file(s) (0 passed).", md)
            self.assertEqual(md.count("apps/web/src/café.test.ts"), 1)
            self.assertIn("- `apps/web/src/naïve.test.ts`", md)

    def test_partial_vitest_report_declared_2_extracted_1_merges_and_dedupes_log(self) -> None:
        workspace = Path("/work/t3code")

        # Subtest 1: declared 2 failed tests across 2 suites, JSON has only 1 usable assertion.
        with self.subTest("missing_second_assertion"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 4,  # 2 files + 2 describe("suite")
                "numPassedTests": 10,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/first.test.ts",
                        "status": "failed",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["suite"],
                                "title": "test 1",
                                "fullName": "suite test 1",
                                "status": "failed",
                                "failureMessages": ["AssertionError: first boom"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/first.test.ts > suite > test 1",
                        " FAIL  unit  src/second.test.ts > suite > test 2",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertFalse(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **2** file(s) (10 passed).", md)
            self.assertEqual(md.count("apps/web/src/first.test.ts"), 1)
            self.assertIn(
                "- `apps/web/src/first.test.ts` — suite test 1 (`AssertionError: first boom`)",
                md,
            )
            self.assertIn("- `apps/web/src/second.test.ts` — suite &gt; test 2", md)

        # Subtest 2: declared 2 failed tests in 1 suite, second assertion in JSON has no name/message.
        with self.subTest("unusable_second_assertion"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 1,
                "numPassedTests": 5,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/same.test.ts",
                        "status": "failed",
                        "assertionResults": [
                            {
                                "fullName": "alpha fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: alpha"],
                            },
                            {"status": "failed"},
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  apps/web/src/same.test.ts > alpha fails",
                        " FAIL  apps/web/src/same.test.ts > beta fails",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertEqual(md.count("alpha fails"), 1)
            self.assertIn("- `apps/web/src/same.test.ts` — beta fails", md)
            self.assertNotIn("unnamed", md)

        # Subtest 3: declared 2 failed tests, JSON has 1, log has only unstructured crash tail.
        with self.subTest("unstructured_crash_tail"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 1,
                "numPassedTests": 3,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/first.test.ts",
                        "status": "failed",
                        "assertionResults": [
                            {
                                "fullName": "first fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: first"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "FATAL ERROR: Reached heap limit Allocation failed\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("`apps/web/src/first.test.ts` — first fails (`AssertionError: first`)", md)
            self.assertIn("FATAL ERROR: Reached heap limit Allocation failed", md)

    def test_suite_level_failure_with_no_assertions(self) -> None:
        workspace = Path("/work/t3code")

        # Complete suite-level import error (0 assertions) must be treated as complete and skip log.
        with self.subTest("complete_suite_load_error_skips_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 0,
                "numFailedTestSuites": 1,
                "numPassedTests": 4,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/broken.test.ts",
                        "status": "failed",
                        "message": "Error: Cannot find module './missing'",
                        "assertionResults": [],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                " FAIL  apps/web/src/sentinel.test.ts > log should be skipped\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertTrue(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **0** test(s) across **1** file(s) (4 passed).", md)
            self.assertIn(
                "- `apps/web/src/broken.test.ts` — suite failed to load (`Error: Cannot find module './missing'`)",
                md,
            )
            self.assertNotIn("sentinel.test.ts", md)

        # Partial suite-level report (declared 2 failed suites, only 1 in JSON) merges & dedupes log.
        with self.subTest("partial_suite_load_errors_merge_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 0,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/broken-1.test.ts",
                        "status": "failed",
                        "message": "Error: Cannot find module './a'",
                        "assertionResults": [],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  apps/web/src/broken-1.test.ts [ apps/web/src/broken-1.test.ts ]",
                        " FAIL  apps/web/src/broken-2.test.ts [ apps/web/src/broken-2.test.ts ]",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **0** test(s) across **2** file(s) (0 passed).", md)
            self.assertEqual(md.count("apps/web/src/broken-1.test.ts"), 1)
            self.assertIn(
                "- `apps/web/src/broken-1.test.ts` — suite failed to load (`Error: Cannot find module './a'`)",
                md,
            )
            self.assertIn("- `apps/web/src/broken-2.test.ts`", md)

        # Declared 1 failed test and 2 failed suites, JSON only has the failed assertion -> merges suite error.
        with self.subTest("missing_second_failed_suite_merges_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 1,
                "numFailedTestSuites": 2,
                "numPassedTests": 3,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/first.test.ts",
                        "status": "failed",
                        "assertionResults": [
                            {
                                "fullName": "fails once",
                                "status": "failed",
                                "failureMessages": ["AssertionError: boom"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  apps/web/src/first.test.ts > fails once",
                        " FAIL  apps/web/src/import-crash.test.ts [ apps/web/src/import-crash.test.ts ]",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertEqual(md.count("apps/web/src/first.test.ts"), 1)
            self.assertIn("- `apps/web/src/import-crash.test.ts`", md)

    def test_missing_declared_counts_merges_log_and_deduplicates(self) -> None:
        workspace = Path("/work/t3code")
        variants = [
            ("both_missing", {}),
            ("missing_suite_count", {"numFailedTests": 1}),
            ("missing_test_count", {"numFailedTestSuites": 1}),
        ]
        for label, extra_counts in variants:
            with self.subTest(label), tempfile.TemporaryDirectory() as tmp:
                reports = Path(tmp)
                report = {
                    "success": False,
                    **extra_counts,
                    "testResults": [
                        {
                            "name": "/work/t3code/apps/web/src/a.test.ts",
                            "status": "failed",
                            "assertionResults": [
                                {
                                    "fullName": "test one",
                                    "status": "failed",
                                    "failureMessages": ["AssertionError: one"],
                                }
                            ],
                        }
                    ],
                }
                (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
                (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
                (reports / "web-unit.log").write_text(
                    "\n".join(
                        [
                            " FAIL  apps/web/src/a.test.ts > test one",
                            " FAIL  apps/web/src/b.test.ts > test two",
                        ]
                    )
                    + "\n",
                    encoding="utf-8",
                )

                parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
                assert parsed is not None
                self.assertFalse(parsed["is_complete"])

                md = summary.render_summary("Check", reports, workspace)
                self.assertEqual(md.count("apps/web/src/a.test.ts"), 1)
                self.assertIn("- `apps/web/src/a.test.ts` — test one (`AssertionError: one`)", md)
                self.assertIn("- `apps/web/src/b.test.ts` — test two", md)

        # Missing declared counts with no log still renders extracted report failures.
        with self.subTest("missing_counts_no_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/only.test.ts",
                        "status": "failed",
                        "assertionResults": [
                            {
                                "fullName": "only failure",
                                "status": "failed",
                                "failureMessages": ["AssertionError: only"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **1** test(s) across **1** file(s).", md)
            self.assertIn("- `apps/web/src/only.test.ts` — only failure (`AssertionError: only`)", md)

    def test_complete_vitest_report_skips_log(self) -> None:
        workspace = Path("/work/t3code")
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 1,
                "numPassedTests": 12,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/complete.test.ts",
                        "status": "failed",
                        "assertionResults": [
                            {
                                "fullName": "first failure",
                                "status": "failed",
                                "failureMessages": ["AssertionError: one"],
                            },
                            {
                                "fullName": "second failure",
                                "status": "failed",
                                "failureMessages": ["AssertionError: two"],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  apps/web/src/complete.test.ts > first failure",
                        " FAIL  apps/web/src/log-only-sentinel.test.ts > must not appear",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertTrue(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (12 passed).", md)
            self.assertIn("- `apps/web/src/complete.test.ts` — first failure (`AssertionError: one`)", md)
            self.assertIn("- `apps/web/src/complete.test.ts` — second failure (`AssertionError: two`)", md)
            self.assertNotIn("log-only-sentinel.test.ts", md)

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

    def test_duplicate_describe_names_complete_report_skips_log(self) -> None:
        workspace = Path("/work/t3code")

        with self.subTest("sibling_duplicate_describe"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 3,
                "numPassedTestSuites": 0,
                "numFailedTestSuites": 3,  # file + first describe("group") + second describe("group")
                "numFailedTests": 2,
                "numPassedTests": 0,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/dup.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["group"],
                                "title": "first fails",
                                "fullName": "group first fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: first"],
                            },
                            {
                                "ancestorTitles": ["group"],
                                "title": "second fails",
                                "fullName": "group second fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: second"],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                " FAIL  apps/web/src/log-sentinel.test.ts > must not trigger fallback\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertTrue(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            self.assertIn("- `apps/web/src/dup.test.ts` — group first fails (`AssertionError: first`)", md)
            self.assertIn("- `apps/web/src/dup.test.ts` — group second fails (`AssertionError: second`)", md)
            self.assertNotIn("log-sentinel.test.ts", md)

        with self.subTest("nested_duplicate_describe"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 4,
                "numFailedTestSuites": 4,  # file + outer + inner#1 + inner#2
                "numFailedTests": 2,
                "numPassedTests": 1,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/dup-nested.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["outer", "inner"],
                                "title": "case A",
                                "fullName": "outer inner case A",
                                "status": "failed",
                                "failureMessages": ["AssertionError: A"],
                            },
                            {
                                "ancestorTitles": ["outer", "inner"],
                                "title": "case B",
                                "fullName": "outer inner case B",
                                "status": "failed",
                                "failureMessages": ["AssertionError: B"],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                " FAIL  apps/web/src/log-sentinel.test.ts > must not trigger fallback\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertTrue(parsed["is_complete"])
            md = summary.render_summary("Check", reports, workspace)
            self.assertNotIn("log-sentinel.test.ts", md)

    def test_failed_assertion_does_not_hide_same_file_after_all_error(self) -> None:
        workspace = Path("/work/t3code")
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 1,
                "numFailedTestSuites": 1,
                "numPassedTests": 2,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/hooks.test.ts",
                        "status": "failed",
                        "message": "Error: afterAll cleanup failed\n    at hooks.test.ts:42:9",
                        "assertionResults": [
                            {
                                "ancestorTitles": [],
                                "title": "renders view",
                                "fullName": "renders view",
                                "status": "failed",
                                "failureMessages": ["AssertionError: expected true to be false"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertTrue(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **1** test(s) across **1** file(s) (2 passed).", md)
            self.assertIn(
                "- `apps/web/src/hooks.test.ts` — renders view (`AssertionError: expected true to be false`)",
                md,
            )
            self.assertIn(
                "- `apps/web/src/hooks.test.ts` — suite/hook error (`Error: afterAll cleanup failed`)",
                md,
            )

    def test_nested_after_all_error_when_all_tests_passed_not_counted_as_test(self) -> None:
        workspace = Path("/work/t3code")
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 0,
                "numFailedTestSuites": 3,  # file + outer + inner
                "numPassedTests": 2,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/nested-hook.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["outer", "inner"],
                                "title": "first passes",
                                "fullName": "outer inner first passes",
                                "status": "passed",
                                "failureMessages": [],
                            },
                            {
                                "ancestorTitles": ["outer", "inner"],
                                "title": "second passes",
                                "fullName": "outer inner second passes",
                                "status": "passed",
                                "failureMessages": [],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/nested-hook.test.ts > outer > inner",
                        "Error: nested afterAll teardown boom",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **0** test(s) across **1** file(s) (2 passed).", md)
            self.assertNotIn("Failed: **1** test(s)", md)
            self.assertIn(
                "- `apps/web/src/nested-hook.test.ts` — outer &gt; inner (suite/hook error)",
                md,
            )
            self.assertNotIn("```text", md)

    def test_report_log_merge_preserves_titles_differing_only_in_whitespace(self) -> None:
        workspace = Path("/work/t3code")
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/ws.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["suite"],
                                "title": "handles  spacing",
                                "fullName": "suite handles  spacing",
                                "status": "failed",
                                "failureMessages": ["AssertionError: double space"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/ws.test.ts > suite > handles  spacing",
                        " FAIL  unit  src/ws.test.ts > suite > handles spacing",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            bullets = [line for line in md.splitlines() if line.startswith("- `apps/web/src/ws.test.ts` — ")]
            self.assertEqual(len(bullets), 2)
            self.assertIn(
                "- `apps/web/src/ws.test.ts` — suite handles spacing (`AssertionError: double space`)",
                bullets,
            )
            self.assertIn("- `apps/web/src/ws.test.ts` — suite &gt; handles spacing", bullets)

    def test_truncated_prefix_collision_preserves_log_only_tests(self) -> None:
        workspace = Path("/work/t3code")
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            shared_prefix = "a" * 205
            report = {
                "success": False,
                "numFailedTests": 3,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/long-merge.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["suite"],
                                "title": f"{shared_prefix} report case",
                                "fullName": f"suite {shared_prefix} report case",
                                "status": "failed",
                                "failureMessages": ["AssertionError: from report"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        f" FAIL  unit  src/long-merge.test.ts > suite > {shared_prefix} report case",
                        f" FAIL  unit  src/long-merge.test.ts > suite > {shared_prefix} log case alpha",
                        f" FAIL  unit  src/long-merge.test.ts > suite > {shared_prefix} log case beta",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **3** test(s) across **1** file(s) (0 passed).", md)
            bullets = [
                line for line in md.splitlines() if line.startswith("- `apps/web/src/long-merge.test.ts` — ")
            ]
            self.assertEqual(len(bullets), 3)

    def test_long_prefix_titles_differing_only_in_internal_whitespace_not_collapsed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            shared_prefix = "suite > " + "b" * 195
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        f" FAIL  /work/t3code/apps/web/src/ws-long.test.ts > {shared_prefix} one space",
                        f" FAIL  /work/t3code/apps/web/src/ws-long.test.ts > {shared_prefix}  one space",
                        f" FAIL  /work/t3code/apps/web/src/ws-long.test.ts > {shared_prefix} one space",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, Path("/work/t3code"))
            bullets = [line for line in md.splitlines() if line.startswith("- `apps/web/src/ws-long.test.ts` — ")]
            self.assertEqual(len(bullets), 2)
            for bullet in bullets:
                self.assertTrue(bullet.endswith("…"))

    def test_stdout_redirected_to_dev_full_warns_and_exits_zero(self) -> None:
        if not Path("/dev/full").exists():
            self.skipTest("/dev/full not available")
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                " FAIL  /work/t3code/apps/web/src/full.test.ts > stdout disk full case\n",
                encoding="utf-8",
            )
            env = {k: v for k, v in os.environ.items() if k != "PYTHONUNBUFFERED"}
            with Path("/dev/full").open("wb") as full_stdout:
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
                    ],
                    stdout=full_stdout,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=env,
                    check=False,
                )
            self.assertEqual(proc.returncode, 0)
            self.assertIn("failure-summary:", proc.stderr)
            self.assertNotIn("Exception ignored", proc.stderr)

    def test_sibling_and_same_describe_after_all_errors_not_hidden_by_failure_counts(self) -> None:
        workspace = Path("/work/t3code")

        with self.subTest("two_failures_in_one_describe_and_sibling_after_all"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 3,
                "numPassedTestSuites": 0,
                "numFailedTestSuites": 3,  # file + alpha + beta
                "numFailedTests": 2,
                "numPassedTests": 1,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/hooks-sibling.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["alpha"],
                                "title": "first fails",
                                "fullName": "alpha first fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: first"],
                            },
                            {
                                "ancestorTitles": ["alpha"],
                                "title": "second fails",
                                "fullName": "alpha second fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: second"],
                            },
                            {
                                "ancestorTitles": ["beta"],
                                "title": "passes",
                                "fullName": "beta passes",
                                "status": "passed",
                                "failureMessages": [],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/hooks-sibling.test.ts > alpha > first fails",
                        " FAIL  unit  src/hooks-sibling.test.ts > alpha > second fails",
                        " FAIL  unit  src/hooks-sibling.test.ts > beta",
                        "Error: sibling afterAll teardown failed",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            parsed = summary.parse_vitest_json(reports / "vitest-web-unit.json", workspace)
            assert parsed is not None
            self.assertFalse(parsed["is_complete"])

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (1 passed).", md)
            self.assertIn(
                "- `apps/web/src/hooks-sibling.test.ts` — alpha first fails (`AssertionError: first`)",
                md,
            )
            self.assertIn(
                "- `apps/web/src/hooks-sibling.test.ts` — alpha second fails (`AssertionError: second`)",
                md,
            )
            self.assertIn(
                "- `apps/web/src/hooks-sibling.test.ts` — beta (suite/hook error)",
                md,
            )
            self.assertNotIn("```text", md)

        with (
            self.subTest("two_failures_in_one_describe_and_assertionless_sibling_after_all"),
            tempfile.TemporaryDirectory() as tmp,
        ):
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 3,
                "numPassedTestSuites": 0,
                "numFailedTestSuites": 3,  # file + alpha + assertionless beta
                "numFailedTests": 2,
                "numPassedTests": 0,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/hooks-empty-sibling.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["alpha"],
                                "title": "first fails",
                                "fullName": "alpha first fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: first"],
                            },
                            {
                                "ancestorTitles": ["alpha"],
                                "title": "second fails",
                                "fullName": "alpha second fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: second"],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/hooks-empty-sibling.test.ts > alpha > first fails",
                        " FAIL  unit  src/hooks-empty-sibling.test.ts > alpha > second fails",
                        " FAIL  unit  src/hooks-empty-sibling.test.ts > beta",
                        "Error: empty sibling afterAll teardown failed",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            self.assertIn(
                "- `apps/web/src/hooks-empty-sibling.test.ts` — beta (suite/hook error)",
                md,
            )

        with self.subTest("same_describe_has_failed_test_and_after_all_error"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "numTotalTestSuites": 2,
                "numPassedTestSuites": 0,
                "numFailedTestSuites": 2,  # file + alpha
                "numFailedTests": 1,
                "numPassedTests": 0,
                "success": False,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/hooks-same.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["alpha"],
                                "title": "first fails",
                                "fullName": "alpha first fails",
                                "status": "failed",
                                "failureMessages": ["AssertionError: first"],
                            },
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/hooks-same.test.ts > alpha > first fails",
                        " FAIL  unit  src/hooks-same.test.ts > alpha",
                        "Error: same describe afterAll teardown failed",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **1** test(s) across **1** file(s) (0 passed).", md)
            self.assertIn(
                "- `apps/web/src/hooks-same.test.ts` — alpha first fails (`AssertionError: first`)",
                md,
            )
            self.assertIn(
                "- `apps/web/src/hooks-same.test.ts` — alpha (suite/hook error)",
                md,
            )

    def test_literal_escape_title_does_not_collide_with_decoded_unicode_during_merge(self) -> None:
        workspace = Path("/work/t3code")

        with self.subTest("literal_escape_in_json_real_char_in_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/escape.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["suite"],
                                "title": r"handles \xe9",
                                "fullName": r"suite handles \xe9",
                                "status": "failed",
                                "failureMessages": ["AssertionError: literal escape"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        r" FAIL  unit  src/escape.test.ts > suite > handles \xe9",
                        " FAIL  unit  src/escape.test.ts > suite > handles é",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            bullets = [line for line in md.splitlines() if line.startswith("- `apps/web/src/escape.test.ts` — ")]
            self.assertEqual(len(bullets), 2)
            self.assertIn(
                r"- `apps/web/src/escape.test.ts` — suite handles \\xe9 (`AssertionError: literal escape`)",
                bullets,
            )
            self.assertIn("- `apps/web/src/escape.test.ts` — suite &gt; handles é", bullets)

        with self.subTest("real_char_in_json_literal_escape_in_log"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/escape.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["suite"],
                                "title": "handles é",
                                "fullName": "suite handles é",
                                "status": "failed",
                                "failureMessages": ["AssertionError: accented char"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        " FAIL  unit  src/escape.test.ts > suite > handles é",
                        r" FAIL  unit  src/escape.test.ts > suite > handles \xe9",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            bullets = [line for line in md.splitlines() if line.startswith("- `apps/web/src/escape.test.ts` — ")]
            self.assertEqual(len(bullets), 2)
            self.assertIn(
                "- `apps/web/src/escape.test.ts` — suite handles é (`AssertionError: accented char`)",
                bullets,
            )
            self.assertIn(r"- `apps/web/src/escape.test.ts` — suite &gt; handles \\xe9", bullets)

        with self.subTest("literal_escape_in_json_pure_ascii_log_dedupes_without_rewriting"), tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp)
            report = {
                "success": False,
                "numFailedTests": 2,
                "numFailedTestSuites": 2,
                "numPassedTests": 0,
                "testResults": [
                    {
                        "name": "/work/t3code/apps/web/src/escape.test.ts",
                        "status": "failed",
                        "message": "",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["suite"],
                                "title": r"handles \xe9",
                                "fullName": r"suite handles \xe9",
                                "status": "failed",
                                "failureMessages": ["AssertionError: literal escape"],
                            }
                        ],
                    }
                ],
            }
            (reports / "vitest-web-unit.json").write_text(json.dumps(report), encoding="utf-8")
            (reports / "failed-steps.tsv").write_text("web-unit\tTest Web (unit)\t1\n", encoding="utf-8")
            (reports / "web-unit.log").write_text(
                "\n".join(
                    [
                        r" FAIL  unit  src/escape.test.ts > suite > handles \xe9",
                        " FAIL  unit  src/escape.test.ts > suite > other case",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            md = summary.render_summary("Check", reports, workspace)
            self.assertIn("Failed: **2** test(s) across **1** file(s) (0 passed).", md)
            bullets = [line for line in md.splitlines() if line.startswith("- `apps/web/src/escape.test.ts` — ")]
            self.assertEqual(len(bullets), 2)
            self.assertIn(
                r"- `apps/web/src/escape.test.ts` — suite handles \\xe9 (`AssertionError: literal escape`)",
                bullets,
            )
            self.assertIn("- `apps/web/src/escape.test.ts` — suite &gt; other case", bullets)
            self.assertNotIn("handles é", md)


if __name__ == "__main__":
    unittest.main()
