import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep expressions and predicates identical to ProjectionStore's unsettled subagent count
  // queries so scalar and batched shell reads seek by direct parentThreadId.
  // CAST AS TEXT matches t.thread_id affinity so correlated `= t.thread_id` seeks instead of scanning.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_unsettled_subagent_parent_idx
    ON orchestration_v2_projection_threads(
      CAST(
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END
        AS TEXT
      ),
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      thread_id
    )
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END = 'subagent'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END IS NOT 'settled'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.creationSource') END IS NOT 'provider'
      AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.delegatedFrom') END IS NOT 'object'
  `;
});
