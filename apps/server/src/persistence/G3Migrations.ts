import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import ProjectLeadThread from "./G3Migrations/001_ProjectLeadThread.ts";

export const g3MigrationTable = "g3_sql_migrations";

const projectLeadThread = [1, "ProjectLeadThread", ProjectLeadThread] as const;
export const g3MigrationEntries = [projectLeadThread] as const;

const legacyProjectLeadId = 121;

export function isLegacyG3Migration({ id, name }: { readonly id: number; readonly name: string }) {
  return id === legacyProjectLeadId && name === projectLeadThread[1];
}

export const reconcileLegacyG3Migration = Effect.fn("reconcileLegacyG3Migration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [id, name] = projectLeadThread;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [legacy] = yield* sql<{ readonly created_at: string }>`
        DELETE FROM effect_sql_migrations
        WHERE migration_id = ${legacyProjectLeadId} AND name = ${name}
        RETURNING created_at
      `;
      if (!legacy) return false;

      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(g3MigrationTable)} (
          migration_id INTEGER PRIMARY KEY NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          name VARCHAR(255) NOT NULL
        )
      `;
      yield* sql`
        INSERT INTO ${sql(g3MigrationTable)} (migration_id, created_at, name)
        VALUES (${id}, ${legacy.created_at}, ${name})
      `;
      return true;
    }),
  );
});
