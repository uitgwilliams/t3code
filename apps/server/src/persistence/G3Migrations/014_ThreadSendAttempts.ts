import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE g3_thread_send_attempts (
      effect_id TEXT NOT NULL,
      claim INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      run_attempt_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      settled_at TEXT,
      state TEXT NOT NULL DEFAULT 'pending',
      failure_reason TEXT,
      PRIMARY KEY (effect_id, claim, ordinal),
      FOREIGN KEY (thread_id, message_id)
        REFERENCES g3_thread_send_receipts (thread_id, message_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX g3_thread_send_attempts_receipt
      ON g3_thread_send_attempts (thread_id, message_id, started_at DESC)
  `;
  yield* sql`
    CREATE INDEX g3_thread_send_attempts_settlement
      ON g3_thread_send_attempts (settled_at)
  `;
});
