import * as DateTime from "effect/DateTime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { DeskError } from "./DeskError.ts";
import * as DeskFence from "./DeskFence.ts";
import {
  type ClosureResult,
  type TerminalRelayState,
  type makeDeskRouterBridge,
  terminalRelayStates,
} from "./DeskRouterBridge.ts";

const day = 86_400_000;
const removed = "pilot_project_removed";

interface Target {
  readonly projectId: string;
  readonly itemId: string;
  readonly handoffKey: string;
}

interface Candidate extends Target {
  readonly kind: "orphan" | "swept" | "relay";
  readonly outcome: TerminalRelayState;
  readonly reason: string | null;
  readonly retryDelay: number | null;
}

export class DeskClosure extends Context.Service<
  DeskClosure,
  {
    readonly scan: () => Effect.Effect<void, DeskError | SqlError>;
    readonly sweep: () => Effect.Effect<void, SqlError>;
    readonly queueRemovedOrphan: (input: Target) => Effect.Effect<void, SqlError>;
  }
>()("t3/desk/DeskClosure") {}

export const layer = (options: {
  readonly environmentId: EnvironmentId;
  readonly bridge: Pick<ReturnType<typeof makeDeskRouterBridge>, "resolve">;
  readonly hasProject: (projectId: string) => boolean | undefined;
}) =>
  Layer.effect(
    DeskClosure,
    Effect.gen(function* () {
      const { environmentId, bridge, hasProject } = options;
      const sql = yield* SqlClient.SqlClient;
      const fence = yield* DeskFence.DeskFence;
      const lock = yield* Semaphore.make(1);

      const occupied = (input: Target) => sql`
    SELECT 1 FROM g3_desk_card_relays WHERE environment_id = ${environmentId} AND handoff_key = ${input.handoffKey}
    UNION ALL SELECT 1 FROM g3_native_request_reservations
      WHERE environment_id = ${environmentId} AND reservation_id = ${input.handoffKey}
    UNION ALL SELECT 1 FROM g3_secret_handoffs WHERE environment_id = ${environmentId} AND handoff_key = ${input.handoffKey}
  `;

      const writeDisposition = Effect.fn("DeskClosure.writeDisposition")(function* (
        candidate: Candidate,
        reason: string | null,
        delay: number | null,
        now: number,
      ) {
        const next = delay === null ? null : now + delay;
        if (candidate.kind === "relay") {
          yield* sql`
        UPDATE g3_desk_card_relays SET closure_block_reason = ${reason}, closure_next_retry_at_ms = ${next},
          closure_retry_delay_ms = ${delay}
        WHERE environment_id = ${environmentId} AND handoff_key = ${candidate.handoffKey}
          AND project_id = ${candidate.projectId} AND item_id = ${candidate.itemId}
          AND state = ${candidate.outcome} AND digest_closed_at IS NULL
      `;
        } else if (reason === null) {
          yield* sql`
        DELETE FROM g3_desk_orphan_closure WHERE environment_id = ${environmentId}
          AND reservation_id = ${candidate.handoffKey} AND project_id = ${candidate.projectId} AND item_id = ${candidate.itemId}
      `;
        } else if ((yield* occupied(candidate)).length === 0) {
          yield* sql`
        INSERT INTO g3_desk_orphan_closure (
          environment_id, reservation_id, project_id, item_id,
          closure_block_reason, closure_next_retry_at_ms, closure_retry_delay_ms
        ) VALUES (${environmentId}, ${candidate.handoffKey}, ${candidate.projectId}, ${candidate.itemId},
          ${reason}, ${next}, ${delay})
        ON CONFLICT (environment_id, reservation_id) DO UPDATE SET
          closure_block_reason = excluded.closure_block_reason,
          closure_next_retry_at_ms = excluded.closure_next_retry_at_ms,
          closure_retry_delay_ms = excluded.closure_retry_delay_ms
        WHERE g3_desk_orphan_closure.project_id = excluded.project_id
          AND g3_desk_orphan_closure.item_id = excluded.item_id
      `;
        }
      });

      const confirmOrphan = Effect.fn("DeskClosure.confirmOrphan")(function* (
        input: Candidate,
        result: Extract<ClosureResult, { kind: "closed" | "missing" }>,
        now: number,
      ) {
        const grants = yield* sql<{
          readonly id: string;
          readonly projectId: string;
          readonly itemId: string;
          readonly consumed: number | null;
          readonly revoked: number | null;
          readonly reconciled: number | null;
          readonly expires: number;
        }>`
      SELECT grant_id AS id, project_id AS projectId, item_id AS itemId, consumed_at_ms AS consumed,
        revoked_at_ms AS revoked, orphan_reconciled_at_ms AS reconciled, grant_expires_at_ms AS expires
      FROM g3_desk_reservation_grants
      WHERE environment_id = ${environmentId} AND reservation_id = ${input.handoffKey} AND operation = 'create'
    `;
        const ids = new Set(result.observedGrantIds);
        if (
          ids.size !== result.observedGrantIds.length ||
          ids.size !== grants.length ||
          (ids.size === 0 && (result.kind !== "closed" || input.kind !== "swept")) ||
          grants.some(
            (grant) =>
              !ids.has(grant.id) ||
              grant.projectId !== input.projectId ||
              grant.itemId !== input.itemId ||
              grant.consumed !== null ||
              grant.reconciled !== null ||
              (grant.revoked === null && grant.expires > now),
          ) ||
          (yield* occupied(input)).length !== 0
        )
          return false;

        if (ids.size > 0) {
          const stamped = yield* sql`
        UPDATE g3_desk_reservation_grants SET orphan_reconciled_at_ms = ${now}
        WHERE environment_id = ${environmentId} AND reservation_id = ${input.handoffKey}
          AND operation = 'create' AND ${sql.in("grant_id", [...ids])}
        RETURNING 1
      `;
          if (stamped.length !== ids.size) return yield* new DeskError({ code: "storage_error" });
        }
        yield* sql`
      INSERT INTO g3_desk_orphan_keys (environment_id, reservation_id)
      VALUES (${environmentId}, ${input.handoffKey}) ON CONFLICT DO NOTHING
    `;
        yield* writeDisposition(input, null, null, now);
        return true;
      });

      const process = Effect.fn("DeskClosure.process")(function* (
        candidate: Candidate,
        deskGeneration: number,
      ) {
        const wasRemoved = candidate.reason === removed;
        const project = wasRemoved ? hasProject(candidate.projectId) : undefined;
        const maintenance = wasRemoved && project === false;
        const now = yield* Clock.currentTimeMillis;
        const result =
          wasRemoved && project === undefined
            ? ({ kind: "retry" } as const)
            : yield* Effect.promise(() =>
                bridge.resolve({ ...candidate, deskGeneration, now }, maintenance),
              );
        const finishedAt = yield* Clock.currentTimeMillis;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            if (result.kind === "closed" && candidate.kind === "relay") {
              yield* sql`
          UPDATE g3_desk_card_relays
          SET digest_closed_at = ${DateTime.formatIso(DateTime.makeUnsafe(finishedAt))}, closure_block_reason = NULL,
            closure_next_retry_at_ms = NULL, closure_retry_delay_ms = NULL
          WHERE environment_id = ${environmentId} AND handoff_key = ${candidate.handoffKey}
            AND project_id = ${candidate.projectId} AND item_id = ${candidate.itemId}
            AND state = ${candidate.outcome} AND digest_closed_at IS NULL
        `;
              return;
            }
            if (
              (result.kind === "closed" || result.kind === "missing") &&
              candidate.kind !== "relay" &&
              (yield* confirmOrphan(candidate, result, finishedAt))
            )
              return;
            if (result.kind === "removed") {
              yield* writeDisposition(candidate, removed, maintenance ? 60_000 : null, finishedAt);
              return;
            }
            if (
              result.kind === "anomaly" ||
              (result.kind === "missing" && candidate.kind === "relay")
            ) {
              yield* writeDisposition(
                candidate,
                result.kind === "anomaly" ? result.reason : "unbound_digest_entry",
                null,
                finishedAt,
              );
              return;
            }
            const reason =
              wasRemoved && project !== true
                ? removed
                : result.kind === "disabled"
                  ? "disabled"
                  : "router_retry";
            const delay =
              reason === candidate.reason
                ? Math.min((candidate.retryDelay ?? 30_000) * 2, 3_600_000)
                : 60_000;
            yield* writeDisposition(candidate, reason, delay, finishedAt);
          }),
        );
      });

      const scan = Effect.fn("DeskClosure.scan")(function* () {
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
          return yield* new DeskError({ code: "storage_error" });
        }
        const current = yield* fence.read();
        if (current.deskGeneration === 0 || current.environmentId !== environmentId) return;
        const now = yield* Clock.currentTimeMillis;
        const items = yield* sql<Candidate>`
      WITH pending AS (
        SELECT 'relay' AS kind, state AS outcome, handoff_key AS handoffKey, project_id AS projectId,
          item_id AS itemId, closure_block_reason AS reason, closure_retry_delay_ms AS retryDelay,
          closure_next_retry_at_ms AS due, unixepoch(updated_at) * 1000 AS ordered_at
        FROM g3_desk_card_relays
        WHERE environment_id = ${environmentId} AND digest_closed_at IS NULL AND ${sql.in("state", terminalRelayStates)}
        UNION ALL
        SELECT 'orphan', 'orphaned', g.reservation_id, g.project_id, g.item_id,
          c.closure_block_reason, c.closure_retry_delay_ms, c.closure_next_retry_at_ms, MIN(g.grant_expires_at_ms)
        FROM g3_desk_reservation_grants AS g
        LEFT JOIN g3_desk_orphan_closure AS c
          ON c.environment_id = g.environment_id AND c.reservation_id = g.reservation_id
            AND c.project_id = g.project_id AND c.item_id = g.item_id
        WHERE g.environment_id = ${environmentId} AND g.operation = 'create' AND g.consumed_at_ms IS NULL
          AND g.orphan_reconciled_at_ms IS NULL AND (g.revoked_at_ms IS NOT NULL OR g.grant_expires_at_ms <= ${now})
          AND NOT EXISTS (
            SELECT 1 FROM g3_desk_reservation_grants AS other
            WHERE other.environment_id = g.environment_id AND other.reservation_id = g.reservation_id AND other.operation = 'create'
              AND (other.consumed_at_ms IS NOT NULL OR (other.revoked_at_ms IS NULL AND other.grant_expires_at_ms > ${now}))
          )
          AND NOT EXISTS (SELECT 1 FROM g3_desk_card_relays WHERE environment_id = g.environment_id AND handoff_key = g.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_native_request_reservations WHERE environment_id = g.environment_id AND reservation_id = g.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_secret_handoffs WHERE environment_id = g.environment_id AND handoff_key = g.reservation_id)
        GROUP BY g.reservation_id, g.project_id, g.item_id
        UNION ALL
        SELECT 'swept', 'orphaned', c.reservation_id, c.project_id, c.item_id,
          c.closure_block_reason, c.closure_retry_delay_ms, c.closure_next_retry_at_ms, 0
        FROM g3_desk_orphan_closure AS c
        WHERE c.environment_id = ${environmentId}
          AND NOT EXISTS (SELECT 1 FROM g3_desk_orphan_keys
            WHERE environment_id = c.environment_id AND reservation_id = c.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_desk_reservation_grants
            WHERE environment_id = c.environment_id AND reservation_id = c.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_desk_card_relays WHERE environment_id = c.environment_id AND handoff_key = c.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_native_request_reservations WHERE environment_id = c.environment_id AND reservation_id = c.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_secret_handoffs WHERE environment_id = c.environment_id AND handoff_key = c.reservation_id)
      )
      SELECT * FROM pending
      WHERE reason IS NULL OR due <= ${now} OR (reason = ${removed} AND due IS NULL)
      ORDER BY COALESCE(due, ordered_at), handoffKey LIMIT 32
    `;
        for (const item of items) yield* process(item, current.deskGeneration);
      });

      const sweep = Effect.fn("DeskClosure.sweep")(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
        UPDATE g3_desk_reservation_grants AS grant
        SET envelope_json = NULL, tombstoned_at_ms = ${now},
          terminal_state = COALESCE((SELECT state FROM g3_desk_card_relays
            WHERE environment_id = grant.environment_id AND handoff_key = grant.handoff_key
              AND ${sql.in("state", terminalRelayStates)}), 'expired')
        WHERE environment_id = ${environmentId} AND operation = 'create'
          AND consumed_at_ms IS NOT NULL AND tombstoned_at_ms IS NULL
          AND (reservation_expires_at_ms + ${day} <= ${now} OR EXISTS (
            SELECT 1 FROM g3_desk_card_relays WHERE environment_id = grant.environment_id
              AND handoff_key = grant.handoff_key AND ${sql.in("state", terminalRelayStates)}
              AND unixepoch(updated_at) * 1000 <= ${now - day}
          ))
      `;
            yield* sql`
        DELETE FROM g3_desk_reservation_grants AS grant
        WHERE environment_id = ${environmentId} AND retention_until_ms <= ${now} AND (
          operation = 'lookup' OR (
            consumed_at_ms IS NULL AND (
              (orphan_reconciled_at_ms IS NOT NULL AND EXISTS (
                SELECT 1 FROM g3_desk_orphan_keys WHERE environment_id = grant.environment_id AND reservation_id = grant.reservation_id
              )) OR EXISTS (
                SELECT 1 FROM g3_desk_reservation_grants AS committed
                WHERE committed.environment_id = grant.environment_id AND committed.reservation_id = grant.reservation_id
                  AND committed.operation = 'create' AND committed.consumed_at_ms IS NOT NULL
              ) OR (
                orphan_reconciled_at_ms IS NULL AND retention_until_ms + ${7 * day} <= ${now}
                AND NOT EXISTS (SELECT 1 FROM g3_desk_orphan_closure AS blocked
                  WHERE blocked.environment_id = grant.environment_id AND blocked.reservation_id = grant.reservation_id
                    AND blocked.closure_block_reason IN ('pilot_project_removed', 'unlinked_digest_entry', 'handoff_key_mismatch', 'handoff_outcome_conflict'))
              )
            )
          ) OR (
            consumed_at_ms IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM g3_desk_card_relays WHERE environment_id = grant.environment_id AND handoff_key = grant.handoff_key
                AND state NOT IN ('acknowledged', 'declined', 'expired', 'cancelled', 'orphaned')
            )
          )
        )
      `;
          }),
        );
      });

      return DeskClosure.of({
        scan: Effect.fn("DeskClosure.scanLocked")(() => lock.withPermit(scan())),
        sweep,
        queueRemovedOrphan: Effect.fn("DeskClosure.queueRemovedOrphan")((input: Target) =>
          sql.withTransaction(
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              writeDisposition(
                {
                  ...input,
                  kind: "orphan",
                  outcome: "orphaned",
                  reason: removed,
                  retryDelay: null,
                },
                removed,
                null,
                now,
              ),
            ),
          ),
        ),
      });
    }),
  );
