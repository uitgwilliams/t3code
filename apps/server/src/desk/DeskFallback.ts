import type { DeskRelayState } from "@t3tools/contracts/desk";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

interface Surface {
  readonly handoffKey: string;
  readonly generation: number;
}

const batchSize = 32;
const retryBaseMs = 5_000;
const retryLimitMs = 300_000;

export class DeskFallback extends Context.Service<
  DeskFallback,
  {
    readonly scan: () => Effect.Effect<void, SqlError.SqlError>;
    readonly deliver: () => Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/desk/DeskFallback") {}

export const layer = (options: {
  readonly environmentId: EnvironmentId;
  readonly send: (args: ReadonlyArray<string>) => Effect.Effect<boolean>;
}) =>
  Layer.effect(
    DeskFallback,
    Effect.gen(function* () {
      const { environmentId, send } = options;
      const sql = yield* SqlClient.SqlClient;
      const deliveryLock = yield* Semaphore.make(1);

      const eligible = (now: number) => sql`
        relay.state IN ('reserved', 'attached_to_desk', 'needs_resurface')
        AND relay.client_acked_at IS NULL
        AND (relay.expires_at_ms IS NULL OR relay.expires_at_ms > ${now})
      `;

      const due = (now: number) => sql`
        relay.environment_id = ${environmentId} AND ${eligible(now)}
        AND relay.fallback_deadline_at <= ${now}
        AND NOT EXISTS (
          SELECT 1 FROM g3_desk_fallback_outbox AS outbox
          WHERE outbox.environment_id = relay.environment_id AND outbox.handoff_key = relay.handoff_key
            AND outbox.desk_surface_generation = relay.desk_surface_generation
        )
      `;

      const enqueueDue = Effect.fn("DeskFallback.enqueueDue")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const stamp = DateTime.formatIso(DateTime.makeUnsafe(now));
        const enqueued = yield* sql<Surface>`
            INSERT INTO g3_desk_fallback_outbox (
              environment_id, handoff_key, desk_surface_generation, status,
              next_attempt_at, payload_json, created_at
            )
            SELECT relay.environment_id, relay.handoff_key, relay.desk_surface_generation, 'pending',
              ${now}, json_object('projectName', COALESCE(project.title, relay.project_id)), ${stamp}
            FROM g3_desk_card_relays AS relay
            LEFT JOIN projection_projects AS project ON project.project_id = relay.project_id
            WHERE ${due(now)}
            ORDER BY relay.fallback_deadline_at, relay.handoff_key
            LIMIT ${batchSize}
            ON CONFLICT DO NOTHING
            RETURNING handoff_key AS handoffKey, desk_surface_generation AS generation
          `;
        for (const { handoffKey, generation } of enqueued) {
          yield* sql`
              UPDATE g3_desk_card_relays SET fallback_enqueued_at = ${stamp}
              WHERE environment_id = ${environmentId} AND handoff_key = ${handoffKey}
                AND desk_surface_generation = ${generation}
            `;
        }
      }, sql.withTransaction);

      const scan = Effect.fn("DeskFallback.scan")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const rows =
          yield* sql`SELECT 1 FROM g3_desk_card_relays AS relay WHERE ${due(now)} LIMIT 1`;
        if (rows.length > 0) yield* enqueueDue();
      });

      const claim = Effect.fn("DeskFallback.claim")(function* ({
        handoffKey,
        generation,
      }: Surface) {
        const now = yield* Clock.currentTimeMillis;
        const [row] = yield* sql<{
          readonly attempt: number;
          readonly pmThreadId: ThreadId;
          readonly state: DeskRelayState;
          readonly projectName: string;
        }>`
            SELECT outbox.attempt_count + 1 AS attempt, relay.pm_thread_id AS pmThreadId,
              relay.state AS state, COALESCE(json_extract(outbox.payload_json, '$.projectName'), relay.project_id) AS projectName
            FROM g3_desk_fallback_outbox AS outbox
            JOIN g3_desk_card_relays AS relay ON relay.environment_id = outbox.environment_id
              AND relay.handoff_key = outbox.handoff_key
              AND relay.desk_surface_generation = outbox.desk_surface_generation
            WHERE outbox.environment_id = ${environmentId} AND outbox.handoff_key = ${handoffKey}
              AND outbox.desk_surface_generation = ${generation} AND outbox.status = 'pending'
              AND outbox.next_attempt_at <= ${now} AND ${eligible(now)}
          `;
        if (row === undefined) {
          yield* sql`
              UPDATE g3_desk_fallback_outbox SET status = 'cancelled'
              WHERE environment_id = ${environmentId} AND handoff_key = ${handoffKey}
                AND desk_surface_generation = ${generation} AND status = 'pending' AND next_attempt_at <= ${now}
            `;
          return;
        }
        yield* sql`
            UPDATE g3_desk_fallback_outbox SET attempt_count = ${row.attempt}, next_attempt_at = ${now + retryBaseMs}
            WHERE environment_id = ${environmentId} AND handoff_key = ${handoffKey}
              AND desk_surface_generation = ${generation}
          `;
        return row;
      }, sql.withTransaction);

      const deliverOne = Effect.fn("DeskFallback.deliverOne")(function* (surface: Surface) {
        // Claim checks cancellation under the writer lock. The subprocess runs outside that lock.
        const row = yield* claim(surface);
        if (row === undefined) return;
        const { handoffKey, generation } = surface;
        const projectName = row.projectName
          .replace(/[\p{C}\s]+/gu, " ")
          .trim()
          .slice(0, 80);
        const state =
          row.state === "needs_resurface" ? "needs_resurface, Desk resurface overdue" : row.state;
        const pmLink = hostedThreadLink({ environmentId, threadId: row.pmThreadId });
        const message = `${projectName} (${state}) ${pmLink} [handoff:${handoffKey.slice(0, 8)} g${generation}]`;
        const sent = yield* send(["-p", "high", "-t", "bell", "Desk input waiting", message]);
        const now = yield* Clock.currentTimeMillis;
        const currentAttempt = sql`
          environment_id = ${environmentId} AND handoff_key = ${handoffKey}
          AND desk_surface_generation = ${generation} AND status = 'pending' AND attempt_count = ${row.attempt}
        `;
        if (!sent) {
          const delay = Math.min(retryBaseMs * 2 ** (row.attempt - 1), retryLimitMs);
          yield* sql`
            UPDATE g3_desk_fallback_outbox SET next_attempt_at = ${now + delay}, last_error = 'push_failed'
            WHERE ${currentAttempt}
          `;
          return;
        }
        const deliveredAt = DateTime.formatIso(DateTime.makeUnsafe(now));
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const delivered = yield* sql`
              UPDATE g3_desk_fallback_outbox SET status = 'delivered', delivered_at = ${deliveredAt}, last_error = NULL
              WHERE ${currentAttempt} RETURNING 1
            `;
            if (delivered.length === 0) return;
            yield* sql`
              UPDATE g3_desk_card_relays SET fallback_delivered_at = ${deliveredAt}
              WHERE environment_id = ${environmentId} AND handoff_key = ${handoffKey}
                AND desk_surface_generation = ${generation}
            `;
          }),
        );
      });

      const deliver = Effect.fn("DeskFallback.deliver")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const due = yield* sql<Surface>`
            SELECT handoff_key AS handoffKey, desk_surface_generation AS generation
            FROM g3_desk_fallback_outbox
            WHERE environment_id = ${environmentId} AND status = 'pending' AND next_attempt_at <= ${now}
            ORDER BY next_attempt_at, handoff_key, desk_surface_generation
            LIMIT ${batchSize}
          `;
        yield* Effect.forEach(due, deliverOne, { discard: true });
      }, deliveryLock.withPermit);
      return DeskFallback.of({ scan, deliver });
    }),
  );
