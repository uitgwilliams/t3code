import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN consumed_run_at TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN consume_claim_json TEXT`;
});
