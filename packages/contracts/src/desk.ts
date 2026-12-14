import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ProviderTurnId, RunId, ThreadId } from "./baseSchemas.ts";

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
