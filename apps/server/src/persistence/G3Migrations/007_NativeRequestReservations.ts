import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE g3_native_request_reservations (
      environment_id TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      invocation_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      provider_turn_id TEXT NOT NULL,
      native_request_id TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      creation_sequence INTEGER NOT NULL UNIQUE,
      creation_digest TEXT NOT NULL,
      PRIMARY KEY (environment_id, reservation_id),
      UNIQUE (environment_id, invocation_id),
      UNIQUE (provider_turn_id, native_request_id)
    )
  `;
});
