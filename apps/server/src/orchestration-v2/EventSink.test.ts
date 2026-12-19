import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  SwitchApplyInput,
  SwitchWriterId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as SwitchFence from "./SwitchFence.ts";

const layerProjectionStore = ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest));
const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      layerProjectionStore,
      SwitchFence.layer.pipe(Layer.provide(layerProjectionStore)),
      EffectOutbox.layer,
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Source",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
}

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const source = makeThread(sourceId, now);
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

const planSwitch = Effect.fn("EventSink.test.planSwitch")(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const fence = yield* SwitchFence.SwitchFence;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:transaction");
  const thread = makeThread(threadId, now);
  yield* sink.write({
    events: [
      {
        id: EventId.make("switch-source"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  for (const writerId of SwitchWriterId.literals)
    yield* fence.recordAck({ writerId, generation: 0 });
  const target = { ...thread.modelSelection, model: "new-model" };
  const request = {
    requestId: "transaction",
    threadId,
    expected: thread.modelSelection,
    generation: 0,
    target,
  };
  const commandId = CommandId.make("switch:transaction");
  const planned = {
    commandId,
    threadId,
    commandType: "thread.switch.fenced",
    acceptedAt: now,
    switchFence: { request, probeBackgroundWork: () => Effect.succeed(false) },
    events: [
      {
        id: EventId.make("transaction:switched"),
        type: "thread.provider-switched" as const,
        threadId,
        occurredAt: now,
        payload: { ...thread, modelSelection: target },
      },
    ],
    effects: [
      {
        id: "effect:switch:transaction:detach",
        commandId,
        threadId,
        request: {
          type: "provider-session.detach" as const,
          providerSessionId: ProviderSessionId.make("old-session"),
        },
      },
    ],
  };
  return { sink, fence, now, thread, planned, request };
});

const commitRaceReasons = [
  "request_pending",
  "generation_mismatch",
  "source_mismatch",
  "run_active",
] as const;

it.effect.each(commitRaceReasons)(
  "I8: the fenced switch commit rejects %s when it is introduced after planning",
  (reason) =>
    Effect.gen(function* () {
      const { sink, fence, now, planned, request, thread } = yield* planSwitch();
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      if (reason === "request_pending") {
        yield* sink.write({
          events: [
            {
              id: EventId.make("pending-before-commit"),
              type: "runtime-request.updated",
              threadId: thread.id,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make("request:before-commit"),
                nodeId: NodeId.make("node:before-commit"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
      } else if (reason === "source_mismatch") {
        yield* sink.write({
          events: [
            {
              id: EventId.make("source-changed-before-commit"),
              type: "thread.provider-switched",
              threadId: thread.id,
              occurredAt: now,
              payload: { ...thread, modelSelection: { ...thread.modelSelection, model: "other" } },
            },
          ],
        });
      } else if (reason === "run_active") {
        const runId = RunId.make("run:before-commit");
        yield* sink.write({
          events: [
            {
              id: EventId.make("run-started-before-commit"),
              type: "run.created",
              threadId: thread.id,
              runId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId: thread.id,
                ordinal: 1,
                providerInstanceId: thread.providerInstanceId,
                modelSelection: thread.modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("message:before-commit"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
      } else {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TRIGGER advance_before_switch_guard
          AFTER INSERT ON orchestration_command_receipts
          WHEN NEW.command_id = 'switch:transaction'
          BEGIN UPDATE orchestration_switch_fence SET generation = 1 WHERE id = 1; END
        `;
      }
      const current = yield* projections.getThread(thread.id);
      const sequence = yield* sink.latestSequence({ threadId: thread.id });
      const result = yield* sink.commitCommand(planned);
      assert.isFalse(result.committed);
      assert.equal(result.receipt.status, "rejected");
      assert.include(yield* fence.lookup(request), { state: "rejected", reason });
      assert.deepEqual(yield* projections.getThread(thread.id), current);
      assert.deepEqual(yield* outbox.listByCommandId(planned.commandId), []);
      assert.equal(yield* sink.latestSequence({ threadId: thread.id }), sequence);
    }).pipe(Effect.provide(layer)),
);

const decodeSwitchApply = Schema.decodeUnknownEffect(SwitchApplyInput);

it.effect(
  "rejects an ABA selection sequence race atomically inside EventSink commitCommand and bumps sequence on apply",
  () =>
    Effect.gen(function* () {
      const { sink, fence, now, thread } = yield* planSwitch();
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const readSelectionSequence = (threadId: ThreadId) =>
        sql<{ readonly selection_sequence: number }>`
          SELECT selection_sequence
          FROM orchestration_switch_thread_sequences
          WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.selection_sequence ?? 0));

      const initialSeq = yield* fence.readSelectionSequence(thread.id);
      assert.strictEqual(initialSeq, yield* readSelectionSequence(thread.id));
      assert.isAbove(initialSeq, 0);

      const initialWithEffort = {
        ...thread.modelSelection,
        options: [{ id: "reasoningEffort", value: "medium" as const }],
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("set-effort"),
            type: "thread.model-selection-updated",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, modelSelection: initialWithEffort },
          },
        ],
      });
      const plannedSeq = yield* readSelectionSequence(thread.id);
      assert.isAbove(plannedSeq, initialSeq);

      // Intervening away-and-back switch after planning leaves modelSelection identical but bumps seq.
      yield* sink.write({
        events: [
          {
            id: EventId.make("aba-away"),
            type: "thread.provider-switched",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, modelSelection: { ...thread.modelSelection, model: "other" } },
          },
          {
            id: EventId.make("aba-back"),
            type: "thread.provider-switched",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, modelSelection: initialWithEffort },
          },
        ],
      });
      const afterAbaSeq = yield* readSelectionSequence(thread.id);
      assert.isAbove(afterAbaSeq, plannedSeq);

      const target = {
        ...thread.modelSelection,
        model: "new-model",
        options: [{ id: "reasoningEffort", value: "high" as const }],
      };
      const staleRequest = yield* decodeSwitchApply({
        requestId: "aba-commit-race",
        threadId: thread.id,
        expected: initialWithEffort,
        expectedSelectionSequence: plannedSeq,
        generation: 0,
        target,
      });
      const staleCommandId = CommandId.make("switch:aba-commit-race");
      const staleCommit = yield* sink.commitCommand({
        commandId: staleCommandId,
        threadId: thread.id,
        commandType: "thread.switch.fenced",
        acceptedAt: now,
        switchFence: { request: staleRequest, probeBackgroundWork: () => Effect.succeed(false) },
        events: [
          {
            id: EventId.make("aba-commit-race:switched"),
            type: "thread.provider-switched",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, modelSelection: target },
          },
        ],
        effects: [
          {
            id: "effect:switch:aba-commit-race:detach",
            commandId: staleCommandId,
            threadId: thread.id,
            request: {
              type: "provider-session.detach",
              providerSessionId: ProviderSessionId.make("old-session"),
            },
          },
        ],
      });
      assert.isFalse(staleCommit.committed);
      assert.include(yield* fence.lookup(staleRequest), {
        state: "rejected",
        reason: "selection_sequence_mismatch",
      });
      assert.deepEqual((yield* projections.getThread(thread.id)).modelSelection, initialWithEffort);
      assert.deepEqual(yield* outbox.listByCommandId(staleCommandId), []);
      assert.strictEqual(yield* readSelectionSequence(thread.id), afterAbaSeq);

      // Options-only request without expectedSelectionSequence cannot slip past ABA at commit time.
      const optionsOnlyAbaRequest = {
        requestId: "options-only-aba-commit",
        threadId: thread.id,
        expected: initialWithEffort,
        generation: 0,
        target,
      };
      const optionsOnlyAbaCommit = yield* sink.commitCommand({
        commandId: CommandId.make("switch:options-only-aba-commit"),
        threadId: thread.id,
        commandType: "thread.switch.fenced",
        acceptedAt: now,
        switchFence: {
          request: optionsOnlyAbaRequest,
          probeBackgroundWork: () => Effect.succeed(false),
        },
        events: [
          {
            id: EventId.make("options-only-aba-commit:switched"),
            type: "thread.provider-switched",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, modelSelection: target },
          },
        ],
        effects: [],
      });
      assert.isFalse(optionsOnlyAbaCommit.committed);
      assert.include(yield* fence.lookup(optionsOnlyAbaRequest), {
        state: "rejected",
        reason: "selection_sequence_mismatch",
      });
      assert.deepEqual((yield* projections.getThread(thread.id)).modelSelection, initialWithEffort);
      assert.strictEqual(yield* readSelectionSequence(thread.id), afterAbaSeq);

      // Post-plan options mismatch with current sequence rejects atomically as source_mismatch.
      const optionsRaceTarget = { ...thread.modelSelection, model: "other-target" };
      const optionsRaceRequest = yield* decodeSwitchApply({
        requestId: "options-commit-race",
        threadId: thread.id,
        expected: {
          ...thread.modelSelection,
          options: [{ id: "reasoningEffort", value: "high" as const }],
        },
        expectedSelectionSequence: afterAbaSeq,
        generation: 0,
        target: optionsRaceTarget,
      });
      const optionsRaceCommit = yield* sink.commitCommand({
        commandId: CommandId.make("switch:options-commit-race"),
        threadId: thread.id,
        commandType: "thread.switch.fenced",
        acceptedAt: now,
        switchFence: {
          request: optionsRaceRequest,
          probeBackgroundWork: () => Effect.succeed(false),
        },
        events: [
          {
            id: EventId.make("options-commit-race:switched"),
            type: "thread.provider-switched",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, modelSelection: optionsRaceTarget },
          },
        ],
        effects: [],
      });
      assert.isFalse(optionsRaceCommit.committed);
      assert.include(yield* fence.lookup(optionsRaceRequest), {
        state: "rejected",
        reason: "source_mismatch",
      });
      assert.strictEqual(yield* readSelectionSequence(thread.id), afterAbaSeq);

      // Fresh sequence succeeds and updates orchestration_switch_thread_sequences in the same transaction.
      yield* sql`CREATE TABLE test_tx_observed_seq (seq INTEGER NOT NULL)`;
      yield* sql`
        CREATE TRIGGER observe_seq_on_switch_receipt
        AFTER INSERT ON orchestration_switch_receipts
        WHEN NEW.request_id = 'fresh-commit'
        BEGIN
          INSERT INTO test_tx_observed_seq (seq)
          SELECT selection_sequence FROM orchestration_switch_thread_sequences
          WHERE thread_id = NEW.thread_id;
        END
      `;
      const freshRequest = yield* decodeSwitchApply({
        requestId: "fresh-commit",
        threadId: thread.id,
        expected: initialWithEffort,
        expectedSelectionSequence: afterAbaSeq,
        generation: 0,
        target,
      });
      const freshCommit = yield* sink.commitCommand({
        commandId: CommandId.make("switch:fresh-commit"),
        threadId: thread.id,
        commandType: "thread.switch.fenced",
        acceptedAt: now,
        switchFence: { request: freshRequest, probeBackgroundWork: () => Effect.succeed(false) },
        events: [
          {
            id: EventId.make("fresh-commit:switched"),
            type: "thread.provider-switched",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, modelSelection: target },
          },
        ],
        effects: [],
      });
      assert.isTrue(freshCommit.committed);
      const receipt = yield* fence.lookup(freshRequest);
      assert.strictEqual(receipt.state, "applied");
      if (receipt.state === "applied") {
        assert.isDefined(receipt.selectionSequence);
        assert.isAbove(receipt.selectionSequence!, afterAbaSeq);
        assert.deepEqual(yield* sql`SELECT seq FROM test_tx_observed_seq`, [
          { seq: receipt.selectionSequence },
        ]);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  "launchThread",
  "rejected launchThread",
  "project mutation",
  "rejected project mutation",
] as const)(
  "rejects the reserved ID at the receipt boundary for %s and preserves the fenced switch",
  (entryPoint) =>
    Effect.gen(function* () {
      const { sink, fence, now, planned, request, thread } = yield* planSwitch();
      const sql = yield* SqlClient.SqlClient;
      const { commandId } = planned;
      yield* sql`
        CREATE TRIGGER prevent_non_fenced_test_receipt
        BEFORE INSERT ON orchestration_command_receipts
        WHEN NEW.command_id = 'switch:transaction' AND NEW.command_type <> 'thread.switch.fenced'
        BEGIN SELECT RAISE(ABORT, 'reserved ID reached receipt storage'); END
      `;
      const projectId = thread.projectId;
      let commit: Effect.Effect<unknown, EventSink.EventSinkV2Error>;
      switch (entryPoint) {
        case "launchThread":
          commit = sink.commitCommand({
            commandId,
            threadId: thread.id,
            commandType: "thread.create",
            acceptedAt: now,
            events: [],
            effects: [],
          });
          break;
        case "rejected launchThread":
          commit = sink.commitRejectedCommand({
            commandId,
            threadId: thread.id,
            commandType: "thread.create",
            rejectedAt: now,
            error: "Launch was rejected",
          });
          break;
        case "project mutation":
          commit = sink.commitProjectCommand({
            commandId,
            projectId,
            commandType: "project.delete",
            acceptedAt: now,
            event: {
              eventId: EventId.make("project-deleted"),
              aggregateKind: "project",
              aggregateId: projectId,
              type: "project.deleted",
              occurredAt: DateTime.formatIso(now),
              commandId,
              causationEventId: null,
              correlationId: commandId,
              metadata: {},
              payload: { projectId, deletedAt: DateTime.formatIso(now) },
            },
          });
          break;
        case "rejected project mutation":
          commit = sink.commitRejectedProjectCommand({
            commandId,
            projectId,
            commandType: "project.delete",
            rejectedAt: now,
            error: "Project mutation was rejected",
          });
          break;
      }
      assert.include(yield* commit.pipe(Effect.asVoid, Effect.flip), {
        _tag: "EventSinkReservedCommandIdError",
        commandId,
      });
      assert.isTrue((yield* sink.commitCommand(planned)).committed);
      assert.include(yield* fence.lookup(request), {
        state: "applied",
        requestId: request.requestId,
      });
    }).pipe(Effect.provide(layer)),
);

it.effect("I9: the receipt, projection and outbox commit together or roll back together", () =>
  Effect.gen(function* () {
    const { sink, fence, planned, request, thread } = yield* planSwitch();
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sequence = yield* sink.latestSequence({ threadId: thread.id });
    yield* sql`
      CREATE TRIGGER abort_switch_receipt BEFORE INSERT ON orchestration_switch_receipts
      BEGIN SELECT RAISE(ABORT, 'switch commit failed'); END
    `;
    yield* sink.commitCommand(planned).pipe(Effect.flip);
    assert.deepEqual(yield* fence.lookup(request), {
      state: "unknown",
      requestId: request.requestId,
    });
    assert.deepEqual(yield* projections.getThread(thread.id), thread);
    assert.deepEqual(yield* outbox.listByCommandId(planned.commandId), []);
    assert.equal(yield* sink.latestSequence({ threadId: thread.id }), sequence);
    yield* sql`DROP TRIGGER abort_switch_receipt`;

    const committed = yield* sink.commitCommand(planned);
    assert.isTrue(committed.committed);
    assert.equal(committed.receipt.status, "accepted");
    assert.lengthOf(committed.storedEvents, 1);
    const receipt = yield* fence.lookup(request);
    assert.include(receipt, { state: "applied", sequence: committed.receipt.resultSequence });
    assert.deepPropertyVal(receipt, "selection", request.target);
    assert.deepPropertyVal(receipt, "previous", thread.modelSelection);
    assert.deepEqual((yield* projections.getThread(thread.id)).modelSelection, request.target);
    assert.deepEqual(
      (yield* outbox.listByCommandId(planned.commandId)).map(({ request }) => request),
      [planned.effects[0]!.request],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingUserInputCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);

type RunEndEntry =
  | { readonly type: "run.updated"; readonly payload: OrchestrationV2Run }
  | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
  | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
  | { readonly type: "subagent.updated"; readonly payload: OrchestrationV2Subagent }
  | { readonly type: "runtime-request.updated"; readonly payload: OrchestrationV2RuntimeRequest };

/** One thread with a running run and its running root node, plus builders for that run's work. */
const runEndFixture = Effect.fn("EventSink.test.runEndFixture")(function* (name: string) {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const startedAt = yield* DateTime.now;
  const threadId = ThreadId.make(name);
  const thread = makeThread(threadId, startedAt);
  const runId = RunId.make(`run:${name}`);
  const rootNodeId = NodeId.make(`node:${name}:root`);
  let eventSeq = 0;
  const events = (
    entries: ReadonlyArray<RunEndEntry>,
    occurredAt: DateTime.Utc,
  ): Array<OrchestrationV2DomainEvent> =>
    entries.map((entry) => ({
      ...entry,
      id: EventId.make(`${name}:${++eventSeq}`),
      threadId,
      occurredAt,
    }));
  const run = (
    status: OrchestrationV2Run["status"],
    overrides: Partial<OrchestrationV2Run> = {},
  ): RunEndEntry => ({
    type: "run.updated",
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${name}`),
      rootNodeId,
      activeAttemptId: null,
      status,
      requestedAt: startedAt,
      startedAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  const node = (
    id: string,
    status: OrchestrationV2ExecutionNode["status"],
    overrides: Partial<OrchestrationV2ExecutionNode> = {},
  ): RunEndEntry => ({
    type: "node.updated",
    payload: {
      id: NodeId.make(`node:${name}:${id}`),
      threadId,
      runId,
      parentNodeId: rootNodeId,
      rootNodeId,
      kind: "tool_call",
      status,
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt,
      completedAt: null,
      ...overrides,
    },
  });
  const command = (
    id: string,
    status: OrchestrationV2TurnItem["status"],
    completedAt: DateTime.Utc | null = null,
  ): RunEndEntry => ({
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make(`item:${name}:${id}`),
      threadId,
      runId,
      nodeId: NodeId.make(`node:${name}:${id}`),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status,
      title: null,
      startedAt,
      completedAt,
      updatedAt: startedAt,
      type: "command_execution",
      input: "sleep 600",
    },
  });
  const subagent = (
    id: string,
    origin: OrchestrationV2Subagent["origin"],
    status: OrchestrationV2Subagent["status"],
  ): RunEndEntry => ({
    type: "subagent.updated",
    payload: {
      id: NodeId.make(`node:${name}:${id}`),
      threadId,
      runId,
      parentNodeId: rootNodeId,
      origin,
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "help",
      title: null,
      model: null,
      status,
      result: null,
      startedAt,
      completedAt: null,
      updatedAt: startedAt,
    },
  });
  const write = (...entries: ReadonlyArray<RunEndEntry>) =>
    Effect.flatMap(DateTime.now, (now) => sink.write({ events: events(entries, now) }));
  const nodes = projections
    .getThreadProjection(threadId)
    .pipe(
      Effect.map(
        (projection) =>
          new Map(projection.nodes.map((row) => [row.id.slice(`node:${name}:`.length), row])),
      ),
    );
  const statuses = Effect.map(nodes, (rows) =>
    Object.fromEntries([...rows].map(([id, row]) => [id, row.status])),
  );
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${name}:thread`),
        type: "thread.created",
        threadId,
        occurredAt: startedAt,
        payload: thread,
      },
    ],
  });
  yield* write(run("running"), node("root", "running", { kind: "root_turn", parentNodeId: null }));
  return { threadId, runId, sink, events, run, node, command, subagent, write, nodes, statuses };
});

it.effect.each([
  { runStatus: "failed", stopped: "interrupted" },
  { runStatus: "completed", stopped: "interrupted" },
  { runStatus: "interrupted", stopped: "interrupted" },
  { runStatus: "cancelled", stopped: "cancelled" },
  { runStatus: "rolled_back", stopped: "rolled_back" },
] as const)(
  "C-2 a run ending as $runStatus ends its live nodes honestly",
  ({ runStatus, stopped }) =>
    Effect.gen(function* () {
      const { run, node, command, write, nodes, statuses } = yield* runEndFixture("ends-nodes");
      const commandEndedAt = yield* DateTime.now;
      yield* write(
        node("pending", "pending"),
        node("running", "running"),
        node("waiting", "waiting"),
        // Its command reported an end, so the node takes that result instead of a guess.
        node("finished", "running"),
        command("finished", "completed", commandEndedAt),
      );
      yield* TestClock.adjust("1 minute");
      const endedAt = yield* DateTime.now;
      const stored = yield* write(run(runStatus, { completedAt: endedAt }));
      assert.deepEqual(yield* statuses, {
        root: runStatus,
        pending: stopped,
        running: stopped,
        waiting: stopped,
        finished: "completed",
      });
      const ended = yield* nodes;
      assert.deepEqual(ended.get("running")?.completedAt, endedAt);
      assert.deepEqual(ended.get("finished")?.completedAt, commandEndedAt);
      assert.lengthOf(
        stored.filter(({ event }) => event.type === "node.updated"),
        5,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("C-3 a run's end leaves nodes of other runs, live runs and other threads alone", () =>
  Effect.gen(function* () {
    const ending = yield* runEndFixture("ending");
    const other = yield* runEndFixture("other-thread");
    const liveRunId = RunId.make("run:ending:live");
    const recoveredRunId = RunId.make("run:ending:earlier");
    yield* ending.write(
      ending.node("mine", "running"),
      ending.run("running", { id: liveRunId, ordinal: 2, rootNodeId: null }),
      ending.node("live-run", "running", { runId: liveRunId, parentNodeId: null }),
      ending.node("runless", "running", { runId: null, parentNodeId: null }),
      // Left by an earlier run whose row this thread does not hold.
      ending.node("other-run", "running", { runId: recoveredRunId, parentNodeId: null }),
    );
    // Another thread's node can name this run, as a native child's does.
    yield* other.write(other.node("foreign", "running", { runId: ending.runId }));
    const untouched = yield* other.nodes;
    yield* ending.write(ending.run("failed"));
    assert.deepEqual(yield* ending.statuses, {
      root: "failed",
      mine: "interrupted",
      "live-run": "running",
      runless: "running",
      "other-run": "running",
    });
    assert.deepEqual(yield* other.nodes, untouched);
  }).pipe(Effect.provide(layer)),
);

it.effect("C-4 background and child work that outlives the run stays live until it ends", () =>
  Effect.gen(function* () {
    const { run, node, command, subagent, write, nodes, statuses } =
      yield* runEndFixture("outlives");
    const request = (status: OrchestrationV2RuntimeRequest["status"]): RunEndEntry => ({
      type: "runtime-request.updated",
      payload: {
        id: RuntimeRequestId.make("request:outlives"),
        nodeId: NodeId.make("node:outlives:question"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status,
        responseCapability: { type: "message" },
        createdAt: DateTime.makeUnsafe(0),
        resolvedAt: null,
      },
    });
    const inNative = { parentNodeId: NodeId.make("node:outlives:native") };
    yield* write(
      node("background", "running"),
      command("background", "running"),
      node("native", "running", { kind: "subagent" }),
      subagent("native", "provider_native", "running"),
      node("native-tool", "running", inNative),
      node("delegated", "waiting", { kind: "subagent" }),
      subagent("delegated", "app_owned", "waiting"),
      node("question", "waiting", { kind: "user_input_request" }),
      request("pending"),
      node("stale", "running"),
    );
    yield* write(run("completed"));
    const outliving = {
      root: "completed",
      background: "running",
      native: "running",
      "native-tool": "running",
      delegated: "waiting",
      question: "waiting",
      stale: "interrupted",
    } as const;
    assert.deepEqual(yield* statuses, outliving);

    // Work whose own end arrives without a node update still ends its node, and only its node.
    yield* TestClock.adjust("1 minute");
    const commandEndedAt = yield* DateTime.now;
    yield* write(command("background", "failed", commandEndedAt));
    assert.deepEqual(yield* statuses, { ...outliving, background: "failed" });
    assert.deepEqual((yield* nodes).get("background")?.completedAt, commandEndedAt);
    yield* write(subagent("native", "provider_native", "completed"));
    yield* write(request("cancelled"));
    assert.deepEqual(yield* statuses, {
      ...outliving,
      background: "failed",
      native: "completed",
      "native-tool": "interrupted",
      question: "interrupted",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("C-5 ended nodes keep their status and time when a run's end is written again", () =>
  Effect.gen(function* () {
    const { run, node, write, nodes } = yield* runEndFixture("already-ended");
    const toolEndedAt = yield* DateTime.now;
    yield* write(
      node("done", "completed", { completedAt: toolEndedAt }),
      node("broke", "failed", { completedAt: toolEndedAt }),
      node("live", "running"),
    );
    yield* TestClock.adjust("1 minute");
    yield* write(run("failed"));
    const afterFirst = yield* nodes;
    assert.deepEqual(afterFirst.get("done")?.completedAt, toolEndedAt);
    assert.equal(afterFirst.get("done")?.status, "completed");
    assert.equal(afterFirst.get("broke")?.status, "failed");
    assert.equal(afterFirst.get("live")?.status, "interrupted");

    yield* TestClock.adjust("1 minute");
    const repeated = yield* write(run("failed"));
    assert.deepEqual(
      repeated.map(({ event }) => event.type),
      ["run.updated"],
    );
    assert.deepEqual(yield* nodes, afterFirst);
  }).pipe(Effect.provide(layer)),
);

it.effect("C-6 a late live update cannot revive an ended node of an ended run", () =>
  Effect.gen(function* () {
    const { run, node, write, statuses } = yield* runEndFixture("late-update");
    const liveRoot = node("root", "pending", { kind: "root_turn", parentNodeId: null });
    yield* write(node("tool", "running"), node("early", "completed"));
    // A node that ended inside a live run can still change.
    yield* write(node("early", "running"));
    assert.equal((yield* statuses).early, "running");
    yield* write(run("failed"));
    for (const status of ["pending", "running", "waiting"] as const) {
      assert.deepEqual(yield* write(node("tool", status)), []);
    }
    assert.deepEqual(yield* statuses, {
      root: "failed",
      tool: "interrupted",
      early: "interrupted",
    });
    // A preparation retry reopens the run, and its root node, in one write.
    yield* write(liveRoot, run("preparing"));
    assert.equal((yield* statuses).root, "pending");
  }).pipe(Effect.provide(layer)),
);

it.effect("C-7 a run cannot end in storage without its nodes ending too", () =>
  Effect.gen(function* () {
    const { threadId, sink, run, node, write, statuses } = yield* runEndFixture("one-transaction");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* write(node("tool", "running"));
    const sequence = yield* sink.latestSequence({ threadId });
    // Fails the write after the run row changed and before its node does, as a crash there would.
    yield* sql`
      CREATE TRIGGER crash_before_node_end BEFORE UPDATE ON orchestration_v2_projection_nodes
      BEGIN SELECT RAISE(ABORT, 'crashed'); END
    `;
    yield* write(run("failed")).pipe(Effect.flip);
    yield* sql`DROP TRIGGER crash_before_node_end`;
    assert.equal((yield* projections.getThreadProjection(threadId)).runs[0]?.status, "running");
    assert.deepEqual(yield* statuses, { root: "running", tool: "running" });
    assert.equal(yield* sink.latestSequence({ threadId }), sequence);

    yield* write(run("failed"));
    assert.deepEqual(yield* statuses, { root: "failed", tool: "interrupted" });
  }).pipe(Effect.provide(layer)),
);
