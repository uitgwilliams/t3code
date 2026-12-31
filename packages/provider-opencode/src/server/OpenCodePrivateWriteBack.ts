// oxlint-disable effecttsgo/node-builtin-import -- Linux directory FDs, mount IDs and rename exchange pin the files being changed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const idPattern = /^[a-f0-9]{32}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const oidPattern = /^[a-f0-9]{40}$/;
const readFlags =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const maxFile = 256 * 1024;
const maxFiles = 512;
const maxBytes = 8 * 1024 * 1024;
const retentionMs = 86_400_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const uid = BigInt(process.getuid?.() ?? -1);
const gitEnv = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
};
class PrivateWriteBackError extends Schema.TaggedError<PrivateWriteBackError>()(
  "PrivateWriteBackError",
  {},
) {
  override get message() {
    return "private-check-failed";
  }
}
const refusal = () => new PrivateWriteBackError({});
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const mode = (stat: NodeFS.BigIntStats) => Number(stat.mode & 0o7777n);
const identity = (stat: NodeFS.BigIntStats) => `${stat.dev}:${stat.ino}`;
const digest = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const handlePath = (fd: number) => `/proc/self/fd/${fd}`;
const at = (fd: number, name: string) => `${handlePath(fd)}/${name}`;

function ensure(condition: unknown): asserts condition {
  if (!condition) throw refusal();
}

function relative(path: string) {
  return (
    path === path.normalize("NFC") &&
    Buffer.byteLength(path) <= 512 &&
    !/[\\\p{Cc}\p{Cs}]/u.test(path) &&
    path.split("/").every((part) => part.length > 0 && !part.startsWith("."))
  );
}

const Stamp = Schema.Struct({ id: Schema.String, hash: Schema.String, mode: Schema.Number });
const Entry = Schema.Struct({
  path: Schema.String,
  parent: Schema.String,
  base: Stamp,
  staged: Stamp,
});
const Journal = Schema.Struct({
  state: Schema.Literals([
    "preparing",
    "pending",
    "retained",
    "undone",
    "pruning-base",
    "pruning-staged",
  ]),
  time: Schema.Number,
  files: Schema.Array(Entry),
});
const decodeJournal = Schema.decodeUnknownSync(Journal, { onExcessProperty: "error" });
type Journal = typeof Journal.Type;
type Stamp = typeof Stamp.Type;
type Job = { readonly jobId: string; readonly checkout: string };
type Export = {
  readonly path: string;
  readonly objectId: string;
  readonly sha256: string;
  readonly claimed: boolean;
};

function openDir(stack: DisposableStack, location: string, flags = readFlags) {
  const fd = NodeFS.openSync(location, flags | NodeFS.constants.O_DIRECTORY);
  stack.defer(() => NodeFS.closeSync(fd));
  return fd;
}

function dirs(stack: DisposableStack, root: number, path: string) {
  const parts = path.split("/").filter(Boolean);
  const leaf = parts.pop();
  for (const part of parts)
    root = openDir(stack, at(root, part), 0o10000000 | NodeFS.constants.O_NOFOLLOW);
  return leaf === undefined ? root : openDir(stack, at(root, leaf));
}

function absoluteDir(stack: DisposableStack, path: string) {
  ensure(NodePath.isAbsolute(path) && NodePath.resolve(path) === path);
  return dirs(stack, openDir(stack, "/"), path);
}

function readFile(
  path: string,
  limit = maxFile,
  expectedMount?: string,
  keepOpen?: DisposableStack,
) {
  const fd = NodeFS.openSync(path, readFlags);
  keepOpen?.defer(() => NodeFS.closeSync(fd));
  try {
    const before = NodeFS.fstatSync(fd, { bigint: true });
    ensure(before.isFile() && before.nlink === 1n && before.uid === uid && before.size <= limit);
    if (expectedMount !== undefined) ensure(mount(fd) === expectedMount);
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = NodeFS.readSync(fd, bytes, offset, bytes.length - offset, offset);
      ensure(count > 0);
      offset += count;
    }
    const after = NodeFS.lstatSync(path, { bigint: true });
    ensure(
      identity(before) === identity(after) &&
        before.ctimeNs === after.ctimeNs &&
        before.size === after.size &&
        before.mode === after.mode &&
        before.nlink === after.nlink &&
        before.mtimeNs === after.mtimeNs,
    );
    return { bytes, stamp: { id: identity(before), hash: digest(bytes), mode: mode(before) } };
  } finally {
    if (!keepOpen) NodeFS.closeSync(fd);
  }
}

function git(root: number, ...args: string[]) {
  return NodeChildProcess.execFileSync(
    "/usr/bin/git",
    ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.commitGraph=false", ...args],
    {
      cwd: handlePath(root),
      env: gitEnv,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trimEnd();
}

function gitDirectory(stack: DisposableStack, checkout: string) {
  const root = locate(() => absoluteDir(stack, checkout));
  if (root === undefined) return undefined;
  const marker = at(root, ".git");
  const stat = locate(() => NodeFS.lstatSync(marker));
  if (!stat) return undefined;
  ensure(stat.isDirectory() || stat.isFile());
  const pointer = stat.isDirectory()
    ? ".git"
    : /^gitdir: (.+)\r?\n?$/u
        .exec(utf8.decode(readFile(marker, 4096).bytes))?.[1]
        ?.replace(/\r$/, "");
  ensure(pointer);
  const gitPath = NodePath.resolve(checkout, pointer);
  const gitDir = locate(() => absoluteDir(stack, gitPath));
  if (gitDir === undefined) return undefined;
  ensure(git(root, "rev-parse", "--absolute-git-dir") === gitPath);
  ensure(git(root, "rev-parse", "--show-toplevel") === checkout);
  return { root, gitDir };
}

function mount(fd: number) {
  const value = /^mnt_id:\s*(\d+)$/m.exec(
    NodeFS.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"),
  )?.[1];
  ensure(value);
  return value;
}

function endpoint(fd: number, name: string) {
  return { fd, name, path: at(fd, name) };
}

type Endpoint = ReturnType<typeof endpoint>;
const same = (left: Stamp, right: Stamp) =>
  left.id === right.id && left.hash === right.hash && left.mode === right.mode;

function exchange(slot: Endpoint, host: Endpoint) {
  const result = NodeChildProcess.spawnSync(
    "/usr/bin/mv",
    [
      "--exchange",
      "--no-copy",
      "-T",
      "--",
      `/proc/self/fd/3/${slot.name}`,
      `/proc/self/fd/4/${host.name}`,
    ],
    { stdio: ["ignore", "ignore", "ignore", slot.fd, host.fd], env: gitEnv, timeout: 5000 },
  );
  ensure(result.status === 0);
  NodeFS.fsyncSync(slot.fd);
  NodeFS.fsyncSync(host.fd);
}

function syncFile(path: string, bytes: string | Buffer, permissions: number) {
  const fd = NodeFS.openSync(path, "wx", 0o600);
  try {
    NodeFS.writeFileSync(fd, bytes);
    NodeFS.fchmodSync(fd, permissions);
    NodeFS.fsyncSync(fd);
    return identity(NodeFS.fstatSync(fd, { bigint: true }));
  } finally {
    NodeFS.closeSync(fd);
  }
}

function unlink(path: string) {
  try {
    NodeFS.unlinkSync(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function save(stage: number, journal: Journal) {
  const temp = at(stage, "journal-next");
  unlink(temp);
  syncFile(temp, JSON.stringify(journal), 0o600);
  NodeFS.renameSync(temp, at(stage, "journal"));
  NodeFS.fsyncSync(stage);
}

function load(stage: number) {
  let file: ReturnType<typeof readFile>;
  try {
    file = readFile(at(stage, "journal"), 64 * 1024);
  } catch (error) {
    if (
      missing(error) &&
      NodeFS.readdirSync(handlePath(stage)).every((name) => name === "journal-next")
    )
      return undefined;
    throw error;
  }
  const { bytes, stamp } = file;
  ensure(stamp.mode === 0o600);
  const journal = decodeJournal(JSON.parse(utf8.decode(bytes)));
  ensure(Number.isSafeInteger(journal.time) && journal.time >= 0 && journal.files.length <= 20);
  ensure(new Set(journal.files.map(({ path }) => path)).size === journal.files.length);
  ensure(
    journal.files.every(
      (entry) =>
        relative(entry.path) &&
        /^\d+:\d+$/.test(entry.parent) &&
        [entry.base, entry.staged].every(
          ({ id, hash, mode }) =>
            /^\d+:\d+$/.test(id) &&
            sha256Pattern.test(hash) &&
            Number.isInteger(mode) &&
            mode >= 0 &&
            mode <= 0o7777,
        ),
    ),
  );
  ensure(journal.state === "preparing" ? journal.files.length === 0 : journal.files.length > 0);
  return journal;
}

function stageDirectory(
  stack: DisposableStack,
  gitDir: number,
  jobId: string,
  access: "create" | "recover" | "status",
) {
  ensure(idPattern.test(jobId));
  const path = at(gitDir, `t3-priv-${jobId}`);
  const create = access === "create";
  if (create) NodeFS.mkdirSync(path, { mode: 0o700 });
  let created: string | undefined;
  try {
    if (create) created = statId(path);
    let fd = locate(() =>
      openDir(stack, path, create ? 0o10000000 | NodeFS.constants.O_NOFOLLOW : readFlags),
    );
    if (fd === undefined) return undefined;
    const stat = NodeFS.fstatSync(fd, { bigint: true });
    const id = identity(stat);
    ensure(stat.uid === uid && mount(fd) === mount(gitDir));
    if (create) {
      ensure(id === created);
      // O_PATH pins the directory even when the umask removed owner access.
      if ((mode(stat) & 0o700) !== 0o700) NodeFS.chmodSync(handlePath(fd), 0o700);
      fd = openDir(stack, handlePath(fd), NodeFS.constants.O_RDONLY);
      NodeFS.fchmodSync(fd, 0o700);
    }
    ensure(mode(NodeFS.fstatSync(fd, { bigint: true })) === 0o700);
    const lock = access === "status" ? ["-s", "-n", "3"] : ["-x", "-w", "3", "3"];
    ensure(
      NodeChildProcess.spawnSync("/usr/bin/flock", lock, {
        stdio: ["ignore", "ignore", "ignore", fd],
        env: gitEnv,
        timeout: 5000,
      }).status === 0,
    );
    const current = locate(() => statId(path));
    if (current === undefined) return undefined;
    ensure(current === id);
    if (create) NodeFS.fsyncSync(gitDir);
    return { fd, path, id };
  } catch (error) {
    if (created !== undefined && locate(() => statId(path)) === created) {
      NodeFS.rmdirSync(path);
      NodeFS.fsyncSync(gitDir);
    }
    throw error;
  }
}

function readOutput(root: number, exported: ReadonlyArray<Export>) {
  ensure(exported.length <= maxFiles);
  const expected = new Map<string, Export>();
  const folders = new Set<string>();
  const spellings = new Map<string, string>();
  for (const file of exported) {
    ensure(
      relative(file.path) && oidPattern.test(file.objectId) && sha256Pattern.test(file.sha256),
    );
    ensure(file.claimed === true || file.claimed === false);
    ensure(!expected.has(file.path) && !folders.has(file.path));
    for (let prefix = file.path; prefix !== "."; prefix = NodePath.dirname(prefix)) {
      const key = prefix.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
      const prior = spellings.get(key);
      ensure(prior === undefined || prior === prefix);
      spellings.set(key, prefix);
      if (prefix !== file.path) {
        ensure(!expected.has(prefix));
        folders.add(prefix);
      }
    }
    expected.set(file.path, file);
  }
  const output = new Map<Export, Buffer>();
  let total = 0;
  function visit(fd: number, prefix: string) {
    for (const name of NodeFS.readdirSync(handlePath(fd)).sort()) {
      const file = prefix + name;
      if (folders.has(file)) {
        using stack = new DisposableStack();
        visit(openDir(stack, at(fd, name)), file + "/");
        folders.delete(file);
      } else {
        const entry = expected.get(file);
        ensure(entry);
        const { bytes, stamp } = readFile(at(fd, name));
        ensure(!bytes.includes(0) && (total += bytes.length) <= maxBytes);
        utf8.decode(bytes);
        if (entry.claimed) output.set(entry, bytes);
        else ensure(stamp.hash === entry.sha256 && stamp.mode === 0o600);
        expected.delete(file);
      }
    }
  }
  visit(root, "");
  ensure(expected.size === 0 && folders.size === 0 && output.size > 0 && output.size <= 20);
  return output;
}

function target(stack: DisposableStack, root: number, path: string) {
  const parent = NodePath.dirname(path);
  return endpoint(parent === "." ? root : dirs(stack, root, parent), NodePath.basename(path));
}

function validateBase(
  stack: DisposableStack,
  root: number,
  commit: string,
  file: Export,
  host: Endpoint,
  stageMount: string,
) {
  const tree = git(root, "ls-tree", "-z", commit, "--", `:(literal)${file.path}`);
  ensure(
    tree === `100644 blob ${file.objectId}\t${file.path}\0` ||
      tree === `100755 blob ${file.objectId}\t${file.path}\0`,
  );
  ensure(mount(host.fd) === stageMount);
  const { bytes, stamp } = readFile(host.path, maxFile, stageMount, stack);
  const objectId = NodeCrypto.createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
  ensure(objectId === file.objectId && stamp.hash === file.sha256);
  return stamp;
}

function statId(path: string) {
  return identity(NodeFS.lstatSync(path, { bigint: true }));
}

function matchesFile(path: string, stamp: Stamp) {
  try {
    return same(readFile(path).stamp, stamp);
  } catch {
    return false;
  }
}

function rollback(
  root: number,
  stage: number,
  journal: Journal,
  time: number,
  hosts?: ReadonlyArray<Endpoint>,
) {
  for (const [index, entry] of [...journal.files.entries()].reverse()) {
    using stack = new DisposableStack();
    const host = hosts?.[index] ?? target(stack, root, entry.path);
    const slot = endpoint(stage, String(index));
    ensure(statId(handlePath(host.fd) + "/.") === entry.parent);
    if (statId(slot.path) === entry.staged.id) {
      ensure(statId(host.path) !== entry.staged.id);
      NodeFS.fsyncSync(host.fd);
      NodeFS.fsyncSync(stage);
      continue;
    }
    ensure(same(readFile(host.path).stamp, entry.staged));
    const original = statId(slot.path);
    exchange(slot, host);
    if (statId(host.path) !== original || !matchesFile(slot.path, entry.staged)) {
      if (statId(host.path) === original) exchange(slot, host);
      throw refusal();
    }
  }
  save(stage, { ...journal, state: "undone", time });
}

function isPruning(journal: Journal) {
  return journal.state === "pruning-base" || journal.state === "pruning-staged";
}

function slotChanged(stage: number, journal: Journal, index: number) {
  const entry = journal.files[index];
  ensure(entry);
  const path = at(stage, String(index));
  try {
    const stat = NodeFS.lstatSync(path, { bigint: true });
    if (stat.isFile() && stat.uid === uid && stat.size > maxFile) return true;
    return !same(
      readFile(path).stamp,
      journal.state === "retained" || journal.state === "pruning-base" ? entry.base : entry.staged,
    );
  } catch (error) {
    if (missing(error) && isPruning(journal)) return false;
    throw error;
  }
}

function stageNames(stage: number, journal?: Journal) {
  const names = NodeFS.readdirSync(handlePath(stage));
  for (const name of names) {
    ensure(/^(?:[0-9]|1[0-9]|journal|journal-next)$/.test(name));
    ensure(
      journal === undefined || name.startsWith("journal") || Number(name) < journal.files.length,
    );
    const stat = NodeFS.lstatSync(at(stage, name), { bigint: true });
    ensure(stat.isFile() && stat.uid === uid && stat.nlink === 1n);
  }
  return names;
}

function removeStage(
  gitDir: number,
  stage: NonNullable<ReturnType<typeof stageDirectory>>,
  journal?: Journal,
) {
  ensure(stage.id === statId(stage.path));
  const names = stageNames(stage.fd, journal);
  for (const name of names) {
    if (name === "journal") continue;
    if (journal && name !== "journal-next") ensure(!slotChanged(stage.fd, journal, Number(name)));
    unlink(at(stage.fd, name));
  }
  NodeFS.fsyncSync(stage.fd);
  unlink(at(stage.fd, "journal"));
  NodeFS.fsyncSync(stage.fd);
  ensure(stage.id === statId(stage.path));
  NodeFS.rmdirSync(stage.path);
  NodeFS.fsyncSync(gitDir);
}

function locate<T>(open: () => T) {
  try {
    return open();
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

// An editor that keeps the displaced inode open past the 24-hour retention cleanup
// can still lose a later save to that inode.
export const recoverPrivateWriteBack = Effect.fn("OpenCodePrivateWriteBack.recover")((job: Job) =>
  Clock.clockWith((clock) =>
    Effect.sync((): "clear" | "keep" => {
      try {
        using stack = new DisposableStack();
        ensure(idPattern.test(job.jobId));
        const checkout = gitDirectory(stack, job.checkout);
        if (!checkout) return "clear";
        const { root, gitDir } = checkout;
        const stage = stageDirectory(stack, gitDir, job.jobId, "recover");
        if (!stage) return "clear";
        let journal = load(stage.fd);
        if (journal?.state === "pending") {
          rollback(root, stage.fd, journal, clock.currentTimeMillisUnsafe());
          journal = load(stage.fd);
          ensure(journal?.state === "undone");
        }
        if (journal && journal.state !== "preparing") {
          const snapshot = journal;
          if (
            snapshot.files.some((_, index) => slotChanged(stage.fd, snapshot, index)) ||
            snapshot.time > clock.currentTimeMillisUnsafe() - retentionMs
          )
            return "keep";
          if (!isPruning(journal)) {
            journal = {
              ...journal,
              state: journal.state === "retained" ? "pruning-base" : "pruning-staged",
            };
            save(stage.fd, journal);
          }
        }
        removeStage(gitDir, stage, journal?.state === "preparing" ? undefined : journal);
        return "clear";
      } catch {
        return "keep";
      }
    }),
  ),
);

export const privateCheckoutStatus = Effect.fn("OpenCodePrivateWriteBack.checkoutStatus")(
  (checkout: string) =>
    Effect.sync((): "clear" | "blocked" | "late-edit" => {
      try {
        using stack = new DisposableStack();
        const location = gitDirectory(stack, checkout);
        if (!location) return "clear";
        const { gitDir } = location;
        let status: "clear" | "late-edit" = "clear";
        for (const name of NodeFS.readdirSync(handlePath(gitDir))) {
          const jobId = name.slice("t3-priv-".length);
          if (!name.startsWith("t3-priv-") || !idPattern.test(jobId)) continue;
          using jobStack = new DisposableStack();
          const stage = stageDirectory(jobStack, gitDir, jobId, "status");
          if (!stage) continue;
          const journal = load(stage.fd);
          stageNames(stage.fd, journal);
          if (!journal || journal.state === "preparing") continue;
          if (journal.state === "pending") return "blocked";
          if (journal.files.some((_, index) => slotChanged(stage.fd, journal, index)))
            status = "late-edit";
        }
        return status;
      } catch {
        return "blocked";
      }
    }),
);

const preparing = { state: "preparing", time: 0, files: [] } as const;

function discard(gitDir: number, stage: NonNullable<ReturnType<typeof stageDirectory>>) {
  save(stage.fd, preparing);
  removeStage(gitDir, stage);
}

export const writeBackPrivateOpenCode = Effect.fn("OpenCodePrivateWriteBack.writeBack")(
  function* (
    input: Job & {
      readonly work: string | number;
      readonly baseCommit: string;
      readonly exported: ReadonlyArray<Export>;
      readonly stillAllowed: () => Effect.Effect<boolean>;
    },
  ) {
    const stack = yield* Effect.acquireRelease(
      Effect.sync(() => new DisposableStack()),
      (stack) => Effect.orDie(Effect.try({ try: () => stack.dispose(), catch: refusal })),
    );
    const ready = yield* Effect.try({
      try: () => {
        ensure(idPattern.test(input.jobId) && oidPattern.test(input.baseCommit));
        ensure(
          typeof input.work === "string" || (Number.isSafeInteger(input.work) && input.work >= 3),
        );
        const work =
          typeof input.work === "string"
            ? absoluteDir(stack, input.work)
            : openDir(stack, handlePath(input.work), NodeFS.constants.O_RDONLY);
        const output = readOutput(work, input.exported);
        const checkout = gitDirectory(stack, input.checkout);
        ensure(checkout);
        const { root, gitDir } = checkout;
        ensure(git(root, "rev-parse", "--verify", "HEAD") === input.baseCommit);
        const stage = stageDirectory(stack, gitDir, input.jobId, "create");
        ensure(stage);
        try {
          save(stage.fd, preparing);
          const stageMount = mount(stage.fd);
          const targets = Array.from(output, ([file, bytes], index) => {
            const host = target(stack, root, file.path);
            const base = validateBase(stack, root, input.baseCommit, file, host, stageMount);
            const slot = endpoint(stage.fd, String(index));
            const id = syncFile(slot.path, bytes, base.mode);
            const entry = {
              path: file.path,
              parent: statId(at(host.fd, ".")),
              base,
              staged: { id, hash: digest(bytes), mode: base.mode },
            };
            return { host, slot, entry };
          });
          const journal = {
            state: "pending",
            time: 0,
            files: targets.map(({ entry }) => entry),
          } as const;
          save(stage.fd, journal);
          ensure(git(root, "rev-parse", "--verify", "HEAD") === input.baseCommit);
          return { root, gitDir, stage, targets, journal };
        } catch {
          discard(gitDir, stage);
          throw refusal();
        }
      },
      catch: refusal,
    });
    const clock = yield* Clock.Clock;
    const allowed = yield* Effect.exit(Effect.suspend(input.stillAllowed));
    yield* Effect.try({
      try: () => {
        const { root, gitDir, stage, targets, journal } = ready;
        if (allowed._tag !== "Success" || allowed.value !== true) {
          discard(gitDir, stage);
          throw refusal();
        }
        const undo = () =>
          rollback(
            root,
            stage.fd,
            journal,
            clock.currentTimeMillisUnsafe(),
            targets.map(({ host }) => host),
          );
        const checkParent = (entry: typeof Entry.Type) => {
          using check = new DisposableStack();
          const current = target(check, absoluteDir(check, input.checkout), entry.path);
          ensure(statId(at(current.fd, ".")) === entry.parent);
        };
        try {
          for (const { slot, host, entry } of targets) {
            checkParent(entry);
            exchange(slot, host);
            ensure(same(readFile(slot.path).stamp, entry.base));
          }
          ensure(git(root, "rev-parse", "--verify", "HEAD") === input.baseCommit);
          for (const { slot, host, entry } of targets) {
            checkParent(entry);
            ensure(
              same(readFile(slot.path).stamp, entry.base) &&
                same(readFile(host.path).stamp, entry.staged),
            );
          }
        } catch {
          undo();
          throw refusal();
        }
        try {
          save(stage.fd, { ...journal, state: "retained", time: clock.currentTimeMillisUnsafe() });
        } catch {
          // Rename may have published the commit even when the subsequent sync failed.
          if (load(stage.fd)?.state === "pending") undo();
          throw refusal();
        }
      },
      catch: refusal,
    });
  },
  (effect) => Effect.uninterruptible(Effect.scoped(effect)),
);
