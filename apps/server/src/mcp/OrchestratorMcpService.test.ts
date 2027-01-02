import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ScheduledTaskId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isLiveSubagentShell,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpTarget,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpThreadListResult,
  OrchestratorMcpListScheduledTasksResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeLocalFileTracer, type TraceRecord } from "@t3tools/shared/observability";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeProviderThread,
  makeRun as makePersistedRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  layerOpenCodeConfig,
  layerOpenCodeEnrollment,
} from "../../testkit/OpenCodeProjectFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { PrivateWorkspacePreparation } from "../orchestration-v2/UserInputProvenance.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import {
  deriveOpenCodePrivateReceiptKey,
  OPENCODE_PRIVATE_SANDBOX_MODE,
  OpenCodePrivateAdmissionTestHooks,
} from "../provider/OpenCodePrivateAdmission.ts";
import * as OpenCodePrivateAdmissionStore from "../provider/OpenCodePrivateAdmissionStore.ts";
import { OPENCODE_PROJECT_REFUSAL } from "../provider/OpenCodeProjectPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode, taskPrompt } from "./delegatedTaskModes.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecretRequests from "../secrets/SecretRequests.ts";

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const defaultEnvDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment:mcp-service-test"),
  label: "MCP Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
  },
};

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind = ProviderDriverKind.make("codex"),
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed in this test."),
});

const makeThreadProjection = (
  id: ThreadId,
  overrides: Partial<Omit<OrchestrationV2ThreadProjection, "thread">> & {
    readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  } = {},
): OrchestrationV2ThreadProjection => {
  const base = idleThreadProjection(liveThreadShell(id));
  const { thread: threadOverrides, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    thread: { ...base.thread, ...threadOverrides },
  };
};

const makeSubagent = (
  overrides: Partial<OrchestrationV2Subagent> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Subagent => ({
  runId: null,
  parentNodeId: NodeId.make("node:parent-root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Task prompt",
  title: null,
  model: "gpt-5.4",
  status: "running",
  result: null,
  startedAt: null,
  completedAt: null,
  updatedAt: EPOCH,
  ...overrides,
});

const makeRun = (
  overrides: Partial<OrchestrationV2Run> & {
    readonly id: RunId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Run => ({
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${overrides.id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: EPOCH,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> & {
    readonly id: MessageId;
    readonly threadId: ThreadId;
    readonly text: string;
  },
): OrchestrationV2ConversationMessage => ({
  createdBy: "agent",
  creationSource: "provider",
  runId: null,
  nodeId: null,
  role: "assistant",
  attachments: [],
  streaming: false,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  ...overrides,
});

const makeContextTransfer = (
  overrides: Partial<OrchestrationV2ContextTransfer> & {
    readonly id: ContextTransferId;
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly sourcePoint: OrchestrationV2ContextTransfer["sourcePoint"];
  },
): OrchestrationV2ContextTransfer => ({
  type: "subagent_result",
  basePoint: null,
  sourceProviderInstanceId: null,
  targetProviderInstanceId: null,
  targetRunId: null,
  status: "consumed",
  resolution: null,
  createdBy: "agent",
  error: null,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  consumedAt: EPOCH,
  ...overrides,
});

const makeRuntimeRequest = (
  overrides: Partial<OrchestrationV2RuntimeRequest> & {
    readonly id: RuntimeRequestId;
    readonly nodeId: NodeId;
  },
): OrchestrationV2RuntimeRequest => ({
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("provider-session:test"),
  },
  createdAt: EPOCH,
  resolvedAt: null,
  ...overrides,
});

const makeExecutionNode = (
  overrides: Partial<OrchestrationV2ExecutionNode> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2ExecutionNode => ({
  runId: null,
  parentNodeId: null,
  rootNodeId: overrides.id,
  kind: "root_turn",
  status: "running",
  countsForRun: true,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: EPOCH,
  completedAt: null,
  ...overrides,
});

const makeProject = (
  overrides: Partial<Project> & {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
  },
): Project => ({
  title: overrides.id,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-18T00:00:00.000Z",
  updatedAt: "2026-10-18T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const emptyDispatchResult: Orchestrator.OrchestratorV2DispatchResult = {
  sequence: 1,
  storedEvents: [],
};

const subagentUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Subagent,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:subagent:${sequence}:${payload.id}`),
    type: "subagent.updated",
    threadId: payload.threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const runCreatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-created:${sequence}:${payload.id}`),
    type: "run.created",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-updated:${sequence}:${payload.id}`),
    type: "run.updated",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runtimeRequestUpdatedEvent = (
  sequence: number,
  threadId: ThreadId,
  payload: OrchestrationV2RuntimeRequest,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:runtime-request:${sequence}:${payload.id}`),
    type: "runtime-request.updated",
    threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const simulatedDispatchError = (command: OrchestrationV2ServerCommand, detail: string) =>
  new Orchestrator.OrchestratorDispatchError({
    commandId: command.commandId,
    commandType: command.type,
    cause: new Error(detail),
  });

const makeShellSnapshot = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShellSnapshot => ({
  schemaVersion: 1,
  snapshotSequence: 0,
  threads,
  archivedThreads: [],
});

type TestServerSettingsInput = Parameters<typeof ServerSettings.layerTest>[0];

const layerMcpSupportBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-service-support-",
  name: "mcp-service-support",
  environmentDescriptor: defaultEnvDescriptor,
});

type McpSupportBase = Layer.Success<typeof layerMcpSupportBase>;

interface McpServiceOverrides {
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly wrapProviderRegistry?: (
    real: ProviderRegistry.ProviderRegistry["Service"],
  ) => ProviderRegistry.ProviderRegistry["Service"];
  readonly adapterInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapThreadLaunch?: (
    real: ThreadLaunchService.ThreadLaunchService["Service"],
  ) => ThreadLaunchService.ThreadLaunchService["Service"];
  readonly wrapGit?: (
    real: GitVcsDriver.GitVcsDriver["Service"],
  ) => GitVcsDriver.GitVcsDriver["Service"];
  readonly wrapProjects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => ScheduledTaskService.ScheduledTaskService["Service"];
  readonly wrapRemoteDelegation?: (
    real: RemoteDelegation.RemoteDelegation["Service"],
  ) => RemoteDelegation.RemoteDelegation["Service"];
}

const layerOrchestratorMcp = (
  overrides: McpServiceOverrides = {},
): Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> => {
  let layer: Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> =
    OrchestratorMcpService.layer;
  if (overrides.settings !== undefined) {
    layer = layer.pipe(
      Layer.provide(ServerSettings.layerTest(overrides.settings).pipe(Layer.orDie)),
    );
  }
  if (overrides.providers !== undefined || overrides.wrapProviderRegistry !== undefined) {
    const base = ProviderRegistryMock.layer(overrides.providers ?? []);
    const providerLayer =
      overrides.wrapProviderRegistry === undefined
        ? base
        : Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(ProviderRegistry.ProviderRegistry, overrides.wrapProviderRegistry),
          ).pipe(Layer.provide(base));
    layer = layer.pipe(Layer.provide(providerLayer));
  }
  if (overrides.adapterInstanceIds !== undefined) {
    layer = layer.pipe(
      Layer.provide(
        ProviderAdapterRegistry.layerFromAdapters(
          overrides.adapterInstanceIds.map((instanceId) => makeStubAdapter(instanceId)),
        ),
      ),
    );
  }
  if (overrides.wrapThreads !== undefined) {
    const wrap = overrides.wrapThreads;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapThreadLaunch !== undefined) {
    const wrap = overrides.wrapThreadLaunch;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadLaunchService.ThreadLaunchService,
          Effect.map(ThreadLaunchService.ThreadLaunchService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapGit !== undefined) {
    const wrap = overrides.wrapGit;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(GitVcsDriver.GitVcsDriver, Effect.map(GitVcsDriver.GitVcsDriver, wrap)),
      ),
    );
  }
  if (overrides.wrapProjects !== undefined) {
    const wrap = overrides.wrapProjects;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapScheduledTasks !== undefined) {
    const wrap = overrides.wrapScheduledTasks;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapRemoteDelegation !== undefined) {
    const wrap = overrides.wrapRemoteDelegation;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          RemoteDelegation.RemoteDelegation,
          Effect.map(RemoteDelegation.RemoteDelegation, wrap),
        ),
      ),
    );
  }
  return layer;
};

const layerIsolatedMcpEnvironment = (options: {
  readonly name: string;
  readonly deferWorktreePreparation?: boolean;
  readonly runtimePolicyOverride?: { readonly cwd?: string };
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapRemoteDelegation?: (
    real: RemoteDelegation.RemoteDelegation["Service"],
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) => RemoteDelegation.RemoteDelegation["Service"];
}) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: `t3-${options.name}-`,
  }).pipe(Layer.provide(NodeServices.layer));
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest(options.settings ?? {});
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(options.adapters);
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name: options.name,
      ...(options.runtimePolicyOverride === undefined
        ? {}
        : { runtimePolicyOverride: options.runtimePolicyOverride }),
    },
    layerAdapters,
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerThreadsBase = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(defaultEnvDescriptor.environmentId),
    getDescriptor: Effect.succeed(defaultEnvDescriptor),
  });
  const layerPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeerLinks),
    Layer.provideMerge(layerEnv),
    Layer.provideMerge(layerThreadsBase),
    Layer.provideMerge(layerAdapters),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerProviders = ProviderRegistryMock.layer(options.providers ?? []);
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, options.wrapThreads),
        );
  const layerRemote =
    options.wrapRemoteDelegation === undefined
      ? Layer.empty
      : Layer.effect(
          RemoteDelegation.RemoteDelegation,
          Effect.gen(function* () {
            const real = yield* RemoteDelegation.RemoteDelegation;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return options.wrapRemoteDelegation!(real, orchestrator);
          }),
        );
  const layerLaunch = options.deferWorktreePreparation
    ? Layer.effect(
        ThreadLaunchService.ThreadLaunchService,
        Effect.map(ThreadLaunchService.ThreadLaunchService, (real) =>
          ThreadLaunchService.ThreadLaunchService.of({ ...real, prepareRun: () => Effect.void }),
        ),
      )
    : Layer.empty;
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(layerProviders),
    Layer.provide(layerAdapters),
    Layer.provide(layerThreads),
    Layer.provide(layerRemote),
    Layer.provide(layerLaunch),
    Layer.provideMerge(layerSupport),
    Layer.fresh,
  );
};

it.layer(layerMcpSupportBase)("OrchestratorMcpService", (it) => {
  it.effect("accepts quiet_turn only for the caller's active run and keeps human attention", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const server = yield* McpServer.McpServer;
      const ownThreadId = ThreadId.make("thread:quiet-own");
      const otherThreadId = ThreadId.make("thread:quiet-other");
      const scope: McpInvocationScope = {
        environmentId: defaultEnvDescriptor.environmentId,
        requestNamespace: "provider-session:quiet",
        thread: {
          threadId: ownThreadId,
          providerSessionId: "provider-session:quiet",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const clientInfo = { name: "quiet-turn-test", version: "1" };
      const protocolVersion = "2025-06-18";
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion,
        clientCapabilities: {},
        clientInfo,
        initializePayload: { protocolVersion, capabilities: {}, clientInfo },
        getClient: Effect.die("unused"),
      });
      const quietTurn = (args: { threadId?: ThreadId; runId?: RunId } = {}) =>
        server
          .callTool({ name: "t3_thread_organize", arguments: { action: "quiet_turn", ...args } })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      for (const threadId of [ownThreadId, otherThreadId]) {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:${threadId}`),
              type: "thread.created",
              threadId,
              occurredAt: EPOCH,
              payload: makeThreadProjection(threadId, {
                thread: { pinnedAt: EPOCH, lastVisitedAt: EPOCH },
              }).thread,
            },
          ],
        });
      }
      const start = Effect.fnUntraced(function* (threadId: ThreadId, ordinal: number) {
        const run = makeRun({ id: RunId.make(`run:${threadId}:${ordinal}`), threadId, ordinal });
        yield* eventSink.write({
          events: [
            runCreatedEvent(ordinal, run).event,
            {
              id: EventId.make(`event:${run.userMessageId}`),
              type: "message.updated",
              threadId,
              occurredAt: EPOCH,
              payload: makeMessage({
                id: run.userMessageId,
                threadId,
                runId: run.id,
                role: "user",
                text: "Check background work.",
              }),
            },
          ],
        });
        return run;
      });
      const completedAt = DateTime.add(EPOCH, { minutes: 10 });
      const complete = (run: OrchestrationV2Run) =>
        eventSink.write({
          events: [
            runUpdatedEvent(run.ordinal, { ...run, status: "completed", completedAt }).event,
          ],
        });

      const first = yield* start(ownThreadId, 1);
      const other = yield* start(otherThreadId, 1);
      assert.isTrue((yield* quietTurn({ threadId: otherThreadId, runId: other.id })).isError);
      assert.isTrue((yield* quietTurn({ runId: other.id })).isError);
      assert.isFalse((yield* quietTurn()).isError);
      yield* complete(first);
      const quiet = yield* store.getThreadShell(ownThreadId);
      assert.isTrue(quiet?.latestRunQuiet);
      assert.deepEqual(quiet?.pinnedAt, EPOCH);
      assert.isNull(quiet?.settledAt);
      assert.isTrue((yield* quietTurn()).isError);
      assert.isTrue((yield* quietTurn({ runId: first.id })).isError);
      yield* threads.dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make("command:quiet-turn:mark-unread"),
        threadId: ownThreadId,
      });
      assert.equal(
        (yield* store.getThreadShell(ownThreadId))?.attentionCompletionAt,
        DateTime.formatIso(completedAt),
      );

      const steered = yield* start(ownThreadId, 2);
      assert.isFalse((yield* quietTurn({ runId: steered.id })).isError);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:quiet-turn:human-steer"),
            type: "message.updated",
            threadId: ownThreadId,
            occurredAt: EPOCH,
            payload: makeMessage({
              id: MessageId.make("msg:quiet-turn:human-steer"),
              threadId: ownThreadId,
              runId: steered.id,
              createdBy: "user",
              creationSource: "web",
              role: "user",
              text: "Please report what you found.",
            }),
          },
        ],
      });
      yield* complete(steered);
      assert.isFalse((yield* store.getThreadShell(ownThreadId))?.latestRunQuiet);

      const blocked = yield* start(ownThreadId, 3);
      assert.isFalse((yield* quietTurn({ runId: blocked.id })).isError);
      yield* eventSink.write({
        events: [
          runtimeRequestUpdatedEvent(
            3,
            ownThreadId,
            makeRuntimeRequest({
              id: RuntimeRequestId.make("request:quiet-turn:question"),
              nodeId: NodeId.make("node:quiet-turn:question"),
            }),
          ).event,
        ],
      });
      assert.equal(
        (yield* store.getThreadShell(ownThreadId))?.pendingRuntimeRequest?.kind,
        "user_input",
      );
      yield* complete(blocked);
      assert.isFalse((yield* store.getThreadShell(ownThreadId))?.latestRunQuiet);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(DocumentText.layer),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
    ),
  );

  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const completedTask = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        childThreadId,
        title: "Merge",
        model: "gpt-5.6-terra",
        status: "completed",
        result: "terminal result",
        completionDelivery: { state: "pending", observedByRunId: null },
      });
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [completedTask],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [
          makeRun({
            id: childRunId,
            threadId: childThreadId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
          makeRun({
            id: RunId.make("run:mcp-ack-continuation"),
            threadId: childThreadId,
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          }),
        ],
        contextTransfers: [
          makeContextTransfer({
            id: resultTransferId,
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { threadId: childThreadId, runId: childRunId },
          }),
        ],
        messages: [
          makeMessage({
            id: MessageId.make("message:mcp-ack-result"),
            threadId: childThreadId,
            runId: childRunId,
            role: "assistant",
            text: "terminal result",
            createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
        ],
      });
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.isNull(pending.resultContextTransferId);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        // Completion lands after task selection, before the remaining parent/child reads.
        hasNestedWork = true;
        settleAfterTaskRead = true;
        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        assert.equal(result.resultContextTransferId, resultTransferId);
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);

        const missing = yield* service
          .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
          .pipe(Effect.flip);
        assert.equal(missing.code, "task_not_found");
        assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
        assert.include(missing.message, `${taskId} (Merge)`);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.sync(() => {
                    if (threadId !== parentThreadId) {
                      return hasNestedWork
                        ? {
                            ...childProjection,
                            contextTransfers: [],
                            subagents: [{ ...completedTask, status: "running" as const }],
                          }
                        : childProjection;
                    }
                    const snapshot = hasNestedWork
                      ? {
                          ...parentProjection,
                          subagents: parentProjection.subagents.map((task) => ({
                            ...task,
                            result: null,
                            status: "running" as const,
                          })),
                        }
                      : parentProjection;
                    if (settleAfterTaskRead) {
                      settleAfterTaskRead = false;
                      hasNestedWork = false;
                    }
                    return snapshot;
                  }),
                getTurnItem: () => Effect.succeed({ item: null }),
                delegatedTaskResultPending: () => Effect.succeed(false),
                findAppOwnedTaskThreadId: () => Effect.succeed(null),
                dispatch: (command) =>
                  Ref.update(acknowledgementCommandIds, (commandIds) => [
                    ...commandIds,
                    String(command.commandId),
                  ]).pipe(
                    Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
                    Effect.flatMap((attempt) =>
                      attempt === 1
                        ? Effect.fail(
                            simulatedDispatchError(command, "simulated acknowledgement failure"),
                          )
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const baseChildRuns: ReadonlyArray<OrchestrationV2Run> = [
        makeRun({
          id: cutRunId,
          threadId: childThreadId,
          ordinal: 1,
          status: "cancelled",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
          completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
        }),
        makeRun({
          id: RunId.make("run:mcp-restart-later"),
          threadId: childThreadId,
          ordinal: 2,
          status: "running",
          startedAt: DateTime.makeUnsafe("2026-10-03T10:05:30Z"),
        }),
      ];
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: baseChildRuns,
      });
      let childRuns: ReadonlyArray<OrchestrationV2Run> = baseChildRuns;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = makeRun({
          id: continuationRunId,
          threadId: childThreadId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          completedAt: null,
          restartContinuationOfRunId: cutRunId,
        });
        childRuns = [...baseChildRuns, continuationRun];
        const continuing = yield* service.taskStatus(scope, taskId);
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...baseChildRuns,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...baseChildRuns,
          {
            ...continuationRun,
            status: "cancelled",
            startedAt: null,
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        const unstarted = yield* service.taskStatus(scope, taskId);
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...baseChildRuns,
          {
            ...continuationRun,
            status: "cancelled",
            startedAt: null,
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, taskId);
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection
                      : { ...childProjection, runs: childRuns },
                  ),
                delegatedTaskResultPending: () =>
                  readFails
                    ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
                    : Effect.succeed(awaitsRestart),
                dispatch: () =>
                  Ref.update(dispatched, (count) => count + 1).pipe(Effect.as(emptyDispatchResult)),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("reports a published trial through task_status before the parent has a result", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:trial-status-parent");
      const childThreadId = ThreadId.make("thread:trial-status-child");
      const taskId = NodeId.make("node:trial-status");
      const runId = RunId.make("run:trial-status");
      const providerThreadId = ProviderThreadId.make("provider-thread:trial-status");
      const driver = ProviderDriverKind.make("opencode");
      const instanceId = ProviderInstanceId.make("opencode");
      const ambientSelection = { instanceId, model: "opencode-go/test" };
      const trialSelection = {
        ...ambientSelection,
        options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" }],
      };
      const parent = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            driver,
            providerInstanceId: instanceId,
            cancelledRunId: runId,
          }),
        ],
      });
      const child = makeThreadProjection(childThreadId, {
        thread: { modelSelection: ambientSelection },
        providerThreads: [
          makeProviderThread(childThreadId, providerThreadId, EPOCH, {
            driver,
            providerInstanceId: instanceId,
          }),
        ],
        runs: [
          makeRun({
            id: runId,
            threadId: childThreadId,
            providerThreadId,
            providerInstanceId: instanceId,
            modelSelection: trialSelection,
            delegatedTaskId: taskId,
            status: "completed",
            startedAt: EPOCH,
            completedAt: EPOCH,
          }),
        ],
        messages: [
          makeMessage({
            id: MessageId.make("message:trial-status"),
            threadId: childThreadId,
            runId,
            role: "assistant",
            text: "Trial result.",
          }),
        ],
      });
      const owner: McpInvocationScope = {
        environmentId: defaultEnvDescriptor.environmentId,
        requestNamespace: "provider-session:trial-status",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:trial-status",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const status = yield* service.taskStatus(owner, taskId);
        assert.equal(status.status, "completed");
        assert.equal(status.summary, "Trial result.");
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parent : child),
                delegatedTaskResultPending: () => Effect.succeed(false),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [taskA, taskB].map((id) =>
          makeSubagent({
            id,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
          }),
        ),
      });
      const run = (ordinal: number, delegatedTaskId: NodeId) =>
        makeRun({
          id: RunId.make(`run:mcp-report-${ordinal}`),
          threadId: childThreadId,
          ordinal,
          status: "completed",
          delegatedTaskId,
          startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
          completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
        });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The wrapper ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child task" },
          runs,
          messages: reports.map(([ordinal, text]) =>
            makeMessage({
              id: MessageId.make(`message:mcp-report-${ordinal}`),
              threadId: childThreadId,
              runId: runs[ordinal - 1]!.id,
              role: "assistant",
              text,
              createdAt: runs[ordinal - 1]!.completedAt!,
              updatedAt: runs[ordinal - 1]!.completedAt!,
            }),
          ),
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, taskA);
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, taskA);
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection : childProjection(),
                  ),
                delegatedTaskResultPending: () => Effect.succeed(false),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      const startedAt = yield* DateTime.now;
      let completedAt: DateTime.Utc | null = null;
      let finished = false;
      let firstRun = false;
      let restarted = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        makeThreadProjection(parentThreadId, {
          subagents: [
            makeSubagent({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending", observedByRunId: null },
            }),
          ],
        });
      const childRun = (): OrchestrationV2Run =>
        makeRun({
          id: RunId.make("run:mcp-next-child"),
          threadId: childThreadId,
          ordinal: 1,
          status: restarted ? "cancelled" : finished && !firstRun ? "completed" : "running",
          startedAt,
          completedAt,
          // A task's first run is untagged; the child's fork node names the task.
          ...(firstRun ? {} : { delegatedTaskId: taskId }),
        });
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: {
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  makeRuntimeRequest({
                    id: RuntimeRequestId.make("request:mcp-next"),
                    nodeId: NodeId.make("node:mcp-next-child-root"),
                    kind: "user_input",
                    status: "pending",
                    responseCapability:
                      pendingRequest === "live"
                        ? {
                            type: "live",
                            providerSessionId: ProviderSessionId.make("provider-session:mcp-next"),
                          }
                        : { type: "message" },
                  }),
                ],
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = "live";
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");

        // A question answered by message does not stop the child.
        pendingRequest = "message";
        const working = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(working.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // After a server restart nothing runs until that question is answered.
        restarted = true;
        const recovered = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(recovered.status, "cancelled");
        assert.isTrue(recovered.timedOut);
        assert.notProperty(recovered, "next");
        restarted = false;
        pendingRequest = null;

        firstRun = true;
        const first = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(first.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // An untagged run after the task has its result is no longer that task.
        finished = true;
        const followUp = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(followUp.timedOut);
        assert.notProperty(followUp, "next");
        firstRun = false;
        yield* TestClock.adjust(Duration.seconds(2));
        completedAt = yield* DateTime.now;

        const completed = yield* service.taskStatus(scope, taskId);
        assert.deepEqual(completed.runs, [
          {
            runId: childRun().id,
            startedAt: DateTime.formatIso(startedAt),
            endedAt: DateTime.formatIso(completedAt),
          },
        ]);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection() : childProjection(),
                  ),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getProjectThreadRecords: () => Effect.succeed(childProjection()),
                waitForThread: () =>
                  Effect.succeed({
                    threadId: childThreadId,
                    run: childRun(),
                    timedOut: !finished || firstRun,
                  }),
                recoveredQuestionPending: () =>
                  Effect.succeed(restarted && pendingRequest === "message"),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make<OrchestrationV2Subagent["status"]>("running");
        const parentProjection = (taskStatus: OrchestrationV2Subagent["status"]) =>
          makeThreadProjection(parentThreadId, {
            subagents: [
              makeSubagent({
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                childThreadId,
                model: "gpt-5.6-terra",
                status: taskStatus,
                completionDelivery: { state: "pending", observedByRunId: null },
              }),
            ],
          });
        // A finished run whose binding to the follow-up was lost.
        const childProjection = makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [
                  makeRun({
                    id: RunId.make("run:mcp-orphan-child"),
                    threadId: childThreadId,
                    ordinal: 1,
                    status: "completed",
                  }),
                ],
        });
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A finished run can still own a watch or queued work.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: (threadId) =>
                    threadId === parentThreadId
                      ? Effect.map(Ref.get(status), parentProjection)
                      : Effect.succeed(childProjection),
                  getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                  listAppOwnedChildThreadIds: () => Effect.succeed([]),
                  delegatedTaskResultPending: () => Effect.succeed(false),
                  stopDelegatedTasks: () => Effect.void,
                  cancelDelegatedTask: ({ command }) =>
                    Ref.update(dispatched, (commands) => [...commands, command]),
                  // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(
                        command.type === "subagent.stop"
                          ? Ref.set(status, "cancelled")
                          : Effect.void,
                      ),
                      Effect.as(emptyDispatchResult),
                    ),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => command.type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test"), []).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        thread: { runtimeMode: "approval-required", interactionMode: "plan" },
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test"), []).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect(
    "reports the dispatch cause instead of the generic wrapper when disposing a finished task's completion delivery fails",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-parent");
        const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-child");
        const taskId = NodeId.make("node:mcp-cancel-dispose-cause-task");
        const parentProjection = makeThreadProjection(parentThreadId, {
          subagents: [
            makeSubagent({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              model: "gpt-5.6-terra",
              status: "completed",
              result: "Done.",
              completionDelivery: { state: "pending", observedByRunId: null },
            }),
          ],
        });
        const childProjection = makeThreadProjection(childThreadId, { thread: { title: "Child" } });
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-cause"),
          requestNamespace: "provider-session:mcp-cancel-dispose-cause",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-cancel-dispose-cause",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .cancelTask(scope, { taskId, clientRequestId: "cancel-dispose-dispatch-cause" })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId ? parentProjection : childProjection,
                    ),
                  getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                  listAppOwnedChildThreadIds: () => Effect.succeed([]),
                  stopDelegatedTasks: () => Effect.void,
                  cancelDelegatedTask: () => Effect.void,
                  dispatch: (command) =>
                    command.type === "delegated_task.completion-delivery.dispose"
                      ? Effect.fail(simulatedDispatchError(command, "refused by the orchestrator"))
                      : Effect.succeed(emptyDispatchResult),
                }),
            }),
          ),
        );
        assert.equal(error.code, "orchestration_error");
        assert.equal(
          error.message,
          `Unable to dispose delegated task ${taskId} completion delivery: refused by the orchestrator`,
        );
      }),
  );

  const cancelOverRaisedGrandchild = (
    child: {
      readonly raisedDuringStop?: boolean;
      readonly stopParent?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) =>
        makeSubagent({
          id: NodeId.make(id),
          threadId,
          childThreadId: childId,
          model: "gpt-5.6-terra",
          status: settled === undefined ? "running" : "completed",
          result: settled === undefined ? null : "Done.",
          completionDelivery: {
            state: settled === undefined ? "pending" : "delivered",
            observedByRunId: null,
          },
        });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [
          parentThreadId,
          makeThreadProjection(parentThreadId, {
            thread: { runtimeMode: "approval-required", interactionMode: "default" },
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          }),
        ],
        [
          childThreadId,
          makeThreadProjection(childThreadId, {
            thread: { title: "Child" },
            runs: [
              makeRun({
                id: RunId.make("run:mcp-cancel-grandchild-child"),
                threadId: childThreadId,
                status: "running",
              }),
            ],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
          }),
        ],
        [settledThreadId, makeThreadProjection(settledThreadId)],
        [grandchildThreadId, makeThreadProjection(grandchildThreadId)],
      ]);
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error =
          child.stopParent === true
            ? yield* service
                .interruptThread(scope, {
                  threadId: parentThreadId,
                  stop: true,
                  clientRequestId: "stop-grandchild-above-modes",
                })
                .pipe(Effect.flip)
            : yield* service
                .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
                .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId, fields, filter) =>
                  ((fields as ReadonlyArray<string>).includes("subagents")
                    ? Ref.update(subagentReads, (reads) => [...reads, filter])
                    : Effect.void
                  ).pipe(Effect.as(projections.get(threadId)!)),
                listAppOwnedChildThreadIds: (threadId) =>
                  Effect.succeed(
                    projections
                      .get(threadId)!
                      .subagents.flatMap((task) =>
                        task.origin === "app_owned" && task.childThreadId !== null
                          ? [task.childThreadId]
                          : [],
                      ),
                  ),
                getThreadShell: (threadId) =>
                  Effect.succeed(
                    threadId === grandchildThreadId && child.raisedDuringStop !== true
                      ? liveThreadShell(threadId)
                      : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as(emptyDispatchResult),
                  ),
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test"), []).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
                stopDelegatedTasks: () =>
                  Effect.gen(function* () {
                    const limit = yield* DispatchModeLimit;
                    if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                      const refusal: DispatchModeRefusal = {
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      };
                      yield* Ref.set(limit.refused, refusal);
                      return yield* new OrchestratorThreadAboveModeLimitError({
                        commandId: CommandId.make("stop-grandchild"),
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      });
                    }
                    yield* Ref.set(stoppedBelow, true);
                  }),
              }),
          }),
        ),
      );
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild(), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("stops a thread's tasks within the caller's modes", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({
        raisedDuringStop: true,
        stopParent: true,
      });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
      assert.deepInclude(outcome.dispatched[0], { type: "thread.stop", stopDelegatedTasks: false });
    }),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService provider resolution", (it) => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const parentProjection = (
    subagents: ReadonlyArray<OrchestrationV2Subagent>,
    modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    makeThreadProjection(parentThreadId, {
      thread: {
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        makeRun({
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        }),
      ],
      subagents,
    });

  const childProjection = makeThreadProjection(childThreadId, {
    thread: { title: "Child" },
  });

  const logicalRequestFixture = (
    database: Layer.Layer<
      SqlClient.SqlClient,
      Layer.Error<ReturnType<typeof SqlitePersistence.layerFromPath>>
    > = SqlitePersistence.layerMemory,
    overrideThreads?: (
      threads: ThreadManagementService.ThreadManagementService["Service"],
    ) => ThreadManagementService.ThreadManagementService["Service"],
    remote: Layer.Layer<
      RemoteDelegation.RemoteDelegation,
      never,
      Orchestrator.OrchestratorV2
    > = Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  ) => {
    const driver = ProviderDriverKind.make("codex");
    const adapters = ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId: codexInstanceId,
        driver,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("The effect worker is disabled."),
      },
    ]);
    const settings = ServerSettings.layerTest({
      providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
    });
    const orchestration = ProviderReplayHarness.layerWithRegistry(
      { name: "mcp-logical-requests" },
      adapters,
      { databaseLayer: database, runEffectWorker: false },
    );
    const baseThreads = ThreadManagementService.layer.pipe(
      Layer.provideMerge(orchestration),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
      Layer.provideMerge(settings),
    );
    const threads =
      overrideThreads === undefined
        ? baseThreads
        : Layer.effect(
            ThreadManagementService.ThreadManagementService,
            Effect.map(ThreadManagementService.ThreadManagementService, overrideThreads),
          ).pipe(Layer.provideMerge(baseThreads));
    return OrchestratorMcpService.layer.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provideMerge(threads),
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          adapters,
          ProviderRegistryMock.layer([
            providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
          ]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          remote.pipe(Layer.provide(orchestration)),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
      Layer.provideMerge(database),
    );
  };

  const seedLogicalCaller = Effect.fn("test.seedLogicalCaller")(function* (
    threadId: ThreadId,
    callerProjectId = projectId,
    start = true,
  ) {
    const orchestration = yield* Orchestrator.OrchestratorV2;
    yield* orchestration.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: callerProjectId,
      title: "MCP caller",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    if (start) {
      yield* orchestration.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`start:${threadId}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}`),
        text: "Start a turn.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
    }
  });

  it.effect("validates and persists exact worktree bases with delegation replay", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixtures = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-exact-base-" });
      const cwd = `${fixtures}/repo`;
      const plain = `${fixtures}/plain`;
      yield* fs.makeDirectory(cwd);
      yield* fs.makeDirectory(plain);
      const driver = ProviderDriverKind.make("codex");
      yield* Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const runGit = (args: readonly string[]) =>
          git
            .execute({ operation: "exact-base-test", cwd, args })
            .pipe(Effect.map(({ stdout }) => stdout.trim()));
        yield* runGit(["init", "-b", "main"]);
        yield* runGit(["config", "user.name", "Delegate"]);
        yield* runGit(["config", "user.email", "delegate@example.test"]);
        yield* runGit(["commit", "--allow-empty", "-m", "Parent"]);
        yield* runGit(["tag", "-a", "tagged", "-m", "Tagged parent"]);
        const head = yield* runGit(["rev-parse", "HEAD"]);
        const tree = yield* runGit(["rev-parse", "HEAD^{tree}"]);
        const tagObject = yield* runGit(["rev-parse", "refs/tags/tagged"]);
        const baseCommit = yield* runGit(["commit-tree", tree, "-p", head, "-m", "Newer"]);
        yield* runGit(["update-ref", "refs/remotes/origin/main", baseCommit]);

        const projects = yield* ProjectService.ProjectService;
        const plainId = ProjectId.make("project:mcp-exact-base-plain");
        for (const [id, workspaceRoot] of [
          [projectId, cwd],
          [plainId, plain],
        ] as const) {
          yield* projects.create({
            commandId: CommandId.make(`create:${id}`),
            projectId: id,
            title: id,
            workspaceRoot,
          });
        }
        yield* seedLogicalCaller(parentThreadId);
        const plainThreadId = ThreadId.make("thread:mcp-exact-base-plain");
        yield* seedLogicalCaller(plainThreadId, plainId);

        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const orchestration = yield* Orchestrator.OrchestratorV2;
        const request = {
          task: "Inspect the chosen commit.",
          isolation: "worktree",
          baseCommit,
        } as const;
        const invalid = [
          ...[
            baseCommit.slice(0, 7),
            "main",
            "tagged",
            baseCommit.toUpperCase(),
            42,
            `${baseCommit}\n`,
          ].map((baseCommit) => ({ ...request, baseCommit })),
          ...[tree, tagObject, "0".repeat(40)].map((baseCommit) => ({ ...request, baseCommit })),
          { ...request, isolation: "shared" as const },
          { task: request.task, baseCommit },
          { ...request, target: { environmentId: EnvironmentId.make("linked") } },
          {
            ...request,
            logicalRequestId: "remote-exact-base",
            target: { environmentId: EnvironmentId.make("linked") },
          },
        ];
        for (const input of invalid) {
          const error = yield* mcp.delegateTask(scope, input).pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, "baseCommit");
        }
        const plainScope = { ...scope, thread: { ...scope.thread!, threadId: plainThreadId } };
        const plainError = yield* mcp.delegateTask(plainScope, request).pipe(Effect.flip);
        assert.equal(plainError.code, "invalid_request");
        assert.include(plainError.message, "Git project");
        assert.isEmpty((yield* orchestration.getThreadProjection(parentThreadId)).subagents);
        assert.isEmpty((yield* orchestration.getThreadProjection(plainThreadId)).subagents);

        const legacy = { ...request, clientRequestId: "exact-base-legacy" };
        const logical = { ...request, logicalRequestId: "exact-base-logical" };
        const first = yield* mcp.delegateTask(scope, legacy);
        const second = yield* mcp.delegateTask(scope, logical);
        assert.isNotNull(first.childThreadId);
        const child = yield* orchestration.getThreadProjection(first.childThreadId!);
        assert.deepEqual(child.runs[0]?.workspacePreparation, {
          type: "worktree",
          baseRef: baseCommit,
          exactBase: true,
          startFromOrigin: false,
        });
        assert.equal(yield* runGit(["rev-parse", "HEAD"]), head);
        yield* runGit(["update-ref", "-d", "refs/remotes/origin/main"]);
        yield* runGit(["prune", "--expire=all"]);
        yield* runGit(["cat-file", "-t", baseCommit]).pipe(Effect.flip);
        assert.equal((yield* mcp.delegateTask(scope, legacy)).taskId, first.taskId);
        assert.equal(
          (yield* mcp.delegateTask(scope, { ...legacy, baseCommit: head })).taskId,
          first.taskId,
        );
        assert.equal((yield* mcp.delegateTask(scope, logical)).taskId, second.taskId);
        const conflict = yield* mcp
          .delegateTask(scope, { ...logical, baseCommit: head })
          .pipe(Effect.flip);
        assert.equal(conflict.code, "invalid_request");
        assert.include(conflict.message, "different request content");
        assert.lengthOf((yield* orchestration.getThreadProjection(parentThreadId)).subagents, 2);
      }).pipe(
        Effect.provide(
          layerIsolatedMcpEnvironment({
            name: "mcp-exact-base",
            deferWorktreePreparation: true,
            providers: [
              providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
            ],
            adapters: [makeStubAdapter(codexInstanceId, driver)],
          }),
        ),
      );
    }),
  );

  it.effect.each(["delegate_task", "t3_thread_send"] as const)(
    "replays logical requests for %s only within the calling thread across sessions and restart",
    (tool) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-logical-" });
        const fixture = () =>
          logicalRequestFixture(
            SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
              Layer.provide(NodeServices.layer),
            ),
          );
        const rotated = ThreadId.make("thread:mcp-logical-rotated");
        const otherProject = ThreadId.make("thread:mcp-logical-other-project");
        const before = {
          ...scope,
          requestNamespace: "before",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "before",
            providerInstanceId: codexInstanceId,
          },
        };
        const after = {
          ...before,
          requestNamespace: "after",
          thread: {
            ...before.thread,
            providerSessionId: "after",
          },
        };
        const send = {
          message: "Read the diff.",
          mode: "queue" as const,
        };
        const invoke = Effect.fn("test.invokeRetryableMcpTool")(function* (
          caller: typeof before,
          target: ThreadId,
          variant: "logical" | "changed" | "legacy",
        ) {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const keys =
            variant === "legacy" ? { clientRequestId: "legacy" } : { logicalRequestId: "review" };
          return yield* tool === "delegate_task"
            ? mcp
                .delegateTask(caller, {
                  task: variant === "changed" ? "Different task." : "Inspect the change.",
                  ...keys,
                })
                .pipe(Effect.map((receipt) => ({ id: receipt.taskId, receipt })))
            : mcp
                .sendToThread(caller, {
                  threadId: target,
                  mode: send.mode,
                  message: variant === "changed" ? "Different message." : send.message,
                  ...keys,
                })
                .pipe(Effect.map((receipt) => ({ id: receipt.messageId, receipt })));
        });
        const receipt = yield* Effect.gen(function* () {
          const orchestration = yield* Orchestrator.OrchestratorV2;
          yield* seedLogicalCaller(parentThreadId);
          yield* seedLogicalCaller(rotated);
          yield* seedLogicalCaller(otherProject, ProjectId.make("project:logical-other"));
          const [first, retry] = yield* Effect.all(
            [invoke(before, parentThreadId, "logical"), invoke(after, parentThreadId, "logical")],
            { concurrency: 2 },
          );
          assert.deepEqual(retry, first);
          const projection = yield* orchestration.getThreadProjection(parentThreadId);
          assert.lengthOf(
            tool === "delegate_task"
              ? projection.subagents
              : projection.messages.filter((message) => message.text === send.message),
            1,
          );
          return first;
        }).pipe(Effect.provide(fixture(), { local: true }));

        yield* Effect.gen(function* () {
          const forThread = (threadId: ThreadId) => ({
            ...after,
            thread: { ...after.thread, threadId },
          });
          assert.deepEqual(yield* invoke(after, parentThreadId, "logical"), receipt);
          const independent = yield* invoke(forThread(rotated), parentThreadId, "logical");
          assert.notEqual(independent.id, receipt.id);
          assert.deepEqual(
            yield* invoke(forThread(rotated), parentThreadId, "logical"),
            independent,
          );

          const sql = yield* SqlClient.SqlClient;
          // The orchestration command committed, but the server lost its reply before saving it.
          yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
          assert.equal((yield* invoke(after, parentThreadId, "logical")).id, receipt.id);
          assert.equal(
            (yield* invoke(forThread(rotated), parentThreadId, "logical")).id,
            independent.id,
          );

          assert.notEqual(
            (yield* invoke(forThread(otherProject), parentThreadId, "logical")).id,
            receipt.id,
          );
          const conflict = yield* invoke(after, parentThreadId, "changed").pipe(Effect.flip);
          assert.equal(conflict.code, "invalid_request");
          assert.include(conflict.message, "logicalRequestId");

          const legacy = yield* invoke(before, parentThreadId, "legacy");
          assert.equal((yield* invoke(before, parentThreadId, "legacy")).id, legacy.id);
          assert.notEqual((yield* invoke(after, parentThreadId, "legacy")).id, legacy.id);

          yield* TestClock.adjust(Duration.days(7));
          assert.notEqual((yield* invoke(after, parentThreadId, "logical")).id, receipt.id);
        }).pipe(Effect.provide(fixture(), { local: true }));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a rejected logical delegation retries with a fresh command ID", () =>
    Effect.gen(function* () {
      const commandIds: CommandId[] = [];
      yield* Effect.gen(function* () {
        yield* seedLogicalCaller(parentThreadId);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const input = { task: "Review.", logicalRequestId: "rejected-delegate" };
        const error = yield* mcp.delegateTask(scope, input).pipe(Effect.flip);
        assert.include(error.message, "not active");
        const sql = yield* SqlClient.SqlClient;
        const receipts = yield* sql<{ readonly status: string }>`
          SELECT status FROM orchestration_command_receipts WHERE command_id = ${commandIds[0]!}
        `;
        assert.deepEqual(receipts, [{ status: "rejected" }]);
        yield* mcp.delegateTask(scope, input);
        assert.lengthOf(new Set(commandIds), 2);
      }).pipe(
        Effect.provide(
          logicalRequestFixture(undefined, (threads) => ({
            ...threads,
            dispatch: (command) => {
              if (command.type !== "delegated_task.request") return threads.dispatch(command);
              commandIds.push(command.commandId);
              return threads.dispatch(
                commandIds.length === 1
                  ? { ...command, parentRunId: RunId.make("run:inactive") }
                  : command,
              );
            },
          })),
          { local: true },
        ),
      );
    }),
  );

  it.effect("a logical send rejected before dispatch accepts corrected content", () =>
    Effect.gen(function* () {
      yield* seedLogicalCaller(parentThreadId, projectId, false);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const input = {
        threadId: parentThreadId,
        message: "Send.",
        logicalRequestId: "corrected-send",
      };
      const rejection = yield* mcp
        .sendToThread(scope, { ...input, mode: "restart" })
        .pipe(Effect.flip);
      assert.equal(rejection.code, "thread_not_sendable");
      const corrected = yield* mcp.sendToThread(scope, { ...input, mode: "queue" });
      assert.equal(corrected.threadId, parentThreadId);
    }).pipe(Effect.provide(logicalRequestFixture(), { local: true })),
  );

  it.effect("reuses an uncertain launch's generation when the peer project changes", () =>
    Effect.gen(function* () {
      const attempts: Array<{ key: string | undefined; projectId: ProjectId | undefined }> = [];
      const target = { environmentId: EnvironmentId.make("environment:peer") };
      let resolvedProjectId = projectId;
      yield* Effect.gen(function* () {
        yield* seedLogicalCaller(parentThreadId);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const input = { task: "Review.", logicalRequestId: "uncertain", target };
        const lost = yield* mcp.delegateTask(scope, input).pipe(Effect.flip);
        assert.equal(lost.message, PeerMcpClient.transportFailure.replyLost.message);
        const conflict = yield* mcp
          .delegateTask(scope, { ...input, task: "Different." })
          .pipe(Effect.flip);
        assert.equal(conflict.code, "invalid_request");
        resolvedProjectId = ProjectId.make("project:peer-replacement");
        yield* mcp.delegateTask(scope, input).pipe(Effect.flip);
        const key = attempts[0]?.key;
        assert.isDefined(key);
        assert.deepEqual(attempts, [
          { key, projectId },
          { key, projectId: resolvedProjectId },
        ]);
      }).pipe(
        Effect.provide(
          logicalRequestFixture(
            undefined,
            undefined,
            Layer.mock(RemoteDelegation.RemoteDelegation)({
              resolveProject: () => Effect.sync(() => resolvedProjectId),
              delegate: (_scope, input, key, beforePeerLaunch) =>
                Effect.gen(function* () {
                  attempts.push({ key, projectId: input.target.projectId });
                  yield* beforePeerLaunch ?? Effect.void;
                  return yield* PeerMcpClient.transportFailure.replyLost;
                }),
            }),
          ),
          { local: true },
        ),
      );
    }),
  );

  it.effect("a recovered logical wait waits again and acknowledges terminal delivery", () =>
    Effect.gen(function* () {
      const remoteChild = {
        environmentId: EnvironmentId.make("environment:logical-wait-peer"),
        threadId: childThreadId,
        label: "Peer",
      };
      let peerOffline = false;
      let waiting = yield* Deferred.make<void>();
      const remote = Layer.unwrap(
        Effect.gen(function* () {
          const orchestration = yield* Orchestrator.OrchestratorV2;
          return Layer.mock(RemoteDelegation.RemoteDelegation)({
            resolveProject: () =>
              Effect.suspend(() =>
                peerOffline
                  ? Effect.fail(PeerMcpClient.transportFailure.unreachable("Peer is offline."))
                  : Effect.succeed(projectId),
              ),
            runStatus: () => Effect.succeed(null),
            delegate: (_scope, input, key) =>
              Effect.gen(function* () {
                const run = (yield* orchestration.getThreadProjection(parentThreadId)).runs[0]!;
                yield* orchestration.dispatch({
                  type: "delegated_task.remote.request",
                  commandId: CommandId.make(`command:mcp:logical-mcp:remote-delegate:${key}`),
                  parentThreadId,
                  parentRunId: run.id,
                  parentNodeId: run.rootNodeId!,
                  task: input.task,
                  driver: ProviderDriverKind.make("remote"),
                  modelSelection: run.modelSelection,
                  remoteChild: { ...remoteChild, title: "Peer task" },
                  completionWake: "settled_only",
                });
                return {
                  taskId: (yield* orchestration.getThreadProjection(parentThreadId)).subagents[0]!
                    .id,
                };
              }).pipe(Effect.orDie),
          });
        }),
      );
      yield* Effect.gen(function* () {
        yield* seedLogicalCaller(parentThreadId);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const orchestration = yield* Orchestrator.OrchestratorV2;
        const input = {
          task: "Wait for it.",
          mode: "wait" as const,
          timeoutMs: 100,
          logicalRequestId: "recovered-wait",
          target: { environmentId: remoteChild.environmentId },
        };
        const first = yield* mcp.delegateTask(scope, input).pipe(Effect.forkChild);
        yield* Deferred.await(waiting);
        yield* Fiber.interrupt(first);
        waiting = yield* Deferred.make<void>();

        const replay = yield* mcp.delegateTask(scope, input).pipe(Effect.forkChild);
        yield* Effect.raceFirst(
          Deferred.await(waiting),
          Fiber.join(replay).pipe(
            Effect.map((result) => assert.fail(`Replay returned ${result.status} before waiting.`)),
          ),
        );
        yield* TestClock.adjust(Duration.millis(100));
        const timedOut = yield* Fiber.join(replay);
        assert.isTrue(timedOut.waitTimedOut);
        yield* orchestration.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("finish:logical-wait"),
          parentThreadId,
          taskId: timedOut.taskId,
          status: "completed",
          result: "Done.",
        });
        const completed = yield* mcp.delegateTask(scope, input);
        assert.equal(completed.status, "completed");
        assert.equal(completed.summary, "Done.");
        const parent = yield* orchestration.getThreadProjection(parentThreadId);
        assert.equal(parent.subagents[0]?.completionDelivery?.state, "acknowledged");
        peerOffline = true;
        const cached = yield* mcp.delegateTask(scope, input);
        assert.equal(cached.taskId, completed.taskId);
        assert.equal(cached.status, "completed");
        assert.equal(cached.summary, "Done.");
      }).pipe(
        Effect.provide(
          logicalRequestFixture(
            undefined,
            (threads) => ({
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            }),
            remote,
          ),
          { local: true },
        ),
      );
    }),
  );

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = wake.endsWith("completion");
      let ready = false;
      const task = () =>
        makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          model: "gpt-5.4",
          status: ready && terminal ? "completed" : "running",
          result: ready && wake === "parent completion" ? "done" : null,
        });
      const childRun = () =>
        makeRun({
          id: childRunId,
          threadId: childThreadId,
          ordinal: 1,
          status:
            wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
          startedAt: DateTime.makeUnsafe(0),
          completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
        });
      const pendingRequest = () =>
        makeRuntimeRequest({
          id: RuntimeRequestId.make("request:mcp-wait-answer"),
          nodeId: childRootId,
          kind: wake === "child question" ? "user_input" : "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("provider-session:mcp-wait"),
          },
          createdAt: DateTime.makeUnsafe(0),
        });
      const child = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs: [childRun()],
          subagents:
            wake === "nested child completion"
              ? [
                  makeSubagent({
                    id: nestedId,
                    threadId: childThreadId,
                    status: ready ? "completed" : "running",
                  }),
                ]
              : [],
          nodes: [
            makeExecutionNode({
              id: childRootId,
              threadId: childThreadId,
              runId: childRunId,
            }),
          ],
          runtimeRequests: ready && !terminal ? [pendingRequest()] : [],
        });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
          }
          return;
        }
        ready = true;
        if (wake === "parent completion") {
          yield* Queue.offer(events, subagentUpdatedEvent(2, { ...task(), id: nestedId }));
        }
        const wakeEvent: OrchestrationV2StoredEvent =
          eventType === "run.updated"
            ? runUpdatedEvent(3, childRun())
            : eventType === "runtime-request.updated"
              ? runtimeRequestUpdatedEvent(3, eventThreadId, pendingRequest())
              : subagentUpdatedEvent(
                  3,
                  wake === "parent completion"
                    ? task()
                    : makeSubagent({
                        id: nestedId,
                        threadId: eventThreadId,
                        status: "completed",
                      }),
                );
        yield* Queue.offer(events, wakeEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (wake === "parent completion") assert.equal(result.summary, "done");
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadRecords: (threadId) =>
                  Effect.sync(() =>
                    threadId === parentThreadId ? parentProjection([task()]) : child(),
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: (input) =>
                  input?.threadId === eventThreadId && input.eventType === eventType
                    ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                        Stream.drain,
                        Stream.concat(Stream.fromQueue(events)),
                      )
                    : Stream.never,
                dispatch: () =>
                  Effect.succeed({
                    sequence: 1,
                    storedEvents: [subagentUpdatedEvent(1, task())],
                  }),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: codexInstanceId,
        childThreadId,
        model: "gpt-5.4",
        status: "running",
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        assert.include(result, { taskId, childThreadId, status: "running", waitTimedOut: true });
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        if (scenario.timeoutMs === undefined) {
          yield* service.waitForThread(scope, { threadId: parentThreadId });
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
        } else {
          const overCap = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: scenario.timeoutMs })
            .pipe(Effect.flip);
          assert.equal(overCap.code, "invalid_request");
          assert.include(overCap.message, "45000");
          const nonPositive = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: 0 })
            .pipe(Effect.flip);
          assert.equal(nonPositive.code, "invalid_request");
          assert.include(nonPositive.message, "45000");
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), []);

          yield* service.waitForThread(scope, {
            threadId: parentThreadId,
            timeoutMs: scenario.budgetMs,
          });
          // Older linked peers still send 50 s slices and stay compatible.
          yield* service.waitForThread(
            {
              ...scope,
              thread: undefined,
              client: { sessionId: "peer", label: "peer", access: "auto", linked: true },
            },
            { threadId: parentThreadId, timeoutMs: 50_000 },
          );
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [
            scenario.budgetMs,
            scenario.budgetMs,
          ]);
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection([task]) : childProjection,
                  ),
                getProjectThreadRecords: (input) =>
                  Effect.succeed(
                    input.threadId === parentThreadId ? parentProjection([task]) : childProjection,
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: () =>
                  Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.never),
                  ),
                waitForThread: (input) =>
                  Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
                    Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("keeps a secret request pending for its ten-minute default", () =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(600_000 - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
                    Effect.andThen(Deferred.succeed(pending, undefined)),
                    Effect.as(emptyDispatchResult),
                  );
                },
              }),
          }),
        ),
      );
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Ref.get(runId).pipe(
                    Effect.map((id) => {
                      const projection = parentProjection([]);
                      return {
                        ...projection,
                        runs: projection.runs.map((run) => ({ ...run, id })),
                      };
                    }),
                  ),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return (
                    command.secretStatus === "pending"
                      ? Queue.offer(pending, {
                          commandId: command.commandId,
                          turnItemId: command.turnItemId,
                        })
                      : Effect.void
                  ).pipe(Effect.as(emptyDispatchResult));
                },
              }),
          }),
        ),
      );
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("pi")]: {
                    driver: ProviderDriverKind.make("pi"),
                    enabled: true,
                  },
                  [ProviderInstanceId.make("acpRegistry")]: {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    enabled: true,
                  },
                  [antigravityInstanceId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  [projectDisabledInstanceId]: { driver: ProviderDriverKind.make("codex") },
                },
                projectSettingsOverrides: {
                  [projectId]: {
                    providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
                  },
                },
              },
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  getProviders: Effect.sync(() => providers),
                }),
              adapterInstanceIds: [
                codexInstanceId,
                projectDisabledInstanceId,
                ProviderInstanceId.make("claudeAgent"),
                ProviderInstanceId.make("pi"),
                ProviderInstanceId.make("acpRegistry"),
                antigravityInstanceId,
                disabledAntigravityInstanceId,
              ],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: () => Effect.succeed(parentProjection([])),
                }),
            }),
          ),
        );
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                    { id: "ultrathink", label: "Ultrathink" },
                  ],
                  promptInjectedValues: ["ultrathink"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) =>
            model(slug, {
              isLegacy: slug === "oc/m03",
              ...(slug === "oc/m10" ? { aliases: ["oc/m10-previous"] } : {}),
            }),
          ),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (search?: string, providers = catalog) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              favorites: [
                { provider: codexInstanceId, model: "gpt-4" },
                { provider: opencodeInstanceId, model: "oc/m10-previous" },
              ],
              providerModelPreferences: {
                [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
              },
            },
            providers,
            adapterInstanceIds: [codexInstanceId, opencodeInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Effect.succeed(
                    parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                  ),
              }),
          }),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("search matches accents written precomposed or with combining marks", () =>
      Effect.gen(function* () {
        // The name is decomposed (NFD); searches arrive in either form, or as an unaccented prefix.
        const [codex, opencode] = catalog;
        const providers = [
          { ...codex!, models: [...codex!.models, model("gpt-7", { name: "Cafe\u0301" })] },
          opencode!,
        ];
        for (const search of ["cafe", "caf\u00e9", "CAFE\u0301"]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search, providers))[0], {
            id: codexInstanceId,
            models: ["gpt-7"],
            omitted: 0,
          });
        }
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4", favorite: true },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: museInstanceId,
          driver: ProviderDriverKind.make("muse"),
          model,
          status: "running",
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: museInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [museInstanceId],
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                provider(availability === "already advertised" ? model : "muse-spark-1.3"),
              ],
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  refreshInstance: (instanceId) =>
                    Effect.sync(() => {
                      refreshedInstances.push(instanceId);
                      return [
                        provider(availability === "still unavailable" ? "muse-spark-1.3" : model),
                      ];
                    }),
                }),
              adapterInstanceIds: [museInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? parentProjection(commands.length > 0 ? [task] : [])
                        : {
                            ...childProjection,
                            thread: {
                              ...childProjection.thread,
                              providerInstanceId: museInstanceId,
                              modelSelection: { instanceId: museInstanceId, model },
                            },
                          },
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("re-probes a signed-out provider before reporting it unable to run a child task", () =>
    Effect.gen(function* () {
      const piInstanceId = ProviderInstanceId.make("pi");
      const pi = providerSnapshot({
        instanceId: piInstanceId,
        driver: ProviderDriverKind.make("pi"),
        model: "pi-model",
      });
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      let providers: ReadonlyArray<ServerProvider> = [
        codex,
        { ...pi, status: "warning", auth: { status: "unauthenticated" } },
      ];
      const refreshedInstances: Array<ProviderInstanceId> = [];
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        const entry = capabilities.providers.find(
          (provider) => provider.providerInstanceId === piInstanceId,
        );
        assert.equal(entry?.canRunChildTask, true);
        assert.deepEqual(refreshedInstances, [piInstanceId]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              providerInstances: {
                [piInstanceId]: { driver: ProviderDriverKind.make("pi"), enabled: true },
              },
            },
            wrapProviderRegistry: (real) =>
              ProviderRegistry.ProviderRegistry.of({
                ...real,
                getProviders: Effect.sync(() => providers),
                refreshInstance: (instanceId) =>
                  Effect.sync(() => {
                    refreshedInstances.push(instanceId);
                    providers = [codex, pi];
                    return providers;
                  }),
              }),
            adapterInstanceIds: [codexInstanceId, piInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
              }),
          }),
        ),
      );
    }),
  );

  // docs/user/multi-repo-projects.md: each repository branches from the thread's base branch.
  it.effect(
    "starts a worktree child of a multi-repository project from the parent task folder's branch",
    () =>
      Effect.gen(function* () {
        // The parent works in its task folder on its own branch; the project folder is not a repository.
        const workspaceRoot = "/work/several-repos";
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
        });
        const notARepository = (cwd: string) =>
          new GitCommandError({
            operation: "GitVcsDriver.resolveCommit",
            command: "git rev-parse --verify HEAD^{commit}",
            cwd,
            detail: "fatal: not a git repository (or any of the parent directories): .git",
          });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service
            .delegateTask(scope, {
              task: "Add a line to a/README.md.",
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-several-repos-parent-branch",
            })
            .pipe(Effect.result);
          assert.isTrue(
            Result.isSuccess(result),
            `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
          );
          assert.deepInclude((commands[0] as { workspaceStrategy?: object }).workspaceStrategy, {
            baseRef: "feature/parent",
            repositories: [{ path: `${workspaceRoot}/a` }],
          });
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? (() => {
                            const parent = parentProjection(commands.length > 0 ? [task] : []);
                            return {
                              ...parent,
                              thread: {
                                ...parent.thread,
                                worktreePath: "/work/task-folders/parent/several-repos",
                                branch: "feature/parent",
                              },
                            };
                          })()
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
              wrapProjects: (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () =>
                    Effect.succeedSome(
                      makeProject({ id: projectId, title: "parent", workspaceRoot }),
                    ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  isNonGitProject: () => Effect.succeed(true),
                  childWorktreeRepositories: () => Effect.succeed([{ path: `${workspaceRoot}/a` }]),
                }),
              wrapGit: (real) =>
                GitVcsDriver.GitVcsDriver.of({
                  ...real,
                  resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
                }),
            }),
          ),
        );
      }),
  );

  // docs/user/multi-repo-projects.md: each repository starts from the thread's base branch
  // where it has one, so the child's launch has to carry the parent's branch, not only its commit.
  it.effect(
    "names the parent's branch as a worktree child's base so other repositories can match it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const workspaceRoot = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-base-" }),
          );
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "delegate@example.test"],
            ["config", "user.name", "Delegate"],
            ["commit", "--allow-empty", "-m", "main"],
            ["checkout", "-b", "release"],
            ["commit", "--allow-empty", "-m", "release"],
          ]) {
            yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
          }
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              task: "Change a and b together.",
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-parent-branch",
            });
            const workspaceStrategy = (commands[0] as { workspaceStrategy?: unknown })
              .workspaceStrategy;
            assert.include(
              JSON.stringify(workspaceStrategy),
              "release",
              "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ],
                adapterInstanceIds: [codexInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? (() => {
                              const parent = parentProjection(commands.length > 0 ? [task] : []);
                              return {
                                ...parent,
                                thread: { ...parent.thread, worktreePath: null, branch: "release" },
                              };
                            })()
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
                wrapProjects: (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeedSome(
                        makeProject({ id: projectId, title: "parent", workspaceRoot }),
                      ),
                  }),
                wrapThreadLaunch: (real) =>
                  ThreadLaunchService.ThreadLaunchService.of({
                    ...real,
                    isNonGitProject: () => Effect.succeed(false),
                    childWorktreeRepositories: () => Effect.undefined,
                  }),
              }),
            ),
          );
        }),
      ),
  );

  // Past TASK_FOLDER_DEFAULT_REPOSITORIES_MAX the launch's default selection takes none,
  // and delegate_task cannot name repositories, so a Git-root project must pass them itself.
  it.effect.each(["parent", "exact"] as const)(
    "a worktree child with a %s base keeps more than 8 discovered nested repositories",
    (base) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const workspaceRoot = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-nested-" }),
          );
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "delegate@example.test"],
            ["config", "user.name", "Delegate"],
            ["commit", "--allow-empty", "-m", "root"],
          ]) {
            yield* git.execute({ operation: "delegate-nested-test", cwd: workspaceRoot, args });
          }
          const { commitSha } = yield* git.resolveCommit({ cwd: workspaceRoot, revision: "HEAD" });
          const nested = Array.from({ length: 9 }, (_, index) => ({
            path: `${workspaceRoot}/nested${index + 1}`,
          }));
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = yield* service
              .delegateTask(scope, {
                task: "List your folder.",
                isolation: "worktree",
                ...(base === "exact" ? { baseCommit: commitSha } : {}),
                mode: "async",
                clientRequestId: "worktree-git-root-many-nested",
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isSuccess(result));
            const workspaceStrategy = (commands[0] as { workspaceStrategy?: object })
              .workspaceStrategy;
            assert.deepInclude(
              workspaceStrategy,
              { repositories: nested, discoveredOptional: true },
              `the child launched without the project's nested repositories: ${JSON.stringify(workspaceStrategy)}`,
            );
            assert.deepInclude(
              workspaceStrategy,
              base === "exact"
                ? { baseRef: commitSha, exactBase: true, startFromOrigin: false }
                : { baseRef: "main", startFromOrigin: false },
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ],
                adapterInstanceIds: [codexInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? (() => {
                              const parent = parentProjection(commands.length > 0 ? [task] : []);
                              return {
                                ...parent,
                                thread: { ...parent.thread, worktreePath: null, branch: "main" },
                              };
                            })()
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
                wrapProjects: (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeedSome(
                        makeProject({ id: projectId, title: "parent", workspaceRoot }),
                      ),
                  }),
                wrapThreadLaunch: (real) =>
                  ThreadLaunchService.ThreadLaunchService.of({
                    ...real,
                    isNonGitProject: () => Effect.succeed(false),
                    // What the project's task-folder plan offers for its 9 tracked repositories.
                    childWorktreeRepositories: () => Effect.succeed(nested),
                  }),
              }),
            ),
          );
        }),
      ),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: altInstanceId,
        childThreadId,
        prompt: "Summarize the diff.",
        model: "gpt-5.4",
        status: "running",
      });
      let delegated = false;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              providerSnapshot({
                instanceId: altInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId, altInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection(delegated ? [task] : [])
                      : childProjection,
                  ),
                isProviderInstanceEnabledForProject: ({ instanceId }) =>
                  Effect.succeed(instanceId !== codexInstanceId),
                assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
                  instanceId === codexInstanceId
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      )
                    : Effect.void,
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        delegated = true;
                      }),
                    ),
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const childRun = makeRun({
          id: childRunId,
          threadId: childThreadId,
          workspacePreparation: { type: "root" },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* Effect.forkChild(
            service.delegateTask(scope, {
              task: "Summarize the diff.",
              target: { driverKind: ProviderDriverKind.make("codex") },
              mode,
              clientRequestId: `delegate-caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          yield* Deferred.await(prepared);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId ? parentProjection([]) : childProjection,
                    ),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  assertProviderInstanceEnabled: () => Effect.void,
                  dispatch: (command) =>
                    command.type === "delegated_task.wake-policy"
                      ? Ref.update(wakePolicies, (policies) => [
                          ...policies,
                          command.completionWake,
                        ]).pipe(Effect.as({ sequence: 3, storedEvents: [] }))
                      : Deferred.succeed(runCommitted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishDispatch)),
                          Effect.as({
                            sequence: 2,
                            storedEvents: [
                              subagentUpdatedEvent(1, task),
                              runCreatedEvent(2, childRun),
                            ],
                          }),
                        ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  prepareRun: (input) =>
                    input.runId === childRunId
                      ? Deferred.succeed(prepared, undefined)
                      : Effect.void,
                }),
            }),
          ),
        );
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-create-retry",
          runtimePolicyOverride: { cwd },
          adapters: [codexInstanceId, altInstanceId].map((instanceId) =>
            makeStubAdapter(instanceId, driver),
          ),
          settings: {
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altInstanceId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
            },
          },
          providers: [
            providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
            providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
          ],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Create a thread.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const trial = yield* service
            .createThreads(scope, {
              threads: [
                request.threads[0]!,
                {
                  target: {
                    driverKind: ProviderDriverKind.make("opencode"),
                    model: "opencode-go/deepseek-v4.1-flash",
                    options: [
                      { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" },
                    ],
                  },
                },
              ],
              clientRequestId: request.clientRequestId,
            })
            .pipe(Effect.flip);
          assert.equal(trial.code, "invalid_request");
          assert.include(trial.message, "require delegate_task");
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altInstanceId, model: "gpt-5.5" };
          assert.equal(first.threads.length, 1);
          assert.equal(child.providerInstanceId, selection.instanceId);
          assert.equal(child.model, selection.model);
          assert.deepEqual(yield* service.createThreads(scope, request), first);

          // The creation receipt exists, but this prompt has not been accepted yet.
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          const started = yield* service.createThreads(scope, withPrompt);
          assert.equal(started.threads[0]?.threadId, child.threadId);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, selection);
          assert.deepEqual(before.thread.launchedFrom, { threadId: scope.thread!.threadId });
          assert.equal(before.messages.length, 1);
          const empty = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "empty",
          });
          const raised = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          });
          const raisedId = raised.threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created-thread"),
            threadId: raisedId,
            runtimeMode: "full-access",
          });
          const rejected = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "runtime_mode_escalation_denied");
          assert.equal((yield* orchestrator.getThreadProjection(raisedId)).runs.length, 0);

          if (parentEnabled) {
            const emojiAtLimit = yield* service.createThreads(scope, {
              threads: [{ ...request.threads[0]!, prompt: `${"a".repeat(76)}😀 and more work.` }],
              clientRequestId: "emoji-title",
            });
            const titled = yield* orchestrator.getThreadProjection(
              emojiAtLimit.threads[0]!.threadId,
            );
            assert.equal(titled.thread.title, `${"a".repeat(76)}...`);
            // One commit holds a prompted thread and its run, so no client sees it idle between.
            const promptedCommits = yield* orchestrator
              .streamStoredEventsFrom({ threadId: titled.thread.id })
              .pipe(
                Stream.filter(
                  ({ event }) => event.type === "thread.created" || event.type === "run.created",
                ),
                Stream.take(2),
                Stream.runCollect,
              );
            assert.equal(promptedCommits[0]?.commandId, promptedCommits[1]?.commandId);

            const multilinePrompt = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  prompt: "Review the auth flow\n\nPay special attention to token renewal.",
                },
              ],
              clientRequestId: "first-line-title-prompt",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilinePrompt.threads[0]!.threadId)).thread
                .title,
              "Review the auth flow",
            );
            const multilineTitle = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  title: "Auth review\nIgnore this",
                  prompt: "Review the auth flow",
                },
              ],
              clientRequestId: "first-line-title-explicit",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilineTitle.threads[0]!.threadId)).thread
                .title,
              "Auth review",
            );
          }

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexInstanceId]: { enabled: false },
                  [altInstanceId]: { enabled: false },
                },
              },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          const after = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(after.thread.modelSelection, selection);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(after.messages, before.messages);

          const freshError = yield* service
            .createThreads(scope, {
              ...request,
              clientRequestId: "fresh",
            })
            .pipe(Effect.flip);
          assert.equal(freshError.code, "provider_unavailable");
          const promptError = yield* service
            .createThreads(scope, {
              ...withPrompt,
              clientRequestId: "empty",
            })
            .pipe(Effect.flip);
          assert.equal(promptError.code, "invalid_request");
          assert.include(promptError.message, "disabled");
          const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
          assert.equal(untouched.messages.length, 0);
          assert.equal(untouched.runs.length, 0);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const options = [{ id: "reasoningEffort", value: "medium" }];
        const waiting = yield* Deferred.make<void>();
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-wait-cancelled",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
          wrapThreads: (threads) =>
            ThreadManagementService.ThreadManagementService.of({
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            }),
          // Records the task as the real delegation does once the linked environment launched it.
          wrapRemoteDelegation: (real, orchestrator) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, input) =>
                Effect.gen(function* () {
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild: { ...remoteChild, title: input.title ?? "MCP parent" },
                    completionWake: "settled_only",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return { taskId: parent.subagents[0]!.id };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed(null),
            }),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4", options },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate a review and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              title: "Review change\nIgnore this",
              ...(placement === "remote"
                ? { target: { environmentId: remoteChild.environmentId } }
                : {}),
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(call);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(task?.title, "Review change");
          if (placement === "remote") assert.equal(task?.remoteChild?.title, "Review change");
          // Local and linked tasks both report the options they were launched with.
          assert.deepEqual((yield* service.taskStatus(scope, task!.id)).options, options);
          assert.equal(
            task?.completionWake,
            "always",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          driver,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          let delegated = false;

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              testCase.name === "inherited-unavailable"
                ? undefined
                : testCase.explicit
                  ? ({
                      providerInstanceId:
                        testCase.selectedInstanceId === null
                          ? codexInstanceId
                          : testCase.selectedInstanceId,
                    } as const)
                  : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver,
                    model: "gpt-5.4",
                    enabled: testCase.inheritedEnabled,
                  }),
                  providerSnapshot({
                    instanceId: codexAltInstanceId,
                    driver: testCase.candidateDriver,
                    model: "codex-alt-model",
                    enabled: testCase.peerEnabled,
                  }),
                ],
                adapterInstanceIds:
                  testCase.name === "explicit-disabled-without-adapter"
                    ? [codexAltInstanceId]
                    : [codexInstanceId, codexAltInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    assertProviderInstanceEnabled: () => Effect.void,
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(delegated ? [task] : [], parentModelSelection)
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            delegated = true;
                          }),
                        ),
                        Effect.as({
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        }),
                      ),
                  }),
              }),
            ),
          );
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      sendMode: "queue",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted?: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      /** Stores each keyed create under the id its key derives, as the real service does. */
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      layerOrchestratorMcp({
        wrapGit: (real) =>
          GitVcsDriver.GitVcsDriver.of({
            ...real,
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: (threadId) =>
              Effect.succeed(threadId === boundThreadId ? boundThread : null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeedSome(
                makeProject({
                  id,
                  workspaceRoot: "/repo/scheduled",
                  defaultModelSelection: saved.modelSelection,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () =>
              created === undefined
                ? Effect.succeed({ tasks })
                : Ref.get(created).pipe(Effect.map((stored) => ({ tasks: stored }))),
            upsert: (input) =>
              (upserted === undefined
                ? Effect.void
                : Ref.update(upserted, (count) => count + 1)
              ).pipe(
                Effect.andThen(
                  created === undefined || input.commandId === undefined
                    ? Effect.void
                    : Ref.set(created, [
                        {
                          ...saved,
                          id: ScheduledTaskService.scheduledTaskIdForCommand(input.commandId),
                        },
                      ]),
                ),
                Effect.as({ task: saved }),
              ),
          }),
      });

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(service([task({})], null)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("lists tasks without their prompts unless one task is named", () =>
      Effect.gen(function* () {
        const named = {
          ...task({ lastRunAt: "2026-10-05T00:05:00.000Z" }),
          lastSucceededAt: "2026-10-05T00:06:00.000Z",
        };
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([named], null)),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.scheduledTaskId, summary.prompt]),
          [[named.id, undefined]],
        );
        const one = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId,
          scheduledTaskId: named.id,
        });
        assert.equal(one.tasks[0]?.prompt, named.prompt);
        const encode = Schema.encodeEffect(OrchestratorMcpListScheduledTasksResult);
        for (const result of [listed, one]) {
          const [summary] = (yield* encode(result)).tasks;
          assert.equal(summary?.lastRunAt, named.lastRunAt);
          assert.equal(summary?.lastSucceededAt, named.lastSucceededAt);
        }
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const hook = task({});
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const created = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([hook], null)),
        );
        assert.equal(created.webhookUrl, "https://t3.example/hooks/secret");
        const converted = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([timer], null, undefined, hook)),
        );
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect(
      "refuses to replay a creation over a task whose thread now runs above the caller",
      () =>
        Effect.gen(function* () {
          const upserted = yield* Ref.make(0);
          const created = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const bound = task({ threadId: boundThreadId });
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                upserted,
                bound,
                created,
              ),
            ),
          );
          const create = (prompt: string) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt,
              schedule: { type: "webhook" },
              freshSession: true,
              clientRequestId: "nightly",
            });
          yield* create("Check the build");
          const error = yield* create("Something else").pipe(Effect.flip);
          assert.equal(error.code, "runtime_mode_escalation_denied");
          assert.equal(yield* Ref.get(upserted), 1);
        }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      sendMode: "queue",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      inputs?: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
      } = { project: existing.modelSelection },
    ) =>
      layerOrchestratorMcp({
        settings:
          defaults.environment === undefined ? {} : { defaultModelSelection: defaults.environment },
        wrapGit: (real) => GitVcsDriver.GitVcsDriver.of({ ...real, ...git }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: () => Effect.succeed(null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () =>
              Effect.succeedSome(
                makeProject({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () => Effect.succeed({ tasks: [existing] }),
            upsert: (input) =>
              Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                Effect.andThen(
                  inputs === undefined ? Effect.void : Ref.update(inputs, (all) => [...all, input]),
                ),
                Effect.as({ task: existing }),
              ),
          }),
      });
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("titles a task from its prompt's first non-blank line", () =>
      Effect.gen(function* () {
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, {
          projectId,
          prompt: "  \n  Check the build every morning\nThen report",
          schedule,
        });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.title),
          ["Check the build every morning"],
        );
      }),
    );

    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
              { project: null, environment: environmentDefault },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [environmentDefault],
        );
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "origin/main",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const cases = [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object",
            target: { options: {} },
            expected: { ...inherited, options: [] },
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "change provider without a model skips hidden models and follows the user's order",
            settings: {
              providerModelPreferences: {
                [peerId]: {
                  hiddenModels: [inherited.model],
                  modelOrder: ["removed", "removed", inherited.model, "peer-third"],
                },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: "peer-third" },
          },
          {
            name: "change provider without a model falls back to the first listed model when every model is hidden",
            settings: {
              providerModelPreferences: {
                [peerId]: {
                  hiddenModels: [inherited.model, "peer-second", "peer-third"],
                  modelOrder: [],
                },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: inherited.model },
          },
          {
            name: "a retry resolves the default from the provider's own order, not the user's star",
            retry: true,
            settings: { favorites: [{ provider: peerId, model: "peer-third" }] },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: inherited.model },
          },
          {
            name: "a retry is not refused for options its model no longer accepts",
            retry: true,
            target: { model: "ultracode-model", options: { effort: "low" } },
            expected: { instanceId: codexInstanceId, model: "ultracode-model" },
          },
          {
            name: "change provider without a model prefers the user's top starred model",
            settings: {
              favorites: [{ provider: peerId, model: "peer-second-previous" }],
              providerModelPreferences: {
                [peerId]: { hiddenModels: [inherited.model], modelOrder: ["peer-third"] },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: "peer-second" },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "change provider to the user's default model takes that default's options",
            settings: {
              defaultModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: "high" }],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "change provider to the user's fallback model takes its options, not an agent mode",
            settings: {
              fallbackModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [
                  { id: "thought_level", value: "high" },
                  { id: "agent_mode", value: "yolo" },
                ],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
        ] as const;
        const providers: ReadonlyArray<ServerProvider> = [
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver,
              model: inherited.model,
            }),
            models: [
              ...[inherited.model, "other-model"].map((model) => ({
                slug: model,
                name: model,
                isCustom: false,
                capabilities: null,
                ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
              })),
              {
                slug: "ultracode-model",
                name: "ultracode-model",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "high", label: "High" },
                        { id: "xhigh", label: "Extra High" },
                      ],
                    },
                    { id: "ultracode", label: "Ultracode", type: "boolean" },
                  ],
                },
              },
            ],
          },
          {
            ...providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
            models: [inherited.model, "peer-second", "peer-third"].map((model) => ({
              slug: model,
              name: model,
              isCustom: false,
              capabilities: null,
              ...(model === "peer-second" ? { aliases: ["peer-second-previous"] } : {}),
            })),
          },
          {
            ...providerSnapshot({
              instanceId: antigravityId,
              driver: ProviderDriverKind.make("antigravity"),
            }),
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      role: "reasoning",
                      label: "Thinking",
                      type: "select",
                      options: [
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                    {
                      id: "agent_mode",
                      role: "mode",
                      label: "Mode",
                      type: "select",
                      options: [{ id: "yolo", label: "YOLO" }],
                    },
                  ],
                },
              },
            ],
          },
        ];
        for (const testCase of cases) {
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(capabilities.inheritedOptions, inherited.options);
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget(testCase.target),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                settings: "settings" in testCase ? testCase.settings : {},
                providers,
                adapterInstanceIds: [codexInstanceId, peerId, antigravityId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed("retry" in testCase),
                    assertProviderInstanceEnabled: () => Effect.void,
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(
                              commands.length > 0 ? [task] : [],
                              "parent" in testCase ? testCase.parent : inherited,
                            )
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }
      }),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held: ModelSelection["options"],
      ) => {
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: agentId,
          driver: ProviderDriverKind.make("acpRegistry"),
          model: "default",
          status: "running",
        });
        const parent = () =>
          parentProjection(commands.length > 0 ? [task] : [], {
            instanceId: agentId,
            model: "default",
            ...(held === undefined ? {} : { options: held }),
          });
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const outcome = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                {
                  ...providerSnapshot({
                    instanceId: agentId,
                    driver: ProviderDriverKind.make("acpRegistry"),
                    model: "default",
                  }),
                  models: [
                    {
                      slug: "default",
                      name: "Default",
                      isCustom: false,
                      capabilities: {
                        optionDescriptors: [
                          {
                            id: "_t3/session-mode",
                            label: "Mode",
                            type: "select",
                            role: "mode",
                            options: [
                              { id: "ask", label: "Ask" },
                              { id: "yolo", label: "YOLO" },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
              adapterInstanceIds: [agentId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  assertProviderInstanceEnabled: () => Effect.void,
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? { ...parent(), thread: { ...parent().thread, runtimeMode } }
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      };

      const refused = yield* delegateFrom("approval-required", undefined);
      assert.isTrue(Exit.isFailure(refused.outcome));
      assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
      assert.lengthOf(refused.commands, 0);

      // A parent already running in that mode hands it on; a full-access parent may pick it.
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access", undefined),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome), JSON.stringify(allowed.outcome));
        assert.deepEqual(
          (allowed.commands[0] as { modelSelection: { options: unknown } }).modelSelection.options,
          mode,
        );
      }
    }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", undefined), "full-access");
        assert.equal(
          yield* resolveRuntimeMode("full-access", "approval-required"),
          "approval-required",
        );
        assert.equal(yield* resolveRuntimeMode("auto", undefined), "auto");
        const escalation = yield* Effect.flip(resolveRuntimeMode("auto", "full-access"));
        assert.equal(escalation.code, "runtime_mode_escalation_denied");
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });

  describe("taskPrompt", () => {
    // Providers run a prompt as a native slash command only when it starts with one.
    it("keeps a leading slash command first when the task has a role", () => {
      const prompt = taskPrompt({ task: "/echo-probe alpha", role: "research" });
      assert.isTrue(prompt.startsWith("/echo-probe alpha"), JSON.stringify(prompt));
    });
  });
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread lookup", (it) => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp
        .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
        .pipe(Effect.flip);
      assert.equal(error.code, "capability_denied");
    }).pipe(
      Effect.provide(
        layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadShell: () => Effect.die("Unauthorized target access"),
            }),
        }),
      ),
    ),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread list", (it) => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (
    id: string,
    projectId: string,
    snoozed: boolean,
    waiting = false,
    pinned = false,
  ): OrchestrationV2ThreadShell => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed",
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    pinnedAt: pinned ? DateTime.makeUnsafe("2026-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent",
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command", awaited: true },
        ]
      : [],
  });
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    shell("thread:a-snoozed", "project:a", true),
    {
      ...shell("thread:a-awake", "project:a", false),
      title: "Re\u0301sume\u0301 parser fix",
    },
    shell("thread:b-snoozed", "project:b", true, true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
    {
      ...shell("thread:c-settled", "project:c", false),
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    {
      ...shell("thread:c-awaiting-command", "project:c", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
    {
      ...shell("thread:a-archived", "project:a", false),
      archivedAt: DateTime.makeUnsafe("2026-01-03T00:00:00Z"),
    },
  ];
  const activePage =
    (
      threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    ): ThreadManagementService.ThreadManagementService["Service"]["listActiveThreadPage"] =>
    ({ projectId, cursor, limit }) => {
      const active = threads.filter(
        (thread) =>
          thread.archivedAt === null && (projectId === null || thread.projectId === projectId),
      );
      return Effect.succeed({
        total: active.length,
        threads: active.slice(cursor, cursor + limit),
      });
    };
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorMcp({
    wrapThreads: (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        listActiveThreadPage: activePage(shells),
        listProjectThreads: (input) =>
          Effect.succeed(
            shells.filter(
              (thread) =>
                (input.projectId === undefined || thread.projectId === input.projectId) &&
                (thread.archivedAt !== null) === (input.archived === true) &&
                (!input.liveCandidatesOnly || isLiveSubagentShell(thread)),
            ),
          ),
        getShellSnapshot: (options) => {
          const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
          shellRequests.push(threadIds);
          const requested = shells.filter((thread) => threadIds.includes(thread.id));
          // As the store does, archived shells come back in `archivedThreads`.
          return Effect.succeed({
            ...makeShellSnapshot(requested.filter((thread) => thread.archivedAt === null)),
            archivedThreads:
              options?.location === "active"
                ? []
                : requested.filter((thread) => thread.archivedAt !== null),
          });
        },
      }),
    wrapProjects: (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getById: (id) =>
          shells.some((thread) => thread.projectId === id)
            ? Effect.succeedSome(makeProject({ id, title: id, workspaceRoot: `/projects/${id}` }))
            : Effect.succeedNone,
      }),
  });

  it.effect("keeps workflow steps out of filtered thread lists", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const title = "Workflow listing";
      for (const step of [false, true]) {
        const id = step ? "workflow-step" : "ordinary";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: ThreadId.make(`thread:${id}`),
          projectId: ProjectId.make("project:workflow"),
          title,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
          ...(step
            ? {
                workflowRun: {
                  environmentId: client.environmentId,
                  runId: "run-1",
                  workflow: "fix",
                  step: "write",
                },
              }
            : {}),
        });
      }
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        titleContains: title,
      });
      assert.deepStrictEqual(
        listed.threads.map((row) => row.threadId),
        ["thread:ordinary"],
      );
      assert.equal(listed.total, 1);
    }).pipe(Effect.provide(layerOrchestratorMcp())),
  );

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.threadId, thread.projectId]),
        [
          [ThreadId.make("thread:a-snoozed"), ProjectId.make("project:a")],
          [ThreadId.make("thread:b-snoozed"), ProjectId.make("project:b")],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.pinned),
        [false, true],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.blockedOnThreadWait, thread.pendingBackgroundTasks]),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("lists archived threads only when asked", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const archived = yield* mcp.listThreads(client, { allProjects: true, archived: true });
      assert.equal(archived.total, 1);
      assert.deepStrictEqual(
        archived.threads.map((thread) => [thread.threadId, thread.archivedAt]),
        [["thread:a-archived", "2026-01-03T00:00:00.000Z"]],
      );
      const active = yield* mcp.listThreads(client, { allProjects: true });
      assert.isFalse(active.threads.some((thread) => thread.threadId === "thread:a-archived"));
    }).pipe(Effect.provide(service)),
  );

  it.effect("does not list the copy of a moved thread as an ordinary active thread", () => {
    const destinationThreadId = ThreadId.make("thread:import:moved");
    const threads: ReadonlyArray<OrchestrationV2ThreadShell> = [
      shell("thread:stays", "project:a", false),
      {
        ...shell("thread:moved", "project:a", false),
        handoff: {
          state: "departed",
          handoffId: "handoff:moved",
          environmentId: EnvironmentId.make("environment:destination"),
          label: "Destination",
          threadId: destinationThreadId,
        },
      },
    ];
    const moved = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listProjectThreads: () => Effect.succeed(threads),
          getShellSnapshot: (options) =>
            Effect.succeed(
              makeShellSnapshot(
                threads.filter((thread) => options?.threadIds?.includes(thread.id) ?? true),
              ),
            ),
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, { allProjects: true, settled: false });
      // Leaving the copy out and naming its destination both tell the caller where the thread is.
      const unmarked = listed.threads.filter(
        (thread) =>
          thread.threadId !== "thread:stays" &&
          !JSON.stringify(thread).includes(destinationThreadId),
      );
      assert.deepStrictEqual(
        unmarked.map((thread) => thread.threadId),
        [],
      );
      assert.isTrue(listed.threads.some((thread) => thread.threadId === "thread:stays"));
    }).pipe(Effect.provide(moved));
  });

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-snoozed"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-snoozed")]]);
    }).pipe(Effect.provide(service)),
  );

  it.effect("keeps a page within the result budget and resumes at the thread left out", () => {
    // One page by `limit`, so only the size cap can split it.
    const threads = Array.from({ length: 100 }, (_, index) =>
      shell(`thread:paged-${index}`, "project:paged", false),
    );
    // The first thread has no shell, so the cursor runs one ahead of the rows listed.
    const withShells = threads.slice(1);
    const paged = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listActiveThreadPage: activePage(threads),
          getShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? [];
            return Effect.succeed(
              makeShellSnapshot(withShells.filter((thread) => threadIds.includes(thread.id))),
            );
          },
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed: Array<ThreadId> = [];
      let pages = 0;
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: OrchestratorMcpThreadListResult = yield* mcp.listThreads(client, {
          allProjects: true,
          limit: 100,
          cursor,
        });
        // Claude Code saves MCP results over ~25k tokens to a file instead of showing them.
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
        listed.push(...page.threads.map((thread) => thread.threadId));
        pages += 1;
        cursor = page.nextCursor;
      }
      assert.isAbove(pages, 1);
      assert.deepStrictEqual(
        listed,
        withShells.map((thread) => thread.id),
      );
    }).pipe(Effect.provide(paged));
  });

  it.effect(
    "keeps a page within the result budget when one row's background command is long",
    () => {
      const threads = [
        {
          ...shell("thread:long-command", "project:long", false),
          pendingBackgroundTasks: [
            { taskId: "shell-1", kind: "command" as const, description: "x".repeat(40_000) },
          ],
        },
        shell("thread:after-long-command", "project:long", false),
      ];
      const long = layerOrchestratorMcp({
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            listActiveThreadPage: activePage(threads),
            getShellSnapshot: (options) => {
              const threadIds = options?.threadIds ?? [];
              return Effect.succeed(
                makeShellSnapshot(threads.filter((thread) => threadIds.includes(thread.id))),
              );
            },
          }),
      });
      return Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const page = yield* mcp.listThreads(client, { allProjects: true, limit: 1 });
        assert.deepStrictEqual(
          [page.threads.map((thread) => thread.threadId), page.nextCursor],
          [["thread:long-command"], 1],
        );
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
      }).pipe(Effect.provide(long));
    },
  );
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (cwd: string): ProviderAdapter.ProviderAdapter["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect(
    "t3_thread_interrupt stop reports the run it interrupted on a running turn with a queued message",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-thread-stop");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-thread-stop",
          adapters: [liveAdapter(cwd)],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const send = (text: string, type: "start_immediately" | "queue_after_active") =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`send:${text}`),
              threadId,
              messageId: MessageId.make(`message:${text}`),
              text,
              attachments: [],
              dispatchMode: { type },
              createdBy: "user",
              creationSource: "web",
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:mcp-stop"),
            title: "Stop",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* send("work", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          yield* send("later", "queue_after_active");
          const before = yield* orchestrator.getThreadProjection(threadId);
          const runningRun = before.runs.find((run) => run.status === "running")!;
          assert.equal(before.runs.filter((run) => run.status === "queued").length, 1);
          // A task the thread delegated, running when the thread is stopped.
          const childRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId !== threadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: threadId,
            parentRunId: runningRun.id,
            parentNodeId: runningRun.rootNodeId!,
            task: "child work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
            .childThreadId!;

          const stopper = {
            environmentId: EnvironmentId.make("environment:laptop"),
            threadId: ThreadId.make("thread:laptop-stopper"),
            title: "Laptop stopper",
          };
          const stopping = { ...client, client: { ...client.client!, senderThread: stopper } };
          const stopped = yield* service.interruptThread(stopping, {
            threadId,
            stop: true,
            clientRequestId: "stop",
            reason: "Make room",
          });
          assert.deepEqual(stopped, {
            threadId,
            runId: runningRun.id,
            status: "interrupt_requested",
          });
          // An agent's Stop must not read as the user's, on its thread or a task it delegated.
          const interrupts = (id: ThreadId) =>
            orchestrator
              .getThreadProjection(id)
              .pipe(
                Effect.map(({ turnItems }) =>
                  turnItems.flatMap((item) =>
                    item.type === "run_interrupt_request" ? [[item.message, item.stoppedBy]] : [],
                  ),
                ),
              );
          const expected = ["Stopped by an agent: Make room", stopper];
          assert.deepEqual(yield* interrupts(threadId), [expected]);
          assert.deepEqual(yield* interrupts(childThreadId), [expected]);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect("t3_thread_send refuses a different message under a clientRequestId already used", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-send-reused-key");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-thread-send-reused-key",
        adapters: [liveAdapter(cwd)],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-send-reused-key"),
          title: "Reused key",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:work"),
          threadId,
          messageId: MessageId.make("message:work"),
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);

        const first = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        assert.equal(first.delivery, "queued");
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit:k1"),
          threadId,
          runId: RunId.make(first.runId),
          text: "Message A, edited by the user",
        });

        // The same call again is a retry and returns the first result, even after an edit.
        const retried = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        assert.equal(retried.runId, first.runId);

        const reused = yield* service
          .sendToThread(client, {
            threadId,
            message: "Message B",
            mode: "queue",
            clientRequestId: "k1",
          })
          .pipe(Effect.result);
        const texts = (yield* orchestrator.getThreadProjection(threadId)).messages.map(
          (message) => message.text,
        );
        // Either B is refused with an error, or it is delivered; never dropped in silence.
        assert.isTrue(
          Result.isFailure(reused) || texts.includes("Message B"),
          `Message B was neither refused nor delivered: ${JSON.stringify({ reused, texts })}`,
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect(
    "task_cancel cancels a parent-queued follow-up and task_status accepts the listed id only from the owner",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.4" };
        const cwd = yield* checkpointWorkspace("task-cancel-and-list");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        let onInterrupt: Effect.Effect<void> = Effect.void;
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: CodexProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => onInterrupt),
        });
        const layerTest = OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-task-cancel-and-list-",
              name: "task-cancel-and-list",
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              environmentDescriptor: defaultEnvDescriptor,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-and-list-parent");
          const otherThreadId = ThreadId.make("thread:task-cancel-and-list-other");
          const projectId = ProjectId.make("project:task-cancel-and-list");
          const watch = (predicate: (event: OrchestrationV2StoredEvent["event"]) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          for (const [threadId, title, commandId] of [
            [parentThreadId, "Parent", "create-parent"],
            [otherThreadId, "Other", "create-other"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(commandId),
              threadId,
              projectId,
              title,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
              createdBy: "user",
              creationSource: "web",
            });
          }
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a long task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Run sleep 150",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;

          // Parent ends its turn while delegate runs: t3_thread_list exposes an id task_status accepts.
          const parent = turns.find((entry) => entry.turn.threadId === parentThreadId)!;
          const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
            .providerTurns[0]!;
          const parentSettled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === parentRun.id &&
              event.payload.status !== "running",
          );
          const now = yield* DateTime.now;
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...parentTurn, status: "completed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: parentTurn.providerThreadId,
                providerTurnId: parentTurn.id,
                runOrdinal: parent.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(parent.events, event),
            { discard: true },
          );
          yield* Fiber.join(parentSettled);
          yield* worker.drain();

          const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
            environmentId: defaultEnvDescriptor.environmentId,
            requestNamespace: `provider-session:${threadId}`,
            thread: {
              threadId,
              providerSessionId: `provider-session:${threadId}`,
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          });
          const owner = scopeOf(parentThreadId);
          const listed = yield* service.listThreads(owner, { allProjects: true });
          const row = (
            listed.threads.find((thread) => thread.threadId === parentThreadId)!
              .pendingBackgroundTasks ?? []
          ).find((entry) => entry.childThreadId === childThreadId);
          assert.isDefined(row);
          assert.equal(row.runId, parentRun.id);
          const listedStatus = yield* service
            .taskStatus(owner, NodeId.make(row.taskId))
            .pipe(Effect.result);
          assert.isTrue(Result.isSuccess(listedStatus));
          const wrongOwner = yield* service
            .taskStatus(scopeOf(otherThreadId), task.id)
            .pipe(Effect.flip);
          assert.equal(wrongOwner.code, "task_not_found");
          assert.include(wrongOwner.message, parentThreadId);

          // Queue a follow-up in the child via sendToThread, then cancel the delegated task.
          onInterrupt = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          const sent = yield* service.sendToThread(owner, {
            threadId: childThreadId,
            message: "Also check the logs",
            mode: "queue",
            clientRequestId: "queue-follow-up",
          });
          yield* worker.drain();
          assert.equal(sent.status, "queued");
          const cancelled = yield* service.cancelTask(owner, {
            taskId: task.id,
            clientRequestId: "cancel-task",
          });
          yield* worker.drain();
          assert.equal(cancelled.status, "cancel_requested");
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(
            childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
            "interrupted",
          );
          assert.equal(childAfter.runs.find((run) => run.id === sent.runId)?.status, "cancelled");
          assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect.each([
    {
      name: "late write-trial cancel",
      action: "cancel",
      mode: "opencode-trial-rw-sandbox",
      terminal: "completed",
      expected: "completed",
      wakes: 1,
    },
    {
      name: "late parent Stop",
      action: "stop",
      mode: "opencode-trial-rw-sandbox",
      terminal: "completed",
      expected: "completed",
      wakes: 0,
    },
    {
      name: "late parent Stop after removing enrollment",
      action: "stop",
      mode: "opencode-trial-rw-sandbox",
      terminal: "completed",
      expected: "completed",
      wakes: 0,
      removeEnrollment: true,
    },
    {
      name: "late write-trial cancel followed by archive before capture",
      action: "archive",
      mode: "opencode-trial-rw-sandbox",
      terminal: "completed",
      expected: "completed",
      wakes: 1,
    },
    {
      name: "late ordinary cancel",
      action: "cancel",
      mode: undefined,
      terminal: "completed",
      expected: "interrupted",
      wakes: 0,
    },
    {
      name: "late read-only trial cancel",
      action: "cancel",
      mode: "opencode-trial-ro",
      terminal: "completed",
      expected: "interrupted",
      wakes: 0,
    },
    {
      name: "write trial interrupted in time",
      action: "cancel",
      mode: "opencode-trial-rw-sandbox",
      terminal: "interrupted",
      expected: "interrupted",
      wakes: 0,
    },
    {
      name: "write trial whose copy-back fails",
      action: "cancel",
      mode: "opencode-trial-rw-sandbox",
      terminal: "failed",
      expected: "failed",
      wakes: 0,
    },
    {
      name: "write trial restarted between cancel and provider settlement",
      action: "restart",
      mode: "opencode-trial-rw-sandbox",
      terminal: "failed",
      expected: "failed",
      wakes: 0,
    },
    ...(
      [
        { name: "ordinary run", mode: undefined, expected: "completed" },
        { name: "read-only trial", mode: "opencode-trial-ro", expected: "completed" },
        { name: "write trial", mode: "opencode-trial-rw-sandbox", expected: "interrupted" },
      ] as const
    ).map(({ name, mode, expected }) => ({
      name: `${name} after an interrupted workspace handoff`,
      action: "handoff" as const,
      mode,
      terminal: "interrupted" as const,
      expected,
      wakes: 1,
    })),
    {
      name: "write trial after a workspace handoff detaches the provider",
      action: "detach",
      mode: "opencode-trial-rw-sandbox",
      terminal: "failed",
      expected: "failed",
      wakes: 1,
    },
  ] as const)("settles $name", (scenario) =>
    Effect.gen(function* () {
      const { action, mode, terminal, expected, wakes } = scenario;
      const handoff = action === "handoff" || action === "detach";
      const driver = ProviderDriverKind.make("opencode");
      const instanceId = ProviderInstanceId.make("opencode");
      const modelSelection = { instanceId, model: "opencode-go/test" };
      const childSelection = {
        ...modelSelection,
        ...(mode === undefined
          ? {}
          : { options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: mode }] }),
      };
      const cwd = yield* checkpointWorkspace("task-cancel-trial");
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId,
        driver,
        model: modelSelection.model,
        cwd,
        capabilities: CodexProviderCapabilities,
        turns,
      });
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-cancel-trial-" });
      const projectId = ProjectId.make("project:task-cancel-trial");
      const enrolled = yield* Ref.make<ReadonlyArray<ProjectId>>([projectId]);
      const makeLayer = (recoverOnStartup: boolean) =>
        OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              name: "task-cancel-trial",
              settings: {
                ...ProviderReplayHarness.enabledInstanceSettings({ driver, modelSelection }),
                worktreesDirectory: `${directory}/worktrees`,
              },
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              databaseLayer: SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
                Layer.provide(NodeServices.layer),
              ),
              environmentDescriptor: defaultEnvDescriptor,
              recoverOnStartup,
            }),
          ),
          Layer.provide(layerOpenCodeEnrollment(Ref.get(enrolled))),
        );
      const parentThreadId = ThreadId.make("thread:task-cancel-trial-parent");
      const owner: McpInvocationScope = {
        environmentId: defaultEnvDescriptor.environmentId,
        requestNamespace: "provider-session:task-cancel-trial",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:task-cancel-trial",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const report =
        terminal === "failed" ? "The task worktree changed while the trial ran." : "Trial result.";
      const taskId = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const launch = yield* ThreadLaunchService.ThreadLaunchService;
        const projects = yield* ProjectService.ProjectService;
        yield* projects.create({
          commandId: CommandId.make("create-project"),
          projectId,
          title: "Trial project",
          workspaceRoot: cwd,
        });
        const watch = (predicate: (event: OrchestrationV2StoredEvent["event"]) => boolean) =>
          sink.latestSequence().pipe(
            Effect.flatMap((afterSequence) =>
              sink.stream({ afterSequence }).pipe(
                Stream.map((stored) => stored.event),
                Stream.filter(predicate),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              ),
            ),
          );
        const running = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId,
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* running();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a task",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        assert.lengthOf(turns, 1);
        yield* Fiber.join(parentRunning);
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* running();
        const delegateCommandId = CommandId.make("delegate");
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: delegateCommandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Make the change",
          modelSelection: childSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "HEAD", branch: "task-trial" },
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const parentProjection = orchestrator.getThreadProjection(parentThreadId);
        const task = (yield* parentProjection).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const childProjection = orchestrator.getThreadProjection(childThreadId);
        const prepared = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === childThreadId &&
            ["starting", "failed", "cancelled"].includes(event.payload.status),
        );
        yield* launch.prepareRun({
          commandId: delegateCommandId,
          threadId: childThreadId,
          runId: (yield* childProjection).runs[0]!.id,
        });
        yield* Fiber.join(prepared);
        yield* worker.drain();
        const startedChild = yield* childProjection;
        assert.lengthOf(
          turns,
          2,
          startedChild.turnItems
            .filter((item) => item.type === "error")
            .map((item) => item.failure.message)
            .join(", "),
        );
        yield* Fiber.join(childRunning);
        const endTurn = Effect.fnUntraced(function* (
          threadId: ThreadId,
          status: "completed" | "interrupted" | "failed",
          runStatus: "completed" | "interrupted" | "failed" = status,
        ) {
          const started = turns.findLast((entry) => entry.turn.threadId === threadId)!;
          const { providerTurns } = yield* orchestrator.getThreadProjection(threadId);
          const turn = providerTurns.find(
            (entry) => entry.runAttemptId === started.turn.attemptId,
          )!;
          const settled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === started.turn.runId &&
              ["completed", "interrupted", "cancelled", "failed"].includes(event.payload.status),
          );
          if (threadId === childThreadId && status === "completed") {
            yield* Queue.offer(started.events, {
              type: "message.updated",
              driver,
              message: makeMessage({
                id: MessageId.make("message:trial-result"),
                threadId,
                runId: started.turn.runId,
                nodeId: started.turn.rootNodeId,
                role: "assistant",
                text: report,
              }),
            });
          }
          yield* Queue.offer(started.events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(started.events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: started.turn.runOrdinal,
            threadDisposition: status === "failed" ? "broken" : "reusable",
            ...(status === "failed"
              ? {
                  status,
                  failure: makeProviderFailure({ message: report, class: "validation_error" }),
                  failureItemOrdinal: 100,
                }
              : { status, failure: null }),
          });
          yield* Fiber.join(settled);
          const { runs } = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(runs.find((run) => run.id === started.turn.runId)?.status, runStatus);
        });
        const cancel = (clientRequestId: string) =>
          service.cancelTask(owner, { taskId: task.id, clientRequestId });
        let stopEffects:
          | Fiber.Fiber<number, EffectWorker.OrchestrationEffectWorkerError>
          | undefined;
        const holdUserQueue =
          action === "stop" || (action === "cancel" && expected === "completed");
        if (holdUserQueue) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue-child"),
            threadId: childThreadId,
            messageId: MessageId.make("message:queue-child"),
            text: "Keep this user message in the queue",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            explicitQueue: true,
            createdBy: "user",
            creationSource: "web",
          });
        }
        if (action === "stop") {
          if ("removeEnrollment" in scenario) {
            yield* Ref.set(enrolled, []);
            const refusal = yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("refused-child-follow-up"),
                threadId: childThreadId,
                messageId: MessageId.make("message:refused-child-follow-up"),
                text: "Start new work",
                attachments: [],
                modelSelection: childSelection,
                dispatchMode: { type: "queue_after_active" },
                createdBy: "user",
                creationSource: "web",
              })
              .pipe(Effect.flip);
            assert.include(refusal.message, "OpenCode is unavailable for this project.");
          }
          const childStopReached = yield* watch(
            (event) =>
              event.type === "turn-item.updated" &&
              event.threadId === childThreadId &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null,
          );
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-parent"),
            threadId: parentThreadId,
          });
          yield* endTurn(parentThreadId, "interrupted");
          stopEffects = yield* worker.drain().pipe(Effect.forkScoped);
          yield* Fiber.join(childStopReached);
        } else {
          yield* endTurn(parentThreadId, "completed");
          yield* worker.drain();
          if (handoff) {
            const now = yield* DateTime.now;
            // Project the workspace change without involving the worktree tooling.
            yield* sink.writeWithEffects({
              effects: [],
              events: [
                {
                  id: EventId.make("event:moved-child"),
                  type: "thread.metadata-updated",
                  threadId: childThreadId,
                  occurredAt: now,
                  payload: { ...startedChild.thread, worktreePath: cwd, updatedAt: now },
                },
              ],
            });
          } else {
            assert.equal((yield* cancel("cancel-first")).status, "cancel_requested");
            assert.equal(
              (yield* parentProjection).subagents[0]?.cancelledRunId,
              (yield* childProjection).runs[0]?.id,
            );
            if (action === "restart") {
              assert.equal((yield* childProjection).runs[0]?.status, "running");
              assert.isNull((yield* parentProjection).subagents[0]?.result);
              return task.id;
            }
            if (wakes === 1)
              assert.equal((yield* cancel("cancel-second")).status, "cancel_requested");
          }
        }
        if (action === "detach") {
          const childRun = startedChild.runs[0]!;
          const settled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === childRun.id &&
              event.payload.completedAt !== null,
          );
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          yield* sessions.detach({
            threadId: childThreadId,
            providerSessionId: startedChild.providerThreads.find(
              (thread) => thread.id === childRun.providerThreadId,
            )!.providerSessionId!,
          });
          yield* Fiber.join(settled);
        } else {
          yield* endTurn(childThreadId, terminal, handoff ? expected : terminal);
        }
        if (action === "cancel" && expected === "completed") {
          assert.isNull((yield* parentProjection).subagents[0]?.result);
          const status = yield* service.taskStatus(owner, task.id);
          assert.equal(status.status, "completed");
          assert.include(status.summary ?? "", report);
        }
        if (action === "archive") {
          const {
            runs: [run],
          } = yield* childProjection;
          const now = yield* DateTime.now;
          yield* sink.writeWithEffects({
            effects: [],
            events: [
              {
                id: EventId.make("event:child-cohort"),
                type: "run.updated",
                threadId: childThreadId,
                runId: run!.id,
                occurredAt: now,
                payload: {
                  ...run!,
                  delegatedCompletion: { disposition: "open", delivery: null, nextGeneration: 1 },
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive-child"),
            threadId: childThreadId,
          });
          assert.equal((yield* childProjection).runs[0]?.status, "completed");
        }
        if (stopEffects !== undefined) yield* Fiber.join(stopEffects);
        yield* worker.drain();
        const child = yield* childProjection;
        const run = child.runs[0]!;
        assert.isString(run.checkpointId);
        if (mode === "opencode-trial-rw-sandbox" || handoff) {
          assert.equal(run.status, handoff ? expected : terminal);
          assert.equal(child.nodes.find((node) => node.id === run.rootNodeId)?.status, run.status);
          assert.equal(
            child.attempts.find((attempt) => attempt.id === run.activeAttemptId)?.status,
            run.status,
          );
        }
        if (!handoff && expected === "completed") {
          assert.isTrue(child.turnItems.some((item) => item.type === "run_interrupt_request"));
          assert.isFalse(child.turnItems.some((item) => item.type === "run_interrupt_result"));
        }
        if (holdUserQueue) {
          const held = child.runs.find((run) => run.userMessageId === "message:queue-child");
          assert.equal(held?.status, "queued");
          assert.isTrue(held?.queueHeld);
        }
        assert.equal((yield* parentProjection).subagents[0]?.status, expected);
        if (action === "cancel") assert.equal((yield* cancel("cancel-settled")).status, expected);
        const delivery = (yield* parentProjection).runs[0]?.delegatedCompletion?.delivery;
        if (wakes === 1) {
          assert.deepEqual(delivery?.taskIds, [task.id]);
          assert.equal(delivery?.generation, 1);
          // The MCP harness leaves continuations for the test to drive from their durable reservation.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("completion-wake"),
            threadId: parentThreadId,
            messageId: delivery!.messageId,
            text: "",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: parentRun.id,
              generation: delivery!.generation,
              taskIds: delivery!.taskIds,
            },
          });
        } else {
          assert.notExists(delivery);
        }
        const status = yield* service.taskStatus(owner, task.id);
        assert.equal(status.status, expected);
        if (!handoff && terminal !== "interrupted") assert.include(status.summary ?? "", report);
        const wakeMessages = (yield* parentProjection).messages.filter(
          (message) => message.delegatedCompletion !== undefined,
        );
        assert.lengthOf(wakeMessages, wakes);
        for (const wake of wakeMessages) {
          assert.include(wake.text, `[${expected}]`);
          if (!handoff) assert.include(wake.text, report);
        }
        return task.id;
      }).pipe(Effect.provide(makeLayer(false)));
      if (action === "restart" || (action === "cancel" && wakes === 1)) {
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.recoverDelegatedTasks;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const status = yield* service.taskStatus(owner, taskId);
          assert.equal(status.status, expected);
          assert.include(
            status.summary ?? "",
            action === "restart" ? "restarted before this OpenCode trial finished" : report,
          );
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(parent.subagents[0]?.status, expected);
          if (action === "restart") assert.notExists(parent.runs[0]?.delegatedCompletion?.delivery);
          assert.lengthOf(
            parent.messages.filter((message) => message.delegatedCompletion !== undefined),
            wakes,
          );
        }).pipe(Effect.provide(makeLayer(true)));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("OpenCode private admission in delegate_task", () => {
  const ENV = EnvironmentId.make("env-example");
  const PROJ = ProjectId.make("project-example");
  const CALLER = ThreadId.make("thread:example-caller");
  const TASK = "Rename the label.\n";
  const TASK_SHA = "0f9dad047a311c01f25ee74ce3f3ab5fb72b1b872fc2ab423d7660d72a86e012";
  const BASE_MS = Date.parse("2027-02-01T15:01:00.000Z");
  const OC = ProviderInstanceId.make("opencode");
  const CX = ProviderInstanceId.make("codex");
  const MODEL = "opencode-go/deepseek-v4.1-flash";
  const opts = (mode?: string, variant?: string) => [
    ...(mode ? [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: mode }] : []),
    ...(variant ? [{ id: "variant", value: variant }] : []),
  ];
  const PRIV_TARGET = {
    providerInstanceId: OC,
    model: MODEL,
    options: opts(OPENCODE_PRIVATE_SANDBOX_MODE, "high"),
  } as const;
  const ocCaps = {
    optionDescriptors: [
      {
        id: "variant",
        label: "Reasoning",
        type: "select" as const,
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        currentValue: "high",
      },
    ],
  };
  const prov = (
    instanceId: ProviderInstanceId,
    driver: string,
    slug: string,
    extraSlugs: ReadonlyArray<string> = [],
  ): ServerProvider => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2027-02-01T15:00:00.000Z",
    supportedRuntimeModes: ["full-access"],
    models: [slug, ...extraSlugs].map((s) => ({
      slug: s,
      name: s,
      isCustom: false,
      capabilities: driver === "opencode" ? ocCaps : null,
    })),
    slashCommands: [],
    skills: [],
  });
  const providers = [prov(CX, "codex", "gpt-5.4"), prov(OC, "opencode", MODEL)];
  const scopeOf = (
    s = "s1",
    threadId: ThreadId = CALLER,
    inst: ProviderInstanceId = CX,
  ): McpInvocationScope => ({
    environmentId: ENV,
    requestNamespace: s,
    thread: { threadId, providerSessionId: s, providerInstanceId: inst },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const policyFor = (repo = "example/app") =>
    `{"schema":1,"enabled":true,"expiresAt":"2027-02-28T05:00:00.000Z","retentionConfirmedThrough":"2027-02-28T05:00:00.000Z","trainingOffConfirmedThrough":"2027-02-28T05:00:00.000Z","repos":[{"projectId":"project-example","repo":"${repo}","expiresAt":"2027-02-28T05:00:00.000Z","roots":["src"],"endings":[".ts",".tsx"]}]}`;
  const BASE_RECEIPT = JSON.parse(
    `{"schema":"uit.opencode.private-admission.v1","admissionId":"${"a".repeat(32)}","pickId":"${"b".repeat(32)}","issuedAt":"2027-02-01T15:00:00.000Z","launchBy":"2027-02-01T15:02:00.000Z","expiresAt":"2027-02-01T18:00:00.000Z","environmentId":"env-example","projectId":"project-example","callerThreadId":"thread:example-caller","repo":"example/app","category":"routine","instanceId":"opencode","model":"${MODEL}","effort":"high","sandboxMode":"${OPENCODE_PRIVATE_SANDBOX_MODE}","claims":["src/Label.tsx","src/label.ts"],"taskSha256":"${TASK_SHA}"}`,
  ) as Record<string, unknown>;
  type DelegateIn = Parameters<
    OrchestratorMcpService.OrchestratorMcpService["Service"]["delegateTask"]
  >[1];
  interface PrivateFxOpts {
    readonly remoteUrl?: string | null | undefined;
    readonly policyRepo?: string | undefined;
    readonly extraGit?: ReadonlyArray<ReadonlyArray<string>> | undefined;
    readonly withPolicy?: boolean | undefined;
    readonly legacyThreadImports?: boolean;
    readonly onOpenCodeSession?: () => void;
    readonly openCodeDriver?: () => ProviderDriverKind;
    readonly openFakeSession?: true;
    readonly opencodeEnabled?: boolean | undefined;
    readonly providers?: ReadonlyArray<ServerProvider> | undefined;
    readonly extraAdapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]> | undefined;
    readonly extraProviderInstances?:
      | Record<string, { readonly driver: ProviderDriverKind; readonly enabled: boolean }>
      | undefined;
    readonly databasePath?: string | undefined;
    readonly callerThreadId?: ThreadId | undefined;
    readonly callerModelSelection?: ModelSelection | undefined;
    readonly wrapProviderRegistry?: McpServiceOverrides["wrapProviderRegistry"];
    readonly wrapThreads?: McpServiceOverrides["wrapThreads"];
    readonly wrapProjects?: McpServiceOverrides["wrapProjects"];
    readonly wrapRemoteDelegation?: McpServiceOverrides["wrapRemoteDelegation"];
  }
  const setupPrivate = (o: PrivateFxOpts) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-priv-home-" });
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-priv-repo-" });
      const cfgDir = path.join(home, ".config", "uit-agent");
      const stateDir = path.join(home, ".local", "state", "uit-agent", "opencode-private");
      const [admDir, usedDir, policyFile, stopFile] = [
        path.join(stateDir, "admissions"),
        path.join(stateDir, "used"),
        path.join(cfgDir, "opencode-private.json"),
        path.join(stateDir, "STOP"),
      ];
      let scanCalls = 0;
      let refreshCalls = 0;
      const logs: Array<string> = [];
      const getOpenCode = () => {
        const driver = o.openCodeDriver?.() ?? ProviderDriverKind.make("opencode");
        const adapter = o.openFakeSession
          ? McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId: OC,
              driver,
              model: MODEL,
              cwd: repoDir,
              capabilities: CodexProviderCapabilities,
              turns: [],
            })
          : makeStubAdapter(OC, driver);
        return {
          ...adapter,
          openSession: (input: ProviderAdapter.ProviderAdapterOpenSessionInput) =>
            Effect.sync(() => o.onOpenCodeSession?.()).pipe(
              Effect.andThen(adapter.openSession(input)),
            ),
        };
      };
      const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-priv-mcp-",
        name: "priv-mcp",
        ...(o.legacyThreadImports === undefined
          ? {}
          : { legacyThreadImports: o.legacyThreadImports }),
        environmentDescriptor: { ...defaultEnvDescriptor, environmentId: ENV },
        ...(o.databasePath === undefined
          ? {}
          : {
              databaseLayer: SqlitePersistence.layerFromPath(o.databasePath).pipe(
                Layer.provide(NodeServices.layer),
              ),
            }),
        adapterRegistry: Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.map(ProviderAdapterRegistry.ProviderAdapterRegistryV2, (registry) => ({
            ...registry,
            get: (id) => (id === OC ? Effect.sync(getOpenCode) : registry.get(id)),
          })),
        ).pipe(
          Layer.provide(
            ProviderAdapterRegistry.layerFromAdapters([
              makeStubAdapter(CX),
              getOpenCode(),
              ...(o.extraAdapters ?? []),
            ]),
          ),
        ),
        settings: {
          providerInstances: {
            [CX]: { driver: ProviderDriverKind.make("codex"), enabled: true },
            [OC]: {
              driver: ProviderDriverKind.make("opencode"),
              enabled: o.opencodeEnabled ?? true,
            },
            ...o.extraProviderInstances,
          },
        },
      }).pipe(
        Layer.provide(
          Layer.merge(
            layerOpenCodeConfig(Effect.succeed([PROJ])),
            VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      );
      const mcpLayer = Layer.merge(
        layerOrchestratorMcp({
          providers: o.providers ?? providers,
          wrapProviderRegistry: (real) => {
            const counted = ProviderRegistry.ProviderRegistry.of({
              ...real,
              refreshInstance: (id, cwd) =>
                Effect.sync(() => (refreshCalls += 1)).pipe(
                  Effect.andThen(real.refreshInstance(id, cwd)),
                ),
              refreshWorkspaceSnapshot: (r) =>
                Effect.sync(() => (scanCalls += 1)).pipe(
                  Effect.andThen(real.refreshWorkspaceSnapshot(r)),
                ),
            });
            return o.wrapProviderRegistry ? o.wrapProviderRegistry(counted) : counted;
          },
          ...(o.wrapThreads ? { wrapThreads: o.wrapThreads } : {}),
          ...(o.wrapProjects ? { wrapProjects: o.wrapProjects } : {}),
          ...(o.wrapRemoteDelegation ? { wrapRemoteDelegation: o.wrapRemoteDelegation } : {}),
        }),
        OpenCodePrivateAdmissionStore.layer,
      );
      const envLayer = Layer.mergeAll(
        mcpLayer.pipe(Layer.provideMerge(baseLayer)),
        Logger.layer([Logger.make((e) => logs.push(Logger.formatJson.log(e)))], {
          mergeWithExisting: false,
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      const policyRepo = o.policyRepo ?? "example/app";
      const policyBody = policyFor(policyRepo);
      const policySha =
        o.withPolicy === false
          ? ""
          : Hex.encode(
              yield* (yield* Digest.Digest).digest(
                Digest.sha256,
                new TextEncoder().encode(policyBody),
              ),
            );
      if (o.withPolicy !== false) {
        for (const d of [cfgDir, admDir, usedDir]) yield* fs.makeDirectory(d, { recursive: true });
        for (const p of [".config", ".local", ".local/state"])
          yield* fs.chmod(path.join(home, p), 0o755);
        for (const d of [cfgDir, path.dirname(stateDir), stateDir, admDir, usedDir])
          yield* fs.chmod(d, 0o700);
        yield* fs.writeFileString(policyFile, policyBody);
        yield* fs.chmod(policyFile, 0o600);
      }

      const init = Effect.gen(function* () {
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        const orch = yield* Orchestrator.OrchestratorV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const launcher = yield* ThreadLaunchService.ThreadLaunchService;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const store = yield* OpenCodePrivateAdmissionStore.OpenCodePrivateAdmissionStore;
        const commands = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
        const projects = yield* ProjectService.ProjectService;
        const sql = yield* SqlClient.SqlClient;
        const git = (args: ReadonlyArray<string>) =>
          gitDriver
            .execute({
              operation: "test.git",
              cwd: repoDir,
              args,
              env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
            })
            .pipe(Effect.map((r) => r.stdout.trim()));
        let baseCommit = "c".repeat(40);
        if (o.remoteUrl !== null) {
          yield* fs.writeFileString(path.join(repoDir, "README.md"), "ok\n");
          for (const args of [
            ["init", "-q", "-b", "main"],
            ["config", "user.email", "test@example.com"],
            ["config", "user.name", "Test"],
            ["add", "."],
            ["commit", "-qm", "init"],
            ...(o.remoteUrl ? [["remote", "add", "origin", o.remoteUrl]] : []),
            ...(o.extraGit ?? []),
          ])
            yield* git(args);
          baseCommit = yield* git(["rev-parse", "HEAD"]);
        }
        yield* projects.create({
          commandId: CommandId.make("c-proj"),
          projectId: PROJ,
          title: "Priv",
          workspaceRoot: repoDir,
        });
        const callerId = o.callerThreadId ?? CALLER;
        const modelSelection = o.callerModelSelection ?? { instanceId: CX, model: "gpt-5.4" };
        if (o.callerThreadId !== undefined) {
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              threadCreatedEvent(
                "event:private-caller",
                makeThread(callerId, now, {
                  projectId: PROJ,
                  worktreePath: repoDir,
                  modelSelection,
                  providerInstanceId: modelSelection.instanceId,
                }),
                now,
              ),
              runEvent(
                "event:private-caller-run",
                "run.created",
                makePersistedRun(callerId, RunId.make("run:private-caller"), now, {
                  status: "running",
                  modelSelection,
                  providerInstanceId: modelSelection.instanceId,
                  rootNodeId: NodeId.make("node:private-caller"),
                }),
                now,
              ),
            ],
          });
        } else {
          yield* orch.dispatch({
            type: "thread.create",
            commandId: CommandId.make("c-par"),
            threadId: callerId,
            projectId: PROJ,
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: repoDir,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orch.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("s-par"),
            threadId: callerId,
            messageId: MessageId.make("m-par"),
            text: "Start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        }
        const stage = (clientRequestId: string, patch: Record<string, unknown> = {}) =>
          Effect.gen(function* () {
            const key = yield* deriveOpenCodePrivateReceiptKey({
              environmentId: ENV,
              callerThreadId: CALLER,
              clientRequestId,
            });
            const waitingPath = path.join(admDir, `${key}.json`);
            yield* fs.writeFileString(
              waitingPath,
              JSON.stringify({
                ...BASE_RECEIPT,
                repo: policyRepo,
                clientRequestId,
                baseCommit,
                policySha256: policySha,
                ...patch,
              }),
            );
            yield* fs.chmod(waitingPath, 0o600);
            return { key, waitingPath, usedPath: path.join(usedDir, `${key}.json`) };
          }).pipe(Effect.orDie);
        const privReq = (id: string, extra: Partial<DelegateIn> = {}): DelegateIn => ({
          task: TASK,
          target: PRIV_TARGET,
          isolation: "worktree",
          baseCommit,
          clientRequestId: id,
          ...extra,
        });
        const failMsg = (input: DelegateIn, session = "s1") =>
          mcp.delegateTask(scopeOf(session), input).pipe(
            Effect.flip,
            Effect.map((e) => e.message),
            Effect.orDie,
          );
        return {
          mcp,
          gitDriver,
          store,
          commands,
          orch,
          sessions,
          sink,
          launcher,
          enrichment,
          projects,
          sql,
          fs,
          path,
          home,
          repoDir,
          policyFile,
          stateDir,
          stopFile,
          baseCommit,
          policySha,
          git,
          logs,
          counts: () => ({ scanCalls, refreshCalls }),
          stage,
          privReq,
          failMsg,
        };
      });
      return { envLayer, home, init };
    });
  type PrivateCtx = Effect.Success<Effect.Success<ReturnType<typeof setupPrivate>>["init"]>;
  const withPrivateFx = <A, E>(
    o: PrivateFxOpts,
    body: (ctx: PrivateCtx) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
  ) =>
    setupPrivate(o).pipe(
      Effect.flatMap(({ envLayer, home, init }) =>
        init.pipe(
          Effect.flatMap(body),
          Effect.provide(envLayer),
          Effect.provideService(HostProcess.HomeDirectory, home),
        ),
      ),
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );

  it.effect("refuses new explicit private calls while off without reading the caller", () => {
    let callerReads = 0;
    return withPrivateFx(
      {
        withPolicy: false,
        wrapThreads: (real) => ({
          ...real,
          getThreadRecords: (...args) =>
            Effect.sync(() => (callerReads += 1)).pipe(
              Effect.andThen(real.getThreadRecords(...args)),
            ),
        }),
      },
      ({ failMsg, privReq, logs }) =>
        Effect.gen(function* () {
          assert.strictEqual(yield* failMsg(privReq("off")), "private-off");
          assert.strictEqual(callerReads, 0);
          const output = logs.join("\n");
          assert.include(output, "private-off");
          assert.notInclude(output, CALLER);
        }),
    );
  });

  it.effect("rejects ambiguous or rewritten origins before spending a private receipt", () =>
    Effect.gen(function* () {
      const pub = "https://github.com/uitgwilliams/t3code.git";
      const priv = "https://github.com/example/priv.git";
      const cases: ReadonlyArray<
        readonly [string, string | null | undefined, PrivateFxOpts["extraGit"]?]
      > = [
        ["second URL", pub, [["remote", "set-url", "--add", "origin", priv]]],
        ["public origin rewritten to private", pub, [["config", `url.${priv}.insteadOf`, pub]]],
        ["private origin rewritten to public", priv, [["config", `url.${pub}.insteadOf`, priv]]],
        ["no origin", undefined],
        ["no checkout", null],
      ];
      for (const [label, remoteUrl, extraGit] of cases) {
        yield* withPrivateFx({ remoteUrl, extraGit }, ({ stage, privReq, failMsg, fs }) =>
          Effect.gen(function* () {
            const receipt = yield* stage("ambiguous-origin");
            assert.strictEqual(
              yield* failMsg(privReq("ambiguous-origin")),
              "receipt-mismatch",
              label,
            );
            assert.isTrue(yield* fs.exists(receipt.waitingPath), label);
            assert.isFalse(yield* fs.exists(receipt.usedPath), label);
          }),
        );
      }
    }),
  );

  it.effect.each(["new call", "replay"] as const)(
    "keeps private caller transcript failures out of logs on %s",
    (kind) =>
      withPrivateFx(
        { legacyThreadImports: true },
        ({ mcp, sql, store, logs, privReq, failMsg, baseCommit }) =>
          Effect.gen(function* () {
            const clientRequestId = "caller-transcript";
            if (kind === "replay") {
              const receiptKey = yield* deriveOpenCodePrivateReceiptKey({
                environmentId: ENV,
                callerThreadId: CALLER,
                clientRequestId,
              });
              const commandId = CommandId.make(
                `command:opencode-private:delegate-task:${receiptKey}`,
              );
              yield* store.insert({
                admissionId: "a".repeat(32),
                receiptKey,
                commandId,
                threadId: IdAllocator.derive.delegatedTaskThread({ commandId }),
                projectId: PROJ,
                callerThreadId: CALLER,
                taskSha256: TASK_SHA,
                baseCommit,
                selectionJson: JSON.stringify(PRIV_TARGET),
                requestedTargetSha256: "0".repeat(64),
                policySha256: "0".repeat(64),
                claims: ["src/Label.tsx"],
                expiresAt: "2027-02-01T18:00:00.000Z",
                createdAt: BASE_MS,
              });
            }
            yield* sql`DROP TABLE orchestration_v2_legacy_imports`;
            const beforePrivate = logs.length;
            assert.strictEqual(yield* failMsg(privReq(clientRequestId)), "private-check-failed");
            const privateLogs = logs.slice(beforePrivate).join("\n");
            const beforeOrdinary = logs.length;
            const ordinary = yield* mcp
              .delegateTask(scopeOf(), { task: "Ordinary task" })
              .pipe(Effect.flip);
            assert.strictEqual(ordinary.code, "orchestration_error");
            const ordinaryLogs = logs.slice(beforeOrdinary).join("\n");
            assert.include(ordinaryLogs, CALLER);
            assert.include(ordinaryLogs, "Unable to hydrate migrated v1 thread transcript");
            assert.include(ordinaryLogs, "orchestration_v2_legacy_imports");
            assert.include(privateLogs, "private-check-failed");
            for (const leaked of [CALLER, "Unable to hydrate", "orchestration_v2_legacy_imports"]) {
              assert.notInclude(privateLogs, leaked, kind);
            }
          }),
      ),
  );

  it.effect.each(["first call", "retry"] as const)(
    "preserves the ordinary remote caller read behavior on %s",
    (kind) =>
      withPrivateFx(
        {
          withPolicy: false,
          legacyThreadImports: true,
          wrapThreads: (real) => ({
            ...real,
            getThreadRecords: (threadId, fields, filter) =>
              kind === "retry" && fields.some((field) => field === "runs")
                ? Effect.fail(
                    new OrchestratorProjectionError({
                      threadId,
                      cause: new Error("Active runs unavailable"),
                    }),
                  )
                : real.getThreadRecords(threadId, fields, filter),
          }),
        },
        ({ mcp, orch, sql }) =>
          Effect.gen(function* () {
            const scope = scopeOf();
            const peer = EnvironmentId.make("peer");
            const target = { environmentId: peer, providerInstanceId: OC, model: MODEL };
            const request = { task: "Remote task", target };
            if (kind === "first call") {
              yield* sql`DROP TABLE orchestration_v2_legacy_imports`;
              const err = yield* mcp.delegateTask(scope, request).pipe(Effect.flip);
              assert.deepStrictEqual(
                [err.code, err.message],
                ["thread_not_found", "The calling thread was not found."],
              );
              return;
            }

            const clientRequestId = "remote-retry";
            const commandId = OrchestratorMcpService.stableCommandId({
              scope,
              requestKey: clientRequestId,
              operation: "remote-delegate",
            });
            const parentRun = (yield* orch.getThreadProjection(CALLER)).runs[0]!;
            const remoteChild = {
              environmentId: peer,
              threadId: ThreadId.make("thread:already-remote"),
              label: "Peer",
              title: "Remote task",
            };
            yield* orch.dispatch({
              type: "delegated_task.remote.request",
              commandId,
              parentThreadId: CALLER,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              task: request.task,
              driver: ProviderDriverKind.make("opencode"),
              modelSelection: { instanceId: OC, model: MODEL },
              remoteChild,
              completionWake: "always",
            });
            const retried = yield* mcp.delegateTask(scope, { ...request, clientRequestId });
            assert.deepStrictEqual(retried.remoteChild, remoteChild);
            assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 1);
          }),
      ),
  );

  it.effect("refuses a project root change after checking the origin and before spending", () => {
    let moveProject = Effect.void;
    return withPrivateFx(
      {
        remoteUrl: "https://github.com/example/app.git",
        wrapProviderRegistry: (real) => ({
          ...real,
          getProviders: Effect.suspend(() => moveProject).pipe(Effect.andThen(real.getProviders)),
        }),
      },
      ({ projects, orch, fs, stage, privReq, failMsg }) =>
        Effect.gen(function* () {
          const nextRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-private-root-update-" });
          const receipt = yield* stage("root-change");
          moveProject = projects
            .update({
              commandId: CommandId.make("move-project"),
              projectId: PROJ,
              workspaceRoot: nextRoot,
            })
            .pipe(Effect.orDie, Effect.asVoid);
          assert.strictEqual(yield* failMsg(privReq("root-change")), "receipt-mismatch");
          assert.isTrue(yield* fs.exists(receipt.waitingPath));
          assert.isFalse(yield* fs.exists(receipt.usedPath));
          assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 0);
        }),
    );
  });

  it.effect("refuses ordinary OpenCode and both legacy modes in a non-public project", () =>
    withPrivateFx(
      { remoteUrl: "https://github.com/example/app.git" },
      ({ mcp, orch, fs, stage, baseCommit }) =>
        Effect.gen(function* () {
          for (const mode of [undefined, "opencode-trial-ro", "opencode-trial-rw-sandbox"]) {
            const clientRequestId = mode ?? "plain-opencode";
            const receipt = yield* stage(clientRequestId);
            const err = yield* mcp
              .delegateTask(scopeOf(), {
                task: "OpenCode task",
                target: { providerInstanceId: OC, model: MODEL, options: opts(mode, "high") },
                isolation: "worktree",
                baseCommit,
                clientRequestId,
              })
              .pipe(Effect.flip);
            assert.strictEqual(err.code, "orchestration_error");
            assert.include(err.message, OPENCODE_PROJECT_REFUSAL);
            assert.isTrue(yield* fs.exists(receipt.waitingPath));
            assert.isFalse(yield* fs.exists(receipt.usedPath));
          }
          assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 0);
        }),
    ),
  );

  it.effect("refuses private receipt intake when the Git origin host does not match", () =>
    Effect.gen(function* () {
      for (const [label, remoteUrl, policyRepo, expected] of [
        [
          "evil host with unqualified policy",
          "https://evil.example/example/app.git",
          "example/app",
          "receipt-mismatch",
        ],
        [
          "gitlab host with unqualified policy",
          "https://gitlab.com/example/app.git",
          "example/app",
          "receipt-mismatch",
        ],
        [
          "gitlab host with gitlab-qualified policy",
          "https://GitLab.COM/Example/App.git",
          "gitlab.com/example/app",
          "private-off",
        ],
        [
          "ssh evil host with unqualified policy",
          "git@evil.example:example/app.git",
          "example/app",
          "receipt-mismatch",
        ],
        [
          "non-default port on github",
          "https://github.com:8443/example/app.git",
          "example/app",
          "receipt-mismatch",
        ],
        [
          "github host with gitlab-qualified policy",
          "https://github.com/example/app.git",
          "gitlab.com/example/app",
          "private-off",
        ],
        [
          "github host with custom-host policy",
          "https://github.com/example/app.git",
          "git.example.com/example/app",
          "private-off",
        ],
      ] as const) {
        yield* withPrivateFx({ remoteUrl, policyRepo }, ({ stage, privReq, failMsg, orch }) =>
          Effect.gen(function* () {
            yield* stage("wrong-host");
            assert.strictEqual(yield* failMsg(privReq("wrong-host")), expected, label);
            assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 0, label);
          }),
        );
      }
      yield* withPrivateFx(
        { remoteUrl: "https://GitHub.COM/Example/App.git", policyRepo: "github.com/example/app" },
        ({ mcp, stage, privReq }) =>
          Effect.gen(function* () {
            yield* stage("matched-host");
            const res = yield* mcp.delegateTask(scopeOf(), privReq("matched-host"));
            assert.isNotNull(res.childThreadId);
          }),
      );
    }),
  );

  const privateRequestFixture = (ctx: PrivateCtx) =>
    Effect.gen(function* () {
      const parent = (yield* ctx.orch.getThreadProjection(CALLER)).runs[0]!;
      const commandId = CommandId.make("command:opencode-private:delegate-task:start-check");
      const threadId = IdAllocator.derive.delegatedTaskThread({ commandId });
      const modelSelection = { instanceId: OC, model: MODEL, options: PRIV_TARGET.options };
      yield* ctx.store.insert({
        admissionId: "a".repeat(32),
        receiptKey: "b".repeat(64),
        threadId,
        commandId,
        projectId: PROJ,
        callerThreadId: CALLER,
        taskSha256: TASK_SHA,
        baseCommit: ctx.baseCommit,
        selectionJson: JSON.stringify({
          ...modelSelection,
          options: [...modelSelection.options].toSorted((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          ),
        }),
        requestedTargetSha256: "e".repeat(64),
        policySha256: ctx.policySha,
        claims: ["src/label.ts"],
        expiresAt: "2027-02-01T18:00:00.000Z",
        createdAt: BASE_MS,
      });
      const commit = ctx.orch.dispatch({
        type: "delegated_task.request",
        commandId,
        parentThreadId: CALLER,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        task: TASK,
        modelSelection,
        creationSource: "mcp",
        createdBy: "agent",
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: {
          type: "worktree",
          exactBase: true,
          startFromOrigin: false,
          baseRef: ctx.baseCommit,
        },
      });
      const cwd = ctx.path.join(ctx.home, "session");
      const providerSessionId = IdAllocator.derive.providerSession({
        providerInstanceId: OC,
        trialThreadId: threadId,
      });
      const prepare = Effect.gen(function* () {
        yield* ctx.git(["worktree", "add", "-b", "session", cwd, ctx.baseCommit]);
        const run = (yield* ctx.orch.getThreadProjection(threadId)).runs[0]!;
        yield* ctx.orch.dispatch({
          type: "thread.metadata.update",
          threadId,
          commandId: CommandId.make(`${commandId}:workspace`),
          branch: "session",
          worktreePath: cwd,
        });
        yield* ctx.orch.dispatch({
          type: "prepared-run.release",
          threadId,
          runId: run.id,
          commandId: CommandId.make(`${commandId}:release`),
        });
      }).pipe(Effect.provideService(PrivateWorkspacePreparation, true));
      const openInput = {
        threadId,
        providerSessionId,
        modelSelection,
        expectedDriver: ProviderDriverKind.make("opencode"),
        runtimePolicy: { cwd, runtimeMode: "full-access", interactionMode: "default" } as const,
      };
      return {
        commit,
        prepare,
        openInput,
        open: ctx.sessions.open(openInput),
        threadId,
        providerSessionId,
      };
    });

  const privateStartRefusals = [
    ["row for another thread only", "receipt-missing"],
    ["project", "receipt-mismatch"],
    ["base", "receipt-mismatch"],
    ["selection", "receipt-mismatch"],
    ["task digest", "receipt-mismatch"],
    ["origin host", "receipt-mismatch"],
    ["expired", "receipt-expired"],
    ["removed", "private-off"],
    ["changed", "policy-changed"],
    ["stopped", "private-stopped"],
    ["oversized policy", "private-off"],
    ["tracked", "receipt-mismatch"],
    ["nested", "receipt-mismatch"],
    ["driver", "receipt-mismatch"],
    ["origin", "receipt-mismatch", true],
    ["head", "receipt-mismatch", true],
    ["extra root", "receipt-mismatch", true],
    ["stored message text", "receipt-mismatch", true],
    ["missing user message", "receipt-mismatch", true],
    ["second run", "private-one-turn-only", true],
  ] as const;
  const otherOrigin = "https://github.com/example/other";
  const otherHostOrigin = "https://evil.example/example/app.git";

  it.effect.each(
    privateStartRefusals.flatMap(([change, reason, openOnly]) =>
      (openOnly ? [true] : [false, true]).map((start) => ({ change, reason, start })),
    ),
  )("refuses $change at session open ($start) or commit", ({ change, reason, start }) => {
    let driver = ProviderDriverKind.make("opencode");
    let opens = 0;
    return withPrivateFx(
      {
        remoteUrl: "https://github.com/example/app.git",
        openCodeDriver: () => driver,
        onOpenCodeSession: () => (opens += 1),
      },
      (ctx) =>
        Effect.gen(function* () {
          const { commit, prepare, openInput, threadId } = yield* privateRequestFixture(ctx);
          let runtimePolicy: Parameters<typeof ctx.sessions.open>[0]["runtimePolicy"] =
            openInput.runtimePolicy;
          if (start) {
            yield* commit;
            yield* prepare;
          }
          switch (change) {
            case "row for another thread only":
              yield* ctx.sql`UPDATE g3_opencode_private_admissions SET thread_id = 'other' WHERE thread_id = ${threadId}`;
              break;
            case "project":
              yield* ctx.sql`UPDATE g3_opencode_private_admissions SET project_id = 'other' WHERE thread_id = ${threadId}`;
              break;
            case "base":
              yield* ctx.sql`UPDATE g3_opencode_private_admissions SET base_commit = ${"0".repeat(40)} WHERE thread_id = ${threadId}`;
              break;
            case "selection":
              yield* ctx.sql`UPDATE g3_opencode_private_admissions SET selection_json = '{}' WHERE thread_id = ${threadId}`;
              break;
            case "task digest":
              yield* ctx.sql`UPDATE g3_opencode_private_admissions SET task_sha256 = ${"0".repeat(64)} WHERE thread_id = ${threadId}`;
              break;
            case "origin host":
              yield* ctx.git(["remote", "set-url", "origin", otherHostOrigin]);
              break;
            case "stored message text":
              yield* ctx.sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 'Tampered task.\n') WHERE thread_id = ${threadId}`;
              break;
            case "missing user message":
              yield* ctx.sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`;
              break;
            case "expired":
              yield* TestClock.setTime(Date.parse("2027-02-01T18:00:00.000Z"));
              break;
            case "removed":
              yield* ctx.fs.remove(ctx.policyFile);
              break;
            case "changed":
              yield* ctx.fs.writeFileString(ctx.policyFile, policyFor() + "\n");
              break;
            case "stopped":
              yield* ctx.fs.writeFileString(ctx.stopFile, "");
              break;
            case "oversized policy":
              yield* ctx.fs.writeFileString(ctx.policyFile, " ".repeat(65_537));
              break;
            case "extra root":
            case "tracked":
            case "nested": {
              const folder = ctx.path.join(change === "nested" ? ctx.repoDir : ctx.home, "other");
              yield* ctx.git(["init", folder]);
              yield* ctx.git(["-C", folder, "remote", "add", "origin", otherOrigin]);
              if (change === "tracked") {
                yield* ctx.sql`UPDATE projection_projects SET tracked_folders_json =
                ${JSON.stringify([{ path: folder, name: "Other" }])} WHERE project_id = ${PROJ}`;
              } else if (change === "extra root") {
                runtimePolicy = {
                  ...runtimePolicy,
                  workspace: { folders: [], extraRoots: [folder] },
                };
              }
              break;
            }
            case "driver":
              driver = ProviderDriverKind.make("codex");
              break;
            case "origin":
              yield* ctx.git(["remote", "set-url", "origin", otherOrigin]);
              break;
            case "head": {
              const { cwd } = openInput.runtimePolicy;
              yield* ctx.git(["-C", cwd, "commit", "--allow-empty", "-m", "moved"]);
              break;
            }
            case "second run": {
              const now = yield* DateTime.now;
              yield* ctx.sink.write({
                events: [
                  runEvent(
                    "event:second-run",
                    "run.created",
                    makePersistedRun(threadId, RunId.make("second"), now, {
                      status: "starting",
                      ordinal: 2,
                    }),
                    now,
                  ),
                ],
              });
              break;
            }
          }
          const open = ctx.sessions.open({ ...openInput, runtimePolicy });
          const failure = yield* start ? open.pipe(Effect.flip) : commit.pipe(Effect.flip);
          const expected =
            !start && ["row for another thread only", "base"].includes(change)
              ? "private-one-turn-only"
              : reason;
          assert.equal(failure.message, expected);
          assert.equal(opens, 0);
          if (!start) {
            assert.lengthOf((yield* ctx.orch.getThreadProjection(CALLER)).subagents, 0);
            if (change === "driver") {
              driver = ProviderDriverKind.make("opencode");
              assert.equal((yield* open.pipe(Effect.flip)).message, "private-check-failed");
              assert.equal(opens, 0);
            }
          }
        }),
    );
  });

  it.effect("opens the admitted private session once and refuses reuse, resume and reopen", () => {
    let opens = 0;
    return withPrivateFx(
      {
        remoteUrl: "https://github.com/example/app.git",
        openFakeSession: true,
        onOpenCodeSession: () => (opens += 1),
      },
      (ctx) =>
        Effect.gen(function* () {
          const { commit, prepare, open, openInput, providerSessionId } =
            yield* privateRequestFixture(ctx);
          yield* commit;
          yield* prepare;
          assert.equal(
            (yield* ctx.sessions
              .open({ ...openInput, initialNativeThreadId: "old" })
              .pipe(Effect.flip)).message,
            "private-one-turn-only",
          );
          const results = yield* Effect.forEach([open, open], Effect.result, { concurrency: 2 });
          assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
          const valid = results.find((result) => result._tag === "Success")!.success;
          assert.equal(
            (yield* ctx.sessions
              .open({ ...openInput, resumeFromSession: valid.providerSession })
              .pipe(Effect.flip)).message,
            "private-one-turn-only",
          );
          yield* ctx.sessions.detach({ threadId: openInput.threadId, providerSessionId });
          yield* ctx.sessions.close(providerSessionId);
          assert.equal((yield* open.pipe(Effect.flip)).message, "private-one-turn-only");
          assert.equal(opens, 1);
        }),
    );
  });

  it.effect("refuses a swapped live adapter even without an expected-driver hint", () => {
    let opens = 0;
    return withPrivateFx(
      {
        remoteUrl: "https://github.com/example/app.git",
        openCodeDriver: () => ProviderDriverKind.make("codex"),
        openFakeSession: true,
        onOpenCodeSession: () => (opens += 1),
      },
      (ctx) =>
        Effect.gen(function* () {
          const { threadId, openInput } = yield* privateRequestFixture(ctx);
          const now = yield* DateTime.now;
          const { modelSelection, providerSessionId, runtimePolicy } = openInput;
          yield* ctx.sink.write({
            events: [
              threadCreatedEvent(
                "event:private-swap",
                makeThread(threadId, now, {
                  projectId: PROJ,
                  modelSelection,
                  providerInstanceId: OC,
                }),
                now,
              ),
            ],
          });
          const result = yield* ctx.sessions
            .open({
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy: { ...runtimePolicy, cwd: ctx.repoDir },
            })
            .pipe(Effect.result);
          assert.equal(opens, 0);
          assert.equal(result._tag === "Failure" && result.failure.message, "receipt-mismatch");
        }),
    );
  });

  it.effect("redacts private adapter startup failure from logs and trace records", () => {
    let diagnostic = "";
    return withPrivateFx(
      {
        remoteUrl: "https://github.com/example/app.git",
        onOpenCodeSession: () => {
          throw new Error(diagnostic);
        },
      },
      (ctx) =>
        Effect.gen(function* () {
          const { commit, prepare, open } = yield* privateRequestFixture(ctx);
          yield* commit;
          yield* prepare;
          diagnostic = `adapter detail ${ctx.repoDir} ${TASK}`;
          const records: TraceRecord[] = [];
          const filePath = ctx.path.join(ctx.home, "trace.jsonl");
          const tracer = yield* makeLocalFileTracer({
            filePath,
            maxBytes: 4096,
            maxFiles: 1,
            batchWindowMs: 0,
            sink: {
              filePath,
              push: (record) => void records.push(record),
              flush: Effect.void,
              flushSync: () => {},
              close: () => Effect.void,
            },
          });
          const logStart = ctx.logs.length;
          const error = yield* open.pipe(Effect.withTracer(tracer), Effect.flip);
          assert.equal(error.message, "private-check-failed");
          assert.deepEqual(records, []);
          const logs = ctx.logs.slice(logStart).join("\n");
          for (const secret of [ctx.repoDir, TASK, "adapter detail"])
            assert.notInclude(logs, secret);
        }),
    );
  });

  it.effect("does not re-probe a missing OpenCode model in a non-public folder", () => {
    let driver = ProviderDriverKind.make("codex");
    return withPrivateFx(
      { remoteUrl: "https://github.com/example/app.git", openCodeDriver: () => driver },
      ({ mcp, counts }) =>
        Effect.gen(function* () {
          const request = {
            task: "Do work",
            target: { providerInstanceId: OC, model: "missing-model" },
            isolation: "worktree",
          } as const;
          const before = yield* mcp.delegateTask(scopeOf(), request).pipe(Effect.flip);
          assert.equal(before.code, "model_unavailable");
          assert.deepEqual(counts(), { refreshCalls: 1, scanCalls: 1 });
          driver = ProviderDriverKind.make("opencode");
          const after = yield* mcp.delegateTask(scopeOf(), request).pipe(Effect.flip);
          assert.equal(after.code, "model_unavailable");
          assert.deepEqual(counts(), { refreshCalls: 1, scanCalls: 1 });
        }),
    );
  });

  it.effect(
    "spends receipt, records row, preserves raw task/neutral title, dedupes concurrent waits and restart repeats, and rejects reuse",
    () =>
      withPrivateFx(
        { remoteUrl: "https://github.com/example/app.git" },
        ({ mcp, store, orch, fs, baseCommit, policyFile, stateDir, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            const staged = yield* stage("private-example-1");
            const req = privReq("private-example-1", {
              title: "Sensitive client title",
              role: "implementation",
            });
            let entered!: () => void;
            let release!: () => void;
            const enteredP = new Promise<void>((r) => (entered = r));
            const releaseP = new Promise<void>((r) => (release = r));
            const waitFiber = yield* mcp
              .delegateTask(scopeOf("s1"), { ...req, mode: "wait", timeoutMs: 30_000 })
              .pipe(
                Effect.provideService(OpenCodePrivateAdmissionTestHooks, {
                  beforeLink: () => (entered(), releaseP),
                }),
                Effect.onExit(() => Effect.sync(entered)),
                Effect.forkChild,
              );
            yield* Effect.promise(() => enteredP);
            const secondFiber = yield* mcp.delegateTask(scopeOf("s1"), req).pipe(Effect.forkChild);
            release();
            const concurrent = yield* Fiber.join(secondFiber);
            assert.isUndefined(waitFiber.pollUnsafe());
            yield* Fiber.interrupt(waitFiber);

            assert.deepStrictEqual(
              [yield* fs.exists(staged.waitingPath), yield* fs.exists(staged.usedPath)],
              [false, true],
            );
            const child = yield* orch.getThreadProjection(concurrent.childThreadId!);
            assert.deepStrictEqual(
              [child.thread.title, child.messages[0]?.text],
              ["OpenCode private task", TASK],
            );
            assert.deepStrictEqual(child.runs[0]?.workspacePreparation, {
              type: "worktree",
              baseRef: baseCommit,
              exactBase: true,
              startFromOrigin: false,
            });
            const row = Option.getOrThrow(yield* store.findByReceiptKey(staged.key));
            assert.deepStrictEqual(
              [row.admissionId, row.threadId, row.taskSha256, row.claims],
              [
                "a".repeat(32),
                concurrent.childThreadId,
                TASK_SHA,
                ["src/Label.tsx", "src/label.ts"],
              ],
            );
            assert.isFalse(JSON.stringify(row).includes("Rename the label"));

            yield* fs.chmod(policyFile, 0o000);
            yield* fs.chmod(stateDir, 0o000);
            const repeated = yield* mcp
              .delegateTask(scopeOf("session-after-restart"), req)
              .pipe(
                Effect.ensuring(
                  Effect.all([fs.chmod(policyFile, 0o600), fs.chmod(stateDir, 0o700)]).pipe(
                    Effect.ignore,
                  ),
                ),
              );
            assert.deepStrictEqual(
              [repeated.taskId, repeated.childThreadId],
              [concurrent.taskId, concurrent.childThreadId],
            );

            for (const bad of [
              { ...req, task: "Other task.\n" },
              { ...req, baseCommit: "0".repeat(40) },
              {
                ...req,
                target: { ...PRIV_TARGET, options: opts(OPENCODE_PRIVATE_SANDBOX_MODE, "low") },
              },
            ])
              assert.strictEqual(yield* failMsg(bad), "receipt-reused");
            yield* stage("private-example-dup");
            assert.strictEqual(yield* failMsg(privReq("private-example-dup")), "receipt-reused");
            assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 1);
          }),
      ),
  );

  it.effect("fails closed on crash between spend and row, and between row and dispatch", () =>
    Effect.gen(function* () {
      yield* withPrivateFx(
        { remoteUrl: "https://github.com/example/app.git" },
        ({ mcp, store, fs, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            const staged = yield* stage("crash-spend");
            const req = privReq("crash-spend");
            const err = yield* mcp.delegateTask(scopeOf(), req).pipe(
              Effect.provideService(OpenCodePrivateAdmissionTestHooks, {
                afterUnlink: () => {
                  throw new Error("crash");
                },
              }),
              Effect.flip,
            );
            assert.strictEqual(err.message, "private-check-failed");
            assert.isTrue(yield* fs.exists(staged.usedPath));
            assert.isTrue(Option.isNone(yield* store.findByReceiptKey(staged.key)));
            assert.strictEqual(yield* failMsg(req), "receipt-reused");
          }),
      );
      let failDispatch = true;
      yield* withPrivateFx(
        {
          remoteUrl: "https://github.com/example/app.git",
          wrapThreads: (real) => ({
            ...real,
            dispatch: (cmd) =>
              failDispatch && cmd.type === "delegated_task.request"
                ? Effect.fail(new OrchestratorProjectionError({ threadId: CALLER }))
                : real.dispatch(cmd),
          }),
        },
        ({ store, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            const staged = yield* stage("crash-dispatch");
            const req = privReq("crash-dispatch");
            assert.strictEqual(yield* failMsg(req), "private-check-failed");
            assert.isTrue(Option.isSome(yield* store.findByReceiptKey(staged.key)));
            failDispatch = false;
            assert.strictEqual(yield* failMsg(req, "s2"), "receipt-reused");
          }),
      );
    }),
  );

  it.effect("leaves receipt waiting on every early refusal and never runs scanWorkspace", () =>
    Effect.gen(function* () {
      yield* withPrivateFx(
        { remoteUrl: "https://github.com/example/app.git" },
        ({ fs, stopFile, counts, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            const staged = yield* stage("early-refusal");
            const base = privReq("early-refusal");
            const tgt = (over: Partial<NonNullable<DelegateIn["target"]>>): DelegateIn => ({
              ...base,
              target: { ...PRIV_TARGET, ...over },
            });
            const cases: ReadonlyArray<readonly [string, DelegateIn, string]> = [
              [
                "missing clientRequestId",
                { ...base, clientRequestId: undefined },
                "receipt-missing",
              ],
              ["logicalRequestId", { ...base, logicalRequestId: "log-1" }, "receipt-missing"],
              ["shared isolation", { ...base, isolation: "shared" }, "receipt-mismatch"],
              ["missing baseCommit", { ...base, baseCommit: undefined }, "receipt-mismatch"],
              ["bad baseCommit", { ...base, baseCommit: "main" }, "receipt-mismatch"],
              ["absent baseCommit", { ...base, baseCommit: "0".repeat(40) }, "receipt-mismatch"],
              [
                "remote env",
                tgt({ environmentId: EnvironmentId.make("peer") }),
                "receipt-mismatch",
              ],
              [
                "missing variant",
                tgt({ options: opts(OPENCODE_PRIVATE_SANDBOX_MODE) }),
                "receipt-mismatch",
              ],
              ["unlisted model", tgt({ model: "opencode-go/unlisted" }), "receipt-mismatch"],
            ];
            for (const [label, input, expected] of cases) {
              assert.strictEqual(yield* failMsg(input), expected, label);
              assert.deepStrictEqual(
                [yield* fs.exists(staged.waitingPath), yield* fs.exists(staged.usedPath)],
                [true, false],
                label,
              );
            }
            yield* fs.writeFileString(stopFile, "stop");
            assert.strictEqual(yield* failMsg(base), "private-stopped");
            assert.isTrue(yield* fs.exists(staged.waitingPath));
            assert.deepStrictEqual(counts(), { scanCalls: 0, refreshCalls: 0 });
          }),
      );
      yield* withPrivateFx(
        { remoteUrl: "https://github.com/example/app.git", opencodeEnabled: false },
        ({ fs, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            const staged = yield* stage("disabled-oc");
            assert.strictEqual(yield* failMsg(privReq("disabled-oc")), "receipt-mismatch");
            assert.isTrue(yield* fs.exists(staged.waitingPath));
          }),
      );
    }),
  );

  it.effect(
    "keeps ordinary OpenCode and other providers independent of the admission store and switch",
    () =>
      withPrivateFx(
        {
          remoteUrl: "https://github.com/uitgwilliams/t3code.git",
          extraGit: [["remote", "add", "upstream-ro", "https://github.com/pingdotgg/t3code.git"]],
        },
        ({ mcp, orch, sql, baseCommit, privReq, failMsg }) =>
          Effect.gen(function* () {
            let switchReads = 0;
            const tracer = Tracer.make({
              span(options) {
                if (options.name === "OpenCodePrivateAdmission.readSwitch") switchReads += 1;
                return new Tracer.NativeSpan(options);
              },
            });
            yield* sql`DROP TABLE g3_opencode_private_admissions`;
            yield* Effect.gen(function* () {
              const cxTarget = { providerInstanceId: CX, model: "gpt-5.4" };
              const c1 = yield* mcp.delegateTask(scopeOf(), {
                task: "  Check this  ",
                target: cxTarget,
                clientRequestId: "  codex-req  ",
              });
              assert.strictEqual(
                (yield* orch.getThreadProjection(c1.childThreadId!)).messages[0]?.text,
                "Check this",
              );
              assert.strictEqual(
                (yield* mcp.delegateTask(scopeOf(), {
                  task: "Check this",
                  target: cxTarget,
                  clientRequestId: "codex-req",
                })).childThreadId,
                c1.childThreadId,
              );
              const l1 = yield* mcp.delegateTask(scopeOf(), {
                task: "  Logical  ",
                target: cxTarget,
                logicalRequestId: "log-trim",
              });
              assert.strictEqual(
                (yield* mcp.delegateTask(scopeOf(), {
                  task: "Logical",
                  target: cxTarget,
                  logicalRequestId: "log-trim",
                })).childThreadId,
                l1.childThreadId,
              );
              const pubTrial = yield* mcp.delegateTask(scopeOf(), {
                task: "Public trial",
                target: {
                  providerInstanceId: OC,
                  model: MODEL,
                  options: opts("opencode-trial-ro", "high"),
                },
                isolation: "worktree",
                baseCommit,
                clientRequestId: "pub-1",
              });
              assert.isNotNull(pubTrial.childThreadId);
              const ordinary = yield* mcp.delegateTask(scopeOf(), {
                task: "Plain OpenCode",
                target: { providerInstanceId: OC, model: MODEL },
                clientRequestId: "plain-opencode",
              });
              assert.isNotNull(ordinary.childThreadId);
            }).pipe(Effect.withTracer(tracer));
            assert.strictEqual(switchReads, 0);
            assert.strictEqual(yield* failMsg(privReq("early-db-err")), "private-check-failed");
            assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 4);
          }),
      ),
  );

  it.effect(
    "replays a recorded private admission from stored facts without a catalog or private files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-priv-f2-db-" });
        const dbPath = path.join(dbDir, "state.sqlite");
        yield* withPrivateFx(
          { remoteUrl: "https://github.com/example/app.git", databasePath: dbPath },
          ({ mcp, orch, home, policyFile, stateDir, stage, privReq }) =>
            Effect.gen(function* () {
              yield* stage("f2-replay");
              const req = privReq("f2-replay");
              const first = yield* mcp.delegateTask(scopeOf("s1"), req);

              // Same options in another order is the same request.
              const reversed = yield* mcp.delegateTask(scopeOf("s2"), {
                ...req,
                target: {
                  ...PRIV_TARGET,
                  options: [
                    { id: "variant", value: "high" },
                    { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: OPENCODE_PRIVATE_SANDBOX_MODE },
                  ],
                },
              });
              assert.deepStrictEqual(
                [reversed.taskId, reversed.childThreadId],
                [first.taskId, first.childThreadId],
              );

              yield* fs.chmod(policyFile, 0o000);
              yield* fs.chmod(stateDir, 0o000);
              const runWithNewService = (nextProviders: ReadonlyArray<ServerProvider>) => {
                const nextBase = McpToolkitSupport.makeMcpTestBaseLayer({
                  prefix: "t3-priv-f2-next-",
                  name: "priv-f2-next",
                  environmentDescriptor: { ...defaultEnvDescriptor, environmentId: ENV },
                  databaseLayer: SqlitePersistence.layerFromPath(dbPath).pipe(
                    Layer.provide(NodeServices.layer),
                  ),
                  adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
                    makeStubAdapter(CX, ProviderDriverKind.make("codex")),
                  ]),
                  settings: {
                    providerInstances: {
                      [CX]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                    },
                  },
                });
                const nextLayer = Layer.fresh(
                  layerOrchestratorMcp({ providers: nextProviders }).pipe(
                    Layer.provideMerge(nextBase),
                  ),
                );
                return Effect.flatMap(OrchestratorMcpService.OrchestratorMcpService, (nextMcp) =>
                  nextMcp.delegateTask(scopeOf("after-restart"), req),
                ).pipe(
                  Effect.provide(nextLayer, { local: true }),
                  Effect.provideService(HostProcess.HomeDirectory, home),
                );
              };

              yield* Effect.gen(function* () {
                const missingProvider = yield* runWithNewService([prov(CX, "codex", "gpt-5.4")]);
                assert.deepStrictEqual(
                  [missingProvider.taskId, missingProvider.childThreadId],
                  [first.taskId, first.childThreadId],
                );
                const missingModel = yield* runWithNewService([
                  prov(CX, "codex", "gpt-5.4"),
                  prov(OC, "opencode", "opencode-go/other-model"),
                ]);
                assert.deepStrictEqual(
                  [missingModel.taskId, missingModel.childThreadId],
                  [first.taskId, first.childThreadId],
                );
                assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 1);
              }).pipe(
                Effect.ensuring(
                  Effect.all([fs.chmod(policyFile, 0o600), fs.chmod(stateDir, 0o700)]).pipe(
                    Effect.ignore,
                  ),
                ),
              );
            }),
        );
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "refuses another advertised OpenCode model and a custom enabled OpenCode instance before spending",
    () => {
      const OC_CUSTOM = ProviderInstanceId.make("opencode-custom");
      const OTHER_MODEL = "opencode-go/other-advertised";
      return withPrivateFx(
        {
          remoteUrl: "https://github.com/example/app.git",
          providers: [
            prov(CX, "codex", "gpt-5.4"),
            prov(OC, "opencode", MODEL, [OTHER_MODEL]),
            prov(OC_CUSTOM, "opencode", MODEL),
          ],
          extraAdapters: [makeStubAdapter(OC_CUSTOM, ProviderDriverKind.make("opencode"))],
          extraProviderInstances: {
            [OC_CUSTOM]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
          },
        },
        ({ fs, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            const otherModelStaged = yield* stage("f4-other-model");
            assert.strictEqual(
              yield* failMsg(
                privReq("f4-other-model", {
                  target: { ...PRIV_TARGET, model: OTHER_MODEL },
                }),
              ),
              "receipt-mismatch",
            );
            assert.deepStrictEqual(
              [
                yield* fs.exists(otherModelStaged.waitingPath),
                yield* fs.exists(otherModelStaged.usedPath),
              ],
              [true, false],
            );

            const customInstStaged = yield* stage("f4-custom-inst");
            assert.strictEqual(
              yield* failMsg(
                privReq("f4-custom-inst", {
                  target: { ...PRIV_TARGET, providerInstanceId: OC_CUSTOM },
                }),
              ),
              "receipt-mismatch",
            );
            assert.deepStrictEqual(
              [
                yield* fs.exists(customInstStaged.waitingPath),
                yield* fs.exists(customInstStaged.usedPath),
              ],
              [true, false],
            );
          }),
      );
    },
  );

  it.effect(
    "keeps caller-read failures and private wait wake-policy warnings inside the fixed-word boundary",
    () =>
      Effect.gen(function* () {
        const secretCaller = "secret-caller-db-boom";
        let failCallerRead = true;
        yield* withPrivateFx(
          {
            remoteUrl: "https://github.com/example/app.git",
            wrapThreads: (real) => ({
              ...real,
              getThreadRecords: (threadId, fields, filter) =>
                failCallerRead && threadId === CALLER
                  ? Effect.fail(
                      new OrchestratorProjectionError({
                        threadId,
                        cause: new Error(secretCaller),
                      }),
                    )
                  : real.getThreadRecords(threadId, fields, filter),
            }),
          },
          ({ mcp, logs, privReq }) =>
            Effect.gen(function* () {
              const privErr = yield* mcp
                .delegateTask(scopeOf("s1"), privReq("f5-caller-priv"))
                .pipe(Effect.flip);
              assert.deepStrictEqual(
                [privErr.code, privErr.message],
                ["invalid_request", "private-check-failed"],
              );
              const out = `${privErr.message} ${logs.join("\n")}`;
              assert.isFalse(
                [CALLER, secretCaller, "Unable to"].some((s) => out.includes(s)),
                out,
              );

              // Non-private call keeps generic caller-read error.
              const pubErr = yield* mcp
                .delegateTask(scopeOf("s1"), {
                  task: "Normal task",
                  target: { providerInstanceId: CX, model: "gpt-5.4" },
                })
                .pipe(Effect.flip);
              assert.include(pubErr.message, "Unable to read thread");
              failCallerRead = false;
            }),
        );

        const secretWake = "secret-wake-policy-boom";
        const waitSubscribed = yield* Deferred.make<void>();
        yield* withPrivateFx(
          {
            remoteUrl: "https://github.com/example/app.git",
            wrapThreads: (real) => ({
              ...real,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waitSubscribed, undefined).pipe(
                    Effect.as(real.streamStoredEventsFrom(input)),
                  ),
                ),
              dispatch: (cmd) =>
                cmd.type === "delegated_task.wake-policy"
                  ? Effect.fail(
                      new OrchestratorProjectionError({
                        threadId: CALLER,
                        cause: new Error(secretWake),
                      }),
                    )
                  : real.dispatch(cmd),
            }),
          },
          ({ mcp, logs, stage, privReq }) =>
            Effect.gen(function* () {
              yield* stage("f5-wake");
              const waitFiber = yield* mcp
                .delegateTask(scopeOf("s1"), privReq("f5-wake", { mode: "wait", timeoutMs: 100 }))
                .pipe(Effect.forkChild);
              yield* Deferred.await(waitSubscribed);
              yield* TestClock.adjust("200 millis");
              const res = yield* Fiber.join(waitFiber);
              assert.isTrue(res.waitTimedOut);
              const combined = logs.join("\n");
              assert.include(combined, "private-check-failed");
              assert.isFalse(
                [res.taskId, secretWake, "wake-policy-failed"].some((s) => combined.includes(s)),
                combined,
              );
            }),
        );
      }),
  );

  it.effect(
    "refuses ill-formed UTF-16 private tasks after the switch check without spending while keeping public tasks unchanged",
    () =>
      Effect.gen(function* () {
        const illFormed = "Rename \uD800 label.\n";
        assert.isFalse(illFormed.isWellFormed());
        yield* withPrivateFx(
          { remoteUrl: "https://github.com/example/app.git", withPolicy: false },
          ({ failMsg, privReq }) =>
            Effect.gen(function* () {
              assert.strictEqual(
                yield* failMsg(privReq("f7-off", { task: illFormed })),
                "private-off",
              );
            }),
        );
        yield* withPrivateFx(
          { remoteUrl: "https://github.com/example/app.git" },
          ({ mcp, fs, stage, privReq, failMsg }) =>
            Effect.gen(function* () {
              const staged = yield* stage("f7-on");
              assert.strictEqual(
                yield* failMsg(privReq("f7-on", { task: illFormed })),
                "receipt-mismatch",
              );
              assert.deepStrictEqual(
                [yield* fs.exists(staged.waitingPath), yield* fs.exists(staged.usedPath)],
                [true, false],
              );
              // Public Codex call accepts ill-formed text unchanged.
              const pub = yield* mcp.delegateTask(scopeOf("s1"), {
                task: illFormed,
                target: { providerInstanceId: CX, model: "gpt-5.4" },
                clientRequestId: "f7-pub",
              });
              assert.isNotNull(pub.childThreadId);
            }),
        );
      }),
  );

  it.effect(
    "reads stored workspace root without folder scan or enrichment when off and before spend when on",
    () =>
      Effect.gen(function* () {
        const forbidden = (name: string) =>
          name === "ProjectService.hydrate" ||
          name === "ProjectService.syncFolders" ||
          name === "WorkspaceFolders.discover" ||
          name.startsWith("ProjectEnrichmentService.");
        const captureSpans = () => {
          const seen: Array<string> = [];
          const tracer = Tracer.make({
            span(options) {
              if (forbidden(options.name)) seen.push(options.name);
              return new Tracer.NativeSpan(options);
            },
          });
          return { seen, tracer };
        };
        const makeStale = (
          enrichment: ProjectEnrichmentService.ProjectEnrichmentService["Service"],
          repoDir: string,
        ) =>
          Effect.gen(function* () {
            yield* TestClock.adjust("35 seconds");
            yield* enrichment.invalidate([repoDir]);
            yield* Effect.yieldNow;
          });

        yield* withPrivateFx(
          { remoteUrl: "https://github.com/example/app.git", withPolicy: false },
          ({ mcp, enrichment, repoDir, privReq }) =>
            Effect.gen(function* () {
              yield* makeStale(enrichment, repoDir);
              const { seen, tracer } = captureSpans();
              const err = yield* mcp
                .delegateTask(scopeOf("s1"), privReq("f8-off"))
                .pipe(Effect.withTracer(tracer), Effect.flip);
              yield* Effect.yieldNow;
              assert.strictEqual(err.message, "private-off");
              assert.deepStrictEqual(seen, []);
            }),
        );

        // Feature ON: no hydrate/scan/enrichment on pre-spend refusal or before receipt spend.
        yield* withPrivateFx(
          { remoteUrl: "https://github.com/example/app.git" },
          ({ mcp, enrichment, repoDir, stage, privReq }) =>
            Effect.gen(function* () {
              yield* makeStale(enrichment, repoDir);
              const refused = captureSpans();
              const err = yield* mcp
                .delegateTask(scopeOf("s1"), privReq("f8-bad-base", { baseCommit: "0".repeat(40) }))
                .pipe(Effect.withTracer(refused.tracer), Effect.flip);
              yield* Effect.yieldNow;
              assert.strictEqual(err.message, "receipt-mismatch");
              assert.deepStrictEqual(refused.seen, []);

              yield* enrichment.invalidate([repoDir]);
              yield* Effect.yieldNow;
              yield* stage("f8-on-spend");
              const beforeSpend = captureSpans();
              let seenBeforeSpend: ReadonlyArray<string> = ["not-reached"];
              const ok = yield* mcp.delegateTask(scopeOf("s1"), privReq("f8-on-spend")).pipe(
                Effect.provideService(OpenCodePrivateAdmissionTestHooks, {
                  beforeLink: () => {
                    seenBeforeSpend = [...beforeSpend.seen];
                  },
                }),
                Effect.withTracer(beforeSpend.tracer),
              );
              assert.isNotNull(ok.childThreadId);
              assert.deepStrictEqual(seenBeforeSpend, []);
            }),
        );
      }),
  );

  it.effect("refuses explicit private remote calls before provider, project, or peer reads", () =>
    Effect.gen(function* () {
      const peer = EnvironmentId.make("environment:peer-r1");
      let providerListCalls = 0;
      let projectReadCalls = 0;
      let peerCalls = 0;
      const makeOpts = (withPolicy: boolean): PrivateFxOpts => ({
        remoteUrl: "https://github.com/example/app.git",
        withPolicy,
        wrapProviderRegistry: (real) =>
          ProviderRegistry.ProviderRegistry.of({
            ...real,
            getProviders: Effect.sync(() => (providerListCalls += 1)).pipe(
              Effect.andThen(real.getProviders),
            ),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id, optsArg) =>
              Effect.sync(() => (projectReadCalls += 1)).pipe(
                Effect.andThen(real.getById(id, optsArg)),
              ),
            getWorkspaceRoot: (id, optsArg) =>
              Effect.sync(() => (projectReadCalls += 1)).pipe(
                Effect.andThen(real.getWorkspaceRoot(id, optsArg)),
              ),
          }),
        wrapRemoteDelegation: (real) => ({
          ...real,
          resolveProject: (...args) =>
            Effect.sync(() => (peerCalls += 1)).pipe(Effect.andThen(real.resolveProject(...args))),
          delegate: (...args) =>
            Effect.sync(() => (peerCalls += 1)).pipe(Effect.andThen(real.delegate(...args))),
        }),
      });
      for (const withPolicy of [false, true]) {
        yield* withPrivateFx(makeOpts(withPolicy), ({ failMsg, privReq }) =>
          Effect.gen(function* () {
            const target = { ...PRIV_TARGET, environmentId: peer };
            const expected = withPolicy ? "receipt-mismatch" : "private-off";
            assert.strictEqual(yield* failMsg(privReq("remote", { target })), expected);
            assert.strictEqual(
              yield* failMsg(privReq("remote-both-ids", { target, logicalRequestId: "remote" })),
              expected,
            );
            assert.deepStrictEqual([providerListCalls, projectReadCalls, peerCalls], [0, 0, 0]);
          }),
        );
      }
      yield* withPrivateFx(makeOpts(false), ({ mcp }) =>
        Effect.gen(function* () {
          yield* mcp
            .delegateTask(scopeOf(), {
              task: "Ordinary remote task",
              target: { environmentId: peer, providerInstanceId: OC, model: "gpt-5.4" },
              clientRequestId: "ordinary-remote",
            })
            .pipe(Effect.flip);
          assert.deepStrictEqual([providerListCalls, peerCalls], [0, 1]);
        }),
      );
    }),
  );

  it.effect("refuses inherited private mode before local dispatch or peer contact", () => {
    const caller = IdAllocator.derive.delegatedTaskThread({
      commandId: CommandId.make(`command:opencode-private:delegate-task:${"b".repeat(64)}`),
    });
    return withPrivateFx(
      {
        withPolicy: false,
        callerThreadId: caller,
        callerModelSelection: { instanceId: OC, model: MODEL, options: PRIV_TARGET.options },
        providers: [providers[0]!, { ...providers[1]!, models: [] }],
        wrapRemoteDelegation: (real) => ({
          ...real,
          resolveProject: () => Effect.die("Unexpected peer project lookup."),
        }),
      },
      ({ mcp, orch, launcher }) =>
        Effect.gen(function* () {
          for (const extra of [
            {},
            { target: { environmentId: EnvironmentId.make("peer") } },
            {
              target: {
                environmentId: EnvironmentId.make("peer"),
                driverKind: ProviderDriverKind.make("opencode"),
              },
              logicalRequestId: "inherited-peer",
            },
          ]) {
            const fail = yield* mcp
              .delegateTask(scopeOf("s1", caller, OC), {
                task: "Ordinary task",
                ...extra,
              })
              .pipe(Effect.flip);
            assert.deepStrictEqual(
              [fail.code, fail.message],
              ["invalid_request", "receipt-missing"],
            );
          }
          const callerScope = scopeOf("s1", caller, OC);
          const creation = yield* mcp
            .createThreads(callerScope, {
              threads: [{ title: "Separate thread", target: PRIV_TARGET }],
            })
            .pipe(Effect.flip);
          assert.equal(creation.code, "invalid_request");
          const launch = yield* launcher
            .launch({
              commandId: CommandId.make("receiving-launch"),
              projectId: PROJ,
              title: "Separate thread",
              createdBy: "agent",
              creationSource: "mcp",
              modelSelection: { instanceId: OC, model: MODEL, options: PRIV_TARGET.options },
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
            })
            .pipe(Effect.flip);
          assert.equal(launch.message, "private-one-turn-only");
          const schedule = yield* mcp
            .scheduleTask(callerScope, {
              projectId: PROJ,
              prompt: "Run later",
              schedule: { type: "interval", everyMs: 3_600_000 },
            })
            .pipe(Effect.flip);
          assert.equal(schedule.message, "private-one-turn-only");
          assert.lengthOf(
            (yield* mcp.listScheduledTasks(callerScope, { projectId: PROJ })).tasks,
            0,
          );
          assert.lengthOf((yield* orch.getThreadProjection(caller)).subagents, 0);
        }),
    );
  });

  it.effect(
    "refuses a recorded private request with both IDs and lets an ordinary receipt replay during a wait",
    () =>
      withPrivateFx(
        {
          remoteUrl: "https://github.com/uitgwilliams/t3code.git",
          policyRepo: "uitgwilliams/t3code",
        },
        ({ mcp, orch, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            yield* stage("r3-overlap");
            const admitted = yield* mcp.delegateTask(scopeOf("s1"), privReq("r3-overlap"));
            assert.isNotNull(admitted.childThreadId);
            assert.strictEqual(
              yield* failMsg(privReq("r3-overlap", { logicalRequestId: "r3-log-priv" })),
              "receipt-reused",
            );
            assert.lengthOf((yield* orch.getThreadProjection(CALLER)).subagents, 1);

            const waitFiber = yield* mcp
              .delegateTask(scopeOf("s3"), {
                task: "Ordinary wait task",
                target: { providerInstanceId: CX, model: "gpt-5.4" },
                clientRequestId: "r3-ord-wait",
                mode: "wait",
                timeoutMs: 30_000,
              })
              .pipe(Effect.forkChild);
            for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
            const fastRepeat = yield* mcp.delegateTask(scopeOf("s3"), {
              task: "Ordinary wait task",
              target: { providerInstanceId: CX, model: "gpt-5.4" },
              clientRequestId: "r3-ord-wait",
            });
            assert.isNotNull(fastRepeat.childThreadId);
            assert.isUndefined(waitFiber.pollUnsafe());
            yield* Fiber.interrupt(waitFiber);
          }),
      ),
  );

  it.effect(
    "refuses an advertised variant that does not match the receipt effort format before spending",
    () => {
      const ocWithBadVariant: ServerProvider = {
        ...prov(OC, "opencode", MODEL),
        models: [
          {
            slug: MODEL,
            name: MODEL,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "variant",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "high", label: "high" },
                    { id: "High", label: "High" },
                  ],
                  currentValue: "high",
                },
              ],
            },
          },
        ],
      };
      return withPrivateFx(
        {
          remoteUrl: "https://github.com/example/app.git",
          providers: [prov(CX, "codex", "gpt-5.4"), ocWithBadVariant],
        },
        ({ fs, stage, privReq, failMsg }) =>
          Effect.gen(function* () {
            const staged = yield* stage("r5-bad-variant");
            assert.strictEqual(
              yield* failMsg(
                privReq("r5-bad-variant", {
                  target: {
                    ...PRIV_TARGET,
                    options: opts(OPENCODE_PRIVATE_SANDBOX_MODE, "High"),
                  },
                }),
              ),
              "receipt-mismatch",
            );
            assert.deepStrictEqual(
              [yield* fs.exists(staged.waitingPath), yield* fs.exists(staged.usedPath)],
              [true, false],
            );
          }),
      );
    },
  );

  it.effect(
    "rejects private receipts when effective Git configuration differs from raw local origin",
    () =>
      Effect.gen(function* () {
        const PUB = "https://github.com/uitgwilliams/t3code.git";
        const REWRITTEN = "https://github.com/example/rewritten.git";
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cfgDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-r8-gitconfig-" });
        const globalCfg = path.join(cfgDir, "global.gitconfig");
        yield* fs.writeFileString(globalCfg, `[url "${REWRITTEN}"]\n\tinsteadOf = ${PUB}\n`);

        const rewriteEnvs: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
          [
            "GIT_CONFIG_COUNT rewrite",
            {
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: `url.${REWRITTEN}.insteadOf`,
              GIT_CONFIG_VALUE_0: PUB,
            },
          ],
          [
            "GIT_CONFIG_PARAMETERS rewrite",
            {
              GIT_CONFIG_PARAMETERS: `'url.${REWRITTEN}.insteadOf=${PUB}'`,
            },
          ],
          [
            "GIT_CONFIG_GLOBAL rewrite",
            {
              GIT_CONFIG_GLOBAL: globalCfg,
            },
          ],
        ];
        for (const [label, extraEnv] of rewriteEnvs) {
          yield* withPrivateFx(
            { remoteUrl: PUB, policyRepo: "uitgwilliams/t3code" },
            ({ mcp, privReq, stage, fs }) =>
              Effect.scoped(
                Effect.gen(function* () {
                  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
                  for (const [name, value] of Object.entries(extraEnv)) vi.stubEnv(name, value);
                  const receipt = yield* stage("r8-env-rewrite");
                  const err = yield* mcp
                    .delegateTask(scopeOf(), privReq("r8-env-rewrite"))
                    .pipe(Effect.flip);
                  assert.deepStrictEqual(
                    [err.code, err.message],
                    ["invalid_request", "receipt-mismatch"],
                    label,
                  );
                  assert.isTrue(yield* fs.exists(receipt.waitingPath));
                  assert.isFalse(yield* fs.exists(receipt.usedPath));
                }),
              ),
          );
        }

        // Private repo with env rewrite to public URL and GIT_DIR pointing at a public repo still refuses the receipt.
        const pubRepoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-r8-pubrepo-" });
        yield* withPrivateFx(
          { remoteUrl: "https://github.com/example/app.git", policyRepo: "uitgwilliams/t3code" },
          ({ mcp, gitDriver, privReq, stage, fs }) =>
            Effect.gen(function* () {
              for (const args of [
                ["init", "-q", "-b", "main"],
                ["remote", "add", "origin", PUB],
              ]) {
                yield* gitDriver.execute({ operation: "r8-pub-init", cwd: pubRepoDir, args });
              }
              yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
              vi.stubEnv("GIT_DIR", path.join(pubRepoDir, ".git"));
              vi.stubEnv("GIT_WORK_TREE", pubRepoDir);
              vi.stubEnv("GIT_CONFIG_COUNT", "1");
              vi.stubEnv("GIT_CONFIG_KEY_0", `url.${PUB}.insteadOf`);
              vi.stubEnv("GIT_CONFIG_VALUE_0", "https://github.com/example/app.git");
              const receipt = yield* stage("r8-spoof-dir");
              const err = yield* mcp
                .delegateTask(scopeOf(), privReq("r8-spoof-dir"))
                .pipe(Effect.flip);
              assert.deepStrictEqual(
                [err.code, err.message],
                ["invalid_request", "receipt-mismatch"],
              );
              assert.isTrue(yield* fs.exists(receipt.waitingPath));
              assert.isFalse(yield* fs.exists(receipt.usedPath));
            }),
        );
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );
});
