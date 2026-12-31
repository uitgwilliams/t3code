// oxlint-disable effecttsgo/node-builtin-import -- Private mounts and the control listener require Linux file descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { privateJobStore } from "../../../../packages/provider-opencode/src/server/OpenCodePrivateJobFolder.ts";
import { startOpenCodePrivateProxy } from "../../../../packages/provider-opencode/src/server/OpenCodePrivateProxy.ts";
import * as Sandbox from "../../../../packages/provider-opencode/src/server/OpenCodePrivateSandbox.ts";
import {
  checkPrivateReply,
  checkPrivateRequest,
} from "../../../../packages/provider-opencode/src/server/OpenCodePrivateWire.ts";
import {
  privateCheckoutStatus,
  recoverPrivateWriteBack,
  writeBackPrivateOpenCode,
} from "../../../../packages/provider-opencode/src/server/OpenCodePrivateWriteBack.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Redacted from "effect/Redacted";
import { OpenCodePrivateRefusalError } from "./OpenCodePrivateAdmission.ts";
import type { OpenCodePrivateAdmissionRecord } from "./OpenCodePrivateAdmissionStore.ts";
import { exportOpenCodePrivateFiles } from "./OpenCodePrivateExport.ts";

const refused = () => new OpenCodePrivateRefusalError({ reason: "private-check-failed" });
const io = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: refused });
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
const dirFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const fileFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const fileLimit = 256 * 1024;
const textLimit = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const fdPath = (fd: number, name: string) => `/proc/self/fd/${fd}/${name}`;
const digest = (data: Uint8Array) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const absent = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

function check(condition: unknown): asserts condition {
  if (!condition) throw refused();
}

type Proxy = Parameters<typeof startOpenCodePrivateProxy>[0];
type Prerequisites = {
  readonly statePath: string;
  readonly pinnedBinary: Parameters<typeof Sandbox.checkPrerequisites>[0];
};
type Job = {
  readonly admission: OpenCodePrivateAdmissionRecord;
  readonly checkout: string;
  readonly roots: ReadonlyArray<string>;
  readonly endings: ReadonlyArray<string>;
  readonly prompt: string;
  readonly nameList: string;
  readonly stopPath: string;
  readonly credential: Proxy["credential"];
  readonly limits: Proxy["limits"];
  readonly policyHash: (signal: AbortSignal) => Promise<string | undefined>;
  readonly lookupStop?: (path: string) => unknown;
  readonly client: (
    address: string,
    password: Redacted.Redacted<string>,
  ) => {
    readonly createSession: (title: string, signal: AbortSignal) => Promise<string>;
    readonly prompt: (session: string, text: string, signal: AbortSignal) => Promise<void>;
  };
} & Prerequisites;

export const OpenCodePrivateRunnerTestHooks = Context.Reference<
  | {
      readonly checkHost: typeof Sandbox.checkPrerequisites;
      readonly startSandbox: typeof Sandbox.start;
      readonly startProxy: typeof startOpenCodePrivateProxy;
    }
  | undefined
>("t3/provider/OpenCodePrivateRunnerTestHooks", { defaultValue: () => undefined });

export const checkPrivateJobPrerequisites = Effect.fn("OpenCodePrivateRunner.checkPrerequisites")(
  function* (input: Prerequisites) {
    const hooks = yield* OpenCodePrivateRunnerTestHooks;
    yield* (hooks?.checkHost ?? Sandbox.checkPrerequisites)(input.pinnedBinary);
    yield* privateJobStore(input.statePath).checkPrerequisites();
  },
  Effect.mapError(refused),
);

// The store records the host supervisor's PID, before it enters any child namespace.
export const recoverPrivateJobs = Effect.fn("OpenCodePrivateRunner.recover")(
  (statePath: string) => privateJobStore(statePath).recover(recoverPrivateWriteBack),
  Effect.mapError(refused),
);

async function readPrivateFile(path: string, limit: number) {
  await using file = await NodeFSP.open(path, fileFlags);
  const before = await file.stat({ bigint: true });
  check(
    before.isFile() &&
      before.uid === BigInt(process.getuid?.() ?? -1) &&
      before.nlink === 1n &&
      (before.mode & 0o7777n) === 0o600n &&
      before.size <= BigInt(limit),
  );
  const buffer = Buffer.alloc(Number(before.size) + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  const after = await file.stat({ bigint: true });
  check(offset === Number(before.size) && before.ctimeNs === after.ctimeNs);
  return buffer.subarray(0, offset);
}

async function readNameScanner(path: string) {
  check(NodePath.isAbsolute(path) && NodePath.resolve(path) === path);
  const parts = path.split("/").filter(Boolean);
  const leaf = parts.pop();
  check(leaf);
  await using handles = new AsyncDisposableStack();
  let parent = handles.use(await NodeFSP.open("/", dirFlags));
  for (const part of parts) {
    parent = handles.use(await NodeFSP.open(fdPath(parent.fd, part), dirFlags));
  }
  const fold = (text: string) => text.normalize("NFKC").toLowerCase();
  const names = decoder
    .decode(await readPrivateFile(fdPath(parent.fd, leaf), textLimit))
    .split(/\r?\n/u)
    .map((name) => fold(name.trim()))
    .filter(Boolean);
  check(names.length > 0 && names.length <= 512);
  const sensitive =
    /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b(?:\d{6}-){7}\d{6}\b|-----begin [a-z ]*private key-----|\b(?:api[_ -]?key|secret[_ -]?key|access[_ -]?token|serial[_ -]?number)\s*[:=]\s*["']?[\w-]{6,}|(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/iu;
  const emailDomain = /[\w.-]*/iuy;
  const hasEmail = (text: string) => {
    // Each local-part run starts once. The domain scan stops before the next possible @.
    for (const match of text.matchAll(/(?<![\w.+-])[\w.+-]+@/giu)) {
      emailDomain.lastIndex = match.index + match[0].length;
      const domain = emailDomain.exec(text)?.[0];
      if (domain && /\.[a-z]{2}/iu.test(domain.slice(1))) return true;
    }
    return false;
  };
  return (text: string) => {
    const folded = fold(text);
    return (
      !folded.includes("\0") &&
      !sensitive.test(folded) &&
      !hasEmail(folded) &&
      !names.some((name) => folded.includes(name))
    );
  };
}

async function verifyExport(
  work: NodeFSP.FileHandle,
  exported: Awaited<ReturnType<typeof exportOpenCodePrivateFiles>>,
  scan: (text: string) => boolean,
) {
  const files = new Map(exported.map(({ path, sha256 }) => [path, sha256]));
  const folders = new Set<string>();
  for (const path of files.keys()) {
    for (let parent = NodePath.dirname(path); parent !== "."; parent = NodePath.dirname(parent))
      folders.add(parent);
  }
  const root = await work.stat();
  check(root.uid === process.getuid?.() && (root.mode & 0o7777) === 0o700);
  async function visit(dir: NodeFSP.FileHandle, prefix: string) {
    for (const name of await NodeFSP.readdir(fdPath(dir.fd, "."))) {
      const relative = prefix + name;
      const path = fdPath(dir.fd, name);
      check(scan(relative));
      if (folders.delete(relative)) {
        await using child = await NodeFSP.open(path, dirFlags);
        const stat = await child.stat();
        check(stat.uid === root.uid && (stat.mode & 0o7777) === 0o700);
        await visit(child, relative + "/");
      } else {
        const expected = files.get(relative);
        check(expected);
        const bytes = await readPrivateFile(path, fileLimit);
        check(digest(bytes) === expected && scan(decoder.decode(bytes)));
        files.delete(relative);
      }
    }
  }
  await visit(work, "");
  check(files.size === 0 && folders.size === 0);
}

async function bindControl(address: string) {
  const server = NodeNet.createServer((socket) => socket.destroy());
  server.on("error", () => {});
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    const listening = NodeEvents.EventEmitter.once(server, "listening");
    server.listen(address);
    await listening;
    const fd = (server as NodeNet.Server & { _handle?: { fd: number } })._handle?.fd;
    check(fd !== undefined);
    return { fd, close };
  } catch (error) {
    await close();
    throw error;
  }
}

const liveCheckouts = new Set<string>();

function stopIsAbsent(path: string, lookup: NonNullable<Job["lookupStop"]>) {
  const parts = path.split("/").filter(Boolean);
  const leaf = parts.pop();
  if (!leaf) return false;
  using handles = new DisposableStack();
  const open = (path: string) => {
    const fd = NodeFS.openSync(path, dirFlags);
    return handles.adopt(fd, NodeFS.closeSync);
  };
  let parent = open("/");
  for (const part of parts) parent = open(fdPath(parent, part));
  try {
    lookup(fdPath(parent, leaf));
    return false;
  } catch (error) {
    return absent(error);
  }
}

export const runPrivateJob = Effect.fn("OpenCodePrivateRunner.run")(
  function* (input: Job) {
    const hooks = yield* OpenCodePrivateRunnerTestHooks;
    const clock = yield* Clock.Clock;
    const { admission, prompt } = input;
    const expiresAt = Date.parse(admission.expiresAt);
    const timeAndStop = () => {
      if (!(clock.currentTimeMillisUnsafe() < expiresAt)) return false;
      try {
        return stopIsAbsent(input.stopPath, input.lookupStop ?? NodeFS.lstatSync);
      } catch {
        return false;
      }
    };
    const allowed = async (signal: AbortSignal) =>
      timeAndStop() && (await input.policyHash(signal)) === admission.policySha256 && timeAndStop();
    const guard = io(async (signal) => check(await allowed(signal))).pipe(
      Effect.timeout("1 second"),
    );
    yield* io(async () => {
      const bytes = Buffer.from(prompt);
      check(
        NodePath.isAbsolute(input.stopPath) &&
          NodePath.resolve(input.stopPath) === input.stopPath &&
          admission.expiresAt.length === 24 &&
          Number.isSafeInteger(expiresAt) &&
          DateTime.formatIso(DateTime.makeUnsafe(expiresAt)) === admission.expiresAt &&
          /^[0-9a-f]{64}$/.test(admission.policySha256) &&
          bytes.length > 0 &&
          bytes.length <= textLimit &&
          digest(bytes) === admission.taskSha256,
      );
    });
    yield* checkPrivateJobPrerequisites(input);
    yield* guard;
    const checkout = yield* io(async () => {
      const path = await NodeFSP.realpath(input.checkout);
      check(path === input.checkout);
      return path;
    });
    const acquired = yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (liveCheckouts.has(checkout)) return false;
        liveCheckouts.add(checkout);
        return true;
      }),
      (acquired) =>
        Effect.sync(() => {
          if (acquired) liveCheckouts.delete(checkout);
        }),
    );
    if (!acquired) return "blocked" as const;
    const status = yield* privateCheckoutStatus(checkout);
    if (status !== "clear") return status;

    const store = privateJobStore(input.statePath);
    const job = yield* Effect.acquireRelease(store.create(checkout), ({ jobId }) =>
      Effect.orDie(store.finish(jobId, recoverPrivateWriteBack)),
    );
    const work = yield* Effect.acquireRelease(
      io(() => NodeFSP.open(NodePath.join(job.path, "work"), dirFlags)),
      (dir) => Effect.promise(() => dir.close()),
    );
    yield* io(async () => {
      for (const name of Sandbox.privateDirectoryNames) {
        const dir = NodePath.join(job.path, "private", name);
        await NodeFSP.mkdir(dir, { mode: 0o700 });
        await NodeFSP.chmod(dir, 0o700);
      }
    });
    const exported = yield* io(() =>
      exportOpenCodePrivateFiles({
        cwd: checkout,
        baseCommit: admission.baseCommit,
        roots: input.roots,
        endings: input.endings,
        claims: admission.claims,
        destination: NodePath.join(job.path, "work"),
      }),
    );
    const scan = yield* io(() => readNameScanner(input.nameList));
    const verify = io(async () => {
      check(scan(prompt));
      await verifyExport(work, exported, scan);
      const held = await work.stat({ bigint: true });
      const named = await NodeFSP.lstat(NodePath.join(job.path, "work"), { bigint: true });
      check(held.dev === named.dev && held.ino === named.ino);
    });
    yield* verify;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* guard;
        const modelSocket = NodePath.join(job.path, "sockets", "model.sock");
        const proxy = yield* Effect.acquireRelease(
          io(() =>
            (hooks?.startProxy ?? startOpenCodePrivateProxy)({
              socketPath: modelSocket,
              expiresAt,
              credential: input.credential,
              limits: input.limits,
              checkRequest: checkPrivateRequest,
              checkReply: checkPrivateReply,
              scanText: scan,
              stillAllowed: allowed,
              mayProceedNow: timeAndStop,
            }),
          ),
          (proxy) => Effect.promise(proxy.close),
        );
        const address = Sandbox.controlAddress(job.path);
        const control = yield* Effect.acquireRelease(
          io(() => bindControl(address)),
          ({ close }) => Effect.promise(close),
        );
        const healthy = guard.pipe(
          Effect.andThen(Effect.sync(() => check(proxy.report().cause === undefined))),
        );
        const sandbox = yield* (hooks?.startSandbox ?? Sandbox.start)(
          {
            jobDirectory: job.path,
            claims: admission.claims,
            modelSocket,
            controlListenerFd: control.fd,
            pinnedBinary: input.pinnedBinary,
            checked: {
              workFd: work.fd,
              manifest: exported.map((file) => [file.path, file.sha256]),
            },
          },
          (pid) =>
            store
              .registerSandbox(job.jobId, pid)
              .pipe(Effect.andThen(verify), Effect.andThen(healthy)),
        );
        yield* Effect.promise(control.close);
        const run = Effect.gen(function* () {
          yield* sandbox.ready.pipe(Effect.timeout("8 seconds"));
          yield* healthy;
          const client = input.client(address, sandbox.password);
          const session = yield* io((signal) => client.createSession("Private job", signal));
          yield* healthy;
          yield* io(async (signal) => {
            check(session);
            await client.prompt(session, prompt, signal);
          });
          yield* healthy;
        }).pipe(
          Effect.raceFirst(sandbox.exited.pipe(Effect.andThen(Effect.fail(refused())))),
          Effect.andThen(sandbox.finish),
          Effect.andThen(healthy),
        );
        yield* run.pipe(
          Effect.raceFirst(
            Effect.forever(Effect.sleep("100 millis").pipe(Effect.andThen(healthy))),
          ),
          Effect.timeout("120 seconds"),
        );
      }),
    );

    yield* guard;
    const beforeCopy = yield* privateCheckoutStatus(checkout);
    if (beforeCopy !== "clear") return beforeCopy;
    yield* store.transition(job.jobId, "copying");
    yield* writeBackPrivateOpenCode({
      jobId: job.jobId,
      checkout,
      work: work.fd,
      exported,
      baseCommit: admission.baseCommit,
      stillAllowed: () => Effect.exit(guard).pipe(Effect.map(Exit.isSuccess)),
    });
    yield* store.transition(job.jobId, "done");
    const afterCopy = yield* privateCheckoutStatus(checkout);
    return afterCopy === "clear" ? ("done" as const) : afterCopy;
  },
  (effect) =>
    Effect.scoped(effect).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(refused()),
      ),
    ),
);
