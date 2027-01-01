import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE orchestration_v2_projection_turn_items
    ADD COLUMN output_expired INTEGER NOT NULL DEFAULT 0
  `;
  yield* sql`
    CREATE INDEX workflow_steps_thread_id_idx ON workflow_steps(thread_id)
    WHERE thread_id IS NOT NULL
  `;
  yield* sql`CREATE INDEX g3_retention_project_lead_idx ON projection_projects(lead_thread_id)
    WHERE lead_thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX g3_retention_schedule_holder_idx ON projection_projects(schedule_holder_thread_id)
    WHERE schedule_holder_thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX g3_retention_bound_task_idx ON scheduled_tasks(thread_id)
    WHERE thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX g3_retention_pending_task_idx ON scheduled_tasks(pending_outcome_thread_id)
    WHERE pending_outcome_thread_id IS NOT NULL`;
  yield* sql`
    CREATE INDEX orchestration_v2_retention_parent_item_idx
    ON orchestration_v2_projection_turn_items(parent_item_id) WHERE parent_item_id IS NOT NULL
  `;
  // Include deleted intermediate forks when protecting inherited history.
  yield* sql`
    CREATE INDEX orchestration_v2_retention_run_fork_idx ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END
    ) WHERE (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
  `;
  yield* sql`
    CREATE TABLE g3_tool_output_expiry_receipt (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      expired_at TEXT NOT NULL,
      policy_version INTEGER NOT NULL,
      item_count INTEGER NOT NULL,
      reclaimed_payload_bytes INTEGER NOT NULL
    )
  `;
});
