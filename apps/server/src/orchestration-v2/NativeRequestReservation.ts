import type {
  DeskNativeDriver,
  DeskNativeResponseMode,
  DeskReservation,
} from "@t3tools/contracts/desk";
import type {
  EnvironmentId,
  ProjectId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNodeJson,
  type OrchestrationV2RuntimeRequest,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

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
  readonly driver: DeskNativeDriver;
  readonly responseMode: DeskNativeResponseMode;
  readonly questions?: Extract<DeskReservation, { cardKind: "user_input" }>["questions"];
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

export interface MatchedGrant {
  readonly revoke: (reason: string) => Effect.Effect<void, SqlError.SqlError>;
  readonly blockInMemory: () => void;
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
        readonly invocationId?: string;
        readonly onMatch: (grant: MatchedGrant) => void;
      },
    ) => Effect.Effect<
      {
        readonly reservation: Reservation;
        readonly eligibility: Eligibility;
        readonly currentGeneration: boolean;
        readonly recordRelay?: (binding: Binding) => Effect.Effect<void, SqlError.SqlError>;
      } | null,
      SqlError.SqlError
    >;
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
  readonly responseMode: DeskNativeResponseMode;
  readonly creationStatus: "pending";
}

export type Status = Binding & {
  readonly status: OrchestrationV2RuntimeRequest["status"];
  readonly currentResponseCapability:
    | OrchestrationV2RuntimeRequest["responseCapability"]["type"]
    | null;
  readonly lookupState: "active" | "expired" | "pm_archived" | "generation_superseded";
};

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
    scope.requestClass === "user_input" ? "ordinary-choice" : scope.requestClass,
  ]);
}

export const authorize = Effect.fn("NativeRequestReservation.authorize")(function* (
  access: Access | Create,
  operation: "create" | "lookup",
  onMatch: (grant: MatchedGrant) => void,
) {
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  const authority = yield* Authority;
  const verified = yield* authority.verify({
    credential: access.credential,
    reservationId: access.reservationId,
    environmentId,
    operation,
    ...("invocationId" in access ? { invocationId: access.invocationId } : {}),
    onMatch,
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
    scope.requestClass !== "user_input" ||
    !(["codex", "claudeAgent", "antigravity"] as const).includes(reservation.driver) ||
    !(["message", "live"] as const).includes(reservation.responseMode) ||
    !Number.isSafeInteger(reservation.expiresAt) ||
    !Number.isSafeInteger(eligibility.expiresAt) ||
    (operation === "create" && now >= expiresAt)
  ) {
    return null;
  }
  return {
    ...reservation,
    expiresAt,
    key,
    currentGeneration: verified.currentGeneration,
    recordRelay: verified.recordRelay,
  };
});

type Verified = NonNullable<Effect.Success<ReturnType<typeof authorize>>>;

function binding(reservation: Verified, requestId: RuntimeRequestId, revision: number): Binding {
  return {
    threadId: reservation.scope.threadId,
    runId: reservation.scope.runId,
    requestId,
    revision,
    kind: "user_input",
    responseMode: reservation.responseMode,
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
        event.driver !== reservation.driver ||
        event.providerInstanceId !== nodeEvent.providerInstanceId,
    ) ||
    node.threadId !== threadId ||
    node.runId !== runId ||
    node.kind !== "user_input_request" ||
    node.status !== "waiting" ||
    node.runtimeRequestId !== request.id ||
    node.providerThreadId === null ||
    node.providerTurnId !== reservation.providerTurnId ||
    node.nativeItemRef?.driver !== reservation.driver ||
    node.nativeItemRef.strength !== "strong" ||
    item.type !== "user_input_request" ||
    item.status !== "waiting" ||
    item.responseMode !== (reservation.responseMode === "message" ? "message" : undefined) ||
    item.threadId !== threadId ||
    item.runId !== runId ||
    item.nodeId !== node.id ||
    item.providerThreadId !== node.providerThreadId ||
    item.providerTurnId !== node.providerTurnId ||
    item.nativeItemRef?.driver !== reservation.driver ||
    item.nativeItemRef.nativeId !== node.nativeItemRef.nativeId ||
    item.requestId !== request.id ||
    item.questionAnswer !== undefined ||
    request.kind !== "user_input" ||
    request.responseCapability.type !== reservation.responseMode ||
    (request.responseCapability.type === "live" &&
      request.responseCapability.providerSessionId.length === 0) ||
    request.status !== "pending" ||
    request.resolvedAt !== null ||
    request.answers !== undefined ||
    request.answerProvenance !== undefined ||
    request.decision !== undefined ||
    request.feedback !== undefined ||
    request.nodeId !== node.id ||
    request.providerTurnId !== node.providerTurnId ||
    request.nativeRequestRef?.driver !== reservation.driver ||
    request.nativeRequestRef.strength !== "strong" ||
    (reservation.responseMode === "message" &&
      request.nativeRequestRef.nativeId !== `async:${node.nativeItemRef.nativeId}`) ||
    request.nativeRequestRef.nativeId !== reservation.nativeRequestId
  ) {
    return yield* new ReservationError({ reason: "invalid-create" });
  }

  if (
    item.questions.length < 1 ||
    item.questions.length > 20 ||
    new Set(item.questions.map(({ id }) => id)).size !== item.questions.length ||
    (reservation.questions !== undefined &&
      reservation.questions.length !== item.questions.length) ||
    item.questions.some((question, index) => {
      const options = question.options.map((option) => option.value);
      const expected = reservation.questions?.[index];
      return (
        question.allowCustomAnswer === true ||
        question.initialAnswer !== undefined ||
        question.minSelections !== undefined ||
        options.length === 0 ||
        options.length > 20 ||
        options.some((value) => value === undefined || value.trim().length === 0) ||
        new Set(options).size !== options.length ||
        (expected !== undefined &&
          (question.id !== expected.id ||
            question.question !== expected.question ||
            (question.header ?? null) !== (expected.header ?? null) ||
            (question.multiSelect ?? false) !== (expected.multiSelect ?? false) ||
            options.length !== expected.options.length ||
            question.options.some((option, i) => {
              const entry = expected.options[i];
              return (
                entry === undefined ||
                option.value !== entry.id ||
                option.label !== entry.label ||
                (option.description ?? null) !== (entry.description ?? null)
              );
            })))
      );
    })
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
      AND provider.thread_id = run.thread_id AND provider.driver = ${reservation.driver}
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
          environment_id, reservation_id, invocation_id, scope_key, driver, creation_response_mode, expires_at, provider_turn_id,
          native_request_id, request_id, creation_sequence, creation_digest
        ) VALUES (
          ${environmentId}, ${reservation.reservationId}, ${input.invocationId}, ${reservation.key},
          ${reservation.driver}, ${reservation.responseMode},
          ${reservation.expiresAt}, ${reservation.providerTurnId}, ${reservation.nativeRequestId},
          ${request.id}, ${revision}, ${digest}
        )
      `;
      const created = binding(reservation, request.id, revision);
      if (reservation.recordRelay !== undefined) yield* reservation.recordRelay(created);
      return created;
    }),
  };
});

export const lookup = Effect.fn("NativeRequestReservation.lookup")(function* (
  access: Access,
  onMatch: (grant: MatchedGrant) => void,
) {
  const reservation = yield* authorize(access, "lookup", onMatch);
  if (reservation === null) return null;
  const { threadId, projectId, environmentId } = reservation.scope;
  const now = yield* Clock.currentTimeMillis;
  const sql = yield* SqlClient.SqlClient;
  const [current] = yield* sql<{
    readonly request_id: RuntimeRequestId;
    readonly creation_sequence: number;
    readonly expires_at: number;
    readonly status: OrchestrationV2RuntimeRequest["status"];
    readonly current_response_capability: Status["currentResponseCapability"];
    readonly thread_id: ThreadId | null;
    readonly thread_project_id: ProjectId | null;
    readonly archived_at: string | null;
    readonly deleted_at: string | null;
  }>`
    SELECT receipt.request_id, receipt.creation_sequence, receipt.expires_at, request.status,
      json_extract(request.payload_json, '$.responseCapability.type') AS current_response_capability,
      thread.thread_id, thread.project_id AS thread_project_id, thread.archived_at, thread.deleted_at
    FROM g3_native_request_reservations AS receipt
    JOIN orchestration_v2_projection_runtime_requests AS request
      ON request.runtime_request_id = receipt.request_id
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = request.thread_id
    WHERE receipt.environment_id = ${environmentId} AND receipt.reservation_id = ${access.reservationId}
      AND receipt.invocation_id = ${reservation.invocationId} AND receipt.scope_key = ${reservation.key}
      AND receipt.provider_turn_id = ${reservation.providerTurnId}
      AND receipt.native_request_id = ${reservation.nativeRequestId}
      AND receipt.driver = ${reservation.driver}
      AND receipt.creation_response_mode = ${reservation.responseMode}
      AND request.thread_id = ${threadId}
      AND request.provider_turn_id = receipt.provider_turn_id
      AND request.kind = 'user_input'
      AND json_extract(request.payload_json, '$.nativeRequestRef.nativeId') = receipt.native_request_id
  `;
  if (
    current === undefined ||
    (current.thread_id !== null && current.thread_project_id !== projectId)
  )
    return null;
  return {
    ...binding(reservation, current.request_id, current.creation_sequence),
    status: current.status,
    currentResponseCapability: current.current_response_capability,
    lookupState:
      current.thread_id === null || current.archived_at !== null || current.deleted_at !== null
        ? "pm_archived"
        : current.status === "expired" || now >= current.expires_at
          ? "expired"
          : reservation.currentGeneration
            ? "active"
            : "generation_superseded",
  } satisfies Status;
});
