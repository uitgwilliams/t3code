import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

export const g3MigrationTable = "g3_sql_migrations";

export const projectLeadThreadMigration = [1, "ProjectLeadThread"] as const;
export const g3MigrationEntries = [
  [...projectLeadThreadMigration, () => import("./G3Migrations/001_ProjectLeadThread.ts")],
  [2, "AuthClientProvenance", () => import("./G3Migrations/002_AuthClientProvenance.ts")],
  [
    3,
    "ProjectScheduleHolderThread",
    () => import("./G3Migrations/003_ProjectScheduleHolderThread.ts"),
  ],
  [
    4,
    "MessageAttachmentReferences",
    () => import("./G3Migrations/004_MessageAttachmentReferences.ts"),
  ],
  [5, "ScheduledTaskModelRoute", () => import("./G3Migrations/005_ScheduledTaskModelRoute.ts")],
  [
    6,
    "UnsettledSubagentParentIndex",
    () => import("./G3Migrations/006_UnsettledSubagentParentIndex.ts"),
  ],
  [7, "NativeRequestReservations", () => import("./G3Migrations/007_NativeRequestReservations.ts")],
  [8, "SwitchFence", () => import("./G3Migrations/008_SwitchFence.ts")],
  [9, "DeskCardFoundation", () => import("./G3Migrations/009_DeskCardFoundation.ts")],
  [10, "McpLogicalRequests", () => import("./G3Migrations/010_McpLogicalRequests.ts")],
  [
    11,
    "SwitchFenceSelectionSequence",
    () => import("./G3Migrations/011_SwitchFenceSelectionSequence.ts"),
  ],
  [
    12,
    "ScheduledTaskLastSucceededAt",
    () => import("./G3Migrations/012_ScheduledTaskLastSucceededAt.ts"),
  ],
  [13, "ThreadSendReceipts", () => import("./G3Migrations/013_ThreadSendReceipts.ts")],
  [14, "ThreadSendAttempts", () => import("./G3Migrations/014_ThreadSendAttempts.ts")],
  [
    15,
    "ScheduledTaskConsumeClaim",
    () => import("./G3Migrations/015_ScheduledTaskConsumeClaim.ts"),
  ],
  [
    16,
    "OpenCodePrivateAdmissions",
    () => import("./G3Migrations/016_OpenCodePrivateAdmissions.ts"),
  ],
  [17, "ToolOutputRetention", () => import("./G3Migrations/017_ToolOutputRetention.ts")],
] as const;

// G3 builds before g3_sql_migrations recorded ProjectLeadThread as upstream 121. That receipt stays
// until upstream takes the id, so a restored older G3 build never reruns its 121.
export const legacyG3MigrationId = 121;

export function isLegacyG3Migration({ id, name }: MigrationRow) {
  return id === legacyG3MigrationId && name === projectLeadThreadMigration[1];
}

export const legacyG3MigrationUnmirrored = (
  upstream: ReadonlyArray<MigrationRow>,
  g3: ReadonlyArray<MigrationRow>,
) =>
  upstream.some(isLegacyG3Migration) && !g3.some(({ id }) => id === projectLeadThreadMigration[0]);

export const mirrorLegacyG3Migration = Effect.fn("mirrorLegacyG3Migration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [id, name] = projectLeadThreadMigration;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(g3MigrationTable)} (
          migration_id INTEGER PRIMARY KEY NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          name VARCHAR(255) NOT NULL
        )
      `;
      yield* sql`
        INSERT OR IGNORE INTO ${sql(g3MigrationTable)} (migration_id, created_at, name)
        SELECT ${id}, created_at, name FROM effect_sql_migrations
        WHERE migration_id = ${legacyG3MigrationId} AND name = ${name}
      `;
    }),
  );
});

/** Run only in the transaction that records the upstream migration taking id 121. */
export const retireLegacyG3Migration = Effect.fn("retireLegacyG3Migration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    DELETE FROM effect_sql_migrations
    WHERE migration_id = ${legacyG3MigrationId} AND name = ${projectLeadThreadMigration[1]}
  `;
});
