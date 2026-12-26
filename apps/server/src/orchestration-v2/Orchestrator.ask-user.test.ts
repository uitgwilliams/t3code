import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  MAX_OPEN_POSTED_USER_INPUT_CARDS,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2Command,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { deskSha256 } from "../desk/DeskJson.ts";
import { DeskPmCardSession } from "../desk/DeskPmCards.ts";
import { MessageToolkit } from "../mcp/toolkits/message/tools.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { AnsweringClient, type AnsweringClientContext } from "./UserInputProvenance.ts";

const decodeClientCommand = Schema.decodeUnknownEffect(OrchestrationV2Command);
const dispatchCommandRpc = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
const decodeWsDispatchCommand = dispatchCommandRpc
  ? Schema.decodeUnknownEffect(dispatchCommandRpc.payloadSchema)
  : undefined;

const now = DateTime.makeUnsafe("2026-12-23T15:00:00.000Z");
const projectId = ProjectId.make("project:ask-user");
const codexInstanceId = ProviderInstanceId.make("codex");
const nonSteerableInstanceId = ProviderInstanceId.make("claudeAgent");
const codexSelection = { instanceId: codexInstanceId, model: "gpt-5.1-codex" };
const nonSteerableSelection = { instanceId: nonSteerableInstanceId, model: "claude-opus-5-5" };

const NonSteerableCapabilities = {
  ...CodexProviderCapabilities,
  turns: {
    ...CodexProviderCapabilities.turns,
    supportsActiveSteering: false,
    supportsPassiveSteering: false,
  },
};

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
  driver: string,
  capabilities: typeof CodexProviderCapabilities | typeof NonSteerableCapabilities,
): ProviderAdapter.ProviderAdapter["Service"] =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (input) =>
      Effect.succeed({
        instanceId,
        driver: ProviderDriverKind.make(driver),
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver: ProviderDriverKind.make(driver),
          providerInstanceId: instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
      } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
  }) as ProviderAdapter.ProviderAdapter["Service"];

const makeAskUserLayer = (
  nonBlockingQuestionCardsEnabled = false,
  databaseLayer: Layer.Layer<SqlClient.SqlClient> = SqlitePersistence.layerMemory.pipe(Layer.orDie),
  wrapProjectionStore?: ProviderReplayHarness.ProviderReplayLayerOptions["wrapProjectionStore"],
  extraSettings?: Partial<typeof DEFAULT_SERVER_SETTINGS>,
) => {
  const harnessLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "ask-user" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeStubAdapter(codexInstanceId, "codex", CodexProviderCapabilities),
      makeStubAdapter(nonSteerableInstanceId, "claudeAgent", NonSteerableCapabilities),
    ]),
    {
      databaseLayer,
      runEffectWorker: false,
      ...(wrapProjectionStore === undefined ? {} : { wrapProjectionStore }),
      serverSettings: { nonBlockingQuestionCardsEnabled, ...extraSettings },
    },
  );
  return Layer.mergeAll(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer)),
    EffectOutbox.layer.pipe(Layer.provide(databaseLayer)),
    harnessLayer,
  );
};

const sampleQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
  {
    id: "target",
    header: "Deploy target",
    question: "Which environment should this release deploy to?",
    options: [
      { label: "Staging", description: "Deploy to staging first." },
      { label: "Production", description: "Deploy directly to production." },
    ],
  },
];

const ownerSession: AuthenticatedSession = {
  sessionId: AuthSessionId.make("session:owner"),
  method: "browser-session-cookie",
  subject: "desktop-bootstrap",
  scopes: [AuthOrchestrationOperateScope],
  provenance: {
    authKind: "ownerUi",
    agentOriginated: false,
    rootAuthKind: "ownerUi",
    ownerAncestryVerified: true,
  },
};

const humanResponder: AnsweringClientContext = {
  authKind: "ownerUi",
  sessionId: ownerSession.sessionId,
  agentOriginated: false,
};

const cliPairingResponder: AnsweringClientContext = {
  authKind: "cliPairing",
  sessionId: "session:cli-pairing",
  agentOriginated: null,
};

const agentResponder = (threadId: ThreadId): AnsweringClientContext => ({
  authKind: "agentThread",
  sessionId: "session:agent",
  threadId,
  agentOriginated: true,
});

const seedRunningTurn = Effect.fn("seedRunningTurn")(function* (
  scope: string,
  options?: {
    readonly projectId?: ProjectId;
    readonly steerable?: boolean;
    readonly openSession?: boolean;
    readonly completed?: boolean;
    readonly delegatedChildOf?: ThreadId;
    readonly remoteDelegatedFrom?: boolean;
    readonly providerNativeSubagentOf?: ThreadId;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const steerable = options?.steerable ?? true;
  const selection = steerable ? codexSelection : nonSteerableSelection;
  const driver = ProviderDriverKind.make(steerable ? "codex" : "claudeAgent");
  const capabilities = steerable ? CodexProviderCapabilities : NonSteerableCapabilities;
  const threadId = ThreadId.make(`thread:${scope}`);
  const threadProjectId = options?.projectId ?? projectId;
  const sessionId = ProviderSessionId.make(`session:${scope}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${scope}`);
  const runId = RunId.make(`run:${scope}`);
  const attemptId = RunAttemptId.make(`attempt:${scope}:1`);
  const rootNodeId = NodeId.make(`node:${scope}:root`);
  const providerTurnId = ProviderTurnId.make(`provider-turn:${scope}:1`);

  if (
    options?.delegatedChildOf !== undefined ||
    options?.remoteDelegatedFrom === true ||
    options?.providerNativeSubagentOf !== undefined
  ) {
    const parentId = options.delegatedChildOf ?? options.providerNativeSubagentOf ?? null;
    yield* projections.apply({
      id: EventId.make(`create:${scope}`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        id: threadId,
        projectId: threadProjectId,
        title: scope,
        modelSelection: selection,
        providerInstanceId: selection.instanceId,
        activeProviderThreadId: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        lineage: {
          rootThreadId: parentId ?? threadId,
          parentThreadId: parentId,
          relationshipToParent:
            options.delegatedChildOf !== undefined || options.providerNativeSubagentOf !== undefined
              ? "subagent"
              : null,
        },
        ...(options.remoteDelegatedFrom === true
          ? {
              delegatedFrom: {
                environmentId: EnvironmentId.make("env:remote-parent"),
                threadId: ThreadId.make("thread:remote-parent"),
                title: "Remote parent",
              },
            }
          : {}),
        forkedFrom: null,
        createdBy: "agent",
        creationSource: options.providerNativeSubagentOf !== undefined ? "provider" : "mcp",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        pinnedAt: null,
        lastVisitedAt: null,
        settledAt: null,
        settledOverride: null,
        snoozedUntil: null,
        snoozedAt: null,
      },
    });
  } else {
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${scope}`),
      threadId,
      projectId: threadProjectId,
      title: scope,
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  }
  if (options?.openSession) {
    yield* providerSessions.open({
      threadId,
      providerSessionId: sessionId,
      modelSelection: selection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  yield* projections.apply({
    id: EventId.make(`${scope}:session`),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver,
      providerInstanceId: selection.instanceId,
      status: "ready",
      cwd: "/repo",
      model: selection.model,
      capabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:provider-thread`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: selection.instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: `native:${scope}`, strength: "strong" },
      nativeConversationHeadRef: null,
      status: options?.completed ? "idle" : "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:user-msg`),
    type: "message.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    occurredAt: now,
    payload: {
      id: MessageId.make(`message:${scope}`),
      threadId,
      runId,
      nodeId: rootNodeId,
      role: "user",
      text: "Check deployment readiness.",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:run`),
    type: "run.created",
    threadId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: selection.instanceId,
      modelSelection: selection,
      providerThreadId,
      userMessageId: MessageId.make(`message:${scope}`),
      rootNodeId,
      activeAttemptId: attemptId,
      status: options?.completed ? "completed" : "running",
      requestedAt: now,
      startedAt: now,
      completedAt: options?.completed ? now : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:attempt`),
    type: "run-attempt.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: selection.instanceId,
      providerThreadId,
      providerTurnId,
      reason: "initial" as const,
      status: options?.completed ? ("completed" as const) : ("running" as const),
      startedAt: now,
      completedAt: options?.completed ? now : null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:node`),
    type: "node.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    occurredAt: now,
    payload: {
      id: rootNodeId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: options?.completed ? "completed" : "running",
      countsForRun: true,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: options?.completed ? now : null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:turn`),
    type: "provider-turn.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    occurredAt: now,
    payload: {
      id: providerTurnId,
      providerThreadId,
      nodeId: rootNodeId,
      runAttemptId: attemptId,
      nativeTurnRef: { driver, nativeId: `native-turn:${scope}`, strength: "strong" },
      ordinal: 1,
      status: options?.completed ? "completed" : "running",
      startedAt: now,
      completedAt: options?.completed ? now : null,
    },
  });
  return { threadId, runId, attemptId, rootNodeId, providerThreadId, providerTurnId, sessionId };
});

type SeededTurn = Effect.Success<ReturnType<typeof seedRunningTurn>>;

const completeRun = Effect.fn("completeRun")(function* (seeded: SeededTurn) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const proj = yield* projections.getThreadProjection(seeded.threadId);
  const run = proj.runs.find((r) => r.id === seeded.runId)!;
  const attempt = proj.attempts.find((a) => a.id === seeded.attemptId)!;
  const rootNode = proj.nodes.find((n) => n.id === seeded.rootNodeId)!;
  const turn = proj.providerTurns.find((t) => t.id === seeded.providerTurnId)!;
  const pThread = proj.providerThreads.find((t) => t.id === seeded.providerThreadId)!;
  const doneAt = DateTime.add(now, { seconds: 10 });

  yield* projections.apply({
    id: EventId.make(`${seeded.runId}:complete:turn`),
    type: "provider-turn.updated",
    threadId: seeded.threadId,
    runId: seeded.runId,
    nodeId: seeded.rootNodeId,
    occurredAt: doneAt,
    payload: { ...turn, status: "completed", completedAt: doneAt },
  });
  yield* projections.apply({
    id: EventId.make(`${seeded.runId}:complete:attempt`),
    type: "run-attempt.updated",
    threadId: seeded.threadId,
    runId: seeded.runId,
    occurredAt: doneAt,
    payload: { ...attempt, status: "completed", completedAt: doneAt },
  });
  yield* projections.apply({
    id: EventId.make(`${seeded.runId}:complete:node`),
    type: "node.updated",
    threadId: seeded.threadId,
    runId: seeded.runId,
    nodeId: seeded.rootNodeId,
    occurredAt: doneAt,
    payload: { ...rootNode, status: "completed", completedAt: doneAt },
  });
  yield* projections.apply({
    id: EventId.make(`${seeded.runId}:complete:run`),
    type: "run.updated",
    threadId: seeded.threadId,
    runId: seeded.runId,
    nodeId: seeded.rootNodeId,
    occurredAt: doneAt,
    payload: { ...run, status: "completed", completedAt: doneAt },
  });
  yield* projections.apply({
    id: EventId.make(`${seeded.runId}:complete:pthread`),
    type: "provider-thread.updated",
    threadId: seeded.threadId,
    occurredAt: doneAt,
    payload: { ...pThread, status: "idle", updatedAt: doneAt },
  });
});

const seedCodexAsyncCard = Effect.fn("seedCodexAsyncCard")(function* (input: {
  readonly seeded: SeededTurn;
  readonly key: string;
  readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const requestId = RuntimeRequestId.make(`codex-async:${input.key}`);
  const nodeId = NodeId.make(`node:codex-async:${input.key}`);
  const itemId = TurnItemId.make(`item:codex-async:${input.key}`);
  const questions = input.questions ?? sampleQuestions;

  yield* projections.apply({
    id: EventId.make(`${input.key}:codex-node`),
    type: "node.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId: input.seeded.threadId,
      runId: input.seeded.runId,
      parentNodeId: input.seeded.rootNodeId,
      rootNodeId: input.seeded.rootNodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: input.seeded.providerThreadId,
      providerTurnId: input.seeded.providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${input.key}:codex-item`),
    type: "turn-item.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId,
    occurredAt: now,
    payload: {
      id: itemId,
      threadId: input.seeded.threadId,
      runId: input.seeded.runId,
      nodeId,
      providerThreadId: input.seeded.providerThreadId,
      providerTurnId: input.seeded.providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 5,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId,
      questions,
      responseMode: "message",
    },
  });
  yield* projections.apply({
    id: EventId.make(`${input.key}:codex-req`),
    type: "runtime-request.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId,
    occurredAt: now,
    payload: {
      id: requestId,
      nodeId,
      providerTurnId: input.seeded.providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    },
  });
  return { requestId, nodeId, itemId };
});

const seedLiveCard = Effect.fn("seedLiveCard")(function* (input: {
  readonly seeded: SeededTurn;
  readonly key: string;
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const requestId = RuntimeRequestId.make(`live:${input.key}`);
  const nodeId = NodeId.make(`node:live:${input.key}`);
  yield* projections.apply({
    id: EventId.make(`${input.key}:live-req`),
    type: "runtime-request.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId,
    occurredAt: now,
    payload: {
      id: requestId,
      nodeId,
      providerTurnId: input.seeded.providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: input.seeded.sessionId },
      createdAt: now,
      resolvedAt: null,
    },
  });
  return { requestId, nodeId };
});

const failRunWithUsageLimit = Effect.fn("failRunWithUsageLimit")(function* (input: {
  readonly seeded: SeededTurn;
  readonly key: string;
  readonly resetAt: string;
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const proj = yield* projections.getThreadProjection(input.seeded.threadId);
  const run = proj.runs.find((r) => r.id === input.seeded.runId)!;
  const attempt = proj.attempts.find((a) => a.id === input.seeded.attemptId)!;
  const rootNode = proj.nodes.find((n) => n.id === input.seeded.rootNodeId)!;
  const turn = proj.providerTurns.find((t) => t.id === input.seeded.providerTurnId)!;
  const pThread = proj.providerThreads.find((t) => t.id === input.seeded.providerThreadId)!;
  const failedAt = DateTime.add(now, { seconds: 5 });

  yield* projections.apply({
    id: EventId.make(`${input.key}:ul:turn`),
    type: "provider-turn.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId: input.seeded.rootNodeId,
    occurredAt: failedAt,
    payload: { ...turn, status: "failed", completedAt: failedAt },
  });
  yield* projections.apply({
    id: EventId.make(`${input.key}:ul:attempt`),
    type: "run-attempt.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    occurredAt: failedAt,
    payload: { ...attempt, status: "failed", completedAt: failedAt },
  });
  yield* projections.apply({
    id: EventId.make(`${input.key}:ul:node`),
    type: "node.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId: input.seeded.rootNodeId,
    occurredAt: failedAt,
    payload: { ...rootNode, status: "failed", completedAt: failedAt },
  });
  yield* projections.apply({
    id: EventId.make(`${input.key}:ul:run`),
    type: "run.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId: input.seeded.rootNodeId,
    occurredAt: failedAt,
    payload: { ...run, status: "failed", completedAt: failedAt },
  });
  yield* projections.apply({
    id: EventId.make(`${input.key}:ul:err`),
    type: "turn-item.updated",
    threadId: input.seeded.threadId,
    runId: input.seeded.runId,
    nodeId: input.seeded.rootNodeId,
    occurredAt: failedAt,
    payload: {
      id: TurnItemId.make(`item:${input.key}:ul-err`),
      threadId: input.seeded.threadId,
      runId: input.seeded.runId,
      nodeId: input.seeded.rootNodeId,
      providerThreadId: input.seeded.providerThreadId,
      providerTurnId: input.seeded.providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 10,
      status: "failed",
      title: null,
      startedAt: failedAt,
      completedAt: failedAt,
      updatedAt: failedAt,
      type: "error",
      failure: {
        class: "usage_limit",
        message: "Rate limit hit.",
        code: null,
        retryable: true,
        resetAt: input.resetAt,
      },
    },
  });
  yield* projections.apply({
    id: EventId.make(`${input.key}:ul:pthread`),
    type: "provider-thread.updated",
    threadId: input.seeded.threadId,
    occurredAt: failedAt,
    payload: { ...pThread, status: "idle", updatedAt: failedAt },
  });
});

const postCard = (input: {
  readonly commandId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly requestId: string;
  readonly subject?: string;
  readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}) => ({
  type: "thread.user-input.post" as const,
  commandId: CommandId.make(input.commandId),
  threadId: input.threadId,
  runId: input.runId,
  requestId: RuntimeRequestId.make(input.requestId),
  subject: input.subject ?? "Release target",
  questions: input.questions ?? sampleQuestions,
});

it.effect(
  "A-1 & external boundary: setting defaults off, MCP exposes no t3_ask_user, and external WS/HTTP/CLI command schemas reject thread.user-input.post",
  () =>
    Effect.gen(function* () {
      assert.isFalse(DEFAULT_SERVER_SETTINGS.nonBlockingQuestionCardsEnabled);
      assert.notInclude(Object.keys(MessageToolkit.tools), "t3_ask_user");
      assert.notInclude(
        OrchestrationV2Command.members.map((member) => member.fields.type.literal),
        "thread.user-input.post",
      );

      const candidate: unknown = postCard({
        commandId: "cmd:external-post",
        threadId: ThreadId.make("thread:external"),
        runId: RunId.make("run:external"),
        requestId: "req:external",
      });
      const commandExit = yield* decodeClientCommand(candidate).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(commandExit));

      assert.isDefined(decodeWsDispatchCommand);
      const wsExit = yield* decodeWsDispatchCommand(candidate).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(wsExit));
    }),
);

it.effect(
  "B1, B3, B4, B5, B6: default OFF refuses with nothing written; lineage/state checks, atomic store, idempotent retry, and open-card limit hold",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sharedDb = Layer.succeed(SqlClient.SqlClient, sql);

      // Setting OFF refuses with nothing written.
      const top = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const seeded = yield* seedRunningTurn("post-core");
        const offErr = yield* orchestrator
          .dispatch(
            postCard({
              commandId: "cmd:post-off",
              threadId: seeded.threadId,
              runId: seeded.runId,
              requestId: "ask-user:off",
            }),
          )
          .pipe(Effect.flip);
        assert.include(String(offErr.cause), "disabled");
        assert.lengthOf(
          (yield* projections.getThreadProjection(seeded.threadId)).runtimeRequests,
          0,
        );
        return seeded;
      }).pipe(Effect.provide(makeAskUserLayer(false, sharedDb)));

      // Enable setting for posting tests.
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        // Delegated local child, remote delegated child, and provider-native subagent are refused.
        for (const [label, opts] of [
          ["local-child", { delegatedChildOf: top.threadId }],
          ["remote-child", { remoteDelegatedFrom: true }],
          ["native-child", { providerNativeSubagentOf: top.threadId }],
        ] as const) {
          const child = yield* seedRunningTurn(`post-${label}`, opts);
          const err = yield* orchestrator
            .dispatch(
              postCard({
                commandId: `cmd:post-${label}`,
                threadId: child.threadId,
                runId: child.runId,
                requestId: `ask-user:${label}`,
              }),
            )
            .pipe(Effect.flip);
          assert.include(String(err.cause), "top-level");
          assert.lengthOf(
            (yield* projections.getThreadProjection(child.threadId)).runtimeRequests,
            0,
          );
        }

        // Valid post writes node (countsForRun: false), turn item (subject, responseMode: message), and request (source: agent_tool) in one commit.
        const firstId = RuntimeRequestId.make("ask-user:first");
        const posted = yield* orchestrator.dispatch(
          postCard({
            commandId: "cmd:post-first",
            threadId: top.threadId,
            runId: top.runId,
            requestId: firstId,
            subject: "  Release target  ",
          }),
        );
        assert.deepEqual(
          posted.storedEvents.map(({ event }) => event.type),
          ["node.updated", "turn-item.updated", "runtime-request.updated"],
        );
        const proj = yield* projections.getThreadProjection(top.threadId);
        const node = proj.nodes.find((n) => n.runtimeRequestId === firstId);
        const item = proj.turnItems.find(
          (i) => i.type === "user_input_request" && i.requestId === firstId,
        );
        const req = proj.runtimeRequests.find((r) => r.id === firstId);
        assert.isDefined(node);
        assert.isFalse(node.countsForRun);
        assert.strictEqual(node.status, "waiting");
        assert.strictEqual(item?.type, "user_input_request");
        if (item?.type === "user_input_request") {
          assert.strictEqual(item.responseMode, "message");
          assert.strictEqual(item.subject, "Release target");
        }
        assert.strictEqual(req?.source, "agent_tool");
        assert.strictEqual(req?.subject, "Release target");
        assert.deepEqual(req?.responseCapability, { type: "message" });

        // Idempotent retry of same requestId with a new commandId writes no duplicate.
        const retry = yield* orchestrator.dispatch(
          postCard({
            commandId: "cmd:post-first-retry",
            threadId: top.threadId,
            runId: top.runId,
            requestId: firstId,
            subject: "Release target",
          }),
        );
        assert.lengthOf(retry.storedEvents, 0);
        assert.lengthOf((yield* projections.getThreadProjection(top.threadId)).runtimeRequests, 1);

        // Second open posted card is refused naming the open card's id and subject.
        assert.strictEqual(MAX_OPEN_POSTED_USER_INPUT_CARDS, 1);
        const secondErr = yield* orchestrator
          .dispatch(
            postCard({
              commandId: "cmd:post-second",
              threadId: top.threadId,
              runId: top.runId,
              requestId: "ask-user:second",
              subject: "Another question",
            }),
          )
          .pipe(Effect.flip);
        assert.include(String(secondErr.cause), firstId);
        assert.include(String(secondErr.cause), "Release target");

        // Completing the run leaves the posted card pending; posting on the completed run is refused.
        yield* completeRun(top);
        assert.strictEqual(
          (yield* projections.getRuntimeRequest(top.threadId, firstId))?.status,
          "pending",
        );
        const inactiveErr = yield* orchestrator
          .dispatch(
            postCard({
              commandId: "cmd:post-completed-run",
              threadId: top.threadId,
              runId: top.runId,
              requestId: "ask-user:after-complete",
            }),
          )
          .pipe(Effect.flip);
        assert.include(String(inactiveErr.cause), "not active");
      }).pipe(Effect.provide(makeAskUserLayer(true, sharedDb)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory.pipe(Layer.orDie))),
);

it.effect(
  "schema limits & F-5: internal post refuses disallowed subjects, prefills, >8 options, blank option values, and unanswerable questions; accepts valid cards",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seeded = yield* seedRunningTurn("validation");

      const invalidCases: ReadonlyArray<{
        readonly label: string;
        readonly subject?: string;
        readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
        readonly expectedError: string;
      }> = [
        { label: "newline-in-subject", subject: "Line1\nLine2", expectedError: "single line" },
        { label: "leading-control", subject: "\u0007Alert", expectedError: "single line" },
        { label: "line-separator", subject: "A\u2028B", expectedError: "single line" },
        { label: "too-long-subject", subject: "a".repeat(121), expectedError: "single line" },
        { label: "empty-questions", questions: [], expectedError: "1 to 4" },
        {
          label: "five-questions",
          questions: [1, 2, 3, 4, 5].map((n) => ({ ...sampleQuestions[0]!, id: `q${n}` })),
          expectedError: "1 to 4",
        },
        {
          label: "duplicate-ids",
          questions: [sampleQuestions[0]!, { ...sampleQuestions[0]! }],
          expectedError: "unique ids",
        },
        {
          label: "prefill-nonempty",
          questions: [{ ...sampleQuestions[0]!, initialAnswer: "Staging" }],
          expectedError: "initialAnswer",
        },
        {
          label: "prefill-blank",
          questions: [{ ...sampleQuestions[0]!, options: [], initialAnswer: "" }],
          expectedError: "initialAnswer",
        },
        {
          label: "too-many-options",
          questions: [
            {
              ...sampleQuestions[0]!,
              options: Array.from({ length: 9 }, (_, i) => ({
                label: `Opt ${i + 1}`,
                description: `Option ${i + 1}`,
              })),
            },
          ],
          expectedError: "more than 8",
        },
        {
          label: "blank-option-value",
          questions: [
            {
              ...sampleQuestions[0]!,
              options: [{ label: "Staging", value: "   ", description: "Blank value" }],
            },
          ],
          expectedError: "empty or blank value",
        },
        {
          label: "min-selections-exceeds-options",
          questions: [
            {
              ...sampleQuestions[0]!,
              multiSelect: true,
              required: true,
              minSelections: 3,
            },
          ],
          expectedError: "requires 3 selections",
        },
        {
          label: "no-options-no-custom",
          questions: [
            {
              id: "unanswerable",
              header: "Unanswerable",
              question: "Pick nothing?",
              options: [],
              allowCustomAnswer: false,
            },
          ],
          expectedError: "no usable options",
        },
      ];

      for (const tc of invalidCases) {
        const err = yield* orchestrator
          .dispatch(
            postCard({
              commandId: `cmd:val:${tc.label}`,
              threadId: seeded.threadId,
              runId: seeded.runId,
              requestId: `ask-user:val:${tc.label}`,
              ...(tc.subject === undefined ? {} : { subject: tc.subject }),
              ...(tc.questions === undefined ? {} : { questions: tc.questions }),
            }),
          )
          .pipe(Effect.flip);
        assert.include(String(err.cause), tc.expectedError, tc.label);
      }

      // Free-text-only and optional multi-select questions are valid.
      yield* orchestrator.dispatch(
        postCard({
          commandId: "cmd:val:valid",
          threadId: seeded.threadId,
          runId: seeded.runId,
          requestId: "ask-user:val:valid",
          subject: "Valid card",
          questions: [
            {
              id: "notes",
              header: "Notes",
              question: "Any release notes?",
              options: [],
              required: true,
            },
            {
              id: "flags",
              header: "Flags",
              question: "Optional flags?",
              options: [{ label: "Canary", description: "Roll out canary" }],
              multiSelect: true,
              required: false,
            },
          ],
        }),
      );
    }).pipe(Effect.provide(makeAskUserLayer(true))),
);

it.effect("B7: posted card survives restart recovery without duplication", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sharedDb = Layer.succeed(SqlClient.SqlClient, sql);
    const first = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seeded = yield* seedRunningTurn("restart-persist");
      yield* orchestrator.dispatch(
        postCard({
          commandId: "cmd:restart-post",
          threadId: seeded.threadId,
          runId: seeded.runId,
          requestId: "ask-user:restart-persist",
          subject: "Survive restart",
        }),
      );
      yield* completeRun(seeded);
      return seeded;
    }).pipe(Effect.provide(makeAskUserLayer(true, sharedDb)));

    yield* Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* recovery.recover;
      const proj = yield* projections.getThreadProjection(first.threadId);
      const posted = proj.runtimeRequests.filter(
        (r) => r.id === RuntimeRequestId.make("ask-user:restart-persist"),
      );
      assert.lengthOf(posted, 1);
      assert.strictEqual(posted[0]?.status, "pending");
      assert.strictEqual(posted[0]?.source, "agent_tool");
      assert.strictEqual(posted[0]?.subject, "Survive restart");
    }).pipe(Effect.provide(makeAskUserLayer(false, sharedDb)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory.pipe(Layer.orDie))),
);

it.effect(
  "F-3: cardAnswerEvidence marks agent_tool cards unverified (answer-source-unverified) while provider cards keep verified evidence",
  () =>
    Effect.sync(() => {
      const reqId = RuntimeRequestId.make("req:evidence");
      const cardItem = {
        id: TurnItemId.make("item:evidence"),
        threadId: ThreadId.make("thread:evidence"),
        runId: RunId.make("run:evidence"),
        nodeId: NodeId.make("node:evidence"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting" as const,
        title: "Release target",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request" as const,
        requestId: reqId,
        questions: sampleQuestions,
        responseMode: "message" as const,
      };
      const baseRequest: OrchestrationV2RuntimeRequest = {
        id: reqId,
        nodeId: NodeId.make("node:evidence"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      };
      const verifiedContext = {
        status: "verified" as const,
        environmentId: EnvironmentId.make("env:evidence"),
        ownerLineage: "owner:evidence",
        authKind: "ownerUi" as const,
        transportClass: "direct_local" as const,
        sessionId: ownerSession.sessionId,
      };
      const common = {
        context: verifiedContext,
        agentOriginated: false,
        card: cardItem,
        answers: { target: "Staging" },
        sources: { target: { source: "option" as const, optionIds: ["Staging"] } },
        attachments: undefined,
        digests: new Map<string, string>(),
      };

      const postedEvidence = Orchestrator.cardAnswerEvidence({
        ...common,
        request: { ...baseRequest, source: "agent_tool", subject: "Release target" },
      });
      assert.strictEqual(postedEvidence.status, "unverified");
      if (postedEvidence.status === "unverified") {
        assert.strictEqual(postedEvidence.reason, "answer-source-unverified");
      }

      const providerEvidence = Orchestrator.cardAnswerEvidence({
        ...common,
        request: baseRequest,
      });
      assert.strictEqual(providerEvidence.status, "verified");
    }),
);

it.effect(
  "A-4 (F-16): answering or dismissing an agent_tool card is refused outright for every caller (incl. ownerUi, cliPairing, agent, and Desk binding #273) before any event or effect",
  () => {
    const deskProjectId = ProjectId.make("project:desk-a4");
    const pmProjectId = ProjectId.make("project:pm-a4");
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;

      const desk = yield* seedRunningTurn("desk-a4", { projectId: deskProjectId, completed: true });
      const pm = yield* seedRunningTurn("pm-a4", { projectId: pmProjectId });
      for (const [pId, lead] of [
        [deskProjectId, desk.threadId],
        [pmProjectId, pm.threadId],
      ] as const) {
        yield* sql`INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id)
          VALUES (${pId}, 'Synthetic project', '/fixture', '[]', 'now', 'now', ${lead})`;
      }

      const postedId = RuntimeRequestId.make("ask-user:a4-refuse");
      yield* orchestrator.dispatch(
        postCard({
          commandId: "cmd:a4-post",
          threadId: pm.threadId,
          runId: pm.runId,
          requestId: postedId,
          subject: "Approval check",
        }),
      );

      const postedReq = (yield* projections.getRuntimeRequest(pm.threadId, postedId))!;
      const deskBinding = {
        deskThreadId: desk.threadId,
        cardDigest: deskSha256(
          stableStringify({
            threadId: pm.threadId,
            requestId: postedId,
            questions: sampleQuestions,
          }),
        ),
        expiresAt: DateTime.add(postedReq.createdAt, { hours: 24 }),
      };

      const seqBefore = yield* orchestrator.getThreadEventSequence(pm.threadId);
      const callers: ReadonlyArray<{
        readonly label: string;
        readonly responder: AnsweringClientContext | undefined;
        readonly withDesk?: boolean;
      }> = [
        { label: "ownerUi", responder: humanResponder },
        { label: "cliPairing", responder: cliPairingResponder },
        { label: "agent", responder: agentResponder(pm.threadId) },
        { label: "none", responder: undefined },
        { label: "desk-binding", responder: humanResponder, withDesk: true },
      ];

      for (const caller of callers) {
        const respondCmdId = CommandId.make(`cmd:a4-respond:${caller.label}`);
        const respondErr = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: respondCmdId,
            threadId: pm.threadId,
            requestId: postedId,
            answers: { target: "Staging" },
            createdBy: "user",
            creationSource: "web",
            ...(caller.withDesk ? { deskBinding } : {}),
          })
          .pipe(
            Effect.provideService(AnsweringClient, caller.responder),
            caller.withDesk
              ? Effect.provideService(DeskPmCardSession, ownerSession)
              : (effect) => effect,
            Effect.flip,
          );
        assert.include(String(respondErr.cause), "not enabled yet", `respond:${caller.label}`);
        assert.deepEqual(yield* outbox.listByCommandId(respondCmdId), []);

        const cancelCmdId = CommandId.make(`cmd:a4-cancel:${caller.label}`);
        const cancelErr = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: cancelCmdId,
            threadId: pm.threadId,
            requestId: postedId,
            decision: "cancel",
          })
          .pipe(Effect.provideService(AnsweringClient, caller.responder), Effect.flip);
        assert.include(String(cancelErr.cause), "not enabled yet", `cancel:${caller.label}`);
        assert.deepEqual(yield* outbox.listByCommandId(cancelCmdId), []);

        const dismissCmdId = CommandId.make(`cmd:a4-dismiss:${caller.label}`);
        const dismissErr = yield* orchestrator
          .dispatch({
            type: "thread.user-input.dismiss",
            commandId: dismissCmdId,
            threadId: pm.threadId,
            requestId: postedId,
            ...(caller.withDesk ? { deskBinding } : {}),
          })
          .pipe(
            Effect.provideService(AnsweringClient, caller.responder),
            caller.withDesk
              ? Effect.provideService(DeskPmCardSession, ownerSession)
              : (effect) => effect,
            Effect.flip,
          );
        assert.include(String(dismissErr.cause), "not enabled yet", `dismiss:${caller.label}`);
        assert.deepEqual(yield* outbox.listByCommandId(dismissCmdId), []);
      }

      // Zero events written, card still pending, no answer message created.
      assert.strictEqual(yield* orchestrator.getThreadEventSequence(pm.threadId), seqBefore);
      assert.strictEqual(
        (yield* projections.getRuntimeRequest(pm.threadId, postedId))?.status,
        "pending",
      );
      assert.isUndefined(
        (yield* projections.getThreadProjection(pm.threadId)).messages.find(
          (m) => m.id === MessageId.make(`async-answer:${postedId}`),
        ),
      );

      // Control: a provider-native Codex async card on the same PM thread is still answerable via Desk.
      const codexCard = yield* seedCodexAsyncCard({ seeded: pm, key: "a4-desk-control" });
      const codexReq = (yield* projections.getRuntimeRequest(pm.threadId, codexCard.requestId))!;
      yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("cmd:a4-desk-control"),
          threadId: pm.threadId,
          requestId: codexCard.requestId,
          answers: { target: "Staging" },
          createdBy: "user",
          creationSource: "web",
          deskBinding: {
            deskThreadId: desk.threadId,
            cardDigest: deskSha256(
              stableStringify({
                threadId: pm.threadId,
                requestId: codexCard.requestId,
                questions: sampleQuestions,
              }),
            ),
            expiresAt: DateTime.add(codexReq.createdAt, { hours: 24 }),
          },
        })
        .pipe(
          Effect.provideService(AnsweringClient, humanResponder),
          Effect.provideService(DeskPmCardSession, ownerSession),
        );
      assert.strictEqual(
        (yield* projections.getRuntimeRequest(pm.threadId, codexCard.requestId))?.status,
        "resolved",
      );
    }).pipe(
      Effect.provide(
        makeAskUserLayer(true, undefined, undefined, {
          deskPmQuestionCardsEnabled: true,
          deskPmQuestionAnsweringEnabled: true,
          deskProjectId,
        }),
      ),
    );
  },
);

it.effect.each([false, true] as const)(
  "A-2 (F-15): with setting=%s, provider Codex async cards keep exact main behavior (answer text, unknown keys, passive steer guard, settle, usage-limit, continue)",
  (enabled) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const management = yield* ThreadManagementService.ThreadManagementService;

      // 1. Answer text (no header prefix) and unknown-key handling match main.
      const answerThread = yield* seedRunningTurn(`a2-answer-${enabled}`, { completed: true });
      const card = yield* seedCodexAsyncCard({
        seeded: answerThread,
        key: `a2-answer-${enabled}`,
        questions: [{ ...sampleQuestions[0]!, initialAnswer: "Staging" }],
      });

      // Unknown empty key fails with base message (not "No question has the id").
      const emptyUnknownErr = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`cmd:a2-unknown-empty-${enabled}`),
          threadId: answerThread.threadId,
          requestId: card.requestId,
          answers: { target: "Staging", typo: "   " },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(AnsweringClient, humanResponder), Effect.flip);
      assert.strictEqual(String(emptyUnknownErr.cause), "Answer each question before sending.");

      // Non-empty extra key succeeds as on main and text has exact base format (no [Answer to question card ...] prefix).
      yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`cmd:a2-answer-ok-${enabled}`),
          threadId: answerThread.threadId,
          requestId: card.requestId,
          answers: { target: "Staging", extra: "ignored" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(AnsweringClient, humanResponder));
      const { messages } = yield* projections.getThreadProjection(answerThread.threadId);
      assert.strictEqual(
        messages.find((m) => m.id === MessageId.make(`async-answer:${card.requestId}`))?.text,
        `${sampleQuestions[0]!.question}\nStaging`,
      );

      // 2. Passive steer blocker guard: Codex async card STILL blocks; agent_tool card does NOT.
      const passiveThread = yield* seedRunningTurn(`a2-passive-${enabled}`);
      yield* seedCodexAsyncCard({ seeded: passiveThread, key: `a2-passive-${enabled}` });
      assert.isTrue(
        Orchestrator.hasPassiveSteerBlockers(
          yield* projections.getThreadProjection(passiveThread.threadId),
        ),
      );

      // 3. Settle: with Codex async card open on active turn, own-thread settle still defers (does not refuse immediately).
      const settleRunning = yield* seedRunningTurn(`a2-settle-run-${enabled}`);
      yield* seedCodexAsyncCard({ seeded: settleRunning, key: `a2-settle-run-${enabled}` });
      const deferred = yield* management
        .closeThread({
          action: "settle",
          threadId: settleRunning.threadId,
          commandId: CommandId.make(`cmd:a2-settle-run-${enabled}`),
          byOwnAgent: true,
        })
        .pipe(Effect.provideService(AnsweringClient, agentResponder(settleRunning.threadId)));
      assert.deepEqual(deferred, { settlesWhenTurnEnds: true });

      // On idle thread with Codex async card, agent/auto settle behaves as on main (not blocked).
      const settleIdle = yield* seedRunningTurn(`a2-settle-idle-${enabled}`, { completed: true });
      yield* seedCodexAsyncCard({ seeded: settleIdle, key: `a2-settle-idle-${enabled}` });
      yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`cmd:a2-settle-idle-${enabled}`),
          threadId: settleIdle.threadId,
        })
        .pipe(Effect.provideService(AnsweringClient, agentResponder(settleIdle.threadId)));

      // 4. Usage-limit configure and manual continue are STILL blocked by Codex async card.
      const limitThread = yield* seedRunningTurn(`a2-limit-${enabled}`);
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      yield* failRunWithUsageLimit({
        seeded: limitThread,
        key: `a2-limit-${enabled}`,
        resetAt,
      });
      yield* seedCodexAsyncCard({ seeded: limitThread, key: `a2-limit-${enabled}` });

      const configErr = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`cmd:a2-limit-cfg-${enabled}`),
          threadId: limitThread.threadId,
          limitRecovery: {
            runId: limitThread.runId,
            resetAt,
            autoResume: true,
            snooze: false,
          },
        })
        .pipe(Effect.flip);
      assert.include(String(configErr.cause), "provider limit changed");

      const contErr = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:a2-limit-cont-${enabled}`),
          threadId: limitThread.threadId,
          messageId: MessageId.make(`msg:a2-limit-cont-${enabled}`),
          text: "Continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          manualContinuationOfRunId: limitThread.runId,
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.flip);
      assert.include(String(contErr.cause), "can no longer be resumed");
    }).pipe(Effect.provide(makeAskUserLayer(enabled))),
);

it.effect(
  "agent_tool card rules (B11, B12, B14, B16, F-4): passive steers, usage-limit, manual continue allowed; agent/auto/deferred settle refused; person settle cancels; idle compaction suppressed",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const management = yield* ThreadManagementService.ThreadManagementService;

      // 1. Passive PR wake guard: agent_tool card alone does NOT block; adding a live card blocks.
      const passive = yield* seedRunningTurn("agent-passive");
      yield* orchestrator.dispatch(
        postCard({
          commandId: "cmd:agent-passive-post",
          threadId: passive.threadId,
          runId: passive.runId,
          requestId: "ask-user:agent-passive",
        }),
      );
      assert.isFalse(
        Orchestrator.hasPassiveSteerBlockers(
          yield* projections.getThreadProjection(passive.threadId),
        ),
      );
      yield* seedLiveCard({ seeded: passive, key: "agent-passive-live" });
      assert.isTrue(
        Orchestrator.hasPassiveSteerBlockers(
          yield* projections.getThreadProjection(passive.threadId),
        ),
      );

      // 2. Settle rules (B11 & F-4): own-thread settle refuses immediately for agent_tool card,
      //    defers for live card; idle agent/auto settle refuses; person settle cancels as today.
      const activeSettle = yield* seedRunningTurn("agent-settle-active");
      const activeCardId = RuntimeRequestId.make("ask-user:agent-settle-active");
      yield* orchestrator.dispatch(
        postCard({
          commandId: "cmd:agent-settle-active-post",
          threadId: activeSettle.threadId,
          runId: activeSettle.runId,
          requestId: activeCardId,
        }),
      );
      const immediateErr = yield* management
        .closeThread({
          action: "settle",
          threadId: activeSettle.threadId,
          commandId: CommandId.make("cmd:agent-settle-own"),
          byOwnAgent: true,
        })
        .pipe(
          Effect.provideService(AnsweringClient, agentResponder(activeSettle.threadId)),
          Effect.flip,
        );
      assert.include(String(immediateErr.cause), "open question card");

      // F-4: own-thread settle with a live card (no agent_tool card) still defers.
      const liveSettle = yield* seedRunningTurn("agent-settle-live");
      yield* seedLiveCard({ seeded: liveSettle, key: "agent-settle-live" });
      assert.deepEqual(
        yield* management
          .closeThread({
            action: "settle",
            threadId: liveSettle.threadId,
            commandId: CommandId.make("cmd:agent-settle-live-own"),
            byOwnAgent: true,
          })
          .pipe(Effect.provideService(AnsweringClient, agentResponder(liveSettle.threadId))),
        { settlesWhenTurnEnds: true },
      );

      // Complete run -> agent settle and auto-settle refused; card stays open; idle compaction suppressed.
      yield* completeRun(activeSettle);
      const idleAgentErr = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:agent-settle-idle"),
          threadId: activeSettle.threadId,
        })
        .pipe(
          Effect.provideService(AnsweringClient, agentResponder(activeSettle.threadId)),
          Effect.flip,
        );
      assert.include(String(idleAgentErr.cause), "waiting on an approval or question");

      const autoSettleErr = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("cmd:agent-auto-settle"),
          threadId: activeSettle.threadId,
          snapshotAt: DateTime.add(now, { minutes: 5 }),
        })
        .pipe(Effect.flip);
      assert.include(String(autoSettleErr.cause), "waiting for a runtime request");
      assert.strictEqual(
        (yield* projections.getRuntimeRequest(activeSettle.threadId, activeCardId))?.status,
        "pending",
      );

      // B16: idle compaction stays suppressed while posted card is open.
      const activeProj = yield* projections.getThreadProjection(activeSettle.threadId);
      assert.isNull(
        idleCompactionWindow(activeProj, DateTime.toEpochMillis(DateTime.add(now, { hours: 10 }))),
      );

      // Person settle cancels the posted card and settles cleanly.
      yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:person-settle-idle"),
          threadId: activeSettle.threadId,
        })
        .pipe(Effect.provideService(AnsweringClient, humanResponder));
      assert.strictEqual(
        (yield* projections.getRuntimeRequest(activeSettle.threadId, activeCardId))?.status,
        "resolved",
      );

      // 3. Usage-limit configure, auto-resume, and manual continue succeed with an open agent_tool card alone.
      const limit = yield* seedRunningTurn("agent-limit");
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      yield* orchestrator.dispatch(
        postCard({
          commandId: "cmd:agent-limit-post",
          threadId: limit.threadId,
          runId: limit.runId,
          requestId: "ask-user:agent-limit",
        }),
      );
      yield* failRunWithUsageLimit({ seeded: limit, key: "agent-limit", resetAt });

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("cmd:agent-limit-cfg"),
        threadId: limit.threadId,
        limitRecovery: {
          runId: limit.runId,
          resetAt,
          autoResume: true,
          snooze: false,
        },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:agent-limit-cont"),
        threadId: limit.threadId,
        messageId: MessageId.make("msg:agent-limit-cont"),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: limit.runId,
        createdBy: "user",
        creationSource: "web",
      });
    }).pipe(Effect.provide(makeAskUserLayer(true))),
);

it.effect(
  "B15 & Stop closure: live Stop, idle Stop, completed+background-work Stop, archive, later-run isolation, post-after-Stop refusal, and restart-with-setting-off Stop closure",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sharedDb = Layer.succeed(SqlClient.SqlClient, sql);
      const restartedThread = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        // 1. Live-session Stop closes agent_tool card once in Stop commit; post after Stop refused.
        const live = yield* seedRunningTurn("stop-live", { openSession: true });
        const liveCardId = RuntimeRequestId.make("ask-user:stop-live");
        yield* orchestrator.dispatch(
          postCard({
            commandId: "cmd:stop-live-post",
            threadId: live.threadId,
            runId: live.runId,
            requestId: liveCardId,
          }),
        );
        const liveStop = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop-live-stop"),
          threadId: live.threadId,
        });
        assert.lengthOf(
          liveStop.storedEvents.filter(
            ({ event }) =>
              event.type === "runtime-request.updated" &&
              event.payload.id === liveCardId &&
              event.payload.status === "cancelled",
          ),
          1,
        );
        const afterStopPost = yield* orchestrator
          .dispatch(
            postCard({
              commandId: "cmd:stop-live-post-after",
              threadId: live.threadId,
              runId: live.runId,
              requestId: "ask-user:stop-live-after",
            }),
          )
          .pipe(Effect.flip);
        assert.include(String(afterStopPost.cause), "stopped");

        // 2. Idle completed asking run (`thread.stop`) and completed asking run with background work & gone session (`thread.stop` + `run.interrupt`) close card once.
        const idle = yield* seedRunningTurn("stop-idle-only");
        const idleCardId = RuntimeRequestId.make("ask-user:stop-idle-only");
        yield* orchestrator.dispatch(
          postCard({
            commandId: "cmd:stop-idle-only-post",
            threadId: idle.threadId,
            runId: idle.runId,
            requestId: idleCardId,
          }),
        );
        yield* completeRun(idle);
        const idleStopped = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop-idle-only-stop"),
          threadId: idle.threadId,
        });
        assert.lengthOf(
          idleStopped.storedEvents.filter(
            ({ event }) =>
              event.type === "runtime-request.updated" &&
              event.payload.id === idleCardId &&
              event.payload.status === "cancelled",
          ),
          1,
        );
        assert.strictEqual(
          (yield* projections.getRuntimeRequest(idle.threadId, idleCardId))?.status,
          "cancelled",
        );

        for (const route of ["thread.stop", "run.interrupt"] as const) {
          const bg = yield* seedRunningTurn(`stop-bg-${route}`);
          const cardId = RuntimeRequestId.make(`ask-user:stop-bg-${route}`);
          yield* orchestrator.dispatch(
            postCard({
              commandId: `cmd:stop-bg-post-${route}`,
              threadId: bg.threadId,
              runId: bg.runId,
              requestId: cardId,
            }),
          );
          yield* completeRun(bg);
          const bgPThread = (yield* projections.getThreadProjection(bg.threadId))
            .providerThreads[0]!;
          yield* projections.apply({
            id: EventId.make(`stop-bg-task:${route}`),
            type: "provider-thread.updated",
            threadId: bg.threadId,
            occurredAt: DateTime.add(now, { seconds: 12 }),
            payload: {
              ...bgPThread,
              pendingBackgroundTasks: [{ taskId: `bg:${route}`, kind: "background_task" }],
            },
          });
          const stopped = yield* orchestrator.dispatch(
            route === "thread.stop"
              ? {
                  type: "thread.stop",
                  commandId: CommandId.make(`cmd:stop-bg-${route}`),
                  threadId: bg.threadId,
                }
              : {
                  type: "run.interrupt",
                  commandId: CommandId.make(`cmd:stop-bg-${route}`),
                  threadId: bg.threadId,
                  runId: bg.runId,
                },
          );
          assert.lengthOf(
            stopped.storedEvents.filter(
              ({ event }) =>
                event.type === "runtime-request.updated" &&
                event.payload.id === cardId &&
                event.payload.status === "cancelled",
            ),
            1,
          );
          assert.strictEqual(
            (yield* projections.getRuntimeRequest(bg.threadId, cardId))?.status,
            "cancelled",
          );
        }

        // 3. Stop on a later run leaves an earlier run's agent_tool card open; archive cancels it.
        const later = yield* seedRunningTurn("stop-later");
        const earlierCardId = RuntimeRequestId.make("ask-user:stop-earlier");
        yield* orchestrator.dispatch(
          postCard({
            commandId: "cmd:stop-earlier-post",
            threadId: later.threadId,
            runId: later.runId,
            requestId: earlierCardId,
          }),
        );
        yield* completeRun(later);
        const run2Id = RunId.make("run:stop-later:2");
        const node2Id = NodeId.make("node:stop-later:2");
        yield* projections.apply({
          id: EventId.make("stop-later:run2"),
          type: "run.created",
          threadId: later.threadId,
          occurredAt: DateTime.add(now, { seconds: 20 }),
          payload: {
            id: run2Id,
            threadId: later.threadId,
            ordinal: 2,
            providerInstanceId: codexInstanceId,
            modelSelection: codexSelection,
            providerThreadId: later.providerThreadId,
            userMessageId: MessageId.make("msg:stop-later:2"),
            rootNodeId: node2Id,
            activeAttemptId: null,
            status: "completed",
            requestedAt: DateTime.add(now, { seconds: 20 }),
            startedAt: DateTime.add(now, { seconds: 20 }),
            completedAt: DateTime.add(now, { seconds: 25 }),
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop-later-run2"),
          threadId: later.threadId,
        });
        assert.strictEqual(
          (yield* projections.getRuntimeRequest(later.threadId, earlierCardId))?.status,
          "pending",
        );
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd:stop-later-archive"),
          threadId: later.threadId,
        });
        assert.strictEqual(
          (yield* projections.getRuntimeRequest(later.threadId, earlierCardId))?.status,
          "cancelled",
        );

        // 4. Card posted while setting ON, persisted, then Orchestrator restarts with setting OFF -> Stop still closes it.
        const persisted = yield* seedRunningTurn("stop-restarted");
        const persistedCardId = RuntimeRequestId.make("ask-user:stop-restarted");
        yield* orchestrator.dispatch(
          postCard({
            commandId: "cmd:stop-restarted-post",
            threadId: persisted.threadId,
            runId: persisted.runId,
            requestId: persistedCardId,
          }),
        );
        yield* completeRun(persisted);
        return { threadId: persisted.threadId, cardId: persistedCardId };
      }).pipe(Effect.provide(makeAskUserLayer(true, sharedDb)));

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop-restarted-stop"),
          threadId: restartedThread.threadId,
        });
        assert.strictEqual(
          (yield* projections.getRuntimeRequest(restartedThread.threadId, restartedThread.cardId))
            ?.status,
          "cancelled",
        );
      }).pipe(Effect.provide(makeAskUserLayer(false, sharedDb)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory.pipe(Layer.orDie))),
);

it.effect(
  "F-2/F-13 controls: Codex async card Stop matches main (idle Stop leaves open; live Stop closes in settleInterruptedRun)",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const idle = yield* seedRunningTurn("codex-stop-idle", { completed: true });
      const idleCard = yield* seedCodexAsyncCard({ seeded: idle, key: "codex-stop-idle" });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("cmd:codex-stop-idle"),
        threadId: idle.threadId,
      });
      assert.strictEqual(
        (yield* projections.getRuntimeRequest(idle.threadId, idleCard.requestId))?.status,
        "pending",
      );

      const live = yield* seedRunningTurn("codex-stop-live", { openSession: true });
      const liveCard = yield* seedCodexAsyncCard({ seeded: live, key: "codex-stop-live" });
      const liveStop = yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("cmd:codex-stop-live"),
        threadId: live.threadId,
      });
      assert.lengthOf(
        liveStop.storedEvents.filter(({ event }) => event.type === "runtime-request.updated"),
        0,
      );
      assert.strictEqual(
        (yield* projections.getRuntimeRequest(live.threadId, liveCard.requestId))?.status,
        "pending",
      );
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("cmd:codex-stop-live-settle"),
        threadId: live.threadId,
        providerThreadId: live.providerThreadId,
        providerTurnId: live.providerTurnId,
      });
      assert.strictEqual(
        (yield* projections.getRuntimeRequest(live.threadId, liveCard.requestId))?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(makeAskUserLayer(false))),
);

it.effect(
  "A-3 (F-17) & F-14: idle Stop with setting off and no agent_tool card, and prepared-run.retry cancelled Stop marker, make zero runtimeRequests reads",
  () => {
    const reads: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;

      // 1. A-3 / F-17: idle Stop on thread with no agent_tool card and setting off makes 0 runtimeRequests reads.
      const idle = yield* seedRunningTurn("f17-idle-stop", { completed: true });
      reads.length = 0;
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("cmd:f17-idle-stop"),
        threadId: idle.threadId,
      });
      assert.deepEqual(
        reads.filter((fields) => fields.includes("runtimeRequests")),
        [],
      );

      // 2. F-14: prepared-run.retry emits a cancelled run_interrupt_request and makes 0 runtimeRequests reads.
      const threadId = ThreadId.make("thread:f14-retry");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:f14-create"),
        threadId,
        projectId,
        title: "Retry prep",
        modelSelection: codexSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const prepared = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:f14-prepare"),
        threadId,
        messageId: MessageId.make("msg:f14-prepare"),
        text: "Prepare workspace",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "user",
        creationSource: "web",
      });
      const created = prepared.storedEvents.find(
        ({ event }) => event.type === "run.created",
      )?.event;
      if (created?.type !== "run.created") throw new Error("Expected a deferred run");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("cmd:f14-stop"),
        threadId,
      });
      reads.length = 0;
      const retry = yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("cmd:f14-retry"),
        threadId,
        runId: created.payload.id,
      });
      const marker = retry.storedEvents.find(
        ({ event }) =>
          event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request",
      )?.event;
      assert.isTrue(marker?.type === "turn-item.updated" && marker.payload.status === "cancelled");
      assert.deepEqual(
        reads.filter((fields) => fields.includes("runtimeRequests")),
        [],
      );
    }).pipe(
      Effect.provide(
        makeAskUserLayer(false, undefined, (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) =>
            Effect.sync(() => {
              reads.push(fields);
            }).pipe(Effect.andThen(store.getThreadRecords(threadId, fields, filter))),
        })),
      ),
    );
  },
);
