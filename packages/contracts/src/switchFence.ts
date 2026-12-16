import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelection, ProviderOptionSelections } from "./model.ts";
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

const SwitchExpectedOptions = Schema.NullOr(ProviderOptionSelections).pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (value) => Effect.succeed(value ?? []),
      encode: (value) => Effect.succeed(value),
    }),
  ),
);

const SwitchExpectedSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(SwitchExpectedOptions),
});

export const SwitchApplyInput = Schema.Struct({
  requestId: SwitchRequestId,
  threadId: ThreadId,
  expected: SwitchExpectedSelection,
  expectedSelectionSequence: Schema.optionalKey(NonNegativeInt),
  generation: SwitchGeneration,
  target: ModelSelection,
}).check(
  Schema.makeFilter(
    (input) =>
      input.expected.options === undefined || input.expectedSelectionSequence !== undefined,
    { expected: "expectedSelectionSequence whenever expected.options is provided" },
  ),
);
export type SwitchApplyInput = typeof SwitchApplyInput.Type;

export const SwitchRejectionReason = Schema.Literals([
  "generation_mismatch",
  "writer_ack_missing",
  "source_mismatch",
  "selection_sequence_mismatch",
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
    selectionSequence: Schema.optionalKey(NonNegativeInt),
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

// Known T3 options where off/default is semantically identical to omitted across web, mobile, and CLI.
// Exclude options like ultracode where omission can enable the feature (legacy effort or catalog default).
const DEFAULT_OMITTED_OPTION_VALUES: ReadonlyMap<string, string | boolean> = new Map<
  string,
  string | boolean
>([
  ["fastMode", false],
  ["variant", "t3:default"],
]);

function canonicalizeSwitchSelection(selection: {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
}) {
  const trimmed: Array<ProviderOptionSelection> = [];
  const idCounts = new Map<string, number>();
  for (const option of selection.options ?? []) {
    const id = option.id.trim();
    const value = typeof option.value === "string" ? option.value.trim() : option.value;
    if (id.length === 0 || (typeof value === "string" && value.length === 0)) continue;
    trimmed.push({ id, value });
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }
  const options = trimmed.filter(
    (option) =>
      (idCounts.get(option.id) ?? 0) > 1 ||
      DEFAULT_OMITTED_OPTION_VALUES.get(option.id) !== option.value,
  );
  options.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return {
    instanceId: selection.instanceId,
    model: selection.model.trim(),
    options,
  };
}

export function canonicalSwitchSelectionsEqual(
  left: Parameters<typeof canonicalizeSwitchSelection>[0],
  right: Parameters<typeof canonicalizeSwitchSelection>[0],
): boolean {
  const a = canonicalizeSwitchSelection(left);
  const b = canonicalizeSwitchSelection(right);
  return (
    a.instanceId === b.instanceId &&
    a.model === b.model &&
    a.options.length === b.options.length &&
    a.options.every(
      (option, index) =>
        option.id === b.options[index]?.id && option.value === b.options[index]?.value,
    )
  );
}

export function usesFullSelectionFence(input: SwitchApplyInput): boolean {
  return input.expected.options !== undefined || input.expectedSelectionSequence !== undefined;
}
