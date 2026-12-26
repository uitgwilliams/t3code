import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Recovery from "./ProviderRuntimeRecoveryService.ts";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import { type CommandBuilder, projectionOf } from "../../testkit/story/ThreadCommands.ts";

const model = "opencode-go/deepseek-v4.1-flash";
const openCodeModel = { instanceId: ProviderInstanceId.make("opencode"), model };
const otherInstanceModel = { instanceId: ProviderInstanceId.make("opencode-other"), model };
const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const trialModel = {
  ...openCodeModel,
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" }],
};

const story = Story.make({
  name: "opencode-trial-recovery",
  defaultModel: codexModel,
  providers: {
    codex: { driver: "codex" },
    opencode: { driver: "opencode" },
    "opencode-other": { driver: "opencode" },
  },
});

/** Holds OpenCode session opens, which happen before a run is marked running. */
const suspendedStory = Story.make({
  name: "opencode-trial-unsent-recovery",
  defaultModel: codexModel,
  providers: {
    codex: { driver: "codex" },
    opencode: { driver: "opencode", scriptOpenSession: true },
  },
});

const delegateTrial = (
  parent: ThreadId,
  child: ThreadId,
  createdBy: "user" | "agent",
): CommandBuilder => {
  const delegate = Thread.delegate(parent, "Trial work", { as: child }) as Extract<
    CommandBuilder,
    { readonly peerId?: undefined }
  >;
  return {
    ...delegate,
    build: (ctx, threadId) =>
      Effect.map(delegate.build(ctx, threadId), (command) => ({
        ...(command as Extract<typeof command, { readonly type: "delegated_task.request" }>),
        modelSelection: trialModel,
        workspaceStrategy: { type: "worktree" as const, baseRef: "main" },
        createdBy,
      })),
  };
};

const releasePrepared = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "prepared-run.release",
  threadId,
  build: (ctx, tid) =>
    projectionOf(ctx.orchestrator, tid).pipe(
      Effect.map(({ runs }) => ({
        type: "prepared-run.release" as const,
        commandId: ctx.nextCommandId("release"),
        threadId: tid,
        runId: runs[0]!.id,
      })),
    ),
});

/** Edits the first run whether or not it is still queued. */
const editFirstRun = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "queued-run.edit (first run)",
  threadId,
  build: (ctx, tid) =>
    projectionOf(ctx.orchestrator, tid).pipe(
      Effect.map(({ runs }) => ({
        type: "queued-run.edit" as const,
        commandId: ctx.nextCommandId("edit"),
        threadId: tid,
        runId: runs[0]!.id,
        text: "Carry on",
        modelSelection: otherInstanceModel,
      })),
    ),
});

const makeWorktree = FileSystem.FileSystem.pipe(
  Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped()),
);

/** The trial is marked running and its prompt is on the way, but no provider turn is stored. */
const sentTrial = (
  parent: ThreadId,
  child: ThreadId,
  createdBy: "user" | "agent",
  worktreePath: string,
) => [
  Story.when(Thread.create(parent)),
  Story.when(Thread.send(parent, "Delegate")),
  Story.turnStarts(parent, "Delegate"),
  Story.when(delegateTrial(parent, child, createdBy)),
  Story.when(Thread.updateMetadata(child, { worktreePath })),
  Story.when(releasePrepared(child)),
  Story.call(Provider.startTurn, { threadId: child, text: /Trial work/ }),
  Story.projection(child, ({ runs, messages, providerTurns }) => {
    assert.equal(runs[0]?.status, "running");
    assert.deepEqual(providerTurns, []);
    assert.equal(messages[0]?.createdBy, createdBy);
    assert.equal(messages[0]?.creationSource, "mcp");
  }),
  Story.emit(Provider.turnCompleted(parent)),
];

const restart = Story.reconcile("startup", { abortInFlightCalls: true });

const stateOf = ({ runs, attempts, messages, turnItems }: OrchestrationV2ThreadProjection) => ({
  runs,
  attempts,
  messages,
  turnItems,
});

it.effect("ends a trial that may have been sent instead of requeueing it", () =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    let recovered: ReturnType<typeof stateOf> | undefined;
    yield* story(
      ...sentTrial(parent, child, "user", yield* makeWorktree),
      restart,
      Story.when(editFirstRun(child)),
      Story.rejected("OrchestratorCommandRejectedError", /is not queued/),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(child, ["cancelled"]),
      Story.projection(child, (projection) => {
        recovered = stateOf(projection);
        assert.deepEqual(projection.runs[0]?.modelSelection, trialModel);
        assert.isNotNull(projection.runs[0]?.startedAt);
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "system_notice" ? [[item.title, item.message]] : [],
          ),
          [
            [
              "Server restarted",
              "Cancelled because the server restarted before the provider work completed.",
            ],
          ],
        );
      }),
      restart,
      Story.projection(child, (projection) => assert.deepEqual(stateOf(projection), recovered)),
      Story.runs(parent, ["completed", "completed"]),
      Story.when(Thread.send(child, "Ordinary", { modelSelection: otherInstanceModel })),
      Story.runs(child, ["cancelled", "failed"]),
      Story.projection(child, ({ turnItems }) =>
        assert.include(
          turnItems.map((item) => item.title),
          "OpenCode trial follow-up refused",
        ),
      ),
      Story.turnStarts(parent),
      Story.when(Thread.send(child, "Elsewhere", { modelSelection: codexModel })),
      Story.turnStarts(child, /Elsewhere/),
      Story.runs(child, ["cancelled", "failed", "running"]),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the original worktree admission across completed trial turns", () =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    yield* story(
      ...sentTrial(parent, child, "user", yield* makeWorktree),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(child)),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "Second", { modelSelection: trialModel })),
      Story.turnStarts(child, "Second"),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "Third", { modelSelection: trialModel })),
      Story.projection(child, ({ runs, turnItems }) =>
        assert.equal(runs.at(-1)?.status, "running", turnItems.at(-1)?.title ?? undefined),
      ),
      Story.turnStarts(child, "Third"),
      Story.emit(Provider.turnCompleted(child)),
      Story.runs(child, ["completed", "completed", "completed"]),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("cancels a possibly sent agent trial and tells its parent once", () =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    let startedAt: OrchestrationV2ThreadProjection["runs"][number]["startedAt"] = null;
    yield* story(
      ...sentTrial(parent, child, "agent", yield* makeWorktree),
      Story.projection(child, ({ runs }) => {
        startedAt = runs[0]!.startedAt;
        assert.isNotNull(startedAt);
      }),
      restart,
      Story.projection(child, ({ runs }) => {
        assert.lengthOf(runs, 1);
        assert.include(runs[0], { status: "cancelled" });
        assert.deepEqual(runs[0]?.modelSelection, trialModel);
        assert.deepEqual(runs[0]?.startedAt, startedAt);
      }),
      Story.turnStarts(parent, /cancelled/i),
      Story.emit(Provider.turnCompleted(parent)),
      restart,
      Story.runs(child, ["cancelled"]),
      Story.runs(parent, ["completed", "completed"]),
      Story.projection(parent, ({ messages }) =>
        assert.lengthOf(
          messages.filter((message) => message.delegatedCompletion !== undefined),
          1,
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("still holds a trial that was only queued", () =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    yield* story(
      ...sentTrial(parent, child, "user", yield* makeWorktree),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(child)),
      Story.when(Thread.queue(child, "Next", { modelSelection: trialModel })),
      Story.runs(child, ["running", "queued"]),
      restart,
      Story.turnStarts(child),
      Story.runs(child, ["cancelled", "queued:held", "running"]),
      Story.projection(child, ({ runs }) => assert.deepEqual(runs[1]?.modelSelection, trialModel)),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("still requeues a trial that stopped before its prompt could be sent", () =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    yield* suspendedStory(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "Delegate")),
      Story.turnStarts(parent, "Delegate"),
      Story.when(delegateTrial(parent, child, "user")),
      Story.when(Thread.updateMetadata(child, { worktreePath: yield* makeWorktree })),
      Story.when(releasePrepared(child)),
      Story.call(Provider.openSession, { threadId: child }),
      Story.runs(child, ["starting"]),
      Story.emit(Provider.turnCompleted(parent)),
      restart,
      Story.runs(child, ["queued:held"]),
      Story.projection(child, ({ runs }) => assert.deepEqual(runs[0]?.modelSelection, trialModel)),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "OpenCode", modelSelection: openCodeModel },
  { name: "Codex", modelSelection: codexModel },
])("still requeues an ordinary $name run that may have been sent", ({ modelSelection }) => {
  const thread = Thread.ref("ordinary");
  return story(
    Story.when(Thread.create(thread, { modelSelection })),
    Story.when(Thread.send(thread, "First", { modelSelection })),
    Story.call(Provider.startTurn, { threadId: thread, text: /First/ }),
    Story.runs(thread, ["running"]),
    restart,
    Story.runs(thread, ["queued:held"]),
    Story.when(editFirstRun(thread)),
    Story.projection(thread, ({ runs }) =>
      assert.deepEqual(runs[0]?.modelSelection, otherInstanceModel),
    ),
  );
});

const recoveryLayer = (continueThreadsAfterServerUpdate: boolean) =>
  Layer.merge(
    WorkflowStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "opencode-trial-recovery" },
      ProviderAdapterRegistry.layerFromAdapters([
        {
          instanceId: openCodeModel.instanceId,
          driver: ProviderDriverKind.make("opencode"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: () => Effect.die("Recovery must not open a provider session"),
        },
      ]),
      {
        databaseLayer: SqlitePersistence.layerMemory,
        runEffectWorker: false,
        continueThreadsAfterServerUpdate,
        settings: {
          providerInstances: {
            [openCodeModel.instanceId]: {
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
            },
          },
        },
      },
    ),
  );

it.effect.each([
  {
    source: "workflow step",
    continuations: true,
    shutdown: false,
    message: { createdBy: "system", creationSource: "server" },
  },
  {
    source: "schedule after a crash",
    continuations: true,
    shutdown: false,
    message: {
      createdBy: "user",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make("trial-schedule"),
    },
  },
  {
    source: "schedule after a clean shutdown",
    continuations: true,
    shutdown: true,
    message: {
      createdBy: "user",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make("trial-schedule"),
    },
  },
  {
    source: "PR wake with continuation disabled",
    continuations: false,
    shutdown: false,
    message: {
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "monitor" },
        outcome: "updated",
        summary: "Check the PR",
      },
    },
  },
] as const)(
  "cancels a possibly sent trial from a $source without resending",
  ({ source, continuations, shutdown, message }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("trial-recovery");
      const messageId = MessageId.make("trial-recovery-step");
      const projectId = ProjectId.make("trial-recovery");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("trial-recovery:create"),
        threadId,
        projectId,
        title: "Trial workflow",
        modelSelection: trialModel,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      if (source === "workflow step") {
        const workflowStore = yield* WorkflowStore.WorkflowStore;
        yield* workflowStore.runStarted({
          runId: "trial-recovery",
          workflow: "workflow",
          version: 1,
          engineTag: "workflow@1",
          idempotencyKey: "trial-recovery",
          input: {},
        });
        yield* workflowStore.stepStarted("trial-recovery", "step", "agent", messageId);
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("trial-recovery:send"),
        threadId,
        messageId,
        text: "Check the PR",
        attachments: [],
        modelSelection: trialModel,
        dispatchMode: { type: "queue_after_active" },
        ...message,
      });
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const [run] = initial.runs;
      assert.deepEqual(initial.providerTurns, []);
      assert.isDefined(run);
      assert.equal(run.status, "starting");
      const now = yield* DateTime.now;
      yield* events.write({
        events: [
          {
            id: EventId.make("trial-recovery:running"),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
        ],
      });
      const resendId = CommandId.make(`command:restart-resend:${run.id}`);
      if (shutdown) {
        yield* recovery.reconcile("shutdown");
        assert.deepEqual(yield* outbox.listByCommandId(resendId), []);
      }
      yield* recovery.recover;
      const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(runs[0]?.status, "cancelled");
      assert.deepEqual(runs[0]?.modelSelection, trialModel);
      assert.deepEqual(runs[0]?.startedAt, now);
      assert.include(
        turnItems.map((item) => item.title),
        shutdown ? "Server shut down" : "Server restarted",
      );
      assert.deepEqual(yield* outbox.listByCommandId(resendId), []);

      yield* recovery.recover;
      const recoveredAgain = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(recoveredAgain.runs, runs);
      assert.deepEqual(recoveredAgain.turnItems, turnItems);
      assert.deepEqual(yield* outbox.listByCommandId(resendId), []);
    }).pipe(Effect.provide(recoveryLayer(continuations))),
);
