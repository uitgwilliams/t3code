// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads without a client, node:crypto hashes a path.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "./config.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettings from "./serverSettings.ts";
import { managedWorktreesDirectories } from "./worktreesDirectory.ts";

export const WORKTREE_ROOT_MARKER = ".t3-worktrees-root";
export const WORKTREE_ROOT_CONFIRM = ".t3-worktrees-root-confirm";

const checks = Semaphore.makeUnsafe(1);
const RootRecord = Schema.fromJsonString(
  Schema.Struct({ path: Schema.String, realPath: Schema.String, id: Schema.String }),
);
type RootRec = typeof RootRecord.Type;
const decodeRecord = Schema.decodeUnknownEffect(RootRecord);
const encodeRecord = Schema.encodeSync(RootRecord);
const StoredSettings = fromLenientJson(
  Schema.Struct({
    worktreesDirectory: Schema.optionalKey(Schema.String),
    previousWorktreesDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
const decodeStored = Schema.decodeUnknownEffect(StoredSettings);
const emptyStored: typeof StoredSettings.Type = {};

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
export const isWorktreeRootUnavailableError = Schema.is(WorktreeRootUnavailableError);
export function findWorktreeRootUnavailableError(e: unknown): WorktreeRootUnavailableError | null {
  for (let cur = e, n = 0; n < 8 && cur != null; n++) {
    if (isWorktreeRootUnavailableError(cur)) return cur;
    cur = typeof cur === "object" && "cause" in cur ? (cur as { cause: unknown }).cause : null;
  }
  return null;
}

type FsErr = { readonly reason: { readonly _tag: string } };
const err = (root: string, reason: string, recoverable?: boolean) =>
  new WorktreeRootUnavailableError({ root, reason, recoverable });
const EMPTY_MARKER = `its marker file is empty (another process may be writing it). Try again; if nothing else is creating a worktree, delete the empty ${WORKTREE_ROOT_MARKER} file and try again`;
const sameInfo = (a: FileSystem.File.Info, b: FileSystem.File.Info, t: FileSystem.File.Type) =>
  a.type === t &&
  b.type === t &&
  a.dev === b.dev &&
  Option.isSome(a.ino) &&
  Option.getOrNull(a.ino) === Option.getOrNull(b.ino);
const HISTORY_SQL = `SELECT 1 FROM orchestration_v2_projection_threads WHERE CASE WHEN json_valid(payload_json) THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/')) END >= ? AND CASE WHEN json_valid(payload_json) THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/')) END < ? LIMIT 1`;

const threadsUsed = (dbPath: string, roots: ReadonlyArray<string>, root: string) =>
  Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
      try {
        const q = db.prepare(HISTORY_SQL);
        return [...new Set(roots)].some((r) => {
          const norm = r.replaceAll("\\", "/").replace(/\/+$/, "");
          const p = norm.replace(/[A-Z]/g, (c) => c.toLowerCase());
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
  const settingsSvc = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const policySvc = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const defaultRoot = path.resolve(config.worktreesDir);
  const recordsDir = path.join(config.stateDir, "worktree-roots");
  const caseFold = platform === "win32" || platform === "darwin";
  const fold = (v: string) => (caseFold ? v.toLowerCase() : v);
  const orNull = <A, E extends FsErr>(e: Effect.Effect<A, E>) =>
    Effect.catchIf(
      e,
      (x) => x.reason._tag === "NotFound",
      () => Effect.succeed(null),
    );
  const okOrNull = <A, E>(e: Effect.Effect<A, E>) => Effect.orElseSucceed(e, () => null);
  const contains = (root: string, target: string, exact = false) => {
    const rel = path.relative(exact ? root : fold(root), exact ? target : fold(target));
    return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
  };
  const recordPath = (key: string) =>
    path.join(recordsDir, NodeCrypto.createHash("sha256").update(fold(key)).digest("hex"));
  const sameFolder = Effect.fnUntraced(function* (a: string, b: string, missing = false) {
    const [ia, ib] = yield* Effect.all([okOrNull(fs.stat(a)), okOrNull(fs.stat(b))]);
    return ia ? ib !== null && sameInfo(ia, ib, "Directory") : missing && ib === null;
  });
  const containsPhysical = (root: string, target: string, missing = false) => {
    if (contains(root, target, true)) return Effect.succeed(true);
    if (!caseFold || !contains(root, target)) return Effect.succeed(false);
    let p = target;
    for (const s of path.relative(fold(root), fold(target)).split(path.sep))
      if (s) p = path.dirname(p);
    return sameFolder(root, p, missing);
  };

  // Links are followed even when they dangle, as on a missing drive; cycles refuse.
  const location = Effect.fnUntraced(function* (target: string) {
    const tail: string[] = [];
    for (let cur = target, links = 40; ;) {
      const real = yield* okOrNull(fs.realPath(cur));
      if (real !== null) return path.join(real, ...tail.toReversed());
      const link = yield* okOrNull(fs.readLink(cur));
      if (link !== null) {
        if (links-- === 0) return yield* err(target, "its path has a symbolic link loop", false);
        cur = path.resolve(path.dirname(cur), link);
        continue;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...tail.toReversed());
      tail.push(path.basename(cur));
      cur = parent;
    }
  });

  const dirOf = Effect.fnUntraced(function* (folder: string) {
    const real = yield* orNull(fs.realPath(folder));
    return real === null ? null : { real, info: yield* fs.lstat(real) };
  });
  const readRegular = Effect.fnUntraced(function* (file: string, folder: string) {
    const info = yield* orNull(fs.lstat(file));
    if (info === null) return null;
    if (info.type !== "File")
      return yield* err(folder, "its marker file is not an ordinary file", false);
    const text = yield* fs.readFileString(file);
    if (!sameInfo(info, yield* fs.lstat(file), "File"))
      return yield* err(folder, "its marker file changed while being read", false);
    return text.trim();
  });
  const readRecord = (file: string) =>
    Effect.flatMap(orNull(fs.readFileString(file)), (s) =>
      s === null ? Effect.succeed(null) : decodeRecord(s.trim()),
    );

  // Atomic via hard link; on volumes without hard links `wx` drops an empty marker on own write error.
  const writeWhole = Effect.fnUntraced(function* (file: string, content: string, keep: boolean) {
    const tmp = path.join(path.dirname(file), `.t3-${NodeCrypto.randomUUID()}.tmp`);
    const isExists = (e: FsErr) => e.reason._tag === "AlreadyExists";
    const wx = () =>
      fs.writeFileString(file, content, { flag: "wx" }).pipe(
        Effect.catchIf(isExists, () => Effect.succeed(null)),
        Effect.tapError(() =>
          Effect.flatMap(okOrNull(fs.lstat(file)), (s) =>
            s?.type === "File" && s.size === 0n
              ? Effect.ignore(fs.remove(file, { force: true }))
              : Effect.void,
          ),
        ),
      );
    const put = keep
      ? Effect.catch(fs.link(tmp, file), (e) => (isExists(e) ? Effect.succeed(null) : wx()))
      : fs.rename(tmp, file);
    return yield* Effect.ensuring(
      Effect.andThen(fs.writeFileString(tmp, content), put),
      Effect.ignore(fs.remove(tmp, { force: true })),
    ).pipe(Effect.map((v) => (v === null ? null : content)));
  });

  const mapErr = (folder: string, reason: string) => (c: unknown) =>
    isWorktreeRootUnavailableError(c) ? c : err(folder, reason, false);

  const judgeRoot = Effect.fnUntraced(function* (
    folder: string,
    key: string,
    fallback: RootRec | null,
    hist: string[],
  ) {
    return yield* Effect.gen(function* () {
      const record = (yield* readRecord(recordPath(key))) ?? fallback;
      const dir = yield* dirOf(folder);
      if (dir && dir.info.type !== "Directory")
        return yield* err(folder, "it is not a directory", false);
      const found = dir
        ? yield* readRegular(path.join(dir.real, WORKTREE_ROOT_MARKER), folder)
        : null;
      if (found === "") return yield* err(folder, EMPTY_MARKER, false);
      if (dir && record && found === record.id)
        return { ok: true as const, folder, key, dir, found, confirmed: false };
      const confirmed =
        dir !== null &&
        (yield* okOrNull(readRegular(path.join(dir.real, WORKTREE_ROOT_CONFIRM), folder))) === "";
      if (!confirmed) {
        const reason = found
          ? "a different folder is in its place"
          : dir
            ? "the folder T3 used before is not there"
            : "the folder is missing";
        if (record !== null) return yield* err(folder, reason);
        if (
          (yield* fs.exists(config.dbPath)) &&
          (yield* threadsUsed(config.dbPath, hist, folder))
        ) {
          if (found !== null || dir === null) return yield* err(folder, reason);
          const entries = yield* fs.readDirectory(dir.real);
          if (entries.every((n) => n === WORKTREE_ROOT_MARKER || n === WORKTREE_ROOT_CONFIRM))
            return yield* err(folder, "the folder T3 used before is empty");
        }
      }
      return { ok: false as const, folder, key, dir, found, confirmed };
    }).pipe(Effect.mapError(mapErr(folder, "it could not be read")));
  });

  const commitRoot = (j: Effect.Success<ReturnType<typeof judgeRoot>>) =>
    j.ok
      ? Effect.succeed(j.dir.real)
      : Effect.gen(function* () {
          const changed = err(j.folder, "the folder changed before its marker could be verified");
          if (!j.dir) yield* fs.makeDirectory(j.folder, { recursive: true });
          const dir = j.dir ?? (yield* dirOf(j.folder));
          if (!dir || dir.info.type !== "Directory") return yield* changed;
          const same = Effect.flatMap(okOrNull(dirOf(j.folder)), (c) =>
            c && c.real === dir.real && sameInfo(dir.info, c.info, "Directory")
              ? Effect.void
              : changed,
          );
          const marker = path.join(dir.real, WORKTREE_ROOT_MARKER);
          if (j.dir) yield* same;
          const want = j.found ?? (yield* writeWhole(marker, NodeCrypto.randomUUID(), true));
          const id = yield* readRegular(marker, j.folder);
          yield* same;
          if (id === "") return yield* err(j.folder, EMPTY_MARKER, false);
          if (id === null || (want !== null && id !== want)) return yield* changed;
          yield* fs.makeDirectory(recordsDir, { recursive: true });
          yield* writeWhole(
            recordPath(j.key),
            encodeRecord({ path: j.key, realPath: dir.real, id }),
            false,
          );
          if (j.confirmed) {
            const confirm = path.join(dir.real, WORKTREE_ROOT_CONFIRM);
            yield* Effect.ignore(Effect.andThen(same, fs.remove(confirm, { force: true })));
          }
          return dir.real;
        }).pipe(Effect.mapError(mapErr(j.folder, "its marker file could not be written")));

  const snapshot = Effect.fnUntraced(function* (setting = "", extra: ReadonlyArray<string> = []) {
    const names = yield* Effect.option(orNull(fs.readDirectory(recordsDir)));
    const read = yield* Effect.forEach(
      (Option.getOrNull(names) ?? []).filter((n) => !n.startsWith(".")),
      (n) => Effect.option(readRecord(path.join(recordsDir, n))),
    );
    const records = read.flatMap(Option.toArray).filter((r) => r !== null);
    const live = Option.isSome(settingsSvc) ? yield* okOrNull(settingsSvc.value.getSettings) : null;
    const ps = Option.getOrNull(policySvc)?.settings;
    const pol = ps ? ps.applyLocks(ps.defaults).worktreesDirectory : "";
    const raw = yield* Effect.result(orNull(fs.readFileString(config.settingsPath)));
    const parsed =
      raw._tag === "Success" && raw.success !== null
        ? yield* Effect.option(decodeStored(raw.success))
        : Option.some(emptyStored);
    const settingsUnread = raw._tag === "Failure" || Option.isNone(parsed);
    const d = Option.getOrElse(parsed, () => emptyStored);
    const prev = [
      ...extra,
      ...(live ? [live.worktreesDirectory, ...live.previousWorktreesDirectories] : []),
      pol,
      d.worktreesDirectory ?? "",
      ...(d.previousWorktreesDirectories ?? []),
      ...records.map((r) => r.path),
    ];
    const allDirs = managedWorktreesDirectories(
      { worktreesDirectory: setting, previousWorktreesDirectories: prev },
      defaultRoot,
      path,
      home,
    );
    const directories: string[] = [];
    for (const dir of allDirs) {
      const sameDefault = fold(dir) === fold(defaultRoot) && (yield* sameFolder(dir, defaultRoot));
      if (dir !== defaultRoot && !sameDefault) directories.push(dir);
    }
    const recordsUnread = Option.isNone(names) || read.some(Option.isNone);
    const hasCustom =
      recordsUnread || settingsUnread || setting !== "" || directories.length + records.length > 0;
    return { setting, directories, records, recordsUnread, settingsUnread, hasCustom };
  });

  type Snap = Effect.Success<ReturnType<typeof snapshot>>;
  const claimOne = Effect.fnUntraced(function* (snap: Snap, target: string) {
    const unreadMsg = `T3's settings or its records in ${recordsDir} could not be read`;
    if (snap.recordsUnread) return yield* err(target, unreadMsg, false);
    const lexical = path.resolve(target);
    const real = yield* location(lexical);
    const byPath = new Map(snap.records.map((r) => [fold(r.path), r]));
    const holding = new Map<string, [string, string, RootRec | null, string[], boolean]>();
    const add = (dir: string, key: string, rec: RootRec | null, hist: string[], force = false) => {
      const lex = contains(dir, lexical);
      if ((force || !holding.has(fold(dir))) && (lex || contains(dir, real)))
        holding.set(fold(dir), [dir, key, byPath.get(fold(dir)) ?? rec, hist, lex]);
    };
    for (const root of snap.directories) {
      const own = byPath.get(fold(root)) ?? null;
      const cur = yield* location(root);
      if (yield* containsPhysical(root, lexical, true)) add(root, root, own, [root, cur], true);
      else add(cur, own && fold(own.realPath) === fold(cur) ? root : cur, own, [root, cur]);
      if (own && fold(own.realPath) !== fold(cur) && fold(own.realPath) !== fold(root))
        add(own.realPath, own.realPath, own, [own.realPath]);
    }
    const has = (d: string) => Effect.forEach([lexical, real], (t) => containsPhysical(d, t, true));
    for (const [k, [d]] of holding) if (!(yield* has(d)).some(Boolean)) holding.delete(k);
    if (
      snap.settingsUnread &&
      (snap.setting !== "" ||
        holding.size > 0 ||
        !(yield* containsPhysical(yield* location(defaultRoot), real)))
    )
      return yield* err(target, unreadMsg, false);
    const list = [...holding.values()];
    const judged = yield* Effect.forEach(list, ([d, k, r, h]) => judgeRoot(d, k, r, h));
    const lexRoot = list.find((e) => e[4])?.[0];
    const checkDest = Effect.fnUntraced(function* (dirs: ReadonlyArray<string>, dest: string) {
      if (lexRoot && !(yield* Effect.forEach(dirs, (d) => containsPhysical(d, dest))).some(Boolean))
        return yield* err(lexRoot, "its target resolves outside this worktree location", false);
    });
    yield* checkDest(yield* Effect.forEach(judged, (j) => location(j.dir?.real ?? j.folder)), real);
    yield* checkDest(yield* Effect.forEach(judged, commitRoot), yield* location(lexical));
  }, checks.withPermits(1));

  const claim = Effect.fnUntraced(function* (
    targets: string | ReadonlyArray<string>,
    setting = "",
    extra?: ReadonlyArray<string>,
    preSnap?: Snap,
  ) {
    const snap = preSnap && !preSnap.hasCustom ? preSnap : yield* snapshot(setting, extra);
    if (!snap.hasCustom) return;
    for (const t of typeof targets === "string" ? [targets] : [...new Set(targets)])
      yield* claimOne(snap, t);
  });

  return { claim, snapshot };
});
