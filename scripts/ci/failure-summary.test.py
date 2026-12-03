#!/usr/bin/env python3
"""Unit tests for scripts/ci/failure-summary.py and scripts/ci/run-step.sh."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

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
            self.assertIn("### Test Web (browser 1/2) (exit 1)", md)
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
                "`apps/mobile/src/state/thread-task-permissions.test.ts` — mobile task permissions > blocks submission",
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
            self.assertIn("`apps/web/src/Bar.tsx:42:7` — eslint(no-unused-vars):", md)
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
            self.assertIn("`apps/mobile/src/state/foo.test.ts` — suite > case", md)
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


if __name__ == "__main__":
    unittest.main()
