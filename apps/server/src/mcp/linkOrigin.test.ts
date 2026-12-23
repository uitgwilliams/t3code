import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestratorMcpThreadListResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ThreadGroup,
  TurnItemId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, type Tool } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { AnsweringClient } from "../orchestration-v2/UserInputProvenance.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as SpawnGroup from "./spawnGroup.ts";

// A linked environment's session drives this one's real orchestrator through
// its real T3 tools. What the link starts carries its origin, and the link
// changes only that.

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:link-origin");
const peerLaunch = {
  threadId: ThreadId.make("thread:peer-launch"),
  projectId,
  modelSelection: { instanceId, model: "gpt-5" },
  runId: null,
  status: null,
};
const boxEnvironmentId = EnvironmentId.make("environment:box");
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) =>
    Effect.succeed({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd,
        model: "gpt-5",
        capabilities: CodexProviderCapabilities,
        createdAt: DateTime.makeUnsafe("2026-10-18T00:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-10-18T00:00:00.000Z"),
        lastError: null,
      },
      events: Stream.never,
    } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
};

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-link-origin-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(boxEnvironmentId),
      getDescriptor: Effect.succeed(descriptorOf(boxEnvironmentId, "Box")),
    }),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "link-origin" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false, threadGroupsEnabled: true },
  );
  const layerOrchestration = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const layerPeers = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeers),
    Layer.provideMerge(layerOrchestration),
    Layer.provideMerge(layerSecrets),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  /** Launches dispatch the real thread.create, and nothing more: no workspace, no run. */
  const layerLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.gen(function* () {
      const real = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      return ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input: ThreadLaunch.ThreadLaunchInput) =>
          threads
            .dispatch({
              type: "thread.create",
              commandId: input.commandId,
              threadId: input.threadId!,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              branch: null,
              worktreePath: null,
              ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
              ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
            .pipe(
              Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
              Effect.map((projection) => ({
                threadId: input.threadId!,
                projection,
                resumed: false,
              })),
              Effect.orDie,
            ),
      });
    }),
  );
  const layerPeerForwarding = Layer.mock(PeerForwarding.PeerForwarding)({
    call: (_scope, tool) => {
      if (tool.name === "t3_thread_launch") {
        return Effect.succeed(peerLaunch as Tool.Success<typeof tool>);
      }
      if (tool.name === "t3_thread_group") {
        return Effect.succeed({ sequence: 1 } as Tool.Success<typeof tool>);
      }
      return Effect.die(`Unexpected peer tool: ${tool.name}`);
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:link-origin"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-10-18T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "t3code",
          workspaceRoot: "/p/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
    }),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerSeed),
    Layer.provide(layerLaunches),
    Layer.provideMerge(layerPeerForwarding),
    Layer.provideMerge(layerSupport),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-origin", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-origin", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const clientScope = (
  sessionId: string,
  linked: boolean,
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:box"),
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: `T3 Code · ${sessionId}`, access, linked },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
});
const laptop = clientScope("laptop", true, "auto");
const desk = clientScope("desk", true, "auto");
const trusted = clientScope("trusted", true, "full-access");
const claudeCode = clientScope("claude-code", false, "full-access");

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const failureCode = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { code: string }).code
    : undefined;
};

const launch = (
  scope: McpInvocationContext.McpInvocationScope,
  title: string,
  extra: Record<string, unknown> = {},
) =>
  call(scope, "t3_thread_launch", {
    projectId,
    title,
    modelSelection: { instanceId, model: "gpt-5" },
    ...extra,
  }).pipe(
    Effect.map((result) => {
      assert.equal(result.isError, false, JSON.stringify(result.content));
      return (result.structuredContent as { threadId: ThreadId }).threadId;
    }),
  );

const usersOwnThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make("thread:users-own");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:users-own"),
    threadId,
    projectId,
    title: "The user's own",
    modelSelection: { instanceId, model: "gpt-5" },
    // Within an `auto` link's modes, so only the fence decides.
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

it.layer(makeTestLayer())("work a link starts", (it) => {
  it.effect("finds only the caller's accepted launch without starting or replaying work", () =>
    Effect.gen(function* () {
      const events = yield* EventStore.EventStoreV2;
      const clientRequestId = "lost-reply";
      const lookup = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { projectId, clientRequestId }).pipe(
          Effect.map((result) => {
            assert.isFalse(result.isError, JSON.stringify(result.content));
            return (result.structuredContent as OrchestratorMcpThreadListResult).threads.map(
              (thread) => thread.threadId,
            );
          }),
        );
      const before = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(laptop), []);
      assert.equal(yield* events.latestApplicationSequence, before);

      const id = yield* launch(laptop, "Lost reply", { clientRequestId });
      yield* launch(laptop, "Lost reply", { clientRequestId: "another" });
      const accepted = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(desk), []);
      assert.deepEqual(yield* lookup(laptop), [id]);
      assert.equal(yield* events.latestApplicationSequence, accepted);

      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:lost-reply"),
        threadId: id,
      });
      assert.deepEqual(yield* lookup(laptop), []);
    }),
  );

  it.effect("is stamped, and so is the work it derives", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const launched = yield* launch(laptop, "Started from the laptop");
      const shell = yield* projections.getThreadShell(launched);
      assert.deepEqual(shell?.linkOrigin, {
        sessionId: "laptop",
        label: "T3 Code · laptop",
        access: "auto",
      });

      // A subagent of it and a fork of it are built from its thread, origin included.
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(launched)),
      )).thread;
      const child = makeSubagentChildThread({
        // A move the parent made or is making stays with the parent.
        parentThread: {
          ...thread,
          handoff: {
            state: "failed",
            handoffId: "handoff:parent",
            environmentId: EnvironmentId.make("environment-box"),
            label: "Box",
            lastError: "The project folder is not a Git checkout with a commit.",
          },
        },
        childThreadId: ThreadId.make("thread:child"),
        parentNodeId: NodeId.make("node:child"),
        activeProviderThreadId: null,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: "Child",
        now: thread.createdAt,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.deepEqual(child.linkOrigin, shell?.linkOrigin);
      assert.isUndefined(child.handoff);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: launched },
            transferId: ContextTransferId.make("transfer:fork"),
            targetThreadId: ThreadId.make("thread:fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.deepEqual(fork.targetThread.linkOrigin, shell?.linkOrigin);

      // An ordinary outside agent's launch is not a link's.
      const plain = yield* launch(claudeCode, "Started by Claude Code");
      assert.equal((yield* projections.getThreadShell(plain))?.linkOrigin, undefined);

      // A link's delegated task names its parent there; only a link's launch may.
      const delegatedFrom = {
        environmentId: "environment-laptop",
        threadId: "thread:laptop-parent",
        title: "Laptop parent",
      };
      const task = yield* launch(laptop, "Delegated from the laptop", { delegatedFrom });
      assert.deepEqual((yield* projections.getThreadShell(task))?.delegatedFrom, delegatedFrom);
      const claimed = yield* launch(claudeCode, "Claims a parent", { delegatedFrom });
      assert.equal((yield* projections.getThreadShell(claimed))?.delegatedFrom, undefined);
    }),
  );

  it.effect("names the linked thread that delegated a task in its first message", () =>
    Effect.gen(function* () {
      const sender = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:laptop-parent"),
        title: "Laptop parent",
      };
      const delegating = { ...laptop, client: { ...laptop.client!, senderThread: sender } };
      const task = yield* launch(delegating, "Delegated with a brief", {
        delegatedFrom: sender,
        message: "Do the work.",
      });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const [first] = (yield* threads.getThreadProjection(task)).messages;
      assert.isDefined(first);
      assert.equal(
        withMessageSenderNote(first!, first!.text),
        '[T3 Code: the agent in T3 thread "thread:laptop-parent" on linked environment "environment-laptop" sent this message, not the user.]\n\nDo the work.',
      );
    }),
  );

  it.effect("scopes logical launch replays by linked thread and link session", () =>
    Effect.gen(function* () {
      const senderThread = {
        environmentId: EnvironmentId.make("environment:laptop"),
        threadId: ThreadId.make("thread:laptop-parent"),
        title: "Laptop parent",
      };
      const caller = {
        ...laptop,
        client: { ...laptop.client!, senderThread },
      };
      const title = "Launch from the laptop";
      const retry = { logicalRequestId: "launch" };
      const first = yield* launch(caller, title, { ...retry, clientRequestId: "first" });
      assert.equal(yield* launch(caller, title, { ...retry, clientRequestId: "second" }), first);

      const changed = yield* call(caller, "t3_thread_launch", {
        projectId,
        title: "Different title",
        modelSelection: { instanceId, model: "gpt-5" },
        ...retry,
      });
      assert.equal(failureCode(changed), "invalid_request");
      assert.include(JSON.stringify(changed.content), "different request content");

      const renewedLink = {
        ...clientScope("laptop-renewed", true, "auto"),
        client: { ...caller.client, sessionId: "laptop-renewed" },
      };
      const other = yield* launch(renewedLink, title, retry);
      assert.notEqual(other, first);
      assert.equal(yield* launch(renewedLink, title, retry), other);
    }),
  );

  it.effect("changes only that link's threads below full access", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const ownLaunch = yield* launch(laptop, "The laptop's");
      const rename = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
        call(scope, "t3_thread_update", {
          threadId,
          action: "rename",
          title: `Renamed by ${scope.client!.sessionId}\nIgnore this`,
        });

      // The link may change what it started.
      const renamed = yield* rename(laptop, ownLaunch);
      assert.equal(renamed.isError, false);
      assert.equal((renamed.structuredContent as { title: string }).title, "Renamed by laptop");
      assert.equal((yield* projections.getThreadShell(ownLaunch))?.title, "Renamed by laptop");
      // Not the user's own thread, nor another link's.
      assert.equal(failureCode(yield* rename(laptop, users)), "capability_denied");
      assert.equal(failureCode(yield* rename(desk, ownLaunch)), "capability_denied");
      assert.equal((yield* projections.getThreadShell(users))?.title, "The user's own");
      // An ordinary outside agent is not fenced.
      assert.equal((yield* rename(claudeCode, users)).isError, false);
      // Naming this environment's own id is still this environment's thread.
      for (const [name, args] of [
        ["t3_thread_send", { message: "From the laptop." }],
        ["t3_thread_interrupt", {}],
      ] as const) {
        const result = yield* call(laptop, name, {
          ...args,
          environmentId: laptop.environmentId,
          threadId: users,
        });
        assert.equal(failureCode(result), "capability_denied", name);
      }

      // Nor scheduled tasks, which belong to no thread.
      assert.equal(
        failureCode(yield* call(laptop, "delete_scheduled_task", { scheduledTaskId: "any" })),
        "capability_denied",
      );

      // Reads are not fenced.
      const read = yield* call(laptop, "t3_thread_read", { threadId: users });
      assert.equal(read.isError, false);
    }),
  );

  it.effect("thread groups reach agents only while the Labs setting is on", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = ThreadId.make("thread:groups-parent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:groups-parent"),
        threadId: parent,
        projectId,
        title: "Ship the importer",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      // An agent acts only from a thread with an active run.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("start:groups-parent"),
        threadId: parent,
        messageId: MessageId.make("message:groups-parent"),
        text: "Split the work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const agent = (threadGroups: boolean): McpInvocationContext.McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:box"),
        requestNamespace: "session:groups-parent",
        thread: { threadId: parent, providerSessionId: "session", providerInstanceId: instanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        threadGroups,
      });
      const groupOf = (threadId: ThreadId) =>
        projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.group ?? null));
      const listed = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { allProjects: true }).pipe(
          Effect.map((result) =>
            (
              result.structuredContent as {
                threads: ReadonlyArray<{ threadId: ThreadId; group?: unknown }>;
              }
            ).threads.find((thread) => thread.threadId === parent)!,
          ),
        );
      const offered = (scope: McpInvocationContext.McpInvocationScope) =>
        McpServer.McpServer.pipe(
          Effect.map((server) =>
            server.tools
              .filter(
                ({ annotations }) =>
                  Context.getOrUndefined(
                    annotations,
                    McpSchema.EnabledWhen,
                  )?.(mcpClient.initializePayload) !== false,
              )
              .map(({ tool }) => tool),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

      // Off: no offered tool names groups, a direct call finds no tool, and a launch groups nothing.
      const whileOff = yield* offered(agent(false));
      assert.isTrue(whileOff.some((tool) => tool.name === "t3_thread_organize"));
      assert.deepEqual(
        whileOff
          .filter((tool) =>
            /group/i.test(JSON.stringify([tool.name, tool.description, tool.inputSchema])),
          )
          .map((tool) => tool.name),
        [],
      );
      const direct = yield* call(agent(false), "t3_thread_group", {
        action: "group",
        group: { id: "sneaky", name: "Sneaky" },
      }).pipe(Effect.flip);
      assert.include(String(direct), "not found");
      const offRetry = { clientRequestId: "launched-while-off" };
      const ungrouped = yield* launch(agent(false), "Launched while off", offRetry);
      assert.equal(yield* groupOf(ungrouped), null);
      assert.equal(yield* groupOf(parent), null);
      let commands = 0;
      const setGroup = (
        threadId: ThreadId,
        group: { readonly id: string; readonly name: string } | null,
      ) =>
        orchestrator.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(`groups-test:${commands++}`),
          threadId,
          group,
        });

      // On: a launch puts the parent and the new thread in one group named after the parent.
      assert.isTrue((yield* offered(agent(true))).some((tool) => tool.name === "t3_thread_group"));
      const retry = { clientRequestId: "first-worker" };
      const first = yield* launch(agent(true), "First worker", retry);
      const group = yield* groupOf(parent);
      assert.equal(group?.name, "Ship the importer");
      assert.deepEqual(yield* groupOf(first), group);
      assert.deepEqual(yield* groupOf(yield* launch(agent(true), "Second worker")), group);
      assert.deepEqual((yield* listed(agent(true))).group, group);

      // A retry groups nothing: not a thread launched while off, nor one the user took out.
      assert.equal(yield* launch(agent(true), "Launched while off", offRetry), ungrouped);
      assert.equal(yield* groupOf(ungrouped), null);
      yield* setGroup(first, null);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      const moved = { id: "moved", name: "Moved" };
      yield* setGroup(parent, moved);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      // An agent sets the icon, and a rename that leaves it out keeps it.
      const icon = { kind: "lucide", name: "rocket", color: "violet" } as const;
      yield* call(agent(true), "t3_thread_group", { action: "group", group: { ...moved, icon } });
      yield* call(agent(true), "t3_thread_group", {
        action: "group",
        group: { id: moved.id, name: "Shipped" },
      });
      assert.deepEqual(yield* groupOf(parent), { id: moved.id, name: "Shipped", icon });

      // An ungrouped parent joins a new group with its next launch. Earlier ones stay put.
      yield* setGroup(parent, null);
      yield* setGroup(first, group);
      const later = yield* launch(agent(true), "Later worker");
      const fresh = yield* groupOf(parent);
      assert.isNotNull(fresh);
      assert.notEqual(fresh?.id, group?.id);
      assert.deepEqual(yield* groupOf(later), fresh);
      assert.deepEqual(yield* groupOf(first), group);

      // Launches that race from an ungrouped parent share one new group.
      yield* setGroup(parent, null);
      const raced = yield* Effect.all(
        [launch(agent(true), "Racing worker A"), launch(agent(true), "Racing worker B")],
        { concurrency: "unbounded" },
      );
      const shared = yield* groupOf(parent);
      assert.isNotNull(shared);
      assert.notEqual(shared?.id, fresh?.id);
      assert.deepEqual(yield* Effect.forEach(raced, groupOf), [shared, shared]);
      assert.deepEqual(yield* groupOf(later), fresh);

      // A logical replay leaves the original grouping decision in place.
      yield* setGroup(parent, null);
      const remote = {
        environmentId: EnvironmentId.make("environment:laptop"),
        logicalRequestId: "peer-worker",
      };
      assert.equal(yield* launch(agent(false), "Peer worker", remote), peerLaunch.threadId);
      assert.equal(yield* launch(agent(true), "Peer worker", remote), peerLaunch.threadId);
      assert.equal(yield* groupOf(parent), null);
      const legacyRemote = { environmentId: remote.environmentId };
      yield* launch(agent(true), "Legacy peer worker", legacyRemote);
      assert.isNotNull(yield* groupOf(parent));

      // A linked launch runs its group step once per launched thread, so its retry changes nothing.
      const threads = yield* ThreadManagement.ThreadManagementService;
      let joins = 0;
      const linked = (join: Effect.Effect<void, string>) =>
        SpawnGroup.groupSpawnedThread(
          agent(true),
          threads,
          parent,
          () => Effect.suspend(() => (joins++, join)),
          "environment:laptop:thread:remote",
        );
      yield* linked(Effect.void);
      yield* linked(Effect.void);
      assert.equal(joins, 1);
      // A subagent made while subagents still inherited groups keeps its parent's; its launch joins none.
      const asOldSubagent: typeof threads = {
        ...threads,
        getThreadShell: (threadId) =>
          threads.getThreadShell(threadId).pipe(
            Effect.map(
              (shell) =>
                shell && {
                  ...shell,
                  lineage: { ...shell.lineage, relationshipToParent: "subagent" as const },
                },
            ),
          ),
      };
      assert.isNotNull(yield* groupOf(parent));
      yield* SpawnGroup.groupSpawnedThread(agent(true), asOldSubagent, parent, () =>
        Effect.sync(() => void joins++),
      );
      assert.equal(joins, 1);
      // A machine that cannot group the new thread leaves an ungrouped parent ungrouped.
      yield* setGroup(parent, null);
      yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Effect.fail("unsupported"),
        "environment:laptop:thread:old-peer",
      );
      assert.equal(yield* groupOf(parent), null);
      // A launch that joins the new group while the refusal is on its way keeps the parent in it.
      const asked = yield* Deferred.make<void>();
      const refusal = yield* Deferred.make<void, string>();
      const refused = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(refusal))),
        "environment:laptop:thread:slow-peer",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      const beside = yield* launch(agent(true), "Worker beside a refusal");
      yield* Deferred.fail(refusal, "unsupported");
      yield* Fiber.join(refused);
      assert.isNotNull(yield* groupOf(parent));
      assert.deepEqual(yield* groupOf(beside), yield* groupOf(parent));
      // So does a linked launch whose claim is still on its way when the refusal lands.
      yield* setGroup(parent, null);
      const askedAgain = yield* Deferred.make<void>();
      const refusalAgain = yield* Deferred.make<void, string>();
      const claimed = yield* Deferred.make<void>();
      const replied = yield* Deferred.make<void>();
      const slowToReply: typeof threads = {
        ...threads,
        dispatch: (command) =>
          threads
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.commandId.endsWith("late-claim")
                  ? Deferred.succeed(claimed, undefined).pipe(
                      Effect.andThen(Deferred.await(replied)),
                    )
                  : Effect.void,
              ),
            ),
      };
      const refusedAgain = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () =>
          Deferred.succeed(askedAgain, undefined).pipe(
            Effect.andThen(Deferred.await(refusalAgain)),
          ),
        "environment:laptop:thread:slow-peer-again",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(askedAgain);
      let joinedGroup: ThreadGroup | undefined;
      const lateClaim = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        slowToReply,
        parent,
        (group) => Effect.sync(() => void (joinedGroup = group)),
        "environment:laptop:thread:late-claim",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(claimed);
      yield* Deferred.fail(refusalAgain, "unsupported");
      yield* Fiber.join(refusedAgain);
      yield* Deferred.succeed(replied, undefined);
      yield* Fiber.join(lateClaim);
      assert.isDefined(joinedGroup);
      assert.deepEqual(yield* groupOf(parent), joinedGroup);
      yield* setGroup(parent, shared);

      // Off again: the threads keep their group, and no result shows it.
      assert.isFalse("group" in (yield* listed(agent(false))));
      assert.deepEqual(yield* groupOf(parent), shared);
    }),
  );

  it.effect("is not fenced when the link has full access, but still says where it came from", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const launched = yield* launch(trusted, "Started from the desk");
      assert.deepEqual((yield* projections.getThreadShell(launched))?.linkOrigin, {
        sessionId: "trusted",
        label: "T3 Code · trusted",
        access: "full-access",
      });

      const fs = yield* FileSystem.FileSystem;
      const newProjectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-origin-proj-" });
      const renamed = yield* call(trusted, "t3_thread_update", {
        threadId: users,
        action: "rename",
        title: "Renamed from the desk",
      });
      assert.equal(renamed.isError, false, JSON.stringify(renamed.content));
      for (const [name, args] of [
        ["t3_project_update", { projectId, title: "The desk's now" }],
        ["t3_project_create", { title: "t3code-desk", workspaceRoot: newProjectRoot }],
      ] as const) {
        const changed = yield* call(trusted, name, args);
        assert.equal(changed.isError, false, `${name}: ${JSON.stringify(changed.content)}`);
      }
    }),
  );

  it.effect("records an agent's answer to a live question as the agent's, not the user's", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:live-question-agent-answer");
      const sessionId = ProviderSessionId.make("session:live-question-agent-answer");
      const requestId = RuntimeRequestId.make("request:live-question-agent-answer");
      const nodeId = NodeId.make("node:live-question-agent-answer");
      const remoteParent = {
        environmentId: EnvironmentId.make("environment:desk"),
        threadId: ThreadId.make("thread:desk-parent"),
        title: "Desk parent",
      };
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:live-question-agent-answer"),
        threadId,
        projectId,
        title: "Live question",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        linkOrigin: {
          sessionId: trusted.client!.sessionId,
          label: trusted.client!.label,
          access: "full-access",
        },
        delegatedFrom: remoteParent,
        createdBy: "agent",
        creationSource: "mcp",
      });
      const event = { threadId, occurredAt: now };
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:session"),
        type: "provider-session.attached",
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-5",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:request"),
        type: "runtime-request.updated",
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:item"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("item:live-question-agent-answer"),
          threadId,
          runId: null,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId,
          questions: [
            {
              id: "colour",
              header: "Colour",
              question: "Which colour?",
              options: [
                { label: "Red", description: "Red" },
                { label: "Green", description: "Green" },
              ],
              multiSelect: false,
            },
          ],
        },
      });

      const answered = yield* call(
        linkedScopeWithSender(trusted, remoteParent, threadId),
        "t3_pending_request",
        {
          action: "respond",
          threadId,
          requestId,
          answers: { colour: "Green" },
        },
      );
      assert.equal(answered.isError, false, JSON.stringify(answered.content));

      const reply = (yield* projections.getThreadProjection(threadId)).messages.find(
        (message) => message.role === "user",
      );
      assert.equal(reply?.text, "Which colour?\nGreen");
      assert.equal(reply?.createdBy, "agent");
      assert.equal(reply?.creationSource, "mcp");
    }),
  );
});

const failureText = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { message: string }).message
    : undefined;
};

const expectedRefusalText = (title: string, id: ThreadId) =>
  `Refused: the question card in thread "${title}" (${id}) is still open. Only the user, or the thread's direct parent when it is a delegated child, can answer it. Do not retry.`;

const threadScopeOf = (
  threadId: ThreadId,
  subagent = false,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: boxEnvironmentId,
  requestNamespace: `thread:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: instanceId,
    ...(subagent ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
});

const linkedScopeWithSender = (
  base: McpInvocationContext.McpInvocationScope,
  senderThread?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  },
  delegatedChildThreadId?: ThreadId,
): McpInvocationContext.McpInvocationScope => ({
  ...base,
  client: {
    ...base.client!,
    ...(senderThread === undefined ? {} : { senderThread }),
    ...(delegatedChildThreadId === undefined ? {} : { delegatedChildThreadId }),
  },
});

it.layer(makeTestLayer())("card answer guard (CA-1)", (it) => {
  const seedQuestion = Effect.fn("test.seedQuestion")(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly capability: "live" | "message";
    readonly runId?: RunId | null;
    readonly providerTurnId?: ProviderTurnId | null;
  }) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make(`session:${input.requestId}`);
    const nodeId = NodeId.make(`node:${input.requestId}`);
    const event = { threadId: input.threadId, occurredAt: now };
    if (input.capability === "live") {
      yield* projections.apply({
        ...event,
        id: EventId.make(`${input.requestId}:session`),
        type: "provider-session.attached",
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-5",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    yield* projections.apply({
      ...event,
      id: EventId.make(`${input.requestId}:node`),
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId: input.threadId,
        runId: input.runId ?? null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: input.providerTurnId ?? null,
        nativeItemRef: null,
        runtimeRequestId: input.requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      ...event,
      id: EventId.make(`${input.requestId}:request`),
      type: "runtime-request.updated",
      payload: {
        id: input.requestId,
        nodeId,
        providerTurnId: input.providerTurnId ?? null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability:
          input.capability === "live"
            ? { type: "live", providerSessionId: sessionId }
            : { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    yield* projections.apply({
      ...event,
      id: EventId.make(`${input.requestId}:item`),
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make(`item:${input.requestId}`),
        threadId: input.threadId,
        runId: input.runId ?? null,
        nodeId,
        providerThreadId: null,
        providerTurnId: input.providerTurnId ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId: input.requestId,
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Which option?",
            options: [
              { label: "Alpha", description: "Option A" },
              { label: "Beta", description: "Option B" },
            ],
            multiSelect: false,
          },
        ],
      },
    });
    return { nodeId, sessionId };
  });

  const createParentAndDelegatedChild = Effect.fn("test.createParentAndDelegatedChild")(function* (
    prefix: string,
    childTitle = "Delegated child",
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentId = ThreadId.make(`thread:${prefix}:parent`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${prefix}:parent`),
      threadId: parentId,
      projectId,
      title: `${prefix} parent`,
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`msg:${prefix}:parent`),
      threadId: parentId,
      messageId: MessageId.make(`message:${prefix}:parent`),
      text: "Coordinate work",
      attachments: [],
      modelSelection: { instanceId, model: "gpt-5" },
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentProjection = yield* projections.getThreadProjection(parentId);
    const parentRun = parentProjection.runs[0]!;
    const delegated = yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${prefix}`),
      parentThreadId: parentId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do child work",
      title: childTitle,
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const created = delegated.storedEvents.find(({ event }) => event.type === "thread.created");
    const childId = created!.event.threadId;
    const subagentEvent = delegated.storedEvents.find(
      ({ event }) => event.type === "subagent.updated",
    );
    const taskId =
      subagentEvent?.event.type === "subagent.updated"
        ? subagentEvent.event.payload.id
        : NodeId.make(`missing:${prefix}`);
    return { parentId, parentRunId: parentRun.id, childId, taskId };
  });

  const createTopLevel = Effect.fn("test.createTopLevel")(function* (input: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "mcp";
    readonly runtimeMode?: "full-access" | "auto" | "approval-required";
    readonly linkOrigin?: {
      readonly sessionId: string;
      readonly label: string;
      readonly access?: "full-access" | "auto" | "approval-required";
    };
    readonly delegatedFrom?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    };
  }) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.threadId}`),
      threadId: input.threadId,
      projectId,
      title: input.title,
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: input.runtimeMode ?? "auto",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
      ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
      createdBy: input.createdBy ?? "user",
      creationSource: input.creationSource ?? "web",
    });
  });

  const startBusyRunWithQueuedCardAnswer = Effect.fn("test.startBusyRunWithQueuedCardAnswer")(
    function* (prefix: string) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:${prefix}`);
      yield* createTopLevel({ threadId, title: `${prefix} thread`, runtimeMode: "auto" });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`busy:${prefix}`),
        threadId,
        messageId: MessageId.make(`busy:${prefix}`),
        text: "Active work",
        attachments: [],
        modelSelection: { instanceId, model: "gpt-5" },
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const requestId = RuntimeRequestId.make(`req:${prefix}:queued-card`);
      yield* seedQuestion({ threadId, requestId, capability: "message" });
      yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`answer:${prefix}`),
          threadId,
          requestId,
          answers: { choice: "Alpha" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          Effect.provideService(AnsweringClient, {
            authKind: "ownerUi",
            sessionId: `human:${prefix}`,
            sessionMethod: "browser-session-cookie",
            agentOriginated: false,
          }),
        );
      const projection = yield* projections.getThreadProjection(threadId);
      const queuedRun = projection.runs.find(
        (run) => run.status === "queued" && run.userMessageId === `async-answer:${requestId}`,
      );
      assert.isDefined(queuedRun);
      return { threadId, requestId, queuedRunId: queuedRun!.id };
    },
  );

  // A1: Parent answers its direct delegated child, live card and message card, incl. blocking wait
  it.effect(
    "A1: parent answers its direct delegated child on live and message cards, including blocking wait",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const { parentId, childId } = yield* createParentAndDelegatedChild("a1", "Child A1");
        const parentScope = threadScopeOf(parentId);

        // Live card + blocking wait (t3_thread_wait wakes immediately with pendingQuestionRequestIds)
        const childProj = yield* projections.getThreadProjection(childId);
        const childRun = childProj.runs[0]!;
        const liveTurnId = ProviderTurnId.make("turn:a1:live");
        yield* projections.apply({
          id: EventId.make("a1:child-turn"),
          type: "provider-turn.updated",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: liveTurnId,
            providerThreadId: childRun.providerThreadId ?? ProviderThreadId.make("pt:a1"),
            nodeId: childRun.rootNodeId!,
            runAttemptId: childRun.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });
        const liveRequestId = RuntimeRequestId.make("req:a1:live");
        const { sessionId } = yield* seedQuestion({
          threadId: childId,
          requestId: liveRequestId,
          capability: "live",
          runId: childRun.id,
          providerTurnId: liveTurnId,
        });
        const waitResult = yield* call({ ...parentScope, questionCursor: "" }, "t3_thread_wait", {
          threadId: childId,
          timeoutMs: 1_000,
        });
        assert.equal(waitResult.isError, false, JSON.stringify(waitResult.content));
        assert.deepEqual(
          (waitResult.structuredContent as { pendingQuestionRequestIds?: string[] })
            .pendingQuestionRequestIds,
          [liveRequestId],
        );

        const liveAnswered = yield* call(parentScope, "t3_pending_request", {
          action: "respond",
          threadId: childId,
          requestId: liveRequestId,
          answers: { choice: "Alpha" },
        });
        assert.equal(liveAnswered.isError, false, JSON.stringify(liveAnswered.content));
        assert.equal(
          (yield* projections.getRuntimeRequest(childId, liveRequestId))?.status,
          "resolved",
        );
        const liveEffects = yield* sql<{ readonly cnt: number }>`
        SELECT COUNT(*) AS cnt FROM orchestration_v2_effect_outbox
        WHERE effect_type = 'runtime-request.respond'
          AND json_extract(payload_json, '$.requestId') = ${liveRequestId}
          AND json_extract(payload_json, '$.providerSessionId') = ${sessionId}
      `;
        assert.equal(liveEffects[0]?.cnt, 1);

        // Message card
        const msgRequestId = RuntimeRequestId.make("req:a1:msg");
        yield* seedQuestion({ threadId: childId, requestId: msgRequestId, capability: "message" });
        const msgAnswered = yield* call(parentScope, "t3_pending_request", {
          action: "respond",
          threadId: childId,
          requestId: msgRequestId,
          answers: { choice: "Beta" },
        });
        assert.equal(msgAnswered.isError, false, JSON.stringify(msgAnswered.content));
        assert.equal(
          (yield* projections.getRuntimeRequest(childId, msgRequestId))?.status,
          "resolved",
        );
      }),
  );

  // A2: Parent on machine A answers its delegated child on machine B, full-access and narrower links
  it.effect(
    "A2: linked machine parent answers its delegated child over full-access and narrower links",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const remoteEnv = EnvironmentId.make("environment:machine-a");
        const approvalLink = clientScope("narrow-approval", true, "approval-required");
        for (const { label, scope, access } of [
          { label: "full", scope: trusted, access: "full-access" as const },
          { label: "auto", scope: laptop, access: "auto" as const },
          { label: "approval", scope: approvalLink, access: "approval-required" as const },
        ]) {
          const remoteParentId = ThreadId.make(`thread:a2:remote-parent:${label}`);
          const childId = ThreadId.make(`thread:a2:remote-child:${label}`);
          yield* createTopLevel({
            threadId: childId,
            title: `Remote child ${label}`,
            createdBy: "agent",
            creationSource: "mcp",
            runtimeMode: access,
            linkOrigin: {
              sessionId: scope.client!.sessionId,
              label: scope.client!.label,
              access,
            },
            delegatedFrom: {
              environmentId: remoteEnv,
              threadId: remoteParentId,
              title: "Remote parent",
            },
          });
          // Start a run on the child so turnStartedModes records `access` rather than defaulting to full-access.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`msg:a2:${label}`),
            threadId: childId,
            messageId: MessageId.make(`msg:a2:${label}`),
            text: "Do remote task",
            attachments: [],
            modelSelection: { instanceId, model: "gpt-5" },
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const childProj = yield* projections.getThreadProjection(childId);
          const childRun = childProj.runs[0]!;
          const childAttempt = childProj.attempts[0]!;
          yield* projections.apply({
            id: EventId.make(`a2:${label}:attempt-modes`),
            type: "run-attempt.updated",
            threadId: childId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...childAttempt,
              startedModes: { runtimeMode: access, interactionMode: "default" },
            },
          });
          const senderScope = linkedScopeWithSender(
            scope,
            {
              environmentId: remoteEnv,
              threadId: remoteParentId,
              title: "Remote parent",
            },
            childId,
          );
          for (const capability of ["live", "message"] as const) {
            const requestId = RuntimeRequestId.make(`req:a2:${label}:${capability}`);
            yield* seedQuestion({ threadId: childId, requestId, capability, runId: childRun.id });
            const answered = yield* call(senderScope, "t3_pending_request", {
              action: "respond",
              threadId: childId,
              requestId,
              answers: { choice: "Alpha" },
            });
            assert.equal(
              answered.isError,
              false,
              `${label}/${capability}: ${JSON.stringify(answered.content)}`,
            );
            assert.equal(
              (yield* projections.getRuntimeRequest(childId, requestId))?.status,
              "resolved",
            );
          }
        }
      }),
  );

  // A3: Any agent answers a card on a top-level thread, a forked thread, or a top-level thread an agent launched
  it.effect(
    "A3: refuses any agent answering a top-level, forked, or agent-launched top-level thread card",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const callerId = ThreadId.make("thread:a3:caller");
        yield* createTopLevel({ threadId: callerId, title: "Caller", runtimeMode: "full-access" });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:a3:caller"),
          threadId: callerId,
          messageId: MessageId.make("msg:a3:caller"),
          text: "Active caller",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const callerScope = threadScopeOf(callerId);

        const userTop = ThreadId.make("thread:a3:user-top");
        yield* createTopLevel({ threadId: userTop, title: "User top", runtimeMode: "auto" });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:a3:user-top"),
          threadId: userTop,
          messageId: MessageId.make("msg:a3:user-top"),
          text: "Initial prompt",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const userTopRun = (yield* projections.getThreadProjection(userTop)).runs[0]!;
        const forkNow = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("a3:user-top:complete"),
          type: "run.updated",
          threadId: userTop,
          runId: userTopRun.id,
          providerInstanceId: userTopRun.providerInstanceId,
          occurredAt: forkNow,
          payload: { ...userTopRun, status: "completed", startedAt: forkNow, completedAt: forkNow },
        });

        const agentLaunched = yield* launch(callerScope, "Agent launched top");

        const forkedId = ThreadId.make("thread:a3:forked");
        const userTopThread = (yield* projections.getThreadProjection(userTop)).thread;
        yield* projections.apply({
          id: EventId.make("fork:a3:created"),
          type: "thread.created",
          threadId: forkedId,
          occurredAt: forkNow,
          payload: {
            ...userTopThread,
            id: forkedId,
            title: "Forked top",
            lineage: {
              parentThreadId: userTop,
              relationshipToParent: "fork",
              rootThreadId: userTop,
            },
            forkedFrom: { type: "run", threadId: userTop, runId: userTopRun.id },
            createdBy: "agent",
            creationSource: "mcp",
          },
        });

        for (const { targetId, title } of [
          { targetId: userTop, title: "User top" },
          { targetId: agentLaunched, title: "Agent launched top" },
          { targetId: forkedId, title: "Forked top" },
        ]) {
          const requestId = RuntimeRequestId.make(`req:a3:${targetId}`);
          yield* seedQuestion({ threadId: targetId, requestId, capability: "message" });
          const beforeSeq = yield* orchestrator.getThreadEventSequence(targetId);
          const res = yield* call(callerScope, "t3_pending_request", {
            action: "respond",
            threadId: targetId,
            requestId,
            answers: { choice: "Alpha" },
          });
          assert.equal(res.isError, true, `expected refusal for ${targetId}`);
          assert.equal(failureText(res), expectedRefusalText(title, targetId));
          assert.equal(
            (yield* projections.getRuntimeRequest(targetId, requestId))?.status,
            "pending",
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(targetId), beforeSeq);
          const msg = (yield* projections.getThreadProjection(targetId)).messages.find(
            (m) => m.id === `async-answer:${requestId}`,
          );
          assert.isUndefined(msg);
        }
      }),
  );

  // A4: Agent answers a card on its own thread
  it.effect(
    "A4: refuses an agent answering a card on its own thread (top-level and delegated child)",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { parentId, childId } = yield* createParentAndDelegatedChild("a4", "Child A4");

        for (const { threadId, title, subagent } of [
          { threadId: parentId, title: "a4 parent", subagent: false },
          { threadId: childId, title: "Child A4", subagent: true },
        ]) {
          const requestId = RuntimeRequestId.make(`req:a4:${threadId}`);
          yield* seedQuestion({ threadId, requestId, capability: "live" });
          const beforeSeq = yield* orchestrator.getThreadEventSequence(threadId);
          const res = yield* call(threadScopeOf(threadId, subagent), "t3_pending_request", {
            action: "respond",
            threadId,
            requestId,
            answers: { choice: "Alpha" },
          });
          assert.equal(res.isError, true, `expected self-answer refusal for ${threadId}`);
          assert.equal(failureText(res), expectedRefusalText(title, threadId));
          assert.equal(
            (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
            "pending",
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), beforeSeq);
        }
      }),
  );

  // A5: Grandparent, sibling or unrelated thread answers a delegated child's card (plus provider-native subagent)
  it.effect(
    "A5: refuses grandparent, sibling, unrelated thread, and provider-native child answers",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const {
          parentId: grandparentId,
          parentRunId,
          childId: midChildId,
        } = yield* createParentAndDelegatedChild("a5", "Mid child");

        // Sibling of midChild under grandparent
        const siblingDispatch = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate:a5:sibling"),
          parentThreadId: grandparentId,
          parentRunId,
          parentNodeId: (yield* projections.getThreadProjection(grandparentId)).runs[0]!
            .rootNodeId!,
          task: "Sibling work",
          title: "Sibling child",
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const siblingId = siblingDispatch.storedEvents.find(
          ({ event }) => event.type === "thread.created",
        )!.event.threadId;

        // Grandchild under midChild
        const midRun = (yield* projections.getThreadProjection(midChildId)).runs[0]!;
        const grandchildDispatch = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate:a5:grandchild"),
          parentThreadId: midChildId,
          parentRunId: midRun.id,
          parentNodeId: midRun.rootNodeId!,
          task: "Grandchild work",
          title: "Grandchild A5",
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const grandchildId = grandchildDispatch.storedEvents.find(
          ({ event }) => event.type === "thread.created",
        )!.event.threadId;

        const unrelatedId = ThreadId.make("thread:a5:unrelated");
        yield* createTopLevel({
          threadId: unrelatedId,
          title: "Unrelated",
          runtimeMode: "full-access",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:a5:unrelated"),
          threadId: unrelatedId,
          messageId: MessageId.make("msg:a5:unrelated"),
          text: "Unrelated active",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const midReq = RuntimeRequestId.make("req:a5:mid");
        yield* seedQuestion({ threadId: midChildId, requestId: midReq, capability: "live" });
        const grandReq = RuntimeRequestId.make("req:a5:grandchild");
        yield* seedQuestion({ threadId: grandchildId, requestId: grandReq, capability: "live" });

        for (const { callerScope, targetId, targetTitle, requestId } of [
          {
            callerScope: threadScopeOf(grandparentId),
            targetId: grandchildId,
            targetTitle: "Grandchild A5",
            requestId: grandReq,
          },
          {
            callerScope: threadScopeOf(siblingId, true),
            targetId: midChildId,
            targetTitle: "Mid child",
            requestId: midReq,
          },
          {
            callerScope: threadScopeOf(unrelatedId),
            targetId: midChildId,
            targetTitle: "Mid child",
            requestId: midReq,
          },
        ]) {
          const beforeSeq = yield* orchestrator.getThreadEventSequence(targetId);
          const res = yield* call(callerScope, "t3_pending_request", {
            action: "respond",
            threadId: targetId,
            requestId,
            answers: { choice: "Alpha" },
          });
          assert.equal(res.isError, true);
          assert.equal(failureText(res), expectedRefusalText(targetTitle, targetId));
          assert.equal(
            (yield* projections.getRuntimeRequest(targetId, requestId))?.status,
            "pending",
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(targetId), beforeSeq);
        }

        // Provider-native subagent cannot be answered even by its direct parent
        const nativeChildId = ThreadId.make("thread:a5:native-subagent");
        const now = yield* DateTime.now;
        const nativeChild = makeSubagentChildThread({
          parentThread: (yield* projections.getThreadProjection(grandparentId)).thread,
          childThreadId: nativeChildId,
          parentNodeId: NodeId.make("node:a5:native"),
          activeProviderThreadId: null,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5" },
          title: "Native subagent",
          now,
          createdBy: "agent",
          creationSource: "provider",
        });
        yield* projections.apply({
          id: EventId.make("create:a5:native"),
          type: "thread.created",
          threadId: nativeChildId,
          occurredAt: now,
          payload: nativeChild,
        });
        const nativeReq = RuntimeRequestId.make("req:a5:native");
        yield* seedQuestion({ threadId: nativeChildId, requestId: nativeReq, capability: "live" });
        const nativeRes = yield* call(threadScopeOf(grandparentId), "t3_pending_request", {
          action: "respond",
          threadId: nativeChildId,
          requestId: nativeReq,
          answers: { choice: "Alpha" },
        });
        assert.equal(nativeRes.isError, true);
        assert.equal(failureText(nativeRes), expectedRefusalText("Native subagent", nativeChildId));
        assert.equal(
          (yield* projections.getRuntimeRequest(nativeChildId, nativeReq))?.status,
          "pending",
        );
      }),
  );

  // A6: Linked machine answers a thread it did not delegate, or with another/missing sender thread
  it.effect(
    "A6: refuses linked machine on non-delegated thread, wrong link, wrong sender, missing sender, or local subagent",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const envA = EnvironmentId.make("environment:a6-a");
        const envOther = EnvironmentId.make("environment:a6-other");
        const parentA = ThreadId.make("thread:a6:parent-a");
        const otherParentA = ThreadId.make("thread:a6:other-parent-a");

        const userThread = ThreadId.make("thread:a6:user");
        yield* createTopLevel({ threadId: userThread, title: "User card A6", runtimeMode: "auto" });
        const userReq = RuntimeRequestId.make("req:a6:user");
        yield* seedQuestion({ threadId: userThread, requestId: userReq, capability: "live" });

        const launchedNonDelegated = yield* launch(trusted, "Linked non-delegated A6");
        const nonDelReq = RuntimeRequestId.make("req:a6:non-delegated");
        yield* seedQuestion({
          threadId: launchedNonDelegated,
          requestId: nonDelReq,
          capability: "live",
        });

        const delegatedChild = ThreadId.make("thread:a6:delegated");
        yield* createTopLevel({
          threadId: delegatedChild,
          title: "Delegated A6",
          createdBy: "agent",
          creationSource: "mcp",
          runtimeMode: "auto",
          linkOrigin: {
            sessionId: trusted.client!.sessionId,
            label: trusted.client!.label,
            access: "full-access",
          },
          delegatedFrom: { environmentId: envA, threadId: parentA, title: "Parent A" },
        });
        const delReq = RuntimeRequestId.make("req:a6:delegated");
        yield* seedQuestion({ threadId: delegatedChild, requestId: delReq, capability: "live" });

        // Legacy nested local subagent carrying delegatedFrom + linkOrigin
        const legacyNestedId = ThreadId.make("thread:a6:legacy-nested");
        const now = yield* DateTime.now;
        const legacyNested = {
          ...makeSubagentChildThread({
            parentThread: (yield* projections.getThreadProjection(delegatedChild)).thread,
            childThreadId: legacyNestedId,
            parentNodeId: NodeId.make("node:a6:legacy-nested"),
            activeProviderThreadId: null,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5" },
            title: "Legacy nested A6",
            now,
            createdBy: "agent",
            creationSource: "mcp",
          }),
          linkOrigin: {
            sessionId: trusted.client!.sessionId,
            label: trusted.client!.label,
            access: "full-access" as const,
          },
          delegatedFrom: { environmentId: envA, threadId: parentA, title: "Parent A" },
        };
        yield* projections.apply({
          id: EventId.make("create:a6:legacy-nested"),
          type: "thread.created",
          threadId: legacyNestedId,
          occurredAt: now,
          payload: legacyNested,
        });
        const nestedReq = RuntimeRequestId.make("req:a6:legacy-nested");
        yield* seedQuestion({ threadId: legacyNestedId, requestId: nestedReq, capability: "live" });

        const validSender = { environmentId: envA, threadId: parentA, title: "Parent A" };
        const cases = [
          {
            name: "user thread over full-access link",
            scope: linkedScopeWithSender(trusted, validSender, userThread),
            targetId: userThread,
            title: "User card A6",
            requestId: userReq,
          },
          {
            name: "non-delegated thread launched by same link",
            scope: linkedScopeWithSender(trusted, validSender, launchedNonDelegated),
            targetId: launchedNonDelegated,
            title: "Linked non-delegated A6",
            requestId: nonDelReq,
          },
          {
            name: "missing sender thread",
            scope: linkedScopeWithSender(trusted, undefined, delegatedChild),
            targetId: delegatedChild,
            title: "Delegated A6",
            requestId: delReq,
          },
          {
            name: "missing T3-Delegated-Child attestation (older peer)",
            scope: linkedScopeWithSender(trusted, validSender),
            targetId: delegatedChild,
            title: "Delegated A6",
            requestId: delReq,
          },
          {
            name: "T3-Delegated-Child naming a different thread",
            scope: linkedScopeWithSender(trusted, validSender, userThread),
            targetId: delegatedChild,
            title: "Delegated A6",
            requestId: delReq,
          },
          {
            name: "wrong sender threadId",
            scope: linkedScopeWithSender(
              trusted,
              {
                environmentId: envA,
                threadId: otherParentA,
                title: "Other",
              },
              delegatedChild,
            ),
            targetId: delegatedChild,
            title: "Delegated A6",
            requestId: delReq,
          },
          {
            name: "wrong sender environmentId",
            scope: linkedScopeWithSender(
              trusted,
              {
                environmentId: envOther,
                threadId: parentA,
                title: "Parent A",
              },
              delegatedChild,
            ),
            targetId: delegatedChild,
            title: "Delegated A6",
            requestId: delReq,
          },
          {
            name: "different link session (full-access)",
            scope: linkedScopeWithSender(
              clientScope("other-trusted", true, "full-access"),
              validSender,
              delegatedChild,
            ),
            targetId: delegatedChild,
            title: "Delegated A6",
            requestId: delReq,
          },
          {
            name: "legacy nested local subagent with delegatedFrom",
            scope: linkedScopeWithSender(trusted, validSender, legacyNestedId),
            targetId: legacyNestedId,
            title: "Legacy nested A6",
            requestId: nestedReq,
          },
        ];

        for (const entry of cases) {
          const beforeSeq = yield* orchestrator.getThreadEventSequence(entry.targetId);
          const res = yield* call(entry.scope, "t3_pending_request", {
            action: "respond",
            threadId: entry.targetId,
            requestId: entry.requestId,
            answers: { choice: "Alpha" },
          });
          assert.equal(res.isError, true, `expected refusal for ${entry.name}`);
          assert.equal(failureText(res), expectedRefusalText(entry.title, entry.targetId));
          assert.equal(
            (yield* projections.getRuntimeRequest(entry.targetId, entry.requestId))?.status,
            "pending",
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(entry.targetId), beforeSeq);
        }
      }),
  );

  // A7 (MCP half) + A16: Outside non-linked MCP client refused with exact A16 text
  it.effect(
    "A7/A16: outside non-linked MCP client is refused with the standard card-open text",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:a7:outside");
        yield* createTopLevel({ threadId, title: "Outside target", runtimeMode: "full-access" });
        const requestId = RuntimeRequestId.make("req:a7:outside");
        yield* seedQuestion({ threadId, requestId, capability: "message" });
        const beforeSeq = yield* orchestrator.getThreadEventSequence(threadId);

        const res = yield* call(claudeCode, "t3_pending_request", {
          action: "respond",
          threadId,
          requestId,
          answers: { choice: "Alpha" },
        });
        assert.equal(res.isError, true);
        assert.equal(failureText(res), expectedRefusalText("Outside target", threadId));
        assert.equal(
          (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
          "pending",
        );
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), beforeSeq);
      }),
  );

  // A10: Agent-made answer to a message card is stamped agent-made; follow-up task recording and queueing stay unchanged
  it.effect(
    "A10: agent answer to a child's message card is stamped agent-made and records follow-up work",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { parentId, childId, taskId } = yield* createParentAndDelegatedChild(
          "a10",
          "Child A10",
        );
        const now = yield* DateTime.now;

        // Mark the child's original run & original delegated task completed so a message-card answer records a follow-up task.
        const childBefore = yield* projections.getThreadProjection(childId);
        const originalRun = childBefore.runs[0]!;
        const parentBefore = yield* projections.getThreadProjection(parentId);
        const originalTask = parentBefore.subagents.find((s) => s.id === taskId)!;
        yield* projections.apply({
          id: EventId.make("a10:child-run-complete"),
          type: "run.updated",
          threadId: childId,
          runId: originalRun.id,
          providerInstanceId: originalRun.providerInstanceId,
          occurredAt: now,
          payload: { ...originalRun, status: "completed", startedAt: now, completedAt: now },
        });
        yield* projections.apply({
          id: EventId.make("a10:parent-task-complete"),
          type: "subagent.updated",
          threadId: parentId,
          ...(originalTask.runId === null ? {} : { runId: originalTask.runId }),
          nodeId: originalTask.id,
          providerInstanceId: originalTask.providerInstanceId,
          occurredAt: now,
          payload: {
            ...originalTask,
            status: "completed",
            result: "First turn done",
            completedAt: now,
            updatedAt: now,
          },
        });

        const requestId = RuntimeRequestId.make("req:a10:msg");
        yield* seedQuestion({
          threadId: childId,
          requestId,
          capability: "message",
          runId: originalRun.id,
        });

        const answered = yield* call(threadScopeOf(parentId), "t3_pending_request", {
          action: "respond",
          threadId: childId,
          requestId,
          answers: { choice: "Alpha" },
        });
        assert.equal(answered.isError, false, JSON.stringify(answered.content));

        const childAfter = yield* projections.getThreadProjection(childId);
        const answerMsg = childAfter.messages.find((m) => m.id === `async-answer:${requestId}`);
        assert.isDefined(answerMsg);
        assert.equal(answerMsg?.createdBy, "agent");
        assert.equal(answerMsg?.creationSource, "mcp");

        const answerItem = childAfter.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === `async-answer:${requestId}`,
        );
        assert.equal(answerItem?.type === "user_message" && answerItem.createdBy, "agent");
        assert.equal(answerItem?.type === "user_message" && answerItem.creationSource, "mcp");

        const req = yield* projections.getRuntimeRequest(childId, requestId);
        assert.equal(req?.status, "resolved");
        assert.equal(req?.answerProvenance?.responder?.agentOriginated, true);
        assert.equal(req?.authenticatedEvidence?.status, "unverified");
        assert.equal(
          req?.authenticatedEvidence?.status === "unverified" && req.authenticatedEvidence.reason,
          "agent-origin",
        );

        // Follow-up delegated task was recorded on the parent and bound to the child's answer run
        const answerRun = childAfter.runs.find(
          (run) => run.userMessageId === `async-answer:${requestId}`,
        );
        assert.isDefined(answerRun?.delegatedTaskId);
        const parentAfter = yield* projections.getThreadProjection(parentId);
        const followup = parentAfter.subagents.find((s) => s.id === answerRun?.delegatedTaskId);
        assert.isDefined(followup);
        assert.equal(followup?.createdBy, "agent");
        assert.equal(followup?.completionWake, "always");
      }),
  );

  // A11: Person-made answer keeps message fields unchanged
  it.effect(
    "A11: person-made answers keep user message fields unchanged for live and message cards",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:a11:person");
        yield* createTopLevel({ threadId, title: "Person card A11" });

        const humanResponder = {
          authKind: "ownerUi" as const,
          sessionId: "human:a11",
          sessionMethod: "browser-session-cookie" as const,
          agentOriginated: false as const,
        };

        const liveReq = RuntimeRequestId.make("req:a11:live");
        yield* seedQuestion({ threadId, requestId: liveReq, capability: "live" });
        yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("respond:a11:live"),
            threadId,
            requestId: liveReq,
            answers: { choice: "Alpha" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.provideService(AnsweringClient, humanResponder));

        const msgReq = RuntimeRequestId.make("req:a11:msg");
        yield* seedQuestion({ threadId, requestId: msgReq, capability: "message" });
        yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("respond:a11:msg"),
            threadId,
            requestId: msgReq,
            answers: { choice: "Beta" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.provideService(AnsweringClient, humanResponder));

        const projection = yield* projections.getThreadProjection(threadId);
        const liveMsg = projection.messages.find((m) => m.id === `async-answer:${liveReq}`);
        assert.equal(liveMsg?.createdBy, "user");
        assert.equal(liveMsg?.creationSource, "web");
        const msgAnswer = projection.messages.find((m) => m.id === `async-answer:${msgReq}`);
        assert.equal(msgAnswer?.createdBy, "user");
        assert.equal(msgAnswer?.creationSource, "server");
        const msgRun = projection.runs.find((r) => r.userMessageId === `async-answer:${msgReq}`);
        assert.equal(msgRun?.answersRuntimeRequestId, msgReq);
      }),
  );

  // A12 (MCP & linked machine): Agent edits or cancels a queued card answer -> refused; reorder stays allowed
  it.effect(
    "A12: refuses MCP and linked-machine edit/cancel of a queued card answer; leaves it queued unchanged",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, requestId, queuedRunId } = yield* startBusyRunWithQueuedCardAnswer("a12");
        const localAgentId = ThreadId.make("thread:a12:agent");
        const localAgent = threadScopeOf(localAgentId);
        yield* createTopLevel({
          threadId: localAgentId,
          title: "Agent A12",
          runtimeMode: "full-access",
        });
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:a12:agent"),
          threadId: localAgentId,
          messageId: MessageId.make("msg:a12:agent"),
          text: "Active agent",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        for (const agentScope of [localAgent, trusted, claudeCode]) {
          const editRes = yield* call(agentScope, "t3_queue", {
            action: "edit",
            threadId,
            queuedRunId,
            text: "Tampered answer",
          });
          assert.equal(editRes.isError, true, "expected edit refusal");
          assert.include(JSON.stringify(editRes.content), "cannot be edited by an agent");

          const cancelRes = yield* call(agentScope, "t3_queue", {
            action: "cancel",
            threadId,
            queuedRunId,
          });
          assert.equal(cancelRes.isError, true, "expected cancel refusal");
          assert.include(JSON.stringify(cancelRes.content), "cannot be cancelled by an agent");
        }

        const after = yield* projections.getThreadProjection(threadId);
        const queuedRun = after.runs.find((run) => run.id === queuedRunId);
        assert.equal(queuedRun?.status, "queued");
        const queuedMsg = after.messages.find((m) => m.id === `async-answer:${requestId}`);
        assert.equal(queuedMsg?.text, "Which option?\nAlpha");
        assert.equal(queuedMsg?.createdBy, "user");
        assert.equal(queuedMsg?.creationSource, "server");

        // Reorder remains allowed and preserves text & author
        const reorderRes = yield* call(localAgent, "t3_queue", {
          action: "reorder",
          threadId,
          queuedRunId,
          beforeRunId: null,
        });
        assert.equal(reorderRes.isError, false, JSON.stringify(reorderRes.content));
      }),
  );

  // A13: Person edits or cancels own queued card answer -> unchanged
  it.effect("A13: person can still edit and cancel their own queued card answer", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, requestId, queuedRunId } = yield* startBusyRunWithQueuedCardAnswer("a13");
      const humanResponder = {
        authKind: "ownerUi" as const,
        sessionId: "human:a13",
        sessionMethod: "browser-session-cookie" as const,
        agentOriginated: false as const,
      };

      yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit:a13"),
          threadId,
          runId: queuedRunId,
          text: "Which option?\nBeta",
        })
        .pipe(Effect.provideService(AnsweringClient, humanResponder));
      const edited = (yield* projections.getThreadProjection(threadId)).messages.find(
        (m) => m.id === `async-answer:${requestId}`,
      );
      assert.equal(edited?.text, "Which option?\nBeta");
      assert.equal(edited?.createdBy, "user");

      yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel:a13"),
          threadId,
          runId: queuedRunId,
        })
        .pipe(Effect.provideService(AnsweringClient, humanResponder));
      const cancelled = (yield* projections.getThreadProjection(threadId)).runs.find(
        (r) => r.id === queuedRunId,
      );
      assert.equal(cancelled?.status, "cancelled");
    }),
  );

  // A14: Server-made changes (restart recovery, finished-child cleanup, settle, archive, interrupt) unchanged
  it.effect(
    "A14: server-made card changes (recovery, finished-child dismiss, settle, archive, interrupt) stay unchanged",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;

        // 1. Restart recovery turns live card into message card
        const recThread = ThreadId.make("thread:a14:recovery");
        yield* createTopLevel({ threadId: recThread, title: "Recovery A14" });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:a14:recovery"),
          threadId: recThread,
          messageId: MessageId.make("message:a14:recovery"),
          text: "Ask question",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const recRun = (yield* projections.getThreadProjection(recThread)).runs[0]!;
        const recReq = RuntimeRequestId.make("req:a14:recovery");
        yield* seedQuestion({
          threadId: recThread,
          requestId: recReq,
          capability: "live",
          runId: recRun.id,
        });
        yield* recovery.reconcile("startup");
        assert.deepEqual(
          (yield* projections.getRuntimeRequest(recThread, recReq))?.responseCapability,
          { type: "message" },
        );

        // 2. Settle cancels pending message card
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle:a14"),
          threadId: recThread,
        });
        assert.equal((yield* projections.getRuntimeRequest(recThread, recReq))?.status, "resolved");

        // 3. Archive cancels pending live card
        const archThread = ThreadId.make("thread:a14:archive");
        yield* createTopLevel({ threadId: archThread, title: "Archive A14" });
        const archReq = RuntimeRequestId.make("req:a14:archive");
        yield* seedQuestion({ threadId: archThread, requestId: archReq, capability: "live" });
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive:a14"),
          threadId: archThread,
        });
        assert.equal(
          (yield* projections.getRuntimeRequest(archThread, archReq))?.status,
          "cancelled",
        );

        // 4. Finished-child system dismiss (no AnsweringClient)
        const { childId } = yield* createParentAndDelegatedChild("a14-child", "Child A14");
        const childReq = RuntimeRequestId.make("req:a14:child-dismiss");
        yield* seedQuestion({ threadId: childId, requestId: childReq, capability: "message" });
        yield* orchestrator.dispatch({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make("command:system:delegated-task-question:a14"),
          threadId: childId,
          requestId: childReq,
        });
        assert.equal((yield* projections.getRuntimeRequest(childId, childReq))?.status, "resolved");

        // 5. Run interrupt cancels live request attached to interrupted running turn
        const intThread = ThreadId.make("thread:a14:interrupt");
        const now = yield* DateTime.now;
        yield* createTopLevel({ threadId: intThread, title: "Interrupt A14" });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:a14:interrupt"),
          threadId: intThread,
          messageId: MessageId.make("message:a14:interrupt"),
          text: "Run interrupted",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const intProj = yield* projections.getThreadProjection(intThread);
        const intRun = intProj.runs[0]!;
        const intAttempt = intProj.attempts[0]!;
        const intTurnId = ProviderTurnId.make("turn:a14:interrupt");
        yield* projections.apply({
          id: EventId.make("a14:int-attempt-running"),
          type: "run-attempt.updated",
          threadId: intThread,
          occurredAt: now,
          payload: { ...intAttempt, status: "running", startedAt: now },
        });
        yield* projections.apply({
          id: EventId.make("a14:int-run-running"),
          type: "run.updated",
          threadId: intThread,
          runId: intRun.id,
          providerInstanceId: intRun.providerInstanceId,
          occurredAt: now,
          payload: { ...intRun, status: "running", startedAt: now },
        });
        yield* projections.apply({
          id: EventId.make("a14:int-turn-running"),
          type: "provider-turn.updated",
          threadId: intThread,
          occurredAt: now,
          payload: {
            id: intTurnId,
            providerThreadId: intRun.providerThreadId!,
            nodeId: intRun.rootNodeId!,
            runAttemptId: intRun.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });
        const intReq = RuntimeRequestId.make("req:a14:interrupt");
        yield* seedQuestion({
          threadId: intThread,
          requestId: intReq,
          capability: "live",
          runId: intRun.id,
          providerTurnId: intTurnId,
        });
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt:a14"),
          threadId: intThread,
          runId: intRun.id,
        });
        assert.equal(
          (yield* projections.getRuntimeRequest(intThread, intReq))?.status,
          "cancelled",
        );
      }),
  );

  // Confirm Exit import used cleanly (also proves direct orchestrator dispatch rejects agentToken)
  it.effect(
    "refuses direct orchestrator runtime-request.respond when AnsweringClient has agentOriginated=true",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:a8:direct");
        yield* createTopLevel({ threadId, title: "Direct guard" });
        const requestId = RuntimeRequestId.make("req:a8:direct");
        yield* seedQuestion({ threadId, requestId, capability: "live" });
        const exit = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("respond:a8:direct"),
            threadId,
            requestId,
            answers: { choice: "Alpha" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.provideService(AnsweringClient, {
              authKind: "agentToken",
              sessionId: "agent-token-session",
              agentOriginated: true,
            }),
            Effect.exit,
          );
        assert.isTrue(Exit.isFailure(exit));
      }),
  );

  // F-1: Targeted MCP interrupt (local and linked) cannot cancel a queued card answer; running-turn interrupt stays allowed
  it.effect(
    "F-1: refuses targeted t3_thread_interrupt cancelling a queued card answer (local and linked), while allowing running-turn interrupt",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, requestId, queuedRunId } = yield* startBusyRunWithQueuedCardAnswer("f1");
        const activeRunId = (yield* projections.getThreadProjection(threadId)).runs.find(
          (r) => r.id !== queuedRunId,
        )!.id;

        const localAgentId = ThreadId.make("thread:f1:agent");
        const localAgent = threadScopeOf(localAgentId);
        yield* createTopLevel({
          threadId: localAgentId,
          title: "Agent F-1",
          runtimeMode: "full-access",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:f1:agent"),
          threadId: localAgentId,
          messageId: MessageId.make("msg:f1:agent"),
          text: "Active agent",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        // Also verify linked narrower caller targeting a queued card answer on a link-owned thread
        const linkedThreadId = ThreadId.make("thread:f1:linked");
        yield* createTopLevel({
          threadId: linkedThreadId,
          title: "Linked F-1",
          runtimeMode: "auto",
          linkOrigin: { sessionId: "laptop", label: "T3 Code · laptop", access: "auto" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("busy:f1:linked"),
          threadId: linkedThreadId,
          messageId: MessageId.make("busy:f1:linked"),
          text: "Active linked work",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const linkedReqId = RuntimeRequestId.make("req:f1:linked-card");
        yield* seedQuestion({
          threadId: linkedThreadId,
          requestId: linkedReqId,
          capability: "message",
        });
        yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("answer:f1:linked"),
            threadId: linkedThreadId,
            requestId: linkedReqId,
            answers: { choice: "Alpha" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.provideService(AnsweringClient, {
              authKind: "ownerUi",
              sessionId: "human:f1:linked",
              sessionMethod: "browser-session-cookie",
              agentOriginated: false,
            }),
          );
        const linkedQueuedRunId = (yield* projections.getThreadProjection(
          linkedThreadId,
        )).runs.find(
          (r) => r.status === "queued" && r.userMessageId === `async-answer:${linkedReqId}`,
        )!.id;

        for (const [label, scope, targetThread, targetQueuedRun] of [
          ["local agent", localAgent, threadId, queuedRunId],
          ["linked full-access", trusted, threadId, queuedRunId],
          ["linked narrower", laptop, linkedThreadId, linkedQueuedRunId],
        ] as const) {
          const res = yield* call(scope, "t3_thread_interrupt", {
            threadId: targetThread,
            runId: targetQueuedRun,
          });
          assert.equal(res.isError, true, `${label}: expected targeted interrupt refusal`);
          assert.include(JSON.stringify(res.content), "cannot be cancelled by an agent");
        }

        const afterUser = yield* projections.getThreadProjection(threadId);
        assert.equal(afterUser.runs.find((r) => r.id === queuedRunId)?.status, "queued");
        assert.equal(
          afterUser.messages.find((m) => m.id === `async-answer:${requestId}`)?.text,
          "Which option?\nAlpha",
        );
        const afterLinked = yield* projections.getThreadProjection(linkedThreadId);
        assert.equal(afterLinked.runs.find((r) => r.id === linkedQueuedRunId)?.status, "queued");

        // Interrupting the running turn itself stays allowed
        const runningInterrupt = yield* call(localAgent, "t3_thread_interrupt", {
          threadId,
          runId: activeRunId,
        });
        assert.equal(
          runningInterrupt.isError,
          false,
          `running-turn interrupt failed: ${JSON.stringify(runningInterrupt.content)}`,
        );
      }),
  );

  // F-3: Authorized agent-made card answers preserve base delivery and safety across steer, settle, Stop and recovery
  it.effect(
    "F-3: authorized agent card answer is accepted while another live card waits in a steer-capable running turn",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const { parentId, childId } = yield* createParentAndDelegatedChild(
          "f3-steer",
          "Child F-3 steer",
        );
        const childBefore = yield* projections.getThreadProjection(childId);
        const activeRun = childBefore.runs[0]!;
        const activeAttempt = childBefore.attempts[0]!;
        const sessionId = ProviderSessionId.make("session:f3-steer");
        const providerThreadId = activeRun.providerThreadId!;
        const turnId = ProviderTurnId.make("turn:f3-steer:active");

        yield* providerSessions.open({
          threadId: childId,
          providerSessionId: sessionId,
          modelSelection: { instanceId, model: "gpt-5" },
          runtimePolicy: {
            cwd: process.cwd(),
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        yield* projections.apply({
          id: EventId.make("f3-steer:session"),
          type: "provider-session.attached",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: process.cwd(),
            model: "gpt-5",
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("f3-steer:provider-thread"),
          type: "provider-thread.updated",
          threadId: childId,
          occurredAt: now,
          payload: {
            ...childBefore.providerThreads[0]!,
            id: providerThreadId,
            providerSessionId: sessionId,
            status: "active",
            updatedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make("f3-steer:attempt"),
          type: "run-attempt.updated",
          threadId: childId,
          occurredAt: now,
          payload: { ...activeAttempt, status: "running", startedAt: now },
        });
        yield* projections.apply({
          id: EventId.make("f3-steer:run"),
          type: "run.updated",
          threadId: childId,
          runId: activeRun.id,
          providerInstanceId: activeRun.providerInstanceId,
          occurredAt: now,
          payload: { ...activeRun, status: "running", startedAt: now },
        });
        yield* projections.apply({
          id: EventId.make("f3-steer:turn"),
          type: "provider-turn.updated",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: turnId,
            providerThreadId,
            nodeId: activeRun.rootNodeId!,
            runAttemptId: activeAttempt.id,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });

        const liveReq = RuntimeRequestId.make("req:f3-steer:live");
        const olderMsgReq = RuntimeRequestId.make("req:f3-steer:older-msg");
        yield* seedQuestion({
          threadId: childId,
          requestId: liveReq,
          capability: "live",
          runId: activeRun.id,
          providerTurnId: turnId,
        });
        yield* seedQuestion({ threadId: childId, requestId: olderMsgReq, capability: "message" });

        const answered = yield* call(threadScopeOf(parentId), "t3_pending_request", {
          action: "respond",
          threadId: childId,
          requestId: olderMsgReq,
          answers: { choice: "Alpha" },
        });
        assert.equal(answered.isError, false, JSON.stringify(answered.content));

        const after = yield* projections.getThreadProjection(childId);
        assert.equal(after.runtimeRequests.find((r) => r.id === olderMsgReq)?.status, "resolved");
        assert.equal(after.runtimeRequests.find((r) => r.id === liveReq)?.status, "pending");
        const answerMsg = after.messages.find((m) => m.id === `async-answer:${olderMsgReq}`);
        assert.equal(answerMsg?.createdBy, "agent");
        assert.equal(answerMsg?.creationSource, "mcp");
      }),
  );

  it.effect(
    "F-3 (settle): thread.settle refuses while a queued authorized agent card answer exists",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const { parentId: settleParent, childId: settleChild } =
          yield* createParentAndDelegatedChild("f3-settle", "Child F-3 settle");
        const settleOrigRun = (yield* projections.getThreadProjection(settleChild)).runs[0]!;
        const settleReq = RuntimeRequestId.make("req:f3-settle:msg");
        yield* seedQuestion({ threadId: settleChild, requestId: settleReq, capability: "message" });
        const settleAnswered = yield* call(threadScopeOf(settleParent), "t3_pending_request", {
          action: "respond",
          threadId: settleChild,
          requestId: settleReq,
          answers: { choice: "Alpha" },
        });
        assert.equal(settleAnswered.isError, false, JSON.stringify(settleAnswered.content));
        const settleQueuedRun = (yield* projections.getThreadProjection(settleChild)).runs.find(
          (r) => r.status === "queued" && r.userMessageId === `async-answer:${settleReq}`,
        )!;
        assert.isDefined(settleQueuedRun);
        yield* projections.apply({
          id: EventId.make("f3-settle:orig-complete"),
          type: "run.updated",
          threadId: settleChild,
          runId: settleOrigRun.id,
          providerInstanceId: settleOrigRun.providerInstanceId,
          occurredAt: now,
          payload: { ...settleOrigRun, status: "completed", startedAt: now, completedAt: now },
        });
        const settleExit = yield* orchestrator
          .dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle:f3"),
            threadId: settleChild,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(settleExit), "expected settle to refuse queued card answer");
        const settleAfter = yield* projections.getThreadProjection(settleChild);
        assert.equal(settleAfter.runs.find((r) => r.id === settleQueuedRun.id)?.status, "queued");
        const settleAnswerMsg = settleAfter.messages.find(
          (m) => m.id === `async-answer:${settleReq}`,
        );
        assert.equal(settleAnswerMsg?.createdBy, "agent");
        assert.equal(settleAnswerMsg?.creationSource, "mcp");
      }),
  );

  it.effect("F-3 (Stop): delegated Stop preserves a queued authorized agent card answer", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const {
        parentId: stopParent,
        childId: stopChild,
        taskId: stopTaskId,
      } = yield* createParentAndDelegatedChild("f3-stop", "Child F-3 stop");
      const stopReq = RuntimeRequestId.make("req:f3-stop:msg");
      yield* seedQuestion({ threadId: stopChild, requestId: stopReq, capability: "message" });
      const stopAnswered = yield* call(threadScopeOf(stopParent), "t3_pending_request", {
        action: "respond",
        threadId: stopChild,
        requestId: stopReq,
        answers: { choice: "Alpha" },
      });
      assert.equal(stopAnswered.isError, false, JSON.stringify(stopAnswered.content));
      const stopQueuedRun = (yield* projections.getThreadProjection(stopChild)).runs.find(
        (r) => r.status === "queued" && r.userMessageId === `async-answer:${stopReq}`,
      )!;
      assert.isDefined(stopQueuedRun);
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId: stopParent,
        taskId: stopTaskId,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("stop:f3"),
          threadId: stopChild,
          stopDelegatedTasks: false,
          reason: "stop test",
        },
        stopDescendants: () => Effect.void,
      });
      const stopAfter = yield* projections.getThreadProjection(stopChild);
      assert.equal(stopAfter.runs.find((r) => r.id === stopQueuedRun.id)?.status, "queued");
      assert.equal(
        stopAfter.messages.find((m) => m.id === `async-answer:${stopReq}`)?.createdBy,
        "agent",
      );
    }),
  );

  it.effect(
    "F-3 (recovery): startup recovery holds an unstarted authorized agent card answer when auto-continue is off",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const now = yield* DateTime.now;
        const { parentId: recParent, childId: recChild } = yield* createParentAndDelegatedChild(
          "f3-rec",
          "Child F-3 recovery",
        );
        const recOrigRun = (yield* projections.getThreadProjection(recChild)).runs[0]!;
        yield* projections.apply({
          id: EventId.make("f3-rec:orig-complete"),
          type: "run.updated",
          threadId: recChild,
          runId: recOrigRun.id,
          providerInstanceId: recOrigRun.providerInstanceId,
          occurredAt: now,
          payload: { ...recOrigRun, status: "completed", startedAt: now, completedAt: now },
        });
        const recReq = RuntimeRequestId.make("req:f3-rec:msg");
        yield* seedQuestion({ threadId: recChild, requestId: recReq, capability: "message" });
        const recAnswered = yield* call(threadScopeOf(recParent), "t3_pending_request", {
          action: "respond",
          threadId: recChild,
          requestId: recReq,
          answers: { choice: "Alpha" },
        });
        assert.equal(recAnswered.isError, false, JSON.stringify(recAnswered.content));
        const recAnswerRunBefore = (yield* projections.getThreadProjection(recChild)).runs.find(
          (r) => r.userMessageId === `async-answer:${recReq}`,
        )!;
        assert.equal(recAnswerRunBefore.status, "starting");
        yield* recovery.reconcile("startup");
        const recAfter = yield* projections.getThreadProjection(recChild);
        const recAnswerRunAfter = recAfter.runs.find((r) => r.id === recAnswerRunBefore.id);
        assert.equal(recAnswerRunAfter?.status, "queued");
        assert.equal(recAnswerRunAfter?.queueHeld, true);
        assert.equal(
          recAfter.messages.find((m) => m.id === `async-answer:${recReq}`)?.createdBy,
          "agent",
        );
      }),
  );

  // F-4: Narrower link fence adds fixed card-answer refusal text without lookup or leaking card details
  it.effect(
    "F-4: narrower link fence refuses t3_pending_request respond with fixed G3 Code guidance without lookup or leaking card details",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const withCardId = ThreadId.make("thread:f4:with-card");
        const noCardId = ThreadId.make("thread:f4:no-card");
        yield* createTopLevel({
          threadId: withCardId,
          title: "Secret Payroll Card Thread",
          runtimeMode: "auto",
        });
        yield* createTopLevel({
          threadId: noCardId,
          title: "Unrelated Quiet Thread",
          runtimeMode: "auto",
        });
        const reqId = RuntimeRequestId.make("req:f4:secret-card");
        yield* seedQuestion({ threadId: withCardId, requestId: reqId, capability: "live" });

        const resWithCard = yield* call(laptop, "t3_pending_request", {
          action: "respond",
          threadId: withCardId,
          requestId: reqId,
          answers: { choice: "Alpha" },
        });
        const resNoCard = yield* call(laptop, "t3_pending_request", {
          action: "respond",
          threadId: noCardId,
          requestId: reqId,
          answers: { choice: "Alpha" },
        });
        assert.equal(resWithCard.isError, true);
        assert.equal(resNoCard.isError, true);

        const textOf = (res: {
          readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
        }) => res.content[0]?.text ?? "";
        const msgWithCard = (JSON.parse(textOf(resWithCard)) as { message: string }).message;
        const msgNoCard = (JSON.parse(textOf(resNoCard)) as { message: string }).message;

        assert.equal(msgWithCard, msgNoCard);
        assert.include(msgWithCard, "it may change only threads that link started.");
        assert.include(msgWithCard, "A person can answer in G3 Code; do not retry.");
        assert.notInclude(msgWithCard, "Secret Payroll Card Thread");
        assert.notInclude(msgWithCard, "Unrelated Quiet Thread");
        assert.notInclude(msgWithCard, withCardId);
        assert.notInclude(msgWithCard, noCardId);
        assert.notInclude(msgWithCard, reqId);
        assert.equal((yield* projections.getRuntimeRequest(withCardId, reqId))?.status, "pending");

        // Other fenced write tools keep the plain fence wording without the card-answer note
        const pinRes = yield* call(laptop, "t3_thread_organize", {
          action: "pin",
          threadId: withCardId,
        });
        assert.equal(pinRes.isError, true);
        const pinMsg = (JSON.parse(textOf(pinRes)) as { message: string }).message;
        assert.include(pinMsg, "it may change only threads that link started.");
        assert.notInclude(pinMsg, "A person can answer in G3 Code; do not retry.");
      }),
  );

  // F-1 (round 2): Linked task Stop refuses direct target of queued card answer and excludes queued card answers from ownedRuns
  it.effect(
    "F-1 (round 2): linked task Stop refuses targeting a queued card answer directly and leaves queued card answers out of ownedRuns",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:f1-r2:linked-stop");
        const laptopEnvId = EnvironmentId.make("environment:laptop");
        const remoteParentId = ThreadId.make("thread:laptop-parent");
        const taskId = NodeId.make("task:f1-r2:owned");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:f1-r2:linked-stop"),
          threadId,
          projectId,
          title: "Linked child F-1 round 2",
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          linkOrigin: {
            sessionId: "trusted",
            label: "T3 Code · trusted",
            access: "full-access",
          },
          delegatedFrom: {
            environmentId: laptopEnvId,
            threadId: remoteParentId,
            title: "Laptop parent",
            taskOwnedPullRequestWatches: true,
          },
          createdBy: "agent",
          creationSource: "mcp",
        });

        // Start active run and attach a task-owned PR watch and sibling non-card queued run.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:f1-r2:active"),
          threadId,
          messageId: MessageId.make("msg:f1-r2:active"),
          text: "Run linked task",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const activeRun = (yield* projections.getThreadProjection(threadId)).runs[0]!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("ev:f1-r2:active-task"),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              occurredAt: now,
              payload: { ...activeRun, delegatedTaskId: taskId },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("watch:f1-r2"),
          threadId,
          host: "github.com",
          repository: "acme/example",
          number: 77,
          watching: true,
          until: "merged",
          link: { url: "https://github.com/acme/example/pull/77", source: "agent" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:f1-r2:sibling"),
          threadId,
          messageId: MessageId.make("msg:f1-r2:sibling"),
          text: "Sibling task follow-up",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5" },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const siblingRun = (yield* projections.getThreadProjection(threadId)).runs.find(
          (r) => r.userMessageId === MessageId.make("msg:f1-r2:sibling"),
        )!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("ev:f1-r2:sibling-task"),
              type: "run.updated",
              threadId,
              runId: siblingRun.id,
              occurredAt: now,
              payload: { ...siblingRun, delegatedTaskId: taskId },
            },
          ],
        });

        // Resolve two message cards into queued card-answer runs: one unowned, one tagged with taskId.
        const unownedReq = RuntimeRequestId.make("req:f1-r2:unowned");
        const ownedReq = RuntimeRequestId.make("req:f1-r2:owned");
        yield* seedQuestion({ threadId, requestId: unownedReq, capability: "message" });
        yield* seedQuestion({ threadId, requestId: ownedReq, capability: "message" });
        const linkedCaller: McpInvocationContext.McpInvocationScope = {
          ...trusted,
          client: {
            ...trusted.client!,
            senderThread: {
              environmentId: laptopEnvId,
              threadId: remoteParentId,
              title: "Laptop parent",
            },
            delegatedChildThreadId: threadId,
          },
        };
        for (const reqId of [unownedReq, ownedReq]) {
          const answered = yield* call(linkedCaller, "t3_pending_request", {
            action: "respond",
            threadId,
            requestId: reqId,
            answers: { choice: "Alpha" },
          });
          assert.equal(answered.isError, false, JSON.stringify(answered.content));
        }
        const beforeStop = yield* projections.getThreadProjection(threadId);
        const unownedAnswerRun = beforeStop.runs.find(
          (r) => r.status === "queued" && r.userMessageId === `async-answer:${unownedReq}`,
        )!;
        const ownedAnswerRun = beforeStop.runs.find(
          (r) => r.status === "queued" && r.userMessageId === `async-answer:${ownedReq}`,
        )!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("ev:f1-r2:owned-answer-task"),
              type: "run.updated",
              threadId,
              runId: ownedAnswerRun.id,
              occurredAt: now,
              payload: { ...ownedAnswerRun, delegatedTaskId: taskId },
            },
          ],
        });

        // Direct request targeting either queued card answer (unowned or task-owned) must refuse with A12 and cancel nothing.
        for (const [label, targetRunId] of [
          ["unowned queued answer", unownedAnswerRun.id],
          ["task-owned queued answer", ownedAnswerRun.id],
        ] as const) {
          const seqBefore = yield* orchestrator.getThreadEventSequence(threadId);
          const directStop = yield* call(linkedCaller, "t3_thread_interrupt", {
            threadId,
            runId: targetRunId,
            stop: true,
          });
          assert.equal(directStop.isError, true, `${label}: expected linked Stop refusal`);
          assert.include(
            JSON.stringify(directStop.content),
            "Refused: a queued question-card answer cannot be cancelled by an agent.",
          );
          const afterDirect = yield* projections.getThreadProjection(threadId);
          assert.equal(
            yield* orchestrator.getThreadEventSequence(threadId),
            seqBefore,
            `${label}: nothing may be partly cancelled before refusal`,
          );
          assert.equal(afterDirect.runs.find((r) => r.id === activeRun.id)?.status, "starting");
          assert.equal(afterDirect.runs.find((r) => r.id === siblingRun.id)?.status, "queued");
          assert.equal(afterDirect.runs.find((r) => r.id === ownedAnswerRun.id)?.status, "queued");
          assert.equal(
            afterDirect.runs.find((r) => r.id === unownedAnswerRun.id)?.status,
            "queued",
          );
          assert.isDefined(afterDirect.thread.pullRequests?.find((pr) => pr.number === 77)?.watch);
        }

        // Owned-set Stop on the active task run stops activeRun, cancels siblingRun, clears PR watch,
        // and leaves both queued card answers (including the task-owned one) queued.
        const ownedStop = yield* call(linkedCaller, "t3_thread_interrupt", {
          threadId,
          runId: activeRun.id,
          stop: true,
        });
        assert.equal(ownedStop.isError, false, JSON.stringify(ownedStop.content));
        const afterOwnedStop = yield* projections.getThreadProjection(threadId);
        assert.equal(afterOwnedStop.runs.find((r) => r.id === activeRun.id)?.status, "interrupted");
        assert.equal(afterOwnedStop.runs.find((r) => r.id === siblingRun.id)?.status, "cancelled");
        assert.isUndefined(
          afterOwnedStop.thread.pullRequests?.find((pr) => pr.number === 77)?.watch,
        );
        assert.equal(afterOwnedStop.runs.find((r) => r.id === ownedAnswerRun.id)?.status, "queued");
        assert.equal(
          afterOwnedStop.runs.find((r) => r.id === unownedAnswerRun.id)?.status,
          "queued",
        );
      }),
  );
});
