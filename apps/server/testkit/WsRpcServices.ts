import * as WrappedService from "../src/wrapped/WrappedService.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as Context from "effect/Context";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

import * as AssetSigner from "../src/assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../src/assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../src/auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "../src/checkpointing/CheckpointDiffQuery.ts";
import * as NpmRelease from "../src/cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../src/cloud/selfUpdate.ts";
import * as ServerConfigModule from "../src/config.ts";
import * as DeskRelay from "../src/desk/DeskRelay.ts";
import * as DeviceService from "../src/device/DeviceService.ts";
import * as ProcessDiagnostics from "../src/diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../src/diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../src/diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "../src/environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../src/environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../src/environmentTheme.ts";
import * as FeedbackStore from "../src/feedback/FeedbackStore.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import * as GuestShareService from "../src/guest/GuestShareService.ts";
import * as IssueService from "../src/issue/IssueService.ts";
import * as IssueTrackerConnections from "../src/issue/IssueTrackerConnections.ts";
import * as Keybindings from "../src/keybindings.ts";
import * as AgentMcpServers from "../src/mcp/AgentMcpServers.ts";
import * as PreviewAutomationBroker from "../src/mcp/PreviewAutomationBroker.ts";
import * as McpAppRequests from "../src/mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../src/mcpApps/McpSignIn.ts";
import * as OtlpEndpointCheck from "../src/observability/OtlpEndpointCheck.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as NativeChildWorkQuery from "../src/orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestSyncReactor from "../src/orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssueService from "../src/orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as PeerClientPairing from "../src/peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "../src/peer/PeerLinkRequests.ts";
import * as PeerLinks from "../src/peer/PeerLinks.ts";
import * as PeerThreadRelay from "../src/peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "../src/peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "../src/persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as PreviewManager from "../src/preview/Manager.ts";
import * as PortScanner from "../src/preview/PortScanner.ts";
import * as ServerBrowser from "../src/preview/ServerBrowser.ts";
import * as ExternalLauncher from "../src/process/externalLauncher.ts";
import * as AgentSessionImporter from "../src/project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../src/project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../src/project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../src/project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "../src/provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "../src/provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../src/provider/CodexInstallation.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ModelManifest from "../src/provider/ModelManifest.ts";
import * as ProviderAuthService from "../src/provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as ProviderInstallation from "../src/provider/providerInstallation.ts";
import * as ProviderMaintenanceRunner from "../src/provider/providerMaintenanceRunner.ts";
import * as PullRequestReviewGuideService from "../src/pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as HostResources from "../src/resourceTelemetry/HostResources.ts";
import * as MonitorsService from "../src/monitors/MonitorsService.ts";
import * as ResourceTelemetry from "../src/resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../src/review/ReviewService.ts";
import * as ScheduledTasks from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "../src/secrets/SecretCheck.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "../src/serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../src/serverRuntimeStartup.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as BuiltInDrivers from "../src/sourceControl/builtInDrivers.ts";
import * as SourceControlDiscovery from "../src/sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../src/sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "../src/storageCleanup.ts";
import * as AnalyticsService from "../src/telemetry/AnalyticsService.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";
import * as TriageService from "../src/triage/TriageService.ts";
import * as UsageLimitSources from "../src/usage/UsageLimitSources.ts";
import * as UsageService from "../src/usage/UsageService.ts";
import * as VcsProvisioningService from "../src/vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../src/workflows/WorkflowRuntime.ts";
import * as Workflows from "../src/workflows/Workflows.ts";
import { ThreadWorktreeRestore } from "../src/workspace/restoreMissingWorktree.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- Test harness mounts layerWsRpc which requires LayoutCommandApprovalWrites.
import * as LayoutCommandApprovalWrites from "../src/workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../src/workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as HomeWidgets from "../src/homeWidgets.ts";

export const unusedService = <I, S extends object>(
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

export const layerUnusedRpcServices = Layer.mergeAll(
  unusedService(WrappedService.WrappedService),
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
  unusedService(CheckpointStore.CheckpointStore),
  unusedService(HomeWidgets.HomeWidgetService),
  unusedService(McpProviderSessions.McpProviderSessions),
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
  unusedService(MonitorsService.MonitorsService),
  unusedService(ReviewService.ReviewService),
  unusedService(ScheduledTasks.ScheduledTaskService),
  Layer.succeed(Workflows.Workflows, Workflows.disabled),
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

export const layerRpcTestBase = Layer.mergeAll(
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
