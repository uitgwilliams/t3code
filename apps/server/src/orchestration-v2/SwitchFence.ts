import {
  canonicalSwitchSelectionsEqual,
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
  type SwitchAckRecordInput,
  SwitchApplyInput,
  type SwitchGenerationAdvanceInput,
  SwitchGenerationMismatch,
  type SwitchGenerationState,
  SwitchReceipt,
  type SwitchReceiptLookupInput,
  SwitchRequestConflictError,
  type SwitchRejectionReason,
  SwitchWriterId,
  type ThreadId,
  usesFullSelectionFence,
} from "@t3tools/contracts";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isActiveRun } from "./CommandPolicy.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export const SWITCH_COMMAND_ID_PREFIX = "switch:";

export class SwitchFenceStorageError extends Schema.TaggedError<SwitchFenceStorageError>()(
  "SwitchFenceStorageError",
  { cause: Schema.Defect() },
) {}

export type StoredSwitchReceipt = Exclude<SwitchReceipt, { readonly state: "unknown" }>;

export type BackgroundWorkProbe = (
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "providerSessions">,
) => Effect.Effect<boolean>;

export interface Rejection {
  readonly reason: SwitchRejectionReason;
  readonly detail?: string;
}

type FenceCheck =
  | { readonly generation: number; readonly thread: OrchestrationV2AppThread }
  | ({ readonly generation: number } & Rejection);

export class SwitchFence extends Context.Service<
  SwitchFence,
  {
    readonly read: () => Effect.Effect<SwitchGenerationState, SwitchFenceStorageError>;
    readonly advance: (
      input: typeof SwitchGenerationAdvanceInput.Type,
    ) => Effect.Effect<SwitchGenerationState, SwitchGenerationMismatch | SwitchFenceStorageError>;
    readonly recordAck: (
      input: typeof SwitchAckRecordInput.Type,
    ) => Effect.Effect<SwitchGenerationState, SwitchGenerationMismatch | SwitchFenceStorageError>;
    readonly lookup: (
      input: typeof SwitchReceiptLookupInput.Type,
    ) => Effect.Effect<SwitchReceipt, SwitchFenceStorageError>;
    readonly readSelectionSequence: (
      threadId: ThreadId,
    ) => Effect.Effect<number, SwitchFenceStorageError>;
    readonly recordSelectionSequence: (
      threadId: ThreadId,
      sequence: number,
    ) => Effect.Effect<number, SwitchFenceStorageError>;
    readonly matchReceipt: (
      input: SwitchApplyInput,
    ) => Effect.Effect<
      StoredSwitchReceipt | null,
      SwitchRequestConflictError | SwitchFenceStorageError
    >;
    readonly check: (
      input: SwitchApplyInput,
      probeBackgroundWork: BackgroundWorkProbe,
    ) => Effect.Effect<FenceCheck, SwitchFenceStorageError>;
    readonly record: (
      input: SwitchApplyInput,
      receipt: StoredSwitchReceipt,
    ) => Effect.Effect<void, SwitchFenceStorageError>;
  }
>()("t3/orchestration-v2/SwitchFence") {}

const payloadJson = Schema.fromJsonString(Schema.Struct(SwitchApplyInput.fields));
const encodePayload = Schema.encodeEffect(payloadJson);
const decodePayload = Schema.decodeEffect(payloadJson);
const receiptJson = Schema.fromJsonString(SwitchReceipt);
const encodeReceipt = Schema.encodeEffect(receiptJson);
const decodeReceipt = Schema.decodeEffect(receiptJson);

function sameSwitchRequest(left: SwitchApplyInput, right: SwitchApplyInput): boolean {
  if (
    left.requestId !== right.requestId ||
    left.threadId !== right.threadId ||
    left.generation !== right.generation ||
    left.expectedSelectionSequence !== right.expectedSelectionSequence ||
    usesFullSelectionFence(left) !== usesFullSelectionFence(right)
  ) {
    return false;
  }
  const expectedMatches = usesFullSelectionFence(left)
    ? canonicalSwitchSelectionsEqual(left.expected, right.expected)
    : left.expected.instanceId === right.expected.instanceId &&
      left.expected.model === right.expected.model;
  return expectedMatches && canonicalSwitchSelectionsEqual(left.target, right.target);
}

const storageError = (cause: unknown) => new SwitchFenceStorageError({ cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const read = Effect.fn("SwitchFence.read")(function* (): Effect.fn.Return<
    SwitchGenerationState,
    SwitchFenceStorageError
  > {
    const rows = yield* sql<{
      readonly generation: number;
      readonly writer_id: string | null;
      readonly acked_at: string | null;
    }>`
      SELECT fence.generation, ack.writer_id, ack.acked_at
      FROM orchestration_switch_fence AS fence
      LEFT JOIN orchestration_switch_writer_acks AS ack ON ack.generation = fence.generation
      WHERE fence.id = 1
    `.pipe(Effect.mapError(storageError));
    const state = rows[0];
    if (state === undefined || !Number.isSafeInteger(state.generation) || state.generation < 0) {
      return yield* storageError("The switch fence generation is missing or invalid.");
    }
    const acknowledgements = new Map(rows.map((row) => [row.writer_id, row.acked_at]));
    const writers = SwitchWriterId.literals.map((writerId) => ({
      writerId,
      ackedAt: acknowledgements.get(writerId) ?? null,
    }));
    return {
      generation: state.generation,
      writers,
      admitted: writers.every((writer) => writer.ackedAt !== null),
    };
  });

  const advance = Effect.fn("SwitchFence.advance")(
    function* ({ expected }: typeof SwitchGenerationAdvanceInput.Type) {
      const state = yield* read();
      if (expected !== state.generation)
        return yield* new SwitchGenerationMismatch({ current: state.generation });
      if (expected === Number.MAX_SAFE_INTEGER)
        return yield* storageError("The switch fence generation is exhausted.");
      yield* sql`UPDATE orchestration_switch_fence SET generation = generation + 1 WHERE id = 1`.pipe(
        Effect.mapError(storageError),
      );
      return yield* read();
    },
    (effect) =>
      sql
        .withTransaction(effect)
        .pipe(Effect.catchTags({ SqlError: (error) => Effect.fail(storageError(error)) })),
  );

  const recordAck = Effect.fn("SwitchFence.recordAck")(
    function* ({ writerId, generation }: typeof SwitchAckRecordInput.Type) {
      const state = yield* read();
      if (generation !== state.generation)
        return yield* new SwitchGenerationMismatch({ current: state.generation });
      const ackedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
      INSERT INTO orchestration_switch_writer_acks (writer_id, generation, acked_at)
      VALUES (${writerId}, ${generation}, ${ackedAt})
      ON CONFLICT (writer_id, generation) DO NOTHING
    `.pipe(Effect.mapError(storageError));
      return yield* read();
    },
    (effect) =>
      sql
        .withTransaction(effect)
        .pipe(Effect.catchTags({ SqlError: (error) => Effect.fail(storageError(error)) })),
  );

  const readReceipt = Effect.fn("SwitchFence.readReceipt")(function* (requestId: string) {
    const [row] = yield* sql<{ readonly payload_json: string; readonly receipt_json: string }>`
      SELECT payload_json, receipt_json FROM orchestration_switch_receipts WHERE request_id = ${requestId}
    `.pipe(Effect.mapError(storageError));
    if (row === undefined) return null;
    const receipt = yield* decodeReceipt(row.receipt_json).pipe(Effect.mapError(storageError));
    if (receipt.state === "unknown")
      return yield* storageError("A stored switch receipt cannot be unknown.");
    return { receipt, payload: row.payload_json };
  });

  const readSelectionSequence = Effect.fn("SwitchFence.readSelectionSequence")(function* (
    threadId: ThreadId,
  ) {
    const [row] = yield* sql<{ readonly selection_sequence: number }>`
      SELECT selection_sequence
      FROM orchestration_switch_thread_sequences
      WHERE thread_id = ${threadId}
    `;
    if (row !== undefined) return row.selection_sequence;
    const [eventRow] = yield* sql<{ readonly selection_sequence: number | null }>`
      SELECT MAX(sequence) AS selection_sequence
      FROM orchestration_events
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND stream_id = ${threadId}
        AND event_type IN (
          'thread.created',
          'thread.provider-switched',
          'thread.model-selection-updated'
        )
    `;
    return eventRow?.selection_sequence ?? 0;
  }, Effect.mapError(storageError));

  const recordSelectionSequence = Effect.fn("SwitchFence.recordSelectionSequence")(function* (
    threadId: ThreadId,
    sequence: number,
  ) {
    const [row] = yield* sql<{ readonly selection_sequence: number }>`
      INSERT INTO orchestration_switch_thread_sequences (thread_id, selection_sequence)
      VALUES (${threadId}, ${sequence})
      ON CONFLICT (thread_id) DO UPDATE SET
        selection_sequence = CASE
          WHEN excluded.selection_sequence > orchestration_switch_thread_sequences.selection_sequence
            THEN excluded.selection_sequence
          ELSE orchestration_switch_thread_sequences.selection_sequence + 1
        END
      RETURNING selection_sequence
    `.pipe(Effect.mapError(storageError));
    if (row === undefined) {
      return yield* storageError("The thread selection sequence did not commit.");
    }
    return row.selection_sequence;
  });

  return SwitchFence.of({
    read,
    advance,
    recordAck,
    lookup: Effect.fn("SwitchFence.lookup")(function* ({ requestId }) {
      const existing = yield* readReceipt(requestId);
      return existing?.receipt ?? { state: "unknown", requestId };
    }),
    readSelectionSequence,
    recordSelectionSequence,
    matchReceipt: Effect.fn("SwitchFence.matchReceipt")(function* (input) {
      const existing = yield* readReceipt(input.requestId);
      if (existing === null) return null;
      const stored = yield* decodePayload(existing.payload).pipe(Effect.mapError(storageError));
      if (!sameSwitchRequest(stored, input))
        return yield* new SwitchRequestConflictError({ requestId: input.requestId });
      return existing.receipt;
    }),
    check: Effect.fn("SwitchFence.check")(function* (input, probeBackgroundWork) {
      const { generation, admitted } = yield* read();
      if (input.generation !== generation) return { generation, reason: "generation_mismatch" };
      if (!admitted) return { generation, reason: "writer_ack_missing" };
      const fullSelection = usesFullSelectionFence(input);
      const sameTarget = fullSelection
        ? canonicalSwitchSelectionsEqual(input.expected, input.target)
        : input.target.instanceId === input.expected.instanceId &&
          input.target.model === input.expected.model;
      if (sameTarget) {
        return {
          generation,
          reason: "target_unavailable",
          detail: "target equals expected selection",
        };
      }
      const projection = yield* projections
        .getThreadRecords(
          input.threadId,
          [
            "runs",
            "runtimeRequests",
            "providerThreads",
            "providerSessions",
            "subagents",
            "turnItems",
          ],
          {
            runStatuses: ["preparing", "starting", "running", "waiting", "queued", "rolled_back"],
            runtimeRequestStatuses: ["pending"],
            omitSettledSubagents: true,
            turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
            turnItemStatuses: ["running", "pending", "waiting"],
          },
        )
        .pipe(
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
          Effect.mapError(storageError),
        );
      if (projection === null || projection.thread.deletedAt !== null) {
        return { generation, reason: "thread_not_found" };
      }
      const { thread, runs, runtimeRequests, providerThreads, subagents, turnItems } = projection;
      if (thread.archivedAt !== null) return { generation, reason: "thread_archived" };
      if (fullSelection) {
        if (input.expectedSelectionSequence === undefined) {
          return {
            generation,
            reason: "selection_sequence_mismatch",
            detail: "Full-selection switches require expectedSelectionSequence.",
          };
        }
        const currentSelectionSequence = yield* readSelectionSequence(input.threadId);
        if (currentSelectionSequence !== input.expectedSelectionSequence) {
          return { generation, reason: "selection_sequence_mismatch" };
        }
      }
      const sourceMatches = fullSelection
        ? thread.providerInstanceId === input.expected.instanceId &&
          canonicalSwitchSelectionsEqual(thread.modelSelection, input.expected)
        : thread.providerInstanceId === input.expected.instanceId &&
          thread.modelSelection.instanceId === input.expected.instanceId &&
          thread.modelSelection.model === input.expected.model;
      if (!sourceMatches) return { generation, reason: "source_mismatch" };
      if (runs.some(isActiveRun)) return { generation, reason: "run_active" };
      if (runs.some((run) => run.status === "queued")) return { generation, reason: "run_queued" };
      if (runtimeRequests.length > 0) return { generation, reason: "request_pending" };
      // Provider probes run inside the write transaction and must stay in memory.
      if (
        providerThreads.some((thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0) ||
        subagents.some((subagent) => isOrchestrationV2WorkActive(subagent.status)) ||
        pendingBackgroundTurnItems({ turnItems, runs }).length > 0 ||
        (yield* probeBackgroundWork(projection))
      )
        return { generation, reason: "background_work" };
      return { generation, thread };
    }),
    record: Effect.fn("SwitchFence.record")(function* (input, receipt) {
      const payload = yield* encodePayload(input);
      const json = yield* encodeReceipt(receipt);
      yield* sql`
          INSERT INTO orchestration_switch_receipts (request_id, thread_id, payload_json, receipt_json, decided_at)
          VALUES (${input.requestId}, ${input.threadId}, ${payload}, ${json}, ${receipt.decidedAt})
        `;
    }, Effect.mapError(storageError)),
  });
});

export const layer = Layer.effect(SwitchFence, make);
