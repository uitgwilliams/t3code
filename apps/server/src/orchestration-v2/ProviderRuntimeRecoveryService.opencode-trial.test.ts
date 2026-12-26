import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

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

it.effect("still resends an agent's trial with its selection", () =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    yield* story(
      ...sentTrial(parent, child, "agent", yield* makeWorktree),
      restart,
      Story.turnStarts(child, /Trial work/),
      Story.runs(child, ["running"]),
      Story.projection(child, ({ runs }) => assert.deepEqual(runs[0]?.modelSelection, trialModel)),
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
