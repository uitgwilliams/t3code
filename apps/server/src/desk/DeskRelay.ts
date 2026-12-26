// oxlint-disable effecttsgo/node-builtin-import -- Constant-time digest verification matches DeskReservationAuthority.
import * as NodeCrypto from "node:crypto";
import {
  AuthOrchestrationOperateScope,
  type AuthClientSessionProvenance,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  type AuthSessionId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type DeskAdvanceGeneration,
  type DeskFenceRow,
  type DeskRelayAckDisplayedInput,
  type DeskRelayAckDisplayedResult,
  type DeskRelayAnswerDeliveryMode,
  type DeskRelayAnswerInput,
  type DeskRelayAnswerPayload,
  type DeskRelayAnswerResult,
  type DeskRelayCardKind,
  type DeskRelayEntry,
  DeskRelayErrorCode,
  type DeskRelayListInput,
  type DeskRelayListResult,
  type DeskRelayPrompt,
  DeskRelayRpcError,
  type DeskRelayState,
  type DeskRelaySubscribeInput,
  type DeskRelayUpdatedEvent,
  DeskReservation,
} from "@t3tools/contracts/desk";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as Native from "../orchestration-v2/NativeRequestReservation.ts";
import { DeskError } from "./DeskError.ts";
import * as DeskDispatchPolicy from "./DeskDispatchPolicy.ts";
import * as DeskFence from "./DeskFence.ts";
import { canonicalDeskJson, deskSha256, parseDeskJson } from "./DeskJson.ts";
import * as Authority from "./DeskReservationAuthority.ts";
import { terminalRelayStates } from "./DeskRouterBridge.ts";

const digestPattern = /^[a-f0-9]{64}$/;
const terminalRelayHistoryLimit = 100;
const decodeReservation = Schema.decodeUnknownSync(DeskReservation, { onExcessProperty: "error" });
const answeredStates = new Set<DeskRelayState>([
  "answer_committed",
  "dispatched",
  "uncertain",
  "delivery_failed",
  "acknowledged",
  "declined",
]);

const isVerifiedHumanOrigin = (origin: AuthClientSessionProvenance["authKind"]): boolean =>
  origin === "ownerUi" || origin === "connectDevice" || origin === "pairedDevice";

const sameDigest = (a: string, b: string) =>
  digestPattern.test(a) &&
  digestPattern.test(b) &&
  NodeCrypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

export class DeskRelayError extends Schema.TaggedError<DeskRelayError>()("DeskRelayError", {
  code: DeskRelayErrorCode,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return this.code;
  }
}

export const toRpcError = (error: DeskRelayError): DeskRelayRpcError =>
  new DeskRelayRpcError({ code: error.code });

export type DeskRelayCaller =
  | {
      readonly kind: "user_session";
      readonly sessionId: AuthSessionId;
      readonly subject: string;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
      readonly provenance?: AuthClientSessionProvenance;
    }
  | {
      readonly kind: "agent" | "mcp" | "scheduled" | "guest";
      readonly id?: string;
    };

type VerifiedHumanCaller = Extract<DeskRelayCaller, { readonly kind: "user_session" }> & {
  readonly provenance: AuthClientSessionProvenance;
};

export function callerFromSession(session: EnvironmentAuth.AuthenticatedSession): DeskRelayCaller {
  if (session.subject === "mcp-client" || session.subject.startsWith("mcp-approval:")) {
    return { kind: "mcp", id: session.sessionId };
  }
  if (session.subject.toLowerCase().startsWith("guest")) {
    return { kind: "guest", id: session.sessionId };
  }
  return {
    kind: "user_session",
    sessionId: session.sessionId,
    subject: session.subject,
    scopes: session.scopes,
    ...(session.provenance === undefined ? {} : { provenance: session.provenance }),
  };
}

function isVerifiedHumanCaller(caller: DeskRelayCaller): caller is VerifiedHumanCaller {
  if (caller.kind !== "user_session") return false;
  if (caller.sessionId.trim().length === 0) return false;
  if (
    caller.subject === "mcp-client" ||
    caller.subject.startsWith("mcp-approval:") ||
    caller.subject.startsWith("peer-link:") ||
    caller.subject.toLowerCase().startsWith("guest")
  ) {
    return false;
  }
  if (!caller.scopes.includes(AuthOrchestrationOperateScope)) return false;
  const { provenance } = caller;
  if (provenance === undefined || provenance.agentOriginated !== false) return false;
  if (
    provenance.rootAuthKind !== undefined &&
    provenance.rootAuthKind !== "ownerUi" &&
    provenance.rootAuthKind !== "connectDevice"
  ) {
    return false;
  }
  if (provenance.authKind === "ownerUi" || provenance.authKind === "connectDevice") return true;
  if (provenance.authKind === "pairedDevice") {
    return provenance.pairedBy !== undefined && isVerifiedHumanOrigin(provenance.pairedBy.authKind);
  }
  return false;
}

interface DeskRelayCreateInput {
  readonly handoffKey: string;
  readonly invocationId: string;
  readonly credential: string;
  readonly expectedCardKind: "relayed_question";
  readonly caller: Authority.ReservationCaller;
}

interface DeskRelayAttachInput {
  readonly handoffKey: string;
}

interface DeskRelayAttachResult {
  readonly relay: DeskRelayEntry;
  readonly alreadyAttached: boolean;
}

interface DeskRelayPolicy {
  readonly canRecover?: boolean;
  readonly allows: (projectId: ProjectId, kind: DeskReservation["cardKind"]) => boolean;
  readonly ownerGeneration: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    lead: ThreadId,
  ) => string | null;
}

interface RelayJoinRow {
  readonly handoffKey: string;
  readonly projectId: ProjectId;
  readonly itemId: string;
  readonly pmThreadId: ThreadId;
  readonly ownerGeneration: string;
  readonly cardKind: DeskRelayCardKind;
  readonly originId: string;
  readonly originRevision: number;
  readonly answerDeliveryMode: DeskRelayAnswerDeliveryMode | null;
  readonly deskThreadId: ThreadId;
  readonly deskGeneration: number;
  readonly deskSurfaceGeneration: number;
  readonly state: DeskRelayState;
  readonly fallbackDeadlineAtMs: number;
  readonly clientAckedAt: string | null;
  readonly answerCommandId: string | null;
  readonly answerDigest: string | null;
  readonly cancelReason: string | null;
  readonly expiresAt: string | null;
  readonly expiresAtMs: number | null;
  readonly updatedAt: string;
  readonly envelopeJson: string | null;
  readonly envelopeSha256: string | null;
}

function decodeCommittedReservation(row: RelayJoinRow): DeskReservation | null {
  if (row.envelopeJson === null || row.envelopeSha256 === null) return null;
  if (!sameDigest(row.envelopeSha256, deskSha256(row.envelopeJson))) return null;
  try {
    return decodeReservation(parseDeskJson(Buffer.from(row.envelopeJson)));
  } catch {
    return null;
  }
}

function promptFromReservation(reservation: DeskReservation | null): DeskRelayPrompt | null {
  if (reservation === null) return null;
  if (reservation.cardKind === "relayed_question") {
    return {
      cardKind: "relayed_question",
      question: reservation.question,
      allowedOptionIds: reservation.allowedOptionIds,
      options: reservation.options,
    };
  }
  if (reservation.cardKind === "user_input") {
    return {
      cardKind: "user_input",
      driver: reservation.driver,
      responseCapability: reservation.responseCapability,
      questions: reservation.questions,
    };
  }
  return null;
}

function rowToEntry(row: RelayJoinRow): {
  readonly entry: DeskRelayEntry;
  readonly reservation: DeskReservation | null;
} {
  const reservation = decodeCommittedReservation(row);
  return {
    reservation,
    entry: {
      handoffKey: row.handoffKey,
      projectId: row.projectId,
      itemId: row.itemId,
      pmThreadId: row.pmThreadId,
      cardKind: row.cardKind,
      originId: row.originId,
      originRevision: row.originRevision,
      answerDeliveryMode: row.answerDeliveryMode,
      deskThreadId: row.deskThreadId,
      deskGeneration: row.deskGeneration,
      deskSurfaceGeneration: row.deskSurfaceGeneration,
      state: row.state,
      fallbackDeadlineAtMs: row.fallbackDeadlineAtMs,
      clientAckedAt: row.clientAckedAt,
      answerCommandId: row.answerCommandId === null ? null : CommandId.make(row.answerCommandId),
      answerDigest: row.answerDigest,
      cancelReason: row.cancelReason,
      expiresAt: row.expiresAt,
      updatedAt: row.updatedAt,
      prompt: promptFromReservation(reservation),
    },
  };
}

function normalizeAnswerForDigest(answer: DeskRelayAnswerPayload) {
  switch (answer.kind) {
    case "relayed_question":
      return { kind: answer.kind, optionId: answer.optionId, note: answer.note ?? null };
    case "user_input":
      return {
        kind: answer.kind,
        answers: Object.fromEntries(
          Object.entries(answer.answers).map(([questionId, value]) => [
            questionId,
            { selectedOptionIds: value.selectedOptionIds, note: value.note ?? null },
          ]),
        ),
      };
    case "decline":
      return { kind: answer.kind, reason: answer.reason ?? null };
  }
}

function isValidAnswerForReservation(
  answer: DeskRelayAnswerPayload,
  cardKind: DeskRelayCardKind,
  reservation: DeskReservation | null,
): boolean {
  if (reservation === null) return false;
  if (answer.kind === "decline") {
    return cardKind === "relayed_question" || cardKind === "user_input";
  }
  if (answer.kind === "relayed_question") {
    return (
      cardKind === "relayed_question" &&
      reservation.cardKind === "relayed_question" &&
      reservation.allowedOptionIds.includes(answer.optionId)
    );
  }
  if (cardKind !== "user_input" || reservation.cardKind !== "user_input") return false;
  const submittedIds = Object.keys(answer.answers);
  if (submittedIds.length !== reservation.questions.length) return false;
  for (const question of reservation.questions) {
    if (!Object.hasOwn(answer.answers, question.id)) return false;
    const submitted = answer.answers[question.id];
    if (submitted === undefined) return false;
    if (question.multiSelect !== true && submitted.selectedOptionIds.length !== 1) return false;
    const allowedOptions = new Set(question.options.map((option) => option.id));
    if (!submitted.selectedOptionIds.every((id) => allowedOptions.has(id))) return false;
  }
  return true;
}

function mapDeskError(error: DeskError): DeskRelayError {
  switch (error.code) {
    case "desk_fence_unavailable":
    case "desk_generation_mismatch":
    case "retired_desk_thread":
    case "reservation_grant_denied":
    case "handoff_key_conflict":
    case "storage_error":
      return new DeskRelayError({ code: error.code, cause: error });
    default:
      return new DeskRelayError({ code: "reservation_grant_denied", cause: error });
  }
}

export class DeskRelay extends Context.Service<
  DeskRelay,
  {
    readonly intakeArmed?: true;
    readonly admitDispatch: (
      command: OrchestrationV2Command,
      caller: DeskRelayCaller,
    ) => Effect.Effect<Effect.Success<ReturnType<typeof DeskDispatchPolicy.admit>>, DeskError>;
    readonly advanceGeneration: (
      input: DeskAdvanceGeneration,
    ) => Effect.Effect<DeskFenceRow, DeskError | SqlError.SqlError>;
    readonly create: (input: DeskRelayCreateInput) => Effect.Effect<DeskRelayEntry, DeskRelayError>;
    readonly attach: (
      input: DeskRelayAttachInput,
    ) => Effect.Effect<DeskRelayAttachResult, DeskRelayError>;
    readonly list: (
      input: DeskRelayListInput,
    ) => Effect.Effect<DeskRelayListResult, DeskRelayError>;
    readonly ackDisplayed: (
      input: DeskRelayAckDisplayedInput,
      caller: DeskRelayCaller,
    ) => Effect.Effect<DeskRelayAckDisplayedResult, DeskRelayError>;
    readonly answer: (
      input: DeskRelayAnswerInput,
      caller: DeskRelayCaller,
    ) => Effect.Effect<DeskRelayAnswerResult, DeskRelayError>;
    readonly subscribe: (
      input: DeskRelaySubscribeInput,
    ) => Stream.Stream<DeskRelayUpdatedEvent, DeskRelayError>;
  }
>()("t3/desk/DeskRelay") {}

export const layer = (options: {
  readonly environmentId: EnvironmentId;
  readonly policy: () => DeskRelayPolicy | null;
}) =>
  Layer.effect(
    DeskRelay,
    Effect.gen(function* () {
      const { environmentId, policy } = options;
      const sql = yield* SqlClient.SqlClient;
      const fenceService = yield* DeskFence.DeskFence;
      const authority = yield* Authority.DeskReservationAuthority;
      const updates = yield* PubSub.unbounded<DeskRelayUpdatedEvent>();
      const sequenceRef = yield* Ref.make(0);
      const publishLock = yield* Semaphore.make(1);

      const mapSqlError = (cause: SqlError.SqlError) =>
        new DeskRelayError({ code: "storage_error", cause });

      const selectRelay = Effect.fn("DeskRelay.selectRelay")(function* (handoffKey: string) {
        const [row] = yield* sql<RelayJoinRow>`
          SELECT
            r.handoff_key AS handoffKey,
            r.project_id AS projectId,
            r.item_id AS itemId,
            r.pm_thread_id AS pmThreadId,
            r.owner_generation AS ownerGeneration,
            r.card_kind AS cardKind,
            r.origin_id AS originId,
            r.origin_revision AS originRevision,
            r.answer_delivery_mode AS answerDeliveryMode,
            r.desk_thread_id AS deskThreadId,
            r.desk_generation AS deskGeneration,
            r.desk_surface_generation AS deskSurfaceGeneration,
            r.state AS state,
            r.fallback_deadline_at AS fallbackDeadlineAtMs,
            r.client_acked_at AS clientAckedAt,
            r.answer_command_id AS answerCommandId,
            r.answer_digest AS answerDigest,
            r.cancel_reason AS cancelReason,
            r.expires_at AS expiresAt,
            r.expires_at_ms AS expiresAtMs,
            r.updated_at AS updatedAt,
            g.envelope_json AS envelopeJson,
            g.envelope_sha256 AS envelopeSha256
          FROM g3_desk_card_relays AS r
          LEFT JOIN g3_desk_reservation_grants AS g
            ON g.environment_id = r.environment_id
           AND g.reservation_id = r.handoff_key
           AND g.operation = 'create'
           AND g.consumed_at_ms IS NOT NULL
          WHERE r.environment_id = ${environmentId} AND r.handoff_key = ${handoffKey}
        `;
        return row;
      });

      const publishUpdate = Effect.fn("DeskRelay.publishUpdate")(function* (handoffKey: string) {
        yield* publishLock
          .withPermit(
            Effect.gen(function* () {
              const row = yield* selectRelay(handoffKey);
              if (row === undefined) return;
              const sequence = yield* Ref.updateAndGet(sequenceRef, (current) => current + 1);
              const event: DeskRelayUpdatedEvent = {
                type: "desk-relay.updated",
                sequence,
                relay: rowToEntry(row).entry,
              };
              yield* PubSub.publish(updates, event);
            }),
          )
          .pipe(
            Effect.catchTags({
              SqlError: () =>
                Effect.logWarning("Could not refresh Desk relay update", { handoffKey }),
            }),
          );
      });

      const isLivePm = Effect.fn("DeskRelay.isLivePm")(function* (
        threadId: ThreadId,
        projectId: ProjectId,
      ) {
        const [row] = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_threads AS pm
          JOIN projection_projects AS project ON project.project_id = pm.project_id
          WHERE pm.thread_id = ${threadId} AND pm.project_id = ${projectId}
            AND project.lead_thread_id = pm.thread_id
            AND project.deleted_at IS NULL AND project.archived_at IS NULL
            AND pm.deleted_at IS NULL AND pm.archived_at IS NULL
            AND json_extract(pm.payload_json, '$.lineage.parentThreadId') IS NULL
        `;
        return row !== undefined;
      });

      const isRetiredDeskThread = Effect.fn("DeskRelay.isRetiredDeskThread")(function* (
        threadId: ThreadId,
      ) {
        const [row] = yield* sql`
          SELECT 1 FROM g3_desk_retired_threads
          WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
        `;
        return row !== undefined;
      });

      const verifyDeskFence = Effect.fn("DeskRelay.verifyDeskFence")(function* (input: {
        readonly requestedDeskThreadId: ThreadId;
        readonly relayDeskThreadId: ThreadId;
        readonly expectedDeskGeneration: number;
        readonly relayDeskGeneration: number;
        readonly projectId: ProjectId;
      }) {
        const live = yield* fenceService.read().pipe(
          Effect.catchTags({
            DeskError: (error) => Effect.fail(mapDeskError(error)),
          }),
        );
        if (live.deskGeneration === 0) {
          return yield* new DeskRelayError({ code: "desk_fence_unavailable" });
        }
        if (
          (yield* isRetiredDeskThread(input.requestedDeskThreadId)) ||
          (input.relayDeskThreadId !== input.requestedDeskThreadId &&
            (yield* isRetiredDeskThread(input.relayDeskThreadId)))
        ) {
          return yield* new DeskRelayError({ code: "retired_desk_thread" });
        }
        if (
          live.environmentId !== environmentId ||
          live.activeThreadId !== input.requestedDeskThreadId ||
          live.activeThreadId !== input.relayDeskThreadId ||
          live.deskGeneration !== input.expectedDeskGeneration ||
          live.deskGeneration !== input.relayDeskGeneration ||
          live.projectId === input.projectId
        ) {
          return yield* new DeskRelayError({ code: "desk_generation_mismatch" });
        }
      });

      const verifyPolicyAndPm = Effect.fn("DeskRelay.verifyPolicyAndPm")(function* (
        row: RelayJoinRow,
      ) {
        if (row.cardKind !== "relayed_question" && row.cardKind !== "user_input") {
          return yield* new DeskRelayError({ code: "unsupported_card_kind" });
        }
        const livePolicy = policy();
        if (livePolicy?.allows(row.projectId, row.cardKind) !== true) {
          return yield* new DeskRelayError({ code: "desk_opt_in_disabled" });
        }
        if (
          livePolicy.ownerGeneration(environmentId, row.projectId, row.pmThreadId) !==
          row.ownerGeneration
        ) {
          return yield* new DeskRelayError({ code: "stale_owner_generation" });
        }
        if (!(yield* isLivePm(row.pmThreadId, row.projectId))) {
          return yield* new DeskRelayError({ code: "pm_archived" });
        }
      });

      const create = Effect.fn("DeskRelay.create")(function* (input: DeskRelayCreateInput) {
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
          return yield* new DeskRelayError({ code: "storage_error" });
        }
        let matchedGrant: Native.MatchedGrant | undefined;

        const attempt = Effect.gen(function* () {
          const verified = yield* authority
            .verify(
              {
                credential: input.credential,
                reservationId: input.handoffKey,
                environmentId,
                operation: "create",
                expectedCardKind: input.expectedCardKind,
                invocationId: input.invocationId,
              },
              input.caller,
              (matched) => {
                matchedGrant = matched;
              },
            )
            .pipe(
              Effect.catchTags({
                DeskError: (error) => Effect.fail(mapDeskError(error)),
              }),
            );
          if (
            verified === null ||
            verified.reservation === null ||
            verified.reservation.cardKind !== input.expectedCardKind
          ) {
            return yield* new DeskRelayError({ code: "reservation_grant_denied" });
          }
          const { reservation } = verified;
          const [existing] = yield* sql`
            SELECT 1 FROM g3_desk_card_relays
            WHERE environment_id = ${environmentId}
              AND (
                handoff_key = ${reservation.handoffKey}
                OR (
                  pm_thread_id = ${reservation.pmThreadId}
                  AND card_kind = ${reservation.cardKind}
                  AND origin_id = ${reservation.originId}
                )
              )
          `;
          if (existing !== undefined) {
            return yield* new DeskRelayError({ code: "handoff_key_conflict" });
          }
          yield* verified.recordRelay({
            originId: reservation.originId,
            originRevision: reservation.originRevision,
            consumerThreadId: null,
            responseMode: "relayed_question",
            sequence: null,
            requestId: null,
          });
          const row = yield* selectRelay(reservation.handoffKey);
          if (row === undefined) {
            return yield* new DeskRelayError({ code: "storage_error" });
          }
          return rowToEntry(row).entry;
        });

        // Inner SAVEPOINT rolls back grant consumption on conflict so the outer txn can revoke it.
        const committed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const result = yield* Effect.result(sql.withTransaction(attempt));
              if (Result.isSuccess(result)) return result;
              const error =
                result.failure._tag === "DeskRelayError"
                  ? result.failure
                  : new DeskRelayError({ code: "storage_error", cause: result.failure });
              if (matchedGrant !== undefined) {
                yield* matchedGrant.revoke(error.code);
              }
              return Result.fail(error);
            }),
          )
          .pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (Exit.isFailure(exit)) matchedGrant?.blockInMemory();
              }),
            ),
            Effect.catchTags({ SqlError: mapSqlError }),
          );
        if (Result.isFailure(committed)) return yield* committed.failure;
        yield* publishUpdate(input.handoffKey);
        return committed.success;
      });

      const advanceGeneration = Effect.fn("DeskRelay.advanceGeneration")(function* (
        input: DeskAdvanceGeneration,
      ) {
        const { fence, keys } = yield* sql.withTransaction(
          Effect.gen(function* () {
            if (input.idempotencyKey.startsWith("recover:") && policy()?.canRecover !== true) {
              return yield* new DeskError({ code: "desk_generation_mismatch" });
            }
            const previous = yield* fenceService.read();
            const fence = yield* fenceService.advance(input);
            if (previous.deskGeneration === fence.deskGeneration) return { fence, keys: [] };
            const keys = yield* sql<{ readonly handoffKey: string }>`
              SELECT handoff_key AS handoffKey FROM g3_desk_card_relays
              WHERE environment_id = ${environmentId} AND desk_generation = ${fence.deskGeneration}
                AND state IN ('attached_to_desk', 'needs_resurface')
              ORDER BY handoff_key
            `;
            return { fence, keys };
          }),
        );
        for (const { handoffKey } of keys) {
          yield* publishUpdate(handoffKey);
        }
        return fence;
      });

      const attach = Effect.fn("DeskRelay.attach")(function* (input: DeskRelayAttachInput) {
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const row = yield* selectRelay(input.handoffKey);
              if (row === undefined) {
                return yield* new DeskRelayError({ code: "relay_not_found" });
              }
              const now = yield* Clock.currentTimeMillis;
              if (row.expiresAtMs !== null && now >= row.expiresAtMs) {
                return yield* new DeskRelayError({ code: "expired" });
              }
              yield* verifyDeskFence({
                requestedDeskThreadId: row.deskThreadId,
                relayDeskThreadId: row.deskThreadId,
                expectedDeskGeneration: row.deskGeneration,
                relayDeskGeneration: row.deskGeneration,
                projectId: row.projectId,
              });
              yield* verifyPolicyAndPm(row);
              if (row.state === "attached_to_desk" && row.deskSurfaceGeneration >= 1) {
                return { relay: rowToEntry(row).entry, alreadyAttached: true } as const;
              }
              if (row.state !== "reserved") {
                return yield* new DeskRelayError({ code: "invalid_relay_state" });
              }
              const updatedAtIso = DateTime.formatIso(DateTime.makeUnsafe(now));
              const surfaceGeneration = Math.max(1, row.deskSurfaceGeneration);
              const updated = yield* sql`
                UPDATE g3_desk_card_relays
                SET state = 'attached_to_desk',
                    desk_surface_generation = ${surfaceGeneration},
                    fallback_enqueued_at = CASE WHEN desk_surface_generation = ${surfaceGeneration}
                      THEN fallback_enqueued_at ELSE NULL END,
                    updated_at = ${updatedAtIso}
                WHERE environment_id = ${environmentId}
                  AND handoff_key = ${input.handoffKey}
                  AND state = 'reserved'
                RETURNING 1
              `;
              if (updated.length !== 1) {
                return yield* new DeskRelayError({ code: "invalid_relay_state" });
              }
              if (surfaceGeneration !== row.deskSurfaceGeneration) {
                yield* sql`
                  UPDATE g3_desk_fallback_outbox SET status = 'cancelled'
                  WHERE environment_id = ${environmentId} AND handoff_key = ${input.handoffKey}
                    AND desk_surface_generation = ${row.deskSurfaceGeneration} AND status = 'pending'
                `;
              }
              const next = yield* selectRelay(input.handoffKey);
              if (next === undefined) {
                return yield* new DeskRelayError({ code: "storage_error" });
              }
              return { relay: rowToEntry(next).entry, alreadyAttached: false } as const;
            }),
          )
          .pipe(Effect.catchTags({ SqlError: mapSqlError }));

        if (!result.alreadyAttached) {
          yield* publishUpdate(input.handoffKey);
        }
        return result;
      });

      const list = Effect.fn("DeskRelay.list")(function* (input: DeskRelayListInput) {
        const includeHistory =
          input.includeTerminal === true
            ? sql`OR r.handoff_key IN (
                SELECT handoff_key FROM matching_relays
                WHERE ${sql.in("state", terminalRelayStates)}
                ORDER BY updated_at DESC, handoff_key ASC
                LIMIT ${terminalRelayHistoryLimit}
              )`
            : sql``;
        const rows = yield* sql<RelayJoinRow>`
          WITH matching_relays AS NOT MATERIALIZED (
            SELECT * FROM g3_desk_card_relays
            WHERE environment_id = ${environmentId}
              AND (${input.deskThreadId === undefined ? 1 : 0} = 1 OR desk_thread_id = ${input.deskThreadId ?? ""})
              AND (${input.pmThreadId === undefined ? 1 : 0} = 1 OR pm_thread_id = ${input.pmThreadId ?? ""})
              AND (${input.projectId === undefined ? 1 : 0} = 1 OR project_id = ${input.projectId ?? ""})
          )
          SELECT
            r.handoff_key AS handoffKey,
            r.project_id AS projectId,
            r.item_id AS itemId,
            r.pm_thread_id AS pmThreadId,
            r.owner_generation AS ownerGeneration,
            r.card_kind AS cardKind,
            r.origin_id AS originId,
            r.origin_revision AS originRevision,
            r.answer_delivery_mode AS answerDeliveryMode,
            r.desk_thread_id AS deskThreadId,
            r.desk_generation AS deskGeneration,
            r.desk_surface_generation AS deskSurfaceGeneration,
            r.state AS state,
            r.fallback_deadline_at AS fallbackDeadlineAtMs,
            r.client_acked_at AS clientAckedAt,
            r.answer_command_id AS answerCommandId,
            r.answer_digest AS answerDigest,
            r.cancel_reason AS cancelReason,
            r.expires_at AS expiresAt,
            r.expires_at_ms AS expiresAtMs,
            r.updated_at AS updatedAt,
            g.envelope_json AS envelopeJson,
            g.envelope_sha256 AS envelopeSha256
          FROM matching_relays AS r
          LEFT JOIN g3_desk_reservation_grants AS g
            ON g.environment_id = r.environment_id
           AND g.reservation_id = r.handoff_key
           AND g.operation = 'create'
           AND g.consumed_at_ms IS NOT NULL
          WHERE NOT (${sql.in("r.state", terminalRelayStates)})
            ${includeHistory}
          ORDER BY r.fallback_deadline_at ASC, r.handoff_key ASC
        `.pipe(Effect.catchTags({ SqlError: mapSqlError }));
        return { relays: rows.map((row) => rowToEntry(row).entry) };
      });

      const ackDisplayed = Effect.fn("DeskRelay.ackDisplayed")(function* (
        input: DeskRelayAckDisplayedInput,
        caller: DeskRelayCaller,
      ) {
        if (!isVerifiedHumanCaller(caller)) {
          return yield* new DeskRelayError({ code: "human_caller_required" });
        }
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const row = yield* selectRelay(input.handoffKey);
              if (row === undefined) {
                return yield* new DeskRelayError({ code: "relay_not_found" });
              }
              yield* verifyDeskFence({
                requestedDeskThreadId: input.deskThreadId,
                relayDeskThreadId: row.deskThreadId,
                expectedDeskGeneration: row.deskGeneration,
                relayDeskGeneration: row.deskGeneration,
                projectId: row.projectId,
              });
              const now = yield* Clock.currentTimeMillis;
              if (row.state === "expired" || (row.expiresAtMs !== null && now >= row.expiresAtMs)) {
                return yield* new DeskRelayError({ code: "expired" });
              }
              if (row.state !== "attached_to_desk") {
                return yield* new DeskRelayError({ code: "invalid_relay_state" });
              }
              if (
                input.deskSurfaceGeneration < 1 ||
                row.deskSurfaceGeneration !== input.deskSurfaceGeneration
              ) {
                return yield* new DeskRelayError({ code: "desk_surface_generation_mismatch" });
              }
              yield* verifyPolicyAndPm(row);

              const [existingAck] = yield* sql`
                SELECT 1 FROM g3_desk_card_delivery_acks
                WHERE environment_id = ${environmentId}
                  AND handoff_key = ${input.handoffKey}
                  AND desk_surface_generation = ${input.deskSurfaceGeneration}
              `;
              if (existingAck !== undefined && row.clientAckedAt !== null) {
                yield* sql`
                  UPDATE g3_desk_fallback_outbox
                  SET status = 'cancelled'
                  WHERE environment_id = ${environmentId}
                    AND handoff_key = ${input.handoffKey}
                    AND desk_surface_generation = ${input.deskSurfaceGeneration}
                    AND status = 'pending'
                `;
                return { relay: rowToEntry(row).entry, alreadyAcked: true } as const;
              }

              const ackedAtIso = DateTime.formatIso(DateTime.makeUnsafe(now));
              yield* sql`
                INSERT INTO g3_desk_card_delivery_acks
                  (environment_id, handoff_key, desk_surface_generation, client_session_id, acked_at)
                VALUES
                  (${environmentId}, ${input.handoffKey}, ${input.deskSurfaceGeneration}, ${caller.sessionId}, ${ackedAtIso})
                ON CONFLICT DO NOTHING
              `;
              yield* sql`
                UPDATE g3_desk_card_relays
                SET client_acked_at = COALESCE(client_acked_at, ${ackedAtIso}),
                    client_ack_session_id = COALESCE(client_ack_session_id, ${caller.sessionId}),
                    updated_at = ${ackedAtIso}
                WHERE environment_id = ${environmentId}
                  AND handoff_key = ${input.handoffKey}
                  AND state = 'attached_to_desk'
                  AND desk_surface_generation = ${input.deskSurfaceGeneration}
              `;
              yield* sql`
                UPDATE g3_desk_fallback_outbox
                SET status = 'cancelled'
                WHERE environment_id = ${environmentId}
                  AND handoff_key = ${input.handoffKey}
                  AND desk_surface_generation = ${input.deskSurfaceGeneration}
                  AND status = 'pending'
              `;
              const next = yield* selectRelay(input.handoffKey);
              if (next === undefined) {
                return yield* new DeskRelayError({ code: "storage_error" });
              }
              return { relay: rowToEntry(next).entry, alreadyAcked: false } as const;
            }),
          )
          .pipe(Effect.catchTags({ SqlError: mapSqlError }));

        if (!result.alreadyAcked) {
          yield* publishUpdate(input.handoffKey);
        }
        return result;
      });

      const answer = Effect.fn("DeskRelay.answer")(function* (
        input: DeskRelayAnswerInput,
        caller: DeskRelayCaller,
      ) {
        if (fenceService.intakeArmed) {
          return yield* new DeskRelayError({ code: "desk_intake_refused" });
        }
        // Human provenance must be verified before idempotency checks so non-humans cannot probe committed answers.
        if (!isVerifiedHumanCaller(caller)) {
          return yield* new DeskRelayError({ code: "human_caller_required" });
        }
        const answerDigest = deskSha256(canonicalDeskJson(normalizeAnswerForDigest(input.answer)));
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [otherCommand] = yield* sql<{ readonly handoffKey: string }>`
                SELECT handoff_key AS handoffKey
                FROM g3_desk_card_relays
                WHERE environment_id = ${environmentId}
                  AND answer_command_id = ${input.commandId}
              `;
              if (otherCommand !== undefined && otherCommand.handoffKey !== input.handoffKey) {
                return yield* new DeskRelayError({ code: "idempotency_conflict" });
              }

              const row = yield* selectRelay(input.handoffKey);
              if (row === undefined) {
                return yield* new DeskRelayError({ code: "relay_not_found" });
              }

              if (row.answerCommandId === input.commandId) {
                if (row.answerDigest !== null && sameDigest(row.answerDigest, answerDigest)) {
                  return { relay: rowToEntry(row).entry, replayed: true } as const;
                }
                return yield* new DeskRelayError({ code: "idempotency_conflict" });
              }
              if (row.answerCommandId !== null || answeredStates.has(row.state)) {
                return yield* new DeskRelayError({ code: "already_answered" });
              }
              if (row.cardKind !== "relayed_question" && row.cardKind !== "user_input") {
                return yield* new DeskRelayError({ code: "unsupported_card_kind" });
              }

              yield* verifyDeskFence({
                requestedDeskThreadId: input.deskThreadId,
                relayDeskThreadId: row.deskThreadId,
                expectedDeskGeneration: input.deskGeneration,
                relayDeskGeneration: row.deskGeneration,
                projectId: row.projectId,
              });

              const now = yield* Clock.currentTimeMillis;
              if (row.state === "expired" || (row.expiresAtMs !== null && now >= row.expiresAtMs)) {
                return yield* new DeskRelayError({ code: "expired" });
              }
              if (row.state !== "attached_to_desk") {
                return yield* new DeskRelayError({ code: "invalid_relay_state" });
              }
              if (row.originRevision !== input.originRevision) {
                return yield* new DeskRelayError({ code: "origin_revision_mismatch" });
              }

              yield* verifyPolicyAndPm(row);

              const { reservation } = rowToEntry(row);
              if (!isValidAnswerForReservation(input.answer, row.cardKind, reservation)) {
                return yield* new DeskRelayError({ code: "invalid_answer" });
              }

              const updatedAtIso = DateTime.formatIso(DateTime.makeUnsafe(now));
              const nextState: DeskRelayState =
                input.answer.kind === "decline" ? "declined" : "answer_committed";
              const answerRequestId = `desk-answer:${input.handoffKey}:${input.commandId}`;
              const cancelReason = input.answer.kind === "decline" ? "declined_by_human" : null;
              const provenanceJson = canonicalDeskJson({
                via: "desk",
                sessionId: caller.sessionId,
                authKind: caller.provenance.authKind,
                agentOriginated: false,
                ...(caller.provenance.pairedBy === undefined
                  ? {}
                  : { pairedByAuthKind: caller.provenance.pairedBy.authKind }),
                answeredAt: updatedAtIso,
              });

              const updated = yield* sql`
                UPDATE g3_desk_card_relays
                SET state = ${nextState},
                    answer_request_id = ${answerRequestId},
                    answer_command_id = ${input.commandId},
                    answer_digest = ${answerDigest},
                    answer_provenance_json = ${provenanceJson},
                    cancel_reason = ${cancelReason},
                    updated_at = ${updatedAtIso}
                WHERE environment_id = ${environmentId}
                  AND handoff_key = ${input.handoffKey}
                  AND state = 'attached_to_desk'
                  AND answer_command_id IS NULL
                RETURNING 1
              `;
              if (updated.length !== 1) {
                return yield* new DeskRelayError({ code: "already_answered" });
              }
              yield* sql`
                UPDATE g3_desk_fallback_outbox
                SET status = 'cancelled'
                WHERE environment_id = ${environmentId}
                  AND handoff_key = ${input.handoffKey}
                  AND status = 'pending'
              `;
              const next = yield* selectRelay(input.handoffKey);
              if (next === undefined) {
                return yield* new DeskRelayError({ code: "storage_error" });
              }
              return { relay: rowToEntry(next).entry, replayed: false } as const;
            }),
          )
          .pipe(Effect.catchTags({ SqlError: mapSqlError }));

        if (!result.replayed) {
          yield* publishUpdate(input.handoffKey);
        }
        return result;
      });

      const subscribe = (
        input: DeskRelaySubscribeInput,
      ): Stream.Stream<DeskRelayUpdatedEvent, DeskRelayError> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const matchesDesk = (relay: DeskRelayEntry) =>
              input.deskThreadId === undefined || relay.deskThreadId === input.deskThreadId;
            if (input.replayCurrent !== true) {
              const subscription = yield* PubSub.subscribe(updates);
              return Stream.fromSubscription(subscription).pipe(
                Stream.filter((event) => matchesDesk(event.relay)),
              );
            }
            const { initial, subscription } = yield* publishLock.withPermit(
              Effect.gen(function* () {
                const sub = yield* PubSub.subscribe(updates);
                const { relays } = yield* list({
                  ...(input.deskThreadId === undefined ? {} : { deskThreadId: input.deskThreadId }),
                  ...(input.includeTerminal === undefined
                    ? {}
                    : { includeTerminal: input.includeTerminal }),
                });
                const replaySequence = yield* Ref.get(sequenceRef);
                return {
                  subscription: sub,
                  initial: relays.map((relay): DeskRelayUpdatedEvent => ({
                    type: "desk-relay.updated",
                    sequence: replaySequence,
                    relay,
                  })),
                };
              }),
            );
            return Stream.concat(
              Stream.fromIterable(initial),
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((event) => matchesDesk(event.relay)),
              ),
            );
          }),
        );

      return DeskRelay.of({
        ...(fenceService.intakeArmed ? { intakeArmed: true as const } : {}),
        admitDispatch: Effect.fn("DeskRelay.admitDispatch")((command, caller) =>
          DeskDispatchPolicy.admit(fenceService, command, isVerifiedHumanCaller(caller)).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
        ),
        advanceGeneration,
        create,
        attach,
        list,
        ackDisplayed,
        answer,
        subscribe,
      });
    }),
  );
