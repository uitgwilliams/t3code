import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { recordedMigrations } from "./databaseMigrationHead.ts";
import { g3MigrationEntries } from "./G3Migrations.ts";

import {
  hasPendingMigrations,
  makeMigrations,
  migrationEntries,
  migrationManifest,
  runMigrations,
  skippedV2Migrations,
} from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const g3Migrations = g3MigrationEntries.map(([id, name]) => [id, name] as const);
const authClientProvenance = [2, "AuthClientProvenance"] as const;
const g3History = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM g3_sql_migrations ORDER BY migration_id
  `;
  return rows.map(({ migration_id, name }) => [migration_id, name] as const);
});
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const upstreamAfter120 = migrationManifest.filter(([id]) => id > 120);
const preCollisionEntries = migrationEntries.filter(([id]) => id <= 120);
const preCollisionG3 = makeMigrations(preCollisionEntries);

const applyLegacyG3 = Migrator.make({})({
  loader: Migrator.fromRecord({
    "121_ProjectLeadThread": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE projection_projects ADD COLUMN lead_thread_id TEXT`;
    }),
  }),
});

// Pre-ledger startup validates V2 receipt names through its own 121 before applying migrations.
const runPreLedgerG3Build = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT migration_id AS id, name FROM effect_sql_migrations
  `;
  const skipped = skippedV2Migrations(rows, 120);
  const legacyReceipt = rows.find(({ id }) => id === 121);
  if (rows.some(({ id }) => id >= 121) && legacyReceipt?.name !== "ProjectLeadThread") {
    skipped.push(`121_ProjectLeadThread (recorded: ${legacyReceipt?.name ?? "nothing"})`);
  }
  if (skipped.length > 0) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `This database's migration history would skip required schema migrations: ${skipped.join(", ")}`,
    });
  }
  const head = Math.max(...rows.map(({ id }) => id));
  return head < 121 ? yield* applyLegacyG3 : [];
});

const seedPreLedgerG3Database = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 120 });
  yield* applyLegacyG3;
  yield* sql`UPDATE effect_sql_migrations SET created_at = '2026-01-01' WHERE migration_id = 121`;
});

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("applies shared and G3 migrations to a fresh database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* runMigrations(), [...migrationManifest, ...g3Migrations]);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* g3History, [[1, "ProjectLeadThread"], authClientProvenance]);
      yield* sql`SELECT client_provenance_json FROM auth_pairing_links`;
      yield* sql`SELECT client_provenance_json FROM auth_sessions`;
      yield* sql`SELECT lead_thread_id FROM projection_projects`;
      yield* sql`SELECT error_code FROM agent_feedback`;
      yield* sql`SELECT idempotency_key FROM workflow_opened_run_receipts`;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a pre-ledger G3 database that recorded its own 121", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-g3-migrations-" });
      const filename = path.join(dir, "statev2.sqlite");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedPreLedgerG3Database;
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id
          ) VALUES ('project', 'Project', '/workspace', '[]', '2026-01-01', '2026-01-01', 'lead')
        `;
        assert.deepStrictEqual(
          recordedMigrations(filename),
          migrationManifest.filter(([id]) => id <= 120).map(([id, name]) => ({ id, name })),
        );

        assert.isTrue(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), [...upstreamAfter120, authClientProvenance]);
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(yield* g3History, [[1, "ProjectLeadThread"], authClientProvenance]);
        assert.deepStrictEqual(yield* sql`SELECT * FROM g3_sql_migrations WHERE migration_id = 1`, [
          { migration_id: 1, name: "ProjectLeadThread", created_at: "2026-01-01" },
        ]);
        assert.deepStrictEqual(yield* sql`SELECT lead_thread_id FROM projection_projects`, [
          { lead_thread_id: "lead" },
        ]);
        yield* sql`SELECT client_provenance_json FROM auth_pairing_links`;
        yield* sql`SELECT client_provenance_json FROM auth_sessions`;
        yield* sql`SELECT error_code FROM agent_feedback`;
        yield* sql`SELECT idempotency_key FROM workflow_opened_run_receipts`;
        assert.deepStrictEqual(
          recordedMigrations(filename)?.slice(120),
          upstreamAfter120.map(([id, name]) => ({ id, name })),
        );
        assert.isFalse(yield* hasPendingMigrations());

        const upgradedHistory = yield* history;
        yield* sql`PRAGMA query_only = ON`;
        const failure = yield* Effect.flip(runPreLedgerG3Build);
        assert.strictEqual(failure._tag, "MigrationError");
        assert.propertyVal(failure, "kind", "BadState");
        assert.include(String(failure), "121_ProjectLeadThread (recorded: AgentFeedbackErrorCode)");
        assert.deepStrictEqual(yield* history, upgradedHistory);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("mirrors the G3 receipt before a bounded run replaces upstream 121", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreLedgerG3Database;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 121 }), [
        [121, "AgentFeedbackErrorCode"],
      ]);
      assert.deepStrictEqual(yield* sql`SELECT * FROM g3_sql_migrations`, [
        { migration_id: 1, name: "ProjectLeadThread", created_at: "2026-01-01" },
      ]);
      assert.deepStrictEqual(yield* runMigrations(), [
        ...upstreamAfter120.slice(1),
        authClientProvenance,
      ]);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the legacy G3 receipt when upstream 121 fails", () =>
    Effect.gen(function* () {
      yield* seedPreLedgerG3Database;
      yield* preCollisionG3.runMigrations();
      const before = yield* history;
      const failingUpgrade = makeMigrations([
        ...preCollisionEntries,
        [
          121,
          "AgentFeedbackErrorCode",
          Effect.asVoid(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT * FROM missing`)),
        ],
      ]);

      assert.isTrue(Exit.isFailure(yield* Effect.exit(failingUpgrade.runMigrations())));
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(yield* runPreLedgerG3Build, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database from upstream 119", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 119 });

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), [
        ...migrationManifest.filter(([id]) => id > 119),
        ...g3Migrations,
      ]);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* g3History, g3Migrations);
      yield* sql`SELECT lead_thread_id FROM projection_projects`;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    ["fresh install", false],
    ["mirrored legacy receipt", true],
  ] as const)("upgrades a G3 ledger from a %s", (_source, preLedger) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (preLedger) yield* seedPreLedgerG3Database;
      assert.deepStrictEqual(
        yield* preCollisionG3.runMigrations(),
        preLedger
          ? [authClientProvenance]
          : [...migrationManifest.filter(([id]) => id <= 120), ...g3Migrations],
      );
      if (preLedger) assert.deepStrictEqual(yield* runPreLedgerG3Build, []);
      assert.deepStrictEqual(yield* g3History, g3Migrations);
      const forkReceipts = yield* sql`SELECT * FROM g3_sql_migrations ORDER BY migration_id`;

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), upstreamAfter120);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM g3_sql_migrations ORDER BY migration_id`,
        forkReceipts,
      );
      yield* sql`SELECT lead_thread_id FROM projection_projects`;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("applies G3 migrations to a database already on the upstream head", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({
        toMigrationInclusive: Math.max(...migrationManifest.map(([id]) => id)),
      });
      const upstreamHistory = yield* history;
      yield* sql`INSERT INTO workflow_opened_run_receipts VALUES ('workflow', 'receipt')`;

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), g3Migrations);

      assert.deepStrictEqual(yield* history, upstreamHistory);
      assert.deepStrictEqual(yield* sql`SELECT idempotency_key FROM workflow_opened_run_receipts`, [
        { idempotency_key: "receipt" },
      ]);
      yield* sql`SELECT lead_thread_id FROM projection_projects`;
      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      for (const [id, name] of v2Migrations) {
        assert.include(String(exit), `${id}_${name} (recorded: nothing)`);
      }
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        [...v2Migrations, ...g3Migrations],
      );
      assert.deepStrictEqual(
        steps,
        [...v2Migrations, ...g3Migrations].map((_, index) => ({
          current: index + 1,
          total: v2Migrations.length + g3Migrations.length,
        })),
      );
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_stream_sequence",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([30, 54])("still starts with a site-local migration at id %s", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        UPDATE effect_sql_migrations SET name = 'SiteLocalMigration' WHERE migration_id = ${id}
      `;

      assert.deepStrictEqual(yield* runMigrations(), [...v2Migrations, ...g3Migrations]);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("only checks V2 migrations within the requested limit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (56, 'SiteLocalMigration'), (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 56 }));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "56_RemoveRedundantProjectionIndexes (recorded: SiteLocalMigration)",
      );
      assert.notInclude(String(exit), "57_ScheduledTaskWebhooks");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 70 AND 72`;

      assert.deepStrictEqual(yield* runMigrations(), [
        ...migrationManifest.filter(([id]) => id >= 70),
        ...g3Migrations,
      ]);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("still starts after a newer build recorded a later V2 migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the upstream migration head from the Migrations directory.
it.effect.each([
  ["Migrations", migrationManifest],
  ["G3Migrations", g3Migrations],
] as const)("registers every %s file", ([directory, manifest]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, directory);
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      manifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
