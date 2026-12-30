#!/usr/bin/env python3
"""Unit tests for scripts/ci/run-lanes.py."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
RUN_LANES = SCRIPT_DIR / "run-lanes.py"
RUN_STEP = SCRIPT_DIR / "run-step.sh"
VITEST_CACHE = SCRIPT_DIR / "vitest-cache.sh"
FAILURE_SUMMARY_TEST = SCRIPT_DIR / "failure-summary.test.py"


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # Treat zombie processes as dead.
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="ascii", errors="ignore")
        state = stat.rsplit(")", 1)[1].split()[0]
        return state != "Z"
    except OSError:
        return False


def wait_for_file_int(path: Path, timeout_s: float = 5.0) -> int:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if path.is_file():
            text = path.read_text(encoding="ascii").strip()
            if text.isdigit():
                return int(text)
        time.sleep(0.02)
    raise AssertionError(f"Timed out waiting for pid file {path}")


class RunLanesTests(unittest.TestCase):
    def run_lanes(
        self,
        *extra_args: str,
        reports_dir: Path,
        github_output: Path | None = None,
        env_extra: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        cmd = [
            sys.executable,
            "-B",
            str(RUN_LANES),
            "--reports-dir",
            str(reports_dir),
            "--poll-interval",
            "0.05",
            "--kill-grace",
            "0.5",
        ]
        if github_output is not None:
            cmd.extend(["--github-output", str(github_output)])
        cmd.extend(extra_args)
        env = os.environ.copy()
        env.pop("GITHUB_ACTIONS", None)
        if env_extra:
            env.update(env_extra)
        return subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)

    def test_parallel_passing_lanes_group_output_and_report_timing_and_memory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            gh_out = root / "github_output"
            meminfo = root / "meminfo"
            meminfo.write_text(
                "MemTotal:       10485760 kB\nMemAvailable:    4194304 kB\n",
                encoding="ascii",
            )

            # Both lanes sleep briefly so they overlap and interleave writes if unbuffered.
            res = self.run_lanes(
                "--meminfo",
                str(meminfo),
                "--lane",
                "alpha",
                "Alpha Lane",
                "10",
                "echo alpha-1; sleep 0.2; echo alpha-2",
                "--lane",
                "beta-one",
                "Beta Lane",
                "10",
                "echo beta-1; sleep 0.2; echo beta-2",
                reports_dir=reports,
                github_output=gh_out,
            )

            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            # Output must be grouped per lane, never interleaved.
            idx_a1 = res.stdout.index("alpha-1")
            idx_a2 = res.stdout.index("alpha-2")
            idx_b1 = res.stdout.index("beta-1")
            idx_b2 = res.stdout.index("beta-2")
            self.assertLess(idx_a1, idx_a2)
            self.assertLess(idx_a2, idx_b1)
            self.assertLess(idx_b1, idx_b2)
            self.assertIn("lane=alpha status=ok rc=0", res.stdout)
            self.assertIn("lane=beta-one status=ok rc=0", res.stdout)
            self.assertIn("min_available_overlap=4.00 GiB", res.stdout)
            self.assertIn("peak_used_overlap=6.00 GiB", res.stdout)
            self.assertEqual(
                gh_out.read_text(encoding="utf-8"),
                "lane_alpha=success\nlane_beta_one=success\n",
            )
            self.assertFalse((reports / "failed-steps.tsv").exists())

    def test_failure_in_one_lane_does_not_hide_sibling_and_records_run_step(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            gh_out = root / "github_output"
            sibling_marker = root / "sibling-done"

            res = self.run_lanes(
                "--lane",
                "bad",
                "Failing Lane",
                "10",
                f'bash "{RUN_STEP}" bad-step "Bad Step" bash -c "echo failing-detail; exit 7"',
                "--lane",
                "good",
                "Sibling Lane",
                "10",
                f'sleep 0.25; echo sibling-finished; touch "{sibling_marker}"',
                reports_dir=reports,
                github_output=gh_out,
            )

            self.assertEqual(res.returncode, 7, res.stdout + res.stderr)
            self.assertTrue(sibling_marker.is_file(), "sibling lane must finish")
            self.assertIn("failing-detail", res.stdout)
            self.assertIn("sibling-finished", res.stdout)
            self.assertIn("lane=bad status=failed rc=7", res.stdout)
            self.assertIn("lane=good status=ok rc=0", res.stdout)
            self.assertEqual(
                (reports / "failed-steps.tsv").read_text(encoding="utf-8"),
                "bad-step\tBad Step\t7\n",
            )
            self.assertEqual(
                gh_out.read_text(encoding="utf-8"),
                "lane_bad=failed\nlane_good=success\n",
            )

    def test_killed_lane_without_status_counts_as_failure_and_keeps_sibling(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            sibling_marker = root / "sibling-ok"

            res = self.run_lanes(
                "--lane",
                "doomed",
                "Doomed Lane",
                "10",
                "echo before-sigkill; kill -9 $$",
                "--lane",
                "survivor",
                "Survivor Lane",
                "10",
                f'sleep 0.2; echo survivor-ran; touch "{sibling_marker}"',
                reports_dir=reports,
            )

            self.assertEqual(res.returncode, 137, res.stdout + res.stderr)
            self.assertTrue(sibling_marker.is_file())
            self.assertIn("survivor-ran", res.stdout)
            self.assertIn("lane=doomed status=killed rc=137 signal=SIGKILL", res.stdout)
            self.assertIn("lane=survivor status=ok rc=0", res.stdout)
            tsv = (reports / "failed-steps.tsv").read_text(encoding="utf-8")
            self.assertIn("lane-doomed\tDoomed Lane (killed by SIGKILL)\t137\n", tsv)
            self.assertIn("before-sigkill", (reports / "lane-doomed.log").read_text(encoding="utf-8"))

    def test_timeout_stops_lane_and_child_processes_without_blocking_sibling(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            child_pid_file = root / "child.pid"
            sibling_marker = root / "sibling-ok"

            # Spawn a child that ignores SIGTERM to prove SIGKILL cleanup works on the whole pgroup.
            stuck_script = (
                f'python3 -c "import os, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); '
                f'open({str(child_pid_file)!r}, \'w\').write(str(os.getpid())); time.sleep(60)"'
            )

            res = self.run_lanes(
                "--lane",
                "slow",
                "Slow Lane",
                "0.3",
                stuck_script,
                "--lane",
                "fast",
                "Fast Lane",
                "10",
                f'sleep 0.1; echo fast-ok; touch "{sibling_marker}"',
                reports_dir=reports,
            )

            self.assertEqual(res.returncode, 124, res.stdout + res.stderr)
            self.assertTrue(sibling_marker.is_file())
            self.assertIn("lane=slow status=timeout rc=124", res.stdout)
            self.assertIn("lane=fast status=ok rc=0", res.stdout)
            child_pid = int(child_pid_file.read_text(encoding="ascii").strip())
            # Give the OS a brief moment to settle process-table cleanup.
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and pid_alive(child_pid):
                time.sleep(0.05)
            self.assertFalse(pid_alive(child_pid), f"timed-out grandchild {child_pid} still alive")
            tsv = (reports / "failed-steps.tsv").read_text(encoding="utf-8")
            self.assertIn("lane-slow\tSlow Lane (timed out after 0.3s)\t124\n", tsv)

    def test_cancel_signal_stops_every_lane_and_descendant(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            pid_a = root / "a.pid"
            pid_b = root / "b.pid"

            def sleeper_cmd(pid_file: Path, ignore_term: bool) -> str:
                ignore = "signal.signal(signal.SIGTERM, signal.SIG_IGN); " if ignore_term else ""
                return (
                    f'python3 -c "import os, signal, time; {ignore}'
                    f'open({str(pid_file)!r}, \'w\').write(str(os.getpid())); time.sleep(60)"'
                )

            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-B",
                    str(RUN_LANES),
                    "--reports-dir",
                    str(reports),
                    "--poll-interval",
                    "0.05",
                    "--kill-grace",
                    "0.3",
                    "--lane",
                    "lane-a",
                    "Lane A",
                    "30",
                    sleeper_cmd(pid_a, ignore_term=False),
                    "--lane",
                    "lane-b",
                    "Lane B",
                    "30",
                    sleeper_cmd(pid_b, ignore_term=True),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )

            child_a = wait_for_file_int(pid_a)
            child_b = wait_for_file_int(pid_b)
            proc.send_signal(signal.SIGTERM)
            stdout, stderr = proc.communicate(timeout=10)

            self.assertEqual(proc.returncode, 143, stdout + stderr)
            self.assertIn("lane=lane-a status=cancelled", stdout)
            self.assertIn("lane=lane-b status=cancelled", stdout)
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and (pid_alive(child_a) or pid_alive(child_b)):
                time.sleep(0.05)
            self.assertFalse(pid_alive(child_a), f"cancelled child {child_a} still alive")
            self.assertFalse(pid_alive(child_b), f"cancelled child {child_b} still alive")

    def test_substep_failure_fails_closed_even_if_lane_exits_zero(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp) / "reports"
            res = self.run_lanes(
                "--lane",
                "leaky",
                "Leaky Lane",
                "10",
                f'bash "{RUN_STEP}" inner-fail "Inner Fail" false || true',
                reports_dir=reports,
            )
            self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
            self.assertIn("lane=leaky status=failed rc=1", res.stdout)
            self.assertEqual(
                (reports / "failed-steps.tsv").read_text(encoding="utf-8"),
                "inner-fail\tInner Fail\t1\n",
            )

    def test_background_grandchild_is_cleaned_up_when_lane_exits(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            orphan_pid_file = root / "orphan.pid"
            script = (
                f'python3 -c "import os, time; open({str(orphan_pid_file)!r}, \'w\').write(str(os.getpid())); time.sleep(60)" '
                f">/dev/null 2>&1 </dev/null & "
                f'until [ -s "{orphan_pid_file}" ]; do sleep 0.02; done'
            )
            res = self.run_lanes(
                "--lane",
                "leaker",
                "Leaker Lane",
                "10",
                script,
                reports_dir=reports,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            orphan_pid = int(orphan_pid_file.read_text(encoding="ascii").strip())
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and pid_alive(orphan_pid):
                time.sleep(0.05)
            self.assertFalse(pid_alive(orphan_pid), f"leaked grandchild {orphan_pid} still alive")

    def test_github_actions_grouping_and_failure_summary_integration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            res = self.run_lanes(
                "--lane",
                "ok-one",
                "Passing Lane",
                "10",
                "printf 'ok-no-newline'",
                "--lane",
                "bare-fail",
                "Bare Failure",
                "10",
                "echo Error: something broke in scripts/ci/run-lanes.py; exit 3",
                reports_dir=reports,
                env_extra={"GITHUB_ACTIONS": "true"},
            )
            self.assertEqual(res.returncode, 3, res.stdout + res.stderr)
            self.assertIn("::group::Lane: Passing Lane [ok-one]", res.stdout)
            self.assertIn("ok-no-newline\n::endgroup::\n", res.stdout)
            self.assertIn("::error::Lane: Bare Failure [bare-fail] (failed, exit 3,", res.stdout)
            # Confirm failure-summary.py renders the recorded lane failure cleanly.
            summary_proc = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(SCRIPT_DIR / "failure-summary.py"),
                    "--job",
                    "Check",
                    "--reports-dir",
                    str(reports),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(summary_proc.returncode, 0, summary_proc.stderr)
            self.assertIn("### Bare Failure (exit 3)", summary_proc.stdout)
            self.assertIn("scripts/ci/run-lanes.py", summary_proc.stdout)

    def test_sigint_cancels_lanes_and_zero_lanes_exits_zero(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reports = root / "reports"
            empty = self.run_lanes(reports_dir=reports)
            self.assertEqual(empty.returncode, 0)

            pid_file = root / "c.pid"
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-B",
                    str(RUN_LANES),
                    "--reports-dir",
                    str(reports),
                    "--poll-interval",
                    "0.05",
                    "--kill-grace",
                    "0.3",
                    "--lane",
                    "waiter",
                    "Waiter",
                    "30",
                    f'python3 -c "import os, time; open({str(pid_file)!r}, \'w\').write(str(os.getpid())); time.sleep(60)"',
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            child_pid = wait_for_file_int(pid_file)
            proc.send_signal(signal.SIGINT)
            stdout, stderr = proc.communicate(timeout=10)
            self.assertEqual(proc.returncode, 130, stdout + stderr)
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and pid_alive(child_pid):
                time.sleep(0.05)
            self.assertFalse(pid_alive(child_pid))

    def test_nested_run_step_with_other_reports_dir_does_not_leak_into_lane(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports = Path(tmp) / "reports"
            res = self.run_lanes(
                "--lane",
                "summary-tests",
                "Failure Summary Tests",
                "30",
                f'bash "{RUN_STEP}" test-ci-summary "Test CI failure summary" '
                f'"{sys.executable}" -B "{FAILURE_SUMMARY_TEST}"',
                reports_dir=reports,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            self.assertIn("lane=summary-tests status=ok rc=0", res.stdout)
            self.assertFalse((reports / "failed-steps.tsv").exists())

    def test_vitest_cache_seed_and_merge_isolate_metadata_and_keep_newer_manifests(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            primary = root / "primary"
            lane2 = root / "lane2"
            primary.mkdir()
            (primary / "_metadata.json").write_text('{"hash":"v1"}', encoding="utf-8")
            (primary / "mod-a").write_text("module-a", encoding="utf-8")
            (primary / "_manifest-lane1-1111.json").write_text("old-1", encoding="utf-8")
            (primary / "_manifest-lane2-2222.json").write_text("old-2", encoding="utf-8")
            # Backdate initial manifests so subsequent atomic replacements have strictly newer mtimes.
            old_ts = time.time() - 60
            os.utime(primary / "_manifest-lane1-1111.json", (old_ts, old_ts))
            os.utime(primary / "_manifest-lane2-2222.json", (old_ts, old_ts))

            seed = subprocess.run(
                ["bash", str(VITEST_CACHE), "seed", str(primary), str(lane2)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(seed.returncode, 0, seed.stderr)
            self.assertNotEqual(
                (primary / "_metadata.json").stat().st_ino,
                (lane2 / "_metadata.json").stat().st_ino,
            )
            self.assertEqual(
                (primary / "mod-a").stat().st_ino,
                (lane2 / "mod-a").stat().st_ino,
            )

            # Mutating _metadata.json in place in lane2 must not touch primary.
            (lane2 / "_metadata.json").write_text('{"hash":"lane2-only"}', encoding="utf-8")
            self.assertEqual((primary / "_metadata.json").read_text(encoding="utf-8"), '{"hash":"v1"}')

            # Lane 1 updates manifest-1 via temp+rename (like Vitest's atomicWriteFile).
            tmp1 = primary / "_manifest-lane1-1111.json.tmp"
            tmp1.write_text("new-1-from-primary", encoding="utf-8")
            os.replace(tmp1, primary / "_manifest-lane1-1111.json")

            # Lane 2 updates manifest-2 via temp+rename and adds a new module + manifest-3.
            tmp2 = lane2 / "_manifest-lane2-2222.json.tmp"
            tmp2.write_text("new-2-from-lane2", encoding="utf-8")
            os.replace(tmp2, lane2 / "_manifest-lane2-2222.json")
            (lane2 / "mod-b").write_text("module-b", encoding="utf-8")
            (lane2 / "_manifest-lane2-3333.json").write_text("brand-new-3", encoding="utf-8")

            merge = subprocess.run(
                ["bash", str(VITEST_CACHE), "merge", str(primary), str(lane2)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(merge.returncode, 0, merge.stderr)
            self.assertEqual(
                (primary / "_manifest-lane1-1111.json").read_text(encoding="utf-8"),
                "new-1-from-primary",
            )
            self.assertEqual(
                (primary / "_manifest-lane2-2222.json").read_text(encoding="utf-8"),
                "new-2-from-lane2",
            )
            self.assertEqual(
                (primary / "_manifest-lane2-3333.json").read_text(encoding="utf-8"),
                "brand-new-3",
            )
            self.assertEqual((primary / "mod-b").read_text(encoding="utf-8"), "module-b")
            self.assertEqual((primary / "_metadata.json").read_text(encoding="utf-8"), '{"hash":"v1"}')


if __name__ == "__main__":
    unittest.main()
