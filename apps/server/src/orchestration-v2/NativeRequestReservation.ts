import {
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNodeJson,
  type OrchestrationV2RuntimeRequest,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2TurnItemJson,
  type ProjectId,
  type ProviderTurnId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

interface Scope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly deskThreadId: ThreadId;
  readonly deskGeneration: string;
  readonly threadId: ThreadId;
  readonly ownerGeneration: string;
  readonly runId: RunId;
  readonly requestClass: string;
}

interface Reservation {
  readonly scope: Scope;
  readonly reservationId: string;
  readonly invocationId: string;
  readonly providerTurnId: ProviderTurnId;
  readonly nativeRequestId: string;
  readonly expiresAt: number;
}

interface Eligibility {
  readonly scope: Scope;
  readonly reservationId: string;
  readonly expiresAt: number;
}

export interface Access {
  readonly credential: unknown;
  readonly reservationId: string;
}

// A trusted bridge authenticates the credential for the requested operation and supplies Setup's
// reservation and Router's positive decision under the same transaction fence as the caller.
export class Authority extends Context.Service<
  Authority,
  {
    readonly verify: (
      access: Access & {
        readonly operation: "create" | "lookup";
        readonly environmentId: EnvironmentId;
      },
    ) => Effect.Effect<{
      readonly reservation: Reservation;
      readonly eligibility: Eligibility;
    } | null>;
  }
>()("t3/orchestration-v2/NativeRequestReservation/Authority") {}

type EventOf<T> = Extract<OrchestrationV2DomainEvent, { readonly type: T }>;

export interface Create extends Access {
  readonly invocationId: string;
  readonly events: readonly [
    EventOf<"node.updated">,
    EventOf<"turn-item.updated">,
    EventOf<"runtime-request.updated">,
  ];
}

export interface Binding {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly requestId: RuntimeRequestId;
  readonly revision: number;
  readonly kind: "user_input";
  readonly responseMode: "message";
  readonly creationStatus: "pending";
}

export type Status = Binding & { readonly status: OrchestrationV2RuntimeRequest["status"] };

export class ReservationError extends Schema.TaggedError<
  ReservationError,
  { readonly brand: unique symbol }
>()("NativeRequestReservationError", {
  reason: Schema.Literals(["denied", "invalid-create", "conflict", "storage"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return "Could not reconcile the native request reservation.";
  }
}

export const isReservationError = Schema.is(ReservationError);

function scopeKey(scope: Scope) {
  return JSON.stringify([
    scope.environmentId,
    scope.projectId,
    scope.deskThreadId,
    scope.deskGeneration,
    scope.threadId,
    scope.ownerGeneration,
    scope.runId,
    scope.requestClass,
  ]);
}

export const authorize = Effect.fn("NativeRequestReservation.authorize")(function* (
  access: Access,
  operation: "create" | "lookup",
) {
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  const authority = yield* Authority;
  const verified = yield* authority.verify({
    credential: access.credential,
    reservationId: access.reservationId,
    environmentId,
    operation,
  });
  const now = yield* Clock.currentTimeMillis;
  if (verified === null) return null;
  const { reservation, eligibility } = verified;
  const { scope } = reservation;
  const key = scopeKey(scope);
  const expiresAt = Math.min(reservation.expiresAt, eligibility.expiresAt);
  if (
    access.reservationId.length === 0 ||
    reservation.reservationId !== access.reservationId ||
    eligibility.reservationId !== access.reservationId ||
    scope.environmentId !== environmentId ||
    key !== scopeKey(eligibility.scope) ||
    scope.deskGeneration.length === 0 ||
    scope.ownerGeneration.length === 0 ||
    scope.requestClass !== "ordinary-choice" ||
    !Number.isSafeInteger(reservation.expiresAt) ||
    !Number.isSafeInteger(eligibility.expiresAt) ||
    now >= expiresAt
  ) {
    return null;
  }
  return { ...reservation, expiresAt, key };
});

type Verified = NonNullable<Effect.Success<ReturnType<typeof authorize>>>;

function binding(reservation: Verified, requestId: RuntimeRequestId, revision: number): Binding {
  return {
    threadId: reservation.scope.threadId,
    runId: reservation.scope.runId,
    requestId,
    revision,
    kind: "user_input",
    responseMode: "message",
    creationStatus: "pending",
  };
}

const encodeCreation = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      OrchestrationV2ExecutionNodeJson,
      OrchestrationV2TurnItemJson,
      OrchestrationV2RuntimeRequestJson,
    ]),
  ),
);

export const prepare = Effect.fn("NativeRequestReservation.prepare")(function* (
  input: Create,
  reservation: Verified,
) {
  const [nodeEvent, itemEvent, requestEvent] = input.events;
  const { payload: node } = nodeEvent;
  const { payload: item } = itemEvent;
  const { payload: request } = requestEvent;
  const { threadId, runId, projectId, environmentId } = reservation.scope;
  if (
    input.invocationId.length === 0 ||
    input.invocationId !== reservation.invocationId ||
    input.events.some(
      (event) =>
        event.threadId !== threadId ||
        event.runId !== runId ||
        event.nodeId !== node.id ||
        event.driver !== "codex" ||
        event.providerInstanceId !== nodeEvent.providerInstanceId,
    ) ||
    node.threadId !== threadId ||
    node.runId !== runId ||
    node.kind !== "user_input_request" ||
    node.status !== "waiting" ||
    node.runtimeRequestId !== request.id ||
    node.providerThreadId === null ||
    node.providerTurnId !== reservation.providerTurnId ||
    node.nativeItemRef?.driver !== "codex" ||
    node.nativeItemRef.strength !== "strong" ||
    item.type !== "user_input_request" ||
    item.status !== "waiting" ||
    item.responseMode !== "message" ||
    item.threadId !== threadId ||
    item.runId !== runId ||
    item.nodeId !== node.id ||
    item.providerThreadId !== node.providerThreadId ||
    item.providerTurnId !== node.providerTurnId ||
    item.nativeItemRef?.driver !== "codex" ||
    item.nativeItemRef.nativeId !== node.nativeItemRef.nativeId ||
    item.requestId !== request.id ||
    item.questionAnswer !== undefined ||
    request.kind !== "user_input" ||
    request.responseCapability.type !== "message" ||
    request.status !== "pending" ||
    request.resolvedAt !== null ||
    request.answers !== undefined ||
    request.answerProvenance !== undefined ||
    request.decision !== undefined ||
    request.feedback !== undefined ||
    request.nodeId !== node.id ||
    request.providerTurnId !== node.providerTurnId ||
    request.nativeRequestRef?.driver !== "codex" ||
    request.nativeRequestRef.strength !== "strong" ||
    request.nativeRequestRef.nativeId !== `async:${node.nativeItemRef.nativeId}` ||
    request.nativeRequestRef.nativeId !== reservation.nativeRequestId
  ) {
    return yield* new ReservationError({ reason: "invalid-create" });
  }

  const question = item.questions[0];
  const options = question?.options.map((option) => option.value);
  if (
    item.questions.length !== 1 ||
    question === undefined ||
    question.multiSelect === true ||
    question.allowCustomAnswer !== false ||
    question.initialAnswer !== undefined ||
    question.minSelections !== undefined ||
    options === undefined ||
    options.length === 0 ||
    options.some((value) => value === undefined || value.trim().length === 0) ||
    new Set(options).size !== options.length
  ) {
    return yield* new ReservationError({ reason: "invalid-create" });
  }
  // Bind the original revision without putting question content or credentials in the receipt.
  const encoded = yield* encodeCreation([node, item, request]);
  const digester = yield* Digest.Digest;
  const digest = yield* digester.digestHex(Digest.sha256, new TextEncoder().encode(encoded));

  const sql = yield* SqlClient.SqlClient;
  const [thread] = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId} AND project_id = ${projectId}
      AND deleted_at IS NULL AND archived_at IS NULL
  `;
  if (thread === undefined) return yield* new ReservationError({ reason: "denied" });

  const [existing] = yield* sql<{
    readonly invocation_id: string;
    readonly scope_key: string;
    readonly expires_at: number;
    readonly request_id: RuntimeRequestId;
    readonly creation_sequence: number;
    readonly creation_digest: string;
  }>`
    SELECT invocation_id, scope_key, expires_at, request_id, creation_sequence, creation_digest
    FROM g3_native_request_reservations
    WHERE environment_id = ${environmentId} AND reservation_id = ${reservation.reservationId}
  `;
  if (existing !== undefined) {
    if (
      existing.invocation_id !== input.invocationId ||
      existing.scope_key !== reservation.key ||
      existing.request_id !== request.id ||
      existing.creation_digest !== digest ||
      (yield* Clock.currentTimeMillis) >= existing.expires_at
    ) {
      return yield* new ReservationError({ reason: "conflict" });
    }
    return { existing: binding(reservation, request.id, existing.creation_sequence) };
  }

  const [owner] = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_runs AS run
    JOIN orchestration_v2_projection_provider_turns AS turn ON turn.thread_id = run.thread_id
    JOIN orchestration_v2_projection_provider_threads AS provider
      ON provider.provider_thread_id = turn.provider_thread_id
    WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
      AND run.status IN ('running', 'waiting')
      AND run.provider_thread_id = ${node.providerThreadId}
      AND turn.provider_thread_id = run.provider_thread_id
      AND provider.thread_id = run.thread_id AND provider.driver = 'codex'
      AND provider.provider_instance_id = run.provider_instance_id
      AND run.provider_instance_id = ${nodeEvent.providerInstanceId ?? null}
      AND turn.provider_turn_id = ${reservation.providerTurnId}
      AND turn.run_attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
      AND turn.status = 'running'
  `;
  if (owner === undefined) return yield* new ReservationError({ reason: "denied" });

  const [occupied] = yield* sql`
    SELECT 1
    FROM g3_native_request_reservations
    WHERE (environment_id = ${environmentId} AND invocation_id = ${input.invocationId})
      OR (provider_turn_id = ${reservation.providerTurnId} AND native_request_id = ${reservation.nativeRequestId})
    UNION ALL
    SELECT 1
    FROM orchestration_v2_projection_runtime_requests
    WHERE runtime_request_id = ${request.id}
      OR (provider_turn_id = ${reservation.providerTurnId}
        AND json_extract(payload_json, '$.nativeRequestRef.nativeId') = ${reservation.nativeRequestId})
    UNION ALL
    SELECT 1 FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id}
    UNION ALL
    SELECT 1 FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item.id}
    LIMIT 1
  `;
  if (occupied !== undefined) return yield* new ReservationError({ reason: "conflict" });

  return {
    record: Effect.fn("NativeRequestReservation.record")(function* (revision: number) {
      if ((yield* Clock.currentTimeMillis) >= reservation.expiresAt) {
        return yield* new ReservationError({ reason: "denied" });
      }
      yield* sql`
        INSERT INTO g3_native_request_reservations (
          environment_id, reservation_id, invocation_id, scope_key, expires_at, provider_turn_id,
          native_request_id, request_id, creation_sequence, creation_digest
        ) VALUES (
          ${environmentId}, ${reservation.reservationId}, ${input.invocationId}, ${reservation.key},
          ${reservation.expiresAt}, ${reservation.providerTurnId}, ${reservation.nativeRequestId},
          ${request.id}, ${revision}, ${digest}
        )
      `;
      return binding(reservation, request.id, revision);
    }),
  };
});

export const lookup = Effect.fn("NativeRequestReservation.lookup")(function* (access: Access) {
  const reservation = yield* authorize(access, "lookup");
  if (reservation === null) return null;
  const { threadId, projectId, environmentId } = reservation.scope;
  const now = yield* Clock.currentTimeMillis;
  const sql = yield* SqlClient.SqlClient;
  const [current] = yield* sql<{
    readonly request_id: RuntimeRequestId;
    readonly creation_sequence: number;
    readonly status: OrchestrationV2RuntimeRequest["status"];
  }>`
    SELECT receipt.request_id, receipt.creation_sequence, request.status
    FROM g3_native_request_reservations AS receipt
    JOIN orchestration_v2_projection_runtime_requests AS request
      ON request.runtime_request_id = receipt.request_id
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = request.thread_id
    WHERE receipt.environment_id = ${environmentId} AND receipt.reservation_id = ${access.reservationId}
      AND receipt.invocation_id = ${reservation.invocationId} AND receipt.scope_key = ${reservation.key}
      AND receipt.provider_turn_id = ${reservation.providerTurnId}
      AND receipt.native_request_id = ${reservation.nativeRequestId}
      AND receipt.expires_at > ${now}
      AND request.thread_id = ${threadId}
      AND request.provider_turn_id = receipt.provider_turn_id
      AND request.kind = 'user_input'
      AND json_extract(request.payload_json, '$.responseCapability.type') = 'message'
      AND json_extract(request.payload_json, '$.nativeRequestRef.nativeId') = receipt.native_request_id
      AND thread.project_id = ${projectId} AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
  `;
  return current === undefined
    ? null
    : {
        ...binding(reservation, current.request_id, current.creation_sequence),
        status: current.status,
      };
});
