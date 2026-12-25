import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE g3_mcp_logical_requests (
      request_scope TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER NOT NULL,
      generation TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      receipt TEXT
    )
  `;
  yield* sql`
    CREATE INDEX g3_mcp_logical_requests_created_at_idx
    ON g3_mcp_logical_requests (created_at)
  `;
});
