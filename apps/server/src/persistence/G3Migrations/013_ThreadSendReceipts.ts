import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE g3_thread_send_receipts (
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,
      sender_thread_id TEXT,
      sender_environment_id TEXT,
      payload_digest TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, message_id)
    )
  `;
  yield* sql`
    CREATE TABLE g3_thread_send_digest_key (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      key BLOB NOT NULL
    )
  `;
  yield* sql`INSERT INTO g3_thread_send_digest_key (id, key) VALUES (1, randomblob(32))`;
});
