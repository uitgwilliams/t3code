import { it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { SwitchWriterId } from "@t3tools/contracts/switchFence";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, vi } from "vite-plus/test";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import {
  gitWithOrigin,
  layerOpenCodeConfig,
  publicOpenCodeOrigin,
} from "../../testkit/OpenCodeProjectFixtures.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import { EffectOutboxV2 } from "./EffectOutbox.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import * as SwitchFence from "./SwitchFence.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PrivateAdmissions from "../provider/OpenCodePrivateAdmissionStore.ts";
import {
  openCodePrivateTaskSha256,
  readOpenCodePrivateSwitch,
} from "../provider/OpenCodePrivateAdmission.ts";
import { layer as layerVcsProcess, VcsProcess } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { PrivateWorkspacePreparation } from "./UserInputProvenance.ts";

const enrolled = ProjectId.make("enrolled");
const outside = ProjectId.make("outside");
const selection = { instanceId: ProviderInstanceId.make("custom-chat"), model: "test-model" };
const ordinary = { instanceId: ProviderInstanceId.make("other-chat"), model: "test-model" };
const taskId = ScheduledTaskId.make("task");
const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
const user = { createdBy: "user", creationSource: "web" } as const;
const agent = { createdBy: "agent", creationSource: "mcp" } as const;
const refusal = "OpenCode is unavailable for this project.";

function fixture(
  initialProjects: ReadonlyArray<ProjectId> = [enrolled],
  hostConfig = true,
  privateRoot?: string,
) {
  let projects = initialProjects;
  let driver: "opencode" | "codex" = "opencode";
  const privateFolders = new Set<string>();
  const git = gitWithOrigin((cwd) =>
    privateFolders.has(cwd) ? "https://github.com/example/private" : publicOpenCodeOrigin,
  );
  const run = vi.fn(git.run);
  const openSession = vi.fn<ProviderAdapter.ProviderAdapter["Service"]["openSession"]>(() =>
    Effect.die("Refused work must never open a provider session"),
  );
  const adapter = {
    instanceId: selection.instanceId,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession,
  } satisfies Omit<ProviderAdapter.ProviderAdapter["Service"], "driver">;
  const registry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
    get: (instanceId) =>
      Effect.sync(() => ({
        ...adapter,
        instanceId,
        driver: ProviderDriverKind.make(instanceId === selection.instanceId ? driver : "codex"),
      })),
    list: () => Effect.succeed([selection.instanceId, ordinary.instanceId]),
  });
  const host = layerOpenCodeConfig(Effect.sync(() => projects));
  const layerProjects = Layer.effectDiscard(
    ProjectStore.ProjectStoreV2.use((store) =>
      Effect.forEach([enrolled, outside], (projectId) =>
        store.apply({
          type: "project.created",
          eventId: EventId.make(`test-project:${projectId}`),
          sequence: 1,
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-01-01T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "Project",
            workspaceRoot:
              projectId === enrolled && privateRoot !== undefined
                ? privateRoot
                : `/workspace/${projectId}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
      ),
    ),
  ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(SqlitePersistence.layerMemory));
  return {
    layer: Layer.mergeAll(
      ProviderReplayHarness.layerWithRegistry({ name: "opencode-enrollment" }, registry, {
        runEffectWorker: false,
        databaseLayer: SqlitePersistence.layerMemory,
        serverSettings: {
          providerInstances: {
            [selection.instanceId]: { driver: "opencode", enabled: true, config: {} },
          },
        },
      }).pipe(
        Layer.provide(ProjectStore.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(
          privateRoot === undefined
            ? Layer.succeed(VcsProcess, { run })
            : layerVcsProcess.pipe(Layer.provide(NodeServices.layer)),
        ),
        Layer.provide(hostConfig ? host : Layer.empty),
      ),
      SwitchFence.layer.pipe(
        Layer.provide(ProjectionStore.layer),
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
      CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      layerProjects,
    ),
    clearEnrollment: () => {
      projects = [];
    },
    repoint: (next: typeof driver) => {
      driver = next;
    },
    openSession,
    run,
    setPrivate: (cwd: string) => privateFolders.add(cwd),
  };
}

const create = (threadId: ThreadId, projectId: ProjectId, modelSelection = selection) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title: "Thread",
    modelSelection,
    branch: null,
    worktreePath: null,
    ...modes,
    ...user,
  }) as const;

const message = (threadId: ThreadId) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "Start work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...user,
  }) as const;

const expectRefusal = (command: OrchestrationV2ServerCommand) =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
    expect(error.message).toBe(refusal);
  });

const refusedTrials = [
  { mode: "opencode-trial-ro", projectId: outside },
  { mode: "opencode-trial-rw-sandbox", projectId: outside },
  { mode: "unrecognized", projectId: outside },
  { mode: "opencode-trial-rw-sandbox", projectId: enrolled },
] as const;
const trialSelection = (mode: string) => ({
  ...selection,
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: mode }],
});

const admissionCommandId = CommandId.make("command:opencode-private:delegate-task:example");
const privateChild = IdAllocator.derive.delegatedTaskThread({ commandId: admissionCommandId });
const regularThread = ThreadId.make("thread:regular");
const privateRun = RunId.make("run:first");
const privateCommand = { commandId: CommandId.make("command:test"), threadId: privateChild };
const forkSource = {
  ...privateCommand,
  ...user,
  sourceThreadId: privateChild,
  targetThreadId: regularThread,
  sourcePoint: { type: "latest_stable" },
} as const;

const seedPrivateChild = (status: "completed" | "queued" = "completed") =>
  Effect.gen(function* () {
    const sink = yield* EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "event:private:thread",
          makeThread(privateChild, now, {
            projectId: enrolled,
            providerInstanceId: ordinary.instanceId,
            modelSelection: ordinary,
          }),
          now,
        ),
        runEvent(
          "event:private:run",
          "run.created",
          makeRun(privateChild, privateRun, now, {
            status,
            modelSelection: ordinary,
            providerInstanceId: ordinary.instanceId,
            userMessageId: IdAllocator.derive.delegatedTaskMessage({
              commandId: admissionCommandId,
            }),
          }),
          now,
        ),
      ],
    });
  });

const privateRefusals = [
  ["follow-up", { ...message(privateChild), ...privateCommand }],
  [
    "steer",
    {
      ...message(privateChild),
      ...privateCommand,
      dispatchMode: { type: "steer_active", targetRunId: privateRun },
    },
  ],
  [
    "queue",
    { ...message(privateChild), ...privateCommand, dispatchMode: { type: "queue_after_active" } },
  ],
  ["retry preparation", { ...privateCommand, type: "prepared-run.retry", runId: privateRun }],
  [
    "release without admission command",
    { ...privateCommand, type: "prepared-run.release", runId: privateRun },
  ],
  [
    "release another run",
    {
      ...privateCommand,
      type: "prepared-run.release",
      commandId: CommandId.make(`${admissionCommandId}:release`),
      runId: RunId.make("another-run"),
    },
  ],
  [
    "first run release without an admission",
    {
      ...privateCommand,
      type: "prepared-run.release",
      commandId: CommandId.make(`${admissionCommandId}:release`),
      runId: privateRun,
    },
  ],
  ["queue resume", { ...privateCommand, type: "queue.resume" }],
  ["queue start", { ...privateCommand, type: "queued-run.start", runId: privateRun }],
  [
    "restart continuation",
    { ...message(privateChild), ...privateCommand, restartContinuationOfRunId: privateRun },
  ],
  [
    "usage limit continuation",
    { ...message(privateChild), ...privateCommand, usageLimitContinuationOfRunId: privateRun },
  ],
  ["fork from child", { ...forkSource, type: "thread.fork" }],
  [
    "fork into child",
    {
      ...forkSource,
      type: "thread.fork",
      sourceThreadId: regularThread,
      targetThreadId: privateChild,
    },
  ],
  ["merge back from child", { ...forkSource, type: "thread.merge_back" }],
  ["message from child", { ...message(regularThread), ...agent, senderThreadId: privateChild }],
  [
    "plan from child",
    {
      ...message(regularThread),
      sourcePlanRef: { threadId: privateChild, planId: PlanId.make("example-plan") },
    },
  ],
  [
    "initial message from child",
    {
      ...create(regularThread, enrolled, ordinary),
      ...agent,
      initialMessage: { ...message(regularThread), senderThreadId: privateChild },
    },
  ],
  [
    "model change",
    { ...privateCommand, type: "thread.model-selection.set", modelSelection: ordinary },
  ],
  ["provider switch", { ...privateCommand, type: "provider.switch", modelSelection: ordinary }],
  [
    "title regeneration",
    { ...privateCommand, type: "thread.metadata.update", regenerateTitle: true },
  ],
  ["handoff", { ...privateCommand, type: "thread.handoff.update", expected: null, handoff: null }],
  [
    "rollback",
    {
      ...privateCommand,
      type: "checkpoint.rollback",
      scopeId: CheckpointScopeId.make("scope"),
      checkpointId: CheckpointId.make("checkpoint"),
    },
  ],
  [
    "attachment",
    {
      ...message(privateChild),
      ...privateCommand,
      text: "Attach a file",
      attachments: [
        { type: "image", id: "test-image", name: "test.png", mimeType: "image/png", sizeBytes: 1 },
      ],
    },
  ],
  [
    "guest message",
    {
      ...privateCommand,
      type: "thread.guest-message.submit",
      shareId: GuestShareId.make("share"),
      guestMessageId: GuestMessageId.make("guest-message"),
      text: "Hello",
    },
  ],
  ["compact", { ...message(privateChild), ...privateCommand, text: "/compact" }],
  [
    "delegation from child",
    {
      ...agent,
      ...modes,
      type: "delegated_task.request",
      commandId: privateCommand.commandId,
      parentThreadId: privateChild,
      parentRunId: privateRun,
      parentNodeId: NodeId.make("node"),
      task: "Do work",
      modelSelection: ordinary,
    },
  ],
  ["unlisted command", { ...privateCommand, type: "thread.active.reorder", orderKey: "a" }],
] as const satisfies ReadonlyArray<readonly [string, OrchestrationV2ServerCommand]>;

it.effect.each(privateRefusals.map(([route, command]) => ({ route, command })))(
  "refuses private $route",
  ({ command }) => {
    const { layer, openSession } = fixture();
    return Effect.gen(function* () {
      yield* seedPrivateChild();
      const orchestrator = yield* OrchestratorV2;
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      expect(error.message).toBe("private-one-turn-only");
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["missing", "off", "unreadable"] as const)(
  "refuses a prefix-only child when the policy is %s",
  (policy) => {
    const { layer } = fixture();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const file = path.join(home, ".config", "uit-agent", "opencode-private.json");
      if (policy === "unreadable") yield* fs.makeDirectory(file, { recursive: true });
      if (policy === "off") {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, '{"schema":1,"enabled":false}', { mode: 0o600 });
      }
      yield* seedPrivateChild();
      const orchestrator = yield* OrchestratorV2;
      const error = yield* orchestrator
        .dispatch(message(privateChild))
        .pipe(Effect.provideService(HostProcess.HomeDirectory, home), Effect.flip);
      expect(error.message).toBe("private-one-turn-only");
    }).pipe(Effect.provide(Layer.merge(layer, NodeServices.layer)));
  },
);

const privateRequest = {
  ...agent,
  ...modes,
  type: "delegated_task.request",
  commandId: admissionCommandId,
  parentThreadId: regularThread,
  parentRunId: RunId.make("run:parent"),
  parentNodeId: NodeId.make("node:parent"),
  task: "Do work",
  title: "OpenCode private task",
  modelSelection: trialSelection("opencode-private-rw-v1"),
  workspaceStrategy: {
    type: "worktree",
    baseRef: "c".repeat(40),
    exactBase: true,
    startFromOrigin: false,
  },
} as const;

const privateSelection = privateRequest.modelSelection;
const selectionCommand = {
  commandId: CommandId.make("select:private-on-ordinary"),
  threadId: regularThread,
  modelSelection: privateSelection,
};
const ordinarySelectionRoutes = [
  { ...create(ThreadId.make("thread:private-on-create"), enrolled, privateSelection) },
  {
    ...create(ThreadId.make("thread:private-on-first-message"), enrolled, ordinary),
    initialMessage: {
      messageId: MessageId.make("message:first-private"),
      text: "Start",
      attachments: [],
      modelSelection: privateSelection,
    },
  },
  { ...message(regularThread), ...selectionCommand },
  { ...selectionCommand, type: "queued-run.edit", runId: privateRun, text: "Edit queued message" },
  { ...selectionCommand, type: "thread.model-selection.set" },
  { ...selectionCommand, type: "provider.switch" },
  {
    ...selectionCommand,
    type: "runtime-request.respond",
    requestId: RuntimeRequestId.make("request:private-selection"),
    answers: { q1: "Yes" },
  },
  { ...privateRequest, commandId: selectionCommand.commandId },
  {
    type: "delegated_task.remote.request",
    commandId: selectionCommand.commandId,
    parentThreadId: regularThread,
    parentRunId: RunId.make("run:parent"),
    parentNodeId: NodeId.make("node:parent"),
    task: "Do remote work",
    driver: ProviderDriverKind.make("opencode"),
    modelSelection: privateSelection,
    remoteChild: {
      environmentId: EnvironmentId.make("env:remote"),
      label: "Remote",
      threadId: ThreadId.make("thread:remote-child"),
    },
  },
] satisfies ReadonlyArray<OrchestrationV2ServerCommand>;

it.effect.each(ordinarySelectionRoutes)(
  "refuses a private selection on an ordinary $type",
  (command) => {
    const { layer, openSession } = fixture();
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutboxV2;
      const receipts = yield* CommandReceiptStoreV2;
      yield* orchestrator.dispatch(create(regularThread, enrolled, ordinary));
      const before = yield* sink.latestSequence({ threadId: regularThread });
      expect((yield* orchestrator.dispatch(command).pipe(Effect.flip)).message).toBe(
        "private-one-turn-only",
      );
      expect(yield* sink.latestSequence({ threadId: regularThread })).toBe(before);
      expect(yield* outbox.listByCommandId(command.commandId)).toEqual([]);
      expect((yield* receipts.getByCommandId(command.commandId))._tag).toBe("None");
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses the private option through the ordinary fenced switch receipt", () => {
  const { layer } = fixture();
  return Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const fence = yield* SwitchFence.SwitchFence;
    yield* orchestrator.dispatch(create(regularThread, enrolled, ordinary));
    for (const writerId of SwitchWriterId.literals) {
      yield* fence.recordAck({ writerId, generation: 0 });
    }
    const receipt = yield* orchestrator.applySwitch({
      requestId: "ordinary-private-switch",
      threadId: regularThread,
      expected: ordinary,
      target: privateSelection,
      generation: 0,
    });
    expect(receipt).toMatchObject({
      state: "rejected",
      reason: "target_unavailable",
      detail: "private-one-turn-only",
    });
    expect((yield* orchestrator.getThreadProjection(regularThread)).thread.modelSelection).toEqual(
      ordinary,
    );
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  "new message",
  "ready queue",
  "continued run",
  "retry preparation",
  "release preparation",
  "fork",
] as const)("refuses %s with a private selection already stored on an ordinary thread", (route) => {
  const { layer, openSession } = fixture();
  return Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const sink = yield* EventSinkV2;
    const projections = yield* ProjectionStoreV2;
    const outbox = yield* EffectOutboxV2;
    yield* orchestrator.dispatch(create(regularThread, enrolled, ordinary));
    const threadId = regularThread;
    const first = message(threadId);
    if (route === "retry preparation" || route === "release preparation") {
      yield* orchestrator.dispatch({
        ...first,
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
      });
      if (route === "retry preparation") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          threadId,
          commandId: CommandId.make("stop:before-private-selection"),
        });
      }
    } else if (route === "ready queue" || route === "continued run") {
      yield* orchestrator.dispatch(first);
      yield* orchestrator.dispatch({
        ...first,
        commandId: CommandId.make("queue:before-private-selection"),
        messageId: MessageId.make("message:queued-before-private"),
        dispatchMode: { type: "queue_after_active" },
      });
    }
    const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
    const now = yield* DateTime.now;
    const firstRun = runs[0];
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:stored-private-selection"),
          type: "thread.model-selection-updated",
          threadId,
          occurredAt: now,
          payload: {
            ...thread,
            modelSelection: privateSelection,
            providerInstanceId: privateSelection.instanceId,
          },
        },
        ...runs.map((run) =>
          runEvent(
            "event:stored-private:" + run.id,
            "run.updated",
            (route === "ready queue" || route === "continued run") && run.status !== "queued"
              ? { ...run, status: "completed", completedAt: now }
              : {
                  ...run,
                  modelSelection: privateSelection,
                  providerInstanceId: privateSelection.instanceId,
                  ...(route === "continued run" && firstRun !== undefined
                    ? { restartContinuationOfRunId: firstRun.id }
                    : {}),
                },
            now,
          ),
        ),
      ],
    });
    if (route === "ready queue" || route === "continued run") {
      const queued = runs.find((run) => run.status === "queued")!;
      expect(queued).toBeDefined();
      expect(yield* projections.canStartQueuedRun(threadId)).toBe(true);
      yield* orchestrator.resumeQueuedRuns;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      expect(projection.runs.find(({ id }) => id === queued.id)?.status).toBe("failed");
      expect(
        yield* outbox.listByCommandId(CommandId.make(`command:system:start-queued:${queued.id}`)),
      ).toEqual([]);
      expect(
        projection.turnItems.find((item) => item.runId === queued.id && item.type === "error"),
      ).toMatchObject({
        failure: { message: "private-one-turn-only" },
      });
    } else {
      const forkTarget = ThreadId.make("thread:fork-from-stored-private");
      const command: OrchestrationV2ServerCommand =
        route === "new message"
          ? first
          : route === "retry preparation"
            ? {
                type: "prepared-run.retry",
                commandId: CommandId.make("retry:stored-private"),
                threadId,
                runId: runs[0]!.id,
              }
            : route === "release preparation"
              ? {
                  type: "prepared-run.release",
                  commandId: CommandId.make("release:stored-private"),
                  threadId,
                  runId: runs[0]!.id,
                }
              : {
                  type: "thread.fork",
                  commandId: CommandId.make("fork:stored-private"),
                  sourceThreadId: threadId,
                  targetThreadId: forkTarget,
                  sourcePoint: { type: "latest_stable" },
                  sideChat: true,
                  ...user,
                };
      const before = yield* sink.latestSequence({ threadId });
      expect((yield* orchestrator.dispatch(command).pipe(Effect.flip)).message).toBe(
        "private-one-turn-only",
      );
      expect(yield* sink.latestSequence({ threadId })).toBe(before);
      expect(yield* outbox.listByCommandId(command.commandId)).toEqual([]);
      if (route === "fork") {
        expect(yield* projections.findThread(forkTarget)).toBeNull();
      }
    }
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect(
  "refuses private delegation without an admission and fails closed on a missing table",
  () => {
    const { layer } = fixture();
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const missing = yield* orchestrator.dispatch(privateRequest).pipe(Effect.flip);
      expect(missing.message).toBe("private-one-turn-only");
      yield* sql`DROP TABLE g3_opencode_private_admissions`;
      const unreadable = yield* orchestrator.dispatch(privateRequest).pipe(Effect.flip);
      expect(unreadable.message).toBe("private-check-failed");
      yield* orchestrator.dispatch(create(regularThread, enrolled, ordinary));
      yield* orchestrator.dispatch(message(regularThread));
    }).pipe(Effect.provide(Layer.merge(layer, SqlitePersistence.layerMemory)));
  },
);

it.effect("refuses private queue promotion at restart", () => {
  const { layer } = fixture();
  return Effect.gen(function* () {
    yield* seedPrivateChild("queued");
    const store = yield* ProjectionStoreV2;
    const orchestrator = yield* OrchestratorV2;
    expect(yield* store.canStartQueuedRun(privateChild)).toBe(true);
    expect(yield* orchestrator.resumeQueuedRuns).toBe(0);
    expect((yield* store.getRun(privateChild, privateRun))?.status).toBe("queued");
  }).pipe(Effect.provide(layer));
});

it.effect("refuses private fenced switches and skips direct usage-limit arming", () => {
  const { layer } = fixture();
  return Effect.gen(function* () {
    yield* seedPrivateChild();
    const orchestrator = yield* OrchestratorV2;
    const fence = yield* SwitchFence.SwitchFence;
    for (const writerId of SwitchWriterId.literals) {
      yield* fence.recordAck({ writerId, generation: 0 });
    }
    const receipt = yield* orchestrator.applySwitch({
      requestId: "private-switch",
      threadId: privateChild,
      expected: ordinary,
      target: selection,
      generation: 0,
    });
    expect(receipt).toMatchObject({
      state: "rejected",
      reason: "target_unavailable",
      detail: "private-one-turn-only",
    });
    yield* orchestrator.autoArmLimitRecovery({
      commandId: CommandId.make("private-arm"),
      threadId: privateChild,
      limitRecovery: { runId: privateRun, resetAt: "2027-01-01T00:00:00.000Z", autoResume: true },
    });
    const { thread } = yield* orchestrator.getThreadProjection(privateChild);
    expect(thread.limitRecovery ?? null).toBeNull();
  }).pipe(Effect.provide(layer));
});

it.effect(
  "admits only the original delegated first run, workspace preparation and passive cleanup",
  () => {
    const check = Effect.fnUntraced(function* (
      openSession: ReturnType<typeof fixture>["openSession"],
      baseCommit: string,
    ) {
      const orchestrator = yield* OrchestratorV2;
      yield* orchestrator.dispatch(create(regularThread, enrolled, ordinary));
      yield* orchestrator.dispatch(message(regularThread));
      const parentRun = (yield* orchestrator.getThreadProjection(regularThread)).runs[0]!;
      const request = {
        ...privateRequest,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        workspaceStrategy: { ...privateRequest.workspaceStrategy, baseRef: baseCommit },
      };
      const store = yield* PrivateAdmissions.OpenCodePrivateAdmissionStore;
      yield* store.insert({
        admissionId: "a".repeat(32),
        receiptKey: "b".repeat(64),
        threadId: privateChild,
        commandId: admissionCommandId,
        projectId: enrolled,
        callerThreadId: regularThread,
        taskSha256: openCodePrivateTaskSha256(request.task),
        baseCommit,
        selectionJson: JSON.stringify(request.modelSelection),
        requestedTargetSha256: "e".repeat(64),
        policySha256: (yield* readOpenCodePrivateSwitch()).policySha256,
        claims: [],
        expiresAt: "2027-01-01T00:00:00.000Z",
        createdAt: 0,
      });
      yield* orchestrator.dispatch(request);
      const run = (yield* orchestrator.getThreadProjection(privateChild)).runs[0]!;
      expect(run.status).toBe("preparing");
      const prepare = (command: OrchestrationV2ServerCommand) =>
        orchestrator
          .dispatch(command)
          .pipe(Effect.provideService(PrivateWorkspacePreparation, true));
      const progress = {
        threadId: privateChild,
        runId: run.id,
        commandId: CommandId.make(`${admissionCommandId}:progress:worktree`),
        type: "prepared-run.progress",
        phase: "worktree",
      } as const;
      const workspace = {
        threadId: privateChild,
        commandId: CommandId.make(`${admissionCommandId}:workspace`),
        type: "thread.metadata.update",
        branch: "example",
        worktreePath: "/workspace/enrolled",
      } as const;
      const release = {
        threadId: privateChild,
        runId: run.id,
        commandId: CommandId.make(`${admissionCommandId}:release`),
        type: "prepared-run.release",
      } as const;
      const clear = {
        threadId: privateChild,
        commandId: CommandId.make(`${admissionCommandId}:cancel-workspace`),
        type: "thread.metadata.update",
        branch: null,
        worktreePath: null,
        expectedWorktreePath: workspace.worktreePath,
      } as const;
      const fail = {
        threadId: privateChild,
        runId: run.id,
        commandId: CommandId.make(`${admissionCommandId}:fail`),
        type: "prepared-run.fail",
        failure: {
          class: "validation_error",
          message: "late-unaccepted-failure",
          code: null,
          retryable: false,
        },
      } as const;
      // Without PrivateWorkspacePreparation, preparation commands are refused and store no receipt.
      const receipts = yield* CommandReceiptStoreV2;
      for (const forged of [progress, workspace, release, clear, fail]) {
        expect((yield* orchestrator.dispatch(forged).pipe(Effect.flip)).message).toBe(
          "private-one-turn-only",
        );
        expect((yield* receipts.getByCommandId(forged.commandId))._tag).toBe("None");
      }
      for (const invalid of [
        { ...workspace, branch: null },
        { ...workspace, worktreePath: null },
        { ...workspace, branch: "  " },
        { ...workspace, worktreePath: "" },
        release,
      ]) {
        expect((yield* prepare(invalid).pipe(Effect.flip)).message).toBe("private-one-turn-only");
      }
      yield* prepare(progress);
      yield* prepare(workspace);
      const { expectedWorktreePath: _expected, ...unguardedClear } = clear;
      for (const invalid of [
        unguardedClear,
        { ...clear, expectedWorktreePath: "/workspace/another" },
      ]) {
        expect((yield* prepare(invalid).pipe(Effect.flip)).message).toBe("private-one-turn-only");
      }
      yield* prepare(release);
      expect((yield* prepare(progress)).replayed).toBe(true);
      expect((yield* prepare(fail).pipe(Effect.flip)).message).toBe("private-one-turn-only");
      expect((yield* prepare(clear).pipe(Effect.flip)).message).toBe("private-one-turn-only");
      const afterRelease = yield* orchestrator.getThreadProjection(privateChild);
      expect(afterRelease.runs.map(({ status }) => status)).toEqual(["starting"]);
      expect(afterRelease.thread.worktreePath).toBe(workspace.worktreePath);
      yield* orchestrator.dispatch({
        ...privateCommand,
        commandId: CommandId.make("interrupt"),
        type: "run.interrupt",
        runId: run.id,
      });
      yield* orchestrator.dispatch({
        ...privateCommand,
        commandId: CommandId.make("stop"),
        type: "thread.stop",
      });
      yield* orchestrator.dispatch({
        ...privateCommand,
        commandId: CommandId.make("settle"),
        type: "thread.settle",
      });
      yield* orchestrator.dispatch({
        ...privateCommand,
        commandId: CommandId.make("archive"),
        type: "thread.archive",
      });
      const thread = (yield* orchestrator.getThreadProjection(privateChild)).thread;
      expect(thread.settledOverride).toBe("settled");
      expect(thread.archivedAt).not.toBeNull();
      expect(openSession).not.toHaveBeenCalled();
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = path.join(home, "repo");
      const policyDir = path.join(home, ".config", "uit-agent");
      const expiresAt = "2027-02-28T05:00:00.000Z";
      yield* fs.makeDirectory(root);
      yield* fs.makeDirectory(policyDir, { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(
        path.join(policyDir, "opencode-private.json"),
        JSON.stringify({
          schema: 1,
          enabled: true,
          expiresAt,
          retentionConfirmedThrough: expiresAt,
          trainingOffConfirmedThrough: expiresAt,
          repos: [
            {
              projectId: enrolled,
              repo: "example/app",
              expiresAt,
              roots: ["src"],
              endings: [".ts"],
            },
          ],
        }),
        { mode: 0o600 },
      );
      const vcs = yield* VcsProcess;
      const gitEnv = {
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      };
      for (const args of [
        ["init"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
        ["remote", "add", "origin", "https://github.com/example/app"],
        ["commit", "--allow-empty", "-m", "initial"],
      ]) {
        yield* vcs.run({
          operation: "test.private-workspace",
          command: "git",
          cwd: root,
          args,
          env: gitEnv,
        });
      }
      const head = yield* vcs.run({
        operation: "test.private-workspace.head",
        command: "git",
        cwd: root,
        args: ["rev-parse", "--verify", "HEAD^{commit}"],
        env: gitEnv,
      });
      const baseCommit = head.stdout.trim();
      const { layer, openSession } = fixture([enrolled], true, root);
      const admissions = PrivateAdmissions.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      yield* check(openSession, baseCommit).pipe(
        Effect.provide(Layer.merge(layer, admissions)),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    }).pipe(Effect.provide(Layer.provideMerge(layerVcsProcess, NodeServices.layer)));
  },
);

it.effect.each(["unborn", "absent"] as const)(
  "refuses private delegation at commit when the admitted base commit is %s in Git",
  (state) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = path.join(home, "repo");
      const policyDir = path.join(home, ".config", "uit-agent");
      const expiresAt = "2027-02-28T05:00:00.000Z";
      yield* fs.makeDirectory(root);
      yield* fs.makeDirectory(policyDir, { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(
        path.join(policyDir, "opencode-private.json"),
        JSON.stringify({
          schema: 1,
          enabled: true,
          expiresAt,
          retentionConfirmedThrough: expiresAt,
          trainingOffConfirmedThrough: expiresAt,
          repos: [
            {
              projectId: enrolled,
              repo: "example/app",
              expiresAt,
              roots: ["src"],
              endings: [".ts"],
            },
          ],
        }),
        { mode: 0o600 },
      );
      const vcs = yield* VcsProcess;
      const gitEnv = {
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      };
      for (const args of [
        ["init"],
        ["remote", "add", "origin", "https://github.com/example/app"],
        ...(state === "absent"
          ? [
              ["config", "user.email", "test@example.com"],
              ["config", "user.name", "Test"],
              ["commit", "--allow-empty", "-m", "initial"],
            ]
          : []),
      ]) {
        yield* vcs.run({
          operation: "test.private-workspace",
          command: "git",
          cwd: root,
          args,
          env: gitEnv,
        });
      }
      const { layer, openSession } = fixture([enrolled], true, root);
      const admissions = PrivateAdmissions.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      yield* Effect.gen(function* () {
        const orchestrator = yield* OrchestratorV2;
        const projections = yield* ProjectionStoreV2;
        yield* orchestrator.dispatch(create(regularThread, enrolled, ordinary));
        yield* orchestrator.dispatch(message(regularThread));
        const parentRun = (yield* orchestrator.getThreadProjection(regularThread)).runs[0]!;
        const request = {
          ...privateRequest,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
        };
        const store = yield* PrivateAdmissions.OpenCodePrivateAdmissionStore;
        yield* store.insert({
          admissionId: "a".repeat(32),
          receiptKey: "b".repeat(64),
          threadId: privateChild,
          commandId: admissionCommandId,
          projectId: enrolled,
          callerThreadId: regularThread,
          taskSha256: openCodePrivateTaskSha256(request.task),
          baseCommit: request.workspaceStrategy.baseRef,
          selectionJson: JSON.stringify(request.modelSelection),
          requestedTargetSha256: "e".repeat(64),
          policySha256: (yield* readOpenCodePrivateSwitch()).policySha256,
          claims: [],
          expiresAt: "2027-01-01T00:00:00.000Z",
          createdAt: 0,
        });
        const error = yield* orchestrator.dispatch(request).pipe(Effect.flip);
        expect(error.message).toBe("receipt-mismatch");
        expect(yield* projections.findThread(privateChild)).toBeNull();
        expect(openSession).not.toHaveBeenCalled();
      }).pipe(
        Effect.provide(Layer.merge(layer, admissions)),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    }).pipe(Effect.provide(Layer.provideMerge(layerVcsProcess, NodeServices.layer))),
);

it.effect.each(refusedTrials)("refuses $mode at commit in $projectId", ({ mode, projectId }) => {
  const { layer, openSession, run, setPrivate } = fixture();
  setPrivate(`/workspace/${projectId}`);
  return Effect.gen(function* () {
    yield* expectRefusal(create(ThreadId.make("refused-trial"), projectId, trialSelection(mode)));
    expect(openSession).not.toHaveBeenCalled();
    if (projectId === outside) expect(run).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(refusedTrials)(
  "refuses $mode at session open in $projectId",
  ({ mode, projectId }) => {
    const { layer, openSession, repoint, run, setPrivate } = fixture();
    setPrivate(`/workspace/${projectId}`);
    return Effect.gen(function* () {
      const threadId = ThreadId.make("refused-trial");
      const orchestrator = yield* OrchestratorV2;
      const trial = trialSelection(mode);
      repoint("codex");
      yield* orchestrator.dispatch(create(threadId, projectId, trial));
      repoint("opencode");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(directory, "missing");
      const manager = yield* ProviderSessionManagerV2;
      const error = yield* manager
        .open({
          threadId,
          providerSessionId: ProviderSessionId.make("refused-trial"),
          modelSelection: trial,
          runtimePolicy: { ...modes, cwd },
        })
        .pipe(Effect.flip);
      expect(error.message).toBe(refusal);
      expect(openSession).not.toHaveBeenCalled();
      if (projectId === outside) expect(run).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(NodeServices.layer))));
  },
);

it.effect.each([
  "app draft",
  "app launch",
  "t3_thread_launch",
  "create_threads",
  "schedule launch",
  "first-turn override",
] as const)("refuses %s on its destination project", (route) => {
  const { layer, openSession } = fixture();
  return Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const threadId = ThreadId.make("destination");
    const parentId = ThreadId.make("source");
    const initialMessage = {
      messageId: MessageId.make("first"),
      text: "Start work",
      attachments: [],
      workspaceStrategy: { type: "root" },
    } as const;
    const target = create(threadId, outside);
    if (route === "t3_thread_launch") {
      yield* orchestrator.dispatch(create(parentId, enrolled));
    }
    const command =
      route === "app draft"
        ? target
        : route === "t3_thread_launch"
          ? { ...target, ...agent, initialMessage: { ...initialMessage, senderThreadId: parentId } }
          : route === "create_threads"
            ? { ...target, ...agent, initialMessage }
            : route === "schedule launch"
              ? { ...target, initialMessage: { ...initialMessage, scheduledTaskId: taskId } }
              : route === "first-turn override"
                ? {
                    ...target,
                    modelSelection: ordinary,
                    initialMessage: { ...initialMessage, modelSelection: selection },
                  }
                : { ...target, initialMessage };
    yield* expectRefusal(command);
    expect(yield* (yield* ProjectionStoreV2).getThreadShell(threadId)).toBeNull();
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect("refuses delegated_task.request before recording a child", () => {
  const { layer, openSession } = fixture();
  return Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const store = yield* ProjectionStoreV2;
    const parentThreadId = ThreadId.make("parent");
    yield* orchestrator.dispatch(create(parentThreadId, outside, ordinary));
    yield* orchestrator.dispatch(message(parentThreadId));
    const parentRun = (yield* store.getThreadProjection(parentThreadId)).runs[0]!;
    yield* expectRefusal({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Start work",
      modelSelection: selection,
      ...agent,
      ...modes,
    });
    expect((yield* store.getThreadProjection(parentThreadId)).subagents).toEqual([]);
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(["thread.model-selection.set", "provider.switch"] as const)(
  "refuses %s to OpenCode on an existing thread",
  (type) => {
    const { layer, openSession } = fixture();
    return Effect.gen(function* () {
      const threadId = ThreadId.make("switch");
      yield* (yield* OrchestratorV2).dispatch(create(threadId, outside, ordinary));
      yield* expectRefusal({
        type,
        commandId: CommandId.make("switch-model"),
        threadId,
        modelSelection: selection,
      });
      expect((yield* (yield* ProjectionStoreV2).getThreadShell(threadId))?.modelSelection).toEqual(
        ordinary,
      );
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses a fenced switch with the fixed enrollment message", () => {
  const { layer, openSession } = fixture();
  return Effect.gen(function* () {
    const threadId = ThreadId.make("fenced-switch");
    const orchestrator = yield* OrchestratorV2;
    const fence = yield* SwitchFence.SwitchFence;
    yield* orchestrator.dispatch(create(threadId, outside, ordinary));
    for (const writerId of SwitchWriterId.literals) {
      yield* fence.recordAck({ writerId, generation: 0 });
    }
    const receipt = yield* orchestrator.applySwitch({
      requestId: "switch",
      threadId,
      expected: ordinary,
      target: selection,
      generation: 0,
    });
    expect(receipt).toMatchObject({
      state: "rejected",
      reason: "target_unavailable",
      detail: refusal,
    });
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(["follow-up", "steer", "queue", "bound schedule"] as const)(
  "refuses an inherited OpenCode selection for %s after enrollment is removed",
  (route) => {
    const { layer, openSession, clearEnrollment } = fixture([outside]);
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const store = yield* ProjectionStoreV2;
      const threadId = ThreadId.make("thread");
      yield* orchestrator.dispatch(create(threadId, outside));
      const first = message(threadId);
      const hasActive = route === "steer" || route === "queue";
      if (hasActive) yield* orchestrator.dispatch(first);
      const before = yield* store.getThreadProjection(threadId);
      clearEnrollment();
      yield* expectRefusal({
        ...first,
        commandId: CommandId.make("next"),
        messageId: MessageId.make("next"),
        dispatchMode:
          route === "steer"
            ? { type: "steer_active", targetRunId: before.runs[0]!.id }
            : route === "queue"
              ? { type: "queue_after_active" }
              : first.dispatchMode,
        ...(route === "bound schedule" ? { scheduledTaskId: taskId } : {}),
      });
      expect((yield* store.getThreadProjection(threadId)).messages).toEqual(before.messages);
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["codex", undefined] as const)(
  "refuses an instance repointed to OpenCode at run start with expected driver %s",
  (expectedDriver) => {
    const { layer, openSession, repoint } = fixture();
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const threadId = ThreadId.make("repoint");
      repoint("codex");
      yield* orchestrator.dispatch(create(threadId, outside));
      yield* orchestrator.dispatch(message(threadId));
      const projection = yield* (yield* ProjectionStoreV2).getThreadProjection(threadId);
      expect(projection.runs).toHaveLength(1);
      const providerSessionId = ProviderSessionId.make("repointed-session");

      repoint("opencode");
      const error = yield* (yield* ProviderSessionManagerV2)
        .open({
          threadId,
          providerSessionId,
          modelSelection: selection,
          ...(expectedDriver === undefined
            ? {}
            : { expectedDriver: ProviderDriverKind.make(expectedDriver) }),
          runtimePolicy: { ...modes, cwd: process.cwd() },
        })
        .pipe(Effect.flip);
      expect(error.message).toBe(refusal);
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["refused project", "enrolled project", "text only"] as const)(
  "checks queued edits in a %s case",
  (scenario) => {
    const { layer, clearEnrollment, openSession } = fixture();
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const store = yield* ProjectionStoreV2;
      const threadId = ThreadId.make("queued-edit");
      const projectId = scenario === "refused project" ? outside : enrolled;
      const textOnly = scenario === "text only";
      yield* orchestrator.dispatch(create(threadId, projectId, textOnly ? selection : ordinary));
      const first = message(threadId);
      yield* orchestrator.dispatch(first);
      const queuedMessageId = MessageId.make("queued-message");
      yield* orchestrator.dispatch({
        ...first,
        commandId: CommandId.make("queue-message"),
        messageId: queuedMessageId,
        dispatchMode: { type: "queue_after_active" },
      });
      const before = yield* store.getThreadProjection(threadId);
      const queued = before.runs.find((run) => run.userMessageId === queuedMessageId)!;
      expect(queued.status).toBe("queued");
      if (textOnly) clearEnrollment();
      const edit = {
        type: "queued-run.edit",
        commandId: CommandId.make("edit-queued-message"),
        threadId,
        runId: queued.id,
        text: "Edited message",
        ...(textOnly ? {} : { modelSelection: selection }),
      } as const;
      if (scenario === "refused project") {
        yield* expectRefusal(edit);
        const after = yield* store.getThreadProjection(threadId);
        expect(after.runs).toEqual(before.runs);
        expect(after.messages).toEqual(before.messages);
      } else {
        yield* orchestrator.dispatch(edit);
        const after = yield* store.getThreadProjection(threadId);
        expect(after.runs.find((run) => run.id === queued.id)).toEqual(
          textOnly
            ? queued
            : { ...queued, modelSelection: selection, providerInstanceId: selection.instanceId },
        );
        expect(after.messages.find((message) => message.id === queuedMessageId)?.text).toBe(
          edit.text,
        );
      }
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("checks the actual checkout again after an enrolled OpenCode run is committed", () => {
  const { layer, openSession, setPrivate } = fixture();
  return Effect.gen(function* () {
    const threadId = ThreadId.make("changed-repository");
    const orchestrator = yield* OrchestratorV2;
    yield* orchestrator.dispatch(create(threadId, enrolled));
    yield* orchestrator.dispatch(message(threadId));
    const cwd = process.cwd();
    setPrivate(cwd);
    const manager = yield* ProviderSessionManagerV2;
    const error = yield* manager
      .open({
        threadId,
        providerSessionId: ProviderSessionId.make("changed-repository"),
        modelSelection: selection,
        runtimePolicy: { ...modes, cwd },
      })
      .pipe(Effect.flip);
    expect(error.message).toBe(refusal);
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(["opencode/free", "opencode-go/model"] as const)(
  "refuses %s in an enrolled project whose existing worktree is private",
  (model) => {
    const { layer, openSession, run, setPrivate } = fixture();
    const worktreePath = "/workspace/private-worktree";
    setPrivate(worktreePath);
    return Effect.gen(function* () {
      yield* expectRefusal({
        ...create(ThreadId.make("private-worktree"), enrolled, { ...selection, model }),
        worktreePath,
      });
      expect(
        run.mock.calls.flatMap(([input]) => (input.args.includes("rev-parse") ? [input.cwd] : [])),
      ).toEqual(["/workspace/enrolled", worktreePath]);
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses an ordinary launch with only private policy enrollment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(home, ".config", "uit-agent");
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(
      path.join(directory, "opencode-private.json"),
      JSON.stringify({
        schema: 1,
        enabled: true,
        expiresAt: "2027-02-28T05:00:00.000Z",
        retentionConfirmedThrough: "2027-02-28T05:00:00.000Z",
        trainingOffConfirmedThrough: "2027-02-28T05:00:00.000Z",
        repos: [
          {
            projectId: enrolled,
            repo: "example/app",
            expiresAt: "2027-02-28T05:00:00.000Z",
            roots: ["src"],
            endings: [".ts"],
          },
        ],
      }),
      { mode: 0o600 },
    );
    const { layer, openSession } = fixture([], false);
    yield* expectRefusal(create(ThreadId.make("only-private-policy"), enrolled)).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(NodeServices.layer)),
);
