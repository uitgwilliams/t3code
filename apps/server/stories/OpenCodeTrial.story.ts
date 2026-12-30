import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { Provider, Story, Thread, type Steps } from "../testkit/story/Story.ts";
import { projectionOf, type CommandBuilder } from "../testkit/story/ThreadCommands.ts";

const ordinary = { instanceId: ProviderInstanceId.make("opencode"), model: "opencode-go/model" };
const trial = {
  ...ordinary,
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-ro" }],
};
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const alternate = { ...ordinary, instanceId: ProviderInstanceId.make("opencode_alt") };
const parent = Thread.ref("parent");
const child = Thread.ref("trial");
const story = Story.make({
  name: "opencode-trial",
  enrollOpenCodeProject: true,
  defaultModel: codex,
  providers: {
    codex: {
      scriptOpenSession: true,
      capabilities: {
        turns: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: false },
      },
    },
    opencode: { scriptOpenSession: true },
    opencode_alt: { scriptOpenSession: true, driver: "opencode" },
  },
});

const open = (threadId: typeof child, operation: typeof Provider.openSession, cwd?: string) => [
  Story.call(operation, { threadId, ...(cwd ? { cwd } : {}) }),
  Story.succeed(operation),
];

const startParent = [
  Story.when(Thread.create(parent)),
  Story.when(Thread.send(parent, "delegate work")),
  ...open(parent, story.providers.codex.openSession),
  Story.turnStarts(parent, "delegate work"),
];

function startTrial(thread: typeof child, cwd: string, modelSelection: ModelSelection = trial) {
  const delegate = Thread.delegate(parent, "trial task", {
    as: thread,
    completionWake: "settled_only",
  });
  const request: CommandBuilder = {
    ...delegate,
    build: Effect.fn("OpenCodeTrialStory.delegate")(function* (ctx, threadId) {
      const command = yield* delegate.build(ctx, threadId, threadId);
      if (command.type !== "delegated_task.request")
        return yield* Effect.die("Expected a local task");
      return {
        ...command,
        modelSelection,
        workspaceStrategy: { type: "worktree" as const, baseRef: "main" },
      };
    }),
  };
  const release: CommandBuilder = {
    _tag: "CommandBuilder",
    label: "finish preparing worktree",
    threadId: thread,
    build: Effect.fn("OpenCodeTrialStory.release")(function* (ctx, threadId) {
      const projection = yield* projectionOf(ctx.orchestrator, threadId);
      return {
        type: "prepared-run.release" as const,
        commandId: ctx.nextCommandId("release"),
        threadId,
        runId: projection.runs[0]!.id,
      };
    }),
  };
  return [
    Story.when(request),
    Story.when(Thread.updateMetadata(thread, { worktreePath: cwd, branch: "trial" })),
    Story.when(release),
    ...open(thread, story.providers.opencode.openSession, cwd),
    Story.turnStarts(thread, /trial task$/),
  ];
}

const trialWorktree = Effect.fn("OpenCodeTrialStory.worktree")(function* () {
  return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "t3-trial-worktree-",
  });
});

const withTrial = Effect.fn("OpenCodeTrialStory.withTrial")(
  function* (steps: (cwd: string) => ReadonlyArray<Steps>) {
    const cwd = yield* trialWorktree();
    yield* story(...startParent, ...startTrial(child, cwd), ...steps(cwd));
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

const completedAndReleased = [
  Story.emit(Provider.turnCompleted(child)),
  Story.runs(child, ["completed"]),
  Story.emit(Provider.streamEnded(child)),
  Story.projection(child, ({ providerSessions }) => {
    assert.isFalse(providerSessions.some((session) => session.status === "ready"));
  }),
];

it.effect.each([ordinary, codex])(
  "refuses an unmarked follow-up on $instanceId",
  (modelSelection) =>
    withTrial(() => [
      completedAndReleased.flat(),
      Story.when(Thread.send(child, "unmarked", { modelSelection })),
      Story.runs(child, ["completed", "failed"]),
      Story.projection(child, ({ turnItems }) => {
        assert.equal(
          turnItems.findLast((item) => item.type === "error")?.failure.message,
          "This thread requires an OpenCode trial selection.",
        );
      }),
    ]),
);

it.effect.each([ordinary, alternate, codex])(
  "preserves the active trial on restart with $instanceId",
  (modelSelection) =>
    withTrial(() => [
      Story.when(Thread.restart(child, "unmarked restart", { modelSelection })),
      Story.rejected("OrchestratorDispatchError", /requires an OpenCode trial selection/),
      Story.projection(child, ({ runs }) => {
        assert.deepEqual(runs[0]?.modelSelection, trial);
        assert.equal(runs[0]?.status, "running");
      }),
    ]),
);

it.effect.each(["model", "provider"] as const)("keeps trial history after a %s change", (change) =>
  withTrial(() => [
    completedAndReleased.flat(),
    Story.when(
      change === "model" ? Thread.setModel(child, ordinary) : Thread.switchProvider(child, codex),
    ),
    Story.when(Thread.send(child, "unmarked after selection change")),
    Story.runs(child, ["completed", "failed"]),
  ]),
);

it.effect("remembers a thread's trial selection before it has any runs", () => {
  const threadId = Thread.ref("trial-before-run");
  return story(
    Story.when(Thread.create(threadId, { modelSelection: trial })),
    Story.when(Thread.switchProvider(threadId, codex)),
    Story.when(Thread.send(threadId, "first prompt")),
    Story.runs(threadId, ["failed"]),
  );
});

it.effect("refuses an unmarked queued follow-up once the trial completes", () =>
  withTrial(() => [
    Story.when(Thread.queue(child, "unmarked queued prompt", { modelSelection: ordinary })),
    Story.runs(child, ["running", "queued"]),
    Story.emit(Provider.turnCompleted(child)),
    Story.runs(child, ["completed", "failed"]),
  ]),
);

it.effect("starts a marked follow-up after releasing the trial session", () =>
  withTrial((cwd) => [
    completedAndReleased.flat(),
    Story.when(Thread.send(child, "marked again", { modelSelection: trial })),
    open(child, story.providers.opencode.openSession, cwd),
    Story.turnStarts(child, /marked again$/),
    Story.runs(child, ["completed", "running"]),
  ]),
);

it.effect.each([
  ordinary,
  {
    ...ordinary,
    options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" }],
  },
])("starts another ordinary or test-disabled OpenCode turn after idle Stop", (selection) =>
  Effect.gen(function* () {
    const cwd = yield* trialWorktree();
    const setup =
      selection === ordinary
        ? [
            Story.when(Thread.create(child, { modelSelection: ordinary, worktreePath: cwd })),
            Story.when(Thread.send(child, "first prompt")),
            ...open(child, story.providers.opencode.openSession, cwd),
            Story.turnStarts(child, "first prompt"),
          ]
        : [...startParent, ...startTrial(child, cwd, selection).flat()];
    yield* story(
      ...setup,
      completedAndReleased.flat(),
      Story.when({
        _tag: "CommandBuilder",
        label: "stop the idle thread",
        threadId: child,
        build: (ctx, threadId) =>
          Effect.succeed({
            type: "thread.stop",
            commandId: ctx.nextCommandId("stop-idle-opencode"),
            threadId,
          }),
      } satisfies CommandBuilder),
      Story.when(Thread.send(child, "continue after stop", { modelSelection: selection })),
      open(child, story.providers.opencode.openSession, cwd),
      Story.turnStarts(child, /continue after stop$/),
      Story.runs(child, ["completed", "running"]),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["trial first", "ordinary first"] as const)(
  "keeps ordinary threads on the same shared session ($0)",
  (order) =>
    Effect.gen(function* () {
      const cwd = yield* trialWorktree();
      const first = Thread.ref("first-ordinary");
      const second = Thread.ref("second-ordinary");
      const startOrdinary = [
        Story.when(Thread.create(first, { modelSelection: ordinary })),
        Story.when(Thread.send(first, "ordinary prompt")),
        ...open(first, story.providers.opencode.openSession),
        Story.turnStarts(first, "ordinary prompt"),
      ];
      yield* story(
        ...startParent,
        ...(order === "trial first"
          ? [...startTrial(child, cwd), ...startOrdinary]
          : [...startOrdinary, ...startTrial(child, cwd)]),
        Story.when(Thread.create(second, { modelSelection: ordinary })),
        Story.when(Thread.send(second, "another ordinary prompt")),
        Story.turnStarts(second, "another ordinary prompt"),
        completedAndReleased.flat(),
        ...[first, second].flatMap((thread) => [
          Story.runs(thread, ["running"]),
          Story.projection(thread, ({ providerSessions }) => {
            assert.deepEqual(
              providerSessions.map(({ id }) => id),
              ["provider-session:provider-instance:opencode:shared"],
            );
            assert.isTrue(providerSessions.some(({ status }) => status === "ready"));
          }),
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["completion", "failure", "cancellation"] as const)(
  "keeps a write trial running when another trial closes after $0",
  (reason) =>
    Effect.gen(function* () {
      const firstCwd = yield* trialWorktree();
      const secondCwd = yield* trialWorktree();
      const thirdCwd = yield* trialWorktree();
      const second = Thread.ref("write-trial");
      const third = Thread.ref("third-trial");
      const writeTrial = {
        ...trial,
        options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" }],
      };
      const closeFirst =
        reason === "completion"
          ? [Story.emit(Provider.turnCompleted(child))]
          : reason === "failure"
            ? [
                Story.emit(
                  Provider.turnFailed(child, {
                    message: "Trial process failed",
                    class: "transport_error",
                  }),
                ),
                Story.emit(Provider.streamEnded(child)),
              ]
            : [
                Story.when(Thread.interrupt(child)),
                ...Story.turnInterrupts(child),
                Story.emit(Provider.streamEnded(child)),
              ];
      let firstSessionId: ProviderSessionId | undefined;
      yield* story(
        ...startParent,
        ...startTrial(child, firstCwd),
        Story.projection(child, ({ providerSessions }) => {
          firstSessionId = providerSessions[0]?.id;
          assert.isDefined(firstSessionId);
        }),
        ...startTrial(second, secondCwd, writeTrial),
        Story.projection(second, ({ providerSessions }) => {
          assert.lengthOf(providerSessions, 1);
          assert.notEqual(providerSessions[0]?.id, firstSessionId);
          assert.equal(providerSessions[0]?.cwd, secondCwd);
        }),
        ...startTrial(third, thirdCwd),
        Story.runs(child, ["running"]),
        Story.runs(second, ["running"]),
        Story.runs(third, ["running"]),
        ...closeFirst,
        Story.events(child, (events) => {
          const update = events
            .flatMap((event) => (event.type === "provider-session.updated" ? [event.payload] : []))
            .at(-1);
          assert.equal(update?.id, firstSessionId);
          assert.oneOf(update?.status, ["stopped", "error"]);
        }),
        Story.runs(second, ["running"]),
        Story.runs(third, ["running"]),
        Story.emit(Provider.turnCompleted(second)),
        Story.runs(second, ["completed"]),
        Story.emit(Provider.turnCompleted(third)),
        Story.runs(third, ["completed"]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("uses the saved trial session ID after startup recovery", () => {
  let savedSessionId: ProviderSessionId | undefined;
  return withTrial((cwd) => [
    Story.projection(child, ({ providerSessions }) => {
      savedSessionId = providerSessions[0]?.id;
      assert.isDefined(savedSessionId);
    }),
    completedAndReleased.flat(),
    Story.reconcile("startup"),
    Story.turnStarts(parent),
    Story.when(Thread.send(child, "after startup", { modelSelection: trial })),
    open(child, story.providers.opencode.openSession, cwd),
    Story.turnStarts(child, /after startup$/),
    Story.projection(child, ({ providerThreads, providerSessions }) => {
      assert.deepEqual(
        providerSessions.map(({ id }) => id),
        [savedSessionId],
      );
      assert.equal(providerThreads.at(-1)?.providerSessionId, savedSessionId);
    }),
  ]);
});

it.effect("remembers a trial run after editing its queued selection", () => {
  const normal = Thread.ref("queued-trial-edit");
  return story(
    Story.when(Thread.create(normal, { modelSelection: ordinary })),
    Story.when(Thread.send(normal, "ordinary prompt")),
    open(normal, story.providers.opencode.openSession),
    Story.turnStarts(normal, "ordinary prompt"),
    Story.when(Thread.queue(normal, "marked queue entry", { modelSelection: trial })),
    Story.when(
      Thread.editQueued(normal, 0, { text: "unmarked queue entry", modelSelection: ordinary }),
    ),
    Story.emit(Provider.turnCompleted(normal)),
    Story.runs(normal, ["completed", "failed"]),
  );
});

it.effect("refuses an unmarked run in a fork that inherits the trial selection", () =>
  withTrial(() => {
    const fork = Thread.ref("trial-fork");
    return [
      completedAndReleased.flat(),
      Story.when(Thread.fork(child, fork)),
      Story.when(Thread.send(fork, "unmarked fork prompt", { modelSelection: ordinary })),
      Story.runs(fork, ["failed"]),
    ];
  }),
);

it.effect("starts an ordinary thread on a deleted trial's reused worktree path", () =>
  withTrial((cwd) => {
    const other = Thread.ref("reused-worktree");
    return [
      completedAndReleased.flat(),
      Story.when(Thread.delete(child)),
      Story.when(Thread.create(other, { worktreePath: cwd })),
      Story.when(Thread.send(other, "ordinary prompt")),
      Story.turnStarts(other, "ordinary prompt"),
      Story.runs(other, ["running"]),
    ];
  }),
);

it.effect("starts an ordinary thread after a trial moves to its worktree path", () =>
  Effect.gen(function* () {
    const other = Thread.ref("existing-worktree");
    const shared = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "t3-ordinary-worktree-",
    });
    yield* withTrial(() => [
      completedAndReleased.flat(),
      Story.when(Thread.create(other, { worktreePath: shared })),
      Story.when(Thread.updateMetadata(child, { worktreePath: shared })),
      Story.when(Thread.send(other, "ordinary prompt")),
      Story.turnStarts(other, "ordinary prompt"),
      Story.runs(other, ["running"]),
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses an unmarked rewind before opening a session and still allows a marked rewind",
  () =>
    withTrial((cwd) => [
      completedAndReleased.flat(),
      Story.when(Thread.setModel(child, ordinary)),
      Story.when(Thread.rollback(child, 0, { restoreFiles: false })),
      Story.rejected("OrchestratorDispatchError", /requires an OpenCode trial selection/),
      Story.runs(child, ["completed"]),
      Story.projection(child, ({ thread }) => {
        assert.isUndefined(thread.rollbackRequestId);
      }),
      Story.when(Thread.setModel(child, trial)),
      Story.when(Thread.rollback(child, 0, { restoreFiles: false })),
      open(child, story.providers.opencode.openSession, cwd),
      Story.call(story.providers.opencode.rollbackThread, { threadId: child }),
      Story.succeed(story.providers.opencode.rollbackThread),
      Story.runs(child, ["rolled_back"]),
    ]),
);

it.effect.each(["retry", "restart"] as const)(
  "refuses to reopen a trial rewind with an unmarked selection after %s",
  (recovery) =>
    withTrial((cwd) => [
      completedAndReleased.flat(),
      Story.when(Thread.rollback(child, 0, { restoreFiles: false })),
      Story.call(story.providers.opencode.openSession, { threadId: child, cwd }),
      Story.when(Thread.setModel(child, ordinary)),
      recovery === "restart"
        ? Story.reconcile("startup", { abortInFlightCalls: true })
        : Story.fail(story.providers.opencode.openSession, Provider.openSessionError("transient")),
      ...Array.from({ length: 4 }, () => Story.advance("1 second")),
      ...(recovery === "restart" ? Story.turnStarts(parent) : []),
      Story.projection(child, ({ thread }) => {
        assert.isDefined(thread.rollbackRequestId);
        assert.equal(thread.rollbackFailure?.requestId, thread.rollbackRequestId);
      }),
    ]).pipe(
      // The runner lists unanswered calls before failed effects. Allow only the failed rewind.
      Effect.catchTags({
        StoryFailure: (error) =>
          error.reason.startsWith(
            "failed outbox effects: provider-thread.rollback [failed, attempts=5]",
          )
            ? Effect.void
            : Effect.fail(error),
      }),
    ),
);

it.effect("cancels a steer the trial did not read and sends its sender one notice", () =>
  withTrial(() => [
    Story.when(
      Thread.steer(child, "unread update", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: parent,
        modelSelection: trial,
      }),
    ),
    Story.call(Provider.steerTurn, { threadId: child, text: /unread update$/ }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.steerUpdated(child, { status: "pending" })),
    Story.emit(Provider.turnCompleted(child)),
    Story.runs(child, ["completed"]),
    Story.projection(child, ({ turnItems }) => {
      const steer = turnItems.find(
        (item) => item.type === "user_message" && item.inputIntent === "steer",
      );
      assert.equal(steer?.status, "cancelled");
    }),
    Story.resumeQueuedRuns(),
    Story.projection(parent, ({ messages }) => {
      assert.lengthOf(
        messages.filter(
          (message) => message.notification?.summary === "Steer delivery not confirmed",
        ),
        1,
      );
    }),
  ]),
);
