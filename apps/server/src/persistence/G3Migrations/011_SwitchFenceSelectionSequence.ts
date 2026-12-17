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
  // Maintain per-thread selection sequences in SQLite so older writers stay synchronized across rollbacks.
  yield* sql`
    CREATE TRIGGER orchestration_switch_thread_sequences_event_insert
    AFTER INSERT ON orchestration_events
    WHEN NEW.application_event_version = 2
      AND NEW.aggregate_kind = 'thread'
      AND NEW.event_type IN (
        'thread.created',
        'thread.provider-switched',
        'thread.model-selection-updated'
      )
    BEGIN
      INSERT INTO orchestration_switch_thread_sequences (thread_id, selection_sequence)
      VALUES (NEW.stream_id, NEW.sequence)
      ON CONFLICT (thread_id) DO UPDATE SET
        selection_sequence = CASE
          WHEN excluded.selection_sequence > orchestration_switch_thread_sequences.selection_sequence
            THEN excluded.selection_sequence
          ELSE orchestration_switch_thread_sequences.selection_sequence + 1
        END;
    END
  `;
});
