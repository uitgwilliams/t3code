import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE g3_opencode_private_admissions (
      admission_id TEXT PRIMARY KEY NOT NULL,
      receipt_key TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL UNIQUE,
      command_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      caller_thread_id TEXT NOT NULL,
      task_sha256 TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      selection_json TEXT NOT NULL,
      requested_target_sha256 TEXT NOT NULL,
      policy_sha256 TEXT NOT NULL,
      claims_json TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `;
});
