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
import { managedWorktreesDirectories, resolveWorktreesDirectory } from "./worktreesDirectory.ts";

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
              Effect.catch(() =>
                fileSystem.exists(file).pipe(
                  // Some removable drives have no hard links.
                  Effect.flatMap((exists) =>
                    exists ? Effect.void : fileSystem.rename(written, file),
                  ),
                ),
              ),
            )
          : fileSystem.rename(written, file),
      ),
      Effect.ensuring(fileSystem.remove(written, { force: true }).pipe(Effect.ignore)),
    );
  });

  /** `probe` applies the rules for writing without writing; `claim` also marks the folder. */
  const checkRoot = Effect.fnUntraced(function* (root: string, mode: "probe" | "claim" | "remove") {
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
    if (found && record !== null) return yield* unavailable("a different folder is in its place");
    if (!present && (record !== null || mode === "remove"))
      return yield* unavailable("the folder is missing");
    if (found === null && record !== null)
      return yield* unavailable("the folder T3 used before is not there");
    // Only a folder this server marked, or the user's own empty marker, vouches for a removal.
    if (found !== "" && mode === "remove")
      return yield* unavailable(
        "T3 has not created a worktree there since it began marking folders",
      );
    if (found === null) {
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
      if (used && !present) return yield* unavailable("the folder is missing");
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

  // Null when the settings or a record exist but cannot be read: a custom folder may be unknown.
  const knownRoots = Effect.fnUntraced(
    function* (setting: string) {
      const names = yield* fileSystem
        .readDirectory(recordsDir)
        .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([])));
      const records = (yield* Effect.forEach(
        names.filter((name) => !name.startsWith(".")),
        (name) => readRecord(path.join(recordsDir, name)),
      )).filter((record) => record !== null);
      yield* readIfPresent(config.settingsPath);
      const managed = yield* Effect.fromOption(policy);
      const [failure, stored] = yield* Effect.all([
        readServerSettingsFileFailure,
        readServerSettingsFromDisk,
      ]).pipe(
        Effect.provideService(ManagedPolicy.ManagedPolicy, managed),
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      if (Option.isSome(failure)) return null;
      const directories = managedWorktreesDirectories(
        {
          worktreesDirectory: setting,
          previousWorktreesDirectories: [
            stored.worktreesDirectory,
            ...stored.previousWorktreesDirectories,
            ...records.map((record) => record.path),
          ],
        },
        defaultRoot,
        path,
        home,
      );
      return directories
        .filter((root) => root !== defaultRoot)
        .map((root) => ({
          root,
          recorded: records
            .filter((record) => record.path === root)
            .map(({ realPath }) => realPath),
        }));
    },
    Effect.orElseSucceed(() => null),
  );

  /** Succeeds with whether a folder T3 manages holds `target`. */
  const check = Effect.fnUntraced(function* (
    target: string,
    mode: "claim" | "remove",
    setting = "",
  ) {
    const known = yield* knownRoots(setting);
    const lexical = path.resolve(target);
    const real = yield* location(lexical);
    const inDefault = contains(yield* location(defaultRoot), real);
    if (known === null) {
      if (mode === "claim" && setting === "" && inDefault) return true;
      return yield* new WorktreeRootUnavailableError({
        root: target,
        reason: `T3's settings or its records in ${recordsDir} could not be read`,
      });
    }
    const holding = yield* Effect.filter(known, ({ root, recorded }) =>
      Effect.map(location(root), (current) =>
        [root, current, ...recorded].some(
          (folder) => contains(folder, lexical) || contains(folder, real),
        ),
      ),
    );
    // All of them before any is marked, so a refusal leaves nothing behind.
    for (const step of mode === "claim" ? (["probe", "claim"] as const) : (["remove"] as const)) {
      for (const { root } of holding) yield* checkRoot(root, step);
    }
    return inDefault || holding.length > 0;
  }, checks.withPermits(1));

  const claim = (target: string, setting?: string) => check(target, "claim", setting);

  return {
    /** Call before writing at `target`, with the `setting` in force when it chose the path. */
    claim,
    /** `claim` for a new worktree of the repository at `cwd`, before its branch is made. */
    claimFor: Effect.fnUntraced(function* (cwd: string, setting: string) {
      const directory = resolveWorktreesDirectory(setting, defaultRoot, path, home);
      if (directory === null) {
        return yield* new WorktreeRootUnavailableError({
          root: setting,
          reason: "it must be an absolute folder on this machine, not a drive root",
        });
      }
      yield* claim(path.join(directory, path.basename(path.resolve(cwd))), setting);
    }),
    /** Call before removing `target` or forgetting what T3 or Git records about it. */
    checkRemoval: (target: string) => check(target, "remove"),
    /** True when `target` is in the default folder or a custom one that is certainly there. */
    isAvailable: (target: string) =>
      check(target, "remove").pipe(Effect.orElseSucceed(() => false)),
    /** False when T3 has only ever used the default folder. */
    mayHaveCustomRoot: Effect.map(knownRoots(""), (known) => known === null || known.length > 0),
  };
});
