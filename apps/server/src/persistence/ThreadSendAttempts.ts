import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { OrchestrationEffectV2 } from "../orchestration-v2/EffectOutbox.ts";

export type AttemptUpdate = "native-retry" | "steer-declined";

const bestEffort = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.logWarning("Could not record thread send attempt state")),
  );

export const begin = Effect.fn("ThreadSendAttempts.begin")(function* (
  sql: SqlClient.SqlClient,
  effect: OrchestrationEffectV2,
  ordinal: 1 | 2 = 1,
) {
  const { request } = effect;
  if (
    request.type !== "provider-turn.start" &&
    request.type !== "provider-turn.restart" &&
    request.type !== "provider-turn.steer"
  )
    return;

  const now = DateTime.formatIso(yield* DateTime.now);
  const target =
    request.type === "provider-turn.steer"
      ? sql`SELECT ${request.messageId} AS message_id, run_attempt_id
          FROM orchestration_v2_projection_provider_turns
          WHERE thread_id = ${effect.threadId} AND provider_turn_id = ${request.providerTurnId}`
      : sql`SELECT json_extract(payload_json, '$.userMessageId') AS message_id,
                 json_extract(payload_json, '$.activeAttemptId') AS run_attempt_id
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${effect.threadId} AND run_id = ${request.runId}`;
  yield* bestEffort(sql`
    INSERT INTO g3_thread_send_attempts
      (effect_id, claim, ordinal, thread_id, message_id, run_attempt_id, started_at)
    SELECT ${effect.id}, ${effect.attemptCount}, ${ordinal}, receipt.thread_id,
           receipt.message_id, target.run_attempt_id, ${now}
    FROM (${target}) AS target
    JOIN g3_thread_send_receipts AS receipt
      ON receipt.thread_id = ${effect.threadId} AND receipt.message_id = target.message_id
    WHERE target.run_attempt_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE effect_id = ${effect.id} AND attempt_count = ${effect.attemptCount} AND status = 'running'
    )
    ON CONFLICT (effect_id, claim, ordinal) DO NOTHING
  `);
});

export const update = Effect.fn("ThreadSendAttempts.update")(function* (
  sql: SqlClient.SqlClient,
  effect: OrchestrationEffectV2,
  update: AttemptUpdate,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* bestEffort(sql`
    UPDATE g3_thread_send_attempts
    SET state = ${update === "steer-declined" ? "failed" : "unknown"},
        failure_reason = ${update === "steer-declined" ? update : null}, settled_at = ${now}
    WHERE effect_id = ${effect.id} AND claim = ${effect.attemptCount} AND ordinal = 1
      AND settled_at IS NULL
  `);
  if (update === "native-retry") yield* begin(sql, effect, 2);
});

export const settle = Effect.fn("ThreadSendAttempts.settle")(function* (
  sql: SqlClient.SqlClient,
  effectIds?: ReadonlyArray<string>,
) {
  if (effectIds?.length === 0) return;
  const now = DateTime.formatIso(yield* DateTime.now);
  // A retry can already hold a new claim when settlement of the previous one runs.
  const scope =
    effectIds === undefined
      ? sql``
      : sql`
    AND attempt.effect_id IN ${sql.in(effectIds)}
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox AS effect
      WHERE effect.effect_id = attempt.effect_id AND effect.status = 'running'
        AND effect.attempt_count = attempt.claim
    )
  `;
  yield* bestEffort(sql`
    UPDATE g3_thread_send_attempts AS attempt
    SET state = 'unknown', settled_at = ${now}
    WHERE settled_at IS NULL ${scope}
  `);
});
