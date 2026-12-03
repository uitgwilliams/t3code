import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN model_route_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_model_route_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_resolved_model_selection_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_model_route_fallback INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_model_route_error TEXT`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
      fire_key TEXT NOT NULL,
      trigger TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      status TEXT NOT NULL,
      error TEXT,
      thread_id TEXT,
      model_route_json TEXT,
      resolved_model_selection_json TEXT,
      model_route_fallback INTEGER NOT NULL DEFAULT 0,
      model_route_error TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
    ON scheduled_task_runs(task_id, started_at DESC, id DESC)
  `;
});
