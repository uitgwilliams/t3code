import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const makeRecordingSqliteClientLayer = () => {
  const opened: Array<NodeSqliteClient.SqliteClientConfig> = [];
  const layer = Layer.succeed(SqlitePersistence.SqliteClientLayer, (config) => {
    opened.push(config);
    return NodeSqliteClient.layer(config);
  });
  return { opened, layer };
};

it.effect("restores independent in-memory databases from one fresh migration", () =>
  Effect.gen(function* () {
    const inspect = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const schema =
        yield* sql`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`;
      const pragmas = yield* Effect.forEach(
        [
          "auto_vacuum",
          "busy_timeout",
          "cache_size",
          "checkpoint_fullfsync",
          "defer_foreign_keys",
          "foreign_keys",
          "journal_mode",
          "journal_size_limit",
          "synchronous",
          "temp_store",
          "wal_autocheckpoint",
        ],
        (name) => sql.unsafe(`PRAGMA ${name}`),
      );
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_list WHERE schema = 'main'
          AND type <> 'view' AND name <> 'sqlite_schema' ORDER BY name
      `;
      const rows = yield* Effect.forEach(tables, ({ name }) =>
        Effect.map(
          sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${name.replaceAll('"', '""')}"`),
          (rows) => [name, rows] as const,
        ),
      );
      const keys = yield* sql<{
        readonly key: Uint8Array;
      }>`SELECT key FROM g3_thread_send_digest_key`;
      assert.lengthOf(keys, 1);
      const key = keys[0]?.key;
      assert.instanceOf(key, Uint8Array);
      assert.lengthOf(key, 32);
      return { schema, pragmas, rows, key };
    });

    let migrationRuns = 0;
    const tracer = Tracer.make({
      span(options) {
        if (options.name === "runMigrations") migrationRuns += 1;
        return new Tracer.NativeSpan(options);
      },
    });
    const [firstDb, secondDb] = yield* Effect.all(
      [
        Layer.build(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.build(Layer.fresh(SqlitePersistence.layerMemory)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    assert.equal(migrationRuns, 1);
    const first = yield* inspect.pipe(Effect.provide(firstDb));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE memory_isolation_probe (value TEXT)`;
      yield* sql`INSERT INTO memory_isolation_probe VALUES ('only in this database')`;
    }).pipe(Effect.provide(firstDb));
    const second = yield* inspect.pipe(Effect.provide(secondDb));
    const later = yield* inspect.pipe(
      Effect.provide(SqlitePersistence.layerMemory, { local: true }),
    );
    const fresh = yield* inspect.pipe(
      Effect.provide(
        Layer.provideMerge(
          SqlitePersistence.layerSetup,
          NodeSqliteClient.layer({ filename: ":memory:" }),
        ),
        { local: true },
      ),
    );

    const generatedTimestamps: Readonly<Record<string, string | undefined>> = {
      effect_sql_migrations: "created_at",
      g3_sql_migrations: "created_at",
      g3_desk_generation_fence: "updated_at",
      orchestration_v2_projection_metadata: "updated_at",
    };
    const comparableRows = (database: typeof fresh, ignoreTimestamps = false) =>
      database.rows.map(([name, rows]) => [
        name,
        rows.map((row) => {
          if (name === "g3_thread_send_digest_key") return { ...row, key: undefined };
          // A separate migration run writes its own wall-clock timestamps.
          const timestamp = ignoreTimestamps ? generatedTimestamps[name] : undefined;
          if (timestamp !== undefined) {
            assert.isString(row[timestamp]);
            return { ...row, [timestamp]: undefined };
          }
          return row;
        }),
      ]);
    for (const database of [first, second, later]) {
      assert.deepEqual(database.schema, fresh.schema);
      assert.deepEqual(database.pragmas, fresh.pragmas);
      assert.deepEqual(comparableRows(database, true), comparableRows(fresh, true));
      assert.deepEqual(comparableRows(database), comparableRows(first));
    }
    assert.notDeepEqual(first.key, second.key);
    assert.notDeepEqual(first.key, later.key);
    assert.notDeepEqual(second.key, later.key);
  }),
);

// Linux names an open, already-deleted file "<path> (deleted)" in /proc/self/fd.
// SQLite names its temp files "etilqs_*" and, without TMPDIR, puts them in
// /var/tmp while os.tmpdir() is /tmp, so match the name, not the directory.
const openDeletedTempFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const targets = yield* Effect.forEach(yield* fs.readDirectory("/proc/self/fd"), (fd) =>
    fs.readLink(`/proc/self/fd/${fd}`).pipe(Effect.orElseSucceed(() => "")),
  );
  return targets.filter((target) => target.includes("/etilqs_") && target.endsWith(" (deleted)"));
});

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "keeps a write transaction's statement journal off the temp directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-temp-" });
      const persistence = SqlitePersistence.layerFromPath(path.join(tempDir, "state.sqlite")).pipe(
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE journal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`;
        for (let id = 0; id < 64; id++) {
          yield* sql`INSERT INTO journal_probe VALUES (${id}, ${"x".repeat(4096)})`;
        }
        const before = new Set(yield* openDeletedTempFiles);
        const opened = yield* sql.withTransaction(
          Effect.gen(function* () {
            // A multi-row update can fail halfway, so SQLite journals every page
            // it changes, here well past the 64 KiB it holds in memory by default.
            yield* sql`UPDATE journal_probe SET payload = payload || 'y'`;
            return (yield* openDeletedTempFiles).filter((target) => !before.has(target));
          }),
        );
        assert.deepEqual(opened, []);
      }).pipe(Effect.provide(persistence));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("applies 64 MiB cache_size and drops planner statistics a database already has", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-stats-" });
    const dbPath = path.join(tempDir, "state.sqlite");
    const persistence = SqlitePersistence.layerFromPath(dbPath).pipe(
      Layer.provide(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* sql`CREATE TABLE walk_probe(node_id TEXT PRIMARY KEY, parent_node_id TEXT)`;
      yield* sql`INSERT INTO walk_probe VALUES ('node-1', NULL), ('node-2', 'node-1')`;
      // Stats from a nearly empty table, as an older build collected on a new install.
      yield* sql`ANALYZE walk_probe`;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    let optimizeSpans = 0;
    const tracer = Tracer.make({
      span(options) {
        if (options.name === "Sqlite.optimize") optimizeSpans += 1;
        return new Tracer.NativeSpan(options);
      },
    });

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`PRAGMA cache_size`, [{ cache_size: -65536 }]);
      const stats = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_stat1
      `;
      assert.equal(stats[0]?.count, 0);

      const explainWalk = sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT 'node-2'
          UNION
          SELECT parent.parent_node_id FROM walk_probe AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
        )
        SELECT node_id FROM retained
      `;
      // Warm a read-only WAL reader worker before growth; stale stats would leave it scanning.
      const readerBefore = yield* NodeSqliteClient.readOnly(explainWalk);
      assert.include(
        readerBefore.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );

      yield* sql.withTransaction(
        Effect.forEach(
          Array.from({ length: 200 }, (_, i) => i + 3),
          (i) => sql`INSERT INTO walk_probe VALUES (${`node-${i}`}, ${`node-${i - 1}`})`,
        ),
      );

      const writerPlan = yield* explainWalk;
      assert.include(
        writerPlan.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
      const readerAfter = yield* NodeSqliteClient.readOnly(explainWalk);
      assert.include(
        readerAfter.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
    }).pipe(Effect.provide(persistence), Effect.withTracer(tracer), Effect.withTracerEnabled(true));

    assert.equal(optimizeSpans, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("upgrades an existing database on a read-write worker connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-upgrade-" });
    const dbPath = path.join(tempDir, "state.sqlite");
    const recorded = makeRecordingSqliteClientLayer();

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_nodes_parent_idx',
            'orchestration_v2_projection_nodes_provider_turn_idx',
            'orchestration_v2_projection_turn_items_provider_turn_idx'
          )
        `,
        [],
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(
          Layer.provide(Layer.merge(NodeServices.layer, recorded.layer)),
        ),
      ),
    );
    expect(recorded.opened).toContainEqual(
      expect.objectContaining({
        filename: dbPath,
        readerWorker: true,
        writerWorker: true,
      }),
    );
    expect(
      recorded.opened.some(
        (config) => config.filename === dbPath && config.writerWorker === true && !config.readonly,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const recorded = makeRecordingSqliteClientLayer();
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig.pipe(Layer.provide(recorded.layer))),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      expect(recorded.opened).toContainEqual(
        expect.objectContaining({ filename: dbPath, readonly: true }),
      );
      expect(recorded.opened.some((config) => !config.readonly)).toBe(false);
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});
