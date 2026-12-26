// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads without a client, node:crypto hashes a path.
/**
 * A custom worktree location can sit on a drive that is not connected. The path then looks
 * missing, or is an empty mount point: writing there puts worktrees on the wrong disk, and
 * removing there forgets worktrees that still exist. Each custom folder T3 uses holds a marker
 * file with a random id, and the server's state directory records that id with the folder's path.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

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
import { readServerSettingsFileFailure, readServerSettingsFromDisk } from "./serverSettings.ts";
import { managedWorktreesDirectories } from "./worktreesDirectory.ts";

export const WORKTREE_ROOT_MARKER = ".t3-worktrees-root";

// One check at a time, so two first uses cannot each record a different id.
const checks = Semaphore.makeUnsafe(1);

const RootRecord = Schema.fromJsonString(
  Schema.Struct({ path: Schema.String, realPath: Schema.String, id: Schema.String }),
);
const decodeRecord = Schema.decodeUnknownEffect(RootRecord);
const encodeRecord = Schema.encodeSync(RootRecord);

export class WorktreeRootUnavailableError extends Schema.TaggedError<WorktreeRootUnavailableError>()(
  "WorktreeRootUnavailableError",
  { root: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `The worktree location "${this.root}" is not available: ${this.reason}. Reconnect its drive, or change the location in Settings → Worktrees. If this is the right folder, put an empty file named ${WORKTREE_ROOT_MARKER} in it.`;
  }
}

class ThreadHistoryReadError extends Schema.TaggedError<ThreadHistoryReadError>()(
  "ThreadHistoryReadError",
  { cause: Schema.Defect() },
) {}

const isNotFound = (error: { readonly reason: { readonly _tag: string } }) =>
  error.reason._tag === "NotFound";

/** True when a thread has had a worktree under one of `roots`. Read without the server's client. */
const threadsUsed = (dbPath: string, roots: ReadonlyArray<string>) =>
  Effect.try({
    try: () => {
      // This blocks the event loop, so a locked database is reported rather than waited out.
      const database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
      try {
        // The expression of orchestration_v2_projection_threads_worktree_path_key_idx.
        const key = `CASE WHEN json_valid(payload_json) THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/')) END`;
        const query = database.prepare(
          `SELECT 1 FROM orchestration_v2_projection_threads WHERE ${key} >= ? AND ${key} < ? LIMIT 1`,
        );
        return roots.some((root) => {
          // SQLite's lower() folds ASCII letters only.
          const prefix = root
            .replaceAll("\\", "/")
            .replace(/\/+$/, "")
            .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
          // "0" is the character after "/".
          return query.get(`${prefix}/`, `${prefix}0`) !== undefined;
        });
      } finally {
        database.close();
      }
    },
    catch: (cause) => new ThreadHistoryReadError({ cause }),
  });

/**
 * Checks the custom folders that hold a path before anything is written or removed there.
 * An unavailable folder wins over any other folder holding the same path.
 */
export const makeWorktreeRootGuard = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const policy = yield* ManagedPolicy.ManagedPolicy.pipe(
    Effect.provide(ManagedPolicy.layer.pipe(Layer.provide(NodeChildProcessSpawner.layer))),
    Effect.option,
  );
  const defaultRoot = path.resolve(config.worktreesDir);
  const recordsDir = path.join(config.stateDir, "worktree-roots");

  const fold = (value: string) =>
    platform === "win32" || platform === "darwin" ? value.toLowerCase() : value;
  const contains = (root: string, target: string) => {
    const relative = path.relative(fold(root), fold(target));
    return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
  };
  const holds = (folders: ReadonlyArray<string>, lexical: string, real: string) =>
    folders.some((folder) => contains(folder, lexical) || contains(folder, real));

  // Where Git would write: links are followed even when they dangle, as on a missing drive.
  const location = (target: string, links = 40): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() =>
        fileSystem.readLink(target).pipe(
          Effect.flatMap((link) =>
            links === 0
              ? Effect.succeed(target)
              : location(path.resolve(path.dirname(target), link), links - 1),
          ),
          Effect.catch(() => {
            const parent = path.dirname(target);
            return parent === target
              ? Effect.succeed(target)
              : Effect.map(location(parent, links), (real) =>
                  path.join(real, path.basename(target)),
                );
          }),
        ),
      ),
    );

  const readIfPresent = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map((content): string | null => content.trim()),
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
    );
  const readRecord = (file: string) =>
    readIfPresent(file).pipe(
      Effect.flatMap((content) =>
        content === null ? Effect.succeed(null) : decodeRecord(content),
      ),
    );

  // Never seen half written: another process would take an empty marker for the user's own.
  const writeWhole = Effect.fnUntraced(function* (file: string, content: string, keep: boolean) {
    const written = path.join(path.dirname(file), `.t3-${NodeCrypto.randomUUID()}.tmp`);
    yield* fileSystem.writeFileString(written, content).pipe(
      Effect.andThen(
        keep
          ? fileSystem.link(written, file).pipe(
              Effect.catch((error) =>
                error.reason._tag === "AlreadyExists"
                  ? Effect.void
                  : // Some removable drives have no hard links. This fails if another server won.
                    fileSystem.writeFileString(file, content, { flag: "wx" }),
              ),
            )
          : fileSystem.rename(written, file),
      ),
      Effect.ensuring(fileSystem.remove(written, { force: true }).pipe(Effect.ignore)),
    );
  });

  /** `probe` applies the rules for writing without writing; `claim` also marks the folder. */
  const checkRoot = Effect.fnUntraced(function* (root: string, mode: "probe" | "claim") {
    const unavailable = (reason: string) => new WorktreeRootUnavailableError({ root, reason });
    const unreadable = () => unavailable("it could not be read");
    const marker = path.join(root, WORKTREE_ROOT_MARKER);
    const recordFile = path.join(
      recordsDir,
      NodeCrypto.createHash("sha256").update(fold(root)).digest("hex"),
    );
    const record = yield* readRecord(recordFile).pipe(Effect.mapError(unreadable));
    const present = yield* fileSystem.exists(root).pipe(Effect.mapError(unreadable));
    const found = present ? yield* readIfPresent(marker).pipe(Effect.mapError(unreadable)) : null;
    if (record !== null && found === record.id) return;
    const emptied = present ? "the folder T3 used before is not there" : "the folder is missing";
    const gone = unavailable(found ? "a different folder is in its place" : emptied);
    if (found !== "" && record !== null) return yield* gone;
    if (found !== "") {
      const used = (yield* fileSystem.exists(config.dbPath).pipe(Effect.mapError(unreadable)))
        ? yield* threadsUsed(config.dbPath, [root, yield* location(root)]).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("worktree location: thread history could not be read", { cause }),
            ),
            Effect.mapError(() =>
              unavailable("T3's thread history is busy or could not be read, so try again"),
            ),
          )
        : false;
      if (used && (found || !present)) return yield* gone;
      // Used before markers existed: only a folder that still holds something is that folder.
      if (
        used &&
        (yield* fileSystem.readDirectory(root).pipe(Effect.mapError(unreadable))).length === 0
      )
        return yield* unavailable("the folder T3 used before is empty");
    }
    if (mode === "probe") return;

    yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(root, { recursive: true });
      if (!found) yield* writeWhole(marker, record?.id ?? NodeCrypto.randomUUID(), found === null);
      // Of two servers' first uses, both keep the id that landed.
      const id = yield* fileSystem.readFileString(marker);
      const realPath = yield* fileSystem.realPath(root);
      yield* fileSystem.makeDirectory(recordsDir, { recursive: true });
      yield* writeWhole(recordFile, encodeRecord({ path: root, realPath, id: id.trim() }), false);
    }).pipe(Effect.mapError(() => unavailable("its marker file could not be written")));
  });

  /** `unread`: settings or `some` records, or `all` records, could not be read. */
  const knownRoots = Effect.fnUntraced(function* (setting: string) {
    const names = yield* fileSystem.readDirectory(recordsDir).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed([])),
      Effect.option,
    );
    const read = yield* Effect.forEach(
      Option.getOrElse(names, () => []).filter((name) => !name.startsWith(".")),
      (name) => Effect.option(readRecord(path.join(recordsDir, name))),
    );
    const records = read.flatMap(Option.toArray).filter((record) => record !== null);
    const stored = yield* Effect.gen(function* () {
      yield* readIfPresent(config.settingsPath);
      if (Option.isSome(yield* readServerSettingsFileFailure)) return null;
      const settings = yield* readServerSettingsFromDisk;
      return [settings.worktreesDirectory, ...settings.previousWorktreesDirectories];
    }).pipe(
      Effect.provideServiceEffect(ManagedPolicy.ManagedPolicy, Effect.fromOption(policy)),
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.orElseSucceed(() => null),
    );
    const previousWorktreesDirectories = [...(stored ?? []), ...records.map(({ path }) => path)];
    const directories = managedWorktreesDirectories(
      { worktreesDirectory: setting, previousWorktreesDirectories },
      defaultRoot,
      path,
      home,
    );
    const roots = yield* Effect.forEach(
      directories.filter((root) => root !== defaultRoot),
      (root) =>
        Effect.map(location(root), (current) => ({
          root,
          folders: [root, current, ...records.map((r) => (r.path === root ? r.realPath : root))],
        })),
    );
    const partial = stored === null || read.some(Option.isNone);
    const unread = Option.isNone(names) ? "all" : partial ? "some" : null;
    return { roots, ids: records.map((record) => record.id), unread };
  });

  /** Where `target` is: the known custom folders that hold it by any path, or the default one. */
  const locate = Effect.fnUntraced(function* (target: string, setting = "") {
    const known = yield* knownRoots(setting);
    const lexical = path.resolve(target);
    const real = yield* location(lexical);
    const holding = known.roots.filter(({ folders }) => holds(folders, lexical, real));
    const inDefault = contains(yield* location(defaultRoot), real);
    const unreadable = new WorktreeRootUnavailableError({
      root: target,
      reason: `T3's settings or its records in ${recordsDir} could not be read`,
    });
    return { ...known, lexical, holding, inDefault, unreadable };
  });

  const claim = Effect.fnUntraced(function* (target: string, setting = "") {
    const { holding, inDefault, unread, unreadable } = yield* locate(target, setting);
    const plainDefault = inDefault && setting === "" && holding.length === 0;
    if (unread === "all" || (unread !== null && !plainDefault)) return yield* unreadable;
    // All of them before any is marked, so a refusal leaves nothing behind.
    for (const step of ["probe", "claim"] as const) {
      for (const { root } of holding) yield* checkRoot(root, step);
    }
  }, checks.withPermits(1));

  const checkForget = Effect.fnUntraced(function* (target: string) {
    const gitFile = path.join(path.resolve(target), ".git");
    if (yield* fileSystem.exists(gitFile).pipe(Effect.orElseSucceed(() => false))) return;
    const { lexical, holding, ids, inDefault, unread, unreadable } = yield* locate(target);
    if (unread !== null) return yield* unreadable;
    if (inDefault && holding.length === 0) return;
    for (let folder = lexical; folder !== path.dirname(folder);) {
      folder = path.dirname(folder);
      const file = path.join(folder, WORKTREE_ROOT_MARKER);
      const marker = yield* readIfPresent(file).pipe(Effect.orElseSucceed(() => null));
      if (marker === null || (marker !== "" && !ids.includes(marker))) continue;
      const real = yield* location(folder);
      // A marker says nothing about another location nested below it.
      if (holding.some(({ folders }) => !holds(folders, folder, real))) break;
      return marker === "" ? yield* checkRoot(folder, "claim") : undefined;
    }
    return yield* new WorktreeRootUnavailableError({
      root: holding[0]?.root ?? path.dirname(lexical),
      reason: "nothing there shows that it is the folder T3 used",
    });
  }, checks.withPermits(1));

  return {
    /** Call before writing at `target`, with the `setting` in force when it chose the path. */
    claim,
    /** Call before forgetting what T3 or Git records about `target`, or removing it. */
    checkForget,
    /** Where Git registers `target`. */
    location,
    /** False when T3 has only ever used the default folder. */
    mayHaveCustomRoot: Effect.map(
      knownRoots(""),
      ({ roots, unread }) => unread !== null || roots.length > 0,
    ),
  };
});
