// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads without a client, node:crypto hashes a path.
/**
 * A custom worktree location can sit on a drive that is not connected. The path then looks
 * missing, or is an empty mount point, and writing there puts worktrees on the wrong disk.
 * Each custom folder T3 uses holds a marker file with a random id, and the server's state
 * directory records that id. The default folder is never checked.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { fromLenientJson } from "@t3tools/shared/schemaJson";

import * as ServerConfig from "./config.ts";
import { managedWorktreesDirectories, resolveWorktreesDirectory } from "./worktreesDirectory.ts";

export const WORKTREE_ROOT_MARKER = ".t3-worktrees-root";

// One claim at a time, so two first uses cannot each record a different id.
const claims = Semaphore.makeUnsafe(1);

// Read from disk so that every worktree creator can check without the settings service.
const ConfiguredRoots = Schema.Struct({
  worktreesDirectory: Schema.optionalKey(Schema.String),
  previousWorktreesDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeConfiguredRoots = Schema.decodeUnknownEffect(fromLenientJson(ConfiguredRoots));

export class WorktreeRootUnavailableError extends Schema.TaggedError<WorktreeRootUnavailableError>()(
  "WorktreeRootUnavailableError",
  { root: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `The worktree location "${this.root}" is not available: ${this.reason}. Reconnect its drive, or change the location in Settings → Worktrees. If this is the right folder, create an empty file named ${WORKTREE_ROOT_MARKER} in it.`;
  }
}

class ThreadHistoryReadError extends Schema.TaggedError<ThreadHistoryReadError>()(
  "ThreadHistoryReadError",
  { cause: Schema.Defect() },
) {}

const isNotFound = (error: { readonly reason: { readonly _tag: string } }) =>
  error.reason._tag === "NotFound";

/** True when a thread has had a worktree under one of `roots`. Read without the server's client. */
const threadsUsed = (
  dbPath: string,
  roots: ReadonlyArray<string>,
  path: Path.Path,
  fold: boolean,
) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
      try {
        const rows = database
          .prepare(
            `SELECT DISTINCT CASE WHEN json_valid(payload_json)
               THEN json_extract(payload_json, '$.worktreePath') END AS worktreePath
             FROM orchestration_v2_projection_threads`,
          )
          .all();
        const key = (value: string) => (fold ? value.toLowerCase() : value);
        return rows.some(({ worktreePath }) => {
          if (typeof worktreePath !== "string") return false;
          return roots.some((root) => {
            const relative = path.relative(key(root), key(path.resolve(worktreePath)));
            return (
              relative !== "" && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".."
            );
          });
        });
      } finally {
        database.close();
      }
    },
    catch: (cause) => new ThreadHistoryReadError({ cause }),
  });

/**
 * Checks custom worktree folders before anything is written under or removed from them.
 * `claim` marks a folder that was never used; without it the check changes nothing.
 */
export const makeWorktreeRootGuard = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir, dbPath, settingsPath, worktreesDir } = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const fold = platform === "win32" || platform === "darwin";
  const recordsDir = path.join(stateDir, "worktree-roots");

  const readIfPresent = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map((content): string | null => content.trim()),
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
    );

  const realOrSame = (directory: string) =>
    fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => directory));

  const checkRoot = Effect.fnUntraced(function* (root: string, claim: boolean) {
    const unavailable = (reason: string) => new WorktreeRootUnavailableError({ root, reason });
    const marker = path.join(root, WORKTREE_ROOT_MARKER);
    const record = path.join(
      recordsDir,
      NodeCrypto.createHash("sha256")
        .update(fold ? root.toLowerCase() : root)
        .digest("hex"),
    );
    const unreadable = () => unavailable("it could not be read");
    const recorded = (yield* readIfPresent(record).pipe(Effect.mapError(unreadable))) || null;
    const present = yield* fileSystem.exists(root).pipe(Effect.mapError(unreadable));
    const found = present ? yield* readIfPresent(marker).pipe(Effect.mapError(unreadable)) : null;
    if (recorded !== null && found === recorded) return;

    const writeFailed = () => unavailable("its marker file could not be written");
    const remember = (id: string) =>
      fileSystem
        .makeDirectory(recordsDir, { recursive: true })
        .pipe(Effect.andThen(fileSystem.writeFileString(record, id)), Effect.mapError(writeFailed));
    if (found) {
      if (recorded !== null) return yield* unavailable("a different folder is in its place");
      // Marked by another T3 state directory, or this one's record was lost.
      if (claim) yield* remember(found);
      return;
    }
    // An empty marker is the user saying this is the folder; an unmounted mount point has none.
    if (found === null) {
      if (recorded !== null) {
        return yield* unavailable(
          present ? "the folder T3 used before is not there" : "the folder is missing",
        );
      }
      const used = yield* threadsUsed(dbPath, [root, yield* realOrSame(root)], path, fold).pipe(
        // No database yet means no thread ever used any folder.
        Effect.catch((cause) =>
          fileSystem.exists(dbPath).pipe(
            Effect.orElseSucceed(() => true),
            Effect.flatMap((exists) =>
              exists
                ? Effect.logWarning("worktree location: thread history could not be read", {
                    cause,
                  }).pipe(Effect.andThen(Effect.fail(unreadable())))
                : Effect.succeed(false),
            ),
          ),
        ),
      );
      // Used before markers existed: only a folder that still holds something is that folder.
      if (used) {
        const entries = present
          ? yield* fileSystem.readDirectory(root).pipe(Effect.mapError(unreadable))
          : [];
        if (entries.length === 0) {
          return yield* unavailable(
            present ? "the folder T3 used before is empty" : "the folder is missing",
          );
        }
      }
    }
    if (!claim) return;

    yield* fileSystem.makeDirectory(root, { recursive: true }).pipe(Effect.mapError(writeFailed));
    const id = recorded ?? NodeCrypto.randomUUID();
    if (found === null) {
      // Exclusive, so of two first uses one writes and the other reads what it wrote.
      yield* fileSystem.writeFileString(marker, id, { flag: "wx" }).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
        Effect.mapError(writeFailed),
      );
    } else {
      yield* fileSystem.writeFileString(marker, id).pipe(Effect.mapError(writeFailed));
    }
    const written = yield* readIfPresent(marker).pipe(Effect.mapError(writeFailed));
    // Another server has made the marker and not filled it yet.
    if (!written) return yield* writeFailed();
    yield* remember(written);
  });

  const contains = (root: string, target: string) => {
    const key = (value: string) => (fold ? value.toLowerCase() : value);
    const relative = path.relative(key(root), key(path.resolve(target)));
    return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
  };

  // A restored path may be spelled through the folder's symlinks, which can dangle.
  const location = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() =>
        fileSystem.readLink(target).pipe(
          Effect.flatMap((link) => location(path.resolve(path.dirname(target), link))),
          Effect.catch(() => {
            const parent = path.dirname(target);
            return parent === target
              ? Effect.succeed(target)
              : Effect.map(location(parent), (real) => path.join(real, path.basename(target)));
          }),
        ),
      ),
    );

  /** The custom folders on record, plus `current`, which a managed policy may set. */
  const customRoots = Effect.fnUntraced(function* (current: string) {
    const stored = yield* fileSystem.readFileString(settingsPath).pipe(
      Effect.flatMap(decodeConfiguredRoots),
      Effect.orElseSucceed((): typeof ConfiguredRoots.Type => ({})),
    );
    return managedWorktreesDirectories(
      {
        worktreesDirectory: current,
        previousWorktreesDirectories: [
          stored.worktreesDirectory ?? "",
          ...(stored.previousWorktreesDirectories ?? []),
        ],
      },
      worktreesDir,
      path,
      home,
    ).filter((root) => root !== path.resolve(worktreesDir));
  });

  const isAvailable = (root: string) =>
    root === path.resolve(worktreesDir)
      ? Effect.succeed(true)
      : checkRoot(root, false).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

  const claim = Effect.fnUntraced(function* (target: string, current = "") {
    if (contains(path.resolve(worktreesDir), target)) return;
    for (const root of yield* customRoots(current)) {
      if (contains(root, target) || contains(yield* location(root), target)) {
        yield* claims.withPermits(1)(checkRoot(root, true));
      }
    }
  });

  return {
    /** True when `root` is the folder T3 used, or one it has never used. Writes nothing. */
    isAvailable,
    customRoots,
    /**
     * Call before writing at `target`. Fails when the custom folder holding it is not there.
     * The default folder is not looked at.
     */
    claim,
    /** `claim` for new worktrees under the `setting` in force, before their paths are known. */
    claimSetting: (setting: string) => {
      const directory = resolveWorktreesDirectory(setting, worktreesDir, path, home);
      return directory === null ? Effect.void : claim(directory, setting);
    },
    /** The first folder of `roots` that holds one of `targets` and is not there, if any. */
    findUnavailable: Effect.fnUntraced(function* (
      roots: ReadonlyArray<string>,
      targets: ReadonlyArray<string>,
    ) {
      for (const root of roots) {
        const real = yield* location(root);
        const holds = targets.some((target) => contains(root, target) || contains(real, target));
        if (holds && !(yield* isAvailable(root))) return root;
      }
      return null;
    }),
  };
});
