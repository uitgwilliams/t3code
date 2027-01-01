import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { g3MigrationEntries } from "../G3Migrations.ts";
import { checkMigrations, makeMigrations, migrationEntries, runMigrations } from "../Migrations.ts";

const COLS =
  "admission_id,receipt_key,thread_id,command_id,project_id,caller_thread_id,task_sha256,base_commit,selection_json,requested_target_sha256,policy_sha256,claims_json,expires_at,created_at".split(
    ",",
  );

const checkTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string; readonly pk: number }>`
    PRAGMA table_info(g3_opencode_private_admissions)
  `;
  assert.deepStrictEqual(
    cols.map((c) => c.name),
    COLS,
  );
  assert.strictEqual(cols.find((c) => c.name === "admission_id")?.pk, 1);
  const ins = (a: string, k: string, t: string, c: string) =>
    sql`INSERT INTO g3_opencode_private_admissions VALUES (${a}, ${k}, ${t}, ${c}, 'p1', 'caller', 'th', 'bc', '{}', 'rt', 'ph', '["src/a.ts"]', '2027-02-01T18:00:00.000Z', 1)`;
  yield* ins("a1", "k1", "t1", "c1");
  for (const [a, k, t, c] of [
    ["a1", "k2", "t2", "c2"],
    ["a2", "k1", "t2", "c2"],
    ["a2", "k2", "t1", "c2"],
    ["a2", "k2", "t2", "c1"],
  ] as const) {
    assert.strictEqual((yield* ins(a, k, t, c).pipe(Effect.result))._tag, "Failure");
  }
});

it.effect("upgrades from G3 migration 015 to 016 and creates table on fresh database", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* makeMigrations(migrationEntries, g3MigrationEntries.slice(0, 15)).runMigrations();
      assert.deepStrictEqual(yield* runMigrations(), [
        [16, "OpenCodePrivateAdmissions"],
        [17, "ToolOutputRetention"],
      ]);
      yield* checkTable;
      assert.isFalse((yield* checkMigrations()).pending);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
    yield* Effect.gen(function* () {
      yield* runMigrations();
      yield* checkTable;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
  }),
);
