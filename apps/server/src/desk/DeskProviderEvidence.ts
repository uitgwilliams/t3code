import type { ProviderTurnId, RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

interface NativeRequest {
  readonly pmThreadId: ThreadId;
  readonly runId: RunId;
  readonly providerTurnId: ProviderTurnId;
  readonly nativeRequestId: string;
}

export class DeskProviderEvidence extends Context.Service<
  DeskProviderEvidence,
  {
    readonly observe: (input: NativeRequest) => Effect.Effect<void, SqlError>;
    readonly take: (input: NativeRequest) => Effect.Effect<boolean, SqlError>;
  }
>()("t3/desk/DeskProviderEvidence") {}

export const layer = Layer.effect(
  DeskProviderEvidence,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The writer's TEMP database scopes evidence to this server boot and the grant's transaction.
    yield* sql.withTransaction(sql`
    CREATE TEMP TABLE g3_desk_provider_evidence (
      pm_thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      provider_turn_id TEXT NOT NULL,
      native_request_id TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pm_thread_id, run_id, provider_turn_id, native_request_id)
    ) WITHOUT ROWID
  `);
    return DeskProviderEvidence.of({
      observe: Effect.fn("DeskProviderEvidence.observe")(function* (input: NativeRequest) {
        const now = yield* Clock.currentTimeMillis;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM temp.g3_desk_provider_evidence WHERE expires_at_ms <= ${now}`;
            yield* sql`
          INSERT INTO temp.g3_desk_provider_evidence (pm_thread_id, run_id, provider_turn_id, native_request_id, expires_at_ms)
          VALUES (${input.pmThreadId}, ${input.runId}, ${input.providerTurnId}, ${input.nativeRequestId}, ${now + 60_000})
          ON CONFLICT DO NOTHING
        `;
          }),
        );
      }),
      take: Effect.fn("DeskProviderEvidence.take")(function* (input: NativeRequest) {
        if (Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
          return false;
        }
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql`
        UPDATE temp.g3_desk_provider_evidence SET used = 1
        WHERE pm_thread_id = ${input.pmThreadId} AND run_id = ${input.runId}
          AND provider_turn_id = ${input.providerTurnId} AND native_request_id = ${input.nativeRequestId}
          AND used = 0 AND expires_at_ms > ${now}
        RETURNING 1
      `;
        return rows.length === 1;
      }),
    });
  }),
);
