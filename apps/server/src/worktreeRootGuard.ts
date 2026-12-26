// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads without a client, node:crypto hashes a path.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "./config.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { readServerSettingsFileReport, readServerSettingsFromDisk } from "./serverSettings.ts";
import { managedWorktreesDirectories } from "./worktreesDirectory.ts";

export const WORKTREE_ROOT_MARKER = ".t3-worktrees-root";
export const WORKTREE_ROOT_CONFIRM = ".t3-worktrees-root-confirm";

const checks = Semaphore.makeUnsafe(1);
const RootRecord = Schema.fromJsonString(
  Schema.Struct({ path: Schema.String, realPath: Schema.String, id: Schema.String }),
);
type RootRecordValue = typeof RootRecord.Type;
const decodeRecord = Schema.decodeUnknownEffect(RootRecord);
const encodeRecord = Schema.encodeSync(RootRecord);

export class WorktreeRootUnavailableError extends Schema.TaggedError<WorktreeRootUnavailableError>()(
  "WorktreeRootUnavailableError",
  { root: Schema.String, reason: Schema.String, recoverable: Schema.optional(Schema.Boolean) },
) {
  override get message(): string {
    const base = `The worktree location "${this.root}" is not available: ${this.reason}. Reconnect its drive, or change the location in Settings → Worktrees.`;
    return this.recoverable === false
      ? base
      : `${base} If this is the right folder, put an empty file named ${WORKTREE_ROOT_CONFIRM} in it.`;
  }
}
const isWorktreeRootUnavailableError = Schema.is(WorktreeRootUnavailableError);
export const findWorktreeRootUnavailableError = (
  cause: unknown,
  depth = 4,
): WorktreeRootUnavailableError | null =>
  isWorktreeRootUnavailableError(cause)
    ? cause
    : depth > 0 && typeof cause === "object" && cause !== null && "cause" in cause
      ? findWorktreeRootUnavailableError((cause as { readonly cause: unknown }).cause, depth - 1)
      : null;

const notFound = (e: { readonly reason: { readonly _tag: string } }) =>
  e.reason._tag === "NotFound";
const existsErr = (e: { readonly reason: { readonly _tag: string } }) =>
  e.reason._tag === "AlreadyExists";
const err = (root: string, reason: string, recoverable?: boolean) =>
  new WorktreeRootUnavailableError({ root, reason, recoverable });

const HISTORY_SQL = `SELECT 1 FROM orchestration_v2_projection_threads WHERE CASE WHEN json_valid(payload_json) THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/')) END >= ? AND CASE WHEN json_valid(payload_json) THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/')) END < ? LIMIT 1`;

const threadsUsed = (dbPath: string, roots: ReadonlyArray<string>, root: string) =>
  Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
      try {
        const q = db.prepare(HISTORY_SQL);
        return [...new Set(roots)].some((r) => {
          const p = r
            .replaceAll("\\", "/")
            .replace(/\/+$/, "")
            .replace(/[A-Z]/g, (c) => c.toLowerCase());
          return q.get(`${p}/`, `${p}0`) !== undefined;
        });
      } finally {
        db.close();
      }
    },
    catch: () => err(root, "T3's thread history is busy or could not be read, so try again", false),
  });

/** Checks every custom folder containing a write target (lexical and resolved) before writing. */
export const makeWorktreeRootGuard = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const policyLayer = ManagedPolicy.layer.pipe(
    Layer.provide([NodeChildProcessSpawner.layer, PlatformNodeCrypto.layer]),
  );
  const policy = yield* ManagedPolicy.ManagedPolicy.pipe(
    Effect.provide(policyLayer),
    Effect.option,
  );
  const defaultRoot = path.resolve(config.worktreesDir);
  const recordsDir = path.join(config.stateDir, "worktree-roots");
  const fold = (v: string) => (platform === "win32" || platform === "darwin" ? v.toLowerCase() : v);
  const contains = (root: string, target: string) => {
    const rel = path.relative(fold(root), fold(target));
    return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
  };
  const recordPath = (key: string) =>
    path.join(recordsDir, NodeCrypto.createHash("sha256").update(fold(key)).digest("hex"));

  // Links are followed even when they dangle, as on a missing drive.
  const location = Effect.fnUntraced(function* (target: string) {
    const tail: string[] = [];
    let cur = target;
    for (let links = 40; ;) {
      const real = yield* fs.realPath(cur).pipe(Effect.orElseSucceed(() => null));
      if (real !== null) return path.join(real, ...tail.toReversed());
      const link = links ? yield* fs.readLink(cur).pipe(Effect.orElseSucceed(() => null)) : null;
      if (link !== null) {
        cur = path.resolve(path.dirname(cur), link);
        links--;
        continue;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...tail.toReversed());
      tail.push(path.basename(cur));
      cur = parent;
    }
  });

  const readIfPresent = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((s): string | null => s.trim()),
      Effect.catchIf(notFound, () => Effect.succeed(null)),
    );
  const readRecord = (file: string) =>
    readIfPresent(file).pipe(
      Effect.flatMap((s) => (s === null ? Effect.succeed(null) : decodeRecord(s))),
    );

  // Atomic via hard link; on volumes without hard links `wx` fails if another server won, and
  // readers seeing an empty marker refuse with try-again rather than adopting or overwriting it.
  const writeWhole = Effect.fnUntraced(function* (file: string, content: string, keep: boolean) {
    const tmp = path.join(path.dirname(file), `.t3-${NodeCrypto.randomUUID()}.tmp`);
    const wx = () =>
      fs
        .writeFileString(file, content, { flag: "wx" })
        .pipe(Effect.catchIf(existsErr, () => Effect.void));
    const link = () =>
      fs.link(tmp, file).pipe(Effect.catch((e) => (existsErr(e) ? Effect.void : wx())));
    yield* fs
      .writeFileString(tmp, content)
      .pipe(
        Effect.andThen(keep ? link() : fs.rename(tmp, file)),
        Effect.ensuring(fs.remove(tmp, { force: true }).pipe(Effect.ignore)),
      );
  });

  const checkRoot = Effect.fnUntraced(function* (
    folder: string,
    recordKey: string,
    fallback: RootRecordValue | null,
    historyRoots: ReadonlyArray<string>,
    mode: "probe" | "claim",
  ) {
    const writing = err(folder, "its marker file is still being written, so try again", false);
    const marker = path.join(folder, WORKTREE_ROOT_MARKER);
    const confirm = path.join(folder, WORKTREE_ROOT_CONFIRM);
    const recordFile = recordPath(recordKey);
    const tryRead = <A, E>(e: Effect.Effect<A, E>) =>
      Effect.mapError(e, () => err(folder, "it could not be read", false));
    const record = (yield* tryRead(readRecord(recordFile))) ?? fallback;
    const present = yield* tryRead(fs.exists(folder));
    const found = present ? yield* tryRead(readIfPresent(marker)) : null;
    if (found === "") return yield* writing;
    if (record !== null && found === record.id) return;
    const confirmed =
      present &&
      (yield* tryRead(
        fs.lstat(confirm).pipe(
          Effect.flatMap((s) =>
            s.type === "File" ? readIfPresent(confirm) : Effect.succeed(null),
          ),
          Effect.map((s) => s === ""),
          Effect.catchIf(notFound, () => Effect.succeed(false)),
        ),
      ));
    if (!confirmed) {
      const reason = found
        ? "a different folder is in its place"
        : present
          ? "the folder T3 used before is not there"
          : "the folder is missing";
      if (record !== null) return yield* err(folder, reason);
      const used =
        (yield* tryRead(fs.exists(config.dbPath))) &&
        (yield* threadsUsed(config.dbPath, historyRoots, folder));
      if (used && (found !== null || !present)) return yield* err(folder, reason);
      if (
        used &&
        (yield* tryRead(fs.readDirectory(folder))).every(
          (n) => n === WORKTREE_ROOT_MARKER || n === WORKTREE_ROOT_CONFIRM,
        )
      )
        return yield* err(folder, "the folder T3 used before is empty");
    }
    if (mode === "probe") return;
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(folder, { recursive: true });
      if (found === null) yield* writeWhole(marker, record?.id ?? NodeCrypto.randomUUID(), true);
      const id = (yield* fs.readFileString(marker)).trim();
      if (id === "") return yield* writing;
      yield* fs.makeDirectory(recordsDir, { recursive: true });
      const realPath = yield* fs.realPath(folder);
      yield* writeWhole(recordFile, encodeRecord({ path: recordKey, realPath, id }), false);
      if (confirmed) yield* fs.remove(confirm, { force: true }).pipe(Effect.ignore);
    }).pipe(
      Effect.mapError((e) =>
        isWorktreeRootUnavailableError(e)
          ? e
          : err(folder, "its marker file could not be written", false),
      ),
    );
  });

  const knownRoots = Effect.fnUntraced(function* (setting: string) {
    const names = yield* fs.readDirectory(recordsDir).pipe(
      Effect.catchIf(notFound, () => Effect.succeed([])),
      Effect.option,
    );
    const read = yield* Effect.forEach(
      Option.getOrElse(names, () => []).filter((n) => !n.startsWith(".")),
      (n) => Effect.option(readRecord(path.join(recordsDir, n))),
    );
    const records = read.flatMap(Option.toArray).filter((r) => r !== null);
    const stored = yield* Effect.gen(function* () {
      const report = yield* readServerSettingsFileReport;
      if (Option.isSome(report) && report.value._tag !== "SkippedProviderInstances") return null;
      const s = yield* readServerSettingsFromDisk;
      return [s.worktreesDirectory, ...s.previousWorktreesDirectories];
    }).pipe(
      Effect.provideServiceEffect(ManagedPolicy.ManagedPolicy, Effect.fromOption(policy)),
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.orElseSucceed(() => null),
    );
    const previousWorktreesDirectories = [...(stored ?? []), ...records.map((r) => r.path)];
    const directories = managedWorktreesDirectories(
      { worktreesDirectory: setting, previousWorktreesDirectories },
      defaultRoot,
      path,
      home,
    ).filter((r) => fold(r) !== fold(defaultRoot));
    const recordsUnread = Option.isNone(names) || read.some(Option.isNone);
    const settingsUnread = stored === null;
    const hasCustom =
      recordsUnread || settingsUnread || directories.length > 0 || records.length > 0;
    return { directories, records, recordsUnread, settingsUnread, hasCustom };
  });

  const claim = Effect.fnUntraced(function* (target: string, setting = "") {
    const { directories, records, recordsUnread, settingsUnread, hasCustom } =
      yield* knownRoots(setting);
    if (!hasCustom && setting === "") return;
    const unreadable = err(
      target,
      `T3's settings or its records in ${recordsDir} could not be read`,
      false,
    );
    if (recordsUnread) return yield* unreadable;
    const lexical = path.resolve(target);
    const real = yield* location(lexical);
    const byPath = new Map(records.map((r) => [fold(r.path), r]));
    const holding = new Map<string, [string, string, RootRecordValue | null, string[]]>();
    const add = (
      dir: string,
      key: string,
      rec: RootRecordValue | null,
      hist: string[],
      force = false,
    ) => {
      if ((force || !holding.has(fold(dir))) && (contains(dir, lexical) || contains(dir, real)))
        holding.set(fold(dir), [dir, key, byPath.get(fold(dir)) ?? rec, hist]);
    };
    for (const root of directories) {
      const own = byPath.get(fold(root)) ?? null;
      const cur = yield* location(root);
      if (contains(root, lexical)) add(root, root, own, [root, cur], true);
      else add(cur, own && fold(own.realPath) === fold(cur) ? root : cur, own, [root, cur]);
      if (own && fold(own.realPath) !== fold(cur) && fold(own.realPath) !== fold(root))
        add(own.realPath, own.realPath, own, [own.realPath]);
    }
    const inDefault = contains(yield* location(defaultRoot), real);
    if (settingsUnread && !(inDefault && setting === "" && holding.size === 0))
      return yield* unreadable;
    for (const step of ["probe", "claim"] as const) {
      for (const args of holding.values()) yield* checkRoot(...args, step);
    }
  }, checks.withPermits(1));

  const checkForget = Effect.fnUntraced(function* (target: string) {
    const { directories, records, recordsUnread, settingsUnread, hasCustom } =
      yield* knownRoots("");
    if (!hasCustom) return;
    const unreadable = err(
      target,
      `T3's settings or its records in ${recordsDir} could not be read`,
      false,
    );
    if (recordsUnread || settingsUnread) return yield* unreadable;
    const lexical = path.resolve(target);
    const real = yield* location(lexical);
    const defaultReal = yield* location(defaultRoot);
    const inDefault =
      (contains(defaultRoot, lexical) || contains(defaultReal, lexical)) &&
      contains(defaultReal, real) &&
      fold(real) !== fold(defaultReal);
    const customDirs = new Set<string>();
    for (const root of directories) {
      customDirs.add(root);
      customDirs.add(yield* location(root));
    }
    for (const rec of records) {
      customDirs.add(rec.path);
      customDirs.add(rec.realPath);
    }
    const inCustom = [...customDirs].some((dir) => contains(dir, lexical) || contains(dir, real));
    if (inDefault && !inCustom) return;
    return yield* err(
      target,
      "its folder is missing outside the default worktrees folder, so T3 will not forget its Git registration (if you deleted it on purpose, run `git worktree prune`)",
      false,
    );
  }, checks.withPermits(1));

  return {
    claim,
    checkForget,
    resolveLocation: location,
    mayHaveCustomRoot: Effect.map(knownRoots(""), (k) => k.hasCustom),
  };
});
