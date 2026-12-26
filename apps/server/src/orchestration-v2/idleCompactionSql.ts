import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts/orchestrationV2";
import type * as SqlClient from "effect/sql/SqlClient";

export const trimmedMessageText = (sql: SqlClient.SqlClient, alias: string) =>
  sql`trim(json_extract(${sql.literal(`${alias}.payload_json`)}, '$.text'),
    char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
      8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
  )`;
// Mirror idleCompactionOf.
export const isIdleCompactionMessage = (sql: SqlClient.SqlClient, alias: string) => {
  const payload = sql.literal(`${alias}.payload_json`);
  return sql`(
    ${sql.literal(`${alias}.role`)} = 'user'
    AND lower(${trimmedMessageText(sql, alias)}) = ${IDLE_COMPACTION_TEXT}
    AND coalesce(json_array_length(${payload}, '$.attachments'), 0) = 0
    AND (
      json_extract(${payload}, '$.idleCompaction') IS NOT NULL
      OR (
        json_extract(${payload}, '$.createdBy') = 'agent'
        AND json_extract(${payload}, '$.creationSource') = 'server'
      )
    )
  )`;
};
