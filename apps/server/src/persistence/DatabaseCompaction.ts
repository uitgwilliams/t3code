// oxlint-disable-next-line effecttsgo/node-builtin-import -- Fingerprint a database in bounded chunks without buffering it in memory.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Copying a locked database needs file descriptors that stay open until SQLite releases its POSIX locks.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- File operations against SQLite's native descriptors use host paths.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import { checkMigrations } from "./Migrations.ts";
import {
  advanceDatabaseGeneration,
  databaseGenerationLockPath,
  tryAcquireSqliteLock,
} from "./databaseGenerationLock.ts";
import { runDatabaseSnapshotWorker } from "./databaseSnapshotWorker.ts";

const sidecars = ["-wal", "-shm", "-journal"] as const;
const generationFiles = ["", ...sidecars] as const;
const retainedName = "previous.sqlite";
const recordName = "cutover.json";
const directoryPrefix = ".t3-compaction-";
const copyBufferBytes = 1024 ** 2;

export type StagedCompactStep =
  | "preserve-original"
  | "vacuum"
  | "rebuild-search"
  | "verify"
  | "cutover";

export class DatabaseCompactionBusyError extends Schema.TaggedError<DatabaseCompactionBusyError>()(
  "DatabaseCompactionBusyError",
  { cause: Schema.optional(Schema.Defect()) },
) {}

class GenerationFileError extends Schema.TaggedError<GenerationFileError>()("GenerationFileError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export class DatabaseRollbackChangedError extends Schema.TaggedError<DatabaseRollbackChangedError>()(
  "DatabaseRollbackChangedError",
  { path: Schema.String },
) {
  override get message() {
    return "The installed database changed after compaction. Preserve both generations for reconciliation.";
  }
}

const withIo = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.callback<A, GenerationFileError>((resume, signal) => {
    const pending = run(signal).then(
      (result) => resume(Effect.succeed(result)),
      (cause: unknown) => resume(Effect.fail(new GenerationFileError({ operation, cause }))),
    );
    return Effect.promise(() => pending);
  });

export const holdGenerationLock = Effect.fn("DatabaseCompaction.lockGeneration")(function* (
  resolved: string,
) {
  const lock = yield* Effect.acquireRelease(
    withIo("lock database generation", () =>
      tryAcquireSqliteLock(databaseGenerationLockPath(resolved)),
    ),
    (lock) => Effect.sync(() => lock?.close()),
  );
  if (lock === undefined) return yield* new DatabaseCompactionBusyError({});
});

const absent = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

function sqliteBusy(cause: unknown) {
  if (!(cause instanceof Error && "errcode" in cause && typeof cause.errcode === "number"))
    return false;
  const code = cause.errcode & 0xff;
  return code === 5 || code === 6;
}

const openExclusive = Effect.fn("DatabaseCompaction.openExclusive")(function* (resolved: string) {
  const opened = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const url = NodeURL.pathToFileURL(resolved);
        url.searchParams.set("mode", "rw");
        const db = new NodeSqlite.DatabaseSync(url, { timeout: 0 });
        try {
          db.exec("PRAGMA main.locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
          return { db, files: Array<NodeFSP.FileHandle>() };
        } catch (cause) {
          db.close();
          throw cause;
        }
      },
      catch: (cause) =>
        sqliteBusy(cause)
          ? new DatabaseCompactionBusyError({ cause })
          : new GenerationFileError({ operation: "open database exclusively", cause }),
    }),
    ({ db, files }) =>
      Effect.promise(async () => {
        try {
          db.close();
        } finally {
          for (const file of files) await file.close();
        }
      }),
  );
  return opened;
});

type LockedDatabase = Effect.Success<ReturnType<typeof openExclusive>>;

// Closing even a read descriptor on the main inode can release this process's SQLite POSIX locks.
async function openLockedFile(locked: LockedDatabase, path: string) {
  const file = await NodeFSP.open(path, "r");
  locked.files.push(file);
  return file;
}

const fileIdentity = async (path: string) => {
  const stat = await NodeFSP.stat(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n)
    throw new Error("Expected a database with one filesystem name");
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    mtime: String(stat.mtimeNs),
    size: Number(stat.size),
  };
};

async function syncPath(path: string) {
  const file = await NodeFSP.open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function transfer(
  input: NodeFSP.FileHandle,
  signal: AbortSignal,
  output?: NodeFSP.FileHandle,
) {
  const hash = NodeCrypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(copyBufferBytes);
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await input.read(buffer);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    if (output !== undefined) await output.writeFile(chunk);
  }
  return hash.digest("hex");
}

const FileHash = Schema.Struct({
  suffix: Schema.Literals(generationFiles),
  sha256: Schema.String,
});

const Cutover = Schema.Struct({
  version: Schema.Literal(1),
  path: Schema.String,
  installed: Schema.Struct({
    dev: Schema.String,
    ino: Schema.String,
    mtime: Schema.String,
    size: Schema.Number,
  }),
  sha256: Schema.String,
  previous: Schema.Array(FileHash),
});
const decodeCutover = Schema.decodeUnknownEffect(Schema.fromJsonString(Cutover));

async function preserveGeneration(
  locked: LockedDatabase,
  resolved: string,
  previous: string,
  expected: { readonly dev: string; readonly ino: string },
  signal: AbortSignal,
) {
  const files: Array<typeof FileHash.Type> = [];
  for (const suffix of generationFiles) {
    const input = await openLockedFile(locked, resolved + suffix).catch((cause: unknown) => {
      if (suffix !== "" && absent(cause)) return undefined;
      throw cause;
    });
    if (input === undefined) continue;
    if (suffix === "") {
      const identity = await input.stat({ bigint: true });
      if (
        String(identity.dev) !== expected.dev ||
        String(identity.ino) !== expected.ino ||
        identity.nlink !== 1n
      ) {
        throw new Error("The opened database differs from the locked target");
      }
    }
    const stat = await input.stat();
    const output = await NodeFSP.open(previous + suffix, "wx", stat.mode & 0o777);
    try {
      await matchPermissions(output, stat);
      files.push({ suffix, sha256: await transfer(input, signal, output) });
      await output.sync();
    } finally {
      await output.close();
    }
  }
  return files;
}

async function matchPermissions(
  file: NodeFSP.FileHandle,
  stat: { uid: number; gid: number; mode: number },
) {
  const current = await file.stat();
  if (current.uid !== stat.uid || current.gid !== stat.gid) await file.chown(stat.uid, stat.gid);
  await file.chmod(stat.mode & 0o777);
}

async function checkTarget(
  path: string,
  resolved: string,
  expected: { readonly dev: string; readonly ino: string },
) {
  if ((await NodeFSP.realpath(path)) !== resolved) throw new Error("The database target changed");
  const identity = await fileIdentity(resolved);
  if (expected.dev !== identity.dev || expected.ino !== identity.ino) {
    throw new Error("The database file was replaced");
  }
  return identity;
}

async function makeStandalone(locked: LockedDatabase, resolved: string) {
  locked.db.exec("PRAGMA synchronous = FULL");
  if (locked.db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
    throw new Error("Could not checkpoint the source generation");
  }
  // An exclusive rollback-journal connection can keep its finished journal until close.
  locked.db.enableDefensive?.(false);
  try {
    if (locked.db.prepare("PRAGMA journal_mode = OFF").get()?.journal_mode !== "off") {
      throw new Error("Could not close the source journal before replacement");
    }
  } finally {
    locked.db.enableDefensive?.(true);
  }
  for (const suffix of sidecars) await NodeFSP.rm(resolved + suffix, { force: true });
  await (await openLockedFile(locked, resolved)).sync();
  await syncPath(NodePath.dirname(resolved));
}

async function checkStandalone(locked: LockedDatabase, staged: string) {
  if (locked.db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") {
    throw new Error("The replacement must be a standalone database in DELETE journal mode");
  }
  for (const suffix of sidecars) {
    const sidecar = await NodeFSP.lstat(staged + suffix).catch((cause: unknown) => {
      if (absent(cause)) return undefined;
      throw cause;
    });
    if (sidecar !== undefined) throw new Error("The replacement has SQLite sidecars");
  }
}

async function writeCutover(directory: string, record: typeof Cutover.Type) {
  const file = await NodeFSP.open(NodePath.join(directory, recordName), "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(record)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncPath(directory);
  await syncPath(NodePath.dirname(directory));
}

const rebuildStagedSearch = Effect.fn("DatabaseCompaction.rebuildStagedSearch")(function* (
  stage: string,
) {
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* checkMigrations();
    yield* sql`PRAGMA temp_store = FILE`;
    yield* rebuildMessageSearch(sql);
    const metadata =
      yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'orchestration_v2_projection_metadata' AND type = 'table'`;
    if (metadata.length > 0) {
      // ProjectionMaintenance derives a fresh cutoff from the remaining legacy receipts on its next pass.
      yield* sql`DELETE FROM orchestration_v2_projection_metadata WHERE projection_name = 'legacy-receipts-through'`;
    }
    while ((yield* sql`PRAGMA incremental_vacuum(4096)`).length > 0) yield* Effect.yieldNow;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: stage, writerWorker: true })));
});

export const stageAndInstall = Effect.fn("DatabaseCompaction.stageAndInstall")(function* <E, R>(
  path: string,
  resolved: string,
  expected: { readonly dev: string; readonly ino: string },
  preflight: Effect.Effect<void, E, R>,
  onStep: (step: StagedCompactStep) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* withIo("check source identity", () => checkTarget(path, resolved, expected));
  const locked = yield* openExclusive(resolved);
  yield* withIo("verify locked source", async () => {
    await checkTarget(path, resolved, expected);
    if (locked.db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum !== 0) {
      throw new Error("The database no longer uses auto_vacuum NONE");
    }
  });
  yield* preflight;

  let keepDirectory = false;
  const directory = yield* Effect.acquireRelease(
    withIo("create same-filesystem stage", () =>
      NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(resolved), directoryPrefix)),
    ),
    (directory) =>
      Effect.suspend(() =>
        keepDirectory
          ? Effect.void
          : withIo("remove incomplete stage", () =>
              NodeFSP.rm(directory, { recursive: true, force: true }),
            ).pipe(Effect.ignore({ log: true })),
      ),
  );
  const previous = NodePath.join(directory, retainedName);
  const snapshotSource = NodePath.join(directory, "snapshot-source.sqlite");
  const stage = NodePath.join(directory, "staged.sqlite");
  yield* onStep("preserve-original");
  const preserved = yield* withIo("copy original database generation", async (signal) => {
    const files = await preserveGeneration(locked, resolved, previous, expected, signal);
    for (const { suffix } of files) {
      // SQLite can rebuild a private WAL-index without changing any retained sidecar.
      if (suffix !== "-shm") await NodeFSP.link(previous + suffix, snapshotSource + suffix);
    }
    return files;
  });
  yield* onStep("vacuum");
  yield* runDatabaseSnapshotWorker({
    operation: "snapshot",
    sourcePath: snapshotSource,
    snapshotPath: stage,
    incremental: true,
  });
  yield* onStep("rebuild-search");
  yield* rebuildStagedSearch(stage);
  yield* onStep("verify");
  yield* runDatabaseSnapshotWorker({
    operation: "verify",
    sourcePath: snapshotSource,
    snapshotPath: stage,
  });
  const record = yield* withIo(
    "prepare durable cutover record",
    async (signal): Promise<typeof Cutover.Type> => {
      for (const suffix of generationFiles)
        await NodeFSP.rm(snapshotSource + suffix, { force: true });
      const input = await NodeFSP.open(stage, "r+");
      try {
        await matchPermissions(input, await NodeFSP.stat(resolved));
        const sha256 = await transfer(input, signal);
        await input.sync();
        const installed = await fileIdentity(stage);
        if (installed.dev !== expected.dev)
          throw new Error("The stage must share the database volume");
        return { version: 1, path: resolved, installed, sha256, previous: preserved };
      } finally {
        await input.close();
      }
    },
  );
  const replacement = yield* openExclusive(stage);
  yield* onStep("cutover");
  yield* Effect.gen(function* () {
    yield* withIo("prepare database cutover", async () => {
      await checkTarget(path, resolved, expected);
      await checkStandalone(replacement, stage);
      const staged = await checkTarget(stage, stage, record.installed);
      if (staged.mtime !== record.installed.mtime || staged.size !== record.installed.size) {
        throw new Error("The verified stage changed before cutover");
      }
      await writeCutover(directory, record);
      keepDirectory = true;
      await advanceDatabaseGeneration(resolved);
      await makeStandalone(locked, resolved);
      await checkTarget(path, resolved, expected);
    });
    yield* fs.rename(stage, resolved);
    yield* withIo("sync and check the installed generation", async () => {
      await syncPath(NodePath.dirname(resolved));
      await syncPath(directory);
      await checkTarget(path, resolved, record.installed);
      if (replacement.db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum !== 2) {
        throw new Error("The installed database failed its incremental mode smoke check");
      }
    });
  }).pipe(Effect.uninterruptible);
  return { afterBytes: record.installed.size, rollbackDirectory: directory };
}, Effect.scoped);

const matchInstalled = async (path: string, record: typeof Cutover.Type) => {
  if ((await NodeFSP.realpath(path)) !== record.path) return false;
  const file = await fileIdentity(record.path);
  const { installed } = record;
  if (
    file.dev !== installed.dev ||
    file.ino !== installed.ino ||
    file.mtime !== installed.mtime ||
    file.size !== installed.size
  )
    return false;
  for (const suffix of ["-wal", "-journal"]) {
    const stat = await NodeFSP.stat(record.path + suffix).catch((cause: unknown) => {
      if (absent(cause)) return undefined;
      throw cause;
    });
    if (stat !== undefined && stat.size > 0) return false;
  }
  return true;
};

export const rollback = Effect.fn("DatabaseCompaction.rollback")(function* <E, R>(
  path: string,
  resolved: string,
  directory: string,
  preflight: (retainedBytes: number) => Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const retainedDirectory = yield* withIo("resolve rollback directory", async () => {
    const actual = await NodeFSP.realpath(directory);
    if (
      NodePath.dirname(actual) !== NodePath.dirname(resolved) ||
      !NodePath.basename(actual).startsWith(directoryPrefix)
    ) {
      throw new Error("The cutover record does not belong to this database directory");
    }
    return actual;
  });
  const record = yield* decodeCutover(
    yield* withIo("read cutover record", async () => {
      const handle = await NodeFSP.open(NodePath.join(retainedDirectory, recordName), "r");
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192));
        if (bytesRead === buffer.length) throw new Error("The cutover record is too large");
        return buffer.toString("utf8", 0, bytesRead);
      } finally {
        await handle.close();
      }
    }),
  );
  const refuseChanged = () => new DatabaseRollbackChangedError({ path });
  if (!(yield* withIo("check installed generation", () => matchInstalled(path, record)))) {
    return yield* refuseChanged();
  }
  const locked = yield* openExclusive(resolved);
  const unchanged = yield* withIo(
    "verify installed file fingerprint",
    async (signal) =>
      (await matchInstalled(path, record)) &&
      (await transfer(await openLockedFile(locked, resolved), signal)) === record.sha256,
  );
  if (!unchanged) return yield* refuseChanged();
  const retainedBytes = yield* withIo("measure retained generation", async () => {
    let bytes = 0;
    for (const { suffix } of record.previous) {
      bytes += (await NodeFSP.stat(NodePath.join(retainedDirectory, retainedName) + suffix)).size;
    }
    return bytes;
  });
  yield* preflight(retainedBytes);
  const scratch = yield* Effect.acquireRelease(
    withIo("create rollback stage", () =>
      NodeFSP.mkdtemp(NodePath.join(retainedDirectory, "restore-")),
    ),
    (scratch) =>
      withIo("remove rollback stage", () =>
        NodeFSP.rm(scratch, { recursive: true, force: true }),
      ).pipe(Effect.ignore({ log: true })),
  );
  const stage = NodePath.join(scratch, retainedName);
  yield* withIo("stage the retained generation", async (signal) => {
    if (!record.previous.some(({ suffix }) => suffix === ""))
      throw new Error("Missing original main file");
    for (const { suffix, sha256 } of record.previous) {
      if (suffix === "-shm") continue;
      const source = await NodeFSP.open(
        NodePath.join(retainedDirectory, retainedName) + suffix,
        "r",
      );
      try {
        const stat = await source.stat();
        const copy = await NodeFSP.open(stage + suffix, "wx", stat.mode & 0o777);
        try {
          if ((await transfer(source, signal, copy)) !== sha256)
            throw new Error("Retained database fingerprint mismatch");
          await matchPermissions(copy, stat);
        } finally {
          await copy.close();
        }
      } finally {
        await source.close();
      }
    }
  });
  yield* runDatabaseSnapshotWorker({ operation: "recover", snapshotPath: stage });
  yield* withIo("sync the recovered generation", () => syncPath(stage));
  const replacement = yield* openExclusive(stage);
  if (!(yield* withIo("recheck installed database", () => matchInstalled(path, record)))) {
    return yield* refuseChanged();
  }
  yield* Effect.gen(function* () {
    yield* withIo("prepare rollback cutover", async () => {
      await checkStandalone(replacement, stage);
      await advanceDatabaseGeneration(resolved);
      await makeStandalone(locked, resolved);
      await checkTarget(path, resolved, record.installed);
    });
    yield* fs.rename(stage, resolved);
    yield* withIo("sync the restored generation", async () => {
      await syncPath(NodePath.dirname(resolved));
      await syncPath(scratch);
    });
  }).pipe(Effect.uninterruptible);
}, Effect.scoped);
