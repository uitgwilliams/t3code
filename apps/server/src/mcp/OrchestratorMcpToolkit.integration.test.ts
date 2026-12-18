import * as NodeURL from "node:url";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  type ModelSelection,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpTaskResponse,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ProviderOptionDescriptor,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer, Toolkit } from "effect/ai";

import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  liveThreadsLayer,
} from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const legacySendToolkit = Toolkit.make(
  OrchestratorToolkit.tools.t3_thread_send.setParameters(
    OrchestratorMcpThreadSendInput.mapFields(({ logicalRequestId: _, ...fields }) => fields),
  ),
  OrchestratorToolkit.tools.t3_thread_read.setParameters(
    OrchestratorMcpThreadReadInput.mapFields(({ messageId: _, ...fields }) => fields),
  ),
);
const layerLegacySend = McpHttpServer.toolkitRegistration(
  legacySendToolkit,
  McpToolAccess.toLayer(legacySendToolkit, {
    t3_thread_read: McpToolAccess.readsHistory(() =>
      Effect.die("A receipt lookup must never invoke the legacy history handler."),
    ),
    t3_thread_send: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
    ),
  }),
).pipe(
  Layer.provide(OrchestratorMcpService.layer),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const logicalSendSource = descriptorOf("environment-mcp-logical-source", "Laptop");
const logicalSendDestination = descriptorOf("environment-mcp-logical-destination", "Peer");
const logicalSendThreadId = ThreadId.make("thread:logical-send-destination");
const logicalSendInput = {
  threadId: logicalSendThreadId,
  message: "Once.",
  logicalRequestId: "send-once",
};
const logicalSendCaller = (
  caller: string,
  session = caller,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: logicalSendSource.environmentId,
  requestNamespace: `provider-session:${session}`,
  thread: {
    threadId: ThreadId.make(caller),
    providerSessionId: `provider-session:${session}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

it.effect.each(["current", "legacy"] as const)(
  "scopes a %s peer's logical send to the source thread across provider sessions",
  (version) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sends = yield* Ref.make<ReadonlyArray<CommandId>>([]);
        const linkSession = yield* Ref.make("");
        const shell = Ref.get(linkSession).pipe(
          Effect.map((sessionId) => ({
            ...liveThreadShell(logicalSendThreadId, { runtimeMode: "auto" }),
            linkOrigin: { sessionId, label: "T3 Code · Laptop" },
          })),
        );
        const layerTools = (version === "legacy" ? layerLegacySend : layerOrchestratorToolkit).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              ServerSettings.layerTest(),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => shell,
                getProjectThreadRecords: () => shell.pipe(Effect.map(idleThreadProjection)),
                sendToThread: ({ commandId }) =>
                  Ref.update(sends, (ids) => [...ids, commandId]).pipe(
                    Effect.as({
                      run: { id: RunId.make("run:logical-send"), status: "running" },
                      delivery: "started",
                    } as never),
                  ),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({}),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(PeerForwarding.PeerForwarding)({}),
              Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
              Layer.mock(PeerLinks.PeerLinks)({}),
              HandoffTestkit.layerUnused,
            ),
          ),
        );
        const peer = yield* servePeer(logicalSendDestination, layerTools);
        const linking = yield* Layer.build(layerLinkingEnvironment(logicalSendSource));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), peer, "auto");
        yield* Ref.set(linkSession, (yield* peer.linkedSessions)[0]!.sessionId);

        const forwarding = PeerForwarding.layer.pipe(
          Layer.provide(liveThreadsLayer),
          Layer.provide(Layer.succeedContext(linking)),
        );
        yield* Effect.gen(function* () {
          const service = yield* PeerForwarding.PeerForwarding;
          const send = (caller: string, session?: string) =>
            service.call(
              logicalSendCaller(caller, session),
              OrchestratorToolkit.tools.t3_thread_send,
              logicalSendDestination.environmentId,
              logicalSendInput,
            );
          const first = yield* send("thread:logical-send-before");
          const retry = yield* send("thread:logical-send-before", "rotated");
          expect(retry).toEqual(first);
          const separate = yield* send("thread:logical-send-other");
          expect(separate.messageId).not.toEqual(first.messageId);
          const dispatched = yield* Ref.get(sends);
          expect(dispatched).toHaveLength(version === "legacy" ? 3 : 2);
          if (version === "legacy") expect(dispatched[1]).toEqual(dispatched[0]);

          const read = service.call(
            logicalSendCaller("thread:logical-send-before"),
            OrchestratorToolkit.tools.t3_thread_read,
            logicalSendDestination.environmentId,
            { threadId: logicalSendThreadId, messageId: first.messageId },
          );
          if (version === "legacy") {
            const refusal = yield* Effect.flip(read);
            expect(refusal.code).toBe("invalid_request");
            expect(refusal.message).toContain('Unknown argument "messageId"');
          } else {
            expect(yield* read).toMatchObject({
              threadId: logicalSendThreadId,
              messageId: first.messageId,
              receipt: null,
            });
          }
        }).pipe(Effect.provide(forwarding));
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not retry a logical send when the peer reply is lost", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const lost = PeerMcpClient.transportFailure.replyLost;
    const forwarding = PeerForwarding.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          liveThreadsLayer,
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: () =>
              Ref.update(attempts, (count) => count + 1).pipe(Effect.andThen(Effect.fail(lost))),
          }),
          Layer.mock(PeerLinks.PeerLinks)({ disabled: undefined }),
        ),
      ),
    );
    const failure = yield* Effect.gen(function* () {
      const service = yield* PeerForwarding.PeerForwarding;
      return yield* service
        .call(
          logicalSendCaller("thread:logical-send-before"),
          OrchestratorToolkit.tools.t3_thread_send,
          logicalSendDestination.environmentId,
          logicalSendInput,
        )
        .pipe(Effect.flip);
    }).pipe(Effect.provide(forwarding));
    expect(failure).toBe(lost);
    expect(yield* Ref.get(attempts)).toBe(1);
  }),
);

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";
const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);
const longFollowupResult = "Long delegated follow-up line. ".repeat(1_500);

const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeTaskResponse = Schema.decodeUnknownEffect(OrchestratorMcpTaskResponse);
const decodeThreadInterruptResult = Schema.decodeUnknownEffect(
  OrchestratorMcpThreadInterruptResult,
);
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../orchestration-v2/testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(
  function* (followupResult: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(NodeURL.fileURLToPath(delegatedTaskStatusTranscriptFile));
    // The recording names the parent, then the child, after the fixture's titles; this test's differ.
    const threadNames = ["MCP replay parent", delegatedPrompt];
    const transcript = yield* decodeProviderReplayNdjson(
      text
        .replaceAll(queuedFollowupResult, followupResult)
        .replace(
          /"name":"Replay fixture: delegated_task_status"/g,
          () => `"name":${JSON.stringify(threadNames.shift())}`,
        ),
    );
    // The recording ends when the recorder closes the app-server while the parent
    // turn is still open. This test keeps acting as that parent afterwards, and
    // replaying the exit would kill the shared process and fail the parent run.
    const entries = transcript.entries.filter((entry) => entry.type !== "runtime_exit");
    const completedIndex = entries.findIndex(
      (entry) => entry.type === "emit_inbound" && entry.label === "child.original.turn/completed",
    );
    if (completedIndex !== -1) {
      entries.splice(completedIndex, 0, {
        type: "emit_inbound",
        label: "child.original.thread/tokenUsage/updated",
        frame: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "019f1000-0000-7000-8000-000000000003",
            turnId: "019f1000-0000-7000-8000-000000000004",
            tokenUsage: {
              total: {
                totalTokens: 1245,
                inputTokens: 1200,
                cachedInputTokens: 300,
                cacheWriteInputTokens: 0,
                outputTokens: 45,
                reasoningOutputTokens: 10,
              },
              last: {
                totalTokens: 1245,
                inputTokens: 1200,
                cachedInputTokens: 300,
                cacheWriteInputTokens: 0,
                outputTokens: 45,
                reasoningOutputTokens: 10,
              },
              modelContextWindow: 258400,
            },
          },
        },
      });
    }
    return {
      ...transcript,
      entries,
    };
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function makeProviderSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
  readonly usageLimits?: ServerProvider["usageLimits"];
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    ...(input.usageLimits === undefined ? {} : { usageLimits: input.usageLimits }),
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities:
          input.optionDescriptors === undefined
            ? null
            : { optionDescriptors: input.optionDescriptors },
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerMemorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const stored = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = stored.get(name);
        if (existing) return existing;
        const value = new Uint8Array(bytes).fill(7);
        stored.set(name, value);
        return value;
      }),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
});

const layerUnusedScheduledTaskStub = Layer.succeed(
  ScheduledTaskService.ScheduledTaskService,
  ScheduledTaskService.ScheduledTaskService.of({
    list: () => Effect.succeed({ tasks: [] }),
    find: () => Effect.succeed(null),
    findSettled: () => Effect.succeed(null),
    subscribeList: () => Stream.succeed({ tasks: [] }),
    upsert: () => Effect.die("ScheduledTaskService.upsert is unused in this test"),
    setEnabled: () => Effect.die("ScheduledTaskService.setEnabled is unused in this test"),
    delete: () => Effect.die("ScheduledTaskService.delete is unused in this test"),
    deleteForThread: () => Effect.die("unused in this test"),
    moveThreadTasks: () => Effect.die("unused in this test"),
    runNow: () => Effect.die("ScheduledTaskService.runNow is unused in this test"),
    listRuns: () => Effect.die("unused in this test"),
    rotateWebhookToken: () => Effect.die("unused in this test"),
    listWebhookDeliveries: () => Effect.die("unused in this test"),
    getWebhookDelivery: () => Effect.die("unused in this test"),
    triggerWebhook: () => Effect.die("unused in this test"),
  }),
);

describe("orchestrator MCP toolkit", () => {
  it.live.each([
    { label: "distinct", result: queuedFollowupResult, latestSummary: queuedFollowupResult },
    { label: "long", result: longFollowupResult, latestSummary: longFollowupResult },
    {
      label: "tail-only",
      result: longFollowupResult,
      latestSummary: longFollowupResult,
      tailOnly: true,
    },
  ])("reports $label child results", ({ result, latestSummary, tailOnly }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("delegated-task-status");
      const rawTranscript = yield* readDelegatedTaskStatusTranscript(result);
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(rawTranscript, cwd),
      );
      const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
        {
          name: "delegated-task-status/codex",
          transcript,
          commands: [],
          runtimePolicyOverride: { cwd },
        },
        CodexOrchestratorReplayHarness,
        // The transcript ends before the parent's wake, so wakes are dropped.
        {
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            { offer: () => Effect.void, take: Effect.never },
          ),
        },
      );
      // SQL spans carry no bound parameters, so this records which thread each tool read.
      const threadRecordReads: Array<{
        readonly threadId: ThreadId;
        readonly fields: ReadonlyArray<string>;
      }> = [];
      const layerOrchestration = Layer.merge(
        layerOrchestrator,
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const service = yield* ThreadManagementService.ThreadManagementService;
            return ThreadManagementService.ThreadManagementService.of({
              ...service,
              getThreadRecords: (threadId, fields, filter) =>
                Effect.sync(() => threadRecordReads.push({ threadId, fields })).pipe(
                  Effect.andThen(service.getThreadRecords(threadId, fields, filter)),
                ),
            });
          }),
        ).pipe(
          Layer.provide(
            ThreadManagementService.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ),
            ),
          ),
        ),
      );
      const cachedUsageLimits: NonNullable<ServerProvider["usageLimits"]> = {
        checkedAt: "2026-06-17T00:00:00.000Z",
        credentialFingerprint: "account-a",
        windows: [
          {
            id: "session",
            kind: "session",
            label: "5h limit",
            usedPercent: 42,
            resetsAt: "2026-06-17T05:00:00.000Z",
            windowDurationMins: 300,
          },
        ],
      };
      let usageLimitsRefreshes = 0;
      let cachedAccount = "account-a";
      const layerProviderRegistry = Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          return ProviderRegistry.ProviderRegistry.of({
            ...registry,
            getProviders: registry.getProviders.pipe(
              Effect.map((providers) =>
                providers.map((provider) =>
                  cachedAccount === "account-a"
                    ? provider
                    : {
                        ...provider,
                        auth: { ...provider.auth, email: "account-b@example.com" },
                        usageLimits: { ...cachedUsageLimits, credentialFingerprint: cachedAccount },
                      },
                ),
              ),
            ),
            refreshUsageLimits: (provider) =>
              Effect.sync(() => {
                usageLimitsRefreshes += 1;
              }).pipe(Effect.andThen(registry.refreshUsageLimits(provider))),
          });
        }),
      ).pipe(
        Layer.provide(
          ProviderRegistryMock.layer([
            makeProviderSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: codexModel,
              usageLimits: cachedUsageLimits,
            }),
          ]),
        ),
      );
      const layerTest = layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(layerOrchestration),
        Layer.provide(
          CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript).pipe(
            Layer.provide(McpProviderSessions.layer),
          ),
        ),
        Layer.provide(layerProviderRegistry),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerUnusedScheduledTaskStub),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
        ),
        Layer.provideMerge(
          SecretRequests.layer.pipe(
            Layer.provide(layerMemorySecretStore),
            Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
            Layer.provide(layerOrchestration),
          ),
        ),
        Layer.provide(
          Layer.merge(
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            HandoffTestkit.layerUnused,
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const parentCreate = yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:create"),
          threadId: parentThreadId,
          projectId,
          title: "MCP replay parent",
          modelSelection: codexSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:start"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:mcp-replay-parent:start"),
          text: parentPrompt,
          attachments: [],
          modelSelection: codexSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: parentCreate.sequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Parent provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replay"),
          requestNamespace: "mcp-provider-session-replay-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "mcp-provider-session-replay-parent",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const delegationStartSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const delegateArgs = {
          task: delegatedPrompt,
          target: {
            providerInstanceId: codexInstanceId,
            model: codexModel,
          },
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
        };
        const delegatedCall = yield* invoke("delegate_task", delegateArgs);
        const delegatedStart = yield* decodeTaskResponse(delegatedCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(delegatedStart.childRunId).not.toBeNull();
        expect(delegatedStart.link).toContain(delegatedStart.childThreadId);
        expect(delegatedStart).not.toHaveProperty("childNodeId");
        expect(delegatedStart).not.toHaveProperty("options");
        expect(delegatedStart).not.toHaveProperty("turnTokenUsage");
        expect(delegatedStart).not.toHaveProperty("usageLimits");
        const fullDelegate = yield* invoke("delegate_task", { ...delegateArgs, detail: "full" });
        expect(fullDelegate.structuredContent).toMatchObject({
          taskId: delegatedStart.taskId,
          childThreadId: delegatedStart.childThreadId,
          childRunId: delegatedStart.childRunId,
          childNodeId: delegatedStart.taskId,
          providerInstanceId: codexInstanceId,
        });
        expect(fullDelegate.structuredContent).not.toHaveProperty("usageLimits");
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: delegationStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "context-transfer.created" &&
                stored.event.payload.type === "subagent_result" &&
                stored.event.payload.sourceThreadId === delegatedStart.childThreadId &&
                stored.event.payload.sourcePoint.runId === delegatedStart.childRunId,
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Delegated result transfer was not created."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const delegatedStatusCall = yield* invoke("task_status", {
          taskId: delegatedStart.taskId,
          detail: "full",
        });
        const delegated = yield* decodeDelegateTaskResult(
          delegatedStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        const expectedTurnTokenUsage = {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 1200,
          cachedInputTokens: 300,
          outputTokens: 45,
          reasoningTokens: 10,
          hasSubagents: false,
        };
        expect(delegated).toMatchObject({
          status: "completed",
          summary: delegatedResult,
          providerInstanceId: codexInstanceId,
          hasPendingChildRuns: false,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
          turnTokenUsage: expectedTurnTokenUsage,
        });
        expect(delegated).not.toHaveProperty("usageLimits");
        expect(delegated.resultContextTransferId).not.toBeNull();
        cachedAccount = "account-b";
        const statusAfterAccountSwitch = yield* invoke("task_status", {
          taskId: delegated.taskId,
          detail: "full",
        });
        expect(statusAfterAccountSwitch.structuredContent).toMatchObject({
          taskId: delegated.taskId,
          turnTokenUsage: expectedTurnTokenUsage,
        });
        expect(statusAfterAccountSwitch.structuredContent).not.toHaveProperty("usageLimits");
        expect(usageLimitsRefreshes).toBe(0);
        // Readers tolerate unknown keys on delegate_task / task_status results.
        yield* decodeDelegateTaskResult({
          ...(delegatedStatusCall.structuredContent as Record<string, unknown>),
          futureUnknownField: { nested: true },
        }).pipe(Effect.orDie);
        yield* decodeTaskResponse({
          ...(delegatedCall.structuredContent as Record<string, unknown>),
          futureUnknownField: "ignored",
        }).pipe(Effect.orDie);

        const delegatedChild = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
        expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
        const followupStartSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const runningFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: cancellationPrompt,
          clientRequestId: "delegated-child-replay-running-1",
        });
        const runningFollowup = yield* decodeThreadSendResult(
          runningFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: followupStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const queuedFollowupInput = {
          threadId: localChild(delegated.childThreadId),
          message: queuedFollowupPrompt,
          mode: "queue",
          logicalRequestId: "delegated-child-replay-queued-1",
        };
        const queuedFollowupCall = yield* invoke("t3_thread_send", queuedFollowupInput);
        const queuedFollowupRetry = yield* invoke("t3_thread_send", queuedFollowupInput);
        expect(queuedFollowupRetry.structuredContent).toEqual(queuedFollowupCall.structuredContent);
        const queuedFollowup = yield* decodeThreadSendResult(
          queuedFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(queuedFollowup).toMatchObject({
          status: "queued",
          delivery: "queued",
        });

        const pendingProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        const followupTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter(
          (task) => task.childThreadId === delegated.childThreadId && task.id !== delegated.taskId,
        );
        expect(followupTasks).toHaveLength(2);
        expect(followupTasks.every((task) => task.result === null)).toBe(true);
        expect(followupTasks.map((task) => task.id)).toEqual([
          runningFollowup.taskId,
          queuedFollowup.taskId,
        ]);
        expect(pendingProjection.runs.find((run) => run.id === delegated.childRunId)?.status).toBe(
          "completed",
        );
        expect(pendingProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "running",
        );
        expect(pendingProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "queued",
        );
        expect(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
            (run) => run.status === "running",
          ),
        ).toBe(true);

        const recordReadCountBefore = threadRecordReads.length;
        const pendingStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
          detail: "full",
        });
        const pendingStatus = yield* decodeDelegateTaskResult(
          pendingStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(
          threadRecordReads
            .slice(recordReadCountBefore)
            .some(({ fields }) => fields.includes("turnItems")),
        ).toBe(false);
        expect(pendingStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: true,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });

        const compactStatus = yield* invoke("task_status", { taskId: delegated.taskId });
        const runningRun = pendingProjection.runs.find((run) => run.id === runningFollowup.runId);
        expect(runningRun?.startedAt).not.toBeNull();
        expect(compactStatus.structuredContent).toMatchObject({
          runs: expect.arrayContaining([
            {
              runId: runningFollowup.runId,
              startedAt: DateTime.formatIso(runningRun!.startedAt!),
              endedAt: null,
            },
            { runId: queuedFollowup.runId, startedAt: null, endedAt: null },
          ]),
        });

        const finalSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const interruptCall = yield* invoke("t3_thread_interrupt", {
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
          clientRequestId: "interrupt-delegated-child-replay-1",
        });
        const interrupt = yield* decodeThreadInterruptResult(interruptCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(interrupt).toMatchObject({
          runId: runningFollowup.runId,
          status: "interrupt_requested",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedFollowup.runId &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Queued follow-up did not complete."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const finalProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(finalProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "interrupted",
        );
        expect(finalProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "completed",
        );
        expect(
          finalProjection.turnItems.find(
            (item) => item.runId === runningFollowup.runId && item.type === "run_interrupt_result",
          ),
        ).toMatchObject({
          message: "Stopped by an agent: Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === followupTasks[1]!.id &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up task did not settle."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
        ).toBe("interrupted");
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
        ).toMatchObject({
          status: "completed",
          result,
        });
        expect(
          finishedParent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === delegated.childThreadId,
          ),
        ).toHaveLength(3);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const finalStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
          detail: "full",
        });
        const finalStatus = yield* decodeDelegateTaskResult(finalStatusCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(finalStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: false,
          latestTerminalRunId: queuedFollowup.runId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: latestSummary,
          runs: finalProjection.runs.map((run) => ({
            runId: run.id,
            startedAt: DateTime.formatIso(run.startedAt!),
            endedAt: DateTime.formatIso(run.completedAt!),
          })),
        });
        const followupTransfer = finishedParent.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourcePoint.runId === queuedFollowup.runId,
        );
        expect(followupTransfer).toBeDefined();
        expect(finalStatus.latestTerminalResultContextTransferId).toBe(followupTransfer?.id);
        expect(finalStatus.latestTerminalResultContextTransferId).not.toBe(
          delegated.resultContextTransferId,
        );
        const transferReads: Array<string> = [];
        const messageReads: Array<string> = [];
        const runReads: Array<string> = [];
        const projectionTableReads: Array<string> = [];
        const acknowledgementReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query !== "string") return;
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                if (
                  parent.name === "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution"
                ) {
                  acknowledgementReads.push(query);
                  break;
                }
                parent = Option.getOrUndefined(parent.parent);
              }
              for (const [, table] of query.matchAll(/FROM orchestration_v2_projection_(\w+)/gi)) {
                projectionTableReads.push(table!);
              }
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)) {
                transferReads.push(query);
              }
              if (/SELECT\s+payload_json\s+FROM orchestration_v2_projection_runs/i.test(query)) {
                runReads.push(query);
              }
              if (
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const wait = yield* invoke(
          "t3_thread_wait",
          { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(wait.isError).not.toBe(true);
        const expectedWait = {
          threadId: delegated.childThreadId,
          runId: queuedFollowup.runId,
          status: "completed",
          timedOut: false,
        };
        expect(wait.structuredContent).toEqual(expectedWait);
        expect(messageReads).toEqual([]);
        expect(transferReads).toHaveLength(0);
        const settledWait = yield* invoke(
          "t3_thread_wait",
          {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            untilDelegatedWorkSettled: true,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(settledWait.isError).not.toBe(true);
        expect(settledWait.structuredContent).toMatchObject({
          ...expectedWait,
          resultRun: { runId: queuedFollowup.runId, status: "completed" },
        });
        expect(messageReads.length).toBeGreaterThan(0);
        expect(
          messageReads.filter((query) => query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        // The pending-work guard reads once before selection and again to validate the chosen run.
        const pendingWorkReads = messageReads.filter(
          (query) => !query.includes("$.notification.source.kind"),
        );
        expect(pendingWorkReads).toHaveLength(2);
        expect(pendingWorkReads[1]).toBe(pendingWorkReads[0]);
        const receiptInput = {
          threadId: localChild(delegated.childThreadId),
          messageId: queuedFollowup.messageId,
        };
        const receiptRead = yield* invoke("t3_thread_read", receiptInput);
        expect(receiptRead.isError).not.toBe(true);
        expect(receiptRead.structuredContent).toMatchObject({
          threadId: receiptInput.threadId,
          messageId: receiptInput.messageId,
          receipt: {
            state: "committed",
            consumption: "unknown",
            payloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
            senderThreadId: parentThreadId,
          },
        });
        expect(receiptRead.structuredContent).not.toHaveProperty("items");
        expect(JSON.stringify(receiptRead.structuredContent)).not.toContain(queuedFollowupPrompt);
        const afterReceipt = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterReceipt.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const missingInput = { ...receiptInput, messageId: "message:unknown" };
        const missing = yield* invoke("t3_thread_read", missingInput);
        expect(missing.structuredContent).toMatchObject({
          ...missingInput,
          receipt: null,
          note: expect.stringContaining("send may have happened"),
        });
        const deniedScope = { ...invocation, capabilities: new Set<never>() };
        const denied = yield* invoke("t3_thread_read", receiptInput, deniedScope);
        const deniedMissing = yield* invoke("t3_thread_read", missingInput, deniedScope);
        expect(denied.isError).toBe(true);
        expect(denied.content).toEqual(deniedMissing.content);
        const parentlessRead = yield* invoke(
          "t3_thread_read",
          {
            threadId: delegated.childThreadId,
            limit: 100,
            maxCharsPerItem: result === "😀" ? 1 : 50_000,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(parentlessRead.isError).not.toBe(true);
        expect(transferReads).toHaveLength(0);
        const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterParentlessRead.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        if (tailOnly) {
          const finalItem = finalProjection.turnItems.find(
            (item) => item.runId === queuedFollowup.runId && item.type === "assistant_message",
          );
          expect(finalItem).toBeDefined();
          const textOffset = result.length - 30;
          const tail = yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.id,
            textOffset,
          });
          const tailPage = yield* decodeThreadRead(tail.structuredContent);
          expect(tailPage.items).toMatchObject([
            { text: result.slice(textOffset), textTruncated: false },
          ]);
          expect(tailPage.items[0]?.nextTextOffset).toBeUndefined();
          const status = yield* invoke("task_status", { taskId: queuedFollowup.taskId });
          expect(status.structuredContent).not.toHaveProperty("summaryAlreadyRead");
          expect(status.structuredContent).toMatchObject({ status: "completed", summary: result });
          return;
        }

        const read = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 100,
          ...(result === "😀" ? { maxCharsPerItem: 1 } : {}),
        }).pipe(Effect.withTracer(tracer));
        expect(read.isError).not.toBe(true);
        expect(transferReads.length).toBeGreaterThan(0);
        const firstPage = yield* decodeThreadRead(read.structuredContent);
        const finalItem = firstPage.items.find((item) => item.text === result.slice(0, 500));
        expect(finalItem).toBeDefined();
        const paginated = result.length > 500;
        if (paginated) {
          yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: result.length,
          });
        } else {
          expect(read.structuredContent).toEqual(parentlessRead.structuredContent);
        }
        let text = finalItem!.text ?? "";
        let nextTextOffset = finalItem?.nextTextOffset ?? null;
        while (nextTextOffset !== null) {
          const beforeContinuation = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            beforeContinuation.subagents.find((task) => task.id === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const continuation = yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: nextTextOffset,
            maxCharsPerItem: 50_000,
          }).pipe(Effect.withTracer(tracer));
          const nextPage = yield* decodeThreadRead(continuation.structuredContent);
          text += nextPage.items[0]?.text ?? "";
          nextTextOffset = nextPage.items[0]?.nextTextOffset ?? null;
        }
        expect(text).toBe(result);
        // The acknowledgement reads the task and its spawning run by id, not the parent's history.
        if (!paginated) expect(acknowledgementReads.length).toBeGreaterThan(0);
        expect(
          acknowledgementReads.filter(
            (query) =>
              /FROM orchestration_v2_projection_(nodes|run_attempts)\b/.test(query) ||
              (/FROM orchestration_v2_projection_runs\b/.test(query) &&
                !query.includes("AND run_id IN")) ||
              (/FROM orchestration_v2_projection_subagents\b/.test(query) &&
                !query.includes("AND subagent_id IN")),
          ),
        ).toEqual([]);
        const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterRead.subagents.find((task) => task.id === queuedFollowup.taskId)?.completionDelivery
            ?.state,
        ).toBe(paginated ? "claimed" : "acknowledged");

        const messageReadsBeforeCapabilities = messageReads.length;
        const tableReadsBeforeCapabilities = projectionTableReads.length;
        const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
          Effect.withTracer(tracer),
        );
        expect(capabilities.isError).not.toBe(true);
        expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        // The caller check reads only the thread row, never its history.
        expect(new Set(projectionTableReads.slice(tableReadsBeforeCapabilities))).toEqual(
          new Set(["threads"]),
        );
        const runReadsBeforeStatus = runReads.length;
        const transferReadsBeforeStatus = transferReads.length;
        const threadRecordReadsBeforeStatus = threadRecordReads.length;
        const statusAgain = yield* invoke("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
        );
        expect(statusAgain.isError).not.toBe(true);
        expect(statusAgain.structuredContent).toMatchObject({
          taskId: delegated.taskId,
          status: "completed",
          summaryAlreadyRead: true,
          latestTerminalRunId: queuedFollowup.runId,
          ...(latestSummary === null ? {} : { latestTerminalSummary: latestSummary }),
          turnTokenUsage: expectedTurnTokenUsage,
        });
        expect(statusAgain.structuredContent).not.toHaveProperty("summary");
        expect(statusAgain.structuredContent).not.toHaveProperty("workState");
        // A task wait reads result transfers and runs from the child; the parent's stay unread.
        expect(runReads).toHaveLength(runReadsBeforeStatus + 1);
        expect(transferReads).toHaveLength(transferReadsBeforeStatus + 1);
        expect(
          threadRecordReads
            .slice(threadRecordReadsBeforeStatus)
            .filter(({ fields }) => fields.includes("runs") || fields.includes("contextTransfers"))
            .map(({ threadId }) => threadId),
        ).toEqual([delegated.childThreadId]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});
