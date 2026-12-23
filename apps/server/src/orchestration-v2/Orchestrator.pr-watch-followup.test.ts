import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { AgentUnwatchRun, agentUnwatchItemPrefix } from "./delegatedTaskWatch.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { Provider, type Steps, Story, Thread } from "../../testkit/story/Story.ts";
import {
  type CommandBuilder,
  type CommandContext,
  projectionOf,
} from "../../testkit/story/ThreadCommands.ts";
import type { ProviderEventBuilder } from "../../testkit/story/ProviderEvents.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";

const pr = { host: "github.com", repository: "example/project", number: 1 };
const watch = (threadId: ThreadId, watching: boolean, byChild = true): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: watching ? "watch the pull request" : "unwatch the pull request",
  threadId,
  build: Effect.fn("Story.prWatch")(function* (ctx, id) {
    const { runs } = yield* projectionOf(ctx.orchestrator, id);
    const command = {
      type: "thread.pull-request.watch" as const,
      commandId: CommandId.make(`server:mcp-pr-watch:${id}:${ctx.nextCommandId("watch")}`),
      threadId: id,
      ...pr,
      watching,
      ...(watching ? { expectedRunId: runs.at(-1)?.id ?? null } : {}),
      ...(watching
        ? {
            checksPending: true,
            link: { url: "https://github.com/example/project/pull/1", source: "agent" as const },
          }
        : {}),
    };
    if (!watching && byChild) {
      yield* ctx.orchestrator
        .dispatch(command)
        .pipe(Effect.provideService(AgentUnwatchRun, runs.at(-1)?.id), Effect.orDie);
    }
    return command;
  }),
});

const read = (threadId: ThreadId, headSha: string, checksPending: boolean): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `read ${headSha}`,
  threadId,
  build: Effect.fn("Story.readWatchedPullRequest")(function* (ctx: CommandContext, id: ThreadId) {
    const { thread } = yield* projectionOf(ctx.orchestrator, id);
    const active = threadPullRequestsOf(thread)[0]?.watch;
    assert.isDefined(active);
    return {
      type: "thread.pull-request-watch.sync",
      commandId: ctx.nextCommandId("read"),
      threadId: id,
      ...pr,
      startedAt: active!.startedAt,
      watch: { ...active!, headSha, checksPending, passed: !checksPending },
      ...(checksPending
        ? {}
        : {
            wake: {
              messageId: MessageId.make(`message:pr-watch:${headSha}`),
              text: `${headSha} passed`,
              notification: {
                source: { kind: "monitor" },
                summary: "Checks passed",
                outcome: "completed",
              },
            },
          }),
    } as const satisfies OrchestrationV2InternalCommand;
  }) as unknown as Extract<CommandBuilder, { readonly peerId?: undefined }>["build"],
});

const story = Story.make({
  name: "pr-watch-child-followup",
  providers: { codex: { capabilities: { turns: { supportsPassiveSteering: true } } } },
});
const parent = Thread.ref("parent");
const child = Thread.ref("child");

const autoSettle: CommandBuilder = {
  _tag: "CommandBuilder",
  threadId: child,
  label: "automatically settle the child",
  build: Effect.fn("Story.autoSettleChild")(function* (ctx: CommandContext, threadId: ThreadId) {
    const { thread } = yield* projectionOf(ctx.orchestrator, threadId);
    return {
      type: "thread.auto-settle",
      threadId,
      commandId: ctx.nextCommandId("auto-settle"),
      snapshotAt: thread.updatedAt,
    } as const satisfies OrchestrationV2ServerCommand;
  }) as unknown as Extract<CommandBuilder, { readonly peerId?: undefined }>["build"],
};

const firstHead = (scriptOpen = false) => [
  ...(scriptOpen
    ? [
        Story.when(Thread.create(parent), Thread.send(parent, "Check the pull request")),
        Story.call(Provider.openSession, { threadId: parent }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(parent, "Check the pull request"),
      ]
    : [Story.runningTurn(parent, "Check the pull request")]),
  Story.when(Thread.delegate(parent, "Check CI", { as: child, completionWake: "always" })),
  Story.turnStarts(child),
  Story.emit(Provider.turnCompleted(parent)),
  Story.when(watch(child, true), read(child, "first head", true)),
  Story.emit(Provider.assistantMessage(child, "Waiting for CI")),
  Story.emit(Provider.turnCompleted(child)),
  Story.projection(parent, ({ subagents }) => assert.isNull(subagents[0]?.result)),
  Story.when(read(child, "first head", false)),
  Story.turnStarts(child, "first head passed"),
  Story.when(
    Thread.queue(child, "Finish the CI review", {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: parent,
      explicitQueue: true,
    }),
  ),
  Story.emit(Provider.turnCompleted(child)),
  Story.turnStarts(child, /Finish the CI review/),
  Story.emit(Provider.assistantMessage(child, "First head passed")),
  Story.emit(Provider.turnCompleted(child)),
  Story.turnStarts(parent, /First head passed/),
  Story.when(Thread.acknowledgeDelegated(parent, child)),
  Story.emit(Provider.turnCompleted(parent)),
  Story.when(read(child, "second head", true)),
];

it.effect("reports the second watched head once after the child unwatches", () =>
  story(
    ...firstHead(),
    Story.when(read(child, "second head", false)),
    Story.turnStarts(child, "second head passed"),
    Story.when(watch(child, false)),
    Story.projection(parent, ({ subagents }) => assert.lengthOf(subagents, 1)),
    Story.emit(Provider.assistantMessage(child, "Second head passed and I stopped the watch")),
    Story.emit(Provider.turnCompleted(child)),
    Story.when(autoSettle),
    Story.call(Provider.unloadThread, { threadId: child }),
    Story.succeed(Provider.unloadThread),
    Story.turnStarts(parent, /Second head passed and I stopped the watch/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.reconcile(),
    Story.reconcile(),
    Story.runs(parent, ["completed", "completed", "completed"]),
    Story.projection(parent, ({ subagents, contextTransfers }) => {
      assert.lengthOf(subagents, 2);
      assert.lengthOf(
        contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
        2,
      );
    }),
  ),
);

const confirmWake: ProviderEventBuilder = {
  _tag: "ProviderEventBuilder",
  label: "provider reads the second head notice",
  threadId: child,
  build: (turn) =>
    Effect.succeed({
      events: [
        {
          type: "steer.updated",
          driver: turn.driver,
          threadId: turn.threadId,
          runId: turn.runId,
          messageId: MessageId.make("message:pr-watch:second head"),
          status: "completed",
        },
      ],
      ingested: (event) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "notification" &&
        event.payload.status === "completed",
    }),
};

it.effect.each(["joined", "explicit"] as const)("reports one result for a %s PR wake", (kind) =>
  story(
    ...firstHead(),
    Story.when(
      kind === "explicit"
        ? Thread.send(child, "Review notes")
        : Thread.queue(child, "Review notes", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "Review notes",
            },
          }),
    ),
    Story.turnStarts(child, "Review notes"),
    Story.when(read(child, "second head", false)),
    Story.call(Provider.steerTurn, { threadId: child, text: "second head passed" }),
    Story.succeed(Provider.steerTurn),
    Story.emit(confirmWake),
    Story.projection(child, ({ runs, messages }) => {
      const message = messages.find((row) => row.id === "message:pr-watch:second head");
      const run = runs.at(-1);
      assert.equal(message?.runId, run?.id);
      assert.equal(messages.find((row) => row.id === run?.userMessageId)?.text, "Review notes");
      assert.equal(message?.createdBy, "agent");
      assert.equal(message?.creationSource, "server");
      assert.equal(message?.notification?.source.kind, "monitor");
      assert.isUndefined(message?.context);
      assert.deepEqual(message?.createdAt, message?.updatedAt);
    }),
    Story.when(watch(child, false)),
    Story.emit(Provider.assistantMessage(child, "Review complete")),
    Story.emit(Provider.turnCompleted(child)),
    Story.turnStarts(parent, /Review complete/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.reconcile(),
    Story.runs(parent, ["completed", "completed", "completed"]),
    Story.projection(parent, ({ subagents }) => assert.lengthOf(subagents, 2)),
  ),
);

it.effect.each(["notice only", "external unwatch", "Stop"] as const)(
  "does not add a follow-up after %s",
  (ending) =>
    story(
      ...firstHead(),
      Story.when(read(child, "second head", false)),
      Story.turnStarts(child, "second head passed"),
      ...(ending === "Stop"
        ? [Story.when(watch(child, false), Thread.stop(child)), ...Story.turnInterrupts(child)]
        : [
            ...(ending === "external unwatch" ? [Story.when(watch(child, false, false))] : []),
            Story.emit(Provider.assistantMessage(child, "Checks noted")),
            Story.emit(Provider.turnCompleted(child)),
          ]),
      Story.when(autoSettle),
      Story.call(Provider.unloadThread, { threadId: child }),
      Story.succeed(Provider.unloadThread),
      Story.reconcile(),
      Story.runs(parent, ["completed", "completed"]),
      Story.projection(parent, ({ subagents }) => assert.lengthOf(subagents, 1)),
    ),
);

const afterMissedReaction = Story.make({
  name: "recover-pr-watch-child-followup",
  // Simulate losing the live reaction before the terminal run could be bound.
  wrapProjectionStore: (store) => ({
    ...store,
    getTurnItem: (input) =>
      input.itemId.startsWith(agentUnwatchItemPrefix)
        ? Effect.succeed(null)
        : store.getTurnItem(input),
  }),
});
it.effect("recovers the unbound unwatch across startup reconciliation", () =>
  afterMissedReaction(
    ...firstHead(),
    Story.when(read(child, "second head", false)),
    Story.turnStarts(child, "second head passed"),
    Story.when(watch(child, false)),
    Story.emit(Provider.turnCompleted(child)),
    Story.runs(parent, ["completed", "completed"]),
    Story.reconcile(),
    Story.turnStarts(parent, /stopped watching pull request/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.reconcile(),
    Story.runs(parent, ["completed", "completed", "completed"]),
    Story.projection(parent, ({ subagents }) => assert.lengthOf(subagents, 2)),
  ),
);

const restartStory = (continueThreadsAfterServerUpdate: boolean) =>
  Story.make({ name: "restart-pr-watch-followup", continueThreadsAfterServerUpdate });
const restart = () => Story.reconcile("startup", { abortInFlightCalls: true });
const secondHead = () => [
  Story.when(read(child, "second head", false)),
  Story.turnStarts(child, "second head passed"),
];
const twoMoreStartups = () => [
  Story.advance("1 second"),
  restart(),
  Story.advance("1 second"),
  restart(),
];
const noFollowup = () => [
  Story.runs(parent, ["completed", "completed"]),
  Story.projection(parent, ({ contextTransfers }) =>
    assert.lengthOf(
      contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
      1,
    ),
  ),
];
// A queued continuation can leave a child start parked while we answer its parent.
const parentTurn = Story.tag("parent", Provider.startTurn);
const oneFollowup = (report: RegExp) => [
  Story.call(parentTurn, { threadId: parent, text: report }),
  Story.succeed(parentTurn),
  Story.emit(Provider.turnRunning(parent)),
  Story.emit(Provider.turnCompleted(parent)),
  ...twoMoreStartups(),
  Story.projection(child, ({ runs, contextTransfers }) => {
    const report = contextTransfers.findLast((transfer) => transfer.type === "subagent_result");
    assert.equal(report?.sourcePoint.runId, runs.at(-1)?.id);
  }),
  Story.runs(parent, ["completed", "completed", "completed"]),
  Story.projection(parent, ({ contextTransfers }) =>
    assert.lengthOf(
      contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
      2,
    ),
  ),
];

it.effect("restart continuation reports its final outcome", () =>
  restartStory(true)(
    ...firstHead(),
    ...secondHead(),
    Story.when(watch(child, false)),
    restart(),
    Story.turnStarts(child, /Continue where you left off/),
    ...noFollowup(),
    Story.emit(Provider.assistantMessage(child, "Finished after restart")),
    Story.emit(Provider.turnCompleted(child)),
    ...oneFollowup(/Finished after restart/),
  ),
);

it.effect("restart without continuation reports cancellation", () =>
  restartStory(false)(
    ...firstHead(),
    ...secondHead(),
    Story.when(watch(child, false)),
    restart(),
    Story.runs(child, ["completed", "completed", "completed", "cancelled"]),
    ...oneFollowup(/ended with status cancelled/),
  ),
);

it.effect("unwatch in a restart continuation reports once", () =>
  restartStory(true)(
    ...firstHead(),
    ...secondHead(),
    restart(),
    Story.turnStarts(child, /Continue where you left off/),
    Story.when(watch(child, false)),
    Story.emit(Provider.assistantMessage(child, "Unwatched after restart")),
    Story.emit(Provider.turnCompleted(child)),
    ...oneFollowup(/Unwatched after restart/),
  ),
);

it.effect("second restart keeps a single parent result", () =>
  restartStory(true)(
    ...firstHead(),
    ...secondHead(),
    Story.when(watch(child, false)),
    restart(),
    Story.turnStarts(child, /Continue where you left off/),
    Story.advance("1 second"),
    restart(),
    Story.turnStarts(child, /Continue where you left off/),
    ...noFollowup(),
    Story.emit(Provider.assistantMessage(child, "Finished after two restarts")),
    Story.emit(Provider.turnCompleted(child)),
    ...oneFollowup(/Finished after two restarts/),
  ),
);

it.effect.each(["child", "parent"] as const)("%s Stop survives restart without a wake", (who) =>
  restartStory(false)(
    ...firstHead(),
    ...secondHead(),
    Story.when(watch(child, false)),
    Story.advance("1 second"),
    Story.when(Thread.stop(who === "child" ? child : parent)),
    Story.call(Provider.interruptTurn, { threadId: child }),
    restart(),
    Story.runs(child, ["completed", "completed", "completed", "cancelled"]),
    ...noFollowup(),
  ),
);

it.effect("cancelling an unstarted watch wake produces no result", () =>
  Story.make({
    name: "cancel-unstarted-watch",
    continueThreadsAfterServerUpdate: false,
    providers: {
      codex: { capabilities: { turns: { supportsActiveSteering: false } } },
    },
  })(
    ...firstHead(),
    Story.when(
      Thread.queue(child, "Check related notes", {
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Check related notes",
        },
      }),
    ),
    Story.turnStarts(child, "Check related notes"),
    Story.when(read(child, "second head", false)),
    Story.runs(child, ["completed", "completed", "completed", "running", "queued"]),
    Story.when(Thread.cancelQueued(child)),
    ...twoMoreStartups(),
    ...noFollowup(),
  ),
);

it.effect("rolling back the action produces no result", () =>
  afterMissedReaction(
    ...firstHead(),
    ...secondHead(),
    Story.when(watch(child, false)),
    Story.emit(Provider.turnCompleted(child)),
    Story.when(Thread.rollback(child, 3, { restoreFiles: false })),
    Story.call(Provider.rollbackThread, { threadId: child }),
    Story.succeed(Provider.rollbackThread),
    Story.runs(child, ["completed", "completed", "completed", "rolled_back"]),
    ...twoMoreStartups(),
    ...noFollowup(),
  ),
);

it.effect("restart of a plain notice produces no result", () =>
  restartStory(true)(
    ...firstHead(),
    ...secondHead(),
    restart(),
    Story.turnStarts(child, /Continue where you left off/),
    Story.emit(Provider.assistantMessage(child, "Checks noted")),
    Story.emit(Provider.turnCompleted(child)),
    Story.reconcile(),
    ...noFollowup(),
  ),
);

it.effect.each([true, false])(
  "explicit follow-up retains its result with continuation %s",
  (resume) =>
    restartStory(resume)(
      ...firstHead(),
      Story.when(Thread.send(child, "Review notes")),
      Story.turnStarts(child, "Review notes"),
      restart(),
      ...(resume
        ? [
            Story.turnStarts(child, /Continue where you left off/),
            Story.emit(Provider.assistantMessage(child, "Explicit follow-up finished")),
            Story.emit(Provider.turnCompleted(child)),
          ]
        : []),
      ...oneFollowup(resume ? /Explicit follow-up finished/ : /ended with status cancelled/),
    ),
);

const followupSource = (kind: "explicit" | "unwatch") =>
  kind === "explicit"
    ? [Story.when(Thread.send(child, "Review notes")), Story.turnStarts(child, "Review notes")]
    : [...secondHead(), Story.when(watch(child, false))];

const beforeStart = (kind: "explicit" | "unwatch", ...steps: Steps[]) => {
  // Story restarts the workers but keeps the in-memory provider. Close its stream
  // after recovery reads the live run so the continuation must open a new session.
  let closeSession = Effect.void;
  const story = Story.make({
    wrapProjectionStore: (store) => ({
      ...store,
      getRuntimeRecoveryProjection: (id) =>
        store.getRuntimeRecoveryProjection(id).pipe(Effect.tap(() => closeSession)),
    }),
    name: "restart-before-provider-turn",
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { scriptOpenSession: true } },
  });

  return story(
    ...firstHead(true),
    ...followupSource(kind),
    Story.emit({
      _tag: "ProviderEventBuilder",
      label: "end provider session on restart",
      threadId: child,
      build: (turn) => {
        closeSession = Queue.end(turn.session).pipe(Effect.asVoid);
        return Effect.succeed({ events: [] });
      },
    }),
    Story.advance("1 second"),
    restart(),
    Story.call(Provider.interruptTurn, { threadId: child }),
    Story.succeed(Provider.interruptTurn),
    Story.call(Provider.openSession, { threadId: child }),
    Story.projection(child, ({ runs }) => {
      assert.equal(runs.at(-1)?.status, "starting");
      assert.isNull(runs.at(-1)?.startedAt);
    }),
    ...noFollowup(),
    ...steps,
  );
};

it.effect.each(["explicit", "unwatch"] as const)(
  "%s reports cancellation at the restart limit before the provider turn starts",
  (kind) =>
    beforeStart(
      kind,
      ...Array.from({ length: 2 }, () => [
        Story.advance("1 second"),
        restart(),
        Story.call(Provider.openSession, { threadId: child }),
        ...noFollowup(),
      ]),
      Story.advance("1 second"),
      restart(),
      Story.projection(child, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "cancelled");
        assert.isNull(runs.at(-1)?.startedAt);
      }),
      Story.call(Provider.openSession, { threadId: parent }),
      Story.succeed(Provider.openSession),
      ...oneFollowup(/ended with status cancelled/),
    ),
);

it.effect.each(["explicit", "unwatch"] as const)(
  "%s reports failure after session open retries run out",
  (kind) =>
    beforeStart(
      kind,
      // Three continuation attempts, each with five attempts to open the session.
      ...Array.from({ length: 15 }, (_, attempt) => [
        ...(attempt === 0
          ? []
          : [
              Story.advance("10 minutes"),
              Story.call(Provider.openSession, { threadId: child }),
              ...noFollowup(),
            ]),
        Story.fail(Provider.openSession, Provider.openSessionError("provider unavailable")),
        ...(attempt === 4 || attempt === 9
          ? [
              Story.projection(child, ({ runs }) => assert.equal(runs.at(-1)?.status, "failed")),
              ...twoMoreStartups(),
              ...noFollowup(),
            ]
          : []),
      ]),
      Story.advance("10 minutes"),
      Story.projection(child, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "failed");
        assert.isNull(runs.at(-1)?.startedAt);
      }),
      Story.call(Provider.openSession, { threadId: parent }),
      Story.succeed(Provider.openSession),
      ...oneFollowup(/Failed to open codex provider session/),
    ),
);

it.effect("Stop while the restart continuation is starting suppresses the follow-up", () =>
  beforeStart(
    "unwatch",
    Story.when(Thread.stop(child)),
    ...noFollowup(),
    ...twoMoreStartups(),
    ...noFollowup(),
  ),
);

it.effect.each(["Stop", "explicit", "unwatch"] as const)(
  "%s with a queued restart continuation",
  (kind) => {
    let projections: ProjectionStoreV2Shape;
    const queued = Story.make({
      name: "queued-restart",
      continueThreadsAfterServerUpdate: true,
      wrapProjectionStore: (store) => {
        projections = store;
        return store;
      },
    });
    return queued(
      ...firstHead(),
      ...followupSource(kind === "explicit" ? "explicit" : "unwatch"),
      restart(),
      Story.call(Provider.startTurn, { threadId: child }),
      // The restart dispatcher normally starts immediately. Stage the queued state
      // before the provider accepts the turn, then use the real queue commands.
      Story.emit({
        _tag: "ProviderEventBuilder",
        label: "stage the continuation in the queue",
        threadId: child,
        build: Effect.fn("Story.queueContinuation")(function* (turn, ctx) {
          const { runs } = yield* projectionOf(ctx.orchestrator, turn.threadId);
          const run = runs.at(-1)!;
          assert.isDefined(run.restartContinuationOfRunId);
          yield* projections
            .apply({
              id: EventId.make("event:queued-continuation"),
              type: "run.updated",
              threadId: turn.threadId,
              runId: run.id,
              occurredAt: run.requestedAt,
              payload: { ...run, status: "queued", startedAt: null, queuePosition: 1 },
            })
            .pipe(Effect.orDie);
          return { events: [] };
        }),
      }),
      Story.runs(child, ["completed", "completed", "completed", "cancelled", "queued"]),
      ...noFollowup(),
      Story.when(kind === "Stop" ? Thread.stop(child) : Thread.cancelQueued(child)),
      ...(kind === "Stop"
        ? [
            Story.runs(child, ["completed", "completed", "completed", "cancelled", "queued:held"]),
            ...twoMoreStartups(),
            ...noFollowup(),
          ]
        : [
            Story.runs(child, ["completed", "completed", "completed", "cancelled", "cancelled"]),
            ...oneFollowup(/ended with status cancelled/),
          ]),
    );
  },
);

const activateGoal = (threadId: ThreadId): ProviderEventBuilder => ({
  _tag: "ProviderEventBuilder",
  label: "provider activates a goal",
  threadId,
  build: Effect.fn("Story.activateGoal")(function* (turn, ctx) {
    const { providerThreads } = yield* projectionOf(ctx.orchestrator, turn.threadId);
    const providerThread = providerThreads.find((row) => row.id === turn.providerThreadId);
    assert.isDefined(providerThread);
    return {
      events: [
        {
          type: "provider_thread.updated",
          driver: turn.driver,
          providerThread: {
            ...providerThread!,
            goal: { objective: "Finish the release", status: "active" },
            updatedAt: yield* DateTime.now,
          },
        },
      ],
      ingested: (event) =>
        event.type === "provider-thread.updated" && event.payload.goal?.status === "active",
    };
  }),
});

it.effect(
  "queues a PR wake on an active goal without passive steering and delivers it once after the turn",
  () => {
    const t = Thread.ref("goal-no-passive-pr-wake");
    return Story.make({
      name: "goal-no-passive-pr-wake",
      providers: {
        codex: {
          capabilities: {
            turns: { supportsActiveSteering: true, supportsPassiveSteering: false },
          },
        },
      },
    })(
      Story.runningTurn(t, "first"),
      Story.emit(activateGoal(t)),
      Story.when(watch(t, true), read(t, "head-1", false)),
      Story.runs(t, ["running", "queued"]),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "head-1 passed"),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed", "completed"]),
      Story.projection(t, ({ messages }) => {
        const wakes = messages.filter((message) => message.text === "head-1 passed");
        assert.lengthOf(wakes, 1);
      }),
    );
  },
);

it.effect.each([false, true])(
  "steers a PR wake once when passive steering is supported (activeGoal: %s)",
  (activeGoal) => {
    const t = Thread.ref(`passive-pr-wake-${String(activeGoal)}`);
    return story(
      Story.runningTurn(t, "first"),
      ...(activeGoal ? [Story.emit(activateGoal(t))] : []),
      Story.when(watch(t, true), read(t, "head-1", false)),
      Story.runs(t, ["running"]),
      Story.call(Provider.steerTurn, { threadId: t, text: "head-1 passed" }),
      Story.succeed(Provider.steerTurn),
      Story.emit({
        _tag: "ProviderEventBuilder",
        label: "provider reads the head-1 notice",
        threadId: t,
        build: (turn) =>
          Effect.succeed({
            events: [
              {
                type: "steer.updated",
                driver: turn.driver,
                threadId: turn.threadId,
                runId: turn.runId,
                messageId: MessageId.make("message:pr-watch:head-1"),
                status: "completed",
              },
            ],
            ingested: (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "notification" &&
              event.payload.status === "completed",
          }),
      }),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed"]),
      Story.projection(t, ({ messages }) => {
        const wakes = messages.filter((message) => message.text === "head-1 passed");
        assert.lengthOf(wakes, 1);
      }),
    );
  },
);

it.effect("still steers a goal notice on an active goal without passive steering", () => {
  const t = Thread.ref("goal-notice-no-passive");
  return Story.make({
    name: "goal-notice-no-passive",
    providers: {
      codex: {
        capabilities: {
          turns: { supportsActiveSteering: true, supportsPassiveSteering: false },
        },
      },
    },
  })(
    Story.runningTurn(t, "first"),
    Story.emit(activateGoal(t)),
    Story.when(
      Thread.queue(t, "Goal progress notice", {
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "command" },
          summary: "Goal progress",
          outcome: "updated",
        },
      }),
    ),
    Story.runs(t, ["running"]),
    Story.call(Provider.steerTurn, { threadId: t, text: "Goal progress notice" }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.turnCompleted(t)),
    Story.runs(t, ["completed"]),
  );
});
