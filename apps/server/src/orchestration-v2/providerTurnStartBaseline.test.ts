import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  CommandId,
  EventId,
  ProjectId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { findBaselineSourceOrdinal } from "./ProviderTurnStartService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderTurnStartFixtures from "../../testkit/ProviderTurnStartFixtures.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import { WORKTREE_ROOT_MARKER } from "../worktreeRootGuard.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as CommandOutputRecorder from "../../testkit/CommandOutputRecorder.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

const now = DateTime.makeUnsafe(0);
const threadId = ThreadId.make("baseline");
const instanceId = ProviderInstanceId.make("codex");

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  checkpointId: CheckpointId | null = null,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test-model" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId,
    contextHandoffId: null,
  };
}

const checkpointId = CheckpointId.make("checkpoint-1");
const completed = run(1, "completed", checkpointId);
const cancelled = run(2, "cancelled");
const checkpoint: OrchestrationV2Checkpoint = {
  id: checkpointId,
  threadId,
  scopeId: CheckpointScopeId.make("scope"),
  runId: completed.id,
  nodeId: NodeId.make("node-1"),
  parentCheckpointId: null,
  ordinalWithinScope: 1,
  appRunOrdinal: 1,
  ref: CheckpointRef.make("refs/test/baseline"),
  status: "ready",
  files: [],
  capturedAt: now,
};

function promoted(owner: number, messageOrdinal = 2): OrchestrationV2TurnItem {
  return {
    type: "user_message",
    id: TurnItemId.make(`promoted-${messageOrdinal}`),
    threadId,
    runId: RunId.make(`run-${owner}`),
    messageId: MessageId.make(`message-${messageOrdinal}`),
    createdBy: "user",
    creationSource: "web",
    inputIntent: "promoted_queued_to_steer",
    text: "Queued follow-up",
    attachments: [],
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: messageOrdinal,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: now,
    updatedAt: now,
  };
}

it.effect.each([
  { label: "a queued message steered into the previous run", prompt: promoted(1), expected: 1 },
  { label: "a removed queued message" },
  { label: "a queued message that ran", second: run(2, "completed"), prompt: promoted(1) },
  { label: "a message steered into the starting run", prompt: promoted(3) },
  { label: "a checkpoint capture error", prompt: promoted(1), checkpointStatus: "error" },
  { label: "a failed source run", first: run(1, "failed", checkpointId), prompt: promoted(1) },
])("selects the baseline after $label", ({ first, second, prompt, checkpointStatus, expected }) =>
  Effect.gen(function* () {
    const source = yield* findBaselineSourceOrdinal(
      [first ?? completed, second ?? cancelled],
      { ordinal: 3 },
      (id) =>
        Effect.succeed(prompt?.type === "user_message" && prompt.messageId === id ? prompt : null),
      (id) =>
        Effect.succeed({
          checkpoints:
            id === checkpoint.id
              ? [{ ...checkpoint, status: checkpointStatus === "error" ? "error" : "ready" }]
              : [],
        }),
    );
    assert.equal(source, expected);
  }),
);

it.effect(
  "F-3: scheduled-context handoff accepts authorized agent card answers and refuses ordinary agent messages",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const scheduledReply = "Nightly check found issue #42. Reply to confirm deploy.";
        const modelSelection = { instanceId, model: "gpt-5.4" } as const;
        const database = SqlitePersistence.layerMemory;
        const layer = Layer.mergeAll(
          database,
          ProjectStore.layer.pipe(Layer.provide(database)),
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(database),
          ),
          ProviderReplayHarness.layerWithRegistry(
            { name: "f3-scheduled-handoff" },
            ProviderAdapterRegistry.layerFromAdapters([
              makeCapturingCodexAdapter(capturedTurns, {
                response: scheduledReply,
                modelSelection,
              }),
            ]),
            { databaseLayer: database, runEffectWorker: true },
          ),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projects = yield* ProjectStore.ProjectStoreV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const projectId = ProjectId.make("project:f3-scheduled-handoff");
          const createdAt = "2026-12-23T00:00:00.000Z";
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: projectId,
            sequence: 1,
            occurredAt: createdAt,
            eventId: EventId.make("event:project:f3-scheduled-handoff"),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Scheduled handoff",
              workspaceRoot: process.cwd(),
              defaultModelSelection: modelSelection,
              scripts: [],
              createdAt,
              updatedAt: createdAt,
            },
          });

          const awaitCompletedRun = (targetThreadId: ThreadId, ordinal: number) =>
            orchestrator
              .streamStoredEventsFrom({
                threadId: targetThreadId,
                afterSequence: 0,
                eventType: "run.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    event.payload.status === "completed",
                ),
                Stream.runHead,
                Effect.asVoid,
              );

          const runScenario = Effect.fn("f3.scheduledHandoffScenario")(function* (input: {
            readonly label: string;
            readonly messageId: MessageId;
            readonly text: string;
          }) {
            const targetThreadId = ThreadId.make(`thread:f3:${input.label}`);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${input.label}`),
              threadId: targetThreadId,
              projectId,
              title: `Scheduled handoff ${input.label}`,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });

            // Run 1: establishes the main provider conversation.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`run1:${input.label}`),
              threadId: targetThreadId,
              messageId: MessageId.make(`msg1:${input.label}`),
              text: "Start main conversation",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* awaitCompletedRun(targetThreadId, 1);

            // Run 2: fresh-context scheduled run on a separate provider thread.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`run2:${input.label}`),
              threadId: targetThreadId,
              messageId: MessageId.make(`msg2:${input.label}`),
              text: "Run nightly check",
              attachments: [],
              modelSelection,
              freshContext: true,
              scheduledTaskId: ScheduledTaskId.make("task:nightly-check"),
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            });
            yield* worker.drain();
            yield* awaitCompletedRun(targetThreadId, 2);

            // Run 3: reply sent back onto the main provider conversation.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`run3:${input.label}`),
              threadId: targetThreadId,
              messageId: input.messageId,
              text: input.text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            });
            yield* worker.drain();
            yield* awaitCompletedRun(targetThreadId, 3);

            const turnsForThread = (yield* Ref.get(capturedTurns)).filter(
              (turn) => turn.threadId === targetThreadId,
            );
            assert.equal(turnsForThread.length, 3);
            assert.notEqual(
              turnsForThread[1]!.providerThreadId,
              turnsForThread[0]!.providerThreadId,
            );
            assert.equal(turnsForThread[2]!.providerThreadId, turnsForThread[0]!.providerThreadId);
            return turnsForThread[2]!.text;
          });

          const cardAnswerPrompt = yield* runScenario({
            label: "card-answer",
            messageId: MessageId.make("async-answer:req:f3-sched"),
            text: "Confirm?\nYes, deploy #42",
          });
          assert.include(
            cardAnswerPrompt,
            "The preceding assistant response in this thread came from a separate scheduled run.",
          );
          assert.include(cardAnswerPrompt, scheduledReply);
          assert.include(cardAnswerPrompt, "Yes, deploy #42");

          const ordinaryAgentPrompt = yield* runScenario({
            label: "ordinary-agent",
            messageId: MessageId.make("message:mcp:ordinary"),
            text: "Yes, deploy #42",
          });
          assert.notInclude(
            ordinaryAgentPrompt,
            "The preceding assistant response in this thread came from a separate scheduled run.",
          );
          assert.notInclude(ordinaryAgentPrompt, scheduledReply);
          assert.include(ordinaryAgentPrompt, "Yes, deploy #42");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect(
  "surfaces the worktree location recovery message when resume fails on an unplugged drive (F-8, R-7)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const modelSelection = { instanceId, model: "gpt-5.4" } as const;
        const database = SqlitePersistence.layerMemory;
        const configLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-turn-start-location-",
        }).pipe(Layer.provideMerge(NodeServices.layer));
        const workspaceBase = yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-f8-workspace-" }),
          );
        }).pipe(Effect.provide(NodeServices.layer));
        const workspaceRoot = `${workspaceBase}/repo`;
        const drive = `${workspaceBase}/drive`;
        const worktreePath = `${drive}/repo/feature`;
        const projectId = ProjectId.make("project:f8-turn-start-location");
        const createdAt = "2026-12-26T00:00:00.000Z";
        const settingsLayer = ServerSettings.layerTest({ worktreesDirectory: drive });
        const mcpSessions = Layer.effect(
          McpProviderSessions.McpProviderSessions,
          Effect.map(McpProviderSessions.McpProviderSessions, (s) => ({
            ...s,
            set: () => Effect.void,
          })),
        ).pipe(Layer.provide(McpProviderSessions.layer));
        const mcpRegistry = McpSessionRegistryTestkit.layer;
        const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
          getById: (id: typeof projectId) =>
            Effect.succeed(
              id === projectId
                ? Option.some({
                    id: projectId,
                    title: "Location project",
                    workspaceRoot,
                    defaultModelSelection: modelSelection,
                    scripts: [],
                    trackedFolders: [],
                    createdAt,
                    updatedAt: createdAt,
                  })
                : Option.none(),
            ),
        } as unknown as ProjectService.ProjectService["Service"]);
        const resolvePolicy: RuntimePolicy.RuntimePolicyV2["Service"]["resolve"] = (input) =>
          Effect.succeed({
            runtimeMode: input.thread.runtimeMode,
            interactionMode: input.thread.interactionMode,
            cwd: input.thread.worktreePath ?? workspaceRoot,
          });
        const leaves = Layer.mergeAll(
          ProviderAdapterRegistry.layerFromAdapters([
            makeCapturingCodexAdapter(capturedTurns, { response: "unreachable", modelSelection }),
          ]).pipe(Layer.provide(Layer.merge(ProviderContinuationRequests.layer, mcpSessions))),
          ProviderContinuationRequests.layer,
          Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
            resolve: resolvePolicy,
          } as unknown as RuntimePolicy.RuntimePolicyV2["Service"]),
          ProjectionStore.layer,
          CommandOutputRecorder.layer.pipe(
            Layer.provide(Layer.merge(RuntimeLayer.layerEventSink, ProjectionStore.layer)),
          ),
          TextGeneration.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ProviderInstanceRegistry.layerEmpty,
                Layer.effect(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  SourceControlProviderRegistry.makeWithProviders([]),
                ).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
                      TestSourceControlHost.layer(),
                    ),
                  ),
                ),
                ProviderInstallationGate.layer,
                FetchHttpClient.layer,
              ),
            ),
          ),
          layerThreadWorktreeRestore,
        );
        const layer = Layer.mergeAll(
          RuntimeLayer.layerCore,
          RuntimeLayer.layerEventSink,
          EffectOutbox.layer,
          PreviewAgentActivity.layer,
          ThreadCommandExecutor.layer,
          WorktreeSetupTracker.layer,
          ProjectStore.layer,
        ).pipe(
          Layer.provideMerge(leaves),
          Layer.provide(
            CheckpointStore.layer.pipe(
              Layer.provide(VcsDriverRegistry.layer),
              Layer.provide(VcsProcess.layer),
            ),
          ),
          Layer.provide(
            Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
              runForThread: () => Effect.succeed({ status: "no-script" as const }),
            }),
          ),
          Layer.provide(projectServiceLayer),
          Layer.provide(ProviderTurnStartFixtures.layerRealGit),
          Layer.provide(ProviderTurnStartFixtures.layerNoTaskFolders),
          Layer.provide(
            Layer.mergeAll(
              ProviderInstanceRegistry.layerEmpty,
              mcpSessions,
              mcpRegistry,
              settingsLayer,
              configLayer,
            ),
          ),
          Layer.provide(database),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projects = yield* ProjectStore.ProjectStoreV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* fs.makeDirectory(workspaceRoot, { recursive: true });
          // An empty marker on the configured drive makes restoreMissingWorktree refuse with
          // WorktreeRootUnavailableError while worktreePath is absent on disk.
          yield* fs.makeDirectory(drive, { recursive: true });
          yield* fs.writeFileString(path.join(drive, WORKTREE_ROOT_MARKER), "");

          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: projectId,
            sequence: 1,
            occurredAt: createdAt,
            eventId: EventId.make("event:project:f8-turn-start-location"),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Location project",
              workspaceRoot,
              defaultModelSelection: modelSelection,
              scripts: [],
              createdAt,
              updatedAt: createdAt,
            },
          });

          const targetThreadId = ThreadId.make("thread:f8-unplugged-resume");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:f8"),
            threadId: targetThreadId,
            projectId,
            title: "Unplugged resume",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature/unplugged",
            worktreePath,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("run:f8"),
            threadId: targetThreadId,
            messageId: MessageId.make("msg:f8"),
            text: "Resume on unplugged drive",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          // EffectWorker retries turn-start failures with backoff before settling with willRetry=false.
          for (let attempt = 0; attempt < 5; attempt++) {
            yield* worker.drain();
            yield* TestClock.adjust("30 seconds");
          }
          yield* worker.drain();

          const { turnItems } = yield* projections.getThreadRecords(targetThreadId, ["turnItems"]);
          const errorItem = turnItems.find((item) => item.type === "error");
          assert.isDefined(errorItem);
          const failureMessage = errorItem!.type === "error" ? errorItem!.failure.message : "";
          assert.include(failureMessage, "is not available");
          assert.include(failureMessage, "Settings → Worktrees");
          assert.notInclude(failureMessage, "workspace folder no longer exists");
        }).pipe(Effect.provide(layer));
      }),
    ),
);
