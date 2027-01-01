import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Select a RAM-backed volume for the real disk-space preflight.
import * as NodeFSP from "node:fs/promises";

import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";

it.layer(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "DatabaseMaintenance",
  (it) => {
    it.effect("reports and deletes only the database from before 0.1.0", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-" });
        const dbPath = path.join(userdata, "statev2.sqlite");
        const legacy = path.join(userdata, "state.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);

        const openLegacy = NodeSqliteClient.layer({ filename: legacy });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE v1_data (value TEXT)`;
          yield* sql`INSERT INTO v1_data VALUES ('rollback')`;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project', NULL)`;
          yield* sql`INSERT INTO projection_threads VALUES ('legacy-thread', NULL), ('deleted-thread', '2026-10-01')`;
        }).pipe(Effect.provide(openLegacy));
        assert.isAbove((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes ?? 0, 0);

        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 1,
          threads: 1,
        });
        const missing = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
        assert.equal(missing._tag, "LegacyDatabaseHasUnmigratedRecordsError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project')`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('legacy-thread')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 0,
          threads: 0,
        });

        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM v1_data`;
          const failure = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
          assert.deepEqual(yield* sql`SELECT value FROM v1_data`, [{ value: "rollback" }]);
          return failure;
        }).pipe(Effect.provide(openLegacy));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (service) =>
          service.removeLegacyDatabase(dbPath),
        ).pipe(
          Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              Effect.gen(function* () {
                if (target === legacy) {
                  yield* Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`PRAGMA busy_timeout = 0`;
                    yield* sql`BEGIN EXCLUSIVE`;
                    yield* sql`COMMIT`;
                  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacy })));
                  // Create sidecars after the probe closes so only Doctor can remove them.
                  yield* fs.writeFileString(`${legacy}-wal`, "leftover WAL");
                  yield* fs.writeFileString(`${legacy}-shm`, "leftover SHM");
                }
                yield* fs.remove(target, options);
              }),
          }),
        );
        assert.isFalse(yield* fs.exists(legacy));
        assert.isFalse(yield* fs.exists(`${legacy}-wal`));
        assert.isFalse(yield* fs.exists(`${legacy}-shm`));
        assert.isTrue(yield* fs.exists(dbPath));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);
      }),
    );

    it.effect("refuses startup and offline repair without checkpointing an incompatible WAL", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-incompatible-" });
        const dbPath = path.join(directory, "statev2.sqlite");
        const paths = {
          dbPath,
          serverRuntimeStatePath: path.join(directory, "server-runtime.json"),
        };
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const target = yield* maintenance.inspect(dbPath);

        // Restore a crash snapshot with the new migration committed only in the WAL.
        const main = yield* fs.readFile(dbPath);
        const wal = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
          return yield* fs.readFile(`${dbPath}-wal`);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        yield* fs.writeFile(dbPath, main);
        yield* fs.writeFile(`${dbPath}-wal`, wal);

        yield* fs.writeFileString(path.join(directory, "reclaim-requested"), "0");
        const startup = yield* DatabaseMaintenance.withReclaimOnExit(
          paths,
          Layer.launch(Sqlite.layerFromPath(dbPath)),
        ).pipe(Effect.flip);
        assert.equal(startup._tag, "MigrationError");
        assert.isFalse(yield* fs.exists(DatabaseMaintenance.reclaimFailurePath(path, dbPath)));

        const refused = yield* maintenance.compact(dbPath, target).pipe(Effect.flip);
        assert.equal(refused._tag, "MigrationError");
        assert.include(refused.message, "FutureLayout");
        assert.deepEqual(yield* fs.readFile(dbPath), main);
        assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
      }),
    );

    it.effect("runs a repair requested from Settings once and keeps its failure for Settings", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-requested-reclaim-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        const failure = DatabaseMaintenance.reclaimFailurePath(path, dbPath);
        const paths = {
          dbPath,
          serverRuntimeStatePath: path.join(path.dirname(dbPath), "server-runtime.json"),
        };
        const clock = yield* Clock.Clock;
        const restarted = yield* Deferred.make<void>();
        const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
        const shutdown = (
          file: FileSystem.File.Info,
          requestedAt: number,
          expectedAutoVacuum = 0,
        ) =>
          DatabaseMaintenance.withReclaimOnExit(
            paths,
            Effect.gen(function* () {
              const pending = yield* DatabaseMaintenance.ReclaimOnExit;
              if (!pending) return yield* Effect.die("Missing restart handler");
              yield* Deferred.succeed(pending, {
                file,
                autoVacuum: expectedAutoVacuum,
                requestedAt,
                restart,
              });
              return yield* Effect.never;
            }),
          ).pipe(Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }));
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const autoVacuum = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`,
        ).pipe(
          Effect.map((rows) => rows[0]?.auto_vacuum),
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const requestedAt = yield* Clock.currentTimeMillis;
        const weekAgo = requestedAt - Duration.toMillis(Duration.days(7));
        const original = yield* fs.stat(dbPath);
        // The launcher can stop this process while the final disk check is in flight.
        const directory = yield* fs.realPath(path.dirname(dbPath));
        const checking = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const interrupted = yield* shutdown(original, requestedAt).pipe(
          Effect.provideService(Layer.CurrentMemoMap, yield* Layer.makeMemoMap),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) =>
              target === directory
                ? Deferred.succeed(checking, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(fs.stat(target)),
                  )
                : fs.stat(target),
          }),
          Effect.forkChild,
        );
        yield* Effect.raceFirst(Deferred.await(checking), Fiber.join(interrupted));
        yield* Effect.sync(() => interrupted.interruptUnsafe());
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.await(interrupted);
        assert.isFalse(yield* Deferred.isDone(restarted));
        assert.equal(yield* autoVacuum, 0);

        yield* shutdown(original, weekAgo);
        assert.equal(yield* autoVacuum, 0);
        assert.equal(
          yield* fs.readFileString(failure),
          "The repair request expired. Request a new repair in Settings.",
        );

        const changed = "The database changed. Check storage and try again.";
        yield* fs.rename(dbPath, `${dbPath}.old`);
        yield* fs.copyFile(`${dbPath}.old`, dbPath);
        yield* shutdown(original, requestedAt);
        assert.equal(yield* autoVacuum, 0, "a request cannot transfer to a replacement file");
        assert.equal(yield* fs.readFileString(failure), changed);

        const file = yield* fs.stat(dbPath);
        yield* shutdown(file, requestedAt);
        assert.isFalse(yield* fs.exists(failure));
        assert.equal(yield* autoVacuum, 2);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

        // Same file, but someone already enabled incremental vacuum before shutdown.
        yield* shutdown(file, requestedAt);
        assert.equal(yield* fs.readFileString(failure), changed);

        // A request made for a database that already shrinks on its own still repairs it.
        yield* shutdown(yield* fs.stat(dbPath), requestedAt, 2);
        assert.isFalse(yield* fs.exists(failure));
        assert.equal(yield* autoVacuum, 2);
      }),
    );

    it.effect("compacts an existing database offline only once its server has stopped", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        // Opening the database migrates it.
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          // Offline repair does not migrate, so it must work on a database from before 159.
          yield* sql`DROP INDEX orchestration_v2_projection_threads_live_run_fork_idx`;
          yield* sql`DROP INDEX orchestration_v2_projection_threads_project_settled_idx`;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 159`;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
          yield* sql`CREATE TABLE discarded_data (value BLOB)`;
          yield* sql`INSERT INTO discarded_data VALUES (zeroblob(4194304))`;
          yield* sql`DROP TABLE discarded_data`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
            )
            VALUES (
              'message-1', 'thread-1', NULL, NULL, 'user', 0,
              '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{"text":"needle 東京"}', '東京'
            )
          `;
          // An index that drifted from its rows, as a renumbering VACUUM would leave it.
          yield* sql`
            INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
            VALUES ('delete-all')
          `;
          yield* sql`INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search) VALUES ('delete-all')`;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          yield* sql`INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
          ) VALUES ('imported', '2026-10-17', '2026-10-17', '2026-10-17', 0)`;
          yield* sql`WITH RECURSIVE history(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 51
          ) INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
          ) SELECT 'legacy-' || n, 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy' FROM history`;
          yield* sql`INSERT INTO orchestration_v2_projection_metadata
            (projection_name, schema_version, last_sequence, updated_at) VALUES ('legacy-receipts-through', 1, 51, '2026-10-17')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const sizeBefore = (yield* fs.stat(dbPath)).size;
        const target = yield* maintenance.inspect(dbPath);
        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM retained_data`;
          return yield* maintenance.compact(dbPath, target).pipe(Effect.flip);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.equal((yield* fs.stat(dbPath)).size, sizeBefore);

        const clock = yield* Clock.Clock;
        const pauses: number[] = [];
        let activeNanos = 0n;
        const steps: string[] = [];
        const result = yield* maintenance
          .compact(dbPath, target, (step) => Effect.sync(() => steps.push(step)))
          .pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              // Exceed the background budget whenever the compactor checks elapsed time.
              monotonicTimeNanos: Effect.sync(() => (activeNanos += 30_000_000n)),
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }),
          );
        assert.deepEqual(pauses, [], "offline doctor must not throttle compaction");
        assert.deepEqual(steps, [
          "preserve-original",
          "vacuum",
          "rebuild-search",
          "verify",
          "cutover",
        ]);
        assert.equal(result.deletedReceiptCount, 0);
        assert.isBelow(result.afterBytes, result.beforeBytes - 3 * 1024 * 1024);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
          assert.deepEqual(yield* sql`PRAGMA freelist_count`, [{ freelist_count: 0 }]);
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
          assert.deepEqual(
            yield* sql`SELECT COUNT(*) AS receipts FROM orchestration_command_receipts`,
            [{ receipts: 51 }],
          );
          assert.deepEqual(
            yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name = 'legacy-receipts-through'`,
            [],
          );
          assert.deepEqual(
            yield* sql`
              SELECT messages.message_id AS "messageId"
              FROM orchestration_v2_message_search AS search
              INNER JOIN orchestration_v2_projection_messages AS messages
                ON messages.rowid = search.rowid
              WHERE orchestration_v2_message_search MATCH '"needle"'
            `,
            [{ messageId: "message-1" }],
          );
          assert.deepEqual(
            yield* sql`SELECT messages.message_id FROM orchestration_v2_message_cjk_search AS search
              JOIN orchestration_v2_projection_messages AS messages ON messages.rowid = search.rowid
              WHERE orchestration_v2_message_cjk_search MATCH '東京'`,
            [{ message_id: "message-1" }],
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      }),
    );

    it.effect("checks free space where a symlinked database really lives", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-space-home-" });
        const data = yield* fs.makeTempDirectoryScoped({ prefix: "t3-space-data-" });
        yield* fs.writeFileString(path.join(data, "statev2.sqlite"), "");
        const linked = path.join(home, "statev2.sqlite");
        yield* fs.symlink(path.join(data, "statev2.sqlite"), linked);

        const shortfall = yield* DatabaseMaintenance.checkReclaimSpace(linked, 2 ** 52).pipe(
          Effect.flip,
        );
        assert.strictEqual(shortfall._tag, "DatabaseInsufficientSpaceError");
        assert.include(shortfall.message, yield* fs.realPath(data));
      }),
    );

    it.effect("retains a crash WAL through conversion and restores only an unwritten cutover", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cutover-wal-" });
        const database = path.join(directory, "statev2.sqlite");
        const client = NodeSqliteClient.layer({ filename: database });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE retained (value TEXT)`;
          yield* sql`INSERT INTO retained VALUES ('in main')`;
        }).pipe(Effect.provide(client));
        yield* fs.chmod(database, 0o640);
        const main = yield* fs.readFile(database);
        const { wal, shm } = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA wal_autocheckpoint = 0`;
          yield* sql`INSERT INTO retained VALUES ('only in WAL')`;
          const wal = yield* fs.readFile(`${database}-wal`);
          const shm = yield* fs.readFile(`${database}-shm`);
          return { wal, shm };
        }).pipe(Effect.provide(client));
        yield* fs.writeFile(database, main);
        yield* fs.writeFile(`${database}-wal`, wal);
        yield* fs.writeFile(`${database}-shm`, shm);

        const original = yield* maintenance.inspect(database);
        const first = yield* maintenance.compact(database, original);
        assert.isDefined(first.rollbackDirectory);
        const retained = path.join(first.rollbackDirectory!, "previous.sqlite");
        assert.deepEqual(yield* fs.readFile(retained), main);
        assert.deepEqual(yield* fs.readFile(`${retained}-wal`), wal);
        assert.isTrue(yield* fs.exists(`${retained}-shm`));
        assert.isTrue(yield* fs.exists(path.join(first.rollbackDirectory!, "cutover.json")));
        const installed = yield* maintenance.inspect(database);
        assert.isFalse(DatabaseMaintenance.sameDatabase(original.file, installed.file));
        assert.equal(installed.autoVacuum, 2);
        assert.equal(installed.file.mode & 0o777, original.file.mode & 0o777);
        const read = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`SELECT value FROM retained ORDER BY rowid`,
        ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database, readonly: true })));
        assert.deepEqual(yield* read, [{ value: "in main" }, { value: "only in WAL" }]);
        yield* maintenance.rollbackCompaction(database, first.rollbackDirectory!);
        const restored = yield* maintenance.inspect(database);
        assert.equal(restored.autoVacuum, 0);
        assert.deepEqual(yield* read, [{ value: "in main" }, { value: "only in WAL" }]);
        const second = yield* maintenance.compact(database, restored);
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`INSERT INTO retained VALUES ('new write')`,
        ).pipe(Effect.provide(client));
        const refused = yield* maintenance
          .rollbackCompaction(database, second.rollbackDirectory!)
          .pipe(Effect.flip);
        assert.equal(refused._tag, "DatabaseRollbackChangedError");
        assert.deepEqual(yield* read, [
          { value: "in main" },
          { value: "only in WAL" },
          { value: "new write" },
        ]);
      }),
    );

    it.effect("keeps the original on failed stages, validation, and final rename", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const directory = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-cutover-failure-" }),
        );
        const database = path.join(directory, "statev2.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE protected_history (message TEXT)`;
          yield* sql`INSERT INTO protected_history VALUES ('original')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database })));
        const original = yield* maintenance.inspect(database);
        const main = yield* fs.readFile(database);
        const cutovers = fs
          .readDirectory(directory)
          .pipe(Effect.map((files) => files.filter((file) => file.startsWith(".t3-compaction-"))));

        for (const failedStep of [
          "preserve-original",
          "vacuum",
          "rebuild-search",
          "verify",
          "cutover",
        ] as const) {
          const exit = yield* maintenance
            .compact(database, original, (step) =>
              step === failedStep
                ? Effect.die(new Error(`Fixture stage failure at ${step}`))
                : Effect.void,
            )
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit), failedStep);
          assert.deepEqual(yield* cutovers, []);
          assert.deepEqual(yield* fs.readFile(database), main);
        }
        const paused = yield* Deferred.make<void>();
        const canceled = yield* maintenance
          .compact(database, original, (step) =>
            step === "verify"
              ? Deferred.succeed(paused, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          )
          .pipe(Effect.forkChild);
        yield* Effect.raceFirst(Deferred.await(paused), Fiber.join(canceled).pipe(Effect.asVoid));
        yield* Fiber.interrupt(canceled);
        assert.deepEqual(yield* cutovers, []);
        assert.deepEqual(yield* fs.readFile(database), main);

        const changed = yield* maintenance
          .compact(database, original, (step) =>
            step === "verify"
              ? Effect.gen(function* () {
                  const [work] = yield* cutovers;
                  assert.isDefined(work);
                  yield* Effect.flatMap(
                    SqlClient.SqlClient,
                    (sql) => sql`UPDATE protected_history SET message = 'different'`,
                  ).pipe(
                    Effect.provide(
                      NodeSqliteClient.layer({
                        filename: path.join(directory, work!, "staged.sqlite"),
                      }),
                    ),
                  );
                }).pipe(Effect.orDie)
              : Effect.void,
          )
          .pipe(Effect.flip);
        assert.equal(changed._tag, "DatabaseCompactError");
        assert.deepEqual(yield* cutovers, []);
        assert.deepEqual(yield* fs.readFile(database), main);

        const renameFailure = yield* Effect.flatMap(
          DatabaseMaintenance.DatabaseMaintenance,
          (service) => service.compact(database, original),
        ).pipe(
          Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (source, destination) =>
              destination === database
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: destination,
                    }),
                  )
                : fs.rename(source, destination),
          }),
          Effect.flip,
        );
        assert.equal(renameFailure._tag, "DatabaseCompactError");
        const [prepared] = yield* cutovers;
        assert.isDefined(prepared);
        const previous = path.join(directory, prepared!);
        assert.isTrue(yield* fs.exists(path.join(previous, "cutover.json")));
        assert.deepEqual(yield* fs.readFile(path.join(previous, "previous.sqlite")), main);
        const unchanged = yield* maintenance.inspect(database);
        assert.isTrue(DatabaseMaintenance.sameDatabase(original.file, unchanged.file));
        assert.equal(unchanged.autoVacuum, 0);
        assert.equal(
          (yield* maintenance.rollbackCompaction(database, previous).pipe(Effect.flip))._tag,
          "DatabaseRollbackChangedError",
        );
        const retry = yield* maintenance.compact(database, unchanged);
        assert.isDefined(retry.rollbackDirectory);
      }),
    );

    it.effect("rejects RAM-backed SQLite temp storage before creating a conversion stage", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) !== "linux") return;
        const tmp = yield* Effect.promise(() => NodeFSP.statfs("/tmp"));
        const ram = tmp.type >>> 0 === 0x01021994 ? "/tmp" : "/dev/shm";
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cutover-temp-" });
        const database = path.join(directory, "statev2.sqlite");
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`CREATE TABLE retained (value TEXT)`,
        ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database })));
        const original = yield* maintenance.inspect(database);
        const refused = yield* maintenance
          .compact(database, original, () => Effect.die("stage must not start"))
          .pipe(
            Effect.provideService(HostProcess.Environment, { SQLITE_TMPDIR: ram }),
            Effect.flip,
          );
        assert.equal(refused._tag, "DatabaseTempStorageError");
        assert.include(refused.message, ram);
        assert.isTrue(DatabaseMaintenance.sameDatabase(original.file, yield* fs.stat(database)));
        assert.isFalse(
          (yield* fs.readDirectory(directory)).some((file) => file.startsWith(".t3-compaction-")),
        );
      }),
    );
  },
);
