import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextTransferId,
  EventId,
  GitRefName,
  ScheduledTaskId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  RunAttemptId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Statement from "effect/sql/Statement";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  isOpenCodePrivateChildThread,
  OPENCODE_PRIVATE_COMMAND_PREFIX,
  OPENCODE_PRIVATE_SANDBOX_MODE,
  openCodePrivateTaskSha256,
  readOpenCodePrivateSwitch,
} from "../provider/OpenCodePrivateAdmission.ts";
import * as PrivateAdmissions from "../provider/OpenCodePrivateAdmissionStore.ts";
import { canonicalPrivateSelectionJson } from "../provider/OpenCodePrivateStartCheck.ts";
import { seedOpenCodeProject } from "../../testkit/OpenCodeProjectFixtures.ts";
import { layer as layerVcsProcess, VcsProcess } from "../vcs/VcsProcess.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { PrivateWorkspacePreparation } from "./UserInputProvenance.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  EffectOutbox.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const recoveryLayerWith = (settings: Parameters<typeof ServerSettings.layerTest>[0]) =>
  ProviderRuntimeRecovery.layer.pipe(
    Layer.provideMerge(
      EventSink.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            EventStore.layer,
            ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
            EffectOutbox.layer,
            IdAllocator.layer,
          ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        ),
      ),
    ),
    Layer.provide(ServerSettings.layerTest(settings)),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );
const layerRecoveryTest = recoveryLayerWith({});
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:recovery:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:recovery"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = overrides.ordinal ?? 1;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* projections.apply({
    id: EventId.make(`event:${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

it.effect.each(["startup", "shutdown"] as const)(
  "%s cancels queued buffered wakes and holds durable messages",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const bufferedThreads = [] as ThreadId[];
      const durableThreads = [] as ThreadId[];
      for (const kind of ["buffered", "user", "notification", "delegated"] as const) {
        const threadId = yield* createThread(`wake:${trigger}:${kind}`);
        const buffered = kind === "buffered";
        (buffered ? bufferedThreads : durableThreads).push(threadId);
        const messageId = MessageId.make(`message:${threadId}`);
        const runId = yield* createRun(threadId, "queued", {
          userMessageId: messageId,
          startedAt: null,
          queuePosition: 1,
        });
        yield* createRun(threadId, "completed", { ordinal: 2 });
        yield* projections.apply({
          id: EventId.make(`message:${threadId}`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Queued work",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: kind === "user" ? "user" : "agent",
            creationSource: buffered ? "provider" : "server",
            ...(kind === "user" || kind === "delegated"
              ? {}
              : {
                  notification: {
                    source: { kind: "background_task" as const },
                    outcome: "updated" as const,
                    summary: "Background activity updated",
                  },
                }),
            ...(kind === "delegated"
              ? { delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] } }
              : {}),
          },
        });
      }
      assert.deepEqual(
        new Set(yield* projections.getRecoveryThreadIds("runtime")),
        new Set([...bufferedThreads, ...durableThreads]),
      );
      const summary = yield* recovery.reconcile(trigger);
      assert.equal(summary.terminalizedRuns, 1);
      for (const threadId of bufferedThreads) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "cancelled");
        assert.isNotNull(projection.runs[0]?.completedAt);
        assert.isNull(projection.runs[0]?.queuePosition);
        assert.equal(projection.runs[1]?.status, "completed");
      }
      for (const threadId of durableThreads) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "queued");
        assert.isTrue(projection.runs[0]?.queueHeld);
      }
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect.each(["startup", "shutdown"] as const)(
  "stops a detached session and its orphaned active provider thread on %s",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const threadId = yield* createThread("detached-session", { settledAt: now });
      yield* createRun(threadId, "completed");
      const providerSessionId = ProviderSessionId.make("session:recovery:detached");
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:attached"),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:detached"),
        type: "provider-session.detached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now, reason: "Thread settled." },
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:recovery:detached");
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          appThreadId: threadId,
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), [threadId]);

      yield* TestClock.adjust("60 days");
      const summary = yield* recovery.reconcile(trigger);

      assert.equal(summary.stoppedSessions, 1);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_projection_provider_sessions
      WHERE provider_session_id = ${providerSessionId}
    `;
      assert.deepEqual(rows, [{ status: "stopped" }]);
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(projection.providerThreads[0]?.status, "idle");
      assert.deepEqual(projection.providerThreads[0]?.updatedAt, DateTime.add(now, { days: 60 }));
      // Nothing ran, so the settled thread keeps its place in recency order.
      assert.deepEqual(projection.thread.updatedAt, now);
      assert.deepEqual(projection.updatedAt, now);
      assert.deepEqual((yield* projections.getThreadShell(threadId))?.updatedAt, now);
      const eventStore = yield* EventStore.EventStoreV2;
      const sequence = yield* eventStore.latestSequence();
      // A projection rebuilt from the log has to skip the same bumps.
      const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(
        stored.map(({ event }) => [event.type, event.cleanup]),
        [
          ["provider-thread.updated", true],
          ["provider-session.updated", true],
        ],
      );
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
      yield* recovery.reconcile(trigger);
      assert.equal(yield* eventStore.latestSequence(), sequence);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("selects unfinished recovery work without reading settled thread histories", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (let index = 0; index < 600; index += 1) {
      yield* createRun(yield* createThread(`settled-${index}`), "completed");
    }
    const queued = yield* createThread("queued");
    const archived = yield* createThread("archived", { archivedAt: now });
    const deleted = yield* createThread("deleted", { deletedAt: now });
    const blocked = yield* createThread("blocked");
    yield* createRun(queued, "completed");
    for (const threadId of [queued, archived, deleted, blocked]) {
      yield* createRun(threadId, "queued", threadId === queued ? { ordinal: 2 } : {});
    }
    yield* createRun(blocked, "waiting", { ordinal: 2 });
    const answersRuntimeRequestId = RuntimeRequestId.make("request:recovery:answered");
    const answered = yield* createThread("card-answer");
    yield* createRun(answered, "queued", { answersRuntimeRequestId });
    const heldAnswer = yield* createThread("card-answer-held");
    yield* createRun(heldAnswer, "queued", { answersRuntimeRequestId, queueHeld: true });
    const behindAnswer = yield* createThread("card-answer-behind");
    yield* createRun(behindAnswer, "queued", { answersRuntimeRequestId });
    yield* createRun(behindAnswer, "waiting", { ordinal: 2 });
    const prWakeMessageId = MessageId.make("message:pr-watch:recovery-head");
    const prWake = yield* createThread("pr-wake");
    yield* createRun(prWake, "queued", { userMessageId: prWakeMessageId });
    const heldPrWake = yield* createThread("pr-wake-held");
    yield* createRun(heldPrWake, "queued", { userMessageId: prWakeMessageId, queueHeld: true });
    const behindPrWake = yield* createThread("pr-wake-behind");
    yield* createRun(behindPrWake, "queued", { userMessageId: prWakeMessageId });
    yield* createRun(behindPrWake, "waiting", { ordinal: 2 });
    const archivedPrWake = yield* createThread("pr-wake-archived", { archivedAt: now });
    yield* createRun(archivedPrWake, "queued", { userMessageId: prWakeMessageId });
    const settledPrWake = yield* createThread("pr-wake-settled", {
      settledOverride: "settled",
      settledAt: now,
    });
    yield* createRun(settledPrWake, "queued", { userMessageId: prWakeMessageId });
    const deletedPrWake = yield* createThread("pr-wake-deleted", { deletedAt: now });
    yield* createRun(deletedPrWake, "queued", { userMessageId: prWakeMessageId });
    const background = yield* createThread("background");
    yield* createRun(background, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:background"),
      type: "turn-item.updated",
      threadId: background,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:background"),
        threadId: background,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        toolName: "background",
        input: null,
        output: null,
      },
    });
    const outboxOnly = yield* createThread("outbox-only");
    const unread = yield* createThread("unread-launch");
    const finishedRun = yield* createRun(unread, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:unread-launch"),
      type: "turn-item.updated",
      threadId: unread,
      runId: finishedRun,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:unread-launch"),
        threadId: unread,
        runId: finishedRun,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        type: "notification",
        source: { kind: "system", launchedThreadId: queued },
        outcome: "completed",
        summary: "Launched thread completed",
        status: "pending",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* outbox.enqueue([
      {
        id: "effect:recovery:outbox-only",
        commandId: CommandId.make("command:recovery:outbox-only"),
        threadId: outboxOnly,
        request: { type: "provider-turn.start", runId: RunId.make("run:outbox-only") },
      },
    ]);
    const requestOnly = yield* createThread("request-only");
    yield* projections.apply({
      id: EventId.make("event:recovery:request-only"),
      type: "runtime-request.updated",
      threadId: requestOnly,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:recovery:pending"),
        nodeId: NodeId.make("node:recovery:request"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Process stopped" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const delivery = yield* createThread("delivery", { archivedAt: now });
    yield* createRun(delivery, "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: MessageId.make("message:delivery"), taskIds: [] },
      },
    });

    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${ThreadId.make("thread:recovery:settled-599")}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${queued} AND ordinal = 1
    `;
    for (const [kind, expected, ...indexes] of [
      [
        "runtime",
        [
          archived,
          background,
          blocked,
          answered,
          behindAnswer,
          outboxOnly,
          prWake,
          archivedPrWake,
          behindPrWake,
          settledPrWake,
          queued,
          requestOnly,
        ],
        "nodes_live_idx",
        "runs_recovery_idx",
        "provider_threads_pending_tasks_idx",
        "subagents_settled_idx",
      ],
      [
        "queued-runs",
        [answered, heldAnswer, prWake, heldPrWake, settledPrWake, queued],
        "runs_recovery_idx",
      ],
      ["card-answers", [answered], "runs_recovery_idx"],
      ["pr-wakes", [prWake], "runs_recovery_idx"],
      ["restart-continuations", [], "turn_items_recovery_idx", "runs_recovery_idx"],
      ["unread-steers", [unread], "turn_items_active_run_idx"],
      ["delegated-completions", [delivery], "runs_delegated_delivery_idx"],
      [
        "subagent-results",
        [],
        "threads_subagent_result_idx",
        "runs_delegated_task_idx",
        "context_transfers_subagent_result_idx",
      ],
    ] as const) {
      const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const observe: Statement.Transformer = (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      };
      assert.deepEqual(
        yield* projections
          .getRecoveryThreadIds(kind)
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe)),
        expected,
      );
      const [query, params] = statements[0]!;
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      for (const index of indexes) {
        assert.isTrue(
          plan.some((row) => row.detail.includes(index)),
          `Expected ${kind} to use ${index}. Plan was ${JSON.stringify(plan)}`,
        );
      }
      if (kind === "pr-wakes") {
        assert.isFalse(
          plan.some(
            (row) =>
              row.detail.includes("turn_items") || row.detail.includes("orchestration_events"),
          ),
          `Expected pr-wakes not to scan turn_items or events. Plan was ${JSON.stringify(plan)}`,
        );
      }
    }
    const recoveryState = yield* projections.getRuntimeRecoveryProjection(queued);
    assert.deepEqual(
      recoveryState.runs.map((run) => run.id),
      [RunId.make(`run:${queued}:2`)],
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), [
      queued,
      ThreadId.make("thread:recovery:settled-599"),
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers terminal subagent results until their cross-thread transfer exists", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const parent = yield* createThread("subagent-parent");
    const children: Array<ThreadId> = [];
    for (const name of ["terminal", "archived", "deleted", "running", "held", "queued"]) {
      const child = yield* createThread(`subagent-${name}`, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
        forkedFrom: { type: "node", nodeId: NodeId.make(`node:${name}`) },
        archivedAt: name === "archived" ? now : null,
        deletedAt: name === "deleted" ? now : null,
      });
      yield* createRun(child, name === "running" ? "running" : "completed");
      if (name === "held" || name === "queued") {
        yield* createRun(child, "queued", {
          ordinal: 2,
          startedAt: null,
          ...(name === "held" ? { queueHeld: true } : {}),
        });
      }
      children.push(child);
    }
    const terminalChildren = new Set([children[0]!, children[1]!, children[4]!]);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      terminalChildren,
    );

    const completed = children[0]!;
    const transferId = ContextTransferId.make("transfer:recovery:subagent-result");
    yield* projections.apply({
      id: EventId.make("event:recovery:subagent-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: transferId,
        type: "subagent_result",
        sourceThreadId: completed,
        targetThreadId: parent,
        sourcePoint: { threadId: completed },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    const archivedChild = children[1];
    assert.isDefined(archivedChild);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([archivedChild, children[4]!]),
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`
      UPDATE orchestration_v2_projection_context_transfers SET payload_json = '{}'
      WHERE context_transfer_id = ${transferId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([parent, completed]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers only recorded follow-up results with SQLite projections", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const parent = yield* createThread("followup-parent");
    const child = yield* createThread("followup-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      forkedFrom: { type: "node", nodeId: NodeId.make("node:original") },
    });
    const originalRunId = yield* createRun(child, "completed");
    yield* projections.apply({
      id: EventId.make("event:original-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: ContextTransferId.make("transfer:original-result"),
        type: "subagent_result",
        sourceThreadId: child,
        targetThreadId: parent,
        sourcePoint: { threadId: child, runId: originalRunId },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    yield* createRun(child, "completed", { ordinal: 2 });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
    const taskId = NodeId.make("node:followup");
    yield* createRun(child, "completed", { ordinal: 3, delegatedTaskId: taskId });
    yield* createRun(child, "running", { ordinal: 4 });
    const task = {
      id: taskId,
      threadId: parent,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId,
      providerThreadId: null,
      childThreadId: child,
      nativeTaskRef: null,
      prompt: "Check the follow-up.",
      title: null,
      model: null,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* projections.apply({
      id: EventId.make("event:followup-task"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: task,
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), [child]);
    yield* projections.apply({
      id: EventId.make("event:followup-settled"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Follow-up result.", completedAt: now },
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("includes shared sessions and provider-owned background rosters in recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const first = yield* createThread("shared-first");
    const second = yield* createThread("shared-second", { archivedAt: now });
    const idleShared = [first, second];
    const sharedWork = yield* createThread("shared-work");
    const providerSessionId = ProviderSessionId.make("session:recovery:shared");
    for (const threadId of [...idleShared, sharedWork]) {
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:session`),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    yield* projections.apply({
      id: EventId.make("event:recovery:shared-work"),
      type: "provider-thread.updated",
      threadId: sharedWork,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:shared-work"),
        appThreadId: sharedWork,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native:shared-work", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "awaited", description: "Awaited subagent", kind: "subagent" },
        ],
      },
    });
    const roster = yield* createThread("roster");
    yield* projections.apply({
      id: EventId.make("event:recovery:roster"),
      type: "provider-thread.updated",
      threadId: roster,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:roster"),
        appThreadId: roster,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "background", description: "Still running", kind: "command" },
        ],
      },
    });
    const prepared = yield* createThread("prepared-continuation");
    const preparedSessionId = ProviderSessionId.make("session:recovery:prepared");
    const preparedProviderThreadId = ProviderThreadId.make("provider-thread:recovery:prepared");
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-session"),
      type: "provider-session.attached",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedSessionId,
        driver,
        providerInstanceId,
        status: "stopped",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-thread"),
      type: "provider-thread.updated",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedProviderThreadId,
        appThreadId: prepared,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: preparedSessionId,
        nativeThreadRef: { driver, nativeId: "native:prepared", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const preparedRunId = yield* createRun(prepared, "starting", {
      providerThreadId: preparedProviderThreadId,
      restartContinuationOfRunId: RunId.make("run:recovery:source"),
    });
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("restart-continuations")),
      new Set([sharedWork, prepared]),
    );
    // One idle bound thread stops the shared session; the rest have nothing to recover.
    const runtime = yield* projections.getRecoveryThreadIds("runtime");
    assert.deepEqual(
      new Set(runtime.filter((threadId) => !idleShared.includes(threadId))),
      new Set([sharedWork, roster, prepared]),
    );
    assert.equal(runtime.filter((threadId) => idleShared.includes(threadId)).length, 1);
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", { include: [] }),
      [],
    );
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", {
        exclude: ["project:recovery"],
      }),
      [],
    );
    assert.deepEqual(
      new Set(
        yield* projections.getRecoveryThreadIds("restart-continuations", {
          include: ["project:recovery"],
        }),
      ),
      new Set([sharedWork, prepared]),
    );
    const preparedState = yield* projections.getRuntimeRecoveryProjection(prepared);
    assert.deepEqual(
      preparedState.providerSessions.map((session) => session.id),
      [preparedSessionId],
    );
    assert.equal(restartContinuationRun(preparedState, yield* DateTime.now)?.id, preparedRunId);
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{}'
      WHERE provider_session_id = ${providerSessionId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([...idleShared, sharedWork]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds streaming recovery reads by candidate runs and preserves message ordering", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("streaming");
    const other = yield* createThread("streaming-other");
    const empty = yield* createThread("streaming-empty");
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT message.payload_json")) statements.push(compiled);
      return Effect.succeed(statement);
    };
    const expected: MessageId[] = [];
    const statuses = [
      "queued",
      "preparing",
      "starting",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "rolled_back",
      "failed",
      "cancelled",
    ] as const;
    for (const [index, status] of statuses.entries()) {
      const runId = yield* createRun(threadId, status, { ordinal: index + 1 });
      for (const suffix of ["b", "a", "settled", "wrong-thread"]) {
        const id = MessageId.make(`message:streaming:${index}:${suffix}`);
        const streaming = suffix !== "settled";
        const messageThread = suffix === "wrong-thread" ? other : threadId;
        const createdAt = DateTime.add(now, { seconds: -index });
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId: messageThread,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId: messageThread,
            runId,
            nodeId: null,
            role: "assistant",
            text: id,
            attachments: [],
            streaming,
            createdAt,
            updatedAt: now,
            createdBy: "agent",
            creationSource: "provider",
          },
        });
      }
      if (index < 5)
        expected.unshift(
          MessageId.make(`message:streaming:${index}:a`),
          MessageId.make(`message:streaming:${index}:b`),
        );
    }
    const foreignRun = yield* createRun(other, "running");
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('foreign-run', ${threadId}, ${foreignRun}, 'assistant', 1, '', '', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('old-history', ${empty}, NULL, 'assistant', 1, '', '', '{}')
    `;
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(
      projection.messages.map((message) => message.id),
      expected,
    );
    const emptyProjection = yield* projections
      .getRuntimeRecoveryProjection(empty)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(emptyProjection.messages, []);
    assert.equal(statements.length, 2);
    for (const [query, params] of statements) {
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.isTrue(
        plan.some((row) => row.detail.includes("SEARCH message_run ")),
        JSON.stringify(plan),
      );
      assert.isTrue(
        plan.some((row) => row.detail.includes("messages_run_idx")),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) => /\bSCAN message\b/.test(row.detail)),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) => row.detail.includes("messages_thread_created_idx")),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds runtime provider-thread reads by ownership and preserves recovery liveness", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("ownership");
    const other = yield* createThread("other-owner");
    const ownerNodeId = NodeId.make("node:recovery:owner");
    yield* projections.apply({
      id: EventId.make("event:recovery:owner"),
      type: "node.updated",
      threadId,
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: ownerNodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    });
    const cases = [
      { name: "direct", ownership: "direct", status: "active", ordinal: 2, included: true },
      { name: "owner", ownership: "owner", status: "active", ordinal: null, included: true },
      { name: "owner-only", ownership: "owner", status: "active", ordinal: 1, included: true },
      { name: "subagent", ownership: "subagent", status: "active", ordinal: 1, included: true },
      { name: "duplicate", ownership: "all", status: "active", ordinal: 1, included: true },
      { name: "roster", ownership: "direct", status: "idle", ordinal: 3, included: true },
      { name: "run", ownership: "owner", status: "idle", ordinal: 4, included: true },
      { name: "item", ownership: "subagent", status: "idle", ordinal: 5, included: true },
      { name: "waiting-run", ownership: "direct", status: "idle", ordinal: 6, included: true },
      { name: "settled", ownership: "all", status: "idle", ordinal: 7, included: false },
      { name: "unrelated", ownership: "none", status: "active", ordinal: 8, included: false },
      { name: "unrelated-run", ownership: "none", status: "idle", ordinal: 9, included: false },
    ] as const;
    for (const entry of cases) {
      const id = ProviderThreadId.make(`provider-thread:ownership:${entry.name}`);
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            entry.name === "owner-only"
              ? null
              : entry.ownership === "direct" || entry.ownership === "all"
                ? threadId
                : other,
          ownerNodeId:
            entry.ownership === "owner" || entry.ownership === "all" ? ownerNodeId : null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: entry.status,
          firstRunOrdinal: entry.ordinal,
          lastRunOrdinal: entry.ordinal,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          pendingBackgroundTasks:
            entry.name === "roster"
              ? [{ taskId: "shell", description: "background", kind: "command" }]
              : [],
        },
      });
      if (entry.ownership === "subagent" || entry.ownership === "all") {
        for (const suffix of ["a", "b"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, parent_node_id, provider, provider_thread_id,
               origin, status, updated_at, payload_json)
            VALUES (${`${id}:${suffix}`}, ${threadId}, ${ownerNodeId}, 'codex', ${id},
              'provider_native', 'completed', '', '{}')
          `;
        }
      }
      if (entry.name === "run" || entry.name === "unrelated-run") {
        yield* createRun(threadId, "waiting", { ordinal: entry.ordinal, providerThreadId: id });
      }
    }
    const waitingProviderThreadId = ProviderThreadId.make("provider-thread:ownership:waiting-run");
    const waitingRunId = yield* createRun(threadId, "completed", {
      ordinal: 6,
      providerThreadId: waitingProviderThreadId,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, ordinal, type,
         status, updated_at, payload_json)
      VALUES ('item:ownership', ${threadId}, ${waitingRunId}, ${ownerNodeId},
        ${ProviderThreadId.make("provider-thread:ownership:item")}, 1, 'assistant_message', 'waiting', '', '{}')
    `;
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const nodeStatements: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT provider_thread.payload_json")) statements.push(compiled);
      if (compiled[0].includes("SELECT node.payload_json")) nodeStatements.push(compiled);
      return Effect.succeed(statement);
    };
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.equal(nodeStatements.length, 1);
    const nodePlan = yield* sql.unsafe<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${nodeStatements[0]![0]}`,
      nodeStatements[0]![1],
    );
    assert.isTrue(
      nodePlan.some((row) => /^SEARCH node USING INDEX .*nodes_live_idx/.test(row.detail)),
      JSON.stringify(nodePlan),
    );
    assert.deepEqual(
      projection.providerThreads.map((row) => row.id),
      cases
        .filter((entry) => entry.included)
        .toSorted((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || a.name.localeCompare(b.name))
        .map((entry) => ProviderThreadId.make(`provider-thread:ownership:${entry.name}`)),
    );
    assert.equal(statements.length, 1);
    const [query, params] = statements[0]!;
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
    assert.isFalse(
      plan.some((row) => /^SCAN provider_thread(?:$| )/.test(row.detail)),
      JSON.stringify(plan),
    );
    assert.isTrue(
      plan.some((row) => row.detail.includes("provider_threads_owner_idx")),
      JSON.stringify(plan),
    );
    assert.isFalse(
      plan.some((row) => /SEARCH (owner|n) USING INDEX .*nodes_thread/.test(row.detail)),
      JSON.stringify(plan),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["a wake cut before it started", { status: "starting", startedAt: null }],
] as const)("wakes the run whose subagent lost its shell, past %s", ([, later]) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("subagent-shell");
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:session`),
      type: "provider-session.attached",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "ready",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const settledRun = yield* createRun(threadId, "completed", { providerThreadId });
    yield* createRun(threadId, later.status, {
      ordinal: 2,
      providerThreadId,
      completedAt: null,
      ...later,
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:roster`),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "shell", description: "sleep 150", kind: "command", parentTaskId: "agent" },
        ],
      },
    });

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      { kind: "subagent", label: "sleep 150 (subagent agent)", id: "agent" },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("wakes a settled run whose native subagent ran on its own provider thread", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("native-subagent");
    const parentProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const childProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}:child`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    const subagentId = NodeId.make(`node:${threadId}:subagent`);
    // An older thread on the same Codex session is recovered first and stops it.
    const sibling = yield* createThread("a-shared-session");
    yield* createRun(sibling, "completed");
    for (const boundThreadId of [sibling, threadId]) {
      yield* projections.apply({
        id: EventId.make(`event:${boundThreadId}:session`),
        type: "provider-session.attached",
        threadId: boundThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    const settledRun = yield* createRun(threadId, "completed", {
      providerThreadId: parentProviderThreadId,
    });
    for (const [id, nativeId] of [
      [parentProviderThreadId, "native-thread"],
      [childProviderThreadId, "agent-thread"],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            id === parentProviderThreadId ? threadId : ThreadId.make(`${threadId}:child`),
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId,
          nativeThreadRef: { driver, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: id === parentProviderThreadId ? 1 : null,
          lastRunOrdinal: id === parentProviderThreadId ? 1 : null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    const subagent = {
      threadId,
      runId: settledRun,
      origin: "provider_native",
      driver,
      providerInstanceId,
      childThreadId: null,
      prompt: "audit src",
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: subagentId,
        parentNodeId: NodeId.make(`node:${threadId}:root`),
        createdBy: "agent",
        providerThreadId: childProviderThreadId,
        nativeTaskRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        title: null,
        model: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent-item`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: TurnItemId.make(`item:${threadId}:subagent`),
        nodeId: subagentId,
        providerThreadId: childProviderThreadId,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        type: "subagent",
        title: "audit",
        subagentId,
      },
    });

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      {
        kind: "subagent",
        label: "audit (id agent-thread)",
        id: "resume:codex:agent-thread",
        runId: settledRun,
      },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("startup ends the provider turn of a native child root it cancels", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    const parentThreadId = yield* createThread("native-child-root-turn-parent");
    const threadId = yield* createThread("native-child-root-turn");
    const rootNodeId = NodeId.make(`node:${threadId}:thread-root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerTurnId = ProviderTurnId.make(`provider-turn:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:root`),
      type: "node.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    // A native subagent's turn belongs to no run attempt.
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:provider-turn`),
      type: "provider-turn.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const subagentId = NodeId.make(`node:${parentThreadId}:subagent`);
    yield* projections.apply({
      id: EventId.make(`event:${parentThreadId}:subagent`),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: {
        id: subagentId,
        threadId: parentThreadId,
        runId: null,
        parentNodeId: NodeId.make(`node:${parentThreadId}:root`),
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId,
        childThreadId: threadId,
        nativeTaskRef: null,
        title: null,
        model: null,
        prompt: "sleep 300",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });

    yield* recovery.reconcile("startup");

    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      {
        root: projection.nodes.find((node) => node.id === rootNodeId)?.status,
        providerTurn: projection.providerTurns.find((turn) => turn.id === providerTurnId)?.status,
        usage: projection.providerTurns.find((turn) => turn.id === providerTurnId)?.turnTokenUsage,
      },
      { root: "cancelled", providerTurn: "cancelled", usage: undefined },
      "a root startup recovery cancelled left its provider turn running",
    );
  }).pipe(Effect.provide(layerRecoveryTest)),
);

const usageScope = { usageScope: "main_agent", hasSubagents: false } as const;
const unavailableUsage = { ...usageScope, usageStatus: "unavailable" } as const;
const partialUsage = { ...usageScope, usageStatus: "partial", inputTokens: 12 } as const;
const completeUsage = {
  ...usageScope,
  usageStatus: "complete",
  inputTokens: 12,
  outputTokens: 4,
} as const;
const openCodeInstance = ProviderInstanceId.make("opencode");
const ordinaryOpenCode = { instanceId: openCodeInstance, model: "go/model" };
const trialSelection = (value: string | boolean) => ({
  ...ordinaryOpenCode,
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value }],
});

const trialRecoveryCases = [
  { name: "preparing a worktree", status: "preparing" },
  { name: "starting", status: "starting", sender: "agent" },
  { name: "possibly sent to the provider", sender: "agent" },
  { name: "active mid-run", turn: true },
  { name: "visible answer", turn: true, answer: true, status: "waiting" },
  { name: "durably complete", turn: true, answer: true, status: "completed" },
  { name: "planned drain with a legacy effect", turn: true, shutdown: true, saved: true },
  { name: "possibly sent by a person", sender: "user" },
  { name: "possibly sent by a schedule", sender: "schedule" },
  { name: "queued PR wake", sender: "pr", status: "queued" },
  { name: "unsent PR wake", sender: "pr", status: "starting" },
  { name: "possibly sent PR wake", sender: "pr" },
  { name: "older continuation after a crash", sender: "agent", continuation: true },
  { name: "older continuation after a drain", sender: "agent", continuation: true, shutdown: true },
  { name: "continuation disabled", turn: true, enabled: false },
  { name: "invalid run option", turn: true, invalid: true },
  { name: "ordinary OpenCode starting", ordinary: true, status: "starting", sender: "agent" },
  { name: "ordinary OpenCode active", ordinary: true, turn: true },
  { name: "ordinary OpenCode draining", ordinary: true, turn: true, shutdown: true, saved: true },
] satisfies ReadonlyArray<{
  name: string;
  status?: OrchestrationV2Run["status"];
  sender?: "agent" | "user" | "schedule" | "pr";
  turn?: boolean;
  answer?: boolean;
  shutdown?: boolean;
  saved?: boolean;
  continuation?: boolean;
  enabled?: boolean;
  invalid?: boolean;
  ordinary?: boolean;
}>;

it.effect.each(trialRecoveryCases)(
  "recovers OpenCode $name",
  ({
    status = "running" as const,
    sender,
    turn,
    answer,
    shutdown,
    saved,
    continuation,
    enabled = true,
    invalid,
    ordinary,
  }) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const selection = ordinary
        ? ordinaryOpenCode
        : trialSelection(
            invalid ? false : shutdown ? "opencode-trial-rw-sandbox" : "opencode-trial-ro",
          );
      const threadId = yield* createThread("trial", {
        providerInstanceId: openCodeInstance,
        modelSelection: invalid ? ordinaryOpenCode : selection,
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:trial");
      const providerSessionId = ProviderSessionId.make("session:trial");
      const activeAttemptId = RunAttemptId.make("attempt:trial");
      const nodeId = NodeId.make("node:trial");
      const turnId = ProviderTurnId.make("turn:trial");
      const messageId = MessageId.make(
        sender === "pr" ? "message:pr-watch:trial" : "message:trial",
      );
      const startedAt =
        status === "running" || status === "waiting" || status === "completed" ? now : null;
      const source = continuation
        ? yield* createRun(threadId, "cancelled", {
            providerInstanceId: openCodeInstance,
            modelSelection: selection,
            completedAt: now,
          })
        : undefined;
      const runId = yield* createRun(threadId, status, {
        providerInstanceId: openCodeInstance,
        modelSelection: invalid ? selection : ordinaryOpenCode,
        providerThreadId,
        activeAttemptId,
        rootNodeId: nodeId,
        userMessageId: messageId,
        startedAt,
        ...(source ? { ordinal: 2, restartContinuationOfRunId: source } : {}),
        ...(status === "preparing"
          ? { workspacePreparation: { type: "worktree", baseRef: GitRefName.make("main") } }
          : {}),
        ...(status === "queued" ? { queueHeld: true, queuePosition: 1 } : {}),
      });
      const driver = ProviderDriverKind.make("opencode");
      const base = {
        threadId,
        runId,
        nodeId,
        driver,
        providerInstanceId: openCodeInstance,
        occurredAt: now,
      };
      const apply = <Type extends OrchestrationV2DomainEvent["type"]>(
        label: string,
        type: Type,
        payload: (OrchestrationV2DomainEvent & { type: Type })["payload"],
      ) =>
        projections.apply({
          ...base,
          id: EventId.make(label),
          type,
          payload,
        } as OrchestrationV2DomainEvent);
      if (status !== "queued") {
        yield* apply("session", "provider-session.attached", {
          id: providerSessionId,
          driver,
          providerInstanceId: openCodeInstance,
          status: "ready",
          cwd: "/workspace",
          model: selection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        });
        yield* apply("provider-thread", "provider-thread.updated", {
          id: providerThreadId,
          appThreadId: threadId,
          ownerNodeId: null,
          driver,
          providerInstanceId: openCodeInstance,
          providerSessionId,
          nativeThreadRef: { driver, nativeId: "native-trial", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        });
      }
      yield* apply("attempt", "run-attempt.created", {
        id: activeAttemptId,
        runId,
        rootNodeId: nodeId,
        providerThreadId,
        providerInstanceId: openCodeInstance,
        providerTurnId: turn ? turnId : null,
        attemptOrdinal: 1,
        reason: "initial",
        status: startedAt ? "running" : "pending",
        startedAt,
        completedAt: null,
      });
      if (turn)
        yield* apply("turn", "provider-turn.updated", {
          id: turnId,
          providerThreadId,
          nodeId,
          runAttemptId: activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: status === "completed" || answer ? "completed" : "running",
          startedAt: now,
          completedAt: status === "completed" || answer ? now : null,
        });
      for (const role of answer ? (["user", "assistant"] as const) : (["user"] as const)) {
        yield* apply(role, "message.updated", {
          id: role === "user" ? messageId : MessageId.make("visible-answer"),
          threadId,
          runId,
          nodeId,
          role,
          text: role === "user" ? "Prompt" : "Visible answer",
          attachments: [],
          streaming: role === "assistant" && status !== "completed",
          createdAt: now,
          updatedAt: now,
          createdBy: sender === "user" ? "user" : "agent",
          creationSource: sender === "agent" ? "mcp" : "server",
          ...(sender === "schedule" ? { scheduledTaskId: ScheduledTaskId.make("schedule") } : {}),
          ...(sender === "pr"
            ? {
                notification: {
                  source: {
                    kind: "monitor",
                    pullRequest: {
                      host: "github.com",
                      repository: "acme/app",
                      number: 42,
                      watchStartedAt: DateTime.formatIso(now),
                      headSha: null,
                    },
                  },
                  outcome: "updated",
                  summary: "PR updated",
                },
              }
            : {}),
        });
      }
      const offered = () => sql<{ readonly effect_type: string }>`
        SELECT effect_type FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
          AND effect_type IN ('provider-turn.start', 'provider-runtime.continue')
      `;
      if (shutdown) {
        yield* recovery.prepareForShutdown;
        assert.lengthOf(yield* offered(), ordinary ? 1 : 0, "drain prepared a follow-up");
      }
      if (!ordinary && sender !== undefined && status !== "queued") {
        yield* sink.writeWithEffects({
          events: [],
          effects: [
            {
              id: "lost-start",
              commandId: CommandId.make("lost-start"),
              threadId,
              request: { type: "provider-turn.start", runId },
            },
          ],
        });
        if (startedAt !== null) {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "lost-worker" })));
        }
      }
      if (saved && !ordinary)
        yield* sink.writeWithEffects({
          events: [],
          effects: [
            {
              id: `effect:restart-continuation:${runId}`,
              threadId,
              commandId: CommandId.make("legacy"),
              request: {
                type: "provider-runtime.continue",
                sourceRunId: runId,
                processLossCount: 0,
              },
            },
          ],
        });
      if (status === "waiting")
        yield* sink.writeWithEffects({
          events: [],
          effects: [
            {
              id: `effect:checkpoint.capture:${runId}`,
              commandId: CommandId.make(`command:effect:checkpoint.capture:${runId}`),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId,
                scopeId: CheckpointScopeId.make("scope"),
              },
            },
          ],
        });
      if (shutdown) yield* recovery.reconcile("shutdown");
      yield* recovery.reconcile("startup");
      const first = yield* projections.getThreadProjection(threadId);
      assert.equal(
        first.runs.find((run) => run.id === runId)?.status,
        ordinary
          ? status === "starting"
            ? "starting"
            : "cancelled"
          : status === "completed"
            ? "completed"
            : status === "queued"
              ? "cancelled"
              : "failed",
      );
      assert.lengthOf(yield* offered(), ordinary || saved ? 1 : 0);
      if (ordinary || status === "completed" || status === "queued") return;
      const run = first.runs.find((run) => run.id === runId)!;
      assert.deepEqual(run.startedAt, startedAt);
      assert.deepEqual(run.modelSelection, invalid ? selection : ordinaryOpenCode);
      assert.equal(
        first.attempts.find((attempt) => attempt.id === activeAttemptId)?.status,
        "failed",
      );
      assert.include(
        first.turnItems.find((item) => item.type === "error")?.failure.message,
        shutdown
          ? "T3 Code shut down before this OpenCode trial finished."
          : "T3 Code restarted before this OpenCode trial finished.",
      );
      if (status === "waiting") {
        yield* apply("late-completion", "run.updated", { ...run, status: "completed" });
      }
      yield* recovery.reconcile("startup");
      assert.deepEqual(
        (yield* projections.getThreadProjection(threadId)).runs.find((run) => run.id === runId),
        run,
      );
      assert.lengthOf(yield* offered(), saved ? 1 : 0);
    }).pipe(Effect.provide(recoveryLayerWith({ continueThreadsAfterServerUpdate: enabled }))),
);

const recoveryUsageCases: ReadonlyArray<{
  trigger: "startup" | "shutdown";
  usage: TurnTokenUsage | undefined;
}> = [
  { trigger: "startup", usage: undefined },
  { trigger: "shutdown", usage: undefined },
  { trigger: "startup", usage: partialUsage },
  { trigger: "shutdown", usage: completeUsage },
];

it.effect.each(recoveryUsageCases)(
  "$trigger closes root turn with stored usage $usage",
  ({ trigger, usage }) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const threadId = yield* createThread("root-turn-usage");
      const attemptId = RunAttemptId.make(`attempt:${threadId}`);
      const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
      const nodeId = NodeId.make(`node:${threadId}`);
      const providerTurnId = ProviderTurnId.make(`turn:${threadId}`);
      const runId = yield* createRun(threadId, "running", {
        activeAttemptId: attemptId,
        providerThreadId,
        rootNodeId: nodeId,
      });
      const base = { threadId, runId, nodeId, driver, providerInstanceId, occurredAt: now };
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:attempt`),
        type: "run-attempt.created",
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          providerInstanceId,
          providerThreadId,
          providerTurnId,
          rootNodeId: nodeId,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:turn`),
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
          ...(usage === undefined ? {} : { turnTokenUsage: usage }),
        },
      });

      yield* recovery.reconcile(trigger);

      const projection = yield* projections.getThreadProjection(threadId);
      const turn = projection.providerTurns.find((candidate) => candidate.id === providerTurnId);
      assert.equal(turn?.status, "cancelled");
      assert.deepEqual(turn?.turnTokenUsage, usage ?? unavailableUsage);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

// A live card blocks the continuation when the restart finds it. A message card, which is what a
// converted card is on any later restart, does not.
it.effect.each([
  ["no card", true],
  ["live", false],
  ["message", true],
] as const)("decides a restart continuation with %s open", ([card, continues]) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread(`continuation-card-${card.replace(" ", "-")}`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    const attemptId = RunAttemptId.make(`attempt:${threadId}`);
    const nodeId = NodeId.make(`node:${threadId}`);
    const base = { threadId, driver, providerInstanceId, occurredAt: now };
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${threadId}:session`),
      type: "provider-session.attached",
      payload: {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "ready",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const runId = yield* createRun(threadId, "running", {
      providerThreadId,
      activeAttemptId: attemptId,
    });
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${threadId}:provider-thread`),
      type: "provider-thread.updated",
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${threadId}:attempt`),
      type: "run-attempt.updated",
      runId,
      nodeId,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        providerInstanceId,
        providerThreadId,
        providerTurnId: ProviderTurnId.make(`turn:${threadId}`),
        rootNodeId: nodeId,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${threadId}:turn`),
      type: "provider-turn.updated",
      payload: {
        id: ProviderTurnId.make(`turn:${threadId}`),
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    if (card !== "no card") {
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:request`),
        type: "runtime-request.updated",
        nodeId,
        payload: {
          id: RuntimeRequestId.make(`request:${threadId}`),
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability:
            card === "live" ? { type: "live", providerSessionId } : { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
    }

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(
      effects,
      continues ? [{ effect_id: `effect:restart-continuation:${runId}` }] : [],
    );
  }).pipe(Effect.provide(recoveryLayerWith({ continueThreadsAfterServerUpdate: true }))),
);

it.effect("startup ends provider work a deleted thread left open", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const deleted = yield* createThread("deleted-open-work", { deletedAt: now });
    const unreadable = yield* createThread("deleted-unreadable-work", { deletedAt: now });
    const live = yield* createThread("live-open-work");
    for (const threadId of [deleted, unreadable, live]) {
      const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
      const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
      const base = { threadId, driver, providerInstanceId, occurredAt: now };
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:session`),
        type: "provider-session.updated",
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:provider-thread`),
        type: "provider-thread.updated",
        payload: {
          id: providerThreadId,
          appThreadId: threadId,
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:provider-turn`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`provider-turn:${threadId}`),
          providerThreadId,
          nodeId: NodeId.make(`node:${threadId}`),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }
    // A row that is not JSON must not stop the cleanup of the others.
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{'
      WHERE thread_id = ${unreadable}
    `;

    yield* recovery.reconcile("startup");

    const statuses = (threadId: ThreadId) => sql`
      SELECT turn.status AS turn, json_extract(turn.payload_json, '$.status') AS turnPayload,
        turn.completed_at AS turnEndedAt, thread.status AS thread, session.status AS session
      FROM orchestration_v2_projection_provider_turns AS turn
      JOIN orchestration_v2_projection_provider_threads AS thread USING (thread_id)
      JOIN orchestration_v2_projection_provider_sessions AS session USING (thread_id)
      WHERE turn.thread_id = ${threadId}
    `;
    assert.deepEqual(yield* statuses(deleted), [
      {
        turn: "cancelled",
        turnPayload: "cancelled",
        turnEndedAt: DateTime.formatIso(now),
        thread: "idle",
        session: "stopped",
      },
    ]);
    // Only a deleted thread's turn is ended by its thread.
    assert.equal((yield* statuses(live))[0]?.turn, "running");
  }).pipe(Effect.provide(layerRecoveryTest)),
);

const adapter = {
  instanceId: providerInstanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test never reaches a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const lastThreadId = ThreadId.make("z-last");
const makeStartupWakeLayer = (
  sql: SqlClient.SqlClient,
  signals: {
    readonly activated: Deferred.Deferred<void>;
    readonly woken: Deferred.Deferred<void>;
  },
) => {
  const offered = Deferred.makeUnsafe<void>();
  let workerListening = false;
  return ProviderReplayHarness.layerWithRegistry(
    { name: "restart-stuck-start" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      runEffectWorker: false,
      databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Effect.map(ProviderContinuationRequests.ProviderContinuationRequests, (live) => ({
          offer: (request) =>
            live.offer(request).pipe(Effect.andThen(Deferred.succeed(offered, undefined))),
          take: Effect.suspend(() => {
            workerListening = true;
            return live.take;
          }),
        })),
      ).pipe(Layer.provide(ProviderContinuationRequests.layer)),
      // The last thread is recovered after the child's result reached the parent. A worker that
      // already takes requests wakes the parent now, so recovery goes on only once it has.
      wrapProjectionStore: (store) => ({
        ...store,
        getRuntimeRecoveryProjection: (threadId) =>
          (threadId === lastThreadId
            ? Deferred.await(offered).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    workerListening ? Deferred.await(signals.woken) : Effect.void,
                  ),
                ),
              )
            : Effect.void
          ).pipe(Effect.andThen(store.getRuntimeRecoveryProjection(threadId))),
      }),
    },
  ).pipe(Layer.provide(Layer.succeed(ServerActivation, Deferred.await(signals.activated))));
};

const startThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project"),
    title: threadId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "start",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

const delegate = Effect.fnUntraced(function* (
  parentThreadId: ThreadId,
  commandId = CommandId.make("delegate"),
  workspaceStrategy?: Extract<
    OrchestrationV2Command,
    { type: "delegated_task.request" }
  >["workspaceStrategy"],
  selection: OrchestrationV2Run["modelSelection"] = modelSelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId,
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "review",
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
    ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
  });
  return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.childThreadId!;
});

const openCodeDriver = ProviderDriverKind.make("opencode");
const privateProjectId = ProjectId.make("project");
const privateRepoSlug = "example/app";
const privatePolicyExpiresAt = "2099-01-01T00:00:00.000Z";
const privateModelSelection = trialSelection(OPENCODE_PRIVATE_SANDBOX_MODE);
const privateAdmissionsLayer = PrivateAdmissions.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const privateDelegationId = CommandId.make(
  `${OPENCODE_PRIVATE_COMMAND_PREFIX}delegate-task:example`,
);

const setupPrivateWorkspace = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess;
  const home = yield* fs.makeTempDirectoryScoped();
  const root = path.join(home, "repo");
  const worktreePath = path.join(home, "worktrees");
  const policyDir = path.join(home, ".config", "uit-agent");
  yield* fs.makeDirectory(root);
  yield* fs.makeDirectory(policyDir, { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(
    path.join(policyDir, "opencode-private.json"),
    JSON.stringify({
      schema: 1,
      enabled: true,
      expiresAt: privatePolicyExpiresAt,
      retentionConfirmedThrough: privatePolicyExpiresAt,
      trainingOffConfirmedThrough: privatePolicyExpiresAt,
      repos: [
        {
          projectId: privateProjectId,
          repo: privateRepoSlug,
          expiresAt: privatePolicyExpiresAt,
          roots: ["src"],
          endings: [".ts"],
        },
      ],
    }),
    { mode: 0o600 },
  );
  const env = {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "private@example.test"],
    ["config", "user.name", "Private Test"],
    ["remote", "add", "origin", `https://github.com/${privateRepoSlug}`],
    ["commit", "--allow-empty", "-m", "initial"],
    ["worktree", "add", "--detach", worktreePath, "HEAD"],
  ]) {
    const result = yield* vcs.run({
      operation: "test.private-workspace",
      command: "git",
      cwd: root,
      args,
      env,
    });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  const head = yield* vcs.run({
    operation: "test.private-workspace.head",
    command: "git",
    cwd: worktreePath,
    args: ["rev-parse", "--verify", "HEAD^{commit}"],
    env,
  });
  assert.equal(head.exitCode, 0, head.stderr);
  return {
    home,
    root,
    worktreePath,
    baseCommit: GitRefName.make(head.stdout.trim()),
  };
});

const preparePrivateChild = Effect.fnUntraced(function* (
  parentThreadId: ThreadId,
  commandId: CommandId,
  workspace: {
    readonly root: string;
    readonly worktreePath: string;
    readonly baseCommit: typeof GitRefName.Type;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* seedOpenCodeProject(privateProjectId, workspace.root);
  const { policySha256 } = yield* readOpenCodePrivateSwitch();
  yield* (yield* PrivateAdmissions.OpenCodePrivateAdmissionStore).insert({
    admissionId: "a".repeat(32),
    receiptKey: "b".repeat(64),
    threadId: IdAllocator.derive.delegatedTaskThread({ commandId }),
    commandId,
    projectId: privateProjectId,
    callerThreadId: parentThreadId,
    taskSha256: openCodePrivateTaskSha256("review"),
    baseCommit: workspace.baseCommit,
    selectionJson: canonicalPrivateSelectionJson(privateModelSelection),
    requestedTargetSha256: "e".repeat(64),
    policySha256,
    claims: ["example.txt"],
    expiresAt: privatePolicyExpiresAt,
    createdAt: 0,
  });
  const child = yield* delegate(
    parentThreadId,
    commandId,
    { type: "worktree", baseRef: workspace.baseCommit, exactBase: true, startFromOrigin: false },
    privateModelSelection,
  );
  const run = (yield* orchestrator.getThreadProjection(child)).runs[0]!;
  const prepare = (command: Parameters<typeof orchestrator.dispatch>[0]) =>
    orchestrator.dispatch(command).pipe(Effect.provideService(PrivateWorkspacePreparation, true));
  yield* prepare({
    type: "thread.metadata.update",
    commandId: CommandId.make(`${commandId}:workspace`),
    threadId: child,
    branch: "example",
    worktreePath: workspace.worktreePath,
  });
  yield* prepare({
    type: "prepared-run.release",
    commandId: CommandId.make(`${commandId}:release`),
    threadId: child,
    runId: run.id,
  });
  return child;
});

it.effect.each(["unaccepted", "in progress", "stored resend", "stored continuation"] as const)(
  "startup terminalizes a private child with %s and delivers its result",
  (scenario) =>
    Effect.gen(function* () {
      const workspace = yield* setupPrivateWorkspace();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = ThreadId.make("example-parent");
        yield* startThread(parent);
        const child = yield* preparePrivateChild(parent, privateDelegationId, workspace);
        const { runs } = yield* orchestrator.getThreadProjection(child);
        const run = runs[0]!;
        const now = yield* DateTime.now;
        const eventBase = { threadId: child, runId: run.id, occurredAt: now };
        if (scenario === "in progress") {
          yield* sink.write({
            events: [
              {
                ...eventBase,
                id: EventId.make("running-run"),
                type: "run.updated",
                payload: { ...run, status: "running", startedAt: now },
              },
              {
                ...eventBase,
                id: EventId.make("running-turn"),
                type: "provider-turn.updated",
                payload: {
                  id: ProviderTurnId.make("example-turn"),
                  providerThreadId: run.providerThreadId!,
                  nodeId: run.rootNodeId!,
                  runAttemptId: run.activeAttemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
            ],
          });
        }
        if (scenario === "stored resend" || scenario === "stored continuation") {
          const resend = scenario === "stored resend";
          const commandId = CommandId.make(
            resend ? `command:restart-resend:${run.id}` : "example-continuation",
          );
          yield* sink.writeWithEffects({
            events: [],
            effects: [
              {
                id: resend ? "example-resend" : `effect:restart-continuation:${run.id}`,
                commandId,
                threadId: child,
                request: resend
                  ? { type: "provider-turn.start", runId: run.id }
                  : { type: "provider-runtime.continue", sourceRunId: run.id },
              },
            ],
          });
        }
        yield* recovery.prepareForShutdown;
        yield* recovery.recover;
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(child);
        assert.deepEqual(
          recovered.runs.map(({ status }) => status),
          ["failed"],
        );
        assert.equal(
          recovered.turnItems.find((item) => item.type === "error")?.failure.message,
          "private-one-turn-only",
        );
        const original = yield* outbox.get(
          `effect:${privateDelegationId}:release:provider-turn.start:${run.id}`,
        );
        const resends = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-resend:${run.id}`),
        );
        const continued = yield* outbox.get(`effect:restart-continuation:${run.id}`);
        assert.lengthOf(resends, scenario === "stored resend" ? 1 : 0);
        assert.equal(Option.isSome(continued), scenario === "stored continuation");
        for (const row of [Option.getOrThrow(original), ...resends, ...Option.toArray(continued)]) {
          assert.equal(row.status, "cancelled");
          assert.equal(row.lastError, "private-one-turn-only");
        }
        const task = (yield* orchestrator.getThreadProjection(parent)).subagents[0]!;
        assert.equal(task.status, "failed");
        assert.isNotNull(task.result);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "private-startup" },
            ProviderAdapterRegistry.layerFromAdapters([
              adapter,
              { ...adapter, instanceId: openCodeInstance, driver: openCodeDriver },
            ]),
            {
              runEffectWorker: false,
              continueThreadsAfterServerUpdate: true,
              databaseLayer: SqlitePersistence.layerMemory,
            },
          ).pipe(
            Layer.provideMerge(privateAdmissionsLayer),
            Layer.provide(layerVcsProcess.pipe(Layer.provide(NodeServices.layer))),
          ),
        ),
        Effect.provideService(HostProcess.HomeDirectory, workspace.home),
      );
    }).pipe(Effect.provide(Layer.provideMerge(layerVcsProcess, NodeServices.layer))),
);

it.effect.each([
  "success",
  "session open fails",
  "ordinary session open fails",
  "start fails",
  "ordinary start fails",
  "final write fails",
  "ordinary final write fails",
  "first run read fails",
  "settlement defects",
  "missing settlement state",
  "native loss",
  "second claim",
  "second run",
  "live continuation",
] as const)("private prepared release handles %s with at most one provider attempt", (scenario) =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const logs: string[] = [];
    const ordinary = scenario.startsWith("ordinary ");
    const provider = makeCapturingCodexAdapter(captured, {
      response: "Done",
      modelSelection: ordinary ? modelSelection : privateModelSelection,
    });
    const providerStarts: ThreadId[] = [];
    const sessionOpenFails = scenario.endsWith("session open fails");
    const finalWriteFails = scenario.endsWith("final write fails");
    const startFails = scenario.endsWith("start fails") || finalWriteFails;
    const continuation = scenario.endsWith("live continuation");
    const markerPath = "/example/worktree-sensitive";
    const markerCause = "example-sensitive-cause";
    const diagnostics = `${markerPath}: ${markerCause}`;
    const delegationId = ordinary ? CommandId.make("ordinary-delegate") : privateDelegationId;
    const targetInstanceId = ordinary ? providerInstanceId : openCodeInstance;
    const targetDriver = ordinary ? driver : openCodeDriver;
    let failNextRunRead = false;
    let failNextSettlement = false;
    const observedProvider: ProviderAdapter.ProviderAdapter["Service"] = {
      ...provider,
      instanceId: targetInstanceId,
      driver: targetDriver,
      openSession: (input) =>
        sessionOpenFails
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: targetDriver,
                providerSessionId: input.providerSessionId,
                ...(ordinary ? { requiresSignIn: true as const } : {}),
                cause: new Error(diagnostics),
              }),
            )
          : provider.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                instanceId: targetInstanceId,
                driver: targetDriver,
                providerSession: {
                  ...session.providerSession,
                  driver: targetDriver,
                  providerInstanceId: targetInstanceId,
                },
                events: Stream.map(session.events, (event) => ({
                  ...event,
                  driver: targetDriver,
                })),
                ensureThread: (request) =>
                  session.ensureThread(request).pipe(
                    Effect.map((thread) => ({
                      ...thread,
                      driver: targetDriver,
                      providerInstanceId: targetInstanceId,
                      nativeThreadRef: thread.nativeThreadRef && {
                        ...thread.nativeThreadRef,
                        driver: targetDriver,
                        ...(request.forceNewNativeThread ? { nativeId: "replacement" } : {}),
                      },
                    })),
                  ),
                startTurn: (request) =>
                  Effect.suspend(() => {
                    providerStarts.push(request.threadId);
                    return startFails || (scenario === "native loss" && providerStarts.length === 1)
                      ? Effect.fail(
                          new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: targetDriver,
                            threadId: request.threadId,
                            providerThreadId: request.providerThread.id,
                            runId: request.runId,
                            cause:
                              scenario === "native loss"
                                ? { _tag: "AcpTransportError", detail: diagnostics }
                                : new Error(diagnostics),
                            ...(scenario === "native loss" ? { refusedBeforePrompt: true } : {}),
                          }),
                        )
                      : session.startTurn(request);
                  }),
              })),
            ),
    };
    const workspace = ordinary ? undefined : yield* setupPrivateWorkspace();
    const runScenario = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parent = ThreadId.make("example-parent");
      yield* startThread(parent);
      const child = ordinary
        ? yield* delegate(parent, delegationId, {
            type: "worktree",
            baseRef: GitRefName.make("main"),
          })
        : yield* preparePrivateChild(parent, delegationId, workspace!);
      const { runs } = yield* orchestrator.getThreadProjection(child);
      const run = runs[0]!;
      const commandId = CommandId.make(`${delegationId}:release`);
      if (ordinary)
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId,
          threadId: child,
          runId: run.id,
        });
      yield* outbox.cancelUnsettled({
        threadId: parent,
        effectTypes: ["provider-turn.start"],
        reason: "fixture",
      });
      const id = continuation
        ? `effect:restart-continuation:${run.id}`
        : `effect:${commandId}:provider-turn.start:${run.id}`;
      if (continuation) {
        yield* outbox.cancelUnsettled({
          threadId: child,
          effectTypes: ["provider-turn.start"],
          reason: "fixture",
        });
        yield* outbox.enqueue([
          {
            id,
            commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
            threadId: child,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: run.id,
              cause: "provider_exit",
            },
          },
        ]);
      }
      if (
        scenario === "second claim" ||
        scenario === "settlement defects" ||
        scenario === "missing settlement state"
      ) {
        const claim = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "lost-worker", lane: "turns" }),
        );
        assert.equal(claim.id, id);
        yield* outbox.retry({
          effectId: id,
          workerId: "lost-worker",
          error: "fixture",
          delayMs: 0,
        });
      }
      if (scenario === "second run") {
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("second-run"),
          type: "run.updated",
          threadId: child,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "starting", ordinal: 2 },
        });
      }
      if (scenario === "missing settlement state") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id = ${run.activeAttemptId}`;
      }
      if (finalWriteFails) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TRIGGER fail_error_item BEFORE INSERT ON orchestration_v2_projection_turn_items
          WHEN NEW.type = 'error'
          BEGIN SELECT RAISE(ABORT, '/example/failed-write: example-write-cause'); END
        `;
      }
      const before = yield* sink.latestSequence();
      failNextRunRead = scenario === "first run read fails";
      failNextSettlement = scenario === "settlement defects";
      assert.isTrue(yield* worker.runOnce({ lane: "turns" }));
      const forbidden = [
        markerPath,
        markerCause,
        "/example/failed-write",
        "example-write-cause",
        child,
        run.id,
        id,
      ];
      const retry =
        scenario === "first run read fails" ||
        scenario === "settlement defects" ||
        (finalWriteFails && !ordinary);
      if (retry) {
        const pending = Option.getOrThrow(yield* outbox.get(id));
        assert.equal(pending.status, "pending");
        assert.equal(pending.attemptCount, scenario === "settlement defects" ? 2 : 1);
        assert.equal(pending.lastError, "private-check-failed");
        assert.equal(
          (yield* orchestrator.getThreadProjection(child)).runs[0]?.status,
          finalWriteFails ? "running" : "starting",
        );
        assert.equal(
          (yield* orchestrator.getThreadProjection(parent)).subagents[0]?.status,
          "running",
        );
        if (finalWriteFails) {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TRIGGER fail_error_item`;
        }
        yield* TestClock.adjust(scenario === "settlement defects" ? 200 : 100);
        assert.isTrue(yield* worker.runOnce({ lane: "turns" }));
      }
      if (retry) {
        const row = Option.getOrThrow(yield* outbox.get(id));
        assert.equal(row.status, "failed");
        assert.equal(row.attemptCount, scenario === "settlement defects" ? 3 : retry ? 2 : 1);
        assert.deepEqual(providerStarts, finalWriteFails ? [child] : []);
        const reason = finalWriteFails ? "private-check-failed" : "private-one-turn-only";
        const projection = yield* orchestrator.getThreadProjection(child);
        assert.equal(projection.runs[0]?.status, "failed");
        assert.equal(
          projection.attempts.find((attempt) => attempt.id === run.activeAttemptId)?.status,
          "failed",
        );
        assert.equal(projection.nodes.find((node) => node.id === run.rootNodeId)?.status, "failed");
        assert.equal(
          projection.turnItems.find((item) => item.type === "error")?.failure.message,
          reason,
        );
        if (retry) {
          yield* sink
            .stream({ threadId: parent, afterSequence: before, eventType: "subagent.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" && event.payload.status === "failed",
              ),
              Stream.runHead,
            );
        }
        const task = (yield* orchestrator.getThreadProjection(parent)).subagents[0]!;
        assert.equal(task.status, "failed");
        assert.include(task.result ?? "", reason);
        assert.equal(row.lastError, reason);
        for (const detail of forbidden) {
          assert.notInclude(logs.join("\n"), detail);
          assert.notInclude(task.result ?? "", detail);
        }
        return;
      }
      const effect = Option.getOrThrow(yield* outbox.get(id));
      if (scenario === "missing settlement state") {
        assert.deepEqual(providerStarts, []);
        assert.equal(effect.status, "failed");
        assert.equal(effect.attemptCount, 2);
        assert.equal(effect.lastError, "private-check-failed");
        for (const detail of forbidden) assert.notInclude(logs.join("\n"), detail);
        return;
      }
      if (
        scenario === "second claim" ||
        scenario === "second run" ||
        scenario === "live continuation"
      ) {
        assert.deepEqual(providerStarts, []);
        assert.equal(effect.status, "failed");
        assert.equal(effect.lastError, "private-one-turn-only");
        assert.equal((yield* orchestrator.getThreadProjection(child)).runs[0]?.status, "failed");
        if (scenario !== "second run") {
          if (scenario === "second claim") yield* orchestrator.recoverDelegatedTasks;
          assert.isNotNull((yield* orchestrator.getThreadProjection(parent)).subagents[0]?.result);
        }
        return;
      }
      assert.deepEqual(providerStarts, sessionOpenFails ? [] : [child]);
      assert.equal(effect.status, "succeeded");
      if (finalWriteFails) {
        assert.include(logs.join("\n"), "Run execution failed after starting");
        assert.include(logs.join("\n"), "example-write-cause");
        assert.include(logs.join("\n"), run.id);
        return;
      }
      if (scenario === "native loss" || sessionOpenFails || startFails) {
        const projection = yield* orchestrator.getThreadProjection(child);
        assert.equal(projection.runs[0]?.status, "failed");
        const error = projection.turnItems.find((item) => item.type === "error");
        if (ordinary) {
          if (sessionOpenFails) {
            assert.include(error?.failure.message ?? "", "Failed to open codex provider session");
            assert.equal(error?.failure.class, "provider_error");
          }
          if (startFails) {
            assert.include(logs.join("\n"), "orchestration V2 provider turn start failed");
            assert.include(logs.join("\n"), diagnostics);
            assert.include(logs.join("\n"), run.id);
          }
        } else {
          const reason =
            scenario === "native loss" ? "private-one-turn-only" : "private-check-failed";
          assert.equal(error?.failure.message, reason);
          if (startFails || scenario === "native loss") {
            assert.include(logs.join("\n"), `"message":"${reason}"`);
          }
        }
        yield* orchestrator.recoverDelegatedTasks;
        const result = (yield* orchestrator.getThreadProjection(parent)).subagents[0]?.result;
        assert.isString(result);
        if (!ordinary) {
          assert.include(result ?? "", error!.failure.message);
          const failureText = JSON.stringify({
            error: error?.failure,
            result,
            logs,
            lastError: effect.lastError,
          });
          for (const detail of forbidden) assert.notInclude(failureText, detail);
        }
      } else {
        const delivered = yield* Ref.get(captured);
        assert.lengthOf(delivered, 1);
        assert.isTrue(delivered[0]!.text.endsWith("\n\nreview"));
      }
    }).pipe(
      Effect.provide([
        Logger.layer([Logger.make((entry) => logs.push(Logger.formatJson.log(entry)))]),
        ProviderReplayHarness.layerWithRegistry(
          { name: "private-release" },
          ProviderAdapterRegistry.layerFromAdapters(
            ordinary ? [observedProvider] : [adapter, observedProvider],
          ),
          {
            runEffectWorker: false,
            databaseLayer: SqlitePersistence.layerMemory,
            wrapProjectionStore: (store) => ({
              ...store,
              getTurnStartContext: (threadId, runId) =>
                Effect.suspend(() => {
                  if (!failNextSettlement || !isOpenCodePrivateChildThread(threadId)) {
                    return store.getTurnStartContext(threadId, runId);
                  }
                  failNextSettlement = false;
                  return Effect.die(new Error(`${diagnostics} ${threadId} ${runId}`));
                }),
              getRun: (threadId, runId) =>
                Effect.gen(function* () {
                  if (
                    failNextRunRead &&
                    isOpenCodePrivateChildThread(threadId) &&
                    Option.getOrUndefined(yield* Effect.option(Effect.currentSpan))?.name ===
                      "OrchestrationEffectExecutorV2.executePrivate"
                  ) {
                    failNextRunRead = false;
                    return yield* new ProjectionStore.ProjectionStoreReadError({
                      threadId,
                      cause: new Error(diagnostics),
                    });
                  }
                  return yield* store.getRun(threadId, runId);
                }),
            }),
          },
        ).pipe(
          Layer.provideMerge(privateAdmissionsLayer),
          Layer.provide(layerVcsProcess.pipe(Layer.provide(NodeServices.layer))),
        ),
      ]),
    );
    yield* workspace === undefined
      ? runScenario
      : runScenario.pipe(Effect.provideService(HostProcess.HomeDirectory, workspace.home));
  }).pipe(Effect.provide(Layer.provideMerge(layerVcsProcess, NodeServices.layer))),
);

// What the lost process leaves: a finished parent, and a finished child whose helper still runs.
const seedLostProcess = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  yield* startThread(parentThreadId);
  const childThreadId = yield* delegate(parentThreadId);
  yield* startThread(lastThreadId);
  const finished = Effect.fnUntraced(function* (threadId: ThreadId) {
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const finish = { status: "completed", startedAt: now, completedAt: now } as const;
    const common = { threadId, runId: run.id, occurredAt: now };
    return [
      {
        ...common,
        id: EventId.make(`${threadId}:run`),
        type: "run.updated",
        payload: { ...run, ...finish },
      },
      {
        ...common,
        id: EventId.make(`${threadId}:turn`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`${threadId}:turn`),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          ...finish,
        },
      },
    ] satisfies OrchestrationV2DomainEvent[];
  });
  const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
  const helper = NodeId.make("native-helper");
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      ...(yield* finished(parentThreadId)),
      ...(yield* finished(childThreadId)),
      // The child owes its result until this helper ends, and recovering the child ends it.
      {
        id: EventId.make("helper"),
        type: "subagent.updated",
        threadId: childThreadId,
        runId: child.id,
        nodeId: helper,
        occurredAt: now,
        payload: {
          id: helper,
          threadId: childThreadId,
          runId: child.id,
          parentNodeId: child.rootNodeId!,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Look something up",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      },
    ],
  });
});

it.effect("a delegated result found during startup recovery leaves the parent a start to run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("a-parent");
    yield* seedLostProcess(parentThreadId).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "restart-stuck-start" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { runEffectWorker: false, databaseLayer: Layer.succeed(SqlClient.SqlClient, sql) },
        ),
      ),
    );

    const activated = yield* Deferred.make<void>();
    const woken = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === parentThreadId &&
            event.payload.delegatedCompletion !== undefined,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Deferred.succeed(woken, undefined)),
        Effect.forkScoped,
      );

      // Startup as the server runs it: recover, settle delegated tasks, then activate.
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
      yield* orchestrator.recoverDelegatedTasks;
      yield* Deferred.succeed(activated, undefined);
      yield* Deferred.await(woken);

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const wake = parent.runs.at(-1)!;
      assert.strictEqual(wake.status, "starting");
      const claimed = yield* outbox.claimNext({ workerId: "worker" });
      assert.deepEqual(
        Option.getOrUndefined(claimed)?.request,
        { type: "provider-turn.start", runId: wake.id },
        "the run says starting, so the effect worker must find its start",
      );
    }).pipe(Effect.provide(makeStartupWakeLayer(sql, { activated, woken })));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a parent resumes its cut turn before it gets a delegated result after a restart", () => {
  const activated = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("cut-parent");
    yield* startThread(parentThreadId);
    const childThreadId = yield* delegate(parentThreadId);
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const cut = parent.runs[0]!;
    const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const now = yield* DateTime.now;
    const providerSessionId = ProviderSessionId.make("cut-parent-session");
    const turn = (run: OrchestrationV2Run, status: "running" | "completed") => {
      const times = { status, startedAt: now, completedAt: status === "completed" ? now : null };
      const common = { threadId: run.threadId, runId: run.id, occurredAt: now };
      return [
        {
          ...common,
          id: EventId.make(`${run.threadId}:run`),
          type: "run.updated",
          payload: { ...run, ...times },
        },
        {
          ...common,
          id: EventId.make(`${run.threadId}:turn`),
          type: "provider-turn.updated",
          payload: {
            id: ProviderTurnId.make(`${run.threadId}:turn`),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            nativeTurnRef: null,
            ordinal: 1,
            ...times,
          },
        },
      ] satisfies OrchestrationV2DomainEvent[];
    };
    // What the lost process leaves: a parent mid-turn, and a finished child it has not heard from.
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("cut-parent:session"),
          type: "provider-session.attached",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: providerSessionId,
            driver,
            providerInstanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
        {
          id: EventId.make("cut-parent:provider-thread"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.providerThreads.find((thread) => thread.id === cut.providerThreadId)!,
            providerSessionId,
            status: "active",
            nativeThreadRef: { driver, nativeId: "native", strength: "strong" },
          },
        },
        ...turn(cut, "running"),
        ...turn(child, "completed"),
      ],
    });

    // Startup as the server runs it: recover, settle delegated tasks, then activate.
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
    yield* orchestrator.recoverDelegatedTasks;
    yield* Deferred.succeed(activated, undefined);
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).runOnce();
    yield* orchestrator.streamDomainEventsFrom(0).pipe(
      Stream.filter(
        (event) =>
          event.type === "message.updated" &&
          event.threadId === parentThreadId &&
          event.payload.delegatedCompletion !== undefined,
      ),
      Stream.take(1),
      Stream.runDrain,
    );

    const { runs } = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      runs.map((run) => [run.status, run.restartContinuationOfRunId]),
      [
        ["cancelled", undefined],
        ["starting", cut.id],
        ["queued", undefined],
      ],
      "the cut turn's continuation runs, with the result queued behind it",
    );
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "restart-resume-order" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { runEffectWorker: false, continueThreadsAfterServerUpdate: true },
      ).pipe(Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activated)))),
    ),
  );
});
