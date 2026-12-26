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
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { recordedMigrations } from "./databaseMigrationHead.ts";
import { g3MigrationEntries } from "./G3Migrations.ts";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  makeMigrations,
  migrationEntries,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const g3Migrations = g3MigrationEntries.map(([id, name]) => [id, name] as const);
const preV0114Entries = migrationEntries.filter(([id]) => id <= 120);
const preV0114G3 = makeMigrations(preV0114Entries);
const upstreamAfter120 = migrationManifest.filter(([id]) => id > 120);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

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
  const recordedNames = new Map(rows.map(({ id, name }) => [id, name]));
  const skipped = v2Migrations.flatMap(([id, name]) =>
    id > 120 || recordedNames.get(id) === name ? [] : [`${id}_${name}`],
  );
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
      yield* sql`SELECT lead_thread_id, schedule_holder_thread_id FROM projection_projects`;
      yield* sql`SELECT error_code FROM agent_feedback`;
      yield* sql`SELECT idempotency_key FROM workflow_opened_run_receipts`;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("frees the legacy G3 id for upstream once G3 merges onto it", () =>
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

        assert.isTrue((yield* checkMigrations()).pending);
        assert.deepStrictEqual(yield* runMigrations(), [
          ...upstreamAfter120,
          ...g3Migrations.slice(1),
        ]);
        assert.deepStrictEqual((yield* history).slice(120), upstreamAfter120);
        assert.deepStrictEqual(yield* sql`SELECT * FROM g3_sql_migrations WHERE migration_id = 1`, [
          { migration_id: 1, name: "ProjectLeadThread", created_at: "2026-01-01" },
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT lead_thread_id, schedule_holder_thread_id FROM projection_projects`,
          [{ lead_thread_id: "lead", schedule_holder_thread_id: null }],
        );
        yield* sql`SELECT error_code FROM agent_feedback`;
        yield* sql`SELECT idempotency_key FROM workflow_opened_run_receipts`;
        const recorded = recordedMigrations(filename);
        assert.isArray(recorded);
        assert.deepStrictEqual(
          (recorded as ReadonlyArray<{ readonly id: number; readonly name: string }>).slice(120),
          upstreamAfter120.map(([id, name]) => ({ id, name })),
        );
        assert.deepStrictEqual(yield* sql`SELECT message_id FROM g3_thread_send_receipts`, []);
        assert.isFalse((yield* checkMigrations()).pending);

        const rebasedHistory = yield* history;
        yield* sql`PRAGMA query_only = ON`;
        const failure = yield* Effect.flip(runPreLedgerG3Build);
        assert.strictEqual(failure._tag, "MigrationError");
        assert.propertyVal(failure, "kind", "BadState");
        assert.include(String(failure), "121_ProjectLeadThread (recorded: AgentFeedbackErrorCode)");
        assert.deepStrictEqual(yield* history, rebasedHistory);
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
        ...migrationManifest.filter(([id]) => id > 121),
        ...g3Migrations.slice(1),
      ]);
      assert.isFalse((yield* checkMigrations()).pending);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the legacy G3 receipt when upstream 121 fails", () =>
    Effect.gen(function* () {
      yield* seedPreLedgerG3Database;
      yield* preV0114G3.runMigrations();
      const before = yield* history;
      const failingRebase = makeMigrations([
        ...preV0114Entries,
        [
          121,
          "AgentFeedbackErrorCode",
          () =>
            Promise.resolve({
              default: Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT * FROM missing`),
            }),
        ],
      ]);

      assert.isTrue(Exit.isFailure(yield* Effect.exit(failingRebase.runMigrations())));
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(yield* runPreLedgerG3Build, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("lets a pre-ledger G3 build start on the migrated database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreLedgerG3Database;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'earlier-message', 'lead', 'user', 0, '2026-01-01', '2026-01-01',
          '{"attachments":[{"id":"shared-file"},{"id":"shared-file"}]}'
        ), (
          'legacy-malformed', 'lead', 'user', 0, '2026-01-01', '2026-01-01',
          '{"attachments":'
        )
      `;
      const before = yield* history;
      assert.deepStrictEqual(yield* preV0114G3.runMigrations(), [
        [2, "AuthClientProvenance"],
        [3, "ProjectScheduleHolderThread"],
        [4, "MessageAttachmentReferences"],
        [5, "ScheduledTaskModelRoute"],
        [6, "UnsettledSubagentParentIndex"],
        [7, "NativeRequestReservations"],
        [8, "SwitchFence"],
        [9, "DeskCardFoundation"],
        [10, "McpLogicalRequests"],
        [11, "SwitchFenceSelectionSequence"],
        [12, "ScheduledTaskLastSucceededAt"],
        [13, "ThreadSendReceipts"],
        [14, "ThreadSendAttempts"],
        [15, "ScheduledTaskConsumeClaim"],
      ]);

      assert.deepStrictEqual(
        yield* sql`SELECT attachment_id, message_id FROM orchestration_v2_projection_message_attachments`,
        [{ attachment_id: "shared-file", message_id: "earlier-message" }],
      );
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(yield* runPreLedgerG3Build, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM g3_sql_migrations WHERE migration_id = 1`, [
        { migration_id: 1, name: "ProjectLeadThread", created_at: "2026-01-01" },
      ]);
      assert.isFalse((yield* preV0114G3.checkMigrations()).pending);
      assert.deepStrictEqual(yield* preV0114G3.runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("ignores malformed attachment JSON as message rows change", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const invalid = '{"attachments":';
      const valid = '{"attachments":[{"id":"shared-file"},"invalid entry"]}';
      const references = sql`
        SELECT attachment_id, message_id FROM orchestration_v2_projection_message_attachments
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES ('edited-message', 'lead', 'user', 0, '2026-01-01', '2026-01-01', ${invalid})
      `;
      assert.deepStrictEqual(yield* references, []);
      yield* sql`
        UPDATE orchestration_v2_projection_messages SET payload_json = ${valid}
        WHERE message_id = 'edited-message'
      `;
      assert.deepStrictEqual(yield* references, [
        { attachment_id: "shared-file", message_id: "edited-message" },
      ]);
      yield* sql`
        UPDATE orchestration_v2_projection_messages SET payload_json = ${invalid}
        WHERE message_id = 'edited-message'
      `;
      assert.deepStrictEqual(yield* references, []);
      yield* sql`
        DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'edited-message'
      `;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("applies upstream and G3 migrations to a database already on upstream 130", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 130 });
      const upstreamHistory = yield* history;
      yield* sql`
        INSERT INTO workflow_opened_run_receipts (workflow, idempotency_key)
        VALUES ('workflow', 'receipt')
      `;

      assert.isTrue((yield* checkMigrations()).pending);
      assert.deepStrictEqual(yield* runMigrations(), [
        ...migrationManifest.filter(([id]) => id > 130),
        ...g3Migrations,
      ]);

      assert.deepStrictEqual((yield* history).slice(0, upstreamHistory.length), upstreamHistory);
      assert.deepStrictEqual(yield* sql`SELECT idempotency_key FROM workflow_opened_run_receipts`, [
        { idempotency_key: "receipt" },
      ]);
      yield* sql`SELECT lead_thread_id, schedule_holder_thread_id FROM projection_projects`;
      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse((yield* checkMigrations()).pending);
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
        steps.map((step) => step && { current: step.current, total: step.total }),
        [...v2Migrations, ...g3Migrations].map((_, index) => ({
          current: index + 1,
          total: v2Migrations.length + g3Migrations.length,
        })),
      );
      assert.isTrue(steps.some((step) => step?.long));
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
        VALUES (56, 'SiteLocalMigration')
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

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the latest authored message index past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 183 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 184 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.include(
        indexes.map((index) => index.name),
        "orchestration_v2_projection_messages_latest_authored_idx",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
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

it.effect(
  "I14: upgrades a database at G3 migration 7 and seeds blocked switch and Desk fences",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* makeMigrations(migrationEntries, g3MigrationEntries.slice(0, 7)).runMigrations();
      const g3History = yield* sql<{ readonly migration_id: number }>`
      SELECT migration_id FROM g3_sql_migrations ORDER BY migration_id
    `;
      assert.strictEqual(g3History.at(-1)?.migration_id, 7);
      yield* sql`
      INSERT INTO g3_native_request_reservations VALUES
      ('env', 'res', 'inv', 'scope', 500, 'turn', 'native', 'request', 1, 'digest')
    `;
      assert.deepStrictEqual(yield* runMigrations(), [
        [8, "SwitchFence"],
        [9, "DeskCardFoundation"],
        [10, "McpLogicalRequests"],
        [11, "SwitchFenceSelectionSequence"],
        [12, "ScheduledTaskLastSucceededAt"],
        [13, "ThreadSendReceipts"],
        [14, "ThreadSendAttempts"],
        [15, "ScheduledTaskConsumeClaim"],
      ]);
      assert.deepEqual(
        yield* sql`
      SELECT id, desk_generation, active_thread_id, last_idempotency_key FROM g3_desk_generation_fence
    `,
        [{ id: 1, desk_generation: 0, active_thread_id: null, last_idempotency_key: null }],
      );
      assert.deepEqual(
        yield* sql`
      SELECT reservation_id, driver, creation_response_mode FROM g3_native_request_reservations
    `,
        [{ reservation_id: "res", driver: "codex", creation_response_mode: "message" }],
      );
      for (const [generation, previous] of [
        [2, 0],
        [2.5, 1.5],
        [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER],
      ] as const) {
        const invalid = yield* sql`
          UPDATE g3_desk_generation_fence SET desk_generation = ${generation}, environment_id = 'env',
            project_id = 'project', active_thread_id = 'next', previous_thread_id = 'previous',
            previous_generation = ${previous}, rotated_at = 'now', last_idempotency_key = 'key'
          WHERE id = 1
        `.pipe(Effect.result);
        assert.strictEqual(invalid._tag, "Failure");
      }
      assert.deepEqual(yield* sql`SELECT * FROM g3_desk_orphan_keys`, []);
      for (const disposition of [
        "reconciled",
        "pending_removed_project_maintenance",
        "pending_ordinary_reconciliation",
      ]) {
        yield* sql`
          INSERT INTO g3_desk_orphan_keys
            (environment_id, reservation_id, project_id, item_id, disposition, recorded_at_ms, updated_at_ms)
          VALUES ('env', ${disposition}, 'project', 'item', ${disposition}, 0, 0)
        `;
      }
      const invalidDisposition = yield* sql`
        UPDATE g3_desk_orphan_keys SET disposition = 'unverified'
      `.pipe(Effect.result);
      assert.strictEqual(invalidDisposition._tag, "Failure");
      assert.lengthOf(yield* sql`SELECT * FROM g3_desk_orphan_keys`, 3);
      assert.deepEqual(yield* sql`SELECT id, generation FROM orchestration_switch_fence`, [
        { id: 1, generation: 0 },
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_switch_writer_acks`, []);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_switch_receipts`, []);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_switch_thread_sequences`, []);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "G3 migration 11 registers contiguously after 10, backfills selection sequence, and keeps fence dark",
  () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        g3MigrationEntries.map(([id]) => id),
        g3MigrationEntries.map((_, index) => index + 1),
      );

      const sql = yield* SqlClient.SqlClient;
      yield* makeMigrations(migrationEntries, g3MigrationEntries.slice(0, 9)).runMigrations();

      const insertThread = (threadId: string) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${threadId}, 'project', 'Thread', 'codex', 'full-access', 'default',
          NULL, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', NULL, NULL, '{}'
        )
      `;
      const insertEvent = (
        eventId: string,
        threadId: string,
        streamVersion: number,
        eventType: string,
        version: number,
      ) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        ) VALUES (
          ${eventId}, 'thread', ${threadId}, ${streamVersion}, ${eventType},
          '2026-12-16T00:00:00.000Z', NULL, NULL, NULL, 'server', '{}', '{}', ${version}
        )
      `;

      yield* insertThread("thread-switched");
      yield* insertThread("thread-created-only");
      yield* insertThread("thread-no-events");

      yield* insertEvent("e1", "thread-switched", 0, "thread.created", 2);
      yield* insertEvent("e2", "thread-switched", 1, "thread.provider-switched", 2);
      yield* insertEvent("e3", "thread-switched", 2, "thread.model-selection-updated", 2);
      yield* insertEvent("e4", "thread-switched", 3, "message.updated", 2);
      yield* insertEvent("e5", "thread-switched", 4, "thread.provider-switched", 1);
      yield* insertEvent("e6", "thread-created-only", 0, "thread.created", 2);
      yield* insertEvent("e7", "thread-created-only", 1, "run.created", 2);

      const expectedSwitched = (yield* sql<{ readonly sequence: number }>`
        SELECT sequence FROM orchestration_events WHERE event_id = 'e3'
      `)[0]!.sequence;
      const expectedCreated = (yield* sql<{ readonly sequence: number }>`
        SELECT sequence FROM orchestration_events WHERE event_id = 'e6'
      `)[0]!.sequence;

      assert.deepStrictEqual(yield* runMigrations(), [
        [10, "McpLogicalRequests"],
        [11, "SwitchFenceSelectionSequence"],
        [12, "ScheduledTaskLastSucceededAt"],
        [13, "ThreadSendReceipts"],
        [14, "ThreadSendAttempts"],
        [15, "ScheduledTaskConsumeClaim"],
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM g3_mcp_logical_requests`, []);
      assert.deepEqual(
        yield* sql`
          SELECT thread_id, selection_sequence
          FROM orchestration_switch_thread_sequences
          ORDER BY thread_id
        `,
        [
          { thread_id: "thread-created-only", selection_sequence: expectedCreated },
          { thread_id: "thread-no-events", selection_sequence: 0 },
          { thread_id: "thread-switched", selection_sequence: expectedSwitched },
        ],
      );
      const invalidNegative = yield* sql`
        INSERT INTO orchestration_switch_thread_sequences (thread_id, selection_sequence)
        VALUES ('bad', -1)
      `.pipe(Effect.result);
      assert.strictEqual(invalidNegative._tag, "Failure");
      assert.deepEqual(yield* sql`SELECT id, generation FROM orchestration_switch_fence`, [
        { id: 1, generation: 0 },
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_switch_writer_acks`, []);
      assert.isFalse((yield* checkMigrations()).pending);
      assert.deepStrictEqual(yield* runMigrations(), []);

      // Trigger maintains selection_sequence for raw v2 selection inserts (including pre-11 writers)
      // while ignoring non-selection and v1 events.
      yield* insertEvent("e8", "thread-switched", 5, "thread.provider-switched", 2);
      const afterTriggerSwitch = (yield* sql<{ readonly sequence: number }>`
        SELECT sequence FROM orchestration_events WHERE event_id = 'e8'
      `)[0]!.sequence;
      yield* insertEvent("e9", "thread-switched", 6, "message.updated", 2);
      yield* insertEvent("e10", "thread-switched", 7, "thread.provider-switched", 1);
      assert.deepEqual(
        yield* sql`
          SELECT selection_sequence
          FROM orchestration_switch_thread_sequences
          WHERE thread_id = 'thread-switched'
        `,
        [{ selection_sequence: afterTriggerSwitch }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("upgrades G3 slot 10 and leaves historical scheduled successes unknown", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* makeMigrations(migrationEntries, g3MigrationEntries.slice(0, 10)).runMigrations();
    assert.deepEqual(yield* sql`SELECT * FROM g3_mcp_logical_requests`, []);
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
        model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
        created_at, updated_at, last_run_at, last_run_status, run_count
      ) VALUES (
        'legacy-task', 'Task', 'Prompt', 1, '{}', 'project', '{}',
        '{}', 'full-access', 'default', 'user', 'web',
        '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z',
        '2026-12-16T00:00:00.000Z', 'succeeded', 1
      )
    `;
    assert.deepStrictEqual(yield* runMigrations(), [
      [11, "SwitchFenceSelectionSequence"],
      [12, "ScheduledTaskLastSucceededAt"],
      [13, "ThreadSendReceipts"],
      [14, "ThreadSendAttempts"],
      [15, "ScheduledTaskConsumeClaim"],
    ]);
    assert.deepEqual(
      yield* sql`SELECT last_succeeded_at, consumed_run_at, consume_claim_json FROM scheduled_tasks`,
      [{ last_succeeded_at: null, consumed_run_at: null, consume_claim_json: null }],
    );
    assert.deepEqual(yield* sql`SELECT * FROM orchestration_switch_thread_sequences`, []);
    assert.isFalse((yield* checkMigrations()).pending);
    assert.deepStrictEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("the pre-attempt G3 manifest starts against a database with send attempts", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const previous = makeMigrations(migrationEntries, g3MigrationEntries.slice(0, 13));
    assert.isFalse((yield* previous.checkMigrations()).pending);
    assert.deepStrictEqual(yield* previous.runMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
