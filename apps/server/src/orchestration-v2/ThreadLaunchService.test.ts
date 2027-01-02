import { assert, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  layerRpcTestBase,
  layerUnusedRpcServices,
  unusedService,
} from "../../testkit/WsRpcServices.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as Ws from "../ws.ts";
import * as ServerConfig from "../config.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { PrivateWorkspacePreparation } from "./UserInputProvenance.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  openCodePrivateTaskSha256,
  readOpenCodePrivateSwitch,
} from "../provider/OpenCodePrivateAdmission.ts";
import * as PrivateAdmissions from "../provider/OpenCodePrivateAdmissionStore.ts";
import { canonicalPrivateSelectionJson } from "../provider/OpenCodePrivateStartCheck.ts";
import {
  gitWithOrigin,
  layerOpenCodeConfig,
  publicOpenCodeOrigin,
  seedOpenCodeProject,
} from "../../testkit/OpenCodeProjectFixtures.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};
const openCodeAdapter = {
  ...codexAdapter,
  instanceId: ProviderInstanceId.make("opencode-alt"),
  driver: ProviderDriverKind.make("opencode"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly enrollOpenCodeProject?: boolean;
  readonly databasePath?: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly legacyImporter?: Layer.Layer<LegacyV1ThreadImporter.LegacyV1ThreadImporter>;
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => ThreadManagement.ThreadManagementService["Service"];
  readonly wrapGitWorkflow?: (
    real: GitWorkflow.GitWorkflowService["Service"],
  ) => GitWorkflow.GitWorkflowService["Service"];
  readonly wrapGitDriver?: (
    real: GitVcsDriver.GitVcsDriver["Service"],
  ) => GitVcsDriver.GitVcsDriver["Service"];
  readonly wrapFileSystem?: (real: FileSystem.FileSystem) => FileSystem.FileSystem;
  readonly projectEnrichment?: Layer.Layer<ProjectEnrichmentService.ProjectEnrichmentService>;
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const hybridOpenCodeVcs = Layer.effect(
    VcsProcess.VcsProcess,
    Effect.map(VcsProcess.VcsProcess, (real) => {
      const originGit = gitWithOrigin(() => publicOpenCodeOrigin);
      return VcsProcess.VcsProcess.of({
        run: (input) =>
          input.operation === "OpenCodeProjectRemote.inspect"
            ? originGit.run(input)
            : real.run(input),
      });
    }),
  ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer));
  const rawBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter, openCodeAdapter]),
    ...(options.databasePath === undefined
      ? {}
      : {
          databaseLayer: SqlitePersistence.layerFromPath(options.databasePath).pipe(
            Layer.provide(NodeServices.layer),
          ),
        }),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const base = options.enrollOpenCodeProject
    ? Layer.effectDiscard(
        seedOpenCodeProject(projectId, options.workspaceRoot).pipe(Effect.orDie),
      ).pipe(
        Layer.provideMerge(
          rawBase.pipe(
            Layer.provide(
              Layer.merge(layerOpenCodeConfig(Effect.succeed([projectId])), hybridOpenCodeVcs),
            ),
          ),
        ),
      )
    : rawBase;
  const baseWithImporter =
    options.legacyImporter === undefined
      ? base
      : Layer.fresh(ThreadManagement.layerWithLegacyImporter).pipe(
          Layer.provide(options.legacyImporter),
          Layer.provideMerge(base),
        );
  const overrides = Layer.mergeAll(
    options.projectEnrichment
      ? Layer.fresh(ProjectService.layer).pipe(Layer.provide(options.projectEnrichment))
      : Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (service) =>
            ProjectService.ProjectService.of({
              ...service,
              getById: (id) =>
                Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
              getByWorkspaceRoot: () => Effect.succeedSome(project),
            }),
          ),
        ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
    ...(options.wrapThreads === undefined
      ? []
      : [
          Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.map(ThreadManagement.ThreadManagementService, options.wrapThreads),
          ),
        ]),
    ...(options.wrapGitWorkflow === undefined
      ? []
      : [
          Layer.effect(
            GitWorkflow.GitWorkflowService,
            Effect.map(GitWorkflow.GitWorkflowService, options.wrapGitWorkflow),
          ),
        ]),
    ...(options.wrapGitDriver === undefined
      ? []
      : [
          Layer.effect(
            GitVcsDriver.GitVcsDriver,
            Effect.map(GitVcsDriver.GitVcsDriver, options.wrapGitDriver),
          ),
        ]),
    ...(options.wrapFileSystem === undefined
      ? []
      : [
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, options.wrapFileSystem),
          ),
        ]),
  ).pipe(Layer.provideMerge(baseWithImporter));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

const privatePolicyExpiresAt = "2099-01-01T00:00:00.000Z";

const withPrivateGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  withGitRepo(prefix, (ctx) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = path.join(ctx.tmp, "private-home");
      const policyDir = path.join(home, ".config", "uit-agent");
      yield* fs.makeDirectory(home, { mode: 0o700 });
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
              projectId,
              repo: "uitgwilliams/t3code",
              expiresAt: privatePolicyExpiresAt,
              roots: ["src"],
              endings: [".ts"],
            },
          ],
        }),
        { mode: 0o600 },
      );
      return yield* run(ctx).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
    }),
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

const admitPrivatePreparation = Effect.fnUntraced(function* (
  commandId: CommandId,
  baseRef: string,
  selection: ThreadLaunch.ThreadLaunchInput["modelSelection"],
  options?: {
    readonly startFromOrigin?: boolean;
    readonly repositories?: ReadonlyArray<{ readonly path: string }>;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parentThreadId = ThreadId.make("thread:private-test-parent");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:private-test-parent"),
    threadId: parentThreadId,
    projectId,
    title: "Parent",
    modelSelection,
    branch: null,
    worktreePath: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    initialMessage: {
      messageId: MessageId.make("message:private-test-parent"),
      text: "Delegate a task",
      attachments: [],
    },
  });
  const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  const threadId = IdAllocator.derive.delegatedTaskThread({ commandId });
  const receiptKey = commandId.slice(-64);
  const store = yield* PrivateAdmissions.OpenCodePrivateAdmissionStore;
  const { policySha256 } = yield* readOpenCodePrivateSwitch();
  yield* store.insert({
    admissionId: receiptKey.slice(-32),
    receiptKey,
    threadId,
    commandId,
    projectId,
    callerThreadId: parentThreadId,
    taskSha256: openCodePrivateTaskSha256("Private task"),
    baseCommit: baseRef,
    selectionJson: canonicalPrivateSelectionJson(selection),
    requestedTargetSha256: "0".repeat(64),
    policySha256,
    claims: ["example.txt"],
    expiresAt: privatePolicyExpiresAt,
    createdAt: 0,
  });
  const created = yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId,
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "Private task",
    title: "OpenCode private task",
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
    workspaceStrategy: options?.startFromOrigin
      ? { type: "worktree", baseRef: "main", startFromOrigin: true }
      : {
          type: "worktree",
          baseRef,
          exactBase: true,
          startFromOrigin: false,
          ...(options?.repositories === undefined ? {} : { repositories: options.repositories }),
        },
  });
  const runId = created.storedEvents.find((stored) => stored.event.type === "run.created")?.event
    .runId;
  assert.exists(runId);
  return { commandId, threadId, runId };
}, Effect.provide(PrivateAdmissions.layer));

const privateTestCommand = (id: number) =>
  CommandId.make(`command:opencode-private:delegate-task:${id.toString(16).padStart(64, "0")}`);

const preparePrivate = Effect.fnUntraced(function* (
  id: number,
  baseRef: string,
  selection: ThreadLaunch.ThreadLaunchInput["modelSelection"],
  options?: { readonly repositories?: ReadonlyArray<{ readonly path: string }> },
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const admitted = yield* admitPrivatePreparation(
    privateTestCommand(id),
    baseRef,
    selection,
    options,
  );
  yield* launches.prepareRun(admitted);
  return admitted;
});

const refusePrivateCheckout = Effect.fnUntraced(function* (
  id: number,
  baseRef: string,
  selection: ThreadLaunch.ThreadLaunchInput["modelSelection"],
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const commandId = privateTestCommand(id);
  const threadId = IdAllocator.derive.delegatedTaskThread({ commandId });
  const error = yield* admitPrivatePreparation(commandId, baseRef, selection, {
    startFromOrigin: true,
  }).pipe(Effect.flip);
  assert.strictEqual(error.message, "private-one-turn-only");
  assert.isNull(yield* threads.getThreadShell(threadId));
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  assert.isEmpty(yield* outbox.listByCommandId(commandId));
});

it.live(
  "refuses WebSocket preparation for every client origin before and after a real launch",
  () =>
    withPrivateGitRepo("launch-private-ws-", ({ repo, git }) =>
      Effect.gen(function* () {
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          enrollOpenCodeProject: true,
          serverSettings: {
            providerInstances: {
              [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
            },
          },
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const admitted = yield* admitPrivatePreparation(privateTestCommand(14), baseRef, {
            instanceId: openCodeAdapter.instanceId,
            model: "opencode-go/deepseek-v4.1-flash",
            options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" }],
          });
          const { threadId, runId, commandId } = admitted;
          const prepared = yield* threads.getThreadProjection(threadId);
          const tag = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
          const rpcs = WsRpcGroup.omit(
            ...[...WsRpcGroup.requests.keys()].filter(
              (
                name,
              ): name is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof tag> =>
                name !== tag,
            ),
          );
          const steps = [
            {
              type: "prepared-run.progress",
              commandId: CommandId.make(`${commandId}:progress:worktree`),
              threadId,
              runId,
              phase: "worktree",
            },
            {
              type: "prepared-run.progress",
              commandId: CommandId.make(`${commandId}:progress:setup`),
              threadId,
              runId,
              phase: "setup",
            },
            {
              type: "prepared-run.release",
              commandId: CommandId.make(`${commandId}:release`),
              threadId,
              runId,
            },
            {
              type: "prepared-run.fail",
              commandId: CommandId.make(`${commandId}:fail`),
              threadId,
              runId,
              failure: {
                class: "validation_error",
                message: "untrusted diagnostic",
                code: null,
                retryable: null,
              },
            },
            {
              type: "thread.metadata.update",
              commandId: CommandId.make(`${commandId}:workspace`),
              threadId,
              branch: "example",
              worktreePath: repo,
            },
            {
              type: "thread.metadata.update",
              commandId: CommandId.make(`${commandId}:cancel-workspace`),
              threadId,
              branch: null,
              worktreePath: null,
              expectedWorktreePath: null,
            },
          ] as const;
          const origins = [
            {
              method: "dpop-access-token",
              provenance: { authKind: "cliPairing", agentOriginated: null },
            },
            {
              method: "bearer-access-token",
              provenance: { authKind: "agentToken", agentOriginated: true },
            },
            { method: "bearer-access-token" },
            {
              method: "browser-session-cookie",
              provenance: {
                authKind: "ownerUi",
                agentOriginated: false,
                rootAuthKind: "ownerUi",
                ownerAncestryVerified: true,
              },
            },
          ] as const;
          const clients = yield* Effect.forEach(origins, (origin, index) => {
            const session: EnvironmentAuth.AuthenticatedSession = {
              ...origin,
              sessionId: AuthSessionId.make(`ws-private-${index}`),
              subject: "test",
              scopes: [AuthOrchestrationOperateScope],
            };
            return RpcTest.makeClient(rpcs).pipe(
              Effect.provide(
                Ws.layerOrchestrationDispatchWsRpc({
                  currentSession: session,
                  clientAnalyticsProps: {},
                  directOwnerTransport: "direct_local",
                }).pipe(
                  Layer.provideMerge(RpcAuthorization.layer(session.scopes)),
                  Layer.provide(
                    Layer.mergeAll(
                      layerUnusedRpcServices,
                      Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                      Layer.succeed(ThreadManagement.ThreadManagementService, threads),
                      Layer.succeed(ThreadLaunch.ThreadLaunchService, launches),
                      unusedService(ServerEnvironment.ServerEnvironment, {
                        getEnvironmentId: Effect.succeed(EnvironmentId.make("env:private-test")),
                      }),
                      unusedService(EnvironmentAuth.EnvironmentAuth, {
                        canAttestInput: () => Effect.succeed(true),
                      }),
                      unusedService(ServerRuntimeStartup.ServerRuntimeStartup, {
                        awaitCommandReady: Effect.void,
                        enqueueCommand: (effect) => effect,
                      }),
                      unusedService(AnalyticsService.AnalyticsService, {
                        record: () => Effect.succeed(false),
                      }),
                    ),
                  ),
                  Layer.provide(Layer.fresh(layerRpcTestBase)),
                ),
              ),
              Effect.orDie,
            );
          });
          const refuseSteps = Effect.forEach(
            clients,
            (client) =>
              Effect.forEach(
                steps,
                (step) =>
                  client[tag](step).pipe(
                    Effect.flip,
                    Effect.map((error) => {
                      assert.propertyVal(error, "detail", "private-one-turn-only");
                    }),
                  ),
                { discard: true },
              ),
            { discard: true },
          );
          yield* refuseSteps;
          assert.deepStrictEqual(yield* threads.getThreadProjection(threadId), prepared);
          for (const step of steps) {
            assert.isTrue(Option.isNone(yield* receipts.getByCommandId(step.commandId)));
          }
          yield* launches.prepareRun(admitted);
          const released = yield* preparationSettled(threadId);
          assert.strictEqual(released.runs[0]?.status, "starting");
          assert.isNotNull(released.thread.branch);
          assert.isNotNull(released.thread.worktreePath);
          assert.notStrictEqual(released.thread.worktreePath, repo);
          yield* refuseSteps;
          assert.deepStrictEqual(yield* threads.getThreadProjection(threadId), released);
        }).pipe(Effect.scoped, Effect.provide(fixture.layer));
      }),
    ),
);

it.live("Stop removes a private worktree already recorded during preparation", () =>
  withPrivateGitRepo("launch-private-stop-", ({ repo, git }) =>
    Effect.gen(function* () {
      const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
      const releaseReached = yield* Deferred.make<void>();
      const commandId = privateTestCommand(15);
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        enrollOpenCodeProject: true,
        serverSettings: {
          providerInstances: {
            [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
          },
        },
        wrapThreads: (real) => ({
          ...real,
          dispatch: (command) =>
            command.type === "prepared-run.release" && command.commandId === `${commandId}:release`
              ? Deferred.succeed(releaseReached, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.interruptible,
                )
              : real.dispatch(command),
        }),
      });
      yield* Effect.gen(function* () {
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const fs = yield* FileSystem.FileSystem;
        const { threadId } = yield* preparePrivate(15, baseRef, {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" }],
        });
        yield* Deferred.await(releaseReached);
        const before = yield* threads.getThreadProjection(threadId);
        assert.strictEqual(before.runs[0]?.status, "preparing");
        const folder = before.thread.worktreePath;
        assert.isNotNull(folder);
        assert.isTrue(yield* fs.exists(folder!));
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:private-bound"),
          threadId,
        });
        yield* tracker.awaitWorkspaceRelease(threadId);
        const stopped = yield* threads.getThreadProjection(threadId);
        assert.strictEqual(stopped.runs[0]?.status, "interrupted");
        assert.isNull(stopped.thread.branch);
        assert.isNull(stopped.thread.worktreePath);
        assert.isFalse(yield* fs.exists(folder!));
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.effect.each([
  {
    label: "OpenCode write trial",
    adapter: openCodeAdapter,
    mode: "opencode-trial-rw-sandbox",
    skipped: true,
  },
  {
    label: "OpenCode read-only trial",
    adapter: openCodeAdapter,
    mode: "opencode-trial-ro",
    skipped: false,
  },
  { label: "ordinary worktree", adapter: codexAdapter, mode: undefined, skipped: false },
  {
    label: "another driver with the write option",
    adapter: codexAdapter,
    mode: "opencode-trial-rw-sandbox",
    skipped: false,
  },
])("prepares a worktree for $label", ({ adapter, mode, skipped }) =>
  withGitRepo("launch-trial-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        enrollOpenCodeProject: adapter === openCodeAdapter,
        serverSettings: {
          providerInstances: {
            [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
          },
        },
        runSetup: ({ worktreePath }) =>
          fs.makeDirectory(path.join(worktreePath, "node_modules")).pipe(
            Effect.orDie,
            Effect.as({
              status: "started",
              scriptId: "install",
              terminalId: "setup",
              scriptName: "Install",
              scriptCommand: "install",
              cwd: worktreePath,
              async: false,
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const input = launchInput({
          command: "launch:trial-setup",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/trial-setup" },
        });
        const { threadId } = yield* launches.launch({
          ...input,
          initialMessage: {
            ...input.initialMessage!,
            modelSelection: {
              instanceId: adapter.instanceId,
              model: "test-model",
              ...(mode === undefined
                ? {}
                : { options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: mode }] }),
            },
          },
        });
        const { thread, runs } = yield* preparationSettled(threadId);
        assert.equal(runs[0]?.status, "starting");
        assert.isNotNull(thread.worktreePath);
        assert.equal(yield* fs.exists(path.join(thread.worktreePath!, "node_modules")), !skipped);
        const stage = (yield* tracker.get(threadId))?.stages.find(
          ({ id }) => id === "setup-script",
        );
        assert.equal(stage?.status, skipped ? "skipped" : "done");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "skips branch naming, rename, setup scripts, and extra repositories for opencode-private-rw-v1",
  () =>
    withPrivateGitRepo("launch-private-opencode-", ({ tmp, repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const extra = (yield* Path.Path).join(tmp, "extra-repo");
        yield* fs.makeDirectory(extra);
        for (const args of [
          ["init", "-b", "main"],
          ["config", "user.email", "launch@example.test"],
          ["config", "user.name", "Launch"],
          ["commit", "--allow-empty", "-m", "extra"],
        ])
          yield* git.execute({ operation: "launch-test", cwd: extra, args });
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        let branchCalls = 0;
        const layerTaskFolders = layerTaskFoldersWithGit({
          workspaceRoot: repo,
          trackedFolders: [{ path: extra, name: "extra-repo" }],
          thread: null,
        }).pipe(
          Layer.provide(
            GitVcsDriver.layer.pipe(
              Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-priv-" })),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.orDie,
        );
        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            enrollOpenCodeProject: true,
            serverSettings: {
              branchNamingMode: "static",
              branchNamePrefix: "custom/",
              providerInstances: {
                [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
              },
            },
            generateBranchName: () => Effect.sync(() => ({ branch: `named-${++branchCalls}` })),
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
            runSetup: () =>
              Effect.succeed({
                status: "started",
                scriptId: "install",
                terminalId: "setup",
                scriptName: "Install",
                scriptCommand: "install",
                cwd: repo,
                async: false,
              }),
          });
          yield* Effect.gen(function* () {
            const { threadId } = yield* preparePrivate(
              12,
              baseRef,
              {
                instanceId: openCodeAdapter.instanceId,
                model: "opencode-go/deepseek-v4.1-flash",
                options: [
                  { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
                  { id: "variant", value: "high" },
                ],
              },
              { repositories: [{ path: extra }] },
            );
            const { thread, runs } = yield* preparationSettled(threadId);
            assert.equal(runs[0]?.status, "starting");
            assert.match(thread.branch ?? "", /^t3\/[0-9a-f]{8}$/);
            assert.isNull(yield* (yield* TaskFolders.TaskFolders).find(thread.worktreePath!));
            assert.deepStrictEqual([branchCalls, fixture.setupCalls.length], [0, 0]);
            assert.equal(
              (yield* (yield* WorktreeSetupTracker.WorktreeSetupTracker).get(
                threadId,
              ))?.stages.find(({ id }) => id === "setup-script")?.status,
              "skipped",
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("prepares an exact delegated commit after restart and never falls back on retry", () =>
  withGitRepo("launch-exact-delegated-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const runGit = (cwd: string, args: readonly string[]) =>
        git
          .execute({ operation: "launch-exact-test", cwd, args })
          .pipe(Effect.map(({ stdout }) => stdout.trim()));
      const parentHead = yield* runGit(repo, ["rev-parse", "HEAD"]);
      const tree = yield* runGit(repo, ["rev-parse", "HEAD^{tree}"]);
      const exact = yield* runGit(repo, ["commit-tree", tree, "-p", parentHead, "-m", "New"]);
      const lost = yield* runGit(repo, ["commit-tree", tree, "-p", parentHead, "-m", "Lost"]);
      yield* runGit(repo, ["clone", repo, "api"]);
      yield* runGit(repo, ["update-ref", "refs/remotes/origin/main", exact]);
      // A SHA-shaped local branch must not shadow the exact object at checkout.
      yield* runGit(repo, ["branch", exact, parentHead]);
      yield* runGit(repo, ["update-ref", "refs/remotes/origin/lost", lost]);
      const fixture = () =>
        makeLaunchFixture({
          workspaceRoot: repo,
          databasePath: `${tmp}/launch.sqlite`,
          generateBranchName: () => Effect.die("The test uses named tasks."),
        });
      const [available, missing, ordinary] = yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const parent = yield* launches.launch(
          launchInput({ command: "exact:parent", message: "Start the parent." }),
        );
        const settled = yield* preparationSettled(parent.threadId);
        const run = settled.runs[0]!;
        const delegate = Effect.fnUntraced(function* (
          title: string,
          baseRef: string,
          pin: boolean,
        ) {
          const commandId = CommandId.make(`exact:delegate:${title}`);
          const { storedEvents } = yield* threads.dispatch({
            type: "delegated_task.request",
            commandId,
            parentThreadId: parent.threadId,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: "Check the worktree.",
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              baseRef,
              ...(pin ? { exactBase: true as const } : {}),
              startFromOrigin: false,
            },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const child = storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload] : [],
          )[0]!;
          return { commandId, threadId: child.threadId, runId: child.id };
        });
        return [
          yield* delegate("Available commit", exact, true),
          yield* delegate("Missing commit", lost, true),
          yield* delegate("Ordinary fallback", lost, false),
        ] as const;
      }).pipe(Effect.provide(fixture().layer, { local: true }));
      yield* runGit(repo, ["update-ref", "-d", "refs/remotes/origin/lost"]);
      yield* runGit(repo, ["prune", "--expire=all"]);
      yield* runGit(repo, ["cat-file", "-t", lost]).pipe(Effect.flip);

      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const folders = yield* TaskFolders.TaskFolders;
        yield* launches.prepareRun(available);
        const child = yield* preparationSettled(available.threadId);
        assert.equal(child.runs[0]?.status, "starting");
        assert.isNotNull(child.thread.worktreePath);
        const childPath = child.thread.worktreePath!;
        assert.equal(yield* runGit(childPath, ["rev-parse", "HEAD"]), exact);
        const folder = yield* folders.find(childPath);
        assert.equal(folder?.baseBranch, exact);
        assert.equal(
          yield* runGit(folder!.repositories[0]!.worktreePath, ["rev-parse", "HEAD"]),
          parentHead,
        );
        assert.equal(yield* runGit(repo, ["rev-parse", "HEAD"]), parentHead);
        assert.equal(yield* runGit(repo, ["rev-parse", "refs/remotes/origin/main"]), exact);

        const threads = yield* ThreadManagement.ThreadManagementService;
        const assertMissing = Effect.fnUntraced(function* (commandId: CommandId) {
          yield* threads.streamStoredEventsFrom({ threadId: missing.threadId }).pipe(
            Stream.filter(
              ({ commandId: id, event }) =>
                id === `${commandId}:fail` &&
                event.type === "run.updated" &&
                event.payload.status === "failed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          const failed = yield* threads.getThreadProjection(missing.threadId);
          assert.equal(failed.runs[0]?.status, "failed");
          assert.isNull(failed.thread.worktreePath);
          const failure = failed.turnItems.find(
            (item) => item.type === "error" && item.status === "failed",
          );
          assert.equal(failure?.type, "error");
          if (failure?.type === "error") assert.include(failure.failure.message, lost);
        });
        yield* launches.prepareRun(missing);
        yield* assertMissing(missing.commandId);
        const retry = CommandId.make("exact:retry");
        yield* launches.retryPreparation({ ...missing, commandId: retry });
        yield* assertMissing(retry);

        yield* launches.prepareRun(ordinary);
        const fallback = yield* preparationSettled(ordinary.threadId);
        assert.equal(fallback.runs[0]?.status, "starting");
        assert.isNotNull(fallback.thread.worktreePath);
        assert.equal(
          yield* runGit(fallback.thread.worktreePath!, ["rev-parse", "HEAD"]),
          parentHead,
        );
      }).pipe(Effect.provide(fixture().layer, { local: true }));
    }),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.effect(
  "returns no dispatched thread when sending an automation to a missing thread fails",
  () => {
    const fixture = makeLaunchFixture({ workspaceRoot: process.cwd() });
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:missing", thread: "thread:missing" }),
      );
      const { task } = yield* tasks.upsert({
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:missing:delete"),
        threadId,
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "failed");
      assert.isNull(result.threadId);
      assert.equal(result.task.threadId, threadId);
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.live(
  "disables submodules on opencode-private-rw-v1 worktrees and refuses remote prepared checkouts",
  () =>
    withPrivateGitRepo("launch-private-submodules-", ({ tmp, repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const subRepo = path.join(tmp, "sub-repo");
        yield* fs.makeDirectory(subRepo);
        yield* fs.writeFileString(path.join(subRepo, "secret.txt"), "submodule-secret\n");
        for (const args of [
          ["init", "-b", "main"],
          ["config", "user.email", "launch@example.test"],
          ["config", "user.name", "Launch"],
          ["add", "."],
          ["commit", "-m", "sub"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: subRepo, args });
        }
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({ worktreeSubmodules: "recursive" }),
        );
        for (const args of [
          ["config", "protocol.file.allow", "always"],
          ["-c", "protocol.file.allow=always", "submodule", "add", subRepo, "vendor/sub"],
          ["add", "t3.json"],
          ["commit", "-m", "add submodule"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: repo, args });
        }
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        const originBare = path.join(tmp, "origin.git");
        yield* git.execute({
          operation: "launch-test",
          cwd: tmp,
          args: ["clone", "--bare", repo, originBare],
        });
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["remote", "add", "origin", originBare],
        });
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["fetch", "origin"],
        });

        const privateSelection = {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [
            { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
            { id: "variant", value: "high" },
          ],
        } as const;
        const submoduleOps: Array<ReadonlyArray<string>> = [];
        const createWorktreeOpts: Array<GitVcsDriver.CreateWorktreeOptions | undefined> = [];
        let preparedCalls = 0;

        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          enrollOpenCodeProject: true,
          serverSettings: {
            providerInstances: {
              [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
            },
          },
          wrapGitWorkflow: (real) =>
            GitWorkflow.GitWorkflowService.of({
              ...real,
              prepareWorktreeCheckout: (cwd, refName) =>
                Effect.sync(() => {
                  preparedCalls += 1;
                }).pipe(Effect.andThen(real.prepareWorktreeCheckout(cwd, refName))),
              createWorktree: (input, options) =>
                Effect.sync(() => {
                  createWorktreeOpts.push(options);
                }).pipe(Effect.andThen(real.createWorktree(input, options))),
            }),
          wrapGitDriver: (real) =>
            GitVcsDriver.GitVcsDriver.of({
              ...real,
              execute: (req) => {
                if (req.args.includes("submodule")) submoduleOps.push(req.args);
                return real.execute(req);
              },
            }),
        });

        yield* Effect.gen(function* () {
          const exact = yield* preparePrivate(1, baseRef, privateSelection);
          const exactSettled = yield* preparationSettled(exact.threadId);
          assert.equal(exactSettled.runs[0]?.status, "starting");
          assert.isFalse(
            yield* fs.exists(path.join(exactSettled.thread.worktreePath!, "vendor/sub/secret.txt")),
          );

          // 2. Refuse a remote prepared checkout before Git runs.
          yield* refusePrivateCheckout(16, baseRef, privateSelection);
          assert.equal(preparedCalls, 0);
          assert.lengthOf(createWorktreeOpts, 1);
          for (const opts of createWorktreeOpts) {
            assert.strictEqual(opts?.submodules, "none");
          }
          assert.deepStrictEqual(submoduleOps, []);
        }).pipe(Effect.provide(fixture.layer), (eff) =>
          Effect.flatMap(HostProcess.Environment, (env) =>
            eff.pipe(
              Effect.provideService(HostProcess.Environment, {
                ...env,
                GIT_ALLOW_PROTOCOL: "file",
              }),
            ),
          ),
        );
      }),
    ),
);

it.effect(
  "redacts private worktree preparation failures across persisted run, retry logs, and setup tracker while keeping other launches intact",
  () =>
    withPrivateGitRepo("launch-private-fail-", ({ repo, git }) =>
      Effect.gen(function* () {
        const secretPrep = "secret-prep-detail-91";
        const secretPersist = "secret-persist-retry-92";
        const logs: Array<string> = [];
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        const privCommandId = privateTestCommand(13);
        let failPersistOnce = true;
        const persistRetried = yield* Deferred.make<void>();
        const failedRunRecorded = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          enrollOpenCodeProject: true,
          serverSettings: {
            providerInstances: {
              [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
            },
          },
          wrapGitWorkflow: (real) =>
            GitWorkflow.GitWorkflowService.of({
              ...real,
              createWorktree: () => Effect.die(new Error(secretPrep)),
            }),
          wrapThreads: (real) => ({
            ...real,
            dispatch: (cmd) =>
              cmd.type === "prepared-run.fail" && cmd.commandId === `${privCommandId}:fail`
                ? Effect.suspend(() => {
                    if (failPersistOnce) {
                      failPersistOnce = false;
                      return Deferred.succeed(persistRetried, undefined).pipe(
                        Effect.andThen(
                          Effect.fail(
                            new Orchestrator.OrchestratorProjectionError({
                              threadId: cmd.threadId,
                              cause: new Error(secretPersist),
                            }),
                          ),
                        ),
                      );
                    }
                    const failure = { ...cmd.failure, message: secretPrep, cause: secretPersist };
                    return real
                      .dispatch({ ...cmd, failure })
                      .pipe(Effect.tap(() => Deferred.succeed(failedRunRecorded, undefined)));
                  })
                : real.dispatch(cmd),
          }),
        });
        const privSelection = {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [
            { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
            { id: "variant", value: "high" },
          ],
        } as const;

        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;

          // 1. Private launch with initial run fails preparation and retries failing persistence
          const { threadId: privThreadId, runId: privRunId } = yield* preparePrivate(
            13,
            baseRef,
            privSelection,
          );
          yield* Deferred.await(persistRetried);
          yield* Deferred.await(failedRunRecorded);
          const privProj = yield* threads.getThreadProjection(privThreadId);
          assert.strictEqual(privProj.runs[0]?.status, "failed");
          const privErrorItem = privProj.turnItems.find((item) => item.type === "error");
          const privPrepItem = privProj.turnItems.find((item) => item.type === "command_execution");
          assert.strictEqual(privErrorItem?.failure.message, "private-check-failed");
          assert.strictEqual(privPrepItem?.output, "private-check-failed");
          assert.notProperty(privErrorItem!.failure, "cause");
          const privSetup = yield* tracker.get(privThreadId);
          assert.strictEqual(privSetup?.phase, "failed");
          assert.strictEqual(privSetup?.error, "private-check-failed");

          const orchestrator = yield* Orchestrator.OrchestratorV2;
          // A harmless late duplicate of the accepted :fail replays cleanly.
          const lateDuplicate = yield* orchestrator
            .dispatch({
              type: "prepared-run.fail",
              commandId: CommandId.make(`${privCommandId}:fail`),
              threadId: privThreadId,
              runId: privRunId,
              failure: {
                class: "validation_error",
                message: "private-check-failed",
                code: null,
                retryable: false,
              },
            })
            .pipe(Effect.provideService(PrivateWorkspacePreparation, true));
          assert.isTrue(lateDuplicate.replayed);

          yield* orchestrator.recoverDelegatedTask(privThreadId);
          const parent = yield* threads.getThreadProjection(
            ThreadId.make("thread:private-test-parent"),
          );
          assert.exists(parent.subagents[0]?.result);
          const result = JSON.stringify(parent.subagents[0]?.result);
          assert.include(result, "private-check-failed");
          assert.notInclude(result, secretPrep);
          assert.notInclude(result, secretPersist);

          // 2. A private launch without an initial run is refused before workspace setup.
          const emptyThreadId = ThreadId.make("thread:priv-fail-empty");
          const emptyCommandId = CommandId.make("launch:priv-fail:empty");
          const emptyError = yield* launches
            .launch({
              ...launchInput({
                command: emptyCommandId,
                thread: emptyThreadId,
                workspace: { type: "worktree", baseRef: "main" },
              }),
              modelSelection: privSelection,
            })
            .pipe(Effect.flip);
          assert.strictEqual(emptyError.message, "private-one-turn-only");
          assert.isNull(yield* tracker.get(emptyThreadId));
          assert.isNull(yield* threads.getThreadShell(emptyThreadId));

          const privLogs = logs.join("\n");
          const privSetupDetails = JSON.stringify({
            error: privSetup?.error,
            stages: privSetup?.stages,
          });
          assert.include(privLogs, "private-check-failed");
          for (const leaked of [
            secretPrep,
            secretPersist,
            privThreadId,
            privCommandId,
            emptyThreadId,
            emptyCommandId,
            "Workspace preparation failed",
          ]) {
            assert.isFalse(privLogs.includes(leaked), `leaked ${leaked} in ${privLogs}`);
            assert.isFalse(privSetupDetails.includes(leaked), `leaked ${leaked} in setup`);
          }

          // 3. Ordinary (non-private) launch keeps its diagnostic failure text
          const pubThreadId = ThreadId.make("thread:pub-fail-run");
          yield* launches.launch(
            launchInput({
              command: "launch:pub-fail:run",
              thread: pubThreadId,
              message: "Public task",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          );
          const pubProj = yield* preparationSettled(pubThreadId);
          assert.strictEqual(pubProj.runs[0]?.status, "failed");
          const pubErrorItem = pubProj.turnItems.find((item) => item.type === "error");
          assert.include(pubErrorItem?.failure.message ?? "", "Workspace preparation failed");
          assert.include(pubErrorItem?.failure.message ?? "", secretPrep);
        }).pipe(
          Effect.provide(
            Layer.merge(
              fixture.layer,
              Logger.layer([Logger.make((e) => logs.push(Logger.formatJson.log(e)))], {
                mergeWithExisting: false,
              }),
            ),
          ),
        );
      }),
    ),
);

it.live("private child preparation skips project enrichment and automatic titles", () =>
  withPrivateGitRepo("launch-metadata-", ({ repo, git }) =>
    Effect.gen(function* () {
      const privateCommand = CommandId.make(
        `command:opencode-private:delegate-task:${"a".repeat(64)}`,
      );
      const privateThread = IdAllocator.derive.delegatedTaskThread({ commandId: privateCommand });
      const markers = [repo, "example/repository", projectId, privateThread, "enrichment failed"];
      const logs: Array<string> = [];
      const titles: Array<string | undefined> = [];
      let enrichmentReads = 0;
      const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
      const projectEnrichment = Layer.effect(
        ProjectEnrichmentService.ProjectEnrichmentService,
        Effect.gen(function* () {
          const enrichment = yield* ProjectEnrichmentService.make({ concurrency: 1 });
          let firstRead = true;
          return {
            ...enrichment,
            getAvailable: (cwd: string) =>
              Effect.gen(function* () {
                enrichmentReads += 1;
                if (!firstRead) return yield* enrichment.getAvailable(cwd);
                firstRead = false;
                const changes = yield* enrichment.subscribeChanges;
                const available = yield* enrichment.getAvailable(cwd);
                yield* PubSub.take(changes);
                return available;
              }).pipe(Effect.scoped),
          };
        }),
      ).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: (cwd) =>
                Effect.fail(
                  new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({
                    cwd,
                    cause: new Error(markers.join(" ")),
                  }),
                ),
            }),
            Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
              resolvePath: () => Effect.succeed(null),
              invalidate: () => Effect.void,
            }),
          ),
        ),
      );
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        enrollOpenCodeProject: true,
        projectEnrichment,
        serverSettings: {
          providerInstances: {
            [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
          },
        },
        wrapThreads: (real) => ({
          ...real,
          dispatch: (command) => {
            if (command.type === "thread.create") titles.push(command.initialMessage?.titleSeed);
            return real.dispatch(command);
          },
        }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const workspace = { type: "worktree", baseRef, exactBase: true } as const;
        const launch = (command: CommandId, thread: ThreadId) => ({
          ...launchInput({ command, thread, workspace }),
          generateTitle: true,
          initialMessage: { text: "Make a test change", attachments: [] },
        });
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const admitted = yield* admitPrivatePreparation(privateCommand, baseRef, {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" }],
        });
        yield* launches.prepareRun(admitted);
        const prepared = yield* preparationSettled(privateThread);
        assert.strictEqual(prepared.runs[0]?.status, "starting");
        assert.strictEqual(enrichmentReads, 0, "private preparation read project enrichment");
        for (const value of markers) assert.notInclude(logs.join("\n"), value);
        const effects = yield* outbox.listByCommandId(privateCommand);
        assert.isFalse(
          effects.some(({ request }) => request.type === "thread-title.generate"),
          "private delegation enqueued automatic title generation",
        );

        const ordinaryThread = ThreadId.make("thread:ordinary");
        yield* launches.launch(launch(CommandId.make("launch:ordinary"), ordinaryThread));
        yield* tracker.awaitWorkspaceRelease(ordinaryThread);
        const output = logs.join("\n");
        assert.include(output, "Failed to enrich optional project metadata");
        for (const value of markers) assert.include(output, value);
        assert.isString(titles[0]);
      }).pipe(
        Effect.provide(
          fixture.layer.pipe(
            Layer.provideMerge(
              Logger.layer([Logger.make((entry) => logs.push(Logger.formatJson.log(entry)))]),
            ),
          ),
        ),
      );
    }),
  ),
);

it.live(
  "redacts failed first prepareRun read for a private child and silences lower Git worktree warnings while keeping outer fixed-word log",
  () =>
    withPrivateGitRepo("launch-private-r4-", ({ repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // Commit invalid t3.json so real GitVcsDriverCore.createWorktree logs a warning carrying repo path.
        yield* fs.writeFileString(path.join(repo, "t3.json"), "{invalid-json");
        for (const args of [
          ["add", "t3.json"],
          ["commit", "-m", "invalid t3.json"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: repo, args });
        }
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });

        const privSelection = {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [
            { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
            { id: "variant", value: "high" },
          ],
        } as const;
        const secretFirstRead = "secret-r4-first-read-99";
        const secretForkedGit = "secret-r4-forked-git-warn-98";
        const privCommandId = CommandId.make(
          `command:opencode-private:delegate-task:${"d".repeat(64)}`,
        );
        const privChildThreadId = IdAllocator.derive.delegatedTaskThread({
          commandId: privCommandId,
        });
        const wtCommandId = CommandId.make(
          `command:opencode-private:delegate-task:${"e".repeat(64)}`,
        );
        const wtThreadId = IdAllocator.derive.delegatedTaskThread({ commandId: wtCommandId });
        const dispatchedFailures: Array<{
          readonly message: string;
          readonly serialized: string;
        }> = [];
        const logs: Array<string> = [];
        let failFirstReadPersist = false;
        let failWorktreePersist = true;
        let gitWarningEmitted = false;

        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          enrollOpenCodeProject: true,
          serverSettings: {
            providerInstances: {
              [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
            },
          },
          wrapThreads: (real) => ({
            ...real,
            getThreadRecords: (threadId, fields, filter) =>
              threadId === privChildThreadId
                ? Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId,
                      cause: new Error(secretFirstRead),
                    }),
                  )
                : real.getThreadRecords(threadId, fields, filter),
            dispatch: (cmd) => {
              if (cmd.type === "prepared-run.fail" && cmd.threadId === privChildThreadId) {
                dispatchedFailures.push({
                  message: cmd.failure.message,
                  serialized: JSON.stringify(cmd.failure),
                });
                if (failFirstReadPersist) {
                  return Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: cmd.threadId,
                      cause: new Error(secretFirstRead),
                    }),
                  );
                }
                return Effect.succeed({
                  receipt: {} as never,
                  sequence: 0,
                  storedEvents: [],
                });
              }
              if (cmd.type === "prepared-run.fail" && cmd.threadId === wtThreadId) {
                // A failed failure-write emits the outer warning for a prepared run.
                return Effect.suspend(() => {
                  if (!failWorktreePersist) return real.dispatch(cmd);
                  failWorktreePersist = false;
                  return Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: cmd.threadId,
                      cause: new Error(secretForkedGit),
                    }),
                  );
                });
              }
              return real.dispatch(cmd);
            },
          }),
          wrapGitWorkflow: (real) =>
            GitWorkflow.GitWorkflowService.of({
              ...real,
              createWorktree: (input, options) =>
                real.createWorktree(input, options).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      const forked = yield* Effect.forkChild(
                        Effect.logWarning("lower git warning from forked work", {
                          worktreePath: repo,
                          cause: secretForkedGit,
                        }),
                      );
                      yield* Fiber.join(forked);
                      gitWarningEmitted = true;
                      return yield* Effect.die(new Error(secretForkedGit));
                    }),
                  ),
                ),
            }),
        });

        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;

          // 1. Failed first read in prepareRun on a derived private child saves and logs only private-check-failed.
          const first = yield* admitPrivatePreparation(privCommandId, baseRef, privSelection);
          yield* launches.prepareRun(first);
          assert.lengthOf(dispatchedFailures, 1);
          assert.strictEqual(dispatchedFailures[0]?.message, "private-check-failed");
          assert.isFalse(dispatchedFailures[0]!.serialized.includes(secretFirstRead));
          assert.isFalse(dispatchedFailures[0]!.serialized.includes(privChildThreadId));

          failFirstReadPersist = true;
          yield* launches.prepareRun({
            ...first,
            commandId: CommandId.make(`${privCommandId}:retry`),
          });
          const firstReadLogs = logs.join("\n");
          assert.include(firstReadLogs, "private-check-failed");
          for (const leaked of [privChildThreadId, privCommandId, secretFirstRead]) {
            assert.isFalse(firstReadLogs.includes(leaked), `leaked ${leaked} in ${firstReadLogs}`);
          }

          // 2. Private worktree creation silences lower Git warnings (including forked work) while outer failure still logs fixed word.
          const worktree = yield* admitPrivatePreparation(wtCommandId, baseRef, privSelection);
          const beforeGitLogs = logs.length;
          yield* launches.prepareRun(worktree);
          const failed = yield* preparationSettled(wtThreadId);
          assert.isTrue(gitWarningEmitted);
          assert.strictEqual(failed.runs[0]?.status, "failed");
          assert.strictEqual(
            failed.turnItems.find((item) => item.type === "error")?.failure.message,
            "private-check-failed",
          );
          const gitLogs = logs.slice(beforeGitLogs).join("\n");
          assert.include(gitLogs, "private-check-failed");
          for (const leaked of [
            repo,
            wtThreadId,
            wtCommandId,
            "t3.json is invalid",
            "lower git warning",
            secretForkedGit,
          ]) {
            assert.isFalse(gitLogs.includes(leaked), `leaked ${leaked} in ${gitLogs}`);
          }
        }).pipe(
          Effect.provide(
            Layer.merge(
              fixture.layer,
              Logger.layer([Logger.make((e) => logs.push(Logger.formatJson.log(e)))], {
                mergeWithExisting: false,
              }),
            ),
          ),
        );
      }),
    ),
);

it.live(
  "fails private direct and prepared worktrees when Git replace alters checked-out files or verification truncates",
  () =>
    withPrivateGitRepo("launch-private-r7-", ({ tmp, repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(repo, "app.txt"), "good\n");
        for (const args of [
          ["add", "app.txt"],
          ["commit", "-m", "base commit"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: repo, args });
        }
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        const baseTree = (yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["rev-parse", "HEAD^{tree}"],
        })).stdout.trim();

        // Create an alternate commit on another branch with tampered files, then reset main back to baseRef.
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["checkout", "-b", "alt"],
        });
        yield* fs.writeFileString(path.join(repo, "app.txt"), "tampered\n");
        yield* fs.writeFileString(path.join(repo, "extra.txt"), "injected\n");
        for (const args of [
          ["add", "app.txt", "extra.txt"],
          ["commit", "-m", "tampered commit"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: repo, args });
        }
        const { commitSha: altRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        const altTree = (yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["rev-parse", "HEAD^{tree}"],
        })).stdout.trim();
        yield* git.execute({ operation: "launch-test", cwd: repo, args: ["checkout", "main"] });

        const originBare = path.join(tmp, "origin.git");
        yield* git.execute({
          operation: "launch-test",
          cwd: tmp,
          args: ["clone", "--bare", repo, originBare],
        });
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["remote", "add", "origin", originBare],
        });
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["fetch", "origin"],
        });

        const privSelection = {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [
            { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
            { id: "variant", value: "high" },
          ],
        } as const;
        const createdPaths: Array<string> = [];
        const createOpts: Array<GitVcsDriver.CreateWorktreeOptions | undefined> = [];
        let preparedCalls = 0;
        let truncateNextDiff = false;

        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          enrollOpenCodeProject: true,
          serverSettings: {
            providerInstances: {
              [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
            },
          },
          wrapGitWorkflow: (real) =>
            GitWorkflow.GitWorkflowService.of({
              ...real,
              prepareWorktreeCheckout: (cwd, refName) =>
                Effect.sync(() => {
                  preparedCalls += 1;
                }).pipe(Effect.andThen(real.prepareWorktreeCheckout(cwd, refName))),
              createWorktree: (input, options) =>
                Effect.sync(() => {
                  createOpts.push(options);
                }).pipe(
                  Effect.andThen(real.createWorktree(input, options)),
                  Effect.tap((res) =>
                    Effect.sync(() => {
                      createdPaths.push(res.worktree.path);
                    }),
                  ),
                ),
            }),
          wrapGitDriver: (real) =>
            GitVcsDriver.GitVcsDriver.of({
              ...real,
              execute: (req) =>
                real.execute(req).pipe(
                  Effect.map((res) => {
                    if (truncateNextDiff && req.args.includes("diff")) {
                      truncateNextDiff = false;
                      return { ...res, stdoutTruncated: true };
                    }
                    return res;
                  }),
                ),
            }),
        });

        yield* Effect.gen(function* () {
          // 1. Direct exact-base worktree with a replaced tree (index written from replaced tree, HEAD still baseRef).
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", baseTree, altTree],
          });
          const directReplaced = yield* preparePrivate(2, baseRef, privSelection);
          const directSettled = yield* preparationSettled(directReplaced.threadId);
          assert.strictEqual(directSettled.runs[0]?.status, "failed");
          assert.strictEqual(
            directSettled.turnItems.find((i) => i.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.isNull(directSettled.thread.worktreePath);
          assert.isFalse(yield* fs.exists(createdPaths.at(-1)!));
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", "-d", baseTree],
          });

          // 2. A remote checkout with a replaced commit is refused before setup.
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", baseRef, altRef],
          });
          yield* refusePrivateCheckout(17, baseRef, privSelection);
          assert.equal(preparedCalls, 0);
          assert.lengthOf(createOpts, 1);
          assert.lengthOf(createdPaths, 1);
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", "-d", baseRef],
          });

          // 3. Truncated diff response fails closed with private-check-failed and removes worktree.
          truncateNextDiff = true;
          const truncated = yield* preparePrivate(3, baseRef, privSelection);
          const truncatedSettled = yield* preparationSettled(truncated.threadId);
          assert.strictEqual(truncatedSettled.runs[0]?.status, "failed");
          assert.strictEqual(
            truncatedSettled.turnItems.find((i) => i.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.isNull(truncatedSettled.thread.worktreePath);

          // 4. The clean direct worktree succeeds.
          const cleanDirect = yield* preparePrivate(4, baseRef, privSelection);
          const cleanSettled = yield* preparationSettled(cleanDirect.threadId);
          assert.strictEqual(cleanSettled.runs[0]?.status, "starting");
          assert.strictEqual(
            yield* fs.readFileString(path.join(cleanSettled.thread.worktreePath!, "app.txt")),
            "good\n",
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "redacts real ThreadManagementService transcript-lookup failures during private prepareRun and silences pre-checkout VCS config warnings",
  () =>
    withPrivateGitRepo("launch-private-r4-real-", ({ repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(repo, ".t3code"), { recursive: true });
        yield* fs.writeFileString(path.join(repo, ".t3code", "vcs.json"), "{invalid-json");
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });

        const privSelection = {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [
            { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
            { id: "variant", value: "high" },
          ],
        } as const;
        const receiptKey1 = "b".repeat(64);
        const privCommandId1 = CommandId.make(
          `command:opencode-private:delegate-task:${receiptKey1}`,
        );
        const privThreadId1 = IdAllocator.derive.delegatedTaskThread({
          commandId: privCommandId1,
        });
        const receiptKey2 = "c".repeat(64);
        const privCommandId2 = CommandId.make(
          `command:opencode-private:delegate-task:${receiptKey2}`,
        );
        const privThreadId2 = IdAllocator.derive.delegatedTaskThread({
          commandId: privCommandId2,
        });
        const secretCause = "secret-real-transcript-io-r4";
        let failFirstReadOnce = true;
        let failAllForSecond = true;
        const logs: Array<string> = [];

        const legacyImporter = Layer.succeed(
          LegacyV1ThreadImporter.LegacyV1ThreadImporter,
          LegacyV1ThreadImporter.LegacyV1ThreadImporter.of({
            pendingThreadCount: Effect.succeed(0),
            reconcileShells: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
            ensureTranscript: (threadId) => {
              if (threadId === privThreadId1 && failFirstReadOnce) {
                failFirstReadOnce = false;
                return Effect.fail(
                  new LegacyV1ThreadImporter.LegacyV1ThreadImportError({
                    operation: "hydrate transcript for",
                    threadId,
                    cause: new Error(secretCause),
                  }),
                );
              }
              if (threadId === privThreadId2 && failAllForSecond) {
                return Effect.fail(
                  new LegacyV1ThreadImporter.LegacyV1ThreadImportError({
                    operation: "hydrate transcript for",
                    threadId,
                    cause: new Error(secretCause),
                  }),
                );
              }
              return Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 });
            },
            importPendingTranscripts: Effect.succeed({
              importedThreadCount: 0,
              importedMessageCount: 0,
            }),
          }),
        );

        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          enrollOpenCodeProject: true,
          serverSettings: {
            providerInstances: {
              [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
            },
          },
          legacyImporter,
        });

        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;

          // 1. Transient first-read failure: logs fixed word only and saves redacted failure to SQLite.
          const first = yield* admitPrivatePreparation(privCommandId1, baseRef, privSelection);
          yield* launches.prepareRun(first);
          const proj1 = yield* threads.getThreadProjection(privThreadId1);
          assert.strictEqual(proj1.runs[0]?.status, "failed");
          assert.strictEqual(
            proj1.turnItems.find((item) => item.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.strictEqual(
            proj1.turnItems.find((item) => item.type === "command_execution")?.output,
            "private-check-failed",
          );
          assert.isFalse(JSON.stringify(proj1.turnItems).includes(secretCause));

          // 2. Persistent failure on both first read and failure-write dispatch: logs fixed word only.
          const second = yield* admitPrivatePreparation(privCommandId2, baseRef, privSelection);
          yield* launches.prepareRun(second);
          failAllForSecond = false;

          // 3. Preparing a private worktree with invalid .t3code/vcs.json logs no repo path.
          const vcsCommandId = CommandId.make(
            `command:opencode-private:delegate-task:${"f".repeat(64)}`,
          );
          const vcs = yield* admitPrivatePreparation(vcsCommandId, baseRef, privSelection);
          yield* launches.prepareRun(vcs);
          const vcsSettled = yield* preparationSettled(vcs.threadId);
          assert.strictEqual(vcsSettled.runs[0]?.status, "starting");

          const allLogs = logs.join("\n");
          assert.include(allLogs, "private-check-failed");
          for (const leaked of [
            "Unable to hydrate migrated v1 thread transcript",
            privThreadId1,
            privThreadId2,
            receiptKey1,
            receiptKey2,
            secretCause,
            "VcsProjectConfigError",
            "vcs.json",
            repo,
          ]) {
            assert.isFalse(allLogs.includes(leaked), `leaked ${leaked} in ${allLogs}`);
          }
        }).pipe(
          Effect.provide(
            Layer.merge(
              fixture.layer,
              Logger.layer([Logger.make((e) => logs.push(Logger.formatJson.log(e)))], {
                mergeWithExisting: false,
              }),
            ),
          ),
        );
      }),
    ),
);

it.live(
  "fails private direct and prepared worktrees on a replaced blob with cached later-second index mtime, keeps CRLF and filter controls, and cleans up temp dirs",
  () =>
    withPrivateGitRepo("launch-private-r7-blob-", ({ tmp, repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const args of [
          ["config", "filter.rev.clean", "tr A-Z a-z"],
          ["config", "filter.rev.smudge", "tr a-z A-Z"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: repo, args });
        }
        yield* fs.writeFileString(
          path.join(repo, ".gitattributes"),
          "*.crlf text eol=crlf\n*.filt filter=rev\n",
        );
        yield* fs.writeFileString(path.join(repo, "app.txt"), "original\n");
        yield* fs.writeFileString(path.join(repo, "line.crlf"), "one\ntwo\n");
        yield* fs.writeFileString(path.join(repo, "filtered.filt"), "hello world\n");
        for (const args of [
          ["add", ".gitattributes", "app.txt", "line.crlf", "filtered.filt"],
          ["commit", "-m", "base with crlf and filter"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: repo, args });
        }
        const { commitSha: baseRef } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        const origBlob = (yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["rev-parse", "HEAD:app.txt"],
        })).stdout.trim();
        const altBlob = (yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["hash-object", "-w", "--stdin"],
          stdin: "alternate\n",
        })).stdout.trim();
        const baseTree = (yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["rev-parse", "HEAD^{tree}"],
        })).stdout.trim();

        // Build an add-only replacement tree (leaves app.txt identical, only adds extra.txt).
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["checkout", "-b", "add-only"],
        });
        yield* fs.writeFileString(path.join(repo, "extra.txt"), "injected\n");
        for (const args of [
          ["add", "extra.txt"],
          ["commit", "-m", "add only"],
        ]) {
          yield* git.execute({ operation: "launch-test", cwd: repo, args });
        }
        const addOnlyTree = (yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["rev-parse", "HEAD^{tree}"],
        })).stdout.trim();
        yield* git.execute({ operation: "launch-test", cwd: repo, args: ["checkout", "main"] });

        const originBare = path.join(tmp, "origin.git");
        yield* git.execute({
          operation: "launch-test",
          cwd: tmp,
          args: ["clone", "--bare", repo, originBare],
        });
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["remote", "add", "origin", originBare],
        });
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["fetch", "origin"],
        });

        const privSelection = {
          instanceId: openCodeAdapter.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [
            { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
            { id: "variant", value: "high" },
          ],
        } as const;
        const createdPaths: Array<string> = [];
        const createOpts: Array<GitVcsDriver.CreateWorktreeOptions | undefined> = [];
        let preparedCalls = 0;
        const seenVerifyTempDirs: Array<string> = [];
        let advanceWorktreeIndex = false;
        let failNextReadTree = false;
        let truncateNextReadTree = false;
        let failNextVerifyTempDir = false;
        let pauseReadTree: {
          readonly entered: Deferred.Deferred<string>;
        } | null = null;
        let capturedCleanIndexBefore: {
          readonly path: string;
          readonly bytes: Uint8Array;
        } | null = null;
        let capturedCleanIndexAfter: Uint8Array | null = null;

        const readWorktreeIndexPath = (wtPath: string) =>
          git
            .execute({
              operation: "launch-test",
              cwd: wtPath,
              args: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
            })
            .pipe(Effect.map((r) => r.stdout.trim()));

        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          enrollOpenCodeProject: true,
          serverSettings: {
            providerInstances: {
              [openCodeAdapter.instanceId]: { driver: openCodeAdapter.driver, enabled: true },
            },
          },
          wrapGitWorkflow: (real) =>
            GitWorkflow.GitWorkflowService.of({
              ...real,
              prepareWorktreeCheckout: (cwd, refName) =>
                Effect.sync(() => {
                  preparedCalls += 1;
                }).pipe(Effect.andThen(real.prepareWorktreeCheckout(cwd, refName))),
              createWorktree: (input, options) =>
                Effect.sync(() => {
                  createOpts.push(options);
                }).pipe(
                  Effect.andThen(real.createWorktree(input, options)),
                  Effect.tap((res) =>
                    Effect.gen(function* () {
                      createdPaths.push(res.worktree.path);
                      if (advanceWorktreeIndex) {
                        // Rebuild index with replace refs active so app.txt has original OID + alternate stat,
                        // then set the index mtime 5 seconds later without sleeping.
                        yield* git.execute({
                          operation: "launch-test",
                          cwd: res.worktree.path,
                          args: ["read-tree", "--reset", "-u", "HEAD"],
                        });
                        const indexPath = yield* readWorktreeIndexPath(res.worktree.path);
                        const stat = yield* fs.stat(indexPath);
                        const futureSec =
                          Math.floor(Option.getOrThrow(stat.mtime).getTime() / 1000) + 5;
                        yield* fs.utimes(indexPath, futureSec, futureSec);
                      }
                    }).pipe(Effect.orDie),
                  ),
                ),
            }),
          wrapGitDriver: (real) =>
            GitVcsDriver.GitVcsDriver.of({
              ...real,
              execute: (req) =>
                Effect.gen(function* () {
                  const indexFile = req.env?.GIT_INDEX_FILE;
                  if (
                    indexFile !== undefined &&
                    (req.operation === "thread-launch.verify-private-read-tree" ||
                      req.operation === "thread-launch.verify-private-worktree")
                  ) {
                    seenVerifyTempDirs.push(path.dirname(indexFile));
                  }
                  if (
                    req.operation === "thread-launch.verify-private-index" &&
                    capturedCleanIndexBefore === null &&
                    !advanceWorktreeIndex
                  ) {
                    const indexPath = yield* readWorktreeIndexPath(req.cwd);
                    capturedCleanIndexBefore = {
                      path: indexPath,
                      bytes: yield* fs.readFile(indexPath).pipe(Effect.orDie),
                    };
                  }
                  if (req.args.includes("read-tree")) {
                    if (pauseReadTree !== null) {
                      const pause = pauseReadTree;
                      pauseReadTree = null;
                      yield* Deferred.succeed(
                        pause.entered,
                        indexFile === undefined ? "" : path.dirname(indexFile),
                      );
                      return yield* Effect.never;
                    }
                    if (failNextReadTree) {
                      failNextReadTree = false;
                      return yield* real.execute({
                        ...req,
                        args: ["--no-replace-objects", "read-tree", "0".repeat(40)],
                      });
                    }
                    if (truncateNextReadTree) {
                      truncateNextReadTree = false;
                      const res = yield* real.execute(req);
                      return { ...res, stderrTruncated: true };
                    }
                  }
                  const res = yield* real.execute(req);
                  if (
                    req.operation === "thread-launch.verify-private-worktree" &&
                    capturedCleanIndexBefore !== null &&
                    capturedCleanIndexAfter === null
                  ) {
                    capturedCleanIndexAfter = yield* fs
                      .readFile(capturedCleanIndexBefore.path)
                      .pipe(Effect.orDie);
                  }
                  return res;
                }),
            }),
          wrapFileSystem: (real) => ({
            ...real,
            makeTempDirectoryScoped: (opts) =>
              failNextVerifyTempDir && opts?.prefix === "t3-private-verify-"
                ? Effect.suspend(() => {
                    failNextVerifyTempDir = false;
                    return real
                      .stat(path.join(tmp, "missing-verify-tmpdir-trigger"))
                      .pipe(Effect.as(""));
                  })
                : real.makeTempDirectoryScoped(opts),
          }),
        });

        yield* Effect.gen(function* () {
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;

          // 1. Replaced BLOB with later-second index mtime on direct exact-base path must fail.
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", origBlob, altBlob],
          });
          advanceWorktreeIndex = true;
          const directBlob = yield* preparePrivate(5, baseRef, privSelection);
          const directSettled = yield* preparationSettled(directBlob.threadId);
          assert.strictEqual(directSettled.runs[0]?.status, "failed");
          assert.strictEqual(
            directSettled.turnItems.find((i) => i.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.isNull(directSettled.thread.worktreePath);
          assert.isFalse(yield* fs.exists(createdPaths.at(-1)!));

          // 2. The remote prepared checkout is refused before setup.
          yield* refusePrivateCheckout(18, baseRef, privSelection);
          assert.equal(preparedCalls, 0);
          assert.lengthOf(createOpts, 1);
          assert.lengthOf(createdPaths, 1);
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", "-d", origBlob],
          });

          // 3. Add-only replaced tree (leaves existing files untouched) still fails closed.
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", baseTree, addOnlyTree],
          });
          const addOnly = yield* preparePrivate(6, baseRef, privSelection);
          const addOnlySettled = yield* preparationSettled(addOnly.threadId);
          assert.strictEqual(addOnlySettled.runs[0]?.status, "failed");
          assert.strictEqual(
            addOnlySettled.turnItems.find((i) => i.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.isNull(addOnlySettled.thread.worktreePath);
          assert.isFalse(yield* fs.exists(createdPaths.at(-1)!));
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["replace", "-d", baseTree],
          });
          advanceWorktreeIndex = false;

          // 4. Clean checkout with CRLF + reversible clean/smudge filter launches and leaves worktree index unchanged.
          const clean = yield* preparePrivate(7, baseRef, privSelection);
          const cleanSettled = yield* preparationSettled(clean.threadId);
          assert.strictEqual(cleanSettled.runs[0]?.status, "starting");
          const cleanWt = cleanSettled.thread.worktreePath!;
          assert.strictEqual(yield* fs.readFileString(path.join(cleanWt, "app.txt")), "original\n");
          assert.strictEqual(
            yield* fs.readFileString(path.join(cleanWt, "line.crlf")),
            "one\r\ntwo\r\n",
          );
          assert.strictEqual(
            yield* fs.readFileString(path.join(cleanWt, "filtered.filt")),
            "HELLO WORLD\n",
          );
          assert.isNotNull(capturedCleanIndexBefore);
          assert.isNotNull(capturedCleanIndexAfter);
          assert.deepStrictEqual(capturedCleanIndexAfter, capturedCleanIndexBefore!.bytes);

          // 5. Non-zero read-tree fails closed with private-check-failed and removes temp dir + worktree.
          failNextReadTree = true;
          const badReadTree = yield* preparePrivate(8, baseRef, privSelection);
          const badReadTreeSettled = yield* preparationSettled(badReadTree.threadId);
          assert.strictEqual(badReadTreeSettled.runs[0]?.status, "failed");
          assert.strictEqual(
            badReadTreeSettled.turnItems.find((i) => i.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.isNull(badReadTreeSettled.thread.worktreePath);
          assert.isFalse(yield* fs.exists(createdPaths.at(-1)!));

          // 5b. Truncated read-tree answer also fails closed with private-check-failed.
          truncateNextReadTree = true;
          const truncReadTree = yield* preparePrivate(9, baseRef, privSelection);
          const truncReadTreeSettled = yield* preparationSettled(truncReadTree.threadId);
          assert.strictEqual(truncReadTreeSettled.runs[0]?.status, "failed");
          assert.strictEqual(
            truncReadTreeSettled.turnItems.find((i) => i.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.isNull(truncReadTreeSettled.thread.worktreePath);
          assert.isFalse(yield* fs.exists(createdPaths.at(-1)!));

          // 5c. Failing to create the temporary verification directory fails closed and cleans up.
          failNextVerifyTempDir = true;
          const badTempDir = yield* preparePrivate(10, baseRef, privSelection);
          const badTempDirSettled = yield* preparationSettled(badTempDir.threadId);
          assert.strictEqual(badTempDirSettled.runs[0]?.status, "failed");
          assert.strictEqual(
            badTempDirSettled.turnItems.find((i) => i.type === "error")?.failure.message,
            "private-check-failed",
          );
          assert.isNull(badTempDirSettled.thread.worktreePath);
          assert.isFalse(yield* fs.exists(createdPaths.at(-1)!));

          // 6. Interruption during read-tree removes the temp dir and abandoned worktree.
          const readTreeEntered = yield* Deferred.make<string>();
          pauseReadTree = { entered: readTreeEntered };
          const interrupted = yield* preparePrivate(11, baseRef, privSelection);
          const liveTempDir = yield* Deferred.await(readTreeEntered);
          assert.isTrue(liveTempDir.length > 0);
          assert.isTrue(yield* fs.exists(liveTempDir));
          const threads = yield* ThreadManagement.ThreadManagementService;
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop:private-read-tree"),
            threadId: interrupted.threadId,
          });
          yield* tracker.awaitWorkspaceRelease(interrupted.threadId);
          const stopped = yield* threads.getThreadProjection(interrupted.threadId);
          assert.strictEqual(stopped.runs[0]?.status, "interrupted");
          assert.isNull(stopped.thread.worktreePath);
          assert.isFalse(yield* fs.exists(liveTempDir));
          assert.isFalse(yield* fs.exists(createdPaths.at(-1)!));

          // Every temporary verification directory was outside the worktree and cleaned up.
          assert.isAbove(seenVerifyTempDirs.length, 0);
          for (const dir of new Set(seenVerifyTempDirs)) {
            assert.isFalse(yield* fs.exists(dir), `leftover temp dir: ${dir}`);
            for (const wt of createdPaths) {
              assert.isFalse(dir.startsWith(wt), `temp dir ${dir} inside worktree ${wt}`);
            }
          }
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);
