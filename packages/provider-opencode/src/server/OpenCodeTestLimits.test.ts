// oxlint-disable effecttsgo/node-builtin-import -- Exercise the user manager and process isolation with fixture commands.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import {
  makeTestLimits,
  testLimitOutcome,
  testLimitsCommand,
  testLimitsReady,
} from "./OpenCodeTestLimits.ts";

const python = "/usr/bin/python3";
const control = "/usr/bin/systemctl";
const pause = "import signal; signal.pause()";
const manager = NodeChildProcess.spawnSync(
  control,
  ["--user", "show", "-p", "Version", "--value"],
  {
    env: makeTestLimits(".").env,
    encoding: "utf8",
  },
);
const unavailable = manager.status !== 0 ? "systemd user manager unavailable" : undefined;

function launch(
  code: string,
  input?: {
    readonly seconds?: number;
    readonly memoryBytes?: number;
    readonly argv?: (args: string[]) => string[];
    readonly sandboxArgs?: string[];
    readonly extraFd?: number;
  },
) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-test-unit-"));
  const limits = makeTestLimits(directory, {
    fixture: true,
    seconds: input?.seconds ?? 6,
    ...(input?.memoryBytes === undefined ? {} : { memoryBytes: input.memoryBytes }),
  });
  NodeFS.writeFileSync(NodePath.join(directory, "test-limits.py"), limits.supervisor);
  const command = input?.sandboxArgs === undefined ? python : "/usr/bin/bwrap";
  const args = limits.args(command, [...(input?.sandboxArgs ?? []), "-IS", "-c", code]);
  const unit = args.find((arg) => arg.startsWith("--unit="))!.slice("--unit=".length);
  const child = NodeChildProcess.spawn(testLimitsCommand, input?.argv?.(args) ?? args, {
    env: limits.env,
    stdio: ["pipe", "pipe", "pipe", input?.extraFd ?? "ignore"],
  });
  const { stdin, stdout, stderr: diagnostic } = child;
  if (!stdin || !stdout || !diagnostic) throw new Error("Missing fixture pipes");
  stdin.on("error", () => {});
  let stderr = "";
  diagnostic.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? -1));
  });
  const lines = NodeReadline.createInterface({ input: stdout })[Symbol.asyncIterator]();
  const result = NodePath.join(directory, "result");
  const exit = Effect.promise(() => exited);
  return {
    child,
    stdin,
    stdout,
    limits,
    exit,
    directory,
    result,
    loadState: () =>
      NodeChildProcess.spawnSync(
        control,
        ["--user", "show", "--property=LoadState", "--value", unit],
        { env: limits.env, encoding: "utf8" },
      ).stdout.trim(),
    signalMain: (signal: string) =>
      NodeChildProcess.execFileSync(
        control,
        ["--user", "kill", "--kill-whom=main", `--signal=${signal}`, unit],
        { env: limits.env },
      ),
    async start() {
      expect((await lines.next()).value, stderr).toBe(testLimitsReady.trimEnd());
      stdin.end("1");
    },
    async nextLine() {
      const line = (await lines.next()).value;
      expect(line, stderr).toBeTypeOf("string");
      return String(line);
    },
    waitForResult: Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          const check = () => {
            if (!NodeFS.existsSync(result)) return;
            resolve();
            watcher.close();
          };
          const watcher = NodeFS.watch(directory, { signal: AbortSignal.timeout(10_000) }, check);
          watcher.once("error", reject);
          watcher.once("close", () => reject(new Error("Fixture exited without a result")));
          check();
        }),
    ).pipe(Effect.andThen(limits.outcome)),
    dispose: Effect.sync(() => stdin.destroy()).pipe(
      Effect.andThen(limits.dispose()),
      Effect.ensuring(
        Effect.promise(async () => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          try {
            await exited;
          } finally {
            NodeFS.rmSync(directory, { recursive: true, force: true });
          }
        }),
      ),
    ),
  };
}

const fixture = (...args: Parameters<typeof launch>) =>
  Effect.acquireRelease(
    Effect.sync(() => launch(...args)),
    (job) => job.dispose,
  );

const detachedWorker = `
import os, signal
reader, writer = os.pipe()
parent = os.fork()
if parent == 0:
    os.setsid()
    if os.fork() == 0:
        os.write(writer, f"{os.getpid()} {os.getsid(0)}".encode())
        signal.pause()
    os._exit(0)
os.waitpid(parent, 0)
print(os.read(reader, 100).decode(), parent, flush=True)
signal.pause()
`;

function processStat(pid: string) {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.split(" ");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

it("uses the production limits for memory, swap, CPUs, tasks and runtime", () => {
  const limits = makeTestLimits("/fixture");
  expect(limits.args(python, [])).toEqual(
    expect.arrayContaining([
      "--property=MemoryMax=4294967296",
      "--property=MemorySwapMax=0",
      "--property=CPUQuota=200%",
      "--property=CPUQuotaPeriodSec=100ms",
      "--property=TasksMax=512",
      "--property=RuntimeMaxSec=7200s",
      "--property=KillMode=control-group",
      "--property=KillSignal=SIGKILL",
    ]),
  );
});

it("distinguishes a clean stop before its deadline from late, killed, missing and cancelled results", () => {
  expect(testLimitOutcome("success 0 999999999 42\n", 1)).toEqual({
    outcome: "completed",
    durationMs: 999.999999,
    peakMemoryBytes: 42,
  });
  expect(testLimitOutcome("success 0 1000000000 42\n", 1).outcome).toBe("time-limit");
  expect(testLimitOutcome("oom-kill KILL 100 42\n", 1).outcome).toBe("memory-limit");
  expect(testLimitOutcome("success 2 100 42\n", 1).outcome).toBe("cancelled");
  expect(testLimitOutcome("", 1).outcome).toBe("safety-failure");
});

describe.skipIf(unavailable !== undefined)(
  unavailable === undefined
    ? "OpenCode test user units"
    : `OpenCode test user units (${unavailable})`,
  () => {
    it.live.each(["finish", "deadline", "dispose"] as const)(
      "stops re-parented descendants after %s",
      (end) =>
        Effect.gen(function* () {
          const job = yield* fixture(detachedWorker, { seconds: end === "deadline" ? 1 : 6 });
          yield* Effect.promise(job.start);
          const [pid = "", session, detachedParent] = (yield* Effect.promise(job.nextLine)).split(
            " ",
          );
          const stat = processStat(pid);
          expect(stat?.[1]).not.toBe(detachedParent);
          expect(stat?.[3]).toBe(session);
          expect(stat?.[0]).not.toBe("Z");
          const result =
            end === "finish"
              ? yield* job.limits.finish(job.exit)
              : end === "dispose"
                ? yield* job.limits.dispose(job.exit)
                : yield* job.waitForResult;
          expect(result?.outcome).toBe(
            end === "finish" ? "completed" : end === "dispose" ? "cancelled" : "time-limit",
          );
          yield* job.exit;
          expect([undefined, "Z", "X"]).toContain(processStat(pid)?.[0]);
        }),
    );

    it.live.each(["SIGKILL", "SIGSTOP"] as const)(
      "hits the deadline when its launcher receives %s",
      (signal) =>
        Effect.gen(function* () {
          const job = yield* fixture(
            "import signal; print('running', flush=True); signal.pause()",
            {
              seconds: 1,
            },
          );
          yield* Effect.promise(job.start);
          expect(yield* Effect.promise(job.nextLine)).toBe("running");
          expect(job.child.kill(signal)).toBe(true);
          expect(yield* job.waitForResult).toMatchObject({
            outcome: "time-limit",
            durationMs: expect.any(Number),
            peakMemoryBytes: expect.any(Number),
          });
        }),
    );

    it.live(
      "blocks host service sockets and cgroups and drops manager environment and extra descriptors",
      () =>
        Effect.gen(function* () {
          const uid = process.getuid?.();
          const abstract = `t3-test-${NodeCrypto.randomUUID()}`;
          const host = NodeNet.createServer();
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                host.once("error", reject);
                host.listen(`\0${abstract}`, resolve);
              }),
          );
          const fd = NodeFS.openSync("/dev/null", "r");
          try {
            const job = yield* fixture(
              `
import errno, os, signal, socket
for name in ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "NOTIFY_SOCKET", "LISTEN_FDS"):
    assert name not in os.environ, name
for address in ("/run/user/${uid}/bus", "/run/user/${uid}/systemd/private", "/run/dbus/system_bus_socket", "/run/systemd/private", "\\0${abstract}"):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        try:
            client.connect(address)
        except OSError:
            continue
        raise AssertionError(address)
try:
    os.close(os.open("/sys/fs/cgroup/cgroup.subtree_control", os.O_WRONLY))
except OSError:
    pass
else:
    raise AssertionError("cgroup control file open for writing")
try:
    os.fstat(3)
except OSError as error:
    assert error.errno == errno.EBADF
else:
    raise AssertionError("extra descriptor inherited")
print("isolated", flush=True)
signal.pause()
`,
              {
                extraFd: fd,
                argv: (args) => {
                  args.splice(
                    args.indexOf("--"),
                    0,
                    "--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/fixture-bus",
                  );
                  return args;
                },
                sandboxArgs: [
                  "--unshare-all",
                  "--unshare-user",
                  "--disable-userns",
                  "--cap-drop",
                  "ALL",
                  "--new-session",
                  "--die-with-parent",
                  "--proc",
                  "/proc",
                  "--remount-ro",
                  "/proc",
                  "--dev",
                  "/dev",
                  "--tmpfs",
                  "/tmp",
                  "--ro-bind",
                  "/usr",
                  "/usr",
                  "--symlink",
                  "usr/lib",
                  "/lib",
                  "--symlink",
                  "usr/lib64",
                  "/lib64",
                  "--clearenv",
                  "--remount-ro",
                  "/",
                  "--",
                  python,
                ],
              },
            );
            yield* Effect.promise(job.start);
            expect(yield* Effect.promise(job.nextLine)).toBe("isolated");
            expect((yield* job.limits.finish(job.exit)).outcome).toBe("completed");
          } finally {
            NodeFS.closeSync(fd);
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve, reject) =>
                  host.close((error) => (error ? reject(error) : resolve())),
                ),
            );
          }
        }),
    );

    it.live("refuses a finish requested after timeout", () =>
      Effect.gen(function* () {
        const job = yield* fixture(pause, { seconds: 0.5 });
        yield* Effect.promise(job.start);
        yield* job.exit;
        expect((yield* job.limits.finish(job.exit)).outcome).toBe("time-limit");
      }),
    );

    it.live("collects a failed unit while keeping its result record", () =>
      Effect.gen(function* () {
        const job = yield* fixture("pass");
        yield* Effect.promise(job.start);
        expect(yield* job.exit).not.toBe(0);
        expect(yield* job.waitForResult).toMatchObject({
          outcome: "safety-failure",
          durationMs: expect.any(Number),
          peakMemoryBytes: expect.any(Number),
        });
        expect(job.loadState()).toBe("not-found");
      }),
    );

    it.live("waits for the release byte before allowing a clean finish", () =>
      Effect.gen(function* () {
        const job = yield* fixture("import signal; print('running', flush=True); signal.pause()");
        expect(yield* Effect.promise(job.nextLine)).toBe(testLimitsReady.trimEnd());
        expect((yield* job.limits.finish(job.exit)).outcome).toBe("safety-failure");
        expect(NodeFS.existsSync(job.result)).toBe(false);
        yield* Effect.sync(() => job.stdin.end("1"));
        expect(yield* Effect.promise(job.nextLine)).toBe("running");
        expect((yield* job.limits.finish(job.exit)).outcome).toBe("completed");
      }),
    );

    it.live("does not accept a completed record unless this finish requested the stop", () =>
      Effect.gen(function* () {
        const job = yield* fixture(pause);
        yield* Effect.promise(job.start);
        job.signalMain("USR1");
        expect(yield* job.exit).toBe(0);
        expect((yield* job.limits.outcome).outcome).toBe("completed");
        expect((yield* job.limits.finish(job.exit)).outcome).toBe("safety-failure");
      }),
    );

    it.live("does not accept a completed record with an unsuccessful launcher exit", () =>
      Effect.gen(function* () {
        const job = yield* fixture("import signal; print('running', flush=True); signal.pause()");
        yield* Effect.promise(job.start);
        expect(yield* Effect.promise(job.nextLine)).toBe("running");
        const failedExit = job.exit.pipe(Effect.as(1));
        expect((yield* job.limits.finish(failedExit)).outcome).toBe("safety-failure");
        expect((yield* job.limits.outcome).outcome).toBe("completed");
      }),
    );

    it.live("refuses a pending finish when the deadline wins", () =>
      Effect.gen(function* () {
        const job = yield* fixture("import signal; print('running', flush=True); signal.pause()", {
          seconds: 1,
        });
        yield* Effect.promise(job.start);
        expect(yield* Effect.promise(job.nextLine)).toBe("running");
        job.signalMain("STOP");
        expect((yield* job.limits.finish(job.exit)).outcome).toBe("time-limit");
      }),
    );

    it.live("refuses a finish after a memory limit kill", () =>
      Effect.gen(function* () {
        const job = yield* fixture("items = [bytearray(128 * 1024 * 1024)]", {
          memoryBytes: 64 * 1024 * 1024,
        });
        yield* Effect.promise(job.start);
        yield* job.exit;
        expect(yield* job.limits.finish(job.exit)).toMatchObject({
          outcome: "memory-limit",
          durationMs: expect.any(Number),
          peakMemoryBytes: expect.any(Number),
        });
      }),
    );

    it.live(
      "refuses a finish after the workload exits on its own, including if its record is lost",
      () =>
        Effect.gen(function* () {
          const job = yield* fixture("pass");
          yield* Effect.promise(job.start);
          yield* job.exit;
          expect((yield* job.limits.finish(job.exit)).outcome).toBe("safety-failure");
          NodeFS.unlinkSync(job.result);
          expect((yield* job.limits.finish(job.exit)).outcome).toBe("safety-failure");
        }),
    );

    it.live.each([
      ["invalid-unit", "TasksMax=512", "MissingFixtureProperty=1"],
      ["tasks mismatch", "TasksMax=512", "TasksMax=511"],
      ["memory mismatch", "MemoryMax=4294967296", "MemoryMax=3221225472"],
      ["swap mismatch", "MemorySwapMax=0", "MemorySwapMax=1M"],
      ["CPU mismatch", "CPUQuota=200%", "CPUQuota=100%"],
    ] as const)("releases no workload for %s", ([, from, to]) =>
      Effect.gen(function* () {
        const job = yield* fixture("import pathlib; pathlib.Path('launched').touch()", {
          argv: (args) =>
            args.map((arg) => (arg === `--property=${from}` ? `--property=${to}` : arg)),
        });
        const stdout: Buffer[] = [];
        job.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
        job.stdin.end("1");
        expect(yield* job.exit).not.toBe(0);
        expect(Buffer.concat(stdout).toString("utf8")).not.toContain(testLimitsReady.trimEnd());
        expect(NodeFS.existsSync(NodePath.join(job.directory, "launched"))).toBe(false);
        expect(yield* job.limits.admitted).toBe(false);
        expect((yield* job.limits.outcome).outcome).toBe("not-started");
      }),
    );
  },
);
