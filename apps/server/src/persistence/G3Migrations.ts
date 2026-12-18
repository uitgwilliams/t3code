import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import ProjectLeadThread from "./G3Migrations/001_ProjectLeadThread.ts";
import AuthClientProvenance from "./G3Migrations/002_AuthClientProvenance.ts";
import ProjectScheduleHolderThread from "./G3Migrations/003_ProjectScheduleHolderThread.ts";
import MessageAttachmentReferences from "./G3Migrations/004_MessageAttachmentReferences.ts";
import ScheduledTaskModelRoute from "./G3Migrations/005_ScheduledTaskModelRoute.ts";
import UnsettledSubagentParentIndex from "./G3Migrations/006_UnsettledSubagentParentIndex.ts";
import NativeRequestReservations from "./G3Migrations/007_NativeRequestReservations.ts";
import SwitchFence from "./G3Migrations/008_SwitchFence.ts";
import DeskCardFoundation from "./G3Migrations/009_DeskCardFoundation.ts";
import McpLogicalRequests from "./G3Migrations/010_McpLogicalRequests.ts";
import SwitchFenceSelectionSequence from "./G3Migrations/011_SwitchFenceSelectionSequence.ts";
import ScheduledTaskLastSucceededAt from "./G3Migrations/012_ScheduledTaskLastSucceededAt.ts";

import ThreadSendReceipts from "./G3Migrations/013_ThreadSendReceipts.ts";
import ThreadSendAttempts from "./G3Migrations/014_ThreadSendAttempts.ts";

type MigrationRow = { readonly id: number; readonly name: string };

export const g3MigrationTable = "g3_sql_migrations";

const projectLeadThread = [1, "ProjectLeadThread", ProjectLeadThread] as const;
export const g3MigrationEntries = [
  projectLeadThread,
  [2, "AuthClientProvenance", AuthClientProvenance],
  [3, "ProjectScheduleHolderThread", ProjectScheduleHolderThread],
  [4, "MessageAttachmentReferences", MessageAttachmentReferences],
  [5, "ScheduledTaskModelRoute", ScheduledTaskModelRoute],
  [6, "UnsettledSubagentParentIndex", UnsettledSubagentParentIndex],
  [7, "NativeRequestReservations", NativeRequestReservations],
  [8, "SwitchFence", SwitchFence],
  [9, "DeskCardFoundation", DeskCardFoundation],
  [10, "McpLogicalRequests", McpLogicalRequests],
  [11, "SwitchFenceSelectionSequence", SwitchFenceSelectionSequence],
  [12, "ScheduledTaskLastSucceededAt", ScheduledTaskLastSucceededAt],
  [13, "ThreadSendReceipts", ThreadSendReceipts],
  [14, "ThreadSendAttempts", ThreadSendAttempts],
] as const;

// G3 builds before g3_sql_migrations recorded ProjectLeadThread as upstream 121. That receipt stays
// until upstream takes the id, so a restored older G3 build never reruns its 121.
export const legacyG3MigrationId = 121;

export function isLegacyG3Migration({ id, name }: MigrationRow) {
  return id === legacyG3MigrationId && name === projectLeadThread[1];
}

export const legacyG3MigrationUnmirrored = (
  upstream: ReadonlyArray<MigrationRow>,
  g3: ReadonlyArray<MigrationRow>,
) => upstream.some(isLegacyG3Migration) && !g3.some(({ id }) => id === projectLeadThread[0]);

export const mirrorLegacyG3Migration = Effect.fn("mirrorLegacyG3Migration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [id, name] = projectLeadThread;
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
    WHERE migration_id = ${legacyG3MigrationId} AND name = ${projectLeadThread[1]}
  `;
});
