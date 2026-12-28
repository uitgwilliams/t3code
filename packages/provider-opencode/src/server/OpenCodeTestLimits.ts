// oxlint-disable effecttsgo/node-builtin-import -- The user manager and its kernel accounting are Linux-specific.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const memory = 4 * 1024 ** 3;
const duration = 2 * 60 * 60;
export const testLimitsReady = "OpenCode trial limits verified\n";

const supervisor = (memoryBytes: number) =>
  `
import os, pathlib, signal, socket, subprocess, sys, time
group = pathlib.Path("/sys/fs/cgroup" + pathlib.Path("/proc/self/cgroup").read_text().strip().removeprefix("0::"))
clock = time.monotonic_ns
if len(sys.argv) == 1:
    started = pathlib.Path("started")
    if not started.exists():
        sys.exit()
    elapsed = clock() - int(started.read_text().splitlines()[0])
    peak = (group / "memory.peak").read_text().strip()
    result = os.environ["SERVICE_RESULT"]
    status = os.environ.get("EXIT_STATUS", "-")
    pending = pathlib.Path("result.pending")
    pending.write_text(f"{result} {status} {elapsed} {peak}\\n")
    pending.replace("result")
    sys.exit()
expected = {"memory.max": "${memoryBytes}", "memory.swap.max": "0", "cpu.max": "200000 100000", "pids.max": "512"}
if any((group / name).read_text().strip() != value for name, value in expected.items()):
    sys.exit(1)
signal.signal(signal.SIGUSR1, lambda *_: os._exit(0))
signal.signal(signal.SIGUSR2, lambda *_: os._exit(2))
pathlib.Path("started").write_text(f"{clock()}\\n{group}\\n")
with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notify:
    address = os.environ["NOTIFY_SOCKET"]
    notify.connect("\\0" + address[1:] if address.startswith("@") else address)
    notify.sendall(b"READY=1")
print(${JSON.stringify(testLimitsReady.trimEnd())}, flush=True)
if os.read(0, 1) == b"1":
    pathlib.Path("released").touch()
    subprocess.call(sys.argv[1:], env={}, close_fds=True)
sys.exit(1)
`.trim();

const python = "/usr/bin/python3";
export const testLimitsCommand = "/usr/bin/systemd-run";

export function testLimitOutcome(record: string, seconds: number) {
  const match = /^([a-z-]+) ([A-Z0-9-]+) (\d+) (\d+)\n$/.exec(record);
  if (match === null) return { outcome: "safety-failure" } as const;
  const [, result, status, elapsed, peak] = match;
  const durationMs = Number(elapsed) / 1e6;
  const peakMemoryBytes = Number(peak);
  const outcome =
    result === "oom-kill"
      ? "memory-limit"
      : result === "timeout" || durationMs >= seconds * 1000
        ? "time-limit"
        : result === "success" && status === "0"
          ? "completed"
          : result === "success" && status === "2"
            ? "cancelled"
            : "safety-failure";
  return { outcome, durationMs, peakMemoryBytes } as const;
}

export function makeTestLimits(
  directory: string,
  options?: { readonly seconds?: number; readonly memoryBytes?: number; readonly fixture?: true },
) {
  const seconds = options?.seconds ?? duration;
  const memoryBytes = options?.memoryBytes ?? memory;
  const prefix = options?.fixture === true ? "t3-opencode-test-fixture" : "t3-opencode-test";
  const unit = `${prefix}-${NodeCrypto.randomUUID()}.service`;
  const env = { XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}`, LC_ALL: "C" };
  const control = (args: string[]) =>
    Effect.promise((signal) =>
      exec("/usr/bin/systemctl", ["--user", "--no-ask-password", ...args, unit], {
        env,
        signal,
        timeout: 8_000,
      }).then(
        () => true,
        () => false,
      ),
    );
  const read = (name: string) =>
    Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(directory, name), "utf8").catch(() => undefined),
    );
  const admitted = read("started").pipe(Effect.map((text) => text !== undefined));
  const empty = Effect.gen(function* () {
    const group = (yield* read("started"))?.split("\n")[1];
    if (!group?.startsWith("/sys/fs/cgroup/") || NodePath.basename(group) !== unit) return false;
    return yield* Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(group, "cgroup.events"), "utf8").then(
        (events) => events.split("\n").includes("populated 0"),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      ),
    );
  });
  const outcome = Effect.gen(function* () {
    const text = yield* read("result");
    if (text !== undefined) return testLimitOutcome(text, seconds);
    return { outcome: (yield* admitted) ? "safety-failure" : "not-started" } as const;
  });
  const end = Effect.fn("OpenCodeTestLimits.end")(function* (
    signal: "USR1" | "USR2",
    exit: Effect.Effect<number>,
  ) {
    const requested = yield* control(["kill", "--kill-whom=main", `--signal=${signal}`]);
    const status = yield* exit.pipe(Effect.timeoutOption("8 seconds"));
    const measured = yield* outcome;
    return measured.outcome === "completed" &&
      (signal !== "USR1" || !requested || Option.getOrNull(status) !== 0 || !(yield* empty))
      ? { ...measured, outcome: "safety-failure" as const }
      : measured;
  });
  return {
    directory,
    env,
    supervisor: supervisor(memoryBytes),
    args: (command: string, args: ReadonlyArray<string>) => [
      "--user",
      "--quiet",
      "--no-ask-password",
      "--pipe",
      "--wait",
      "--collect",
      "--expand-environment=no",
      `--unit=${unit}`,
      `--working-directory=${directory}`,
      "--property=Type=notify",
      "--property=NotifyAccess=main",
      "--property=TimeoutStartSec=15s",
      `--property=MemoryMax=${memoryBytes}`,
      "--property=MemorySwapMax=0",
      "--property=OOMPolicy=kill",
      "--property=CPUQuota=200%",
      "--property=CPUQuotaPeriodSec=100ms",
      "--property=TasksMax=512",
      "--property=KillMode=control-group",
      "--property=KillSignal=SIGKILL",
      "--property=SuccessExitStatus=2",
      `--property=RuntimeMaxSec=${seconds}s`,
      `--property=ExecStopPost=${python} -IS ./test-limits.py`,
      "--",
      python,
      "-IS",
      "./test-limits.py",
      command,
      ...args,
    ],
    outcome,
    admitted,
    empty,
    finish: (exit: Effect.Effect<number>) =>
      read("released").pipe(
        Effect.flatMap((released) =>
          released === undefined
            ? Effect.succeed({ outcome: "safety-failure" as const })
            : end("USR1", exit),
        ),
      ),
    dispose: (exit?: Effect.Effect<number>) =>
      (exit === undefined ? Effect.void : end("USR2", exit)).pipe(
        Effect.ensuring(control(["stop"])),
      ),
  };
}
