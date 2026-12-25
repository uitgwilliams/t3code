import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_switch_fence (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generation INTEGER NOT NULL
    )
  `;
  yield* sql`INSERT INTO orchestration_switch_fence (id, generation) VALUES (1, 0)`;
  yield* sql`
    CREATE TABLE orchestration_switch_writer_acks (
      writer_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      acked_at TEXT NOT NULL,
      PRIMARY KEY (writer_id, generation)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_switch_receipts (
      request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      decided_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});
