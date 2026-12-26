import * as DateTime from "effect/DateTime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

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
const maintenancePending = "pending_removed_project_maintenance";
const ordinaryPending = "pending_ordinary_reconciliation";
type PendingDisposition = typeof maintenancePending | typeof ordinaryPending;

interface Target {
  readonly projectId: string;
  readonly itemId: string;
  readonly handoffKey: string;
}

interface Candidate extends Target {
  readonly kind: "orphan" | "swept" | "relay";
  readonly outcome: TerminalRelayState;
  readonly disposition: PendingDisposition | null;
  readonly reason: string | null;
  readonly retryDelay: number | null;
}

export class DeskClosure extends Context.Service<
  DeskClosure,
  {
    readonly scan: () => Effect.Effect<void, DeskError | SqlError.SqlError>;
    readonly sweep: () => Effect.Effect<void, SqlError.SqlError>;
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

      const setOrphanDisposition = Effect.fn("DeskClosure.setOrphanDisposition")(function* (
        input: Candidate,
        next: PendingDisposition | "reconciled",
        now: number,
      ) {
        const changed =
          input.disposition === null
            ? yield* sql`
              INSERT INTO g3_desk_orphan_keys
                (environment_id, reservation_id, project_id, item_id, disposition, recorded_at_ms, updated_at_ms)
              VALUES (${environmentId}, ${input.handoffKey}, ${input.projectId}, ${input.itemId}, ${next}, ${now}, ${now})
              ON CONFLICT DO NOTHING RETURNING 1
            `
            : yield* sql`
              UPDATE g3_desk_orphan_keys SET disposition = ${next}, updated_at_ms = MAX(updated_at_ms, ${now})
              WHERE environment_id = ${environmentId} AND reservation_id = ${input.handoffKey}
                AND project_id = ${input.projectId} AND item_id = ${input.itemId}
                AND disposition = ${input.disposition}
              RETURNING 1
            `;
        return changed.length === 1;
      });

      const finishOrphan = Effect.fn("DeskClosure.finishOrphan")(function* (
        input: Candidate,
        result:
          | Extract<ClosureResult, { kind: "closed" | "missing" }>
          | { readonly kind: "removed" },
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
        if (result.kind === "missing" && input.disposition !== null) return false;
        const observed = result.kind === "removed" ? undefined : result.observedGrantIds;
        const ids = new Set(observed);
        if (
          (observed !== undefined &&
            (ids.size !== observed.length || ids.size !== grants.length)) ||
          (input.kind === "orphan" && grants.length === 0) ||
          grants.some(
            (grant) =>
              (observed !== undefined && !ids.has(grant.id)) ||
              grant.projectId !== input.projectId ||
              grant.itemId !== input.itemId ||
              grant.consumed !== null ||
              grant.reconciled !== null ||
              (grant.revoked === null && grant.expires > now),
          ) ||
          (yield* occupied(input)).length !== 0
        )
          return false;
        if (input.kind === "swept") {
          const [anyGrant] = yield* sql`
            SELECT 1 FROM g3_desk_reservation_grants
            WHERE environment_id = ${environmentId} AND reservation_id = ${input.handoffKey}
          `;
          if (anyGrant !== undefined || result.kind === "missing") return false;
        }
        if (result.kind === "removed" && input.disposition === maintenancePending) return false;
        if (
          !(yield* setOrphanDisposition(
            input,
            result.kind === "removed" ? maintenancePending : "reconciled",
            now,
          ))
        )
          return false;
        if (result.kind !== "removed" && ids.size > 0) {
          const stamped = yield* sql`
            UPDATE g3_desk_reservation_grants SET orphan_reconciled_at_ms = ${now}
            WHERE environment_id = ${environmentId} AND reservation_id = ${input.handoffKey}
              AND operation = 'create' AND ${sql.in("grant_id", [...ids])}
            RETURNING 1
          `;
          if (stamped.length !== ids.size) return yield* new DeskError({ code: "storage_error" });
        }
        yield* writeDisposition(input, null, null, now);
        return true;
      });

      const restoreProjects = Effect.fn("DeskClosure.restoreProjects")(function* (now: number) {
        const removedProjects = yield* sql<{ readonly projectId: string }>`
          SELECT DISTINCT project_id AS projectId FROM g3_desk_orphan_keys
          WHERE environment_id = ${environmentId} AND disposition = ${maintenancePending}
        `;
        for (const { projectId } of removedProjects) {
          if (hasProject(projectId) !== true) continue;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                DELETE FROM g3_desk_orphan_closure AS retry
                WHERE retry.environment_id = ${environmentId} AND retry.project_id = ${projectId}
                  AND EXISTS (
                    SELECT 1 FROM g3_desk_orphan_keys AS k
                    WHERE k.environment_id = retry.environment_id AND k.reservation_id = retry.reservation_id
                      AND k.project_id = retry.project_id AND k.item_id = retry.item_id
                      AND k.disposition = ${maintenancePending}
                  )
              `;
              yield* sql`
                UPDATE g3_desk_orphan_keys SET disposition = ${ordinaryPending}, updated_at_ms = MAX(updated_at_ms, ${now})
                WHERE environment_id = ${environmentId} AND project_id = ${projectId}
                  AND disposition = ${maintenancePending}
              `;
            }),
          );
        }
      });

      const process = Effect.fn("DeskClosure.process")(function* (
        candidate: Candidate,
        deskGeneration: number,
      ) {
        const wasRemoved =
          candidate.disposition === maintenancePending ||
          (candidate.kind === "relay" && candidate.reason === removed);
        const project = wasRemoved ? hasProject(candidate.projectId) : undefined;
        const now = yield* Clock.currentTimeMillis;
        if (candidate.disposition === maintenancePending && project === true) return;
        const maintenance = wasRemoved && project === false;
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
              (result.kind === "closed" ||
                result.kind === "missing" ||
                result.kind === "removed") &&
              candidate.kind !== "relay" &&
              (yield* finishOrphan(candidate, result, finishedAt))
            )
              return;
            if (
              result.kind === "anomaly" ||
              (result.kind === "missing" &&
                (candidate.kind === "relay" || candidate.disposition !== null))
            ) {
              yield* writeDisposition(
                candidate,
                result.kind === "anomaly" ? result.reason : "unbound_digest_entry",
                null,
                finishedAt,
              );
              return;
            }
            if (result.kind === "removed" && candidate.kind === "relay") {
              yield* writeDisposition(candidate, removed, maintenance ? 60_000 : null, finishedAt);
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
        yield* restoreProjects(now);
        const items = yield* sql<Candidate>`
      WITH pending AS (
        SELECT 'relay' AS kind, state AS outcome, handoff_key AS handoffKey, project_id AS projectId,
          item_id AS itemId, NULL AS disposition, closure_block_reason AS reason, closure_retry_delay_ms AS retryDelay,
          closure_next_retry_at_ms AS due, unixepoch(updated_at) * 1000 AS ordered_at
        FROM g3_desk_card_relays
        WHERE environment_id = ${environmentId} AND digest_closed_at IS NULL AND ${sql.in("state", terminalRelayStates)}
        UNION ALL
        SELECT 'orphan', 'orphaned', g.reservation_id, g.project_id, g.item_id, k.disposition,
          c.closure_block_reason, c.closure_retry_delay_ms, c.closure_next_retry_at_ms, MIN(g.grant_expires_at_ms)
        FROM g3_desk_reservation_grants AS g
        LEFT JOIN g3_desk_orphan_keys AS k
          ON k.environment_id = g.environment_id AND k.reservation_id = g.reservation_id
        LEFT JOIN g3_desk_orphan_closure AS c
          ON c.environment_id = g.environment_id AND c.reservation_id = g.reservation_id
            AND c.project_id = g.project_id AND c.item_id = g.item_id
        WHERE g.environment_id = ${environmentId} AND g.operation = 'create' AND g.consumed_at_ms IS NULL
          AND (k.disposition IS NULL OR (k.disposition IN (${maintenancePending}, ${ordinaryPending})
            AND k.project_id = g.project_id AND k.item_id = g.item_id))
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
        SELECT 'swept', 'orphaned', k.reservation_id, k.project_id, k.item_id, k.disposition,
          c.closure_block_reason, c.closure_retry_delay_ms, c.closure_next_retry_at_ms, k.updated_at_ms
        FROM g3_desk_orphan_keys AS k
        LEFT JOIN g3_desk_orphan_closure AS c
          ON c.environment_id = k.environment_id AND c.reservation_id = k.reservation_id
            AND c.project_id = k.project_id AND c.item_id = k.item_id
        WHERE k.environment_id = ${environmentId} AND k.disposition IN (${maintenancePending}, ${ordinaryPending})
          AND NOT EXISTS (SELECT 1 FROM g3_desk_reservation_grants
            WHERE environment_id = k.environment_id AND reservation_id = k.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_desk_card_relays WHERE environment_id = k.environment_id AND handoff_key = k.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_native_request_reservations WHERE environment_id = k.environment_id AND reservation_id = k.reservation_id)
          AND NOT EXISTS (SELECT 1 FROM g3_secret_handoffs WHERE environment_id = k.environment_id AND handoff_key = k.reservation_id)
      )
      SELECT * FROM pending
      WHERE reason IS NULL OR due <= ${now}
        OR (kind = 'relay' AND reason = ${removed} AND due IS NULL)
      ORDER BY COALESCE(due, ordered_at), handoffKey LIMIT 32
    `;
        for (const item of items) yield* process(item, current.deskGeneration);
      });

      // A dead grant without a verified orphan key keeps its proof for the pre-bind follow-up.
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
                SELECT 1 FROM g3_desk_orphan_keys AS k
                WHERE k.environment_id = grant.environment_id AND k.reservation_id = grant.reservation_id
                  AND k.project_id = grant.project_id AND k.item_id = grant.item_id AND k.disposition = 'reconciled'
              )) OR EXISTS (
                SELECT 1 FROM g3_desk_reservation_grants AS committed
                WHERE committed.environment_id = grant.environment_id AND committed.reservation_id = grant.reservation_id
                  AND committed.operation = 'create' AND committed.consumed_at_ms IS NOT NULL
              ) OR (
                orphan_reconciled_at_ms IS NULL AND retention_until_ms + ${7 * day} <= ${now}
                AND (revoked_at_ms IS NOT NULL OR grant_expires_at_ms <= ${now})
                AND EXISTS (
                  SELECT 1 FROM g3_desk_orphan_keys AS k
                  WHERE k.environment_id = grant.environment_id AND k.reservation_id = grant.reservation_id
                    AND k.project_id = grant.project_id AND k.item_id = grant.item_id
                    AND k.disposition IN (${maintenancePending}, ${ordinaryPending})
                )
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
      });
    }),
  );
