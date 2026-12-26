import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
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
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor terminal turns", () => {
  const driver = ProviderDriverKind.make("acp");
  const providerSessionId = ProviderSessionId.make("provider-session:terminal-usage");
  const providerThreadId = ProviderThreadId.make("provider-thread:terminal-usage");

  const ingestTerminal = (
    providerTurnId: ProviderTurnId,
    ordinal: number,
    status: "cancelled" | "interrupted" = "cancelled",
  ) =>
    Effect.gen(function* () {
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const stored = yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: instanceId,
        threadId,
        event: {
          type: "turn.terminal",
          driver,
          providerThreadId,
          providerTurnId,
          runOrdinal: ordinal,
          status,
          failure: null,
          threadDisposition: "reusable",
        },
      });
      const { providerTurns } = yield* projections.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnIds: [providerTurnId],
      });
      return { stored, providerTurn: providerTurns[0] };
    });

  const runTerminal = (
    ordinal: number,
    storedUsage: TurnTokenUsage | undefined,
    status: "cancelled" | "interrupted" = "cancelled",
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const providerTurnId = ProviderTurnId.make(`provider-turn:terminal-usage:${ordinal}`);
      const runningTurn: OrchestrationV2ProviderTurn = {
        id: providerTurnId,
        providerThreadId,
        nodeId: NodeId.make(`node:terminal-usage:${ordinal}`),
        runAttemptId: RunAttemptId.make(`attempt:terminal-usage:${ordinal}`),
        nativeTurnRef: null,
        ordinal,
        status: "running",
        startedAt: now,
        completedAt: null,
        ...(storedUsage === undefined ? {} : { turnTokenUsage: storedUsage }),
      };

      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: instanceId,
        threadId,
        event: {
          type: "provider_turn.updated",
          driver,
          threadId,
          providerTurn: runningTurn,
        },
      });

      const { stored, providerTurn } = yield* ingestTerminal(providerTurnId, ordinal, status);
      return { stored, runningTurn, startedAt: now, providerTurn };
    });

  const ingestTurnUpdate = (providerTurn: OrchestrationV2ProviderTurn) =>
    Effect.gen(function* () {
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const stored = yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: instanceId,
        threadId,
        event: {
          type: "provider_turn.updated",
          driver,
          threadId,
          providerTurn,
        },
      });
      const { providerTurns } = yield* projections.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnIds: [providerTurn.id],
      });
      return { stored, providerTurn: providerTurns[0] };
    });

  it.effect("records unavailable turnTokenUsage when turn.terminal ends a turn without usage", () =>
    Effect.gen(function* () {
      yield* createThread;
      const unavailableUsage: TurnTokenUsage = {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      };
      const { stored, runningTurn, startedAt, providerTurn } = yield* runTerminal(1, undefined);
      assert.lengthOf(stored, 1);
      assert.equal(stored[0]?.event.type, "provider-turn.updated");
      assert.equal(providerTurn?.status, "cancelled");
      assert.isNotNull(providerTurn?.completedAt);
      assert.deepEqual(providerTurn?.turnTokenUsage, unavailableUsage);

      const later = DateTime.add(startedAt, { seconds: 1 });
      const repeated = yield* ingestTurnUpdate({
        ...runningTurn,
        status: "cancelled",
        completedAt: later,
      });
      assert.isEmpty(repeated.stored);
      assert.deepEqual(repeated.providerTurn?.turnTokenUsage, unavailableUsage);

      const metadataUpdated = yield* ingestTurnUpdate({
        ...runningTurn,
        nativeTurnRef: { driver, nativeId: "native-turn:1", strength: "strong" },
        status: "cancelled",
        completedAt: later,
      });
      assert.lengthOf(metadataUpdated.stored, 1);
      assert.deepEqual(metadataUpdated.providerTurn?.turnTokenUsage, unavailableUsage);

      const lateUsage: TurnTokenUsage = {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 20,
        outputTokens: 8,
      };
      const updatedWithUsage = yield* ingestTurnUpdate({
        ...runningTurn,
        nativeTurnRef: { driver, nativeId: "native-turn:1", strength: "strong" },
        status: "cancelled",
        completedAt: later,
        turnTokenUsage: lateUsage,
      });
      assert.lengthOf(updatedWithUsage.stored, 1);
      assert.deepEqual(updatedWithUsage.providerTurn?.turnTokenUsage, lateUsage);

      // Cursor emits an ended provider_turn.updated without usage before turn.terminal.
      const endedWithoutUsage: OrchestrationV2ProviderTurn = {
        id: ProviderTurnId.make("provider-turn:terminal-usage:2"),
        providerThreadId,
        nodeId: NodeId.make("node:terminal-usage:2"),
        runAttemptId: RunAttemptId.make("attempt:terminal-usage:2"),
        nativeTurnRef: null,
        ordinal: 2,
        status: "cancelled",
        startedAt,
        completedAt: later,
      };
      const endedFirst = yield* ingestTurnUpdate(endedWithoutUsage);
      assert.lengthOf(endedFirst.stored, 1);
      assert.deepEqual(endedFirst.providerTurn?.turnTokenUsage, unavailableUsage);

      const repeatedTerminal = yield* ingestTerminal(endedWithoutUsage.id, 2, "cancelled");
      assert.isEmpty(repeatedTerminal.stored);
      assert.deepEqual(repeatedTerminal.providerTurn?.turnTokenUsage, unavailableUsage);

      const repeatedEndedUpdate = yield* ingestTurnUpdate(endedWithoutUsage);
      assert.isEmpty(repeatedEndedUpdate.stored);
      assert.deepEqual(repeatedEndedUpdate.providerTurn?.turnTokenUsage, unavailableUsage);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves existing partial or complete turnTokenUsage on turn.terminal", () =>
    Effect.gen(function* () {
      yield* createThread;
      const partialUsage: TurnTokenUsage = {
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: false,
        inputTokens: 12,
        outputTokens: 4,
      };
      const completeUsage: TurnTokenUsage = {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: true,
        inputTokens: 40,
        outputTokens: 15,
      };

      const partial = yield* runTerminal(1, partialUsage, "interrupted");
      assert.equal(partial.providerTurn?.status, "interrupted");
      assert.deepEqual(partial.providerTurn?.turnTokenUsage, partialUsage);

      const complete = yield* runTerminal(2, completeUsage, "cancelled");
      assert.equal(complete.providerTurn?.status, "cancelled");
      assert.deepEqual(complete.providerTurn?.turnTokenUsage, completeUsage);

      const { turnTokenUsage: _omitted, ...completeWithoutUsage } = complete.runningTurn;
      const repeatedComplete = yield* ingestTurnUpdate({
        ...completeWithoutUsage,
        status: "cancelled",
        completedAt: DateTime.add(complete.startedAt, { seconds: 1 }),
      });
      assert.isEmpty(repeatedComplete.stored);
      assert.deepEqual(repeatedComplete.providerTurn?.turnTokenUsage, completeUsage);

      const endedWithUsage: OrchestrationV2ProviderTurn = {
        id: ProviderTurnId.make("provider-turn:terminal-usage:3"),
        providerThreadId,
        nodeId: NodeId.make("node:terminal-usage:3"),
        runAttemptId: RunAttemptId.make("attempt:terminal-usage:3"),
        nativeTurnRef: null,
        ordinal: 3,
        status: "cancelled",
        startedAt: complete.startedAt,
        completedAt: DateTime.add(complete.startedAt, { seconds: 1 }),
        turnTokenUsage: completeUsage,
      };
      yield* ingestTurnUpdate(endedWithUsage);
      const terminalAfterEndedWithUsage = yield* ingestTerminal(endedWithUsage.id, 3, "cancelled");
      assert.isEmpty(terminalAfterEndedWithUsage.stored);
      assert.deepEqual(terminalAfterEndedWithUsage.providerTurn?.turnTokenUsage, completeUsage);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-tool"),
            providerInstanceId: instanceId,
            threadId,
            event,
          });
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
      }).pipe(Effect.provide(layer)),
  );
});
