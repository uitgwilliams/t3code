import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "./baseSchemas.ts";

const Generation = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const PositiveGeneration = Generation.check(Schema.isGreaterThan(0));
const Timestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/),
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
);
const TransitionKey = Schema.String.check(Schema.isPattern(/^[ -~]{1,512}$/));
const HandoffKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/));
const ItemId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/));
const MessageId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:%-]{0,511}$/));
const Hex32 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));
const Hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const DeskFenceRow = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  projectId: Schema.NullOr(ProjectId),
  activeThreadId: Schema.NullOr(ThreadId),
  deskGeneration: Generation,
  previousThreadId: Schema.NullOr(ThreadId),
  previousGeneration: Schema.NullOr(PositiveGeneration),
  rotatedAt: Schema.NullOr(Timestamp),
  updatedAt: Timestamp,
});
export type DeskFenceRow = typeof DeskFenceRow.Type;

const Transition = {
  environmentId: EnvironmentId,
  projectId: ProjectId,
  activeThreadId: ThreadId,
  updatedAt: Timestamp,
};

export const DeskBootstrapFence = Schema.Struct({
  ...Transition,
  action: Schema.Literal("bootstrap"),
  expectedGeneration: Schema.Literal(0),
  idempotencyKey: Schema.optionalKey(TransitionKey),
});
export type DeskBootstrapFence = typeof DeskBootstrapFence.Type;

export const DeskAdvanceGeneration = Schema.Union([
  Schema.Struct({
    ...Transition,
    action: Schema.Literal("register"),
    previousThreadId: Schema.Null,
    expectedGeneration: Schema.Null,
    idempotencyKey: TransitionKey,
    rotatedAt: Schema.Null,
    reason: Schema.Null,
  }),
  Schema.Struct({
    ...Transition,
    action: Schema.Literal("rotate"),
    previousThreadId: ThreadId,
    expectedGeneration: Schema.NullOr(PositiveGeneration),
    idempotencyKey: TransitionKey,
    rotatedAt: Timestamp,
    reason: Schema.Literals(["compaction", "outage", "request"]),
  }),
]);
export type DeskAdvanceGeneration = typeof DeskAdvanceGeneration.Type;

const line = (max: number) =>
  Schema.String.check(
    Schema.isMaxLength(max),
    Schema.isPattern(/^(?=.*\S)[^\p{C}\p{Zl}\p{Zp}]+$/u),
  );
const prose = (max: number) =>
  Schema.String.check(
    Schema.isMaxLength(max),
    Schema.makeFilter(
      (value) =>
        value.trim().length > 0 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value.replaceAll(/[\n\t]/g, "")),
    ),
  );
const options = Schema.Array(
  Schema.Struct({
    id: line(128),
    label: line(250),
    description: Schema.optionalKey(Schema.NullOr(prose(500))),
  }),
).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(20),
  Schema.makeFilter((values) => new Set(values.map(({ id }) => id)).size === values.length),
);
const Reservation = {
  schema: Schema.Literal(1),
  handoffKey: HandoffKey,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  pmThreadId: ThreadId,
  ownerGeneration: Hex32,
  deskThreadId: ThreadId,
  deskGeneration: PositiveGeneration,
  expiresAt: Timestamp,
  itemId: ItemId,
};
const Origin = {
  originId: MessageId,
  originRevision: PositiveGeneration,
};
export const DeskNativeDriver = Schema.Literals(["codex", "claudeAgent", "antigravity"]);
export type DeskNativeDriver = typeof DeskNativeDriver.Type;
export const DeskNativeResponseMode = Schema.Literals(["message", "live"]);
export type DeskNativeResponseMode = typeof DeskNativeResponseMode.Type;
export const validDeskNativeRequestId = (mode: DeskNativeResponseMode, id: string) =>
  typeof id === "string" &&
  id.trim().length > 0 &&
  (mode === "message"
    ? id.startsWith("async:") && id.slice(6).trim().length > 0
    : !id.startsWith("async:"));

export const DeskReservation = Schema.Union([
  Schema.Struct({
    ...Reservation,
    ...Origin,
    cardKind: Schema.Literal("user_input"),
    driver: DeskNativeDriver,
    responseCapability: DeskNativeResponseMode,
    runId: RunId,
    providerTurnId: ProviderTurnId,
    nativeRequestId: MessageId,
    questions: Schema.Array(
      Schema.Struct({
        id: line(128),
        question: prose(500),
        header: Schema.optionalKey(Schema.NullOr(line(100))),
        multiSelect: Schema.optionalKey(Schema.Boolean),
        options,
      }),
    ).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
      Schema.makeFilter((values) => new Set(values.map(({ id }) => id)).size === values.length),
    ),
  }).check(
    Schema.makeFilter((value) =>
      validDeskNativeRequestId(value.responseCapability, value.nativeRequestId),
    ),
  ),
  Schema.Struct({
    ...Reservation,
    ...Origin,
    cardKind: Schema.Literal("relayed_question"),
    question: prose(500),
    allowedOptionIds: Schema.Array(line(128)),
    options,
  }).check(
    Schema.makeFilter(
      (value) =>
        value.allowedOptionIds.length === value.options.length &&
        value.options.every(({ id }, index) => value.allowedOptionIds[index] === id),
    ),
  ),
  Schema.Struct({
    ...Reservation,
    cardKind: Schema.Literal("secret_request"),
    consumerThreadId: ThreadId,
    label: line(200),
    reasonSha256: Hex64,
    delivery: Schema.Literals(["secretRef", "file"]),
    fields: Schema.Array(
      Schema.Struct({
        id: MessageId,
        label: line(200),
        required: Schema.optionalKey(Schema.Boolean),
        hint: Schema.optionalKey(Schema.NullOr(line(1000))),
      }),
    ).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
      Schema.makeFilter((values) => new Set(values.map(({ id }) => id)).size === values.length),
    ),
  }),
]);
export type DeskReservation = typeof DeskReservation.Type;

export const DeskIssueReservationGrant = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("create"),
    reservationId: HandoffKey,
    invocationId: MessageId,
    callerThreadId: ThreadId,
    callerRole: Schema.Literals(["pm", "server"]),
    envelopeSha256: Hex64,
    reservation: DeskReservation,
  }),
  Schema.Struct({
    operation: Schema.Literal("lookup"),
    reservationId: HandoffKey,
    callerThreadId: ThreadId,
    callerRole: Schema.Literals(["pm", "desk"]),
  }),
]);
export type DeskIssueReservationGrant = typeof DeskIssueReservationGrant.Type;

export const DeskReservationGrant = Schema.Struct({
  grantId: Schema.String,
  reservationId: HandoffKey,
  invocationId: MessageId,
  operation: Schema.Literals(["create", "lookup"]),
  deskGeneration: PositiveGeneration,
  grantExpiresAt: Timestamp,
  credential: Schema.String,
});
export type DeskReservationGrant = typeof DeskReservationGrant.Type;

export const DeskRelayMethods = {
  getFence: "deskRelay.getFence",
  bootstrapFence: "deskRelay.bootstrapFence",
  advanceGeneration: "deskRelay.advanceGeneration",
  issueReservationGrant: "deskRelay.issueReservationGrant",
} as const;

export const DeskReadFence = Schema.Struct({});
export const DeskReadFenceResult = Schema.Struct({
  fence: DeskFenceRow,
  serverInstanceId: Schema.String,
});

export const DeskRelayCardKind = Schema.Literals([
  "user_input",
  "relayed_question",
  "secret_request",
  "approval",
]);
export type DeskRelayCardKind = typeof DeskRelayCardKind.Type;

export const DeskRelayState = Schema.Literals([
  "reserved",
  "attached_to_desk",
  "needs_resurface",
  "answer_committed",
  "dispatched",
  "uncertain",
  "delivery_failed",
  "rollback_draining",
  "cancelled_for_option_a",
  "option_a_active",
  "acknowledged",
  "declined",
  "expired",
  "cancelled",
  "orphaned",
]);
export type DeskRelayState = typeof DeskRelayState.Type;

export const DeskRelayAnswerDeliveryMode = Schema.Literals([
  "live",
  "message",
  "relayed_question",
  "secret_handoff",
]);
export type DeskRelayAnswerDeliveryMode = typeof DeskRelayAnswerDeliveryMode.Type;

export const DeskRelayPrompt = Schema.Union([
  Schema.Struct({
    cardKind: Schema.Literal("relayed_question"),
    question: prose(500),
    allowedOptionIds: Schema.Array(line(128)),
    options,
  }),
  Schema.Struct({
    cardKind: Schema.Literal("user_input"),
    driver: DeskNativeDriver,
    responseCapability: DeskNativeResponseMode,
    questions: Schema.Array(
      Schema.Struct({
        id: line(128),
        question: prose(500),
        header: Schema.optionalKey(Schema.NullOr(line(100))),
        multiSelect: Schema.optionalKey(Schema.Boolean),
        options,
      }),
    ).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
      Schema.makeFilter((values) => new Set(values.map(({ id }) => id)).size === values.length),
    ),
  }),
]);
export type DeskRelayPrompt = typeof DeskRelayPrompt.Type;

export const DeskRelayEntry = Schema.Struct({
  handoffKey: HandoffKey,
  projectId: ProjectId,
  itemId: ItemId,
  pmThreadId: ThreadId,
  cardKind: DeskRelayCardKind,
  originId: MessageId,
  originRevision: PositiveGeneration,
  answerDeliveryMode: Schema.NullOr(DeskRelayAnswerDeliveryMode),
  deskThreadId: ThreadId,
  deskGeneration: PositiveGeneration,
  deskSurfaceGeneration: Generation,
  state: DeskRelayState,
  fallbackDeadlineAtMs: NonNegativeInt,
  clientAckedAt: Schema.NullOr(Timestamp),
  answerCommandId: Schema.NullOr(CommandId),
  answerDigest: Schema.NullOr(Hex64),
  cancelReason: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Timestamp),
  updatedAt: Timestamp,
  prompt: Schema.NullOr(DeskRelayPrompt),
});
export type DeskRelayEntry = typeof DeskRelayEntry.Type;

export const DeskRelayListInput = Schema.Struct({
  deskThreadId: Schema.optionalKey(ThreadId),
  pmThreadId: Schema.optionalKey(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
  includeTerminal: Schema.optionalKey(Schema.Boolean),
});
export type DeskRelayListInput = typeof DeskRelayListInput.Type;

export const DeskRelayListResult = Schema.Struct({
  relays: Schema.Array(DeskRelayEntry),
});
export type DeskRelayListResult = typeof DeskRelayListResult.Type;

export const DeskRelayAckDisplayedInput = Schema.Struct({
  handoffKey: HandoffKey,
  deskThreadId: ThreadId,
  deskSurfaceGeneration: Generation,
});
export type DeskRelayAckDisplayedInput = typeof DeskRelayAckDisplayedInput.Type;

export const DeskRelayAckDisplayedResult = Schema.Struct({
  relay: DeskRelayEntry,
  alreadyAcked: Schema.Boolean,
});
export type DeskRelayAckDisplayedResult = typeof DeskRelayAckDisplayedResult.Type;

export const DeskRelayAnswerPayload = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("relayed_question"),
    optionId: line(128),
    note: Schema.optionalKey(Schema.NullOr(prose(2000))),
  }),
  Schema.Struct({
    kind: Schema.Literal("user_input"),
    answers: Schema.Record(
      line(128),
      Schema.Struct({
        selectedOptionIds: Schema.Array(line(128)).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(20),
          Schema.makeFilter((values) => new Set(values).size === values.length),
        ),
        note: Schema.optionalKey(Schema.NullOr(prose(2000))),
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("decline"),
    reason: Schema.optionalKey(Schema.NullOr(prose(500))),
  }),
]);
export type DeskRelayAnswerPayload = typeof DeskRelayAnswerPayload.Type;

export const DeskRelayAnswerInput = Schema.Struct({
  handoffKey: HandoffKey,
  commandId: CommandId,
  deskThreadId: ThreadId,
  deskGeneration: PositiveGeneration,
  originRevision: PositiveGeneration,
  answer: DeskRelayAnswerPayload,
});
export type DeskRelayAnswerInput = typeof DeskRelayAnswerInput.Type;

export const DeskRelayAnswerResult = Schema.Struct({
  relay: DeskRelayEntry,
  replayed: Schema.Boolean,
});
export type DeskRelayAnswerResult = typeof DeskRelayAnswerResult.Type;

export const DeskRelaySubscribeInput = Schema.Struct({
  deskThreadId: Schema.optionalKey(ThreadId),
  includeTerminal: Schema.optionalKey(Schema.Boolean),
  replayCurrent: Schema.optionalKey(Schema.Boolean),
});
export type DeskRelaySubscribeInput = typeof DeskRelaySubscribeInput.Type;

export const DeskRelayUpdatedEvent = Schema.Struct({
  type: Schema.Literal("desk-relay.updated"),
  sequence: NonNegativeInt,
  relay: DeskRelayEntry,
});
export type DeskRelayUpdatedEvent = typeof DeskRelayUpdatedEvent.Type;

const DESK_RELAY_ERROR_MESSAGES = {
  human_caller_required: "Only a verified human user session can perform this Desk relay action.",
  relay_not_found: "This Desk relay no longer exists.",
  invalid_relay_state: "This Desk relay is not in a valid state for that action.",
  already_answered: "This Desk relay was already answered.",
  idempotency_conflict: "That command ID was already used with different Desk relay input.",
  invalid_answer: "That answer does not match the options offered for this Desk relay.",
  unsupported_card_kind: "This Desk relay card kind is not supported by this endpoint.",
  desk_fence_unavailable: "The Desk generation fence is not available.",
  desk_intake_refused: "Desk intake refused this operation.",
  desk_generation_mismatch: "This Desk relay no longer matches the active Desk thread.",
  retired_desk_thread: "This Desk thread has been retired.",
  desk_surface_generation_mismatch: "This Desk card surface generation is out of date.",
  origin_revision_mismatch: "This Desk relay has moved to a newer origin revision.",
  expired: "This Desk relay has expired.",
  pm_archived: "The owning PM thread or project is no longer active.",
  stale_owner_generation: "The owning PM generation for this Desk relay is out of date.",
  desk_opt_in_disabled: "Desk card relay is disabled for this project or card kind.",
  reservation_grant_denied: "The Desk reservation grant was denied.",
  handoff_key_conflict: "A Desk relay already exists for that handoff key or origin.",
  storage_error: "Desk relay storage is unavailable.",
} as const;

export const DeskRelayErrorCode = Schema.Literals(
  Object.keys(DESK_RELAY_ERROR_MESSAGES) as Array<keyof typeof DESK_RELAY_ERROR_MESSAGES>,
);
export type DeskRelayErrorCode = typeof DeskRelayErrorCode.Type;

export class DeskRelayRpcError extends Schema.TaggedError<DeskRelayRpcError>()(
  "DeskRelayRpcError",
  {
    code: DeskRelayErrorCode,
  },
) {
  override get message(): string {
    return DESK_RELAY_ERROR_MESSAGES[this.code];
  }
}
