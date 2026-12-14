import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  RoleRoutingView,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import * as Schema from "effect/Schema";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as NpmRelease from "../cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServerConfigModule from "../config.ts";
import * as DeskRelay from "../desk/DeskRelay.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProcessDiagnostics from "../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../environmentTheme.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as Keybindings from "../keybindings.ts";
import * as AgentMcpServers from "../mcp/AgentMcpServers.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as OtlpEndpointCheck from "../observability/OtlpEndpointCheck.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as NativeChildWorkQuery from "../orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstallation from "../provider/providerInstallation.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../review/ReviewService.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "../secrets/SecretCheck.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as TriageService from "../triage/TriageService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- Test harness mounts layerWsRpc which requires LayoutCommandApprovalWrites.
import * as LayoutCommandApprovalWrites from "../workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { layerWsRpc, WS_RPC_SERVER_OPTIONS } from "../ws.ts";
import {
  makeRoleRouting,
  RoleRoutingService,
  type RoleRoutingCommand,
} from "./RoleRoutingService.ts";

const decodeRoleRoutingView = Schema.decodeUnknownEffect(RoleRoutingView);

const roleRoutingGetViewRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.roleRoutingGetView
    > => tag !== WS_METHODS.roleRoutingGetView,
  ),
);

const unusedService = <I, S extends object>(
  tag: Context.Service<I, S>,
  partial: Partial<S> = {},
): Layer.Layer<I> =>
  Layer.succeed(
    tag,
    new Proxy(partial as S, {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        if (prop === "then" || typeof prop === "symbol") return undefined;
        return () => {
          throw new Error(`Unexpected call to unused RPC service ${tag.key}.${String(prop)}`);
        };
      },
    }),
  );

const layerUnusedRpcServices = Layer.mergeAll(
  unusedService(BuiltInDrivers.SourceControlDrivers, { kinds: [], loaded: () => [] }),
  unusedService(DocumentText.DocumentText),
  unusedService(ServerSecretStore.ServerSecretStore),
  unusedService(SecretCheck.SecretCheck),
  unusedService(WorkspacePaths.WorkspacePaths),
  unusedService(TraceDiagnostics.TraceDiagnostics),
  unusedService(TriageService.TriageService),
  unusedService(TextGenerators.TextGenerators),
  unusedService(ProjectFaviconResolver.ProjectFaviconResolver),
  unusedService(ProjectEnrichment.ProjectEnrichmentService),
  unusedService(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator),
  unusedService(AcpRegistrySupport.AcpRegistryCatalog),
  unusedService(AcpRegistrySessions.AcpRegistrySessions),
  unusedService(AgentSessionImporter.AgentSessionImporter),
  unusedService(AgentSessionScanner.AgentSessionScanner),
  unusedService(AnalyticsService.AnalyticsService),
  unusedService(AntigravityInstallation.AntigravityInstallation, {
    managedDirectory: "/unused",
    supported: true,
  }),
  unusedService(BackgroundPolicy.BackgroundPolicy),
  unusedService(CheckpointDiffQuery.CheckpointDiffQuery),
  unusedService(NativeChildWorkQuery.NativeChildWorkQuery),
  unusedService(CommandOutputHub.CommandOutputHub),
  ThreadViewers.layer,
  unusedService(CodexInstallation.CodexInstallation, { managedDirectory: "/unused" }),
  unusedService(DeskRelay.DeskRelay),
  unusedService(DeviceService.DeviceService),
  unusedService(EnvironmentTheme.EnvironmentThemeService),
  unusedService(GitWorkflowService.GitWorkflowService),
  unusedService(HostResources.HostResources),
  unusedService(McpAppRequests.McpAppRequests),
  unusedService(McpSignIn.McpSignIn),
  unusedService(AgentMcpServers.AgentMcpServers),
  unusedService(ModelManifest.ModelManifest),
  unusedService(OrchestrationEventStore.OrchestrationEventStore),
  unusedService(Orchestrator.OrchestratorV2),
  unusedService(OtlpEndpointCheck.OtlpEndpointCheck),
  unusedService(PairingGrantStore.PairingGrantStore),
  unusedService(PeerLinks.PeerLinks),
  unusedService(PeerLinkRequests.PeerLinkRequests),
  unusedService(PeerThreadRelay.PeerThreadRelay),
  unusedService(PeerClientPairing.PeerClientPairing),
  unusedService(ThreadHandoff.ThreadHandoff),
  unusedService(PortScanner.PortDiscovery, { trackAgent: () => () => undefined }),
  unusedService(PreviewManager.PreviewManager),
  unusedService(ProcessDiagnostics.ProcessDiagnostics),
  unusedService(ProcessResourceMonitor.ProcessResourceMonitor),
  unusedService(ProjectCloneTracker.ProjectCloneTracker),
  unusedService(ProjectService.ProjectService),
  unusedService(ProjectSetupScriptRunner.ProjectSetupScriptRunner),
  unusedService(ProjectStore.ProjectStoreV2),
  unusedService(ProviderAuthService.ProviderAuthService),
  unusedService(ProviderInstallation.ProviderInstallation),
  unusedService(ProviderInstanceRegistry.ProviderInstanceRegistry),
  unusedService(ProviderLatestVersions.ProviderLatestVersions),
  unusedService(ProviderMaintenanceRunner.ProviderMaintenanceRunner),
  unusedService(ProviderSessionManager.ProviderSessionManagerV2),
  unusedService(PullRequestReviewGuideService.PullRequestReviewGuideService),
  unusedService(PullRequestService.PullRequestService),
  unusedService(IssueService.IssueService),
  unusedService(ThreadIssueService.ThreadIssueService),
  unusedService(IssueTrackerConnections.IssueTrackerConnections),
  unusedService(PullRequestSyncReactor.PullRequestSyncReactor),
  unusedService(RelayClient.RelayClient),
  unusedService(RepositoryIdentityResolver.RepositoryIdentityResolver),
  unusedService(ResourceTelemetry.ResourceTelemetry),
  unusedService(ReviewService.ReviewService),
  unusedService(ScheduledTasks.ScheduledTaskService),
  Workflows.layerDisabled,
  unusedService(WorkflowRuntime.WorkflowDefinitions),
  unusedService(SecretRequests.SecretRequests),
  unusedService(FeedbackStore.FeedbackStore),
  unusedService(SecretResolver.SecretResolver),
  unusedService(GuestShareService.GuestShareService),
  unusedService(ServerLifecycleEvents.ServerLifecycleEvents),
  unusedService(ServerRuntimeStartup.ServerRuntimeStartup),
  unusedService(ServerSelfUpdate.ServerSelfUpdate),
  unusedService(NpmRelease.NpmRelease),
  unusedService(SessionStore.SessionStore, {
    cookieName: "roles-rpc-test",
    legacyCookieName: undefined,
  }),
  unusedService(SourceControlDiscovery.SourceControlDiscovery),
  unusedService(SourceControlRepositoryService.SourceControlRepositoryService),
  unusedService(SourceControlSignIn.SourceControlSignIn),
  unusedService(StorageCleanup.StorageCleanup),
  unusedService(DatabaseStorage.DatabaseStorage),
  unusedService(TerminalManager.TerminalManager),
  unusedService(ThreadLaunchService.ThreadLaunchService),
  unusedService(ThreadManagement.ThreadManagementService),
  unusedService(ThreadSearch.ThreadSearch),
  unusedService(UsageService.UsageService),
  unusedService(VcsProvisioningService.VcsProvisioningService),
  unusedService(VcsStatusBroadcaster.VcsStatusBroadcaster),
  unusedService(WorkspaceEntries.WorkspaceEntries),
  unusedService(WorkspaceFolders.WorkspaceFolders),
  unusedService(TaskFolders.TaskFolders),
  unusedService(ThreadWorktreeRestore),
  unusedService(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites),
  unusedService(WorkspaceFileSystem.WorkspaceFileSystem),
  unusedService(WorktreeSetupTracker.WorktreeSetupTracker),
  unusedService(ExternalLauncher.ExternalLauncher),
  unusedService(ProviderRegistry.ProviderRegistry),
  unusedService(UsageLimitSources.UsageLimitSources),
  unusedService(RemoteOpenTargets.RemoteOpenTargets),
  unusedService(DirectEndpoints.DirectEndpoints),
  unusedService(ManagedProjectFolders.ManagedProjectFolders, { namedProjectsRoot: "/unused" }),
  unusedService(ThreadWorkspaceService.ThreadWorkspaceService),
  unusedService(ServerEnvironment.ServerEnvironment),
  unusedService(EnvironmentAuth.EnvironmentAuth),
  FeatureFlags.layerTest(),
);

const layerRpcTestBase = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
  unusedService(PreviewAutomationBroker.PreviewAutomationBroker),
  unusedService(ServerBrowser.ServerBrowser),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-roles-rpc-test-" })),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const rules = {
  orchestrator: { strategy: "role-table" },
  worker: { strategy: "role-table" },
  reviewer: { strategy: "author-keyed" },
  alternate_reviewer: { strategy: "author-keyed" },
  escalation: { strategy: "legacy-builder-keyed" },
  cu: [{ provider: "codex", model: "@cu", effort: null }],
};
const scopeFixture = {
  preset: "current",
  roles_sha256: "12345678".repeat(8),
  overrides: {},
  resolved: rules,
};
const showFixture = {
  schema: 1,
  host: "server",
  readOnly: true,
  revision: 7,
  scopes: {
    general: { ...scopeFixture, source: "general" },
    project: { ...scopeFixture, source: "project-default" },
  },
  desk: { scope: "general", roles_sha256: scopeFixture.roles_sha256 },
};
const catalogFixture = {
  schema: 1,
  readOnly: true,
  catalog: [
    {
      provider: "codex",
      model: "gpt-5.4",
      tier: "frontier",
      effort: { default: "high", min: "low", max: "xhigh" },
      availability: "available",
      availabilityNote: null,
    },
  ],
  providers: [{ provider: "codex", availability: "available", availabilityNote: null }],
};
const optionsFixture = {
  schema: 1,
  readOnly: true,
  scope: "project",
  roles: {
    orchestrator: {
      strategies: [{ id: "role-table" }],
      targets: [
        {
          provider: "gemini",
          tier: "orchestrator",
          resolvedModel: "gemini-pro-orchestrator-neon",
          availability: "available",
          availabilityNote: null,
          effort: null,
        },
      ],
    },
  },
};
const targetFixture = {
  schema: 1,
  readOnly: true,
  status: "available",
  chartVersion: 1,
  chartSha256: "abcdef01".repeat(8),
  updatedAt: "2026-12-14T16:13:00Z",
  invariants: ["Independent review stays mandatory."],
  decisions: [
    {
      id: "d-2026-12-14-general-most-room",
      decidedAt: "2026-12-14T16:13:00Z",
      decidedBy: "graham",
      channel: "t3-card",
      summary: "General uses the most-room Neon orchestrator.",
    },
  ],
  scopes: {
    project: {
      label: "Project default",
      source: "target-chart",
      roles: {
        opencode_mechanical: {
          decisionStatus: "decided",
          decisionId: "d-2026-12-14-general-most-room",
          rule: [{ provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "low" }],
          summary: "OpenCode mechanical job.",
          blockerIds: [],
          trialIds: [],
          notes: [],
        },
      },
    },
  },
  trials: [],
  backlogItems: [],
};
const gapsFixture = {
  schema: 1,
  readOnly: true,
  status: "available",
  degraded: false,
  evaluatedAt: "2026-12-14T16:15:00Z",
  liveRevision: 7,
  liveConfigStatus: "ok",
  chartVersion: 1,
  chartSha256: "abcdef01".repeat(8),
  scope: "project",
  summary: {
    matches: 1,
    gaps: 0,
    staged: 0,
    trialRoles: 0,
    blocked: 0,
    unknown: 0,
    activeTrials: 0,
    openItems: 0,
    needsGrahamCount: 0,
  },
  roleComparisons: [
    {
      id: "cmp:project:orchestrator",
      scope: "project",
      role: "orchestrator",
      status: "match",
      liveSummary: "role-table",
      targetSummary: "role-table",
      decisionStatus: "decided",
      decisionId: "d-2026-12-14-general-most-room",
      blockerIds: [],
      trialIds: [],
      error: null,
    },
  ],
  items: [],
  trials: [],
  sources: {
    "roles-config": { status: "ok", note: null },
    "target-chart": { status: "ok", note: null },
  },
};

const makeColdRoleRoutingClient = Effect.fn("test.makeColdRoleRoutingClient")(function* (
  scopes: ReadonlyArray<typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope>,
) {
  const calls: RoleRoutingCommand[] = [];
  const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
    Effect.sync(() => {
      calls.push(command);
      if (command.kind === "capabilities") {
        return {
          exitCode: 0,
          stdout: {
            schema: 1,
            capabilities: [
              "show-read-only",
              "catalog-options",
              "plan",
              "bindings-read-only",
              "target",
              "gaps",
            ],
          },
        };
      }
      if (command.kind === "snapshot") return { exitCode: 0, stdout: showFixture };
      if (command.kind === "catalog") return { exitCode: 0, stdout: catalogFixture };
      if (command.kind === "options")
        return { exitCode: 0, stdout: { ...optionsFixture, scope: command.scope } };
      if (command.kind === "bindings")
        return { exitCode: 0, stdout: { schema: 1, readOnly: true, bindings: [] } };
      if (command.kind === "target") return { exitCode: 0, stdout: targetFixture };
      if (command.kind === "gaps") return { exitCode: 0, stdout: gapsFixture };
      return null;
    }),
  );
  const services = Layer.mergeAll(
    layerUnusedRpcServices,
    Layer.succeed(RoleRoutingService, service),
  );
  const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
  const protocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(receive, write);
      const serialization = yield* RpcSerialization.RpcSerialization;
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => Queue.offer(responses, response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: serialization.codecFor,
      };
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));

  yield* RpcServer.make(roleRoutingGetViewRpcs, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("roles-rpc-fanout-test"),
          subject: "roles-rpc-fanout-test",
          method: "browser-session-cookie",
          scopes,
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );

  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  const callGetView = Effect.fn("test.callRoleRoutingGetViewWire")(function* (payload: unknown) {
    const id = String(nextRequestId++);
    yield* write(0, {
      _tag: "Request",
      id,
      tag: WS_METHODS.roleRoutingGetView,
      payload,
      headers: [],
    });
    const response = yield* Queue.take(responses);
    if (response._tag !== "Exit") {
      return yield* Effect.die(new Error(`Unexpected RPC response: ${response._tag}`));
    }
    if (response.exit._tag !== "Success") {
      return yield* Effect.fail(response.exit);
    }
    const wireJson = JSON.parse(JSON.stringify(response.exit.value)) as unknown;
    return yield* decodeRoleRoutingView(wireJson);
  });
  return { callGetView, calls };
});

describe("RoleRoutingService WS RPC dispatch", () => {
  it.effect(
    "skips catalog, options, and bindings on cold Target and Remaining requests through layerWsRpc wire serialization",
    () =>
      Effect.gen(function* () {
        // Cold Target request through registered layerWsRpc with read-only scope
        const targetHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationReadScope]);
        const targetView = yield* targetHarness.callGetView({
          scope: "project",
          include: ["target"],
        });
        expect(targetHarness.calls.some((call) => call.kind === "target")).toBe(true);
        expect(targetHarness.calls.some((call) => call.kind === "gaps")).toBe(false);
        expect(targetHarness.calls.some((call) => call.kind === "catalog")).toBe(false);
        expect(targetHarness.calls.some((call) => call.kind === "options")).toBe(false);
        expect(targetHarness.calls.some((call) => call.kind === "bindings")).toBe(false);
        expect(targetView.catalog).toBeNull();
        expect(targetView.options).toBeNull();
        expect(targetView.activeBindings).toBeUndefined();
        expect(targetView.gaps).toBeUndefined();
        expect(targetView.target?.status).toBe("available");
        if (targetView.target?.status === "available") {
          expect(targetView.target.chartSha256Prefix).toBe("abcdef01");
          expect(targetView.target.updatedAtEt).toContain("Dec 14, 2026");
          expect(targetView.target.scopes.project?.roles.opencode_mechanical?.rule).toEqual([
            { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", variant: "low" },
          ]);
        }

        // Cold Remaining (gaps) request through registered layerWsRpc with read-only scope
        const gapsHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationReadScope]);
        const gapsView = yield* gapsHarness.callGetView({
          scope: "project",
          include: ["gaps"],
        });
        expect(gapsHarness.calls).toContainEqual({ kind: "gaps", scope: "project" });
        expect(gapsHarness.calls.some((call) => call.kind === "target")).toBe(false);
        expect(gapsHarness.calls.some((call) => call.kind === "catalog")).toBe(false);
        expect(gapsHarness.calls.some((call) => call.kind === "options")).toBe(false);
        expect(gapsHarness.calls.some((call) => call.kind === "bindings")).toBe(false);
        expect(gapsView.catalog).toBeNull();
        expect(gapsView.options).toBeNull();
        expect(gapsView.activeBindings).toBeUndefined();
        expect(gapsView.target).toBeUndefined();
        expect(gapsView.gaps?.status).toBe("available");
        if (gapsView.gaps?.status === "available") {
          expect(gapsView.gaps.liveRevision).toBe(7);
        }

        // Cold Live request (no include) spawns catalog, options, and bindings, never target or gaps
        const liveHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationReadScope]);
        const liveView = yield* liveHarness.callGetView({
          scope: "project",
        });
        expect(liveHarness.calls.some((call) => call.kind === "target")).toBe(false);
        expect(liveHarness.calls.some((call) => call.kind === "gaps")).toBe(false);
        expect(liveHarness.calls.some((call) => call.kind === "catalog")).toBe(true);
        expect(liveHarness.calls.some((call) => call.kind === "options")).toBe(true);
        expect(liveHarness.calls.some((call) => call.kind === "bindings")).toBe(true);
        expect(liveView.target).toBeUndefined();
        expect(liveView.gaps).toBeUndefined();

        // Authorization runs through layerWsRpc: a session lacking read scope is rejected before spawning router commands
        const deniedHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationOperateScope]);
        const deniedExit = yield* Effect.exit(
          deniedHarness.callGetView({
            scope: "project",
            include: ["gaps"],
          }),
        );
        expect(Exit.isFailure(deniedExit)).toBe(true);
        expect(deniedHarness.calls).toEqual([]);
      }).pipe(Effect.provide(layerRpcTestBase), Effect.scoped),
  );
});
