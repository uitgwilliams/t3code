// oxlint-disable effecttsgo/node-builtin-import -- Bubblewrap consumes Linux file descriptors and raw seccomp instructions.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { OpenCodeTrialBinary } from "./OpenCodeTrialConfig.ts";

const BWRAP = "/usr/bin/bwrap";
const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const CHECK_FAILED = "private-check-failed";
const REAPED_FAILURE = 3;
const FINISHED = 4;
const FINISHED_PAYLOAD = 42;
const JOB_NAME = /^t3-priv-[0-9a-f]{32}$/;
export const privateDirectoryNames = ["home", "config", "data", "cache", "state", "temp"] as const;
const LOOPBACK = "127.0.0.1";
const CONTROL_PORT = 19_098;
const MODEL_PORT = 19_099;
const MODEL_SOCKET = "/model.sock";
const CONTROL_FD = 3;
const ARGUMENT_FD = 4;
const SECCOMP_FD = 5;
const BINARY_FD = 6;
const BOOTSTRAP_FD = 7;
const FIRST_MOUNT_FD = 8;
const O_PATH = 0o10000000;
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = NodeFS.constants;

class PrivateSandboxError extends Schema.TaggedError<PrivateSandboxError>()(
  "OpenCodePrivateSandboxError",
  { message: Schema.Literal(CHECK_FAILED) },
) {}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error(CHECK_FAILED);
}

export function checkHost(platform: string, arch: string, restriction: string) {
  check(platform === "linux" && arch === "x64" && restriction.trim() === "1");
}

const BPF = {
  loadWord: 0x20,
  jumpEqual: 0x15,
  jumpSet: 0x45,
  return: 0x06,
  syscall: 0,
  architecture: 4,
  firstArgument: 16,
  x86_64: 0xc000003e,
  x32Bit: 0x40000000,
  killProcess: 0x80000000,
  allow: 0x7fff0000,
  eperm: 0x00050001,
};
const SYSCALL = {
  socket: 41,
  socketpair: 53,
  ioUringSetup: 425,
  ioUringEnter: 426,
  ioUringRegister: 427,
};
const SOCKET_FAMILIES = Object.values({ AF_UNIX: 1, AF_INET: 2, AF_INET6: 10, AF_NETLINK: 16 });

export function socketFilter() {
  const denied = [SYSCALL.ioUringSetup, SYSCALL.ioUringEnter, SYSCALL.ioUringRegister];
  const instructions: ReadonlyArray<readonly [number, number, number, number]> = [
    [BPF.loadWord, 0, 0, BPF.architecture],
    [BPF.jumpEqual, 1, 0, BPF.x86_64],
    [BPF.return, 0, 0, BPF.killProcess],
    [BPF.loadWord, 0, 0, BPF.syscall],
    [BPF.jumpSet, 0, 1, BPF.x32Bit],
    [BPF.return, 0, 0, BPF.eperm],
    ...denied.flatMap(
      (number) =>
        [
          [BPF.jumpEqual, 0, 1, number],
          [BPF.return, 0, 0, BPF.eperm],
        ] as const,
    ),
    [BPF.jumpEqual, 2, 0, SYSCALL.socket],
    [BPF.jumpEqual, 1, 0, SYSCALL.socketpair],
    [BPF.return, 0, 0, BPF.allow],
    [BPF.loadWord, 0, 0, BPF.firstArgument],
    ...SOCKET_FAMILIES.map(
      (family, index) => [BPF.jumpEqual, SOCKET_FAMILIES.length - index, 0, family] as const,
    ),
    [BPF.return, 0, 0, BPF.eperm],
    [BPF.return, 0, 0, BPF.allow],
  ] as const;
  const bytecode = Buffer.alloc(instructions.length * 8);
  for (const [index, [code, yes, no, value]] of instructions.entries()) {
    const offset = index * 8;
    bytecode.writeUInt16LE(code, offset);
    bytecode.writeUInt8(yes, offset + 2);
    bytecode.writeUInt8(no, offset + 3);
    bytecode.writeUInt32LE(value, offset + 4);
  }
  return bytecode;
}

export function controlAddress(jobDirectory: string) {
  const name = NodePath.basename(jobDirectory);
  check(JOB_NAME.test(name));
  return `\0${name}`;
}

const config = JSON.stringify({
  share: "disabled",
  update: "disable",
  plugins: [],
  mcp: {},
  instructions: [],
  formatter: false,
  lsp: false,
  snapshots: false,
  compaction: { auto: false, background: false },
  permissions: [
    { action: "*", resource: "*", effect: "deny" },
    ...["read", "glob", "grep", "edit"].map((action) => ({
      action,
      resource: "*",
      effect: "allow",
    })),
  ],
  enabled_providers: ["opencode-go"],
  providers: {
    "opencode-go": {
      settings: {
        baseURL: `http://${LOOPBACK}:${MODEL_PORT}/v1`,
        apiKey: "private-proxy",
        encoding: "none",
      },
    },
  },
  model: "opencode-go/deepseek-v4.1-flash",
  small_model: "opencode-go/deepseek-v4.1-flash",
});

const environment = {
  HOME: "/private/home",
  XDG_CONFIG_HOME: "/private/config",
  XDG_CONFIG_DIRS: "/private/config",
  XDG_DATA_HOME: "/private/data",
  XDG_DATA_DIRS: "/private/data",
  XDG_CACHE_HOME: "/private/cache",
  XDG_STATE_HOME: "/private/state",
  TMPDIR: "/tmp",
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  OPENCODE_CONFIG_CONTENT: config,
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_FREE_MODELS: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
};

export function sandboxOptions(input: {
  readonly work: number;
  readonly claims: ReadonlyArray<readonly [string, number]>;
  readonly privateDirectories: ReadonlyArray<number>;
  readonly modelSocket: number;
  readonly password: Redacted.Redacted<string>;
}) {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--unshare-cgroup",
    "--disable-userns",
    "--assert-userns-disabled",
    "--cap-drop",
    "ALL",
    "--new-session",
    "--die-with-parent",
    "--hostname",
    "private",
    "--proc",
    "/proc",
    "--remount-ro",
    "/proc",
    "--ro-bind",
    "/usr",
    "/usr",
    "--tmpfs",
    "/usr/local",
    "--remount-ro",
    "/usr/local",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--dev-bind",
    "/dev/null",
    "/dev/null",
    "--ro-bind-fd",
    String(input.work),
    "/workspace",
    ...input.claims.flatMap(([claim, fd]) => ["--bind-fd", String(fd), `/workspace/${claim}`]),
    ...privateDirectoryNames.flatMap((directory, index) => [
      "--bind-fd",
      String(input.privateDirectories[index]),
      directory === "temp" ? "/tmp" : `/private/${directory}`,
    ]),
    "--ro-bind-fd",
    String(input.modelSocket),
    MODEL_SOCKET,
    // AppArmor can reject execution from the unlinked inode created by --ro-bind-data.
    // The root remount below makes this copy read-only before it can execute.
    "--perms",
    "0555",
    "--file",
    String(BINARY_FD),
    "/opencode",
    "--perms",
    "0444",
    "--file",
    String(BOOTSTRAP_FD),
    "/bootstrap.py",
    "--clearenv",
    ...Object.entries({
      ...environment,
      OPENCODE_PASSWORD: Redacted.value(input.password),
    }).flatMap(([key, value]) => ["--setenv", key, value]),
    "--chdir",
    "/workspace",
    "--remount-ro",
    "/",
    "--seccomp",
    String(SECCOMP_FD),
  ];
  return args;
}

// The monitor can return the payload's status before the namespace init exits.
// Keep the monitor's parent alive and reap any adopted children before reporting exit.
const supervisor = String.raw`
import contextlib
import ctypes
import json
import os
import select
import signal
import sys

gated = sys.argv.pop(1) == "gated"
if gated and os.read(0, 1) != b"1":
    sys.exit(${REAPED_FAILURE})

def namespace_init(report, monitor):
    if not report:
        return None
    pid = json.loads(report)["child-pid"]
    try:
        pidfd = os.pidfd_open(pid)
    except ProcessLookupError:
        return None
    with contextlib.suppress(FileNotFoundError, ProcessLookupError):
        with open(f"/proc/{pid}/stat") as stat:
            parent = int(stat.read().rsplit(") ", 1)[1].split()[1])
        # Neither the unreaped monitor nor this subreaper can be a reused parent.
        if parent in (monitor, os.getpid()):
            return pidfd
    os.close(pidfd)
    return None

PR_SET_CHILD_SUBREAPER = 36
if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    sys.exit(1)
read_info, write_info = os.pipe()
pid = os.fork()
if pid == 0:
    os.set_inheritable(write_info, True)
    os.execv(sys.argv[1], [sys.argv[1], "--info-fd", str(write_info), *sys.argv[2:]])
os.closerange(1, read_info)
os.closerange(read_info + 1, os.sysconf("SC_OPEN_MAX"))
try:
    with os.fdopen(read_info, "rb") as info:
        init = namespace_init(info.read(4096), pid)
    if init is not None:
        poller = select.poll()
        poller.register(0, select.POLLIN)
        poller.register(os.pidfd_open(pid), select.POLLIN)
        poller.poll()
        # Let a responsive bootstrap shut down before killing a stalled PID 1.
        grace = select.poll()
        grace.register(init, select.POLLIN)
        if not grace.poll(250):
            with contextlib.suppress(ProcessLookupError):
                signal.pidfd_send_signal(init, signal.SIGKILL)
    signal.alarm(7)
    _, status = os.waitpid(pid, 0)
    try:
        while True:
            os.wait()
    except ChildProcessError:
        if gated and os.waitstatus_to_exitcode(status) == ${FINISHED_PAYLOAD}:
            sys.exit(${FINISHED})
        sys.exit(0 if status == 0 else ${REAPED_FAILURE})
except (OSError, ValueError, KeyError):
    sys.exit(2)
`;

// The host's abstract listener has no filesystem entry, even inside the sandbox.
const bootstrap = (manifest: ReadonlyArray<readonly [string, string]> | undefined) => String.raw`
import asyncio
import contextlib
import hashlib
import json
import os
import select
import socket
import stat
import sys

expected = dict(json.loads(${JSON.stringify(JSON.stringify(manifest ?? []))}))
gated = ${manifest === undefined ? "False" : "True"}
def verify_workspace():
    parents = set()
    for path in expected:
        parent = os.path.dirname(path)
        while parent:
            parents.add(parent)
            parent = os.path.dirname(parent)

    def visit(fd, prefix):
        for name in os.listdir(fd):
            path = prefix + name
            if path in parents:
                with contextlib.ExitStack() as directory:
                    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    directory.callback(os.close, child)
                    if stat.S_IMODE(os.fstat(child).st_mode) != 0o700:
                        raise ValueError()
                    visit(child, path + "/")
                parents.remove(path)
            else:
                digest = expected.pop(path)
                child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                with os.fdopen(child, "rb") as stream:
                    info = os.fstat(child)
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600:
                        raise ValueError()
                    data = stream.read(262145)
                    if os.fstat(child).st_ctime_ns != info.st_ctime_ns:
                        raise ValueError()
                    if len(data) > 262144 or hashlib.sha256(data).hexdigest() != digest:
                        raise ValueError()
    fd = os.open("/workspace", os.O_RDONLY | os.O_DIRECTORY)
    try:
        visit(fd, "")
    finally:
        os.close(fd)
    if parents or expected:
        raise ValueError()

async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()
    writer.write_eof()

async def relay(reader, writer, connect):
    peer = None
    try:
        upstream, peer = await connect()
        async with asyncio.TaskGroup() as copies:
            copies.create_task(copy(reader, peer))
            copies.create_task(copy(upstream, writer))
    except* OSError:
        pass
    finally:
        if peer is not None:
            peer.close()
        writer.close()

def accept_relay(connect):
    active = set()
    def accept(reader, writer):
        # The private proxy serves one request at a time and is tested with eight connections.
        if len(active) >= 8:
            writer.close()
            return
        task = asyncio.create_task(relay(reader, writer, connect))
        active.add(task)
        task.add_done_callback(active.discard)
    return accept

class Output(asyncio.SubprocessProtocol):
    def __init__(self, exited):
        self.exited = exited
        self.line = b""

    def pipe_data_received(self, fd, data):
        if self.line is None:
            return
        *lines, tail = (self.line + data).split(b"\n")
        if any(line.strip() == b"server listening on http://${LOOPBACK}:${CONTROL_PORT}" for line in lines):
            print("ready", flush=True)
            self.line = None
        else:
            self.line = tail if len(tail) <= 128 else b"\0"

    def process_exited(self):
        self.exited.set_result(None)

async def main():
    fd = ${CONTROL_FD}
    listener = socket.socket(fileno=fd)
    if (listener.family != socket.AF_UNIX
        or listener.getsockname() != b"\0" + sys.argv[1].encode("ascii")
        or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)):
        return 1
    listener.setblocking(False)
    os.set_inheritable(fd, False)
    loop = asyncio.get_running_loop()
    host_closed = loop.create_future()
    exited = loop.create_future()
    def host_disconnected():
        loop.remove_reader(0)
        host_closed.set_result(gated and os.read(0, 1) == b"2")

    with contextlib.ExitStack() as cleanup:
        if gated:
            verify_workspace()
        control = await asyncio.start_unix_server(
            accept_relay(lambda: asyncio.open_connection("${LOOPBACK}", ${CONTROL_PORT})), sock=listener,
        )
        cleanup.callback(control.close)
        model = await asyncio.start_server(
            accept_relay(lambda: asyncio.open_unix_connection("${MODEL_SOCKET}")), "${LOOPBACK}", ${MODEL_PORT},
        )
        cleanup.callback(model.close)
        # The host only sends finish after readiness. Readability here means it disconnected.
        if select.select([0], [], [], 0)[0]:
            return 1
        loop.add_reader(0, host_disconnected)
        cleanup.callback(loop.remove_reader, 0)
        child, _ = await loop.subprocess_exec(
            lambda: Output(exited), "/opencode", "serve", "--hostname=${LOOPBACK}", "--port=${CONTROL_PORT}",
            stdin=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL, close_fds=True,
        )
        cleanup.callback(child.close)
        await asyncio.wait([exited, host_closed], return_when=asyncio.FIRST_COMPLETED)
        if exited.done():
            return 1 if gated else child.get_returncode()
        return ${FINISHED_PAYLOAD} if host_closed.result() else 1

sys.exit(asyncio.run(main()))
`;

export function checkMounts(mountinfo: string, runtime: string, job: string) {
  const mounts = mountinfo
    .trimEnd()
    .split("\n")
    .map((line) => {
      const [left, right] = line.split(" - ");
      const [, , device, root, path] = left?.split(" ") ?? [];
      const [fs, source] = right?.split(" ") ?? [];
      check(device && root && path && fs && source);
      return { path, device, root, fs, source };
    });
  const rootMounts = mounts.filter((mount) => mount.path === "/");
  const system = rootMounts[0];
  check(rootMounts.length === 1 && system?.root === "/" && system.source.startsWith("/dev/"));
  const runtimeMounts = mounts.filter((mount) => mount.path === runtime);
  const scratch = runtimeMounts[0];
  check(
    runtimeMounts.length === 1 &&
      scratch?.root === "/" &&
      scratch.fs === "tmpfs" &&
      scratch.source === "tmpfs",
  );
  for (const mount of mounts) {
    check(mount.path !== job && !mount.path.startsWith(`${job}/`));
    if (mount.path === "/usr" || mount.path.startsWith("/usr/")) {
      // A system tool may have a bind mount from elsewhere in /usr (including in CI).
      check(
        mount.device === system.device &&
          mount.source === system.source &&
          mount.fs === system.fs &&
          mount.root.startsWith("/usr/"),
      );
    }
  }
}

const fdPath = (fd: number, name: string) => `/proc/self/fd/${fd}/${name}`;

async function openClaim(work: number, claim: string, uid: number) {
  const parts = claim.split("/");
  const file = parts.pop()!;
  check(
    parts
      .concat(file)
      .every((part) => part && part !== "." && part !== ".." && !/[\\\p{Cc}]/u.test(part)),
  );
  await using parents = new AsyncDisposableStack();
  let parent = work;
  for (const part of parts) {
    parent = parents.use(await NodeFSP.open(fdPath(parent, part), O_DIRECTORY | O_NOFOLLOW)).fd;
  }
  const child = await NodeFSP.open(fdPath(parent, file), O_PATH | O_NOFOLLOW);
  try {
    await checkClaim(child, uid);
    return child;
  } catch (error) {
    await child.close();
    throw error;
  }
}

async function checkClaim(file: NodeFSP.FileHandle, uid: number) {
  const stat = await file.stat();
  check(stat.isFile() && stat.nlink === 1 && stat.uid === uid);
}

async function openPin(pin: OpenCodeTrialBinary, resources: AsyncDisposableStack) {
  check(NodePath.isAbsolute(pin.path) && /^[0-9a-f]{64}$/.test(pin.sha256));
  const file = resources.use(await NodeFSP.open(pin.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK));
  const stat = await file.stat();
  // The caller supplies an immutable installation pin. Bubblewrap copies this inode to its own tmpfs.
  check(
    stat.isFile() &&
      (stat.mode & 0o222) === 0 &&
      (stat.uid === 0 || stat.uid === process.getuid?.()),
  );
  check(stat.size > 0 && stat.size <= 512 * 1024 * 1024);
  const digest = NodeCrypto.createHash("sha256");
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false }))
    digest.update(chunk);
  const after = await file.stat();
  check(after.ctimeMs === stat.ctimeMs && digest.digest("hex") === pin.sha256);
  return file.fd;
}

export const checkPrerequisites = Effect.fn("OpenCodePrivateSandbox.checkPrerequisites")(function* (
  pin: OpenCodeTrialBinary,
) {
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const env = yield* HostProcess.Environment;
  yield* Effect.tryPromise({
    try: async () => {
      const uid = process.getuid?.();
      const runtime = `/run/user/${uid}`;
      check(uid && env.XDG_RUNTIME_DIR === runtime);
      checkHost(platform, arch, await NodeFSP.readFile(USERNS_RESTRICTION, "utf8"));
      await NodeFSP.access(BWRAP, NodeFS.constants.X_OK);
      await NodeFSP.access("/usr/bin/python3", NodeFS.constants.X_OK);
      const usr = await NodeFSP.lstat("/usr");
      check(usr.isDirectory() && usr.uid === 0);
      checkMounts(
        await NodeFSP.readFile("/proc/self/mountinfo", "utf8"),
        runtime,
        runtime + "/.preflight",
      );
      await using resources = new AsyncDisposableStack();
      await openPin(pin, resources);
    },
    catch: () => new PrivateSandboxError({ message: CHECK_FAILED }),
  });
});

async function openData(job: number, content: string | Buffer, resources: AsyncDisposableStack) {
  const path = fdPath(job, `.launch-${NodeCrypto.randomBytes(16).toString("hex")}`);
  const file = resources.use(await NodeFSP.open(path, "wx+", 0o600));
  await NodeFSP.unlink(path);
  const buffer = typeof content === "string" ? Buffer.from(content) : content;
  check((await file.write(buffer, 0, buffer.length, 0)).bytesWritten === buffer.length);
  return file.fd;
}

async function spawnSandbox(
  host: { readonly platform: NodeJS.Platform; readonly arch: NodeJS.Architecture },
  input: {
    readonly jobDirectory: string;
    readonly claims: ReadonlyArray<string>;
    readonly pinnedBinary: OpenCodeTrialBinary;
    readonly modelSocket: string;
    // The caller owns this listener and stops its host accept loop before connecting.
    readonly controlListenerFd: number;
    readonly checked?: {
      readonly workFd: number;
      readonly manifest: ReadonlyArray<readonly [string, string]>;
    };
  },
) {
  const uid = process.getuid?.();
  check(uid !== undefined && uid !== 0);
  const runtime = `/run/user/${uid}`;
  const control = controlAddress(input.jobDirectory).slice(1);
  check(input.jobDirectory === `${runtime}/${control}`);
  check(input.modelSocket === `${input.jobDirectory}/sockets/model.sock`);
  check(Number.isSafeInteger(input.controlListenerFd) && input.controlListenerFd >= 3);
  const listener = NodeFS.fstatSync(input.controlListenerFd);
  check(listener.isSocket() && listener.uid === uid);

  await using resources = new AsyncDisposableStack();
  const ownerDirectory = async (path: string) => {
    const file = resources.use(await NodeFSP.open(path, O_DIRECTORY | O_NOFOLLOW));
    const stat = await file.stat();
    check(stat.uid === uid && (stat.mode & 0o7777) === 0o700);
    return file.fd;
  };
  const runtimeFd = await ownerDirectory(runtime);
  const job = await ownerDirectory(fdPath(runtimeFd, control));
  const work = input.checked?.workFd ?? (await ownerDirectory(fdPath(job, "work")));
  const workStat = NodeFS.fstatSync(work, { bigint: true });
  const named = await NodeFSP.lstat(fdPath(job, "work"), { bigint: true });
  check(
    workStat.isDirectory() &&
      workStat.uid === BigInt(uid) &&
      (workStat.mode & 0o7777n) === 0o700n &&
      workStat.dev === named.dev &&
      workStat.ino === named.ino,
  );
  const privateDir = await ownerDirectory(fdPath(job, "private"));
  const privateDirectories = [];
  for (const directory of privateDirectoryNames) {
    const fd = await ownerDirectory(fdPath(privateDir, directory));
    check((await NodeFSP.readdir(fdPath(fd, "."))).length === 0);
    privateDirectories.push(fd);
  }
  const sockets = await ownerDirectory(fdPath(job, "sockets"));
  const modelSocket = resources.use(
    await NodeFSP.open(fdPath(sockets, "model.sock"), O_PATH | O_NOFOLLOW),
  );
  const stat = await modelSocket.stat();
  check(stat.isSocket() && stat.uid === uid && stat.nlink === 1);

  const usr = await NodeFSP.lstat("/usr");
  check(usr.isDirectory() && usr.uid === 0);
  checkMounts(await NodeFSP.readFile("/proc/self/mountinfo", "utf8"), runtime, input.jobDirectory);

  const binaryFd = await openPin(input.pinnedBinary, resources);
  const bootstrapFd = await openData(job, bootstrap(input.checked?.manifest), resources);
  const seccompFd = await openData(job, socketFilter(), resources);
  const claimFiles = [];
  check(new Set(input.claims).size === input.claims.length);
  for (const claim of input.claims) {
    claimFiles.push(resources.use(await openClaim(work, claim, uid)));
  }
  const mountFds = [
    work,
    modelSocket.fd,
    ...privateDirectories,
    ...claimFiles.map((file) => file.fd),
  ];
  const password = Redacted.make(NodeCrypto.randomBytes(32).toString("hex"));
  const opts = sandboxOptions({
    password,
    work: FIRST_MOUNT_FD,
    modelSocket: FIRST_MOUNT_FD + 1,
    privateDirectories: privateDirectories.map((_, index) => FIRST_MOUNT_FD + 2 + index),
    claims: input.claims.map((claim, index) => [
      claim,
      FIRST_MOUNT_FD + 2 + privateDirectories.length + index,
    ]),
  });
  const argsFd = await openData(job, `${opts.join("\0")}\0`, resources);

  checkHost(host.platform, host.arch, await NodeFSP.readFile(USERNS_RESTRICTION, "utf8"));
  for (const file of claimFiles) await checkClaim(file, uid);

  const child = NodeChildProcess.spawn(
    "/usr/bin/python3",
    [
      "-IS",
      "-c",
      supervisor,
      input.checked ? "gated" : "direct",
      BWRAP,
      "--args",
      String(ARGUMENT_FD),
      "--",
      "/usr/bin/python3",
      "-IS",
      "/bootstrap.py",
      control,
    ],
    {
      cwd: "/",
      env: {},
      stdio: [
        "pipe",
        "pipe",
        "ignore",
        input.controlListenerFd,
        argsFd,
        seccompFd,
        binaryFd,
        bootstrapFd,
        ...mountFds,
      ],
    },
  );
  const completion = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(REAPED_FAILURE));
    child.once("exit", resolve);
  });
  child.stdin?.on("error", () => child.stdin?.destroy());
  const exited = completion.then((code) => code === (input.checked ? FINISHED : 0));
  const ready = new Promise<boolean>((resolve) => {
    let output = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output === "ready\n") resolve(true);
      if (output.length >= 6) {
        output = "";
        child.stdout!.destroy();
      }
    });
    void exited.then(() => resolve(false));
  });
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      child.stdin?.destroy();
      const timeout = AbortSignal.timeout(8_000);
      const deadline = Promise.withResolvers<null>();
      timeout.addEventListener("abort", () => deadline.resolve(null), { once: true });
      const code = await Promise.race([completion, deadline.promise]);
      check(code === 0 || code === REAPED_FAILURE || code === FINISHED);
    })());
  try {
    await resources.disposeAsync();
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    stop,
    exited,
    ready,
    password,
    pid: child.pid,
    activate: () => child.stdin?.write("1"),
    finish: () => child.stdin?.write("2"),
  };
}

const awaitSuccess = (result: Promise<boolean>) =>
  Effect.promise(() => result).pipe(
    Effect.flatMap((ok) => (ok ? Effect.void : new PrivateSandboxError({ message: CHECK_FAILED }))),
  );

export const start = Effect.fn("OpenCodePrivateSandbox.start")(function* <
  E extends { readonly _tag: string } = never,
>(input: Parameters<typeof spawnSandbox>[1], register?: (pid: number) => Effect.Effect<void, E>) {
  if (Boolean(input.checked) !== Boolean(register))
    return yield* new PrivateSandboxError({ message: CHECK_FAILED });
  const host = { platform: yield* HostProcess.Platform, arch: yield* HostProcess.Architecture };
  const { ready, exited, password, pid, activate, finish } = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => spawnSandbox(host, input),
      catch: () => new PrivateSandboxError({ message: CHECK_FAILED }),
    }),
    ({ stop }) => Effect.promise(stop),
  );
  if (register) {
    if (!pid) return yield* new PrivateSandboxError({ message: CHECK_FAILED });
    yield* register(pid);
    yield* Effect.sync(activate);
  }
  return {
    ready: awaitSuccess(ready),
    exited: awaitSuccess(exited),
    password,
    finish: Effect.sync(finish).pipe(Effect.andThen(awaitSuccess(exited))),
  };
});
