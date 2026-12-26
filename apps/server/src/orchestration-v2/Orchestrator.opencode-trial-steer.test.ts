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
  name: "opencode-trial-steer",
  defaultModel: codexModel,
  providers: {
    codex: { driver: "codex" },
    opencode: { driver: "opencode" },
    "opencode-other": { driver: "opencode" },
  },
});

const delegateTrial = (parent: ThreadId, child: ThreadId): CommandBuilder => {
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

const makeWorktree = FileSystem.FileSystem.pipe(
  Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped()),
);

const runningTrial = (parent: ThreadId, child: ThreadId, worktreePath: string) => [
  Story.when(Thread.create(parent)),
  Story.when(Thread.send(parent, "Delegate")),
  Story.turnStarts(parent, "Delegate"),
  Story.when(delegateTrial(parent, child)),
  Story.when(Thread.updateMetadata(child, { worktreePath })),
  Story.when(releasePrepared(child)),
  Story.turnStarts(child, /Trial work/),
  Story.runs(child, ["running"]),
];

const stateOf = ({ runs, attempts, messages, turnItems }: OrchestrationV2ThreadProjection) => ({
  runs,
  attempts,
  messages,
  turnItems,
});

it.effect.each([
  { onto: "another OpenCode instance", next: otherInstanceModel, action: Thread.steer },
  { onto: "the same instance", next: openCodeModel, action: Thread.steer },
  { onto: "another provider", next: codexModel, action: Thread.steer },
  { onto: "another provider by restart", next: codexModel, action: Thread.restart },
])("refuses to steer a running trial onto an ordinary selection on $onto", ({ next, action }) =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    let before: ReturnType<typeof stateOf> | undefined;
    yield* story(
      ...runningTrial(parent, child, yield* makeWorktree),
      Story.projection(child, (projection) => {
        before = stateOf(projection);
        assert.deepEqual(projection.runs[0]?.modelSelection, trialModel);
      }),
      Story.when(action(child, "Carry on", { modelSelection: next })),
      Story.rejected("OrchestratorDispatchError", /running OpenCode trial/),
      Story.projection(child, (projection) => assert.deepEqual(stateOf(projection), before)),
      Story.emit(Provider.turnCompleted(child)),
      Story.runs(child, ["completed"]),
      Story.call(Provider.steerTurn, { threadId: parent }),
      Story.succeed(Provider.steerTurn),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("steers a running trial that keeps its selection", () =>
  Effect.gen(function* () {
    const parent = Thread.ref("trial-parent");
    const child = Thread.ref("trial-child");
    yield* story(
      ...runningTrial(parent, child, yield* makeWorktree),
      Story.when(Thread.steer(child, "Also this", { modelSelection: trialModel })),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.runs(child, ["running"]),
      Story.projection(child, ({ runs, attempts }) => {
        assert.deepEqual(runs[0]?.modelSelection, trialModel);
        assert.lengthOf(attempts, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("restarts an ordinary run steered to another OpenCode instance", () => {
  const t = Thread.ref("ordinary");
  return story(
    Story.when(Thread.create(t, { modelSelection: openCodeModel })),
    Story.when(Thread.send(t, "First", { modelSelection: openCodeModel })),
    Story.turnStarts(t, "First"),
    Story.when(Thread.steer(t, "Move over", { modelSelection: otherInstanceModel })),
    Story.turnInterrupts(t),
    Story.call(Provider.unloadThread, { threadId: t }),
    Story.succeed(Provider.unloadThread),
    Story.turnStarts(t, /Move over/),
    Story.projection(t, ({ runs, attempts }) => {
      assert.deepEqual(runs[0]?.modelSelection, otherInstanceModel);
      assert.lengthOf(attempts, 2);
    }),
  );
});
