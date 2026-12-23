import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthMcpClientAccess,
  CommandId,
  EnvironmentId,
  EventId,
  managedPolicyDeniedMessage,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  orchestratorMcpQuestionAnswerRefused,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  type SourceControlCloneRepositoryInput,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpRouter, HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "T3 Code · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        getShellSnapshot: () =>
          real
            .getShellSnapshot()
            .pipe(
              Effect.flatMap((snapshot) =>
                Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                  Effect.map((threads) => ({ ...snapshot, threads })),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, "completed"),
              timedOut: false,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: idleThreadProjection({
                ...liveThreadShell(input.threadId!, {
                  runtimeMode: input.runtimeMode,
                  interactionMode: input.interactionMode,
                }),
                projectId: input.projectId,
                title: input.title,
                modelSelection: input.modelSelection ?? {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
              }),
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "t3code",
        workspaceRoot: "/box/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(layerLaptopCore),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (
    name: string,
    args: Record<string, unknown>,
    sessionId = "session-1",
    access: "read-only" | "full-access" = "read-only",
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: `client:${sessionId}`,
        thread: undefined,
        client: { sessionId, label: "claude.ai", access },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return { links: Context.get(linking, PeerLinks.PeerLinks), call, callAsClient };
});

const setupLinked = (access: AuthMcpClientAccess = "auto") =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [{ threadId: boxThread }],
      });
      expect(threads.structuredContent).not.toHaveProperty("threads.0.runtimeMode");
      const detailed = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
        detail: "full",
      });
      expect(detailed.structuredContent).toMatchObject({
        threads: [{ threadId: boxThread, runtimeMode: "auto" }],
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);

      const logicalLaunch = (sessionId: string, clientRequestId: string) =>
        a.callAsClient(
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Run the suite there",
            modelSelection: codex,
            message: "Run the suite.",
            logicalRequestId: "shared-key",
            clientRequestId,
          },
          sessionId,
          "full-access",
        );
      const logicalFirst = yield* logicalLaunch("session-1", "transport-1");
      const logicalRetry = yield* logicalLaunch("session-1", "transport-2");
      const logicalOther = yield* logicalLaunch("session-2", "transport-1");
      expect(failureOf(logicalFirst)).toBeUndefined();
      expect(logicalRetry.structuredContent).toEqual(logicalFirst.structuredContent);
      expect(failureOf(logicalOther)).toBeUndefined();
      expect(logicalOther.structuredContent).not.toEqual(logicalFirst.structuredContent);
      expect((yield* Ref.get(seen)).launches).toHaveLength(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
        detail: "full",
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 5, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "F-2: PeerForwarding attests recorded remote delegated tasks via T3-Delegated-Child and refuses forged launches and non-parent callers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const capturedHeaders = yield* Ref.make<
          ReadonlyArray<{
            readonly delegatedChild: string | undefined;
            readonly senderThread: string | undefined;
          }>
        >([]);
        const layerCaptureHeaders = HttpRouter.middleware(
          (httpEffect) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              if (request.url.startsWith("/mcp") && request.method === "POST") {
                yield* Ref.update(capturedHeaders, (current) => [
                  ...current,
                  {
                    delegatedChild: request.headers["t3-delegated-child"],
                    senderThread: request.headers["t3-sender-thread"],
                  },
                ]);
              }
              return yield* httpEffect;
            }),
          { global: true },
        );

        // Real Box (receiver) with persistent ThreadLaunch -> real Orchestrator + real McpHttpServer
        const boxConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-peer-f2-box-",
        }).pipe(Layer.provide(NodeServices.layer));
        const boxSecrets = ServerSecretStore.layer.pipe(
          Layer.provideMerge(boxConfig),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const boxCoreLayer = layerOrchestrationCore("peer-f2-box").pipe(
          Layer.provideMerge(boxSecrets),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const boxCoreCtx = yield* Layer.build(boxCoreLayer);
        const boxProjections = Context.get(boxCoreCtx, ProjectionStore.ProjectionStoreV2);
        const boxOrchestrator = Context.get(boxCoreCtx, Orchestrator.OrchestratorV2);
        const boxLaunches = Layer.effect(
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
                    ...(input.delegatedFrom === undefined
                      ? {}
                      : { delegatedFrom: input.delegatedFrom }),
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
        const boxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(box.environmentId),
          getDescriptor: Effect.succeed(box),
        });
        const boxPeerLinks = PeerMcpClient.layer.pipe(
          Layer.provideMerge(PeerLinks.layer),
          Layer.provide(FetchHttpClient.layer),
        );
        const boxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
          Layer.provideMerge(seedBoxState),
          Layer.provide(boxPeerLinks),
          Layer.provide(boxEnv),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeedContext(boxCoreCtx)),
        );
        const boxTools = Layer.mergeAll(
          McpHttpServer.layerOrchestratorToolkit,
          McpHttpServer.layerProjectRegistration,
          McpHttpServer.layerThreadToolkit,
        ).pipe(
          Layer.provide(DocumentText.layer),
          Layer.provide(boxLaunches),
          Layer.provide(layerNamedProjectsRoot),
          Layer.provide(boxSupport),
          Layer.provide(Layer.succeedContext(boxCoreCtx)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const b = yield* servePeer(box, boxTools, layerCaptureHeaders);

        // Real Laptop (source) with exposed EventSink so we can seed real recorded remote tasks
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const laptopCoreCtx = yield* Layer.build(
          layerOrchestrationCore("peer-f2-laptop").pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        );
        const laptopEventSink = Context.get(laptopCoreCtx, EventSink.EventSinkV2);
        const laptopHere = yield* Layer.build(
          Layer.mergeAll(
            McpHttpServer.layerOrchestratorToolkit,
            McpHttpServer.layerProjectRegistration,
            McpHttpServer.layerThreadToolkit,
          ).pipe(
            Layer.provide(DocumentText.layer),
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(layerNamedProjectsRoot),
            Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
            Layer.provide(seedLaptopThreads),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Layer.succeedContext(linking)),
            Layer.provide(Layer.succeedContext(laptopCoreCtx)),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-f2-laptop-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.fresh,
          ),
        );
        const laptopServer = Context.get(laptopHere, McpServer.McpServer);
        const laptopLinks = Context.get(linking, PeerLinks.PeerLinks);
        yield* linkTo(laptopLinks, b, "full-access");
        const linkSessionId = (yield* b.linkedSessions)[0]!.sessionId;

        const callLaptop = (caller: string, name: string, args: Record<string, unknown>) =>
          laptopServer.callTool({ name, arguments: args }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: laptop.environmentId,
              requestNamespace: `provider-session:${caller}`,
              thread: {
                threadId: ThreadId.make(caller),
                providerSessionId: `provider-session:${caller}`,
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              client: undefined,
              capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
              issuedAt: 1,
            }),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );

        const seedBoxQuestion = (threadId: ThreadId, requestId: RuntimeRequestId) =>
          Effect.gen(function* () {
            const now = DateTime.makeUnsafe(1);
            const nodeId = NodeId.make(`node:${requestId}`);
            const sessionId = ProviderSessionId.make(`session:${requestId}`);
            yield* boxProjections.apply({
              id: EventId.make(`session:${requestId}`),
              type: "provider-session.attached",
              threadId,
              occurredAt: now,
              payload: {
                id: sessionId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                status: "ready",
                cwd: "/box/t3code",
                model: "gpt-5.4",
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
            });
            yield* boxProjections.apply({
              id: EventId.make(`node:${requestId}`),
              type: "node.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: nodeId,
                kind: "user_input_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            });
            yield* boxProjections.apply({
              id: EventId.make(`req:${requestId}`),
              type: "runtime-request.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: sessionId,
                },
                createdAt: now,
                resolvedAt: null,
              },
            });
            yield* boxProjections.apply({
              id: EventId.make(`item:${requestId}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`item:${requestId}`),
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
                    id: "choice",
                    header: "Choice",
                    question: "Pick one?",
                    options: [{ label: "Alpha", description: "Option A" }],
                    multiSelect: false,
                  },
                ],
              },
            });
          });

        const seedLaptopRemoteTask = (input: {
          readonly parentThreadId: ThreadId;
          readonly taskId: string;
          readonly origin: "app_owned" | "provider_native";
          readonly remoteEnvId: EnvironmentId;
          readonly remoteThreadId: ThreadId;
        }) =>
          laptopEventSink.write({
            events: [
              {
                id: EventId.make(`subagent:${input.taskId}`),
                type: "subagent.updated",
                threadId: input.parentThreadId,
                occurredAt: DateTime.makeUnsafe(1),
                payload: {
                  id: NodeId.make(`node:${input.taskId}`),
                  threadId: input.parentThreadId,
                  runId: RunId.make("run:laptop:0"),
                  parentNodeId: NodeId.make(`parent:${input.taskId}`),
                  origin: input.origin,
                  createdBy: "agent",
                  driver: ProviderDriverKind.make("remote"),
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  providerThreadId: null,
                  childThreadId: null,
                  remoteChild: {
                    environmentId: input.remoteEnvId,
                    threadId: input.remoteThreadId,
                    label: "Box",
                  },
                  nativeTaskRef: null,
                  prompt: "Do remote task",
                  title: "Remote child",
                  model: "gpt-5.4",
                  status: "running",
                  result: null,
                  startedAt: DateTime.makeUnsafe(1),
                  completedAt: null,
                  updatedAt: DateTime.makeUnsafe(1),
                },
              },
            ],
          });

        const parentFull = ThreadId.make("thread:laptop-full");
        const otherCaller = ThreadId.make("thread:laptop-other");
        const realChildId = ThreadId.make("thread:box:real-remote-child");

        // Create the genuine remote child on Box and record its app-owned task on Laptop
        yield* boxOrchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:box:real-remote-child"),
          threadId: realChildId,
          projectId: boxProject,
          title: "Real remote child",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          linkOrigin: {
            sessionId: linkSessionId,
            label: "T3 Code · Laptop",
            access: "full-access",
          },
          delegatedFrom: {
            environmentId: laptop.environmentId,
            threadId: parentFull,
            title: "Laptop parent",
          },
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* seedLaptopRemoteTask({
          parentThreadId: parentFull,
          taskId: "real-remote",
          origin: "app_owned",
          remoteEnvId: box.environmentId,
          remoteThreadId: realChildId,
        });
        const realReqId = RuntimeRequestId.make("req:box:real-remote");
        yield* seedBoxQuestion(realChildId, realReqId);

        // 1. Other tools & other t3_pending_request actions from parent targeting its own child: NO header
        yield* Ref.set(capturedHeaders, []);
        const listRes = yield* callLaptop(parentFull, "t3_pending_request", {
          environmentId: box.environmentId,
          action: "list",
          threadId: realChildId,
        });
        expect(listRes.isError).toBe(false);
        const readQRes = yield* callLaptop(parentFull, "t3_pending_request", {
          environmentId: box.environmentId,
          action: "read",
          threadId: realChildId,
          requestId: realReqId,
        });
        expect(readQRes.isError).toBe(false);
        const readThreadRes = yield* callLaptop(parentFull, "t3_thread_read", {
          environmentId: box.environmentId,
          threadId: realChildId,
        });
        expect(readThreadRes.isError).toBe(false);
        const nonRespondHeaders = yield* Ref.get(capturedHeaders);
        expect(nonRespondHeaders.length).toBeGreaterThanOrEqual(3);
        expect(nonRespondHeaders.every((entry) => entry.delegatedChild === undefined)).toBe(true);

        // 2. Different thread on source server, record for another environment, another child, or provider_native: NO header
        yield* seedLaptopRemoteTask({
          parentThreadId: otherCaller,
          taskId: "wrong-env",
          origin: "app_owned",
          remoteEnvId: EnvironmentId.make("environment-elsewhere"),
          remoteThreadId: realChildId,
        });
        yield* seedLaptopRemoteTask({
          parentThreadId: otherCaller,
          taskId: "wrong-child",
          origin: "app_owned",
          remoteEnvId: box.environmentId,
          remoteThreadId: ThreadId.make("thread:box:other-child"),
        });
        yield* seedLaptopRemoteTask({
          parentThreadId: otherCaller,
          taskId: "provider-native",
          origin: "provider_native",
          remoteEnvId: box.environmentId,
          remoteThreadId: realChildId,
        });
        yield* Ref.set(capturedHeaders, []);
        const wrongCallerRes = yield* callLaptop(otherCaller, "t3_pending_request", {
          environmentId: box.environmentId,
          action: "respond",
          threadId: realChildId,
          requestId: realReqId,
          answers: { choice: "Alpha" },
        });
        expect(wrongCallerRes.isError).toBe(true);
        expect((yield* Ref.get(capturedHeaders)).every((h) => h.delegatedChild === undefined)).toBe(
          true,
        );
        expect((yield* boxProjections.getRuntimeRequest(realChildId, realReqId))?.status).toBe(
          "pending",
        );

        // 3. Real recorded remote task: parent's answer sends T3-Delegated-Child and is accepted
        yield* Ref.set(capturedHeaders, []);
        const realAnswerRes = yield* callLaptop(parentFull, "t3_pending_request", {
          environmentId: box.environmentId,
          action: "respond",
          threadId: realChildId,
          requestId: realReqId,
          answers: { choice: "Alpha" },
        });
        expect(realAnswerRes.isError, JSON.stringify(realAnswerRes.content)).toBe(false);
        const answerHeaders = yield* Ref.get(capturedHeaders);
        expect(answerHeaders.map((h) => h.delegatedChild)).toContain(
          encodeURIComponent(realChildId),
        );
        const resolvedReq = yield* boxProjections.getRuntimeRequest(realChildId, realReqId);
        expect(resolvedReq?.status).toBe("resolved");
        expect(resolvedReq?.answerProvenance?.responder?.agentOriginated).toBe(true);
        expect(resolvedReq?.answerProvenance?.responder).not.toHaveProperty("linked");
        expect(resolvedReq?.answerProvenance?.responder).not.toHaveProperty(
          "delegatedChildThreadId",
        );

        // Other write tools (t3_thread_organize) targeting the recorded remote child send NO T3-Delegated-Child header
        yield* Ref.set(capturedHeaders, []);
        const pinChildRes = yield* callLaptop(parentFull, "t3_thread_organize", {
          environmentId: box.environmentId,
          threadId: realChildId,
          action: "pin",
        });
        expect(pinChildRes.isError, JSON.stringify(pinChildRes.content)).toBe(false);
        expect((yield* Ref.get(capturedHeaders)).length).toBeGreaterThanOrEqual(1);
        expect((yield* Ref.get(capturedHeaders)).every((h) => h.delegatedChild === undefined)).toBe(
          true,
        );

        // 4. Ordinary remote t3_thread_launch claiming delegatedFrom: NO header sent, receiver refuses with A16 text
        const forgedLaunch = yield* callLaptop(parentFull, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Forged remote launch",
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          delegatedFrom: {
            environmentId: laptop.environmentId,
            threadId: parentFull,
            title: "Forged parent claim",
          },
        });
        expect(forgedLaunch.isError, JSON.stringify(forgedLaunch.content)).toBe(false);
        const forgedThreadId = (forgedLaunch.structuredContent as { threadId: ThreadId }).threadId;
        const forgedReqId = RuntimeRequestId.make("req:box:forged");
        yield* seedBoxQuestion(forgedThreadId, forgedReqId);

        yield* Ref.set(capturedHeaders, []);
        const forgedAnswerRes = yield* callLaptop(parentFull, "t3_pending_request", {
          environmentId: box.environmentId,
          action: "respond",
          threadId: forgedThreadId,
          requestId: forgedReqId,
          answers: { choice: "Alpha" },
        });
        expect((yield* Ref.get(capturedHeaders)).every((h) => h.delegatedChild === undefined)).toBe(
          true,
        );
        expect(forgedAnswerRes.isError).toBe(true);
        expect(failureOf(forgedAnswerRes).message).toBe(
          orchestratorMcpQuestionAnswerRefused({
            id: forgedThreadId,
            title: "Forged remote launch",
          }),
        );
        expect((yield* boxProjections.getRuntimeRequest(forgedThreadId, forgedReqId))?.status).toBe(
          "pending",
        );
        const forgedProjection = yield* boxProjections.getThreadProjection(forgedThreadId);
        expect(
          forgedProjection.messages.find((m) => m.id === `async-answer:${forgedReqId}`),
        ).toBeUndefined();

        // 5. Ordinary remote t3_thread_launch with clientRequestId matching RemoteDelegation's space stays
        // findable via t3_thread_list with the same clientRequestId and never collides with delegatedLaunch.
        const retryKey = `delegate:${parentFull}:collision-probe`;
        const launchRes = yield* callLaptop(parentFull, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Launch with delegate-like key",
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          clientRequestId: retryKey,
        });
        expect(launchRes.isError, JSON.stringify(launchRes.content)).toBe(false);
        const launchedId = (launchRes.structuredContent as { threadId: ThreadId }).threadId;

        const launchListRes = yield* callLaptop(parentFull, "t3_thread_list", {
          environmentId: box.environmentId,
          projectId: boxProject,
          clientRequestId: retryKey,
        });
        expect(launchListRes.isError, JSON.stringify(launchListRes.content)).toBe(false);
        const listedThreads = (
          launchListRes.structuredContent as { threads: ReadonlyArray<{ threadId: ThreadId }> }
        ).threads;
        expect(listedThreads.map((t) => t.threadId)).toEqual([launchedId]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
