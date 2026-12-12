import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const SwitchWriterId = Schema.Literals([
  "failover-supervisor",
  "switch-scripts",
  "router-guard",
  "desk-grant-issuer",
]);

export const SwitchGeneration = NonNegativeInt;
export const SwitchRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

export const SwitchGenerationState = Schema.Struct({
  generation: SwitchGeneration,
  writers: Schema.Array(
    Schema.Struct({
      writerId: SwitchWriterId,
      ackedAt: Schema.NullOr(IsoDateTime),
    }),
  ),
  admitted: Schema.Boolean,
});
export type SwitchGenerationState = typeof SwitchGenerationState.Type;

export const SwitchGenerationAdvanceInput = Schema.Struct({ expected: SwitchGeneration });

export const SwitchAckRecordInput = Schema.Struct({
  writerId: SwitchWriterId,
  generation: SwitchGeneration,
});

export const SwitchApplyInput = Schema.Struct({
  requestId: SwitchRequestId,
  threadId: ThreadId,
  expected: Schema.Struct({ instanceId: ProviderInstanceId, model: TrimmedNonEmptyString }),
  generation: SwitchGeneration,
  target: ModelSelection,
});
export type SwitchApplyInput = typeof SwitchApplyInput.Type;

export const SwitchRejectionReason = Schema.Literals([
  "generation_mismatch",
  "writer_ack_missing",
  "source_mismatch",
  "thread_not_found",
  "thread_archived",
  "run_active",
  "run_queued",
  "request_pending",
  "background_work",
  "target_unavailable",
  "internal",
]);
export type SwitchRejectionReason = typeof SwitchRejectionReason.Type;

export const SwitchReceipt = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("applied"),
    requestId: SwitchRequestId,
    threadId: ThreadId,
    previous: ModelSelection,
    selection: ModelSelection,
    generation: SwitchGeneration,
    sequence: NonNegativeInt,
    decidedAt: IsoDateTime,
  }),
  Schema.Struct({
    state: Schema.Literal("rejected"),
    requestId: SwitchRequestId,
    threadId: ThreadId,
    reason: SwitchRejectionReason,
    detail: Schema.String,
    generation: SwitchGeneration,
    decidedAt: IsoDateTime,
  }),
  Schema.Struct({ state: Schema.Literal("unknown"), requestId: SwitchRequestId }),
]);
export type SwitchReceipt = typeof SwitchReceipt.Type;

export const SwitchReceiptLookupInput = Schema.Struct({ requestId: SwitchRequestId });

export class SwitchGenerationMismatch extends Schema.TaggedError<SwitchGenerationMismatch>()(
  "SwitchGenerationMismatch",
  { current: SwitchGeneration },
) {}

export class SwitchRequestConflictError extends Schema.TaggedError<SwitchRequestConflictError>()(
  "SwitchRequestConflictError",
  { requestId: SwitchRequestId },
) {}

export const SWITCH_FENCE_WS_METHODS = {
  readGeneration: "orchestration.switch.generation.read",
  advanceGeneration: "orchestration.switch.generation.advance",
  recordAck: "orchestration.switch.ack.record",
  apply: "orchestration.switch.apply",
  lookupReceipt: "orchestration.switch.receipt.lookup",
} as const;
