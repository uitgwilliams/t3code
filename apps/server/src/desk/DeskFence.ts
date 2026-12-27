import {
  type CommandId,
  type EnvironmentId,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  DeskAdvanceGeneration,
  DeskBootstrapFence,
  DeskFenceRow,
} from "@t3tools/contracts/desk";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { DeskError } from "./DeskError.ts";

type Fence = DeskFenceRow & { readonly lastKey: string | null };

const projectIdFromConfig = Schema.is(ProjectId);

export const DeskDispatchCommitGuard = Context.Reference<
  { readonly commandId: CommandId; readonly check: Effect.Effect<void, DeskError> } | undefined
>("t3/desk/DeskDispatchCommitGuard", { defaultValue: () => undefined });

export class DeskFence extends Context.Service<
  DeskFence,
  {
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
    readonly intakeArmed: boolean;
    readonly read: () => Effect.Effect<DeskFenceRow, DeskError>;
    readonly resolveThread: (
      threadId: ThreadId,
      projectHint?: ProjectId,
      newThread?: boolean,
    ) => Effect.Effect<"dormant" | "unrelated" | "protected", DeskError>;
    readonly requireIntakeBinding: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly generation: number | undefined;
    }) => Effect.Effect<void, DeskError>;
    readonly isLiveRoot: (
      threadId: ThreadId,
      projectId: ProjectId,
    ) => Effect.Effect<boolean, SqlError.SqlError>;
    readonly bootstrap: (input: DeskBootstrapFence) => Effect.Effect<DeskFenceRow, DeskError>;
    readonly advance: (input: DeskAdvanceGeneration) => Effect.Effect<DeskFenceRow, DeskError>;
  }
>()("t3/desk/DeskFence") {}

export const layer = (environmentId: EnvironmentId) =>
  Layer.effect(
    DeskFence,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const optIn = yield* Config.option(Config.String("T3CODE_DESK_INTAKE"));
      const armed = Option.isSome(optIn);
      const pin = armed
        ? yield* Config.option(Config.String("T3CODE_DESK_INTAKE_PROJECT_ID"))
        : Option.none();
      const pinnedProject = Option.filter(pin, projectIdFromConfig);
      const read = Effect.fn("DeskFence.read")(function* () {
        const [row] = yield* sql<Fence>`
        SELECT environment_id AS environmentId, project_id AS projectId,
          active_thread_id AS activeThreadId, desk_generation AS deskGeneration,
          previous_thread_id AS previousThreadId, previous_generation AS previousGeneration,
          rotated_at AS rotatedAt, updated_at AS updatedAt, last_idempotency_key AS lastKey
        FROM g3_desk_generation_fence WHERE id = 1
      `.pipe(Effect.mapError((cause) => new DeskError({ code: "desk_fence_unavailable", cause })));
        if (row === undefined) return yield* new DeskError({ code: "desk_fence_unavailable" });
        return row;
      });
      const publicRow = ({ lastKey: _, ...row }: Fence): DeskFenceRow => row;
      const resolveThread = Effect.fn("DeskFence.resolveThread")(function* (
        threadId: ThreadId,
        projectHint?: ProjectId,
        newThread = false,
      ) {
        if (!armed) return "dormant" as const;
        const refusal = new DeskError({ code: "desk_intake_refused" });
        if (Option.isNone(pinnedProject)) return yield* refusal;
        const fence = yield* read().pipe(Effect.mapError(() => refusal));
        if (fence.environmentId !== null && fence.environmentId !== environmentId)
          return yield* refusal;
        const ancestry = yield* sql<{
          readonly id: string;
          readonly projectId: string | null;
          readonly isRoot: number;
          readonly isRetired: number;
        }>`
          WITH RECURSIVE ancestors(id) AS (
            VALUES (${threadId})
            UNION
            SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
            FROM ancestors a
            JOIN orchestration_v2_projection_threads t ON t.thread_id = a.id
            WHERE json_type(t.payload_json, '$.lineage.parentThreadId') = 'text'
          )
          SELECT a.id, t.project_id AS projectId,
            CASE WHEN json_type(t.payload_json, '$.lineage.parentThreadId') = 'null'
              THEN 1 ELSE 0 END AS isRoot,
            EXISTS (
              SELECT 1 FROM g3_desk_retired_threads r
              WHERE r.environment_id = ${environmentId} AND r.thread_id = a.id
            ) AS isRetired
          FROM ancestors a
          LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = a.id
        `.pipe(Effect.mapError(() => refusal));
        const thread = ancestry.find((row) => row.id === threadId);
        if (
          thread === undefined ||
          (projectHint !== undefined &&
            projectHint !== thread.projectId &&
            !(newThread && thread.projectId === null))
        ) {
          return yield* refusal;
        }
        if (
          projectHint === pinnedProject.value ||
          (projectHint !== undefined && projectHint === fence.projectId) ||
          ancestry.some(
            (row) =>
              row.projectId === pinnedProject.value ||
              (row.projectId !== null && row.projectId === fence.projectId) ||
              row.id === fence.activeThreadId ||
              row.id === fence.previousThreadId ||
              row.isRetired === 1,
          )
        ) {
          return "protected" as const;
        }
        if (newThread && thread.projectId === null) {
          if (projectHint !== undefined) {
            const [project] = yield* sql`
              SELECT 1 FROM projection_projects
              WHERE project_id = ${projectHint} AND deleted_at IS NULL
            `.pipe(Effect.mapError(() => refusal));
            if (project === undefined) return yield* refusal;
          }
          return "unrelated" as const;
        }
        if (
          ancestry.some((row) => row.projectId === null) ||
          !ancestry.some((row) => row.isRoot === 1)
        ) {
          return yield* refusal;
        }
        return "unrelated" as const;
      });
      const isLiveRoot = Effect.fn("DeskFence.isLiveRoot")(function* (
        threadId: ThreadId,
        projectId: ProjectId,
      ) {
        const [row] = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND project_id = ${projectId}
            AND archived_at IS NULL AND deleted_at IS NULL
            AND json_extract(payload_json, '$.lineage.parentThreadId') IS NULL
        `;
        return row !== undefined;
      });
      const requireIntakeBinding = Effect.fn("DeskFence.requireIntakeBinding")(function* (input: {
        readonly threadId: ThreadId;
        readonly projectId: ProjectId;
        readonly generation: number | undefined;
      }) {
        if (!armed) return;
        const refusal = new DeskError({ code: "desk_intake_refused" });
        const { threadId, projectId, generation } = input;
        if (
          Option.isNone(yield* Effect.serviceOption(sql.transactionService)) ||
          Option.isNone(pinnedProject) ||
          pinnedProject.value !== projectId ||
          generation === undefined ||
          !Number.isSafeInteger(generation) ||
          generation <= 0
        ) {
          return yield* refusal;
        }
        const [binding] = yield* sql`
          SELECT 1 FROM g3_desk_generation_fence f
          JOIN orchestration_v2_projection_threads t ON t.thread_id = f.active_thread_id
          WHERE f.id = 1 AND f.environment_id = ${environmentId}
            AND f.project_id = ${projectId} AND f.active_thread_id = ${threadId}
            AND f.desk_generation = ${generation} AND t.project_id = f.project_id
            AND t.archived_at IS NULL AND t.deleted_at IS NULL
            AND json_type(t.payload_json, '$.lineage.parentThreadId') = 'null'
            AND NOT EXISTS (
              SELECT 1 FROM g3_desk_retired_threads r
              WHERE r.environment_id = f.environment_id AND r.thread_id = t.thread_id
            )
        `.pipe(Effect.mapError(() => refusal));
        if (binding === undefined) return yield* refusal;
      });
      const update = Effect.fn("DeskFence.update")(function* (
        input: DeskBootstrapFence | DeskAdvanceGeneration,
      ) {
        const current = yield* read();
        const { action, activeThreadId, projectId, updatedAt } = input;
        const previousThreadId = input.action === "rotate" ? input.previousThreadId : null;
        const expected = input.action === "rotate" ? (input.expectedGeneration ?? 1) : 0;
        const next = expected + 1;
        const rotatedAt = input.action === "rotate" ? input.rotatedAt : null;
        const standardKey =
          action === "rotate"
            ? `rotate:${environmentId}:${projectId}:${previousThreadId}:${expected}->${next}:${activeThreadId}`
            : `${action}:${environmentId}:${projectId}:${activeThreadId}:0->1`;
        const key = input.idempotencyKey ?? standardKey;
        const recovery =
          action === "rotate" &&
          input.expectedGeneration !== null &&
          input.reason === "request" &&
          key === standardKey.replace(/^rotate:/, "recover:");
        const mismatch = new DeskError({ code: "desk_generation_mismatch" });
        if (
          input.environmentId !== environmentId ||
          !Number.isSafeInteger(next) ||
          (key !== standardKey && !recovery) ||
          activeThreadId === previousThreadId
        ) {
          return yield* mismatch;
        }
        const sameScope =
          current.environmentId === environmentId && current.projectId === projectId;
        if (
          current.deskGeneration === next &&
          sameScope &&
          current.activeThreadId === activeThreadId &&
          current.previousThreadId === previousThreadId &&
          current.previousGeneration === (expected || null) &&
          (action === "bootstrap" || current.lastKey === key)
        ) {
          return publicRow(current);
        }
        if (armed) return yield* new DeskError({ code: "desk_intake_refused" });
        if (action === "rotate" && current.deskGeneration === 0) {
          return yield* new DeskError({
            code:
              input.expectedGeneration === null
                ? "desk_fence_unavailable"
                : "desk_fence_reset_detected",
          });
        }
        if (
          current.deskGeneration !== expected ||
          (action === "rotate" && (!sameScope || current.activeThreadId !== previousThreadId))
        ) {
          return yield* mismatch;
        }
        const [retired] = yield* sql`
        SELECT 1 FROM g3_desk_retired_threads
        WHERE environment_id = ${environmentId} AND thread_id = ${activeThreadId}
      `;
        if (retired !== undefined) return yield* new DeskError({ code: "retired_desk_thread" });
        if (!(yield* isLiveRoot(activeThreadId, projectId))) return yield* mismatch;
        yield* sql`
        UPDATE g3_desk_generation_fence
        SET environment_id = ${environmentId}, project_id = ${projectId},
          active_thread_id = ${activeThreadId}, desk_generation = ${next},
          previous_thread_id = ${previousThreadId}, previous_generation = ${expected || null},
          rotated_at = ${rotatedAt}, last_idempotency_key = ${key}, updated_at = ${updatedAt}
        WHERE id = 1 AND desk_generation = ${expected}
      `;
        if (action === "rotate") {
          const now = yield* Clock.currentTimeMillis;
          yield* sql`
          INSERT INTO g3_desk_retired_threads (environment_id, thread_id)
          VALUES (${environmentId}, ${input.previousThreadId})
        `;
          yield* sql`
          UPDATE g3_desk_reservation_grants SET revoked_at_ms = ${now}, revoke_reason = 'desk_rotated'
          WHERE environment_id = ${environmentId} AND desk_generation < ${next}
            AND operation = 'create' AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL
            AND orphan_reconciled_at_ms IS NULL
        `;
          yield* sql`
          UPDATE g3_desk_fallback_outbox AS outbox SET status = 'cancelled'
          WHERE outbox.environment_id = ${environmentId} AND outbox.status = 'pending'
            AND EXISTS (
              SELECT 1 FROM g3_desk_card_relays AS relay
              WHERE relay.environment_id = outbox.environment_id AND relay.handoff_key = outbox.handoff_key
                AND relay.desk_surface_generation = outbox.desk_surface_generation
                AND relay.desk_generation = ${expected}
                AND relay.state IN ('reserved', 'attached_to_desk', 'needs_resurface')
            )
        `;
          yield* sql`
          UPDATE g3_desk_card_relays
          SET desk_thread_id = ${activeThreadId}, desk_generation = ${next},
            desk_surface_generation = desk_surface_generation + 1,
            state = CASE WHEN card_kind = 'secret_request' THEN 'needs_resurface' ELSE 'attached_to_desk' END,
            resurface_requested_at = CASE WHEN card_kind = 'secret_request' THEN ${updatedAt} END,
            client_acked_at = NULL, client_ack_session_id = NULL, native_item_id = NULL,
            fallback_enqueued_at = NULL,
            fallback_deadline_at = CASE WHEN fallback_delivered_at IS NULL
              THEN MIN(fallback_deadline_at, ${now + 30_000}) ELSE ${now + 30_000} END,
            updated_at = ${updatedAt}
          WHERE environment_id = ${environmentId} AND desk_generation = ${expected}
            AND state IN ('reserved', 'attached_to_desk', 'needs_resurface')
        `;
        }
        return publicRow(yield* read());
      });
      const changes = yield* PubSub.sliding<void>(1);
      const notify = sql.afterCommit(Effect.asVoid(PubSub.publish(changes, undefined)));
      const transition = Effect.fn("DeskFence.transition")(
        (input: DeskBootstrapFence | DeskAdvanceGeneration) =>
          sql.withTransaction(update(input).pipe(Effect.tap(() => notify))).pipe(
            Effect.catchTags({
              SqlError: (cause) => new DeskError({ code: "storage_error", cause }),
            }),
          ),
      );
      return DeskFence.of({
        subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        intakeArmed: armed,
        read: Effect.fn("DeskFence.readPublic")(() => Effect.map(read(), publicRow)),
        resolveThread,
        requireIntakeBinding,
        isLiveRoot,
        bootstrap: transition,
        advance: transition,
      });
    }),
  );
