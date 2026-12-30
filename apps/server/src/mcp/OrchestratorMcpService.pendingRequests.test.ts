import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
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
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpThreadListResponse,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as McpServer from "effect/ai/McpServer";
import * as McpSchema from "effect/ai/McpSchema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:pending-requests");
const baseNow = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("openSession unused"),
} as unknown as ProviderAdapter.ProviderAdapter["Service"];

const clientScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env:pending-requests"),
  requestNamespace: "client:pending-requests",
  thread: undefined,
  client: { sessionId: "session:pending-requests", label: "Health check", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

function unusedService<S>(name: string): S {
  return new Proxy(
    {},
    {
      get: (_target, prop) => () => Effect.die(`Unused ${name}.${String(prop)}`),
    },
  ) as S;
}

function makeLayer() {
  const databaseLayer = SqlitePersistence.layerMemory;
  const adaptersLayer = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const nodeLayer = Layer.mergeAll(
    databaseLayer,
    NodeServices.layer,
    NodeCrypto.layer,
    FetchHttpClient.layer,
    ProviderRegistry.layerEmpty,
  );
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-pending-requests-",
  }).pipe(Layer.provideMerge(nodeLayer));
  const identityLayer = ServerEnvironment.layerIdentity.pipe(Layer.provideMerge(configLayer));
  const settingsLayer = Layer.mergeAll(
    ServerSettings.layerTest(),
    ManagedPolicy.layerTest(),
    GitVcsDriver.layer,
    VcsProcess.layer,
    ServerSecretStore.layer,
  ).pipe(Layer.provideMerge(identityLayer));
  const envLayer = Layer.mergeAll(ServerEnvironment.layer, SecretResolver.layer).pipe(
    Layer.provideMerge(settingsLayer),
  );
  const projectionLayer = ProjectionStore.layer.pipe(Layer.provide(envLayer));
  const orchestratorLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "pending-requests" },
    adaptersLayer,
    { databaseLayer, runEffectWorker: false },
  ).pipe(Layer.provide(envLayer));
  const threadManagementLayer = ThreadManagementService.layer.pipe(
    Layer.provide(orchestratorLayer),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(envLayer))),
    Layer.provide(envLayer),
  );
  const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
    ...unusedService<ProjectService.ProjectService["Service"]>("ProjectService"),
    getById: (id) =>
      id === projectId
        ? Effect.succeedSome({
            id: projectId,
            title: "Pending Requests Project",
            workspaceRoot: "/projects/pending-requests",
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            deletedAt: null,
          })
        : Effect.succeedNone,
  });
  const secretRequestsLayer = SecretRequests.layer.pipe(
    Layer.provide(threadManagementLayer),
    Layer.provide(envLayer),
  );
  const peerLinksLayer = PeerLinks.layer.pipe(Layer.provide(envLayer));
  const peerMcpClientLayer = PeerMcpClient.layer.pipe(
    Layer.provide(peerLinksLayer),
    Layer.provide(envLayer),
  );
  const peerForwardingLayer = PeerForwarding.layer.pipe(
    Layer.provide(peerMcpClientLayer),
    Layer.provide(peerLinksLayer),
    Layer.provide(threadManagementLayer),
    Layer.provide(envLayer),
  );
  const peerLinkRequestsLayer = PeerLinkRequests.layer.pipe(
    Layer.provide(peerLinksLayer),
    Layer.provide(threadManagementLayer),
    Layer.provide(envLayer),
  );
  const mcpDeps = Layer.mergeAll(
    envLayer,
    projectionLayer,
    orchestratorLayer,
    threadManagementLayer,
    projectServiceLayer,
    adaptersLayer,
    secretRequestsLayer,
    peerLinksLayer,
    peerMcpClientLayer,
    peerForwardingLayer,
    peerLinkRequestsLayer,
    Layer.succeed(
      ThreadLaunchService.ThreadLaunchService,
      unusedService<ThreadLaunchService.ThreadLaunchService["Service"]>("ThreadLaunchService"),
    ),
    Layer.succeed(
      ScheduledTaskService.ScheduledTaskService,
      unusedService<ScheduledTaskService.ScheduledTaskService["Service"]>("ScheduledTaskService"),
    ),
    Layer.succeed(
      RemoteDelegation.RemoteDelegation,
      unusedService<RemoteDelegation.RemoteDelegation["Service"]>("RemoteDelegation"),
    ),
    Layer.mock(ThreadHandoff.ThreadHandoff)({}),
    Layer.mock(HandoffImport.HandoffImport)({}),
  );
  const mcpServiceLayer = OrchestratorMcpService.layer.pipe(Layer.provide(mcpDeps));
  const toolkitLayer = McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(mcpDeps),
  );
  return Layer.mergeAll(mcpDeps, mcpServiceLayer, toolkitLayer);
}

const seedThreadWithRun = Effect.fn("seedThreadWithRun")(function* (input: {
  readonly scope: string;
  readonly runStatus?: OrchestrationV2Run["status"];
  readonly parentThreadId?: ThreadId;
  readonly relationshipToParent?: "subagent";
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${input.scope}`);
  const sessionId = ProviderSessionId.make(`session:${input.scope}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${input.scope}`);
  const runId = RunId.make(`run:${input.scope}`);
  const attemptId = RunAttemptId.make(`attempt:${input.scope}`);
  const rootNodeId = NodeId.make(`node:${input.scope}`);
  const providerTurnId = ProviderTurnId.make(`provider-turn:${input.scope}`);
  const runStatus = input.runStatus ?? "waiting";

  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${input.scope}`),
    threadId,
    projectId,
    title: input.scope,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(input.parentThreadId === undefined
      ? {}
      : {
          lineage: {
            parentThreadId: input.parentThreadId,
            relationshipToParent: input.relationshipToParent ?? "subagent",
            rootThreadId: input.parentThreadId,
          },
        }),
    createdBy: "user",
    creationSource: "web",
  });

  yield* projections.apply({
    id: EventId.make(`${input.scope}:session`),
    type: "provider-session.attached",
    threadId,
    occurredAt: baseNow,
    payload: {
      id: sessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/projects/pending-requests",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: baseNow,
      updatedAt: baseNow,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${input.scope}:provider-thread`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: baseNow,
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: `native:${input.scope}`, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: baseNow,
      updatedAt: baseNow,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${input.scope}:run`),
    type: "run.created",
    threadId,
    occurredAt: baseNow,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make(`message:${input.scope}`),
      rootNodeId,
      activeAttemptId: attemptId,
      status: runStatus,
      requestedAt: baseNow,
      startedAt: baseNow,
      completedAt: runStatus === "completed" ? baseNow : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${input.scope}:node`),
    type: "node.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    occurredAt: baseNow,
    payload: {
      id: rootNodeId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: runStatus === "completed" ? "completed" : "running",
      countsForRun: true,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: baseNow,
      completedAt: runStatus === "completed" ? baseNow : null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${input.scope}:turn`),
    type: "provider-turn.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    occurredAt: baseNow,
    payload: {
      id: providerTurnId,
      providerThreadId,
      nodeId: rootNodeId,
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: runStatus === "completed" ? "completed" : "running",
      startedAt: baseNow,
      completedAt: runStatus === "completed" ? baseNow : null,
    },
  });

  return { threadId, sessionId, providerThreadId, runId, rootNodeId, providerTurnId };
});

const applyRuntimeRequest = (input: {
  readonly eventId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly providerTurnId: ProviderTurnId;
  readonly sessionId: ProviderSessionId;
  readonly requestId: RuntimeRequestId;
  readonly kind: OrchestrationV2RuntimeRequest["kind"];
  readonly status: OrchestrationV2RuntimeRequest["status"];
  readonly createdAt: string;
  readonly resolvedAt?: string | null;
}) =>
  ProjectionStore.ProjectionStoreV2.pipe(
    Effect.flatMap((projections) =>
      projections.apply({
        id: EventId.make(input.eventId),
        type: "runtime-request.updated",
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.nodeId,
        occurredAt: DateTime.makeUnsafe(input.resolvedAt ?? input.createdAt),
        payload: {
          id: input.requestId,
          nodeId: input.nodeId,
          providerTurnId: input.providerTurnId,
          nativeRequestRef: null,
          kind: input.kind,
          status: input.status,
          responseCapability: { type: "live", providerSessionId: input.sessionId },
          createdAt: DateTime.makeUnsafe(input.createdAt),
          resolvedAt: input.resolvedAt ? DateTime.makeUnsafe(input.resolvedAt) : null,
          ...(input.status === "resolved" ? { decision: "accept" as const } : {}),
        },
      }),
    ),
  );

const applySecretCard = (input: {
  readonly eventId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly turnItemId: TurnItemId;
  readonly ordinal: number;
  readonly secretStatus: "pending" | "saved" | "declined" | "cancelled";
  readonly startedAt: string;
  readonly updatedAt?: string;
}) => {
  const started = DateTime.makeUnsafe(input.startedAt);
  const updated = DateTime.makeUnsafe(input.updatedAt ?? input.startedAt);
  const item: OrchestrationV2TurnItem = {
    id: input.turnItemId,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status:
      input.secretStatus === "pending"
        ? "waiting"
        : input.secretStatus === "saved"
          ? "completed"
          : "cancelled",
    title: "Production API key",
    startedAt: started,
    completedAt: input.secretStatus === "pending" ? null : updated,
    updatedAt: updated,
    type: "secret_request",
    label: "Top secret label that must not leak",
    reason: "Sensitive reason that must not leak",
    secretStatus: input.secretStatus,
  };
  return ProjectionStore.ProjectionStoreV2.pipe(
    Effect.flatMap((projections) =>
      projections.apply({
        id: EventId.make(input.eventId),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.nodeId,
        occurredAt: updated,
        payload: item,
      }),
    ),
  );
};

it.effect(
  "t3_thread_read and t3_thread_list return sorted approval, user-input and secret pending requests without payload leaks, and update atomically on resolution and cancellation",
  () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const main = yield* seedThreadWithRun({ scope: "main" });
      const empty = yield* seedThreadWithRun({ scope: "empty", runStatus: "completed" });

      // Approval created at T+20s (permission), user-input at T+10s, secret at T+10s (tie-breaks by requestId),
      // plus another approval (mcp-elicitation) at T+30s.
      const userInputId = RuntimeRequestId.make("req-b-user-input");
      const secretCardId = TurnItemId.make("req-a-secret-card");
      const approvalId = RuntimeRequestId.make("req-c-approval");
      const elicitationId = RuntimeRequestId.make("req-d-elicitation");
      const ignoredAuthRefreshId = RuntimeRequestId.make("req-e-auth-refresh");
      const ignoredDynamicToolId = RuntimeRequestId.make("req-f-dynamic-tool");

      // Also attach turn items with sensitive prompt/question text to verify none of it leaks.
      yield* projections.apply({
        id: EventId.make("main:approval-item"),
        type: "turn-item.updated",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T10:00:20.000Z"),
        payload: {
          id: TurnItemId.make("turn-item:approval"),
          threadId: main.threadId,
          runId: main.runId,
          nodeId: main.rootNodeId,
          providerThreadId: main.providerThreadId,
          providerTurnId: main.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Approve command",
          startedAt: DateTime.makeUnsafe("2026-12-01T10:00:20.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-12-01T10:00:20.000Z"),
          type: "approval_request",
          requestId: approvalId,
          requestKind: "command",
          prompt: "rm -rf /secret/prompt",
          reason: "Must not leak",
        },
      });
      yield* projections.apply({
        id: EventId.make("main:question-item"),
        type: "turn-item.updated",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T10:00:10.000Z"),
        payload: {
          id: TurnItemId.make("turn-item:question"),
          threadId: main.threadId,
          runId: main.runId,
          nodeId: main.rootNodeId,
          providerThreadId: main.providerThreadId,
          providerTurnId: main.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "waiting",
          title: "User question",
          startedAt: DateTime.makeUnsafe("2026-12-01T10:00:10.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-12-01T10:00:10.000Z"),
          type: "user_input_request",
          requestId: userInputId,
          questions: [
            {
              id: "q1",
              header: "Private header",
              question: "Private question text",
              options: [{ label: "Yes", description: "Allow" }],
            },
          ],
        },
      });
      // Waiting link_request card must NOT be reported as a secret request.
      yield* projections.apply({
        id: EventId.make("main:link-item"),
        type: "turn-item.updated",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T10:00:05.000Z"),
        payload: {
          id: TurnItemId.make("turn-item:link"),
          threadId: main.threadId,
          runId: main.runId,
          nodeId: main.rootNodeId,
          providerThreadId: main.providerThreadId,
          providerTurnId: main.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "waiting",
          title: "Link machine",
          startedAt: DateTime.makeUnsafe("2026-12-01T10:00:05.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-12-01T10:00:05.000Z"),
          type: "link_request",
          reason: "Link another server",
          linkStatus: "pending",
        },
      });

      yield* applyRuntimeRequest({
        eventId: "main:req:approval",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: approvalId,
        kind: "command",
        status: "pending",
        createdAt: "2026-12-01T10:00:20.000Z",
      });
      yield* applyRuntimeRequest({
        eventId: "main:req:user-input",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: userInputId,
        kind: "user_input",
        status: "pending",
        createdAt: "2026-12-01T10:00:10.000Z",
      });
      yield* applyRuntimeRequest({
        eventId: "main:req:elicitation",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: elicitationId,
        kind: "mcp-elicitation",
        status: "pending",
        createdAt: "2026-12-01T10:00:30.000Z",
      });
      yield* applyRuntimeRequest({
        eventId: "main:req:auth-refresh",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: ignoredAuthRefreshId,
        kind: "auth_refresh",
        status: "pending",
        createdAt: "2026-12-01T10:00:01.000Z",
      });
      yield* applyRuntimeRequest({
        eventId: "main:req:dynamic-tool",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: ignoredDynamicToolId,
        kind: "dynamic_tool_call",
        status: "pending",
        createdAt: "2026-12-01T10:00:02.000Z",
      });
      yield* applySecretCard({
        eventId: "main:req:secret",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerThreadId: main.providerThreadId,
        providerTurnId: main.providerTurnId,
        turnItemId: secretCardId,
        ordinal: 4,
        secretStatus: "pending",
        startedAt: "2026-12-01T10:00:10.000Z",
        // Updated later, but createdAt stays startedAt.
        updatedAt: "2026-12-01T10:00:25.000Z",
      });

      const read1 = yield* mcp.readThread(clientScope, { threadId: main.threadId });
      expect(read1.thread.pendingRequests).toEqual([
        { requestId: secretCardId, kind: "secret", createdAt: "2026-12-01T10:00:10.000Z" },
        { requestId: userInputId, kind: "user-input", createdAt: "2026-12-01T10:00:10.000Z" },
        { requestId: approvalId, kind: "approval", createdAt: "2026-12-01T10:00:20.000Z" },
        { requestId: elicitationId, kind: "approval", createdAt: "2026-12-01T10:00:30.000Z" },
      ]);
      expect(read1.thread.pendingRequestCount).toBe(read1.thread.pendingRequests?.length);
      expect(read1.thread.pendingRequestCount).toBe(4);
      // Assert exact keys on every entry to ensure no payload, prompt, question text or secret label leaks.
      for (const entry of read1.thread.pendingRequests ?? []) {
        expect(Object.keys(entry).toSorted()).toEqual(["createdAt", "kind", "requestId"]);
      }

      const list1 = yield* mcp.listThreads(clientScope, { projectId });
      const listMain1 = list1.threads.find((row) => row.threadId === main.threadId);
      const listEmpty1 = list1.threads.find((row) => row.threadId === empty.threadId);
      expect(listMain1?.pendingRequestCount).toBe(4);
      expect(listMain1?.oldestPendingRequestAt).toBe("2026-12-01T10:00:10.000Z");
      expect(listEmpty1?.pendingRequestCount).toBe(0);
      expect(listEmpty1?.oldestPendingRequestAt).toBeNull();

      // Cancel the secret card and resolve the user-input request -> oldest moves to T+20s.
      yield* applySecretCard({
        eventId: "main:req:secret:cancel",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerThreadId: main.providerThreadId,
        providerTurnId: main.providerTurnId,
        turnItemId: secretCardId,
        ordinal: 4,
        secretStatus: "cancelled",
        startedAt: "2026-12-01T10:00:10.000Z",
        updatedAt: "2026-12-01T10:01:00.000Z",
      });
      yield* applyRuntimeRequest({
        eventId: "main:req:user-input:resolve",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: userInputId,
        kind: "user_input",
        status: "resolved",
        createdAt: "2026-12-01T10:00:10.000Z",
        resolvedAt: "2026-12-01T10:01:01.000Z",
      });

      const read2 = yield* mcp.readThread(clientScope, { threadId: main.threadId });
      expect(read2.thread.pendingRequests).toEqual([
        { requestId: approvalId, kind: "approval", createdAt: "2026-12-01T10:00:20.000Z" },
        { requestId: elicitationId, kind: "approval", createdAt: "2026-12-01T10:00:30.000Z" },
      ]);
      expect(read2.thread.pendingRequestCount).toBe(2);

      const list2 = yield* mcp.listThreads(clientScope, { projectId });
      const listMain2 = list2.threads.find((row) => row.threadId === main.threadId);
      expect(listMain2?.pendingRequestCount).toBe(2);
      expect(listMain2?.oldestPendingRequestAt).toBe("2026-12-01T10:00:20.000Z");

      // Resolve and cancel the remaining requests -> empty list, count 0, oldestPendingRequestAt null.
      yield* applyRuntimeRequest({
        eventId: "main:req:approval:resolve",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: approvalId,
        kind: "command",
        status: "resolved",
        createdAt: "2026-12-01T10:00:20.000Z",
        resolvedAt: "2026-12-01T10:01:02.000Z",
      });
      yield* applyRuntimeRequest({
        eventId: "main:req:elicitation:cancel",
        threadId: main.threadId,
        runId: main.runId,
        nodeId: main.rootNodeId,
        providerTurnId: main.providerTurnId,
        sessionId: main.sessionId,
        requestId: elicitationId,
        kind: "mcp-elicitation",
        status: "cancelled",
        createdAt: "2026-12-01T10:00:30.000Z",
        resolvedAt: "2026-12-01T10:01:03.000Z",
      });

      const read3 = yield* mcp.readThread(clientScope, { threadId: main.threadId });
      expect(read3.thread.pendingRequests).toEqual([]);
      expect(read3.thread.pendingRequestCount).toBe(0);

      const list3 = yield* mcp.listThreads(clientScope, { projectId });
      const listMain3 = list3.threads.find((row) => row.threadId === main.threadId);
      expect(listMain3?.pendingRequestCount).toBe(0);
      expect(listMain3?.oldestPendingRequestAt).toBeNull();
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "pending requests stay per-thread (no rollup from delegated children) and ignore secret cards on terminal runs",
  () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const parent = yield* seedThreadWithRun({ scope: "parent" });
      const child = yield* seedThreadWithRun({
        scope: "child",
        parentThreadId: parent.threadId,
        relationshipToParent: "subagent",
      });
      const completed = yield* seedThreadWithRun({
        scope: "completed-stale-secret",
        runStatus: "completed",
      });

      const childApprovalId = RuntimeRequestId.make("req-child-approval");
      const childSecretId = TurnItemId.make("turn-item:secret-request:child");
      yield* applyRuntimeRequest({
        eventId: "child:req:approval",
        threadId: child.threadId,
        runId: child.runId,
        nodeId: child.rootNodeId,
        providerTurnId: child.providerTurnId,
        sessionId: child.sessionId,
        requestId: childApprovalId,
        kind: "permission",
        status: "pending",
        createdAt: "2026-12-01T10:05:00.000Z",
      });
      yield* applySecretCard({
        eventId: "child:req:secret",
        threadId: child.threadId,
        runId: child.runId,
        nodeId: child.rootNodeId,
        providerThreadId: child.providerThreadId,
        providerTurnId: child.providerTurnId,
        turnItemId: childSecretId,
        ordinal: 1,
        secretStatus: "pending",
        startedAt: "2026-12-01T10:04:00.000Z",
      });
      // Stale secret card on a completed run must not count as pending.
      yield* applySecretCard({
        eventId: "completed:req:stale-secret",
        threadId: completed.threadId,
        runId: completed.runId,
        nodeId: completed.rootNodeId,
        providerThreadId: completed.providerThreadId,
        providerTurnId: completed.providerTurnId,
        turnItemId: TurnItemId.make("turn-item:secret-request:stale"),
        ordinal: 1,
        secretStatus: "pending",
        startedAt: "2026-12-01T10:03:00.000Z",
      });

      // Parent read & subagent read from parent's own scope (exercises both loadReadableThread branches).
      const parentScope: McpInvocationContext.McpInvocationScope = {
        ...clientScope,
        client: undefined,
        thread: {
          threadId: parent.threadId,
          providerSessionId: parent.sessionId,
          providerInstanceId: instanceId,
        },
      };
      const parentRead = yield* mcp.readThread(parentScope, { threadId: parent.threadId });
      expect(parentRead.thread.pendingRequestCount).toBe(0);
      expect(parentRead.thread.pendingRequests).toEqual([]);

      const childRead = yield* mcp.readThread(parentScope, { threadId: child.threadId });
      expect(childRead.thread.pendingRequestCount).toBe(2);
      expect(childRead.thread.pendingRequests).toEqual([
        { requestId: childSecretId, kind: "secret", createdAt: "2026-12-01T10:04:00.000Z" },
        { requestId: childApprovalId, kind: "approval", createdAt: "2026-12-01T10:05:00.000Z" },
      ]);

      const completedRead = yield* mcp.readThread(clientScope, { threadId: completed.threadId });
      expect(completedRead.thread.pendingRequestCount).toBe(0);
      expect(completedRead.thread.pendingRequests).toEqual([]);

      const listed = yield* mcp.listThreads(clientScope, { projectId, includeSubagents: true });
      const parentRow = listed.threads.find((row) => row.threadId === parent.threadId);
      const childRow = listed.threads.find((row) => row.threadId === child.threadId);
      const completedRow = listed.threads.find((row) => row.threadId === completed.threadId);
      expect(parentRow?.pendingRequestCount).toBe(0);
      expect(parentRow?.oldestPendingRequestAt).toBeNull();
      expect(childRow?.pendingRequestCount).toBe(2);
      expect(childRow?.oldestPendingRequestAt).toBe("2026-12-01T10:04:00.000Z");
      expect(completedRow?.pendingRequestCount).toBe(0);
      expect(completedRow?.oldestPendingRequestAt).toBeNull();
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "MCP tool handlers expose pendingRequestCount, oldestPendingRequestAt (summary and full) and pendingRequests",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const seeded = yield* seedThreadWithRun({ scope: "toolkit" });
      const secretId = TurnItemId.make("turn-item:secret-request:toolkit");
      yield* applySecretCard({
        eventId: "toolkit:req:secret",
        threadId: seeded.threadId,
        runId: seeded.runId,
        nodeId: seeded.rootNodeId,
        providerThreadId: seeded.providerThreadId,
        providerTurnId: seeded.providerTurnId,
        turnItemId: secretId,
        ordinal: 1,
        secretStatus: "pending",
        startedAt: "2026-12-01T10:15:00.000Z",
      });

      const mcpClient = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "health-check", version: "1.0.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "health-check", version: "1.0.0" },
        },
        getClient: Effect.die("unused"),
      });
      const callTool = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );

      const summaryList = yield* callTool("t3_thread_list", { projectId });
      expect(summaryList.isError).toBe(false);
      const summaryContent =
        summaryList.structuredContent as typeof OrchestratorMcpThreadListResponse.Type;
      expect(summaryContent.threads[0]?.pendingRequestCount).toBe(1);
      expect(summaryContent.threads[0]?.oldestPendingRequestAt).toBe("2026-12-01T10:15:00.000Z");

      const fullList = yield* callTool("t3_thread_list", { projectId, detail: "full" });
      expect(fullList.isError).toBe(false);
      const fullContent =
        fullList.structuredContent as typeof OrchestratorMcpThreadListResponse.Type;
      expect(fullContent.threads[0]?.pendingRequestCount).toBe(1);
      expect(fullContent.threads[0]?.oldestPendingRequestAt).toBe("2026-12-01T10:15:00.000Z");

      const readResult = yield* callTool("t3_thread_read", { threadId: seeded.threadId });
      expect(readResult.isError).toBe(false);
      const readContent = readResult.structuredContent as OrchestratorMcpThreadReadResult;
      expect(readContent.thread.pendingRequestCount).toBe(1);
      expect(readContent.thread.pendingRequests).toEqual([
        { requestId: secretId, kind: "secret", createdAt: "2026-12-01T10:15:00.000Z" },
      ]);
      expect(Object.keys(readContent.thread.pendingRequests?.[0] ?? {}).toSorted()).toEqual([
        "createdAt",
        "kind",
        "requestId",
      ]);
    }).pipe(Effect.provide(makeLayer())),
);
