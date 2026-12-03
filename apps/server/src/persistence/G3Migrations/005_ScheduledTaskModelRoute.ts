import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN model_route_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_model_route_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_resolved_model_selection_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_model_route_fallback INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_model_route_error TEXT`;
});
