import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_switch_thread_sequences (
      thread_id TEXT PRIMARY KEY,
      selection_sequence INTEGER NOT NULL
        CHECK (typeof(selection_sequence) = 'integer' AND selection_sequence >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO orchestration_switch_thread_sequences (thread_id, selection_sequence)
    SELECT
      thread.thread_id,
      COALESCE(
        (
          SELECT MAX(event.sequence)
          FROM orchestration_events AS event
          WHERE event.application_event_version = 2
            AND event.aggregate_kind = 'thread'
            AND event.stream_id = thread.thread_id
            AND event.event_type IN (
              'thread.created',
              'thread.provider-switched',
              'thread.model-selection-updated'
            )
        ),
        0
      )
    FROM orchestration_v2_projection_threads AS thread
  `;
});
