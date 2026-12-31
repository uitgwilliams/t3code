// oxlint-disable effecttsgo/node-builtin-import -- Linux descriptor-relative paths and inherited file descriptors enforce the cleanup boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

export type PrivateJobReconcile = (job: {
  readonly jobId: string;
  readonly checkout: string;
}) => Effect.Effect<"clear" | "keep">;

const idPattern = /^[a-f0-9]{32}$/;
const bootPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const numberText = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]{0,19})$/));
const processIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 })),
  startTime: numberText,
  bootId: Schema.String.check(Schema.isPattern(bootPattern)),
});
const recordSchema = Schema.Struct({
  version: Schema.Literal(1),
  jobId: Schema.String.check(Schema.isPattern(idPattern)),
  state: Schema.Literals(["allocating", "running", "copying", "failed", "done"]),
  checkout: Schema.String,
  supervisor: processIdentity,
  folder: Schema.Struct({
    path: Schema.String,
    device: numberText,
    inode: numberText,
    birth: numberText,
  }),
  sandbox: Schema.optionalKey(processIdentity),
});
type Job = typeof recordSchema.Type;
type Identity = typeof processIdentity.Type;
const decodeJob = Schema.decodeUnknownSync(Schema.fromJsonString(recordSchema));
class PrivateJobRefused extends Schema.TaggedError<PrivateJobRefused>()("PrivateJobRefused", {
  message: Schema.Literal("refused"),
}) {}
const refused = () => new PrivateJobRefused({ message: "refused" });
const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: refused });
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;
const openEntry = (path: string | Buffer) =>
  NodeFSP.open(path, 0o10000000 | NodeFS.constants.O_NOFOLLOW);
const absent = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const absolute = (path: string) =>
  NodePath.isAbsolute(path) && NodePath.resolve(path) === path && !path.includes("\0");
const randomId = () => NodeCrypto.randomBytes(16).toString("hex");
const subfolders = ["work", "private", "sockets"];
const jobName = (id: string) => `t3-priv-${id}`;
const draftName = (id: string) => `.${jobName(id)}.allocating`;
const privateDirectory = async (path: string) => {
  if (!absolute(path)) throw refused();
  const handle = await NodeFSP.open(
    path,
    NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    if (
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o7777) !== 0o700 ||
      (await NodeFSP.readlink(fdPath(handle.fd))) !== path
    )
      throw refused();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
};

const mountId = async (fd: number) => {
  const mount = /^mnt_id:\s*(\d+)$/m.exec(
    await NodeFSP.readFile(`/proc/self/fdinfo/${fd}`, "utf8"),
  )?.[1];
  if (mount === undefined) throw refused();
  return mount;
};
const folderIdentity = async (handle: NodeFSP.FileHandle, path: string) => {
  const stat = await handle.stat({ bigint: true });
  if (!stat.isDirectory() || stat.birthtimeNs <= 0n) throw refused();
  return {
    path,
    device: String(stat.dev),
    inode: String(stat.ino),
    birth: String(stat.birthtimeNs),
  };
};

const openIfPresent = (path: string) =>
  openEntry(path).catch((error: unknown) => {
    if (!absent(error)) throw error;
    return undefined;
  });

async function wipe(runtime: NodeFSP.FileHandle, job: Job) {
  const path = `${fdPath(runtime.fd)}/${jobName(job.jobId)}`;
  const root = await openIfPresent(path);
  if (!root) return;
  await using owned = root;
  const mount = await mountId(runtime.fd);
  const rootStat = await owned.stat({ bigint: true });
  if (!rootStat.isDirectory() || (await mountId(owned.fd)) !== mount) throw refused();
  const { folder } = job;
  const identity = await folderIdentity(owned, folder.path);
  if (
    identity.device !== folder.device ||
    identity.inode !== folder.inode ||
    identity.birth !== folder.birth
  )
    throw refused();

  // The sandbox must have exited before any descriptor-relative deletion.
  async function remove(path: string | Buffer, entry: NodeFSP.FileHandle): Promise<void> {
    if ((await mountId(entry.fd)) !== mount) throw refused();
    const stat = await entry.stat({ bigint: true });
    if (stat.isDirectory()) {
      const directory = fdPath(entry.fd);
      if ((stat.mode & 0o700n) !== 0o700n)
        await NodeFSP.chmod(directory, Number(stat.mode & 0o7777n) | 0o700);
      for (const name of await NodeFSP.readdir(directory, { encoding: "buffer" })) {
        const childPath = Buffer.concat([Buffer.from(`${directory}/`), name]);
        await using child = await openEntry(childPath);
        await remove(childPath, child);
      }
    }
    await assertSameEntry(path, stat);
    if (stat.isDirectory()) await NodeFSP.rmdir(path);
    else await NodeFSP.unlink(path);
  }
  await remove(path, owned);
}

async function assertSameEntry(path: string | Buffer, stat: { dev: bigint; ino: bigint }) {
  const current = await NodeFSP.lstat(path, { bigint: true });
  if (stat.dev !== current.dev || stat.ino !== current.ino) throw refused();
}

const bootId = async () => {
  const boot = (await NodeFSP.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!bootPattern.test(boot)) throw refused();
  return boot;
};
const observe = async (pid: number, bootId: string) => {
  const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8").catch((error: unknown) => {
    if (!absent(error) && !(error instanceof Error && "code" in error && error.code === "ESRCH"))
      throw error;
  });
  if (stat === undefined) return;
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const startTime = fields[19];
  if (startTime === undefined || !/^\d+$/.test(startTime)) throw refused();
  if (fields[0] !== "Z" && fields[0] !== "X") return { pid, startTime, bootId };
};
const matches = (expected: Identity, observed: Identity | undefined) =>
  expected.startTime === observed?.startTime && expected.bootId === observed.bootId;
const run = (program: string, args: ReadonlyArray<string>, fd?: number) =>
  new Promise<number | null>((resolve, reject) => {
    const child = NodeChildProcess.spawn(program, args, {
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "ignore", "ignore", fd ?? "ignore"],
    });
    const deadline = AbortSignal.timeout(fd === undefined ? 3000 : 11_000);
    const terminate = () => {
      child.kill("SIGKILL");
      resolve(null);
    };
    deadline.addEventListener("abort", terminate, { once: true });
    child.once("error", (error) => {
      deadline.removeEventListener("abort", terminate);
      reject(error);
    });
    child.once("exit", (code) => {
      deadline.removeEventListener("abort", terminate);
      resolve(code);
    });
  });

// Check start time after acquiring the pidfd. Both signal and wait use that same fd.
const stopScript = `
import os, select, signal, sys
pid, start = int(sys.argv[1]), sys.argv[2]
try:
    fd = os.pidfd_open(pid)
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    try:
        with open("/proc/%d/stat" % pid) as f:
            observed = f.read().rsplit(")", 1)[1].split()[19]
    except FileNotFoundError:
        sys.exit(0 if poll.poll(0) else 1)
    if start == observed:
        signal.pidfd_send_signal(fd, signal.SIGKILL)
        if not poll.poll(2000):
            sys.exit(1)
except ProcessLookupError:
    pass
`;
const stop = async (sandbox: Identity | undefined, boot: string) => {
  if (sandbox === undefined || sandbox.bootId !== boot) return;
  if (sandbox.pid < 2 || sandbox.pid === process.pid) throw refused();
  if (
    (await run("/usr/bin/python3", [
      "-I",
      "-S",
      "-c",
      stopScript,
      String(sandbox.pid),
      sandbox.startTime,
    ])) !== 0
  )
    throw refused();
};

const stateFile = (state: NodeFSP.FileHandle, id: string) => `${fdPath(state.fd)}/${id}.json`;
const pendingFile = (state: NodeFSP.FileHandle, id: string) => `${fdPath(state.fd)}/.${id}.pending`;
async function removePending(path: string) {
  await using entry = await openIfPresent(path);
  if (!entry) return;
  const stat = await entry.stat({ bigint: true });
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid?.() ?? -1) || stat.nlink !== 1n)
    throw refused();
  await assertSameEntry(path, stat);
  await NodeFSP.unlink(path);
}

const maxRecord = 16 * 1024;
async function readJob(state: NodeFSP.FileHandle, runtime: string, id: string) {
  if (!idPattern.test(id)) throw refused();
  await using file = await NodeFSP.open(
    stateFile(state, id),
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  const stat = await file.stat();
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o7777) !== 0o600 ||
    stat.size > maxRecord
  )
    throw refused();
  const buffer = Buffer.alloc(maxRecord + 1);
  const { bytesRead } = await file.read(buffer);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    buffer.subarray(0, bytesRead),
  );
  const job = decodeJob(text);
  if (
    JSON.stringify(job) !== text ||
    job.jobId !== id ||
    !absolute(job.checkout) ||
    job.folder.path !== NodePath.join(runtime, jobName(id)) ||
    (job.folder.birth === "0" &&
      (job.state !== "allocating" || job.folder.device !== "0" || job.folder.inode !== "0")) ||
    (job.sandbox &&
      (job.state === "allocating" ||
        job.sandbox.pid < 2 ||
        job.sandbox.pid === job.supervisor.pid ||
        job.sandbox.bootId !== job.supervisor.bootId))
  )
    throw refused();
  return job;
}

async function persist(state: NodeFSP.FileHandle, job: Job) {
  const data = JSON.stringify(job);
  if (Buffer.byteLength(data) > maxRecord) throw refused();
  const temporary = pendingFile(state, job.jobId);
  await removePending(temporary);
  try {
    {
      await using file = await NodeFSP.open(temporary, "wx", 0o600);
      await file.chmod(0o600);
      await file.writeFile(data);
      await file.sync();
    }
    await NodeFSP.rename(temporary, stateFile(state, job.jobId));
    await state.sync();
  } finally {
    await removePending(temporary);
  }
}

type Store = { state: NodeFSP.FileHandle; runtime: NodeFSP.FileHandle; path: string; boot: string };

async function deleteRecord(store: Store, id: string) {
  await removePending(pendingFile(store.state, id));
  await NodeFSP.unlink(stateFile(store.state, id));
  await store.state.sync();
}

async function discardAllocation(store: Store, job: Job, createdDraft = true) {
  const path = `${fdPath(store.runtime.fd)}/${draftName(job.jobId)}`;
  await using draft = createdDraft ? await openIfPresent(path) : undefined;
  if (draft) {
    const stat = await draft.stat({ bigint: true });
    const { birth, device, inode } = job.folder;
    if (
      !stat.isDirectory() ||
      stat.uid !== BigInt(process.getuid?.() ?? -1) ||
      (await mountId(draft.fd)) !== (await mountId(store.runtime.fd)) ||
      (birth !== "0" &&
        (String(stat.birthtimeNs) !== birth ||
          String(stat.dev) !== device ||
          String(stat.ino) !== inode))
    )
      throw refused();
    await assertSameEntry(path, stat);
    // A draft is always empty. An unrecorded inode never authorizes recursive cleanup.
    await NodeFSP.rmdir(path);
  } else if (job.folder.birth !== "0") {
    await wipe(store.runtime, job);
  }
  await store.runtime.sync();
  await deleteRecord(store, job.jobId);
}

const openScoped = (path: string) =>
  Effect.acquireRelease(
    io(() => privateDirectory(path)),
    (handle) => io(() => handle.close()).pipe(Effect.ignore),
  );

const cleaning = new Set<string>();

async function locked<A>(store: Store, operation: () => Promise<A>) {
  // Use a separate open file description so closing it releases just this lock.
  await using lock = await NodeFSP.open(fdPath(store.state.fd), NodeFS.constants.O_DIRECTORY);
  if ((await run("/usr/bin/flock", ["-w", "10", "3"], lock.fd)) !== 0) throw refused();
  return await operation();
}

export function privateJobStore(statePath: string) {
  const withStore = <A, E>(operation: (store: Store) => Effect.Effect<A, E>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const env = yield* HostProcess.Environment;
        const path = env.XDG_RUNTIME_DIR ?? "";
        if (
          platform !== "linux" ||
          path === "/" ||
          path === statePath ||
          statePath.startsWith(`${path}/`)
        )
          return yield* refused();
        const state = yield* openScoped(statePath);
        const runtime = yield* openScoped(path);
        yield* io(async () => {
          const fs = await NodeFSP.statfs(fdPath(state.fd));
          if (![0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1].includes(fs.type)) throw refused();
        });
        const boot = yield* io(bootId);
        return yield* operation({ state, runtime, path, boot });
      }),
    );

  const update = (id: string, change: (job: Job, boot: string) => Promise<Job>) =>
    withStore((store) =>
      io(() =>
        locked(store, async () => {
          const job = await readJob(store.state, store.path, id);
          if (
            job.supervisor.pid !== process.pid ||
            !matches(job.supervisor, await observe(process.pid, store.boot))
          )
            throw refused();
          await persist(store.state, await change(job, store.boot));
        }),
      ),
    ).pipe(Effect.uninterruptible);

  async function claim(store: Store, id: string, recover: boolean) {
    return locked(store, async () => {
      const job = await readJob(store.state, store.path, id).catch((error: unknown) => {
        if (!recover) throw error;
        return absent(error) ? undefined : ("invalid" as const);
      });
      if (!job || job === "invalid") return job;
      const live =
        job.supervisor.bootId === store.boot &&
        matches(job.supervisor, await observe(job.supervisor.pid, store.boot));
      if (recover ? live : !live || job.supervisor.pid !== process.pid) {
        if (recover) return;
        throw refused();
      }
      if (job.state === "allocating") {
        if (!recover) throw refused();
        await discardAllocation(store, job);
        return;
      }
      const supervisor = recover ? await observe(process.pid, store.boot) : job.supervisor;
      if (!supervisor) throw refused();
      const { sandbox, ...record } = job;
      const claimed: Job = {
        ...record,
        state: job.state === "done" ? "done" : "failed",
        supervisor,
        ...(sandbox?.bootId === supervisor.bootId && sandbox.pid !== supervisor.pid
          ? { sandbox }
          : {}),
      };
      if (recover || claimed.state !== job.state) await persist(store.state, claimed);
      return claimed;
    });
  }

  function clean(store: Store, id: string, reconcile: PrivateJobReconcile, recover: boolean) {
    return Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (cleaning.has(id)) return recover ? Effect.void : refused();
        cleaning.add(id);
        return Effect.gen(function* () {
          // Kept or deferred records are revisited by recovery after their supervisor exits.
          const job = yield* io(() => claim(store, id, recover));
          if (job === "invalid") return yield* Effect.logWarning("invalid");
          if (!job) return;
          yield* io(() => stop(job.sandbox, store.boot));
          const result = yield* Effect.exit(
            restore(Effect.suspend(() => reconcile({ jobId: id, checkout: job.checkout }))),
          );
          yield* io(() => wipe(store.runtime, job));
          if (Exit.isSuccess(result) && result.value === "clear")
            yield* io(async () => {
              await store.runtime.sync();
              await locked(store, () => deleteRecord(store, id));
            });
        }).pipe(Effect.ensuring(Effect.sync(() => cleaning.delete(id))));
      }),
    );
  }

  return {
    checkPrerequisites: () =>
      withStore((store) =>
        io(async () => {
          await locked(store, async () => {});
          await folderIdentity(store.runtime, store.path);
          const probe =
            "import os, signal; fd = os.pidfd_open(os.getpid()); signal.pidfd_send_signal(fd, 0)";
          if ((await run("/usr/bin/python3", ["-I", "-S", "-c", probe])) !== 0) throw refused();
          if ((await run("/usr/bin/mv", ["--update=none-fail", "--no-copy", "--version"])) !== 0)
            throw refused();
        }),
      ).pipe(Effect.uninterruptible),
    create: (checkout: string) =>
      withStore((store) =>
        io(() =>
          locked(store, async () => {
            if (!absolute(checkout)) throw refused();
            const supervisor = await observe(process.pid, store.boot);
            if (!supervisor) throw refused();
            const jobId = randomId();
            const name = jobName(jobId);
            const staged = draftName(jobId);
            const path = NodePath.join(store.path, name);
            const dir = fdPath(store.runtime.fd);
            for (const entry of [
              stateFile(store.state, jobId),
              `${dir}/${name}`,
              `${dir}/${staged}`,
            ]) {
              await using existing = await openIfPresent(entry);
              if (existing) throw refused();
            }
            let job: Job = {
              version: 1,
              jobId,
              state: "allocating",
              checkout,
              supervisor,
              folder: { path, device: "0", inode: "0", birth: "0" },
            };
            let createdDraft = false;
            try {
              await persist(store.state, job);
              await NodeFSP.mkdir(`${dir}/${staged}`, { mode: 0o700 });
              createdDraft = true;
              await using handle = await openEntry(`${dir}/${staged}`);
              await NodeFSP.chmod(fdPath(handle.fd), 0o700);
              job = { ...job, folder: await folderIdentity(handle, path) };
              await store.runtime.sync();
              await persist(store.state, job);
              if (
                (await run(
                  "/usr/bin/mv",
                  [
                    "--update=none-fail",
                    "--no-copy",
                    "-T",
                    "--",
                    "/proc/self/fd/3/" + staged,
                    "/proc/self/fd/3/" + name,
                  ],
                  store.runtime.fd,
                )) !== 0
              )
                throw refused();
              await assertSameEntry(`${dir}/${name}`, await handle.stat({ bigint: true }));
              for (const directory of subfolders) {
                const child = `${fdPath(handle.fd)}/${directory}`;
                await NodeFSP.mkdir(child, { mode: 0o700 });
                await NodeFSP.chmod(child, 0o700);
              }
              await using directory = await NodeFSP.open(
                fdPath(handle.fd),
                NodeFS.constants.O_DIRECTORY,
              );
              await directory.sync();
              await store.runtime.sync();
              await persist(store.state, { ...job, state: "running" });
              return { jobId, path };
            } catch (error) {
              const record = await readJob(store.state, store.path, jobId).catch(
                (cause: unknown) => {
                  if (!absent(cause)) throw cause;
                },
              );
              // A failed directory sync can follow a published running record.
              if (record?.state === "allocating") await discardAllocation(store, job, createdDraft);
              throw error;
            }
          }),
        ),
      ).pipe(Effect.uninterruptible),
    registerSandbox: (id: string, pid: number) =>
      update(id, async (job, boot) => {
        if (
          job.state !== "running" ||
          job.sandbox ||
          !Number.isInteger(pid) ||
          pid < 2 ||
          pid > 2147483647 ||
          pid === process.pid
        )
          throw refused();
        const sandbox = await observe(pid, boot);
        if (!sandbox) throw refused();
        return { ...job, sandbox };
      }),
    transition: (id: string, state: Exclude<Job["state"], "allocating">) =>
      update(id, async (job) => {
        if (!(
          (job.state === "running" && (state === "copying" || state === "failed")) ||
          (job.state === "copying" && (state === "done" || state === "failed"))
        ))
          throw refused();
        return { ...job, state };
      }),
    finish: (id: string, reconcile: PrivateJobReconcile) =>
      withStore((store) => clean(store, id, reconcile, false)),
    recover: (reconcile: PrivateJobReconcile) =>
      withStore((store) =>
        Effect.gen(function* () {
          for (const name of yield* io(() => NodeFSP.readdir(fdPath(store.state.fd)))) {
            if (/^\.[a-f0-9]{32}\.pending$/.test(name)) {
              yield* io(() =>
                locked(store, () => removePending(`${fdPath(store.state.fd)}/${name}`)),
              ).pipe(
                Effect.uninterruptible,
                Effect.catch(() => Effect.logWarning("invalid")),
              );
            } else if (name.endsWith(".json")) {
              yield* clean(store, name.slice(0, -5), reconcile, true).pipe(
                Effect.catch(() => Effect.logWarning("deferred")),
              );
            }
          }
        }),
      ),
  };
}
