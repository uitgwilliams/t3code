import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  TrimmedNonEmptyString,
  EventId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { type CapturedTurn, makeCapturingCodexAdapter } from "../testkit/CapturingCodexAdapter.ts";
import * as ProviderTurnStartServiceTestkit from "../testkit/ProviderTurnStartFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  type ScheduledTaskDepsOptions,
} from "../testkit/ScheduledTaskHarness.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as EnvironmentKeys from "./cloud/environmentKeys.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./cloud/serviceProtocol.ts";
import * as ServerConfig from "./config.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Keybindings from "./keybindings.ts";
import * as McpSessionRegistryTestkit from "./mcp/McpSessionRegistry.testkit.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as RuntimePolicy from "./orchestration-v2/RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import * as ScheduledTaskService from "./scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import { layerTestAnalytics } from "../testkit/AnalyticsFixtures.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerUnusedVcsProcess = Layer.succeed(
  VcsProcess.VcsProcess,
  VcsProcess.VcsProcess.of({
    run: (input) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: new Error("unexpected VCS process call in test"),
        }),
      ),
  }),
);

const layerGitVcsDriver = (overrides: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {}) =>
  Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.map(GitVcsDriver.GitVcsDriver, (base) =>
      GitVcsDriver.GitVcsDriver.of({
        ...base,
        ...overrides,
      }),
    ),
  ).pipe(
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(layerUnusedVcsProcess),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-startup-git-test-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      ),
    ),
  );

const layerStubVcsDriverRegistry = Layer.effect(
  VcsDriverRegistry.VcsDriverRegistry,
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriver;
    const handleFor = (cwd: string): VcsDriverRegistry.VcsDriverHandle => ({
      kind: "git",
      repository: {
        kind: "git",
        rootPath: TrimmedNonEmptyString.make(cwd),
        metadataPath: null,
        freshness: {
          observedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
          source: "live-local",
          expiresAt: Option.none(),
        },
      },
      driver,
    });
    return VcsDriverRegistry.VcsDriverRegistry.of({
      get: () => Effect.succeed(driver),
      detect: ({ cwd }) => Effect.succeed(handleFor(cwd)),
      resolve: ({ cwd }) => Effect.succeed(handleFor(cwd)),
    });
  }),
).pipe(
  Layer.provide(layerUnusedVcsProcess),
  Layer.provide(
    Layer.mergeAll(
      FileSystem.layerNoop({ realPath: Effect.succeed }),
      Path.layer,
      NodeCrypto.layer,
    ),
  ),
);

const remoteStatusDetails = (
  overrides: Partial<GitVcsDriver.GitRemoteStatusDetails> = {},
): GitVcsDriver.GitRemoteStatusDetails => ({
  isRepo: true,
  hasPrimaryRemote: true,
  defaultBranch: "main",
  isDefaultBranch: true,
  branch: "main",
  upstreamRef: "origin/main",
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  ...overrides,
});

const localStatusDetails = (
  overrides: Partial<GitVcsDriver.GitStatusDetails> = {},
): GitVcsDriver.GitStatusDetails => ({
  isRepo: true,
  hasOriginRemote: true,
  isDefaultBranch: true,
  branch: "main",
  upstreamRef: "origin/main",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  ...overrides,
});

const layerStartupDependencies = (options: {
  readonly cwd: string;
  readonly config?: Partial<ServerConfig.ServerConfig["Service"]>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly wrapProjectService?: (
    base: ProjectService.ProjectService["Service"],
  ) => Effect.Effect<ProjectService.ProjectService["Service"]>;
  readonly adapters?: Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0];
  readonly launchThread?: ThreadLaunch.ThreadLaunchService["Service"]["launch"];
  readonly launcherClient?: ServiceLauncherClient.ServiceLauncherClient["Service"];
}) => {
  const layerDatabase = Sqlite.layerMemory;
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      mode: "web" as const,
      cwd: options.cwd,
      host: "localhost",
      port: 3773,
      noBrowser: true,
      startupPresentation: "browser" as const,
      autoBootstrapProjectFromCwd: false,
      ...options.config,
    })),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(options.cwd, { prefix: "t3code-startup-test-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
  const layerSettings = ServerSettings.layerTest(options.settings);
  const layerPlatform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
      ),
    ),
  );
  const layerGit = layerGitVcsDriver(options.git);
  const layerWorkflow = GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(Layer.mergeAll(layerGit, layerStubVcsDriverRegistry, layerPlatform)),
  );
  const layerWorkspacePaths = Layer.succeed(
    WorkspacePaths.WorkspacePaths,
    WorkspacePaths.WorkspacePaths.of({
      normalizeWorkspaceRoot: (root) => Effect.succeed(root.replace(/\/$/, "")),
      resolveRelativePathWithinRoot: ({ workspaceRoot: root, relativePath }) =>
        Effect.succeed({ absolutePath: `${root}/${relativePath}`, relativePath }),
    }),
  );
  const layerProjectMetadata = Layer.mergeAll(
    Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        resolve: () => Effect.succeed(null),
      }),
    ),
    Layer.succeed(
      ProjectFaviconResolver.ProjectFaviconResolver,
      ProjectFaviconResolver.ProjectFaviconResolver.of({
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  );
  const layerCoreBase = Layer.mergeAll(
    RuntimeLayer.layerCore,
    RuntimeLayer.layerEventSink,
    EffectOutbox.layer,
    PreviewAgentActivity.layer,
    ThreadCommandExecutor.layer,
    WorktreeSetupTracker.layer,
    ProjectStore.layer,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectionStore.layer,
        ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? []),
        ProviderContinuationRequests.layer,
        McpProviderSessions.layer,
        McpSessionRegistryTestkit.layer,
        ProviderInstanceRegistry.layerEmpty,
        CommandOutputHub.layer.pipe(
          Layer.provide(Layer.merge(RuntimeLayer.layerEventSink, ProjectionStore.layer)),
        ),
        TextGeneration.layer.pipe(
          Layer.provide(
            Layer.merge(ProviderInstallationGate.layer, ProviderInstanceRegistry.layerEmpty),
          ),
        ),
        Layer.succeed(
          RuntimePolicy.RuntimePolicyV2,
          RuntimePolicy.RuntimePolicyV2.of({
            resolve: (input) =>
              Effect.succeed({
                runtimeMode: input.thread.runtimeMode,
                interactionMode: input.thread.interactionMode,
                cwd: input.thread.worktreePath ?? options.cwd,
              }),
          }),
        ),
        Layer.succeed(
          ThreadWorktreeRestore,
          ThreadWorktreeRestore.of({
            restore: () => Effect.void,
            restoreLeased: () => Effect.void,
            markSetupPending: () => Effect.void,
            pendingSetup: () => Effect.undefined,
            setupDone: () => Effect.void,
            runSetupOnce: (_worktreePath, setup) => setup,
          }),
        ),
        Layer.succeed(
          ProjectSetupScriptRunner.ProjectSetupScriptRunner,
          ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
            runForThread: () => Effect.succeed({ status: "no-script" }),
          }),
        ),
        CheckpointStore.layer.pipe(
          Layer.provide(Layer.merge(layerStubVcsDriverRegistry, layerUnusedVcsProcess)),
        ),
        ProviderTurnStartServiceTestkit.layer,
      ),
    ),
    Layer.provideMerge(
      Layer.effect(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
        SourceControlProviderRegistry.makeWithProviders([]),
      ).pipe(Layer.provide(Layer.merge(layerStubVcsDriverRegistry, TestSourceControlHost.layer()))),
    ),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerDatabase),
    Layer.provideMerge(layerPlatform),
  );

  const baseProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(ProjectEnrichmentService.layer),
    Layer.provide(layerWorkspacePaths),
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerCoreBase),
  );
  const layerProjectService = options.wrapProjectService
    ? Layer.effect(
        ProjectService.ProjectService,
        Effect.flatMap(ProjectService.ProjectService, options.wrapProjectService),
      ).pipe(Layer.provide(baseProjectService))
    : baseProjectService;

  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(layerCoreBase),
  );
  const layerServerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("startup-test-environment")),
      getDescriptor: Effect.succeed({
        environmentId: EnvironmentId.make("startup-test-environment"),
        label: "Test environment",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      }),
    }),
  );

  return Layer.mergeAll(
    layerCoreBase,
    layerProjectService,
    ManagedProjectFolders.layer.pipe(
      Layer.provide(Layer.mergeAll(layerProjectService, layerWorkflow, layerGit)),
      Layer.provide(layerCoreBase),
    ),
    layerAuth,
    layerServerEnvironment,
    ServerLifecycleEvents.layer,
    Layer.succeed(
      ScheduledTaskService.ScheduledTimers,
      ScheduledTaskService.ScheduledTimers.of({ stop: Effect.void }),
    ),
    layerGit,
    layerWorkflow,
    Keybindings.layer.pipe(Layer.provide(layerCoreBase)),
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      Layer.provide(layerCoreBase),
    ),
    Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())).pipe(
      Layer.provide(layerCoreBase),
    ),
    Layer.succeed(
      DirectEndpoints.DirectEndpoints,
      DirectEndpoints.DirectEndpoints.of({
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
    ),
    AgentAwarenessRelay.layer.pipe(
      Layer.provide(EnvironmentKeys.layer),
      Layer.provide(layerProjectService),
      Layer.provide(layerServerEnvironment),
      Layer.provide(layerAuth),
      Layer.provide(layerCoreBase),
    ),
    Layer.succeed(
      ThreadLaunch.ThreadLaunchService,
      ThreadLaunch.ThreadLaunchService.of({
        launch:
          options.launchThread ??
          ((input) =>
            Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId: input.projectId,
                instanceId: input.modelSelection.instanceId,
              }),
            )),
        checkWorktreeBase: () => Effect.void,
        isNonGitProject: () => Effect.succeed(false),
        childWorktreeRepositories: () => Effect.undefined,
        resolveClientWorkspaceStrategy: () => Effect.succeed({ type: "root" }),
        retryPreparation: () =>
          Effect.fail(
            new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
              projectId: ProjectId.make("bootstrap-project"),
              instanceId: ProviderInstanceId.make("codex"),
            }),
          ),
        prepareRun: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ServiceLauncherClient.ServiceLauncherClient,
      options.launcherClient ??
        ServiceLauncherClient.ServiceLauncherClient.of({
          managed: false,
          protocol: undefined,
          requestUpdate: () => Effect.succeed("unused"),
          prepareTrial: () => Effect.undefined,
        }),
    ),
    layerTestAnalytics,
    ExternalLauncher.layer.pipe(Layer.provide(layerCoreBase)),
    Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.make({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        serve: () => Effect.void,
      }),
    ),
  );
};

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "t3code-startup-bootstrap-",
    });
    const instanceId = ProviderInstanceId.make(
      scenario === "disabled-default" ? "custom" : "codex",
    );
    let bootstrappedProjectId: ProjectId | undefined;

    const dependencies = layerStartupDependencies({
      cwd: workspaceRoot,
      config: { autoBootstrapProjectFromCwd: true },
      settings: {
        defaultModelSelection:
          scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      },
      wrapProjectService: (base) =>
        Effect.succeed(
          ProjectService.ProjectService.of({
            ...base,
            bootstrap: (input) =>
              scenario === "project-failure"
                ? Effect.die("project bootstrap failed")
                : scenario === "project-refused"
                  ? Effect.fail(
                      new ProjectService.ProjectInvalidError({
                        projectId: input.projectId,
                        detail: "refused folder",
                      }),
                    )
                  : base.bootstrap(input).pipe(
                      Effect.tap(({ project }) =>
                        Effect.sync(() => {
                          bootstrappedProjectId = project.id;
                        }),
                      ),
                    ),
          }),
        ),
      launchThread: (input) => {
        assert.equal(input.modelSelection.instanceId, instanceId);
        return scenario === "launch-failure"
          ? Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: CommandId.make("bootstrap-command"),
                projectId: input.projectId,
                cause: "test launch failure",
              }),
            )
          : Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId: input.projectId,
                instanceId,
              }),
            );
      },
    });

    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      yield* startup.markHttpListening;
      const ready = yield* Effect.exit(startup.awaitCommandReady);
      assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
      const { events } = yield* lifecycleEvents.snapshot;
      const welcome = events.find((event) => event.type === "welcome");
      if (scenario === "project-failure") {
        assert.isUndefined(welcome);
      } else {
        assert.isDefined(welcome);
        if (welcome?.type === "welcome") {
          assert.equal(
            welcome.payload.bootstrapProjectId,
            scenario === "project-refused" ? undefined : bootstrappedProjectId,
          );
          assert.isUndefined(welcome.payload.bootstrapThreadId);
          // The web first-run gate needs this to open the Welcome page on a new install.
          assert.equal(
            welcome.payload.bootstrapProjectCreated,
            scenario === "project-refused" ? undefined : true,
          );
        }
      }
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions().pipe(Layer.provideMerge(dependencies)),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("starts only a card's unsent answer at startup with restart continuation off", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-card-answer-" });
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const adapter = {
      instanceId: modelSelection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("the effect worker stays parked"),
    } as ProviderAdapter.ProviderAdapter["Service"];

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const runs = (threadId: ThreadId) =>
        Effect.map(orchestrator.getThreadProjection(threadId), (projection) => projection.runs);
      const states = (threadId: ThreadId) =>
        Effect.map(runs(threadId), (all) =>
          all.map((run) => [
            run.userMessageId.replace(`${threadId}:`, ""),
            run.status,
            run.queueHeld === true,
          ]),
        );
      // The first message starts and the rest queue. No worker runs, so no provider sees any.
      const seed = (name: string, keys: ReadonlyArray<"active" | "answer" | "person">) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(name);
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: name,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          for (const [index, key] of keys.entries()) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${threadId}:${key}`),
              threadId,
              messageId: MessageId.make(`${threadId}:${key}`),
              text: key,
              attachments: [],
              modelSelection,
              dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
            });
          }
          const answer = (yield* runs(threadId)).find(
            (run) => run.userMessageId === `${threadId}:answer`,
          );
          if (answer === undefined) return threadId;
          const payload: OrchestrationV2Run = {
            ...answer,
            answersRuntimeRequestId: RuntimeRequestId.make(`${threadId}:card`),
          };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${threadId}:mark`),
                type: "run.updated",
                threadId,
                runId: answer.id,
                occurredAt: yield* DateTime.now,
                payload,
              },
            ],
          });
          return threadId;
        });
      const unsent = yield* seed("card-answer-unsent", ["answer", "person"]);
      const queued = yield* seed("card-answer-queued", ["active", "person", "answer"]);
      const other = yield* seed("no-card", ["active", "person"]);
      yield* TestClock.adjust("1 second");

      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
        yield* startup.awaitCommandReady;

        assert.sameDeepMembers(yield* states(unsent), [
          ["answer", "starting", false],
          ["person", "queued", true],
        ]);
        assert.sameDeepMembers(yield* states(queued), [
          ["active", "queued", true],
          ["person", "queued", true],
          ["answer", "starting", false],
        ]);
        assert.sameDeepMembers(yield* states(other), [
          ["active", "queued", true],
          ["person", "queued", true],
        ]);
        for (const threadId of [unsent, queued]) {
          const answer = (yield* runs(threadId)).find((run) => run.status === "starting");
          const effects = yield* outbox.listByCommandId(
            CommandId.make(`command:system:start-queued:${answer?.id}`),
          );
          assert.deepEqual(
            effects.map((effect) => [effect.request.type, effect.status]),
            [["provider-turn.start", "pending"]],
          );
        }
      }).pipe(Effect.provide(ServerRuntimeStartup.layerWithOptions()));
    }).pipe(
      Effect.provide(
        layerStartupDependencies({
          cwd,
          adapters: [adapter],
          settings: { continueThreadsAfterServerUpdate: false },
        }),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "starts recovered pull request wakes at startup while honoring holds and continuations",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-pr-wake-" });
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const adapter = {
        instanceId: modelSelection.instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("the effect worker stays parked"),
      } as ProviderAdapter.ProviderAdapter["Service"];
      const pr = { host: "github.com", repository: "example/project", number: 1 };

      const seedPrThread = (
        orchestrator: Orchestrator.OrchestratorV2["Service"],
        name: string,
        options: {
          readonly active?: boolean;
          readonly queuedPerson?: boolean;
          readonly queuedAgent?: boolean;
          readonly headSha?: string;
          readonly ended?: boolean;
        } = {},
      ) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(name);
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: name,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          if (options.active === true) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${threadId}:active`),
              threadId,
              messageId: MessageId.make(`${threadId}:active`),
              text: "active",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
          }
          const latestRunId =
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.id ?? null;
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}:watch`),
            threadId,
            ...pr,
            watching: true,
            expectedRunId: latestRunId,
            checksPending: true,
            link: { url: "https://github.com/example/project/pull/1", source: "agent" },
          });
          const activeWatch = (yield* orchestrator.getThreadProjection(threadId)).thread
            .pullRequests?.[0]?.watch;
          assert.isDefined(activeWatch);
          const headSha = options.headSha ?? "head-a";
          if (options.queuedPerson === true) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${threadId}:person`),
              threadId,
              messageId: MessageId.make(`${threadId}:person`),
              text: "person",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
            });
          }
          if (options.queuedAgent === true) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`${threadId}:agent`),
              threadId,
              messageId: MessageId.make(`${threadId}:agent`),
              text: "agent",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
            });
          }
          const wakeId = MessageId.make(`message:pr-watch:${name}:${headSha}`);
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`${threadId}:wake`),
            threadId,
            ...pr,
            startedAt: activeWatch!.startedAt,
            watch:
              options.ended === true
                ? null
                : { ...activeWatch!, headSha, checksPending: false, passed: true },
            ...(options.ended === true ? { endedWatch: { ...activeWatch!, headSha } } : {}),
            wake: {
              messageId: wakeId,
              text: `${headSha} passed`,
              notification: {
                source: { kind: "monitor" },
                summary: "Checks passed",
                outcome: "completed",
              },
            },
          });
          return { threadId, wakeId };
        });

      // Continuation off: unsent starting & queued wakes start; held/settled/archived/unwatched do not.
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const runsOf = (threadId: ThreadId) =>
          Effect.map(orchestrator.getThreadProjection(threadId), (p) =>
            p.runs.map((r) => [r.userMessageId, r.status, r.queueHeld === true]),
          );

        const unsent = yield* seedPrThread(orchestrator, "pr-unsent");
        const queued = yield* seedPrThread(orchestrator, "pr-queued", {
          active: true,
          queuedPerson: true,
          queuedAgent: true,
        });
        const alreadyHeld = yield* seedPrThread(orchestrator, "pr-held", { active: true });
        const heldWakeRun = (yield* orchestrator.getThreadProjection(
          alreadyHeld.threadId,
        )).runs.find((run) => run.userMessageId === alreadyHeld.wakeId)!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("pr-held:hold"),
              type: "run.updated",
              threadId: alreadyHeld.threadId,
              runId: heldWakeRun.id,
              occurredAt: yield* DateTime.now,
              payload: { ...heldWakeRun, queueHeld: true },
            },
          ],
        });
        const settled = yield* seedPrThread(orchestrator, "pr-settled", {
          active: true,
          ended: true,
        });
        const settledProjection = yield* orchestrator.getThreadProjection(settled.threadId);
        const settledActive = settledProjection.runs[0]!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("pr-settled:done"),
              type: "run.updated",
              threadId: settled.threadId,
              runId: settledActive.id,
              occurredAt: yield* DateTime.now,
              payload: { ...settledActive, status: "completed", completedAt: yield* DateTime.now },
            },
            {
              id: EventId.make("pr-settled:settle"),
              type: "thread.settled",
              threadId: settled.threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...settledProjection.thread,
                settledOverride: "settled",
                settledAt: yield* DateTime.now,
              },
            },
          ],
        });
        const archived = yield* seedPrThread(orchestrator, "pr-archived", {
          active: true,
          ended: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("pr-archived:archive"),
          threadId: archived.threadId,
        });
        const unwatched = yield* seedPrThread(orchestrator, "pr-unwatched", { active: true });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-unwatched:unwatch"),
          threadId: unwatched.threadId,
          ...pr,
          watching: false,
        });

        yield* TestClock.adjust("1 second");
        yield* Effect.gen(function* () {
          const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
          yield* startup.markHttpListening;
          yield* startup.awaitCommandReady;

          assert.sameDeepMembers(yield* runsOf(unsent.threadId), [
            [unsent.wakeId, "starting", false],
          ]);
          assert.sameDeepMembers(yield* runsOf(queued.threadId), [
            [`${queued.threadId}:active`, "queued", true],
            [`${queued.threadId}:person`, "queued", true],
            [`${queued.threadId}:agent`, "queued", true],
            [queued.wakeId, "starting", false],
          ]);
          assert.sameDeepMembers(yield* runsOf(alreadyHeld.threadId), [
            [`${alreadyHeld.threadId}:active`, "queued", true],
            [alreadyHeld.wakeId, "queued", true],
          ]);
          assert.sameDeepMembers(yield* runsOf(settled.threadId), [
            [`${settled.threadId}:active`, "completed", false],
            [settled.wakeId, "queued", true],
          ]);
          assert.sameDeepMembers(yield* runsOf(archived.threadId), [
            [`${archived.threadId}:active`, "queued", true],
            [archived.wakeId, "cancelled", false],
          ]);
          assert.sameDeepMembers(yield* runsOf(unwatched.threadId), [
            [`${unwatched.threadId}:active`, "queued", true],
            [unwatched.wakeId, "cancelled", false],
          ]);

          for (const { threadId } of [unsent, queued]) {
            const started = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "starting",
            );
            const effects = yield* outbox.listByCommandId(
              CommandId.make(`command:system:start-queued:${started?.id}`),
            );
            assert.deepEqual(
              effects.map((effect) => [effect.request.type, effect.status]),
              [["provider-turn.start", "pending"]],
            );
          }
          assert.deepEqual(
            yield* outbox.listByCommandId(
              CommandId.make(
                `command:system:start-queued:${(yield* orchestrator.getThreadProjection(unwatched.threadId)).runs.find((r) => r.userMessageId === unwatched.wakeId)?.id}`,
              ),
            ),
            [],
          );
        }).pipe(Effect.provide(ServerRuntimeStartup.layerWithOptions()));
      }).pipe(
        Effect.provide(
          layerStartupDependencies({
            cwd,
            adapters: [adapter],
            settings: { continueThreadsAfterServerUpdate: false },
          }),
        ),
        Effect.provideService(ServerActivation, Effect.never),
      );

      // Continuation on: a pending restart continuation runs before a queued PR wake starts.
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const withContinuation = yield* seedPrThread(orchestrator, "pr-wait-cont", {
          active: true,
        });
        const activeRun = (yield* orchestrator.getThreadProjection(
          withContinuation.threadId,
        )).runs.find((r) => r.userMessageId === `${withContinuation.threadId}:active`)!;
        yield* outbox.enqueue([
          {
            id: `effect:restart-continuation:${activeRun.id}`,
            commandId: CommandId.make("command:restart-prepare:test"),
            threadId: withContinuation.threadId,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: activeRun.id,
              processLossCount: 0,
            },
          },
        ]);
        yield* TestClock.adjust("1 second");
        yield* Effect.gen(function* () {
          const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
          yield* startup.markHttpListening;
          yield* startup.awaitCommandReady;
          const runs = (yield* orchestrator.getThreadProjection(withContinuation.threadId)).runs;
          const wakeRun = runs.find((r) => r.userMessageId === withContinuation.wakeId);
          assert.deepEqual([wakeRun?.status, wakeRun?.queueHeld === true], ["queued", false]);
        }).pipe(Effect.provide(ServerRuntimeStartup.layerWithOptions()));
      }).pipe(
        Effect.provide(
          layerStartupDependencies({
            cwd,
            adapters: [adapter],
            settings: { continueThreadsAfterServerUpdate: true },
          }),
        ),
        Effect.provideService(ServerActivation, Effect.never),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "starts delayed card answers and PR wakes after a skipped continuation through startup and worker",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-skipped-cont-" });
      const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const altModel = { instanceId: ProviderInstanceId.make("codex_alt"), model: "gpt-5.5" };
      const makeStubAdapter = (instanceId: ProviderInstanceId) =>
        ({
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: () => Effect.never,
        }) as ProviderAdapter.ProviderAdapter["Service"];
      const pr = { host: "github.com", repository: "example/project", number: 1 };
      const activation = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const runsOf = (threadId: ThreadId) =>
          Effect.map(orchestrator.getThreadProjection(threadId), (p) =>
            p.runs.map((r) => [r.userMessageId, r.status, r.queueHeld === true]),
          );

        const seedThread = (
          name: string,
          options: {
            readonly codexLimited?: boolean;
            readonly person?: boolean;
            readonly agent?: boolean;
            readonly cardAnswer?: "codex" | "alt";
            readonly prWake?: "unheld" | "held";
            readonly pendingContinuation?: boolean;
          },
        ) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(name);
            const activeModel = options.codexLimited === true ? altModel : codexModel;
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${threadId}:create`),
              threadId,
              projectId: ProjectId.make(`${threadId}:project`),
              title: name,
              modelSelection: codexModel,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            if (options.codexLimited === true) {
              // Seed an earlier usage-limited codex run so a card answer pinned to codex stays waiting while altModel can run.
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`${threadId}:limited`),
                threadId,
                messageId: MessageId.make(`${threadId}:limited`),
                text: "limited",
                attachments: [],
                modelSelection: codexModel,
                dispatchMode: { type: "start_immediately" },
              });
              const limitedRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
              const now = yield* DateTime.now;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make(`${threadId}:limited-err`),
                    type: "turn-item.updated",
                    threadId,
                    runId: limitedRun.id,
                    providerInstanceId: codexModel.instanceId,
                    occurredAt: now,
                    payload: {
                      id: EventId.make(`${threadId}:limited-err-item`) as never,
                      threadId,
                      runId: limitedRun.id,
                      nodeId: limitedRun.rootNodeId,
                      providerThreadId: limitedRun.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 2,
                      type: "error",
                      status: "failed",
                      title: "Usage limit",
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      failure: {
                        class: "usage_limit",
                        code: "usage_limit",
                        message: "Usage limit reached",
                        retryable: true,
                        resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
                      },
                    },
                  },
                  {
                    id: EventId.make(`${threadId}:limited-failed`),
                    type: "run.updated",
                    threadId,
                    runId: limitedRun.id,
                    providerInstanceId: codexModel.instanceId,
                    occurredAt: now,
                    payload: {
                      ...limitedRun,
                      status: "failed",
                      startedAt: now,
                      completedAt: now,
                    },
                  },
                ],
              });
              yield* orchestrator.dispatch({
                type: "thread.model-selection.set",
                commandId: CommandId.make(`${threadId}:set-alt`),
                threadId,
                modelSelection: altModel,
              });
            }
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${threadId}:active`),
              threadId,
              messageId: MessageId.make(`${threadId}:active`),
              text: "active",
              attachments: [],
              modelSelection: activeModel,
              dispatchMode: { type: "start_immediately" },
            });
            const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.userMessageId === `${threadId}:active`,
            )!;
            if (options.person === true) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`${threadId}:person`),
                threadId,
                messageId: MessageId.make(`${threadId}:person`),
                text: "person",
                attachments: [],
                modelSelection: activeModel,
                dispatchMode: { type: "queue_after_active" },
              });
            }
            if (options.agent === true) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make(`${threadId}:agent`),
                threadId,
                messageId: MessageId.make(`${threadId}:agent`),
                text: "agent",
                attachments: [],
                modelSelection: activeModel,
                dispatchMode: { type: "queue_after_active" },
              });
            }
            if (options.cardAnswer !== undefined) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`${threadId}:answer`),
                threadId,
                messageId: MessageId.make(`${threadId}:answer`),
                text: "answer",
                attachments: [],
                modelSelection: options.cardAnswer === "codex" ? codexModel : altModel,
                dispatchMode: { type: "queue_after_active" },
              });
              const answerRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (run) => run.userMessageId === `${threadId}:answer`,
              )!;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make(`${threadId}:mark-answer`),
                    type: "run.updated",
                    threadId,
                    runId: answerRun.id,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...answerRun,
                      answersRuntimeRequestId: RuntimeRequestId.make(`${threadId}:card`),
                    },
                  },
                ],
              });
              // Make the card answer strictly older than any PR wake queued after it across lanes.
              yield* TestClock.adjust("1 second");
            }
            let wakeId: MessageId | undefined;
            if (options.prWake !== undefined) {
              yield* orchestrator.dispatch({
                type: "thread.pull-request.watch",
                commandId: CommandId.make(`${threadId}:watch`),
                threadId,
                ...pr,
                watching: true,
                expectedRunId: activeRun.id,
                checksPending: true,
                link: { url: "https://github.com/example/project/pull/1", source: "agent" },
              });
              const activeWatch = (yield* orchestrator.getThreadProjection(threadId)).thread
                .pullRequests?.[0]?.watch;
              assert.isDefined(activeWatch);
              wakeId = MessageId.make(`message:pr-watch:${name}:head-a`);
              yield* orchestrator.dispatch({
                type: "thread.pull-request-watch.sync",
                commandId: CommandId.make(`${threadId}:wake`),
                threadId,
                ...pr,
                startedAt: activeWatch!.startedAt,
                watch: { ...activeWatch!, headSha: "head-a", checksPending: false, passed: true },
                wake: {
                  messageId: wakeId,
                  text: "head-a passed",
                  notification: {
                    source: { kind: "monitor" },
                    summary: "Checks passed",
                    outcome: "completed",
                  },
                },
              });
              if (options.prWake === "held") {
                const wakeRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                  (run) => run.userMessageId === wakeId,
                )!;
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`${threadId}:hold-wake`),
                      type: "run.updated",
                      threadId,
                      runId: wakeRun.id,
                      occurredAt: yield* DateTime.now,
                      payload: { ...wakeRun, queueHeld: true },
                    },
                  ],
                });
              }
            }
            let continuationEffectId: string | undefined;
            if (options.pendingContinuation !== false) {
              continuationEffectId = `effect:restart-continuation:${activeRun.id}`;
              yield* outbox.enqueue([
                {
                  id: continuationEffectId,
                  commandId: CommandId.make(`command:restart-prepare:${name}`),
                  threadId,
                  request: {
                    type: "provider-runtime.continue",
                    sourceRunId: activeRun.id,
                    processLossCount: 0,
                  },
                },
              ]);
            }
            return { threadId, continuationEffectId, wakeId };
          });

        // P-2: card answer delayed by pending continuation starts once worker skips the continuation.
        const card = yield* seedThread("cont-skip-card", {
          person: true,
          agent: true,
          cardAnswer: "codex",
        });
        // P-1 + P-2: unheld PR wake behind an older unheld card answer (blocked on limited codex) starts once worker skips continuation.
        const prBehindCard = yield* seedThread("cont-skip-pr-behind-card", {
          codexLimited: true,
          person: true,
          cardAnswer: "codex",
          prWake: "unheld",
        });
        // P-1 at startup directly (no continuation): PR wake behind limited card answer starts at startup.
        const startupPrBehindCard = yield* seedThread("startup-pr-behind-card", {
          codexLimited: true,
          cardAnswer: "codex",
          prWake: "unheld",
          pendingContinuation: false,
        });
        // Near-miss control: held person, held agent, already-held PR wake stay held after skipped continuation.
        const heldOnly = yield* seedThread("cont-skip-held-only", {
          person: true,
          agent: true,
          prWake: "held",
        });

        yield* TestClock.adjust("1 second");
        yield* Effect.gen(function* () {
          const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
          yield* startup.markHttpListening;
          yield* startup.awaitCommandReady;

          // At startup without a pending continuation, PR wake behind the limited card answer already starts.
          assert.sameDeepMembers(yield* runsOf(startupPrBehindCard.threadId), [
            [`${startupPrBehindCard.threadId}:limited`, "failed", false],
            [`${startupPrBehindCard.threadId}:active`, "queued", true],
            [`${startupPrBehindCard.threadId}:answer`, "queued", false],
            [startupPrBehindCard.wakeId!, "starting", false],
          ]);

          // Before the worker executes the pending continuations, startup defers both card answers and PR wakes.
          assert.sameDeepMembers(yield* runsOf(card.threadId), [
            [`${card.threadId}:active`, "queued", true],
            [`${card.threadId}:person`, "queued", true],
            [`${card.threadId}:agent`, "queued", true],
            [`${card.threadId}:answer`, "queued", false],
          ]);
          assert.sameDeepMembers(yield* runsOf(prBehindCard.threadId), [
            [`${prBehindCard.threadId}:limited`, "failed", false],
            [`${prBehindCard.threadId}:active`, "queued", true],
            [`${prBehindCard.threadId}:person`, "queued", true],
            [`${prBehindCard.threadId}:answer`, "queued", false],
            [prBehindCard.wakeId!, "queued", false],
          ]);

          // Activate the real EffectWorker; all three continuations skip because the setting is off.
          yield* Deferred.succeed(activation, undefined);
          for (const seeded of [card, prBehindCard, heldOnly]) {
            yield* outbox.awaitSettled(seeded.continuationEffectId!);
          }

          // Card answer starts with held messages preserved; PR wake starts behind the limited card answer.
          assert.sameDeepMembers(yield* runsOf(card.threadId), [
            [`${card.threadId}:active`, "queued", true],
            [`${card.threadId}:person`, "queued", true],
            [`${card.threadId}:agent`, "queued", true],
            [`${card.threadId}:answer`, "starting", false],
          ]);
          assert.sameDeepMembers(yield* runsOf(prBehindCard.threadId), [
            [`${prBehindCard.threadId}:limited`, "failed", false],
            [`${prBehindCard.threadId}:active`, "queued", true],
            [`${prBehindCard.threadId}:person`, "queued", true],
            [`${prBehindCard.threadId}:answer`, "queued", false],
            [prBehindCard.wakeId!, "starting", false],
          ]);
          // Near-miss control: held-only thread starts nothing.
          assert.sameDeepMembers(yield* runsOf(heldOnly.threadId), [
            [`${heldOnly.threadId}:active`, "queued", true],
            [`${heldOnly.threadId}:person`, "queued", true],
            [`${heldOnly.threadId}:agent`, "queued", true],
            [heldOnly.wakeId!, "queued", true],
          ]);

          for (const threadId of [
            card.threadId,
            prBehindCard.threadId,
            startupPrBehindCard.threadId,
          ]) {
            const started = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "starting",
            );
            const effects = yield* outbox.listByCommandId(
              CommandId.make(`command:system:start-queued:${started?.id}`),
            );
            assert.deepEqual(
              effects.map((effect) => effect.request.type),
              ["provider-turn.start"],
            );
          }
        }).pipe(Effect.provide(ServerRuntimeStartup.layerWithOptions()));
      }).pipe(
        Effect.provide(
          layerStartupDependencies({
            cwd,
            adapters: [
              makeStubAdapter(codexModel.instanceId),
              makeStubAdapter(altModel.instanceId),
            ],
            settings: { continueThreadsAfterServerUpdate: false },
          }),
        ),
        Effect.provideService(ServerActivation, Deferred.await(activation)),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("parks automatic pull until activation without delaying command readiness", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-auto-pull-project-" });
    const activation = yield* Deferred.make<void>();
    const prepared = yield* Deferred.make<void>();
    const commitTrial = yield* Deferred.make<void>();
    const statusCalled = yield* Deferred.make<{
      readonly root: string;
      readonly activatedWhenCalled: boolean;
    }>();
    const statusInterrupted = yield* Deferred.make<void>();
    const projectId = ProjectId.make("auto-pull-project");

    const dependencies = layerStartupDependencies({
      cwd,
      config: { mode: "desktop" },
      settings: { defaultAutoPull: true },
      git: {
        statusDetailsRemote: (root) =>
          Effect.gen(function* () {
            const activatedWhenCalled = yield* Deferred.isDone(activation);
            yield* Deferred.succeed(statusCalled, { root, activatedWhenCalled });
            return yield* Effect.never;
          }).pipe(Effect.onInterrupt(() => Deferred.succeed(statusInterrupted, undefined))),
      },
      wrapProjectService: (base) =>
        base
          .create({
            commandId: CommandId.make("seed-auto-pull-project"),
            projectId,
            title: "Auto pull project",
            workspaceRoot: cwd,
          })
          .pipe(Effect.orDie, Effect.as(base)),
      launcherClient: ServiceLauncherClient.ServiceLauncherClient.of({
        managed: true,
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        requestUpdate: () => Effect.succeed("unused"),
        prepareTrial: () =>
          Deferred.succeed(prepared, undefined).pipe(
            Effect.andThen(Deferred.await(commitTrial)),
            Effect.as(undefined),
          ),
      }),
    });

    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;

      yield* Effect.raceFirst(Deferred.await(prepared), Deferred.await(statusCalled));
      assert.isFalse(yield* Deferred.isDone(activation));
      assert.isFalse(yield* Deferred.isDone(statusCalled));
      assert.isTrue(yield* Deferred.isDone(prepared));

      yield* Deferred.succeed(commitTrial, undefined);
      yield* Deferred.await(activation);
      const call = yield* Deferred.await(statusCalled);
      assert.strictEqual(call.root, cwd);
      assert.isTrue(call.activatedWhenCalled);
      yield* startup.awaitCommandReady;
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions({
          activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
        }).pipe(Layer.provide(dependencies)),
      ),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
    );
    assert.isTrue(yield* Deferred.isDone(statusInterrupted));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("queues commands until startup signals readiness", () =>
  Effect.gen(function* () {
    const gate = yield* ServerRuntimeStartup.makeCommandGate;
    const count = yield* Ref.make(0);
    const queued = yield* gate
      .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
      .pipe(Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(count), 0);
    yield* gate.signalCommandReady;
    assert.equal(yield* Fiber.join(queued), 1);
  }),
);

it.effect("automatic pull backs off failing checkouts and paces slow ones", () =>
  Effect.gen(function* () {
    const attempts: string[] = [];
    let slowFails = true;
    let bigScan = Duration.seconds(20);
    const git = layerGitVcsDriver({
      statusDetailsRemote: (cwd: string) =>
        Effect.suspend(() => {
          attempts.push(cwd);
          if (cwd === "/big") {
            return TestClock.adjust(bigScan).pipe(
              Effect.as(
                remoteStatusDetails({
                  isDefaultBranch: false,
                  branch: "feature",
                  upstreamRef: "origin/feature",
                }),
              ),
            );
          }
          return cwd === "/slow" && slowFails
            ? Effect.fail(
                new GitCommandError({
                  operation: "statusDetailsRemote",
                  command: "git status",
                  cwd,
                  detail: "Git command timed out.",
                }),
              )
            : Effect.succeed(remoteStatusDetails());
        }),
    });
    const workflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide([
        git,
        layerStubVcsDriverRegistry,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const projects = ["/slow", "/fast"].map((workspaceRoot) => ({
      id: ProjectId.make(workspaceRoot),
      workspaceRoot,
    }));
    const pacing: ServerRuntimeStartup.AutoPullPacing = {
      interval: Duration.seconds(30),
      roots: new Map(),
    };
    const pass = ServerRuntimeStartup.autoPullProjects(
      projects,
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));
    const passAfter = (seconds: number) =>
      Effect.gen(function* () {
        attempts.length = 0;
        yield* TestClock.adjust(Duration.seconds(seconds));
        yield* pass;
        return [...attempts].sort();
      });

    yield* pass;
    // Failures wait 30 s, 60 s, 120 s, ... before the next try; healthy roots keep every pass.
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast"]);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);
    assert.deepStrictEqual(yield* passAfter(60), ["/fast"]);
    slowFails = false;
    assert.deepStrictEqual(yield* passAfter(60), ["/fast", "/slow"]);
    assert.strictEqual(pacing.roots.get("/slow")?.consecutiveFailures, 0);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);

    // A scan that succeeds but takes 20 s waits 4x its duration (80 s) before the next one.
    const projectsBig = [{ id: ProjectId.make("/big"), workspaceRoot: "/big" }];
    const bigPass = ServerRuntimeStartup.autoPullProjects(
      projectsBig,
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));
    const bigPassAfter = (seconds: number) =>
      Effect.gen(function* () {
        attempts.length = 0;
        yield* TestClock.adjust(Duration.seconds(seconds));
        yield* bigPass;
        return attempts.length;
      });
    yield* bigPass;
    bigScan = Duration.zero;
    assert.strictEqual(yield* bigPassAfter(30), 0);
    assert.strictEqual(yield* bigPassAfter(30), 0);
    assert.strictEqual(yield* bigPassAfter(30), 1);
    // Once the scan is fast again, it runs on every pass.
    assert.strictEqual(yield* bigPassAfter(30), 1);
  }),
);

it.effect("automatic pull backs off a project folder that is gone or not a repository", () =>
  Effect.gen(function* () {
    const attempts: string[] = [];
    // What the Git driver returns when the project folder was deleted: a success, not a failure.
    const git = layerGitVcsDriver({
      statusDetailsRemote: (cwd: string) =>
        Effect.sync(() => {
          attempts.push(cwd);
          return remoteStatusDetails({
            isRepo: false,
            hasPrimaryRemote: false,
            defaultBranch: null,
            isDefaultBranch: false,
            branch: null,
            upstreamRef: null,
            hasUpstream: false,
          });
        }),
    });
    const workflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide([
        git,
        layerStubVcsDriverRegistry,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const pacing: ServerRuntimeStartup.AutoPullPacing = {
      interval: Duration.seconds(30),
      roots: new Map(),
    };
    const pass = ServerRuntimeStartup.autoPullProjects(
      [{ id: ProjectId.make("/gone"), workspaceRoot: "/gone" }],
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));

    yield* pass;
    for (let i = 0; i < 5; i++) {
      yield* TestClock.adjust(Duration.seconds(30));
      yield* pass;
    }
    // Six passes over three minutes: a missing folder must not spawn Git on every one of them.
    assert.isBelow(attempts.length, 6);
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const workingTreeReads: string[] = [];
    const remoteFacts = (cwd: string) =>
      remoteStatusDetails({
        branch: cwd === "/feature" ? "feature" : "main",
        isDefaultBranch: cwd !== "/feature",
        aheadCount: cwd === "/ahead" ? 1 : 0,
        behindCount: cwd === "/current" ? 0 : 1,
      });
    const git = layerGitVcsDriver({
      statusDetailsRemote: (cwd: string) =>
        Effect.gen(function* () {
          // Ahead/behind must come from the fetch this pass waits for, not old references.
          assert.isTrue(yield* GitVcsDriver.AwaitStatusFetch);
          return remoteFacts(cwd);
        }),
      // The working-tree scan is the expensive part, so only a behind checkout may pay for it.
      statusDetailsLocal: (cwd: string) =>
        Effect.sync(() => {
          workingTreeReads.push(cwd);
          const remote = remoteFacts(cwd);
          return localStatusDetails({
            branch: cwd === "/switched" ? "feature" : remote.branch,
            isDefaultBranch: cwd === "/switched" ? false : remote.isDefaultBranch,
            aheadCount: remote.aheadCount,
            behindCount: remote.behindCount,
            hasWorkingTreeChanges: cwd === "/dirty",
          });
        }),
      pullCurrentBranch: (cwd) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
        }),
    });
    const workflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide([
        git,
        layerStubVcsDriverRegistry,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const project = (workspaceRoot: string) => ({
      id: ProjectId.make(workspaceRoot),
      workspaceRoot,
    });
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/switched"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/switched": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provide([git, workflow]));

    assert.deepStrictEqual(pulled, ["/clean"]);
    // Roots are checked concurrently, so the read order is not fixed.
    assert.deepStrictEqual(workingTreeReads.toSorted(), ["/clean", "/dirty", "/switched"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provide([git, workflow]));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);

const decodeUpsertInput = Schema.decodeEffect(ScheduledTaskUpsertInput);
const shutdownThreadId = ThreadId.make("shutdown-steer");
const shutdownModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const scheduledPrompt = "Update the notes.";

/** Watches the real effect worker and the real timers of one server through its shutdown. */
const makeWorkerProbe = Effect.gen(function* () {
  const waiting = yield* Ref.make(0);
  const alive = yield* Deferred.make<void>();
  const armed = yield* Ref.make(false);
  const stopping = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const aliveAfterTimersStopped = yield* Ref.make<boolean | null>(null);
  return {
    alive,
    armed,
    stopping,
    release,
    aliveAfterTimersStopped,
    /** Worker loops still waiting for work; zero once the worker has ended. */
    waiting,
    wrapWorker: (
      real: EffectWorker.OrchestrationEffectWorkerV2["Service"],
    ): EffectWorker.OrchestrationEffectWorkerV2["Service"] => ({
      ...real,
      awaitWork: (lane) =>
        Effect.acquireUseRelease(
          Ref.update(waiting, (count) => count + 1),
          () => Deferred.succeed(alive, undefined).pipe(Effect.andThen(real.awaitWork(lane))),
          () =>
            Effect.gen(function* () {
              // Once armed, the worker takes as long to stop as the test wants.
              if (yield* Ref.get(armed)) {
                yield* Deferred.succeed(stopping, undefined);
                yield* Deferred.await(release);
              }
              yield* Ref.update(waiting, (count) => count - 1);
            }),
        ),
    }),
    wrapTimers: (
      real: ScheduledTaskService.ScheduledTimers["Service"],
    ): ScheduledTaskService.ScheduledTimers["Service"] => ({
      stop: real.stop.pipe(
        Effect.andThen(Deferred.isDone(stopping)),
        Effect.flatMap((stopped) => Ref.set(aliveAfterTimersStopped, !stopped)),
      ),
    }),
  };
});

interface ScheduledServerOptions extends Pick<
  ScheduledTaskDepsOptions,
  "decorateThreadManagement" | "wrapProjectionStore"
> {
  readonly probe?: Effect.Success<typeof makeWorkerProbe>;
  /** Replaces the step that follows the worker's start; startup is then not awaited. */
  readonly startRelay?: Effect.Effect<void>;
}

/** One server process on `sql`: the scheduler, orchestrator and sessions, plus the real startup. */
const startScheduledServer = (
  sql: SqlClient.SqlClient,
  cwd: string,
  { probe, startRelay, ...harness }: ScheduledServerOptions = {},
) =>
  Effect.gen(function* () {
    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const sessionClosed = yield* Deferred.make<void>();
    const base = makeCapturingCodexAdapter(turns, {
      response: "done",
      modelSelection: shutdownModel,
      holdTurn: Effect.never,
    });
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      ...base,
      openSession: (input) =>
        Effect.addFinalizer(() => Deferred.succeed(sessionClosed, undefined)).pipe(
          Effect.andThen(base.openSession(input)),
        ),
    };
    const servicesScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(servicesScope, Exit.void));
    const startupScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(startupScope, Exit.void));
    const dependencies = yield* Layer.buildWithScope(
      Layer.fresh(layerStartupDependencies({ cwd })),
      servicesScope,
    );
    const services = yield* Layer.buildWithScope(
      Layer.fresh(makeScheduledTaskServiceLayer({ sql, adapters: [adapter], ...harness })),
      servicesScope,
    );
    let context = Context.merge(dependencies, services);
    if (probe !== undefined) {
      context = context.pipe(
        Context.add(
          EffectWorker.OrchestrationEffectWorkerV2,
          probe.wrapWorker(Context.get(context, EffectWorker.OrchestrationEffectWorkerV2)),
        ),
        Context.add(
          ScheduledTaskService.ScheduledTimers,
          probe.wrapTimers(Context.get(context, ScheduledTaskService.ScheduledTimers)),
        ),
      );
    }
    if (startRelay !== undefined) {
      context = Context.add(context, AgentAwarenessRelay.AgentAwarenessRelay, {
        ...Context.get(context, AgentAwarenessRelay.AgentAwarenessRelay),
        start: () => startRelay,
      });
    }
    const startup = yield* Layer.buildWithScope(
      Layer.fresh(ServerRuntimeStartup.layerWithOptions()),
      startupScope,
    ).pipe(Effect.provide(context));
    const service = Context.get(startup, ServerRuntimeStartup.ServerRuntimeStartup);
    yield* service.markHttpListening;
    if (startRelay === undefined) yield* service.awaitCommandReady;
    return {
      context,
      awaitCommandReady: service.awaitCommandReady,
      turns,
      sessionClosed,
      /** The startup's own finalizer, with the scheduler and sessions still up. */
      runShutdownHook: Scope.close(startupScope, Exit.void),
      exit: Scope.close(servicesScope, Exit.void),
    };
  });

/** A turn running on the thread, and a one-time task due in a minute that joins it. */
const seedRunningTurnAndTask = Effect.fn("seedRunningTurnAndTask")(function* (cwd: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projectId = ProjectId.make("shutdown-project");
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("shutdown:create"),
    threadId: shutdownThreadId,
    projectId,
    title: "Shutdown",
    modelSelection: shutdownModel,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("shutdown:active"),
    threadId: shutdownThreadId,
    messageId: MessageId.make("shutdown:active"),
    text: "active",
    attachments: [],
    modelSelection: shutdownModel,
    dispatchMode: { type: "start_immediately" },
  });
  const turnRunning = orchestrator
    .getThreadProjection(shutdownThreadId)
    .pipe(
      Effect.map(
        ({ runs, providerTurns }) =>
          runs[0]?.status === "running" && providerTurns[0]?.status === "running",
      ),
    );
  yield* TestClock.adjust("1 second").pipe(
    Effect.andThen(turnRunning),
    Effect.repeat({ until: (running) => running, times: 30 }),
    Effect.tap((running) => Effect.sync(() => assert.isTrue(running))),
  );
  const service = yield* ScheduledTaskService.ScheduledTaskService;
  const now = yield* DateTime.now;
  yield* service.upsert(
    yield* decodeUpsertInput({
      title: "Nightly notes",
      prompt: scheduledPrompt,
      enabled: true,
      schedule: { type: "once", runAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })) },
      projectId,
      threadId: shutdownThreadId,
      sendMode: "auto",
      workspaceStrategy: { type: "root" },
      modelSelection: shutdownModel,
      runtimeMode: "full-access",
      interactionMode: "default",
    }),
  );
});

const readScheduledRow = (sql: SqlClient.SqlClient) =>
  sql<{ readonly status: string; readonly runCount: number; readonly error: string | null }>`
    SELECT last_run_status AS "status", run_count AS "runCount", last_run_error AS "error"
    FROM scheduled_tasks
  `.pipe(Effect.map((rows) => rows[0]));

const scheduledMessages = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { messages } = yield* orchestrator.getThreadProjection(shutdownThreadId);
  return messages.filter((message) => message.text === scheduledPrompt).length;
});

const withShutdownFixture = <A, E>(
  test: (sql: SqlClient.SqlClient, cwd: string) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T08:00:00.000Z"));
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-shutdown-hook-" });
    yield* test(yield* SqlClient.SqlClient, cwd);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Sqlite.layerMemory]));

it.effect("the shutdown hook leaves a one-time steer it cuts off to run once after restart", () =>
  withShutdownFixture((sql, cwd) =>
    Effect.gen(function* () {
      const armed = yield* Ref.make(false);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const server = yield* startScheduledServer(sql, cwd, {
        // The orchestrator reads this just before it looks the provider session up.
        wrapProjectionStore: (store) => ({
          ...store,
          hasRunInterruptRequest: (threadId, runId) =>
            Ref.get(armed).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(reached, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                    )
                  : Effect.void,
              ),
              Effect.andThen(store.hasRunInterruptRequest(threadId, runId)),
            ),
        }),
      });
      yield* seedRunningTurnAndTask(cwd).pipe(Effect.provide(server.context));
      yield* Ref.set(armed, true);
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(reached);
      yield* Deferred.await(server.sessionClosed).pipe(
        Effect.andThen(Deferred.succeed(release, undefined)),
        Effect.forkScoped,
      );
      yield* server.runShutdownHook;
      yield* TestClock.adjust("6 seconds");
      assert.deepInclude(yield* readScheduledRow(sql), { status: "running", runCount: 0 });
      yield* server.exit;
      assert.deepInclude(yield* readScheduledRow(sql), { status: "running", runCount: 0 });

      const next = yield* startScheduledServer(sql, cwd);
      yield* TestClock.adjust("6 seconds");
      yield* TestClock.adjust("6 seconds");
      assert.deepInclude(yield* readScheduledRow(sql), { status: "succeeded", runCount: 1 });
      assert.equal(yield* scheduledMessages.pipe(Effect.provide(next.context)), 1);
    }),
  ),
);

it.effect("the shutdown hook leaves a prompt accepted just before it as sent", () =>
  withShutdownFixture((sql, cwd) =>
    Effect.gen(function* () {
      const accepted = yield* Deferred.make<void>();
      const server = yield* startScheduledServer(sql, cwd, {
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (input) =>
            real.sendToThread(input).pipe(
              Effect.tap(() => Deferred.succeed(accepted, undefined)),
              Effect.andThen(Effect.never),
            ),
        }),
      });
      yield* seedRunningTurnAndTask(cwd).pipe(Effect.provide(server.context));
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(accepted);
      yield* server.runShutdownHook;
      yield* server.exit;

      const next = yield* startScheduledServer(sql, cwd);
      yield* TestClock.adjust("6 seconds");
      yield* TestClock.adjust("6 seconds");
      assert.equal(yield* scheduledMessages.pipe(Effect.provide(next.context)), 1);
      assert.notEqual((yield* readScheduledRow(sql))?.status, "running");
    }),
  ),
);

it.effect("the shutdown hook closes sessions 2 seconds after a timed run ignores it", () =>
  withShutdownFixture((sql, cwd) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const server = yield* startScheduledServer(sql, cwd, {
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: () =>
            Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Effect.die("released")),
              Effect.uninterruptible,
            ),
        }),
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      yield* seedRunningTurnAndTask(cwd).pipe(Effect.provide(server.context));
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(reached);
      const hook = yield* Effect.forkScoped(server.runShutdownHook);
      yield* TestClock.adjust("1900 millis");
      assert.isFalse(yield* Deferred.isDone(server.sessionClosed));
      yield* TestClock.adjust("100 millis");
      yield* Fiber.join(hook);
      assert.isTrue(yield* Deferred.isDone(server.sessionClosed));
      assert.deepInclude(yield* readScheduledRow(sql), { status: "running", runCount: 0 });
    }),
  ),
);

it.effect("a one-time task due while the effect worker stops runs once after restart", () =>
  withShutdownFixture((sql, cwd) =>
    Effect.gen(function* () {
      const probe = yield* makeWorkerProbe;
      const server = yield* startScheduledServer(sql, cwd, { probe });
      yield* seedRunningTurnAndTask(cwd).pipe(Effect.provide(server.context));
      yield* Deferred.await(probe.alive);
      yield* Ref.set(probe.armed, true);
      const hook = yield* Effect.forkScoped(server.runShutdownHook);
      // Registered last, so a failed assertion frees the worker before the hook is joined.
      yield* Effect.addFinalizer(() => Deferred.succeed(probe.release, undefined));
      yield* Deferred.await(probe.stopping);
      yield* TestClock.adjust("66 seconds");
      assert.deepInclude(yield* readScheduledRow(sql), { status: "never", runCount: 0 });
      assert.isTrue(yield* Ref.get(probe.aliveAfterTimersStopped));
      yield* Deferred.succeed(probe.release, undefined);
      yield* Fiber.join(hook);
      assert.equal(yield* Ref.get(probe.waiting), 0);
      yield* server.exit;

      const next = yield* startScheduledServer(sql, cwd);
      yield* TestClock.adjust("6 seconds");
      yield* TestClock.adjust("6 seconds");
      assert.deepInclude(yield* readScheduledRow(sql), { status: "succeeded", runCount: 1 });
      assert.equal(yield* scheduledMessages.pipe(Effect.provide(next.context)), 1);
    }),
  ),
);

it.effect("a startup interrupted after the effect worker starts stops timed runs, then it", () =>
  withShutdownFixture((sql, cwd) =>
    Effect.gen(function* () {
      const probe = yield* makeWorkerProbe;
      const server = yield* startScheduledServer(sql, cwd, { probe, startRelay: Effect.never });
      yield* Deferred.await(probe.alive);
      yield* Ref.set(probe.armed, true);
      yield* Deferred.succeed(probe.release, undefined);
      yield* server.runShutdownHook;
      assert.isTrue(yield* Ref.get(probe.aliveAfterTimersStopped));
      assert.equal(yield* Ref.get(probe.waiting), 0);
    }),
  ),
);

it.effect("a startup that fails after the effect worker starts stops it at once", () =>
  withShutdownFixture((sql, cwd) =>
    Effect.gen(function* () {
      const probe = yield* makeWorkerProbe;
      const server = yield* startScheduledServer(sql, cwd, {
        probe,
        startRelay: Deferred.await(probe.alive).pipe(Effect.andThen(Effect.die("relay failed"))),
      });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(server.awaitCommandReady)));
      assert.equal(yield* Ref.get(probe.waiting), 0);
      // Only shutdown stops the timers.
      assert.isNull(yield* Ref.get(probe.aliveAfterTimersStopped));
    }),
  ),
);
