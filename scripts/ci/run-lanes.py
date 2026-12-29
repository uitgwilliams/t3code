#!/usr/bin/env python3
"""Run independent CI lanes concurrently in one VM with grouped logs, timeouts, and cleanup."""

from __future__ import annotations

import argparse
import errno
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

LANE_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
MIB_PER_GIB = 1024.0
KIB_PER_GIB = 1024.0 * 1024.0
DEFAULT_POLL_INTERVAL = 0.5
DEFAULT_KILL_GRACE = 5.0


@dataclass
class LaneSpec:
    key: str
    label: str
    timeout_s: float
    script: str


@dataclass
class LaneState:
    spec: LaneSpec
    log_path: Path
    failed_tsv_path: Path
    proc: subprocess.Popen[bytes] | None = None
    pgid: int | None = None
    started_mono: float = 0.0
    ended_mono: float = 0.0
    started_utc: str = ""
    ended_utc: str = ""
    raw_rc: int | None = None
    exit_code: int = 1
    status: str = "not_started"  # ok | failed | timeout | killed | cancelled | spawn_error
    signal_name: str = ""
    failed_entries: list[str] | None = None


def utc_now_str() -> str:
    return datetime.now(timezone.utc).strftime("%H:%M:%SZ")


def read_meminfo_kib(meminfo_path: Path = Path("/proc/meminfo")) -> tuple[int, int] | None:
    """Return (MemTotal KiB, MemAvailable KiB) from /proc/meminfo, or None if unavailable."""
    try:
        total = avail = None
        for line in meminfo_path.read_text(encoding="ascii", errors="ignore").splitlines():
            if line.startswith("MemTotal:"):
                total = int(line.split()[1])
            elif line.startswith("MemAvailable:"):
                avail = int(line.split()[1])
            if total is not None and avail is not None:
                return total, avail
    except (OSError, ValueError, IndexError):
        pass
    return None


def signal_pgroup(pgid: int, sig: signal.Signals) -> bool:
    """Send sig to process group pgid; return True if at least one process received it."""
    try:
        os.killpg(pgid, sig)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return False


def pgroup_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def stop_lanes(active: list[LaneState], kill_grace: float) -> None:
    """Send SIGTERM to each active lane's process group, wait up to kill_grace, then SIGKILL."""
    if not active:
        return
    for lane in active:
        if lane.pgid is not None:
            signal_pgroup(lane.pgid, signal.SIGTERM)
        if lane.proc is not None and lane.proc.poll() is None:
            try:
                lane.proc.terminate()
            except OSError:
                pass

    deadline = time.monotonic() + max(0.0, kill_grace)
    while time.monotonic() < deadline:
        still_running = False
        for lane in active:
            proc_running = lane.proc is not None and lane.proc.poll() is None
            grp_running = lane.pgid is not None and pgroup_alive(lane.pgid)
            if proc_running or grp_running:
                still_running = True
                break
        if not still_running:
            break
        time.sleep(0.05)

    for lane in active:
        if lane.pgid is not None:
            signal_pgroup(lane.pgid, signal.SIGKILL)
        if lane.proc is not None and lane.proc.poll() is None:
            try:
                lane.proc.kill()
            except OSError:
                pass
        if lane.proc is not None:
            try:
                lane.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass


def leader_exited_no_reap(pid: int) -> bool:
    """Check whether pid has exited without reaping it so its pgid stays reserved."""
    try:
        res = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        return res is not None
    except ChildProcessError:
        return True
    except (AttributeError, OSError):
        return False


def pgroup_has_other_members(pgid: int, leader_pid: int) -> bool:
    """Return True if any live process other than leader_pid belongs to process group pgid."""
    proc_root = Path("/proc")
    if not proc_root.is_dir():
        return False
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        if pid == leader_pid:
            continue
        try:
            stat = (entry / "stat").read_text(encoding="ascii", errors="ignore")
            fields = stat.rsplit(")", 1)[1].split()
            state = fields[0]
            pgrp = int(fields[2])
            if pgrp == pgid and state != "Z":
                return True
        except (OSError, IndexError, ValueError):
            continue
    return False


def cleanup_exited_pgroup(lane: LaneState, kill_grace: float) -> None:
    """Stop any lingering background children in the lane's group before reaping the leader."""
    assert lane.proc is not None
    pgid = lane.pgid
    leader_pid = lane.proc.pid
    # While the leader is an unreaped zombie, its pgid cannot be reused by another process.
    if pgid is not None and pgroup_has_other_members(pgid, leader_pid):
        signal_pgroup(pgid, signal.SIGTERM)
        deadline = time.monotonic() + min(kill_grace, 1.0)
        while time.monotonic() < deadline and pgroup_has_other_members(pgid, leader_pid):
            time.sleep(0.05)
        if pgroup_has_other_members(pgid, leader_pid):
            signal_pgroup(pgid, signal.SIGKILL)
    lane.raw_rc = lane.proc.wait()


def format_signal_name(sig_num: int) -> str:
    try:
        return signal.Signals(sig_num).name
    except ValueError:
        return f"SIG{sig_num}"


def read_failed_entries(path: Path) -> list[str]:
    if not path.is_file():
        return []
    lines = [
        line
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines()
        if line.strip()
    ]
    return lines


def finalize_lane(lane: LaneState, *, timed_out: bool = False, cancelled: bool = False) -> None:
    lane.ended_mono = time.monotonic()
    lane.ended_utc = utc_now_str()
    lane.failed_entries = read_failed_entries(lane.failed_tsv_path)

    if cancelled:
        lane.status = "cancelled"
        lane.exit_code = 143 if lane.exit_code == 1 else lane.exit_code
        return
    if timed_out:
        lane.status = "timeout"
        lane.exit_code = 124
        return
    if lane.raw_rc is None:
        lane.status = "killed"
        lane.exit_code = 1
        return
    if lane.raw_rc < 0:
        sig_num = -lane.raw_rc
        lane.signal_name = format_signal_name(sig_num)
        lane.status = "killed"
        lane.exit_code = 128 + sig_num
        return
    if lane.raw_rc != 0:
        lane.status = "failed"
        lane.exit_code = lane.raw_rc
        return
    if lane.failed_entries:
        # Fail closed if a sub-step recorded a failure that the lane script did not propagate.
        lane.status = "failed"
        lane.exit_code = 1
        return
    lane.status = "ok"
    lane.exit_code = 0


def stream_log_to_stdout(log_path: Path) -> None:
    if not log_path.is_file():
        return
    ended_with_newline = True
    with log_path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            ended_with_newline = chunk.endswith(b"\n")
            text = chunk.decode("utf-8", errors="replace")
            sys.stdout.write(text)
    if not ended_with_newline:
        sys.stdout.write("\n")
    sys.stdout.flush()


def record_failures(lanes: list[LaneState], reports_dir: Path) -> None:
    entries: list[str] = []
    for lane in lanes:
        recorded = lane.failed_entries or []
        entries.extend(recorded)
        need_lane_record = False
        if lane.status in ("timeout", "killed", "spawn_error"):
            need_lane_record = True
        elif lane.status == "failed" and not recorded:
            need_lane_record = True
        if need_lane_record:
            reports_dir.mkdir(parents=True, exist_ok=True)
            key = f"lane-{lane.spec.key}"
            dest_log = reports_dir / f"{key}.log"
            if lane.log_path.is_file():
                shutil.copyfile(lane.log_path, dest_log)
            if lane.status == "timeout":
                label = f"{lane.spec.label} (timed out after {lane.spec.timeout_s:g}s)"
            elif lane.status == "killed":
                sig = f" by {lane.signal_name}" if lane.signal_name else ""
                label = f"{lane.spec.label} (killed{sig})"
            else:
                label = lane.spec.label
            entries.append(f"{key}\t{label}\t{lane.exit_code}")

    if entries:
        reports_dir.mkdir(parents=True, exist_ok=True)
        tsv = reports_dir / "failed-steps.tsv"
        with tsv.open("a", encoding="utf-8") as fh:
            for entry in entries:
                fh.write(entry + "\n")


def write_github_outputs(lanes: list[LaneState], output_path: Path) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("a", encoding="utf-8") as fh:
        for lane in lanes:
            out_key = f"lane_{lane.spec.key.replace('-', '_')}"
            outcome = "success" if lane.status == "ok" else lane.status
            fh.write(f"{out_key}={outcome}\n")


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run independent CI lanes concurrently with grouped logs and memory tracking."
    )
    parser.add_argument(
        "--lane",
        action="append",
        nargs=4,
        metavar=("KEY", "LABEL", "TIMEOUT_S", "SCRIPT"),
        default=[],
        help="Add a lane (unique key, display label, timeout in seconds, bash script).",
    )
    parser.add_argument(
        "--reports-dir",
        default="",
        help="Reports directory for failed-steps.tsv (default: $CI_REPORTS_DIR or $RUNNER_TEMP/ci-reports).",
    )
    parser.add_argument(
        "--github-output",
        default="",
        help="Optional file to append lane_<key>=<outcome> lines (for example $GITHUB_OUTPUT).",
    )
    parser.add_argument(
        "--poll-interval",
        type=float,
        default=DEFAULT_POLL_INTERVAL,
        help="Polling and memory-sampling interval in seconds.",
    )
    parser.add_argument(
        "--kill-grace",
        type=float,
        default=DEFAULT_KILL_GRACE,
        help="Seconds between SIGTERM and SIGKILL when stopping timed-out or cancelled lanes.",
    )
    parser.add_argument(
        "--meminfo",
        default="/proc/meminfo",
        help="Path to meminfo file for available-memory sampling.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not args.lane:
        return 0

    specs: list[LaneSpec] = []
    seen_keys: set[str] = set()
    for key, label, timeout_raw, script in args.lane:
        if not LANE_KEY_RE.match(key):
            print(f"run-lanes: invalid lane key {key!r}", file=sys.stderr)
            return 2
        if key in seen_keys:
            print(f"run-lanes: duplicate lane key {key!r}", file=sys.stderr)
            return 2
        try:
            timeout_s = float(timeout_raw)
        except ValueError:
            print(f"run-lanes: invalid timeout {timeout_raw!r} for lane {key}", file=sys.stderr)
            return 2
        if timeout_s <= 0:
            print(f"run-lanes: timeout must be > 0 for lane {key}", file=sys.stderr)
            return 2
        seen_keys.add(key)
        specs.append(LaneSpec(key=key, label=label, timeout_s=timeout_s, script=script))

    reports_dir = Path(
        args.reports_dir
        or os.environ.get("CI_REPORTS_DIR")
        or os.path.join(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir(), "ci-reports")
    )
    meminfo_path = Path(args.meminfo)
    poll_interval = max(0.02, args.poll_interval)
    kill_grace = max(0.0, args.kill_grace)
    in_gha = os.environ.get("GITHUB_ACTIONS") == "true"

    cancel_sig: list[int] = []

    def on_cancel(signum: int, _frame: object) -> None:
        if not cancel_sig:
            cancel_sig.append(signum)

    prev_term = signal.signal(signal.SIGTERM, on_cancel)
    prev_int = signal.signal(signal.SIGINT, on_cancel)

    tmp_root = Path(
        tempfile.mkdtemp(
            prefix="ci-lanes-",
            dir=os.environ.get("RUNNER_TEMP") or tempfile.gettempdir(),
        )
    )
    lanes: list[LaneState] = []
    active: list[LaneState] = []
    mem_total_kib: int | None = None
    min_avail_all_kib: int | None = None
    min_avail_overlap_kib: int | None = None
    overlap_samples = 0

    def sample_memory(active_count: int) -> None:
        nonlocal mem_total_kib, min_avail_all_kib, min_avail_overlap_kib, overlap_samples
        reading = read_meminfo_kib(meminfo_path)
        if reading is None:
            return
        total_kib, avail_kib = reading
        mem_total_kib = total_kib
        if min_avail_all_kib is None or avail_kib < min_avail_all_kib:
            min_avail_all_kib = avail_kib
        if active_count >= 2:
            overlap_samples += 1
            if min_avail_overlap_kib is None or avail_kib < min_avail_overlap_kib:
                min_avail_overlap_kib = avail_kib

    try:
        base_env = os.environ.copy()
        base_env["CI_REPORTS_DIR"] = str(reports_dir)

        for index, spec in enumerate(specs):
            log_path = tmp_root / f"{index:02d}-{spec.key}.log"
            failed_tsv = tmp_root / f"{index:02d}-{spec.key}.failed.tsv"
            lane = LaneState(spec=spec, log_path=log_path, failed_tsv_path=failed_tsv)
            lanes.append(lane)
            if cancel_sig:
                lane.started_mono = lane.ended_mono = time.monotonic()
                lane.started_utc = lane.ended_utc = utc_now_str()
                lane.status = "cancelled"
                lane.exit_code = 128 + cancel_sig[0]
                continue

            lane_env = base_env.copy()
            lane_env["CI_FAILED_STEPS_FILE"] = str(failed_tsv)
            lane_env["CI_FAILED_STEPS_REPORTS_DIR"] = str(reports_dir)
            lane.started_mono = time.monotonic()
            lane.started_utc = utc_now_str()
            try:
                with log_path.open("wb") as log_fh:
                    proc = subprocess.Popen(
                        ["bash", "-c", spec.script],
                        stdin=subprocess.DEVNULL,
                        stdout=log_fh,
                        stderr=subprocess.STDOUT,
                        start_new_session=True,
                        env=lane_env,
                    )
                lane.proc = proc
                lane.pgid = proc.pid
                lane.status = "running"
                active.append(lane)
            except OSError as exc:
                lane.ended_mono = time.monotonic()
                lane.ended_utc = utc_now_str()
                lane.status = "spawn_error"
                lane.exit_code = 127 if exc.errno == errno.ENOENT else 1
                log_path.write_text(f"run-lanes: failed to start lane: {exc}\n", encoding="utf-8")

        sample_memory(len(active))

        while active:
            if cancel_sig:
                sig_num = cancel_sig[0]
                stop_lanes(active, kill_grace)
                for lane in active:
                    lane.exit_code = 128 + sig_num
                    finalize_lane(lane, cancelled=True)
                active.clear()
                break

            now = time.monotonic()
            still_active: list[LaneState] = []
            timed_out_now: list[LaneState] = []

            for lane in active:
                assert lane.proc is not None
                exited = (
                    leader_exited_no_reap(lane.proc.pid)
                    if hasattr(os, "waitid")
                    else lane.proc.poll() is not None
                )
                if exited:
                    cleanup_exited_pgroup(lane, kill_grace)
                    finalize_lane(lane)
                elif now - lane.started_mono >= lane.spec.timeout_s:
                    timed_out_now.append(lane)
                else:
                    still_active.append(lane)

            if timed_out_now:
                stop_lanes(timed_out_now, kill_grace)
                for lane in timed_out_now:
                    finalize_lane(lane, timed_out=True)

            active = still_active
            sample_memory(len(active))
            if active and not cancel_sig:
                time.sleep(poll_interval)

        # Print each lane's output grouped in lane order so logs are never interleaved.
        for lane in lanes:
            duration = max(0.0, lane.ended_mono - lane.started_mono)
            header = (
                f"Lane: {lane.spec.label} [{lane.spec.key}] "
                f"({lane.status}, exit {lane.exit_code}, {duration:.1f}s)"
            )
            if in_gha:
                print(f"::group::{header}", flush=True)
                stream_log_to_stdout(lane.log_path)
                print("::endgroup::", flush=True)
                if lane.status != "ok":
                    print(f"::error::{header}", flush=True)
            else:
                print(f"=== {header} ===", flush=True)
                stream_log_to_stdout(lane.log_path)

        print("=== Parallel lanes summary ===", flush=True)
        for lane in lanes:
            duration = max(0.0, lane.ended_mono - lane.started_mono)
            extra = f" signal={lane.signal_name}" if lane.signal_name else ""
            print(
                f"lane={lane.spec.key} status={lane.status} rc={lane.exit_code}{extra} "
                f"start={lane.started_utc} end={lane.ended_utc} duration={duration:.1f}s",
                flush=True,
            )

        if mem_total_kib is not None:
            total_gib = mem_total_kib / KIB_PER_GIB
            if min_avail_overlap_kib is not None:
                avail_gib = min_avail_overlap_kib / KIB_PER_GIB
                used_gib = max(0.0, total_gib - avail_gib)
                print(
                    f"memory: total={total_gib:.2f} GiB "
                    f"min_available_overlap={avail_gib:.2f} GiB "
                    f"peak_used_overlap={used_gib:.2f} GiB "
                    f"samples={overlap_samples}",
                    flush=True,
                )
            elif min_avail_all_kib is not None:
                avail_gib = min_avail_all_kib / KIB_PER_GIB
                used_gib = max(0.0, total_gib - avail_gib)
                print(
                    f"memory: total={total_gib:.2f} GiB "
                    f"min_available={avail_gib:.2f} GiB "
                    f"peak_used={used_gib:.2f} GiB (no overlap)",
                    flush=True,
                )

        if not cancel_sig:
            record_failures(lanes, reports_dir)
        if args.github_output:
            write_github_outputs(lanes, Path(args.github_output))

        if cancel_sig:
            return 128 + cancel_sig[0]
        failed = [lane for lane in lanes if lane.status != "ok"]
        if failed:
            return failed[0].exit_code or 1
        return 0
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
