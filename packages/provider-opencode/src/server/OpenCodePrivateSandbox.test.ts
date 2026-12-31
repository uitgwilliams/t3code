// oxlint-disable effecttsgo/node-builtin-import -- The probes exercise real Linux namespaces and host Unix listeners.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import * as Sandbox from "./OpenCodePrivateSandbox.ts";

const canRunSandbox =
  HostProcess.Platform.defaultValue() === "linux" &&
  HostProcess.Architecture.defaultValue() === "x64" &&
  (NodeFS.existsSync("/usr/bin/bwrap") ||
    ["true", "1"].includes(HostProcess.Environment.defaultValue().CI ?? ""));
const realPin = HostProcess.Environment.defaultValue().T3_OPENCODE_REAL_BINARY?.trim();

class ProbeFailure extends Schema.TaggedError<ProbeFailure>()("ProbeFailure", {
  message: Schema.String,
  cause: Schema.Unknown,
}) {}

function verdict(program: Buffer, arch: number, syscall: number, family: number) {
  let accumulator = 0;
  for (let pc = 0; pc < program.length;) {
    const value = program.readUInt32LE(pc + 4);
    const whenTrue = program.readUInt8(pc + 2);
    const whenFalse = program.readUInt8(pc + 3);
    switch (program.readUInt16LE(pc)) {
      case 0x20:
        accumulator = value === 0 ? syscall : value === 4 ? arch : family;
        pc += 8;
        break;
      case 0x15:
        pc += 8 * (1 + (accumulator === value ? whenTrue : whenFalse));
        break;
      case 0x45:
        pc += 8 * (1 + ((accumulator & value) !== 0 ? whenTrue : whenFalse));
        break;
      case 0x06:
        return value;
      default:
        throw new Error("Unexpected BPF instruction");
    }
  }
  throw new Error("BPF program has no verdict");
}

it("permits only the four socket families and rejects alternate ABIs and io_uring", () => {
  const program = Sandbox.socketFilter();
  const allow = 0x7fff0000;
  const eperm = 0x00050001;
  const kill = 0x80000000;
  const x64 = 0xc000003e;
  for (const syscall of [41, 53]) {
    for (let family = 0; family < 256; ++family) {
      assert.equal(
        verdict(program, x64, syscall, family),
        [1, 2, 10, 16].includes(family) ? allow : eperm,
      );
    }
  }
  assert.equal(verdict(program, x64, 41, 0xffffffff), eperm);
  for (const syscall of [425, 426, 427, 0x40000029, 0x40000000]) {
    assert.equal(verdict(program, x64, syscall, 1), eperm);
  }
  assert.equal(verdict(program, 0x40000003, 102, 1), kill);
  assert.equal(verdict(program, 0xc00000b7, 198, 1), kill);
  assert.equal(verdict(program, x64, 0, 0), allow);
});

it("refuses a missing or disabled user-namespace restriction and non-x86-64 hosts", () => {
  assert.doesNotThrow(() => Sandbox.checkHost("linux", "x64", "1\n"));
  for (const reading of ["", "0\n", "on", "2", "1\n0"]) {
    assert.throws(() => Sandbox.checkHost("linux", "x64", reading), /^private-check-failed$/);
  }
  assert.throws(() => Sandbox.checkHost("linux", "arm64", "1"), /^private-check-failed$/);
  assert.throws(() => Sandbox.checkHost("darwin", "x64", "1"), /^private-check-failed$/);
});

it("accepts only neutral runtime mounts and system tool overlays", () => {
  const runtime = "/run/user/1234";
  const job = `${runtime}/t3-priv-${"a".repeat(32)}`;
  const mounts = [
    "10 1 8:1 / / rw - ext4 /dev/sda1 rw",
    `11 10 0:42 / ${runtime} rw - tmpfs tmpfs rw`,
    "12 10 8:1 /usr/local/libexec/mv /usr/bin/mv ro - ext4 /dev/sda1 rw",
  ].join("\n");
  assert.doesNotThrow(() => Sandbox.checkMounts(mounts, runtime, job));
  for (const invalid of [
    mounts.replace("/usr/local/libexec/mv", "/home/example/mv"),
    mounts.replace("/usr/bin/mv", `${job}/work/nested`),
    mounts.replace(`/ ${runtime}`, `/home/example ${runtime}`),
    mounts.replace("ext4 /dev/sda1", "overlay overlay"),
  ]) {
    assert.throws(() => Sandbox.checkMounts(invalid, runtime, job), /^private-check-failed$/);
  }
});

it("binds only the claims writable over the workspace and pins the model socket separately", () => {
  const options = Sandbox.sandboxOptions({
    password: Redacted.make("fixture"),
    work: 8,
    modelSocket: 9,
    privateDirectories: [10, 11, 12, 13, 14, 15],
    claims: [
      ["one.ts", 16],
      ["nested/two.ts", 17],
    ],
  });
  const workspace = options.indexOf("/workspace");
  assert.deepEqual(options.slice(workspace - 2, workspace + 7), [
    "--ro-bind-fd",
    "8",
    "/workspace",
    "--bind-fd",
    "16",
    "/workspace/one.ts",
    "--bind-fd",
    "17",
    "/workspace/nested/two.ts",
  ]);
  const model = options.indexOf("/model.sock");
  assert.deepEqual(options.slice(model - 2, model + 1), ["--ro-bind-fd", "9", "/model.sock"]);
  const binary = options.indexOf("/opencode");
  assert.deepEqual(options.slice(binary - 4, binary), ["--perms", "0555", "--file", "6"]);
  assert.isBelow(binary, options.length - 4);
  assert.deepEqual(options.slice(-4, -2), ["--remount-ro", "/"]);
  assert.isFalse(options.includes("--share-net"));
  assert.isFalse(options.includes("--unshare-user-try"));
  assert.equal(options.filter((option) => option === "--unshare-all").length, 1);
  assert.equal(options.at(-2), "--seccomp");
  assert.deepEqual(
    options.flatMap((option, index) => {
      if (["--proc", "--tmpfs"].includes(option)) return [options.slice(index, index + 2)];
      if (
        ["--ro-bind", "--dev-bind", "--ro-bind-fd", "--bind-fd", "--symlink", "--file"].includes(
          option,
        )
      )
        return [options.slice(index, index + 3)];
      return [];
    }),
    [
      ["--proc", "/proc"],
      ["--ro-bind", "/usr", "/usr"],
      ["--tmpfs", "/usr/local"],
      ["--symlink", "usr/bin", "/bin"],
      ["--symlink", "usr/lib", "/lib"],
      ["--symlink", "usr/lib64", "/lib64"],
      ["--dev-bind", "/dev/null", "/dev/null"],
      ["--ro-bind-fd", "8", "/workspace"],
      ["--bind-fd", "16", "/workspace/one.ts"],
      ["--bind-fd", "17", "/workspace/nested/two.ts"],
      ...["home", "config", "data", "cache", "state", "temp"].map((dir, index) => [
        "--bind-fd",
        String(10 + index),
        dir === "temp" ? "/tmp" : "/private/" + dir,
      ]),
      ["--ro-bind-fd", "9", "/model.sock"],
      ["--file", "6", "/opencode"],
      ["--file", "7", "/bootstrap.py"],
    ],
  );
});

async function listen(
  server: NodeNet.Server,
  address: NodeNet.ListenOptions,
  cleanup: AsyncDisposableStack,
) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => {
      server.off("error", reject);
      resolve();
    });
  });
  cleanup.defer(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return server;
}

function readSocket(path: string, request: string) {
  return new Promise<string>((resolve, reject) => {
    const socket = NodeNet.createConnection(path);
    let output = "";
    socket.setTimeout(3_000, () => socket.destroy(new Error("Local probe timed out")));
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(request));
    socket.on("data", (chunk: string) => {
      output += chunk;
    });
    socket.once("error", reject);
    socket.once("end", () => resolve(output));
  });
}

async function fixture(cleanup: AsyncDisposableStack, holdModel = false) {
  const jobDirectory = `/run/user/${process.getuid?.()}/t3-priv-${NodeCrypto.randomBytes(16).toString("hex")}`;
  await NodeFSP.mkdir(jobDirectory, { mode: 0o700 });
  cleanup.defer(() => NodeFSP.rm(jobDirectory, { recursive: true, force: true }));
  const createDir = (directory: string) =>
    NodeFSP.mkdir(NodePath.join(jobDirectory, directory), { mode: 0o700 });
  for (const dir of [
    "work",
    "work/nested",
    "private",
    "sockets",
    ...["home", "config", "data", "cache", "state", "temp"].map((name) => `private/${name}`),
  ]) {
    await createDir(dir);
  }
  const modelSocket = `${jobDirectory}/sockets/model.sock`;
  const controlPath = Sandbox.controlAddress(jobDirectory);
  let modelConnections = 0;
  let decoyConnections = 0;
  await listen(
    NodeNet.createServer({ allowHalfOpen: holdModel }, (socket) => {
      ++modelConnections;
      if (holdModel) {
        cleanup.defer(() => {
          socket.destroy();
        });
        socket.write("model-fixture");
      } else socket.end("model-fixture");
    }),
    { path: modelSocket },
    cleanup,
  );
  const decoy = () =>
    NodeNet.createServer((socket) => {
      ++decoyConnections;
      socket.end("decoy-fixture");
    });
  const loopback = await listen(decoy(), { host: "127.0.0.1", port: 0 }, cleanup);
  await listen(decoy(), { path: `${controlPath}-decoy` }, cleanup);
  await listen(decoy(), { path: `${jobDirectory}/sockets/decoy.sock` }, cleanup);

  const control = await listen(NodeNet.createServer(), { path: controlPath }, cleanup);
  // Node exposes listening descriptors only on its native handle. The host
  // relinquishes this accept loop before any client connects.
  const controlListenerFd = (control as NodeNet.Server & { _handle?: { fd: number } })._handle?.fd;
  assert.isNumber(controlListenerFd);
  const address = loopback.address() as NodeNet.AddressInfo;
  return {
    input: {
      jobDirectory,
      modelSocket,
      controlListenerFd: controlListenerFd!,
      claims: ["one.ts", "nested/two.ts"],
    },
    controlPath,
    closeAcceptLoop: () => control.close(),
    counts: () => [modelConnections, decoyConnections],
    loopbackPort: address.port,
    write: (name: string, contents: string) =>
      NodeFSP.writeFile(NodePath.join(jobDirectory, name), contents),
    read: (name: string) => NodeFSP.readFile(NodePath.join(jobDirectory, name), "utf8"),
  };
}

const probe = String.raw`#!/usr/bin/python3 -IS
import errno
import json
import os
import pathlib
import socket
import sys
import traceback

def report_error(error_type, error, frames):
    with (pathlib.Path(os.environ["XDG_STATE_HOME"]) / "probe-error").open("w") as report:
        traceback.print_exception(error_type, error, frames, file=report)

sys.excepthook = report_error

def denied(call, expected):
    try:
        call()
    except OSError as error:
        assert error.errno in expected, (error.errno, expected)
    else:
        raise AssertionError("operation unexpectedly succeeded")

fds = [int(fd) for fd in os.listdir("/proc/self/fd") if os.path.exists("/proc/self/fd/" + fd)]
assert sorted(fds) == [0, 1, 2], fds
assert os.uname().nodename == "private"
assert os.getcwd() == "/workspace"
assert os.environ.get("XDG_RUNTIME_DIR") is None
assert os.environ["OPENCODE_DISABLE_PROJECT_CONFIG"] == "1"
config = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])
assert config["share"] == "disabled" and config["update"] == "disable"
assert config["plugins"] == [] and config["mcp"] == {}
assert [rule["action"] for rule in config["permissions"]] == ["*", "read", "glob", "grep", "edit"]
assert [rule["effect"] for rule in config["permissions"]] == ["deny"] + ["allow"] * 4

state = pathlib.Path(os.environ["XDG_STATE_HOME"])
(state / "mountinfo").write_text(pathlib.Path("/proc/self/mountinfo").read_text())
(state / "cmdline").write_bytes(pathlib.Path("/proc/1/cmdline").read_bytes())

assert "CapEff:\t0000000000000000" in pathlib.Path("/proc/self/status").read_text()
assert "Seccomp:\t2" in pathlib.Path("/proc/self/status").read_text()
binary = pathlib.Path("/opencode")
denied(lambda: binary.write_text("denied"), [errno.EROFS])
denied(binary.unlink, [errno.EROFS])
denied(lambda: binary.rename("/renamed"), [errno.EROFS])
denied(lambda: binary.chmod(0o777), [errno.EROFS])
denied(lambda: os.replace("/bootstrap.py", binary), [errno.EROFS])
for variable in ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "TMPDIR"]:
    (pathlib.Path(os.environ[variable]) / "marker").write_text(variable)
for claimed in ["one.ts", "nested/two.ts"]:
    pathlib.Path(claimed).write_text("changed " + claimed)
    denied(lambda: pathlib.Path(claimed).unlink(), [errno.EROFS, errno.EBUSY])
    denied(lambda: pathlib.Path(claimed).rename("moved"), [errno.EROFS, errno.EBUSY])
for path in ["unclaimed.ts", "new.ts", "/new", "/usr/new"]:
    denied(lambda: pathlib.Path(path).write_text("denied"), [errno.EROFS])
denied(lambda: pathlib.Path("unclaimed.ts").unlink(), [errno.EROFS])
denied(lambda: pathlib.Path("unclaimed.ts").rename("moved"), [errno.EROFS])
assert pathlib.Path("/proc/net/route").read_text().count("\n") == 1
assert not pathlib.Path("/etc/resolv.conf").exists()

import ctypes
libc = ctypes.CDLL(None, use_errno=True)
assert libc.unshare(0x10000000) == -1 and ctypes.get_errno() in [errno.EPERM, errno.ENOSPC, errno.EUSERS]
denied(lambda: socket.socket(40, socket.SOCK_STREAM), [errno.EPERM])
denied(lambda: socket.socketpair(40, socket.SOCK_STREAM), [errno.EPERM])
for syscall in [425, 426, 427, 0x40000029]:
    assert libc.syscall(syscall, 0, 0) == -1 and ctypes.get_errno() == errno.EPERM

denied(lambda: os.chmod("/model.sock", 0o777), [errno.EROFS])
for target in ["/model.sock", "/control.sock"]:
    denied(lambda: os.unlink(target), [errno.EBUSY, errno.EROFS, errno.ENOENT])
    with socket.socket(socket.AF_UNIX) as sock:
        denied(lambda: sock.bind(target), [errno.EADDRINUSE, errno.EROFS])
    denied(lambda: os.symlink("/tmp/decoy.sock", target), [errno.EEXIST, errno.EROFS])
    denied(lambda: os.link("/model.sock", target), [errno.EEXIST, errno.EROFS, errno.EXDEV])
    with socket.socket(socket.AF_UNIX) as sock:
        sock.bind("/tmp/decoy.sock")
        denied(lambda: os.replace("/tmp/decoy.sock", target), [errno.EROFS, errno.EXDEV, errno.EBUSY])
    os.unlink("/tmp/decoy.sock")

settings = json.loads(pathlib.Path("probe.json").read_text())
with socket.socket(socket.AF_INET) as sock:
    denied(lambda: sock.connect(("127.0.0.1", settings["port"])), [errno.ECONNREFUSED])
with socket.socket(socket.AF_INET) as sock:
    denied(lambda: sock.connect(("192.0.2.1", 80)), [errno.ENETUNREACH])
with socket.socket(socket.AF_UNIX) as sock:
    denied(lambda: sock.connect("\0" + settings["control"] + "-decoy"), [errno.ECONNREFUSED])
with socket.socket(socket.AF_UNIX) as sock:
    denied(lambda: sock.connect("/decoy.sock"), [errno.ENOENT])
# A same-name abstract listener is local to this network namespace.
with socket.socket(socket.AF_UNIX) as decoy, socket.socket(socket.AF_INET) as control:
    decoy.bind("\0" + settings["control"])
    decoy.listen()
    control.bind(("127.0.0.1", 19098))
    control.listen()
    with socket.create_connection(("127.0.0.1", 19099)) as model:
        assert model.recv(64) == b"model-fixture"
    print("server listening on http://127.0.0.1:19098", flush=True)
    conn, _ = control.accept()
    with conn:
        assert conn.recv(64) == b"probe"
        conn.sendall(b"control-fixture")
`;

async function probePin(folder: string, source: string | Buffer) {
  const path = NodePath.join(folder, "synthetic-home", "synthetic-project", "synthetic-task");
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(path, source, { mode: 0o555 });
  return { path, sha256: NodeCrypto.createHash("sha256").update(source).digest("hex") };
}

async function readDiagnostic(path: string) {
  try {
    await using file = await NodeFSP.open(path, "r");
    const limit = 2048;
    const { size } = await file.stat();
    const read = async (offset: number, length: number) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, offset);
      return buffer.toString("utf8", 0, bytesRead);
    };
    if (size <= 2 * limit) return (await read(0, size)).trimEnd();
    const [first, last] = await Promise.all([read(0, limit), read(size - limit, limit)]);
    return `${first}\n… (${size - 2 * limit} bytes omitted) …\n${last}`.trimEnd();
  } catch {
    return "";
  }
}

const useFixtureWith = (holdModel = false) =>
  Effect.gen(function* () {
    const cleanup = yield* Effect.acquireRelease(
      Effect.sync(() => new AsyncDisposableStack()),
      (stack) => Effect.promise(() => stack.disposeAsync()),
    );
    return yield* Effect.promise(() => fixture(cleanup, holdModel));
  });
const useFixture = useFixtureWith();

it.live.skipIf(!canRunSandbox)(
  "enforces the mounts, descriptors, namespaces and host socket identities in Bubblewrap",
  () =>
    Effect.gen(function* () {
      const job = yield* useFixture;
      const pinnedBinary = yield* Effect.promise(() => probePin(job.input.jobDirectory, probe));
      const untouched = NodePath.join(job.input.jobDirectory, "outside.ts");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(untouched, "base");
        await NodeFSP.copyFile(untouched, NodePath.join(job.input.jobDirectory, "work/one.ts"));
        await job.write("work/nested/two.ts", "base");
        await job.write("work/unclaimed.ts", "untouched");
        await job.write(
          "work/probe.json",
          JSON.stringify({ port: job.loopbackPort, control: job.controlPath.slice(1) }),
        );
      });

      const stderrPath = NodePath.join(job.input.jobDirectory, "sandbox-stderr");
      yield* Effect.gen(function* () {
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const { spawn } = childProcess;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(childProcess, "spawn").mockImplementation((command, args, options) => {
              if (
                (command !== "/usr/bin/bwrap" && !args?.includes("/usr/bin/bwrap")) ||
                !Array.isArray(options?.stdio) ||
                options.stdio[2] !== "ignore"
              ) {
                return spawn(command, args, options);
              }
              const stderr = NodeFS.openSync(stderrPath, "wx", 0o600);
              try {
                const stdio = [...options.stdio];
                stdio[2] = stderr;
                return spawn(command, args, { ...options, stdio });
              } finally {
                NodeFS.closeSync(stderr);
              }
            }),
          ),
          (spy) =>
            Effect.sync(() => {
              spy.mockRestore();
              NodeModule.syncBuiltinESMExports();
            }),
        );
        NodeModule.syncBuiltinESMExports();
        const sandbox = yield* Sandbox.start({ ...job.input, pinnedBinary });
        job.closeAcceptLoop();
        yield* sandbox.ready.pipe(Effect.timeout("8 seconds"));
        assert.equal(
          yield* Effect.tryPromise({
            try: () => readSocket(job.controlPath, "probe"),
            catch: (cause) =>
              new ProbeFailure({ message: "Synthetic control socket failed", cause }),
          }),
          "control-fixture",
        );
        yield* sandbox.exited;
      }).pipe(
        Effect.scoped,
        Effect.catch((error) =>
          Effect.promise(async () => {
            const [stderr, trace] = await Promise.all([
              readDiagnostic(stderrPath),
              readDiagnostic(NodePath.join(job.input.jobDirectory, "private/state/probe-error")),
            ]);
            return [stderr && `Sandbox stderr:\n${stderr}`, trace && `Probe traceback:\n${trace}`]
              .filter(Boolean)
              .join("\n\n");
          }).pipe(
            Effect.flatMap((message) =>
              message ? new ProbeFailure({ message, cause: error }) : Effect.fail(error),
            ),
          ),
        ),
      );

      assert.deepEqual(job.counts(), [1, 0]);
      const forbidden = [
        yield* HostProcess.Username,
        yield* HostProcess.HomeDirectory,
        yield* HostProcess.WorkingDirectory,
        "synthetic-home",
        "synthetic-project",
        "synthetic-task",
        pinnedBinary.path,
      ];
      yield* Effect.promise(async () => {
        assert.equal(await job.read("work/one.ts"), "changed one.ts");
        assert.equal(await job.read("work/nested/two.ts"), "changed nested/two.ts");
        assert.equal(await job.read("work/unclaimed.ts"), "untouched");
        assert.equal(await NodeFSP.readFile(untouched, "utf8"), "base");
        for (const [directory, variable] of [
          ["home", "HOME"],
          ["config", "XDG_CONFIG_HOME"],
          ["data", "XDG_DATA_HOME"],
          ["cache", "XDG_CACHE_HOME"],
          ["state", "XDG_STATE_HOME"],
          ["temp", "TMPDIR"],
        ] as const) {
          assert.equal(await job.read(`private/${directory}/marker`), variable);
        }
        const mountinfo = await job.read("private/state/mountinfo");
        const cmdline = await job.read("private/state/cmdline");
        assert.include(cmdline, "--args\0");
        assert.include(mountinfo, "/workspace/nested/two.ts");
        for (const value of forbidden) {
          assert.isString(value);
          assert.notInclude(mountinfo, value!);
          assert.notInclude(cmdline, value!);
        }
      });
    }),
);

it.live.skipIf(!canRunSandbox)(
  "refuses changed claims, unsafe mount inputs and an unverified binary",
  () =>
    Effect.gen(function* () {
      const job = yield* useFixture;
      const pinnedBinary = yield* Effect.promise(() => probePin(job.input.jobDirectory, probe));
      yield* Effect.promise(async () => {
        await job.write("work/one.ts", "base");
        await job.write("work/nested/two.ts", "base");
        const workspace = NodePath.join(job.input.jobDirectory, "work");
        await NodeFSP.link(NodePath.join(workspace, "one.ts"), NodePath.join(workspace, "hard.ts"));
        await NodeFSP.symlink("nested", NodePath.join(workspace, "alias"));
        await NodeFSP.symlink("nested/two.ts", NodePath.join(workspace, "link.ts"));
      });

      const refuses = (overrides: Partial<Parameters<typeof Sandbox.start>[0]>) =>
        Effect.scoped(Sandbox.start({ ...job.input, pinnedBinary, ...overrides })).pipe(
          Effect.flip,
        );
      for (const claims of [
        ["one.ts"],
        ["alias/two.ts"],
        ["link.ts"],
        ["nested"],
        ["../outside.ts"],
        ["/nested/two.ts"],
        ["nested/two.ts", "nested/two.ts"],
      ]) {
        assert.equal((yield* refuses({ claims })).message, "private-check-failed");
      }
      assert.equal(
        (yield* refuses({
          claims: [],
          pinnedBinary: { ...pinnedBinary, sha256: "0".repeat(64) },
        })).message,
        "private-check-failed",
      );
      yield* Effect.promise(() => job.write("private/config/old.json", "{}"));
      assert.equal((yield* refuses({ claims: [] })).message, "private-check-failed");
      yield* Effect.promise(() =>
        NodeFSP.unlink(NodePath.join(job.input.jobDirectory, "private/config/old.json")),
      );
      yield* Effect.promise(async () => {
        const socketAlias = NodePath.join(job.input.jobDirectory, "sockets/alias.sock");
        await NodeFSP.rename(job.input.modelSocket, socketAlias);
        await NodeFSP.symlink(socketAlias, job.input.modelSocket);
      });
      assert.equal((yield* refuses({ claims: [] })).message, "private-check-failed");
    }),
);

it.live.skipIf(!canRunSandbox || realPin === undefined)(
  "starts the existing pinned OpenCode through the private control socket",
  () =>
    Effect.gen(function* () {
      const job = yield* useFixture;
      assert.isString(realPin);
      const pinnedBinary = yield* Effect.promise(async () => {
        const digest = NodeCrypto.createHash("sha256");
        for await (const chunk of NodeFS.createReadStream(realPin!)) digest.update(chunk);
        return { path: realPin!, sha256: digest.digest("hex") };
      });
      yield* Effect.promise(() =>
        job.write(
          "work/opencode.json",
          JSON.stringify({
            username: "blocked-project-config",
          }),
        ),
      );
      const sandbox = yield* Sandbox.start({ ...job.input, claims: [], pinnedBinary });
      job.closeAcceptLoop();
      yield* sandbox.ready.pipe(Effect.timeout("8 seconds"));
      const response = yield* Effect.promise(() =>
        readSocket(
          job.controlPath,
          "GET /global/health HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n",
        ),
      );
      assert.match(response, /^HTTP\/1\.1 200 /);
      const authorization = Buffer.from(`opencode:${Redacted.value(sandbox.password)}`).toString(
        "base64",
      );
      const config = yield* Effect.promise(() =>
        readSocket(
          job.controlPath,
          `GET /api/config?directory=%2Fworkspace HTTP/1.1\r\nHost: test\r\nAuthorization: Basic ${authorization}\r\nConnection: close\r\n\r\n`,
        ),
      );
      assert.match(config, /^HTTP\/1\.1 200 /);
      assert.include(config, '"share":"disabled"');
      assert.include(config, '"action":"edit"');
      assert.notInclude(config, "blocked-project-config");
      assert.deepEqual(job.counts(), [0, 0]);
    }),
);

it.live.skipIf(!canRunSandbox)("releases a sandbox immediately after launch", () =>
  Effect.gen(function* () {
    const job = yield* useFixture;
    const pinnedBinary = yield* Effect.promise(() => probePin(job.input.jobDirectory, probe));
    yield* Sandbox.start({ ...job.input, claims: [], pinnedBinary }).pipe(Effect.scoped);
    job.closeAcceptLoop();
    yield* Effect.promise(() => assertReleased(job.controlPath));
  }),
);

async function assertReleased(path: string) {
  await using cleanup = new AsyncDisposableStack();
  await listen(NodeNet.createServer(), { path }, cleanup);
}

// Hold the binary copy at a known point, or inject a fault into the trusted bootstrap.
const sandboxLauncher = String.raw`
import { createRequire, syncBuiltinESMExports } from "node:module";
import { closeSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [moduleUrl, effectPath, inputJson, stage] = process.argv.slice(1);
const copying = stage !== "frozen" && stage !== "killed";
const bytes = Number(stage);
const Effect = await import(effectPath);
const { start } = await import(moduleUrl);
const input = JSON.parse(inputJson);
const cp = createRequire(moduleUrl)("node:child_process");
const spawn = cp.spawn;
let feed, payload;
cp.spawn = (command, args, options) => {
    const stdio = [...options.stdio];
    let bootstrap;
    if (copying) {
        payload = readFileSync(stdio[6]);
        stdio[6] = "pipe";
    } else {
        const fault = stage === "frozen"
            ? 'import signal\n            signal.raise_signal(signal.SIGSTOP)'
            : 'import signal\n            os.read(0, 1)\n            signal.raise_signal(signal.SIGKILL)';
        bootstrap = readFileSync(stdio[7], "utf8").replace(
            'print("ready", flush=True)', 'print("ready", flush=True)\n            ' + fault,
        );
        stdio[7] = "pipe";
    }
    const flags = [...args];
    flags.splice(flags.indexOf("--args"), 0, "--json-status-fd", String(stdio.push("pipe") - 1));
    const child = spawn(command, flags, { ...options, stdio });
    const status = createInterface({ input: child.stdio.at(-1) });
    info = new Promise((resolve) => status.once("line", (line) => resolve(JSON.parse(line)["child-pid"])));
    if (copying) {
        feed = child.stdio[6];
        child.stdin.once("close", () => feed.end(payload.subarray(bytes)));
        feed.on("error", () => {});
        copied = new Promise((resolve) => feed.write(payload.subarray(0, bytes), resolve));
    } else child.stdio[7].end(bootstrap);
    return child;
};
syncBuiltinESMExports();
const quit = Promise.withResolvers();
let info, copied;
process.once("message", quit.resolve);
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sandbox = yield* start({ ...input, controlListenerFd: 3 });
    closeSync(3);
    if (copying) yield* Effect.promise(() => copied);
    else yield* sandbox.ready;
    process.send(yield* Effect.promise(() => info));
    yield* Effect.promise(() => quit.promise);
})));
process.send("stopped");
process.disconnect();
`;

const watchInit = String.raw`
import os, select, signal, sys
pidfd = os.pidfd_open(int(sys.argv[1]))
poller = select.poll()
poller.register(pidfd, select.POLLIN)
print("watching", flush=True)
if sys.argv[2] == "stop":
    # Check the pidfd as soon as the parent sees the stop acknowledgement.
    ack = select.poll()
    ack.register(0, select.POLLIN)
    ack.poll(10000)
    timeout = 0
else:
    timeout = 3000
if not poller.poll(timeout):
    signal.pidfd_send_signal(pidfd, signal.SIGKILL)
    poller.poll(3000)
    sys.exit(1)
`;

for (const [name, stage, kill] of [
  ["at the start of setup", 0, false],
  ["partway through the copy", 1024 * 1024, false],
  ["at the end of the copy", 32 * 1024 * 1024, false],
  ["when the launcher dies during the copy", 32 * 1024 * 1024, true],
  ["on stop with a frozen bootstrap", "frozen", false],
  ["on launcher death with a frozen bootstrap", "frozen", true],
  ["on stop with a killed bootstrap", "killed", false],
] as const) {
  it.live.skipIf(!canRunSandbox)(`ends the private sandbox ${name}`, () =>
    Effect.gen(function* () {
      const job = yield* useFixture;
      const source =
        typeof stage === "number"
          ? Buffer.alloc(32 * 1024 * 1024)
          : serverProbe + readyLine + "import signal\nsignal.pause()\n";
      if (Buffer.isBuffer(source)) {
        source.write(
          "#!/bin/sh\nprintf ran > /private/state/ran\nexec /usr/bin/python3 -IS -c 'import signal; signal.pause()'\n",
        );
      }
      const pinnedBinary = yield* Effect.promise(() => probePin(job.input.jobDirectory, source));
      yield* Effect.promise(async () => {
        const moduleUrl = new URL("./OpenCodePrivateSandbox.ts", import.meta.url).href;
        const launcher = NodeChildProcess.spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            sandboxLauncher,
            moduleUrl,
            NodeModule.createRequire(import.meta.url).resolve("effect/Effect"),
            JSON.stringify({ ...job.input, claims: [], pinnedBinary }),
            String(stage),
          ],
          { stdio: ["ignore", "ignore", "inherit", job.input.controlListenerFd, "ipc"] },
        );
        const launchExit = NodeEvents.EventEmitter.once(launcher, "exit");
        try {
          const [pid] = await Promise.race([
            NodeEvents.EventEmitter.once(launcher, "message"),
            launchExit.then(() => []),
          ]);
          assert.isNumber(pid);
          const watcher = NodeChildProcess.spawn("/usr/bin/python3", [
            "-IS",
            "-c",
            watchInit,
            String(pid),
            kill ? "crash" : "stop",
          ]);
          const watchExit = NodeEvents.EventEmitter.once(watcher, "exit");
          try {
            const listening = await Promise.race([
              NodeEvents.EventEmitter.once(watcher.stdout, "data"),
              watchExit.then(() => []),
            ]);
            assert.equal(String(listening[0]).trim(), "watching");
            if (kill) {
              launcher.kill("SIGKILL");
            } else {
              const stopped = NodeEvents.EventEmitter.once(launcher, "message");
              launcher.send("stop");
              const [message] = await Promise.race([stopped, launchExit.then(() => [])]);
              assert.equal(message, "stopped");
              watcher.stdin.end();
            }
            job.closeAcceptLoop();
            if (!kill) await assertReleased(job.controlPath);
            assert.deepEqual(await watchExit, [0, null]);
            assert.deepEqual(await launchExit, kill ? [null, "SIGKILL"] : [0, null]);
            await assertReleased(job.controlPath);
            assert.isFalse(
              NodeFS.existsSync(NodePath.join(job.input.jobDirectory, "private/state/ran")),
            );
          } finally {
            watcher.stdin.destroy();
            await watchExit;
          }
        } finally {
          if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill("SIGKILL");
          await launchExit;
        }
      });
    }),
  );
}

const serverProbe = String.raw`#!/usr/bin/python3 -IS
import socket
import sys

control = socket.socket()
control.bind(("127.0.0.1", 19098))
control.listen()
`;
const readyLine = 'print("server listening on http://127.0.0.1:19098", flush=True)\n';

for (const change of ["clean", "contents", "swap", "register", "payload-exit"] as const) {
  it.live.skipIf(!canRunSandbox)(
    `gates and verifies the mounted work directory with ${change}`,
    () =>
      Effect.gen(function* () {
        const job = yield* useFixture;
        const payload =
          serverProbe +
          'open("/private/state/ran", "w").close()\n' +
          readyLine +
          (change === "payload-exit" ? "sys.exit(42)\n" : "import signal\nsignal.pause()\n");
        const pin = yield* Effect.promise(() => probePin(job.input.jobDirectory, payload));
        const path = job.input.jobDirectory + "/work";
        const ran = job.input.jobDirectory + "/private/state/ran";
        const work = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            await NodeFSP.writeFile(path + "/one.ts", "base", { mode: 0o600 });
            await NodeFSP.rmdir(path + "/nested");
            return NodeFSP.open(path, NodeFS.constants.O_DIRECTORY);
          }),
          (handle) => Effect.promise(() => handle.close()),
        );
        if (change === "swap") {
          yield* Effect.promise(async () => {
            await NodeFSP.rename(path, path + "-moved");
            await NodeFSP.mkdir(path, { mode: 0o700 });
          });
        }
        let registered = false;
        const started = Sandbox.start(
          {
            ...job.input,
            claims: ["one.ts"],
            pinnedBinary: pin,
            checked: {
              workFd: work.fd,
              manifest: [["one.ts", NodeCrypto.createHash("sha256").update("base").digest("hex")]],
            },
          },
          (pid) =>
            Effect.gen(function* () {
              assert.isAbove(pid, 1);
              assert.isFalse(NodeFS.existsSync(ran));
              registered = true;
              if (change === "register") return yield* Effect.fail({ _tag: "refused" } as const);
              if (change === "contents")
                yield* Effect.promise(() => NodeFSP.writeFile(path + "/one.ts", "changed"));
            }),
        );
        if (change === "swap" || change === "register") {
          assert.equal((yield* Effect.result(started))._tag, "Failure");
          assert.equal(registered, change === "register");
          assert.isFalse(NodeFS.existsSync(ran));
          return;
        }
        const sandbox = yield* started;
        job.closeAcceptLoop();
        if (change === "payload-exit") {
          assert.equal((yield* Effect.result(sandbox.exited))._tag, "Failure");
          return;
        }
        const ready = yield* Effect.result(sandbox.ready.pipe(Effect.timeout("3 seconds")));
        assert.isTrue(registered);
        assert.equal(ready._tag, change === "clean" ? "Success" : "Failure");
        assert.equal(NodeFS.existsSync(ran), change === "clean");
        if (change === "clean") yield* sandbox.finish.pipe(Effect.timeout("3 seconds"));
      }),
  );
}

it.live.skipIf(!canRunSandbox)("releases a sandbox after readiness", () =>
  Effect.gen(function* () {
    const job = yield* useFixture;
    const pinnedBinary = yield* Effect.promise(() =>
      probePin(job.input.jobDirectory, serverProbe + readyLine + "import signal\nsignal.pause()\n"),
    );
    yield* Effect.gen(function* () {
      const sandbox = yield* Sandbox.start({ ...job.input, claims: [], pinnedBinary });
      yield* sandbox.ready.pipe(Effect.timeout("3 seconds"));
    }).pipe(Effect.scoped);
    job.closeAcceptLoop();
    yield* Effect.promise(() => assertReleased(job.controlPath));
  }),
);

for (const target of ["control", "model"] as const) {
  it.live.skipIf(!canRunSandbox)(`exits with an open ${target} relay`, () =>
    Effect.gen(function* () {
      const job = yield* useFixtureWith(target === "model");
      const body =
        target === "control"
          ? 'conn, _ = control.accept()\nassert conn.recv(64) == b"exit"\n'
          : 'model = socket.create_connection(("127.0.0.1", 19099))\nassert model.recv(64) == b"model-fixture"\n';
      const pinnedBinary = yield* Effect.promise(() =>
        probePin(job.input.jobDirectory, serverProbe + readyLine + body),
      );
      const sandbox = yield* Sandbox.start({ ...job.input, claims: [], pinnedBinary });
      job.closeAcceptLoop();
      yield* sandbox.ready.pipe(Effect.timeout("3 seconds"));
      const socket =
        target === "control"
          ? NodeNet.createConnection(
              {
                path: job.controlPath,
                allowHalfOpen: true,
              },
              () => socket?.write("exit"),
            )
          : undefined;
      try {
        yield* sandbox.exited.pipe(Effect.timeout("3 seconds"));
      } finally {
        socket?.destroy();
      }
    }),
  );
}

it.live.skipIf(!canRunSandbox)("caps the relay and preserves replies to half-closed requests", () =>
  Effect.gen(function* () {
    const pinned =
      serverProbe +
      readyLine +
      String.raw`
peers = []
for _ in range(8):
    conn, _ = control.accept()
    peers.append(conn)
    conn.sendall(b"accepted")
with peers[0].makefile("rb") as request:
    assert request.read() == b"request"
    peers[0].sendall(b"x" * 100000)
    peers[0].shutdown(socket.SHUT_WR)
    assert peers[1].recv(64) == b"done"
`;
    const job = yield* useFixture;
    const pinnedBinary = yield* Effect.promise(() => probePin(job.input.jobDirectory, pinned));
    const sandbox = yield* Sandbox.start({ ...job.input, claims: [], pinnedBinary });
    job.closeAcceptLoop();
    yield* sandbox.ready.pipe(Effect.timeout("3 seconds"));
    yield* Effect.promise(async (signal) => {
      using cleanup = new DisposableStack();
      const connect = () => {
        const socket = NodeNet.createConnection({
          path: job.controlPath,
          allowHalfOpen: true,
          signal,
        });
        socket.on("error", () => {});
        cleanup.defer(() => {
          socket.destroy();
        });
        return socket;
      };
      const peers = Array.from({ length: 8 }, connect);
      for (const socket of peers) {
        const [reply] = await NodeEvents.EventEmitter.once(socket, "data", { signal });
        assert.equal(String(reply), "accepted");
      }
      const extra = connect();
      extra.resume();
      await NodeEvents.EventEmitter.once(extra, "end", { signal });
      const reply = peers[0]!.toArray();
      peers[0]!.end("request");
      assert.equal(Buffer.concat(await reply).length, 100000);
      await new Promise<void>((resolve) => peers[1]!.end("done", resolve));
    }).pipe(Effect.timeout("3 seconds"));
    yield* sandbox.exited.pipe(Effect.timeout("3 seconds"));
  }),
);

it.live.skipIf(!canRunSandbox)("recognizes split readiness and drains a 100 KiB stdout line", () =>
  Effect.gen(function* () {
    const job = yield* useFixture;
    const pinnedBinary = yield* Effect.promise(() =>
      probePin(
        job.input.jobDirectory,
        serverProbe +
          String.raw`
sys.stdout.write("server listening on ")
sys.stdout.flush()
with socket.create_connection(("127.0.0.1", 19099)) as model:
    assert model.recv(64) == b"model-fixture"
print("http://127.0.0.1:19098", flush=True)
print("x" * (100 * 1024), flush=True)
`,
      ),
    );
    const sandbox = yield* Sandbox.start({ ...job.input, claims: [], pinnedBinary });
    yield* sandbox.ready.pipe(Effect.timeout("3 seconds"));
    yield* sandbox.exited.pipe(Effect.timeout("3 seconds"));
  }),
);
