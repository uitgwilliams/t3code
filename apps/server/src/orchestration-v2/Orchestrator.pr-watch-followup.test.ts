import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2InternalCommand,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { AgentUnwatchRun, agentUnwatchItemPrefix } from "./delegatedTaskWatch.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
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
    let projections: ProjectionStore.ProjectionStoreV2Shape;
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

it.effect("does not report a requeued unread PR wake as a new result", () =>
  story(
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
    Story.call(Provider.steerTurn, { threadId: child, text: "second head passed" }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.turnCompleted(child)),
    Story.turnStarts(child, "second head passed"),
    Story.emit(Provider.assistantMessage(child, "Checks noted")),
    Story.emit(Provider.turnCompleted(child)),
    Story.reconcile(),
    Story.runs(parent, ["completed", "completed"]),
    Story.projection(parent, ({ subagents }) => assert.lengthOf(subagents, 1)),
  ),
);

// Archiving ends the watch, which makes its check results stale; its final notice stays current.
it.effect("retries an unread final watch notice once after its thread is unarchived", () => {
  const t = Thread.ref("archived-pr-wake");
  const { capture, notice } = endedNotice(t);
  return story(
    Story.runningTurn(t, "first"),
    Story.when(watch(t, true)),
    capture,
    Story.when(notice),
    Story.call(Provider.steerTurn, { threadId: t, text: "Pull request merged" }),
    Story.succeed(Provider.steerTurn),
    Story.when(Thread.archive(t)),
    ...Story.turnInterrupts(t),
    Story.call(Provider.unloadThread, { threadId: t }),
    Story.succeed(Provider.unloadThread),
    Story.reconcile(),
    Story.when(Thread.unarchive(t)),
    Story.turnStarts(t, "Pull request merged"),
    Story.emit(Provider.turnCompleted(t)),
    Story.reconcile(),
    Story.runs(t, ["interrupted", "completed"]),
  );
});

it.effect(
  "retries a side chat's unread final notice when unarchiving its parent restores it",
  () => {
    const main = Thread.ref("cascade-parent");
    const side = Thread.ref("cascade-side");
    const earlier = Thread.ref("cascade-archived-earlier");
    const unreadNotice = (t: ThreadId): ReadonlyArray<Steps> => {
      const { capture, notice } = endedNotice(t);
      return [
        Story.when(Thread.fork(main, t, { sideChat: true }), Thread.send(t, "side work")),
        Story.call(Provider.forkThread, { threadId: t }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(t, /side work/),
        Story.when(watch(t, true)),
        capture,
        Story.when(notice),
        Story.call(Provider.steerTurn, { threadId: t, text: "Pull request merged" }),
        Story.succeed(Provider.steerTurn),
      ];
    };
    const stopsAndUnloads = (t: ThreadId): ReadonlyArray<Steps> => [
      Story.turnInterrupts(t),
      Story.call(Provider.unloadThread, { threadId: t }),
      Story.succeed(Provider.unloadThread),
    ];
    return story(
      Story.runningTurn(main, "first"),
      Story.emit(Provider.turnCompleted(main)),
      ...unreadNotice(earlier),
      Story.when(Thread.archive(earlier)),
      ...stopsAndUnloads(earlier),
      Story.advance("1 second"),
      ...unreadNotice(side),
      Story.when(Thread.archive(main)),
      Story.call(Provider.unloadThread, { threadId: main }),
      Story.succeed(Provider.unloadThread),
      ...stopsAndUnloads(side),
      Story.when(Thread.unarchive(main)),
      Story.turnStarts(side, "Pull request merged"),
      Story.emit(Provider.turnCompleted(side)),
      Story.reconcile(),
      Story.runs(side, ["interrupted", "completed"]),
      // Archived on its own before its parent, so it stays archived with its notice unread.
      Story.runs(earlier, ["interrupted"]),
      Story.projection(earlier, ({ thread }) => assert.isNotNull(thread.archivedAt)),
    );
  },
);

// Coverage only: each skip leaves the source run without a continuation. The hand-off to
// `recoverDelegatedTask` after a skip is covered by the story for a changed provider.
it.effect.each([
  [
    "instance-disabled",
    { providerInstances: { codex: { driver: ProviderDriverKind.make("codex"), enabled: false } } },
    undefined,
  ],
  ["above-ceiling", {}, "approval-required"],
  ["source-ineligible", {}, undefined],
] as const)("skips the restart continuation: %s", ([reason, disabled, maxRuntimeMode]) => {
  const threadId = ThreadId.make("thread:continuation-skip");
  const instanceId = ProviderInstanceId.make("codex");
  const serverSettings = { continueThreadsAfterServerUpdate: true, ...disabled };
  const layerDatabase = SqlitePersistence.layerMemory;
  const layer = ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        ProviderReplayHarness.layerWithRegistry(
          { name: "continuation-skip" },
          ProviderAdapterRegistry.layerFromAdapters([
            StubAdapter.make({
              key: instanceId,
              config: {},
              calls: Calls.make(Quiescence.makeController().tracker),
              turns: new Map(),
            }),
          ]),
          {
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            serverSettings,
            ...(maxRuntimeMode === undefined
              ? {}
              : {
                  managedPolicy: {
                    schemaVersion: 1 as const,
                    organization: "Example",
                    limits: { maxRuntimeMode },
                  },
                }),
          },
        ),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest(serverSettings)),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );
  const skipped: Array<unknown> = [];
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create"),
      threadId,
      projectId: ProjectId.make("project:continuation-skip"),
      title: "Continuation skip",
      modelSelection: { instanceId, model: "test-model" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const source = runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:source-ended"),
      type: "run.updated",
      threadId,
      runId: source.id,
      providerInstanceId: source.providerInstanceId,
      occurredAt: now,
      payload: {
        ...source,
        status: reason === "source-ineligible" ? "completed" : "cancelled",
        startedAt: now,
        completedAt: now,
      },
    });
    // The ceiling arrived after the thread was given a broader mode.
    if (reason === "above-ceiling") {
      yield* projections.apply({
        id: EventId.make("event:broader-mode"),
        type: "thread.runtime-mode-updated",
        threadId,
        occurredAt: now,
        payload: { ...thread, runtimeMode: "full-access" },
      });
    }
    yield* continueRestartedRun({ threadId, sourceRunId: source.id }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            const [event, detail] = message as ReadonlyArray<unknown>;
            if (event === "orchestration-v2.restart-continuation.skipped") {
              skipped.push((detail as { readonly reason: string }).reason);
            }
          }),
        ]),
      ),
    );
    assert.deepEqual(skipped, [reason]);
    assert.lengthOf((yield* threads.getThreadRecords(threadId, ["runs"])).runs, 1);
  }).pipe(Effect.provide(layer));
});

const endedNotice = (threadId: ThreadId) => {
  let startedAt: string | undefined;
  let agentRunId: RunId | undefined;
  const capture: ReturnType<typeof Story.projection> = Story.projection(
    threadId,
    ({ thread, runs }) => {
      startedAt = threadPullRequestsOf(thread)[0]?.watch?.startedAt;
      agentRunId = runs.at(-1)?.id;
    },
  );
  const notice: CommandBuilder = {
    _tag: "CommandBuilder",
    threadId,
    label: "final watch-ended notice",
    build: ((ctx: CommandContext, id: ThreadId) =>
      Effect.sync(
        () =>
          ({
            type: "thread.pull-request-watch.sync",
            commandId: ctx.nextCommandId("ended"),
            threadId: id,
            ...pr,
            startedAt: startedAt!,
            watch: null,
            wake: {
              messageId: MessageId.make(`message:pr-watch:ended:${threadId}`),
              text: "Pull request merged",
              notification: {
                source: { kind: "monitor" },
                summary: "Merged",
                outcome: "completed",
              },
            },
          }) as const satisfies OrchestrationV2InternalCommand,
      )) as unknown as Extract<CommandBuilder, { readonly peerId?: undefined }>["build"],
  };
  // What `settle` from the thread's own agent sends once its turn ends.
  const agentSettle: CommandBuilder = {
    _tag: "CommandBuilder",
    threadId,
    label: "the agent's own settle",
    build: ((ctx: CommandContext, id: ThreadId) =>
      Effect.sync(
        () =>
          ({
            type: "thread.settle",
            commandId: ctx.nextCommandId("agent-settle"),
            threadId: id,
            expectedLatestRunId: agentRunId!,
          }) as const,
      )) as unknown as Extract<CommandBuilder, { readonly peerId?: undefined }>["build"],
  };
  return { capture, notice, agentSettle };
};

// Coverage only: sends the raw command, so it shows the settle being refused while the run is
// active, not the deferred settle that `closeThread` starts for the thread's own agent.
it.effect("delivers a final watch-ended notice that beats a raw settle command", () => {
  const t = Thread.ref("ended-then-settle");
  const { capture, notice, agentSettle } = endedNotice(t);
  return Story.make({ name: "ended-then-settle" })(
    Story.runningTurn(t, "first"),
    Story.when(watch(t, true)),
    capture,
    Story.when(notice),
    Story.when(agentSettle),
    Story.rejected("OrchestratorDispatchError", /is still running/),
    Story.call(Provider.steerTurn, { threadId: t, text: "Pull request merged" }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.turnCompleted(t)),
    // The steer was never read, so the notice gets its own turn, once.
    Story.turnStarts(t, "Pull request merged"),
    Story.emit(Provider.turnCompleted(t)),
    Story.reconcile(),
    Story.runs(t, ["completed", "completed"]),
    Story.projection(t, ({ thread }) => assert.notEqual(thread.settledOverride, "settled")),
  );
});

// Coverage only.
it.effect("sends no watch-ended notice after the agent's own settle ended the watch", () => {
  const t = Thread.ref("settle-then-ended");
  const { capture, notice, agentSettle } = endedNotice(t);
  return Story.make({ name: "settle-then-ended" })(
    Story.runningTurn(t, "first"),
    Story.when(watch(t, true)),
    capture,
    Story.emit(Provider.turnCompleted(t)),
    Story.when(agentSettle),
    Story.call(Provider.unloadThread, { threadId: t }),
    Story.succeed(Provider.unloadThread),
    Story.when(notice),
    Story.rejected("OrchestratorDispatchError", /pull request watch ended/),
    Story.reconcile(),
    Story.runs(t, ["completed"]),
    Story.projection(t, ({ thread }) => assert.equal(thread.settledOverride, "settled")),
  );
});

/**
 * Runs a thread whose own agent asked to settle, with the real `ThreadManagementService`. Unlike a
 * story, `quiet` leaves the turn-end checkpoint capture due, so the deferred settle goes first.
 */
const ownAgentSettle = Effect.fn("ownAgentSettle")(function* (
  name: string,
  options?: {
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly supportsPassiveSteering?: boolean;
    readonly providerInstances?: NonNullable<
      Parameters<typeof ServerSettings.layerTest>[0]
    >["providerInstances"];
  },
) {
  const threadId = ThreadId.make(`thread:${name}`);
  const instanceId = ProviderInstanceId.make("codex");
  const quiescence = Quiescence.makeController();
  const calls = Calls.make(quiescence.tracker);
  const turns = new Map<ThreadId, StubAdapter.StubTurn>();
  const serverSettings = {
    ...(options?.continueThreadsAfterServerUpdate === undefined
      ? {}
      : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
    providerInstances: {
      codex: { driver: ProviderDriverKind.make("codex"), enabled: true },
      ...options?.providerInstances,
    },
  };
  const layerDatabase = SqlitePersistence.layerMemory;
  const services = yield* Layer.build(
    ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name },
          ProviderAdapterRegistry.layerFromAdapters([
            StubAdapter.make({
              key: instanceId,
              config:
                options?.supportsPassiveSteering === undefined
                  ? {}
                  : {
                      capabilities: {
                        turns: { supportsPassiveSteering: options.supportsPassiveSteering },
                      },
                    },
              calls,
              turns,
            }),
          ]),
          { databaseLayer: layerDatabase, runEffectWorker: false, serverSettings },
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest(serverSettings)),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
    ),
  );
  const orchestrator = Context.get(services, Orchestrator.OrchestratorV2);
  const recovery = Context.get(
    services,
    ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
  );
  const worker = Context.get(services, EffectWorker.OrchestrationEffectWorkerV2);
  const outbox = Context.get(services, EffectOutbox.EffectOutboxV2);
  const eventSink = Context.get(services, EventSink.EventSinkV2);
  const threads = Context.get(services, ThreadManagementService.ThreadManagementService);
  const workers = yield* FiberSet.make<unknown, unknown>();

  /** Lets everything but outbox effects finish. */
  const quiet = Effect.gen(function* () {
    for (let turn = 0, last = -1; turn < 64; turn += 1) {
      yield* Effect.yieldNow;
      yield* quiescence.awaitIdle;
      const sequence = yield* eventSink.latestSequence();
      if (sequence !== last) turn = 0;
      last = sequence;
    }
  });
  const drain = Effect.gen(function* () {
    yield* quiet;
    while (Option.isSome(yield* worker.nextClaimableAt())) {
      yield* FiberSet.run(
        workers,
        quiescence.tracker
          .busy(worker.runOnce())
          .pipe(Effect.provideService(Quiescence.Quiescence, quiescence.tracker)),
        { startImmediately: true },
      );
      yield* quiet;
    }
  });
  let ids = 0;
  const context: CommandContext = {
    orchestrator,
    defaultModel: { instanceId, model: "test-model" },
    defaultProjectId: ProjectId.make(`project:${name}`),
    nextCommandId: (prefix) => CommandId.make(`${name}:${prefix}:${++ids}`),
    nextMessageId: (prefix) => MessageId.make(`${name}:${prefix}:${++ids}`),
  };
  const send = Effect.fnUntraced(function* (builder: CommandBuilder) {
    assert.isUndefined(builder.peerId);
    if (builder.peerId !== undefined) return;
    yield* orchestrator.dispatch(yield* builder.build(context, threadId));
  });
  const emit = Effect.fnUntraced(function* (event: ProviderEventBuilder) {
    const turn = turns.get(threadId)!;
    yield* Queue.offerAll(turn.session, (yield* event.build(turn, context)).events);
    yield* quiet;
  });
  const starts = Effect.fnUntraced(function* (text: string) {
    yield* drain;
    yield* calls.check(Provider.startTurn, { threadId, text });
    yield* calls.answer(Provider.startTurn, () => Exit.succeed(undefined));
    yield* drain;
    yield* emit(Provider.turnRunning(threadId));
    yield* drain;
  });
  const steers = Effect.fnUntraced(function* (text: string) {
    yield* drain;
    yield* calls.check(Provider.steerTurn, { threadId, text });
    yield* calls.answer(Provider.steerTurn, () => Exit.succeed(undefined));
    yield* drain;
  });
  // A watch as old as the request counts as started after it, so the clock moves first.
  const settle = TestClock.adjust(1).pipe(
    Effect.andThen(
      threads.closeThread({
        action: "settle",
        threadId,
        commandId: CommandId.make(`${name}:settle`),
        byOwnAgent: true,
      }),
    ),
    Effect.map((result) => assert.deepEqual(result, { settlesWhenTurnEnds: true })),
  );
  const archive = TestClock.adjust(1).pipe(
    Effect.andThen(
      threads.closeThread({
        action: "archive",
        threadId,
        commandId: CommandId.make(`${name}:archive`),
        byOwnAgent: true,
      }),
    ),
  );
  const state = orchestrator.getThreadProjection(threadId).pipe(
    Effect.map(({ thread, runs }) => ({
      settled: thread.settledOverride === "settled",
      runs: runs.map((run) => run.status),
      captured: runs[0]?.checkpointId !== null,
    })),
  );
  yield* send(Thread.create(threadId));
  yield* send(Thread.send(threadId, "first"));
  yield* starts("first");
  yield* send(watch(threadId, true));
  const reconcile = (trigger: "startup" | "shutdown") => recovery.reconcile(trigger);
  const startPrWakes = orchestrator.startRecoveredPullRequestWakes;
  return {
    threadId,
    context,
    calls,
    send,
    emit,
    starts,
    steers,
    drain,
    settle,
    archive,
    state,
    reconcile,
    startPrWakes,
    outbox,
    eventSink,
    orchestrator,
  };
});

const captureEnded = Effect.fnUntraced(function* (
  { capture, notice }: ReturnType<typeof endedNotice>,
  { context, threadId }: Effect.Success<ReturnType<typeof ownAgentSettle>>,
) {
  if (capture._tag === "Projection") {
    capture.check(yield* projectionOf(context.orchestrator, threadId));
  }
  return notice;
});

it.effect("delivers an unread final notice before the agent's own deferred settle", () =>
  Effect.gen(function* () {
    const t = yield* ownAgentSettle("deferred-settle-notice");
    const notice = yield* captureEnded(endedNotice(t.threadId), t);
    yield* t.settle;
    yield* t.send(notice);
    yield* t.steers("Pull request merged");
    yield* t.emit(Provider.turnCompleted(t.threadId));
    assert.deepEqual(yield* t.state, { settled: false, runs: ["completed"], captured: false });

    // The notice was never read, so it gets its own turn, once; the settle follows that turn.
    yield* t.starts("Pull request merged");
    assert.isFalse((yield* t.state).settled);
    yield* t.emit(Provider.turnCompleted(t.threadId));
    yield* t.drain;
    assert.deepEqual(yield* t.state, {
      settled: true,
      runs: ["completed", "completed"],
      captured: true,
    });
  }).pipe(Effect.scoped),
);

// Coverage only: the follow-up turn can itself finish with another notice unread.
it.effect(
  "delivers a final notice left unread in a wake's own turn before the deferred settle",
  () =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle("deferred-settle-second-notice");
      yield* t.send(read(t.threadId, "old head", true));
      const notice = yield* captureEnded(endedNotice(t.threadId), t);
      yield* t.settle;
      yield* t.send(read(t.threadId, "old head", false));
      yield* t.steers("old head passed");
      yield* t.emit(Provider.turnCompleted(t.threadId));
      yield* t.starts("old head passed");
      yield* t.send(notice);
      yield* t.steers("Pull request merged");
      yield* t.emit(Provider.turnCompleted(t.threadId));
      assert.isFalse((yield* t.state).settled);

      yield* t.starts("Pull request merged");
      yield* t.emit(Provider.turnCompleted(t.threadId));
      yield* t.drain;
      assert.deepEqual(yield* t.state, {
        settled: true,
        runs: ["completed", "completed", "completed"],
        captured: true,
      });
    }).pipe(Effect.scoped),
);

it.effect("settles before the checkpoint capture when no notice is unread", () =>
  Effect.gen(function* () {
    const t = yield* ownAgentSettle("deferred-settle-plain");
    yield* t.settle;
    yield* t.emit(Provider.turnCompleted(t.threadId));
    assert.deepEqual(yield* t.state, { settled: true, runs: ["completed"], captured: false });
  }).pipe(Effect.scoped),
);

it.effect("settles as soon as recovery drops a stale unread notice", () =>
  Effect.gen(function* () {
    const t = yield* ownAgentSettle("deferred-settle-stale");
    yield* t.send(read(t.threadId, "old head", true));
    yield* t.settle;
    yield* t.send(read(t.threadId, "old head", false));
    yield* t.steers("old head passed");
    // A push makes the unread result stale.
    yield* t.send(read(t.threadId, "new head", true));
    yield* t.emit(Provider.turnCompleted(t.threadId));
    assert.isFalse((yield* t.state).settled);
    yield* t.drain;
    assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    // No clock moved, so the settle did not wait for its timeout.
    assert.deepEqual(yield* t.state, {
      settled: true,
      runs: ["completed", "cancelled"],
      captured: true,
    });
  }).pipe(Effect.scoped),
);

const archiveBeforeCapture = Effect.fn("archiveBeforeCapture")(function* (kind: "check" | "final") {
  const t = yield* ownAgentSettle(`deferred-settle-archived-${kind}`);
  const { threadId } = t;
  if (kind === "check") yield* t.send(read(threadId, "old head", true));
  const notice =
    kind === "check"
      ? read(threadId, "old head", false)
      : yield* captureEnded(endedNotice(threadId), t);
  yield* t.settle;
  yield* t.send(notice);
  yield* t.steers(kind === "check" ? "old head passed" : "Pull request merged");
  yield* t.emit(Provider.turnCompleted(threadId));
  assert.deepEqual(yield* t.state, { settled: false, runs: ["completed"], captured: false });

  yield* t.send(Thread.archive(threadId));
  yield* t.drain;
  yield* t.calls.check(Provider.unloadThread, { threadId });
  yield* t.calls.answer(Provider.unloadThread, () => Exit.succeed(undefined));
  yield* t.drain;
  const projection = projectionOf(t.context.orchestrator, threadId);
  const archived = yield* projection;
  assert.isNotNull(archived.thread.archivedAt);
  assert.isUndefined(threadPullRequestsOf(archived.thread)[0]?.watch);
  assert.isTrue(
    archived.turnItems.some(
      (item) => item.type === "notification" && item.steerMessageId !== undefined,
    ),
  );
  assert.deepEqual(yield* t.state, { settled: false, runs: ["completed"], captured: true });
  assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
  return { ...t, projection };
});

it.effect(
  "restoring a stale unread check releases the agent's deferred settle without a turn",
  () =>
    Effect.gen(function* () {
      const t = yield* archiveBeforeCapture("check");
      yield* t.send(Thread.unarchive(t.threadId));
      yield* t.drain;
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
      assert.deepEqual(yield* t.state, {
        settled: true,
        runs: ["completed", "cancelled"],
        captured: true,
      });
      const { thread, turnItems } = yield* t.projection;
      assert.isNull(thread.archivedAt);
      assert.isUndefined(threadPullRequestsOf(thread)[0]?.watch);
      assert.isFalse(
        turnItems.some((item) => item.type === "notification" && item.steerMessageId !== undefined),
      );
    }).pipe(Effect.scoped),
);

// Coverage only: a final notice survives archive, while an unrestored thread stays idle.
it.effect(
  "restoring an unread final notice starts one turn before the agent's deferred settle",
  () =>
    Effect.gen(function* () {
      const t = yield* archiveBeforeCapture("final");
      yield* t.send(Thread.unarchive(t.threadId));
      yield* t.starts("Pull request merged");
      assert.isFalse((yield* t.state).settled);
      yield* t.emit(Provider.turnCompleted(t.threadId));
      yield* t.drain;
      assert.deepEqual(yield* t.state, {
        settled: true,
        runs: ["completed", "completed"],
        captured: true,
      });
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

it.effect("an unread check starts no turn if the thread stays archived", () =>
  Effect.gen(function* () {
    const t = yield* archiveBeforeCapture("check");
    yield* TestClock.adjust("24 hours");
    yield* t.drain;
    assert.isNotNull((yield* t.projection).thread.archivedAt);
    assert.deepEqual((yield* t.state).runs, ["completed"]);
    assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
  }).pipe(Effect.scoped),
);

it.effect.each([
  { how: "crash" as const, continuation: false },
  { how: "crash" as const, continuation: true },
  { how: "clean" as const, continuation: false },
  { how: "clean" as const, continuation: true },
])(
  "keeps an unaccepted starting PR wake across a $how restart (continuation: $continuation)",
  ({ how, continuation }) =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle(`unaccepted-pr-wake-${how}-${continuation}`, {
        continueThreadsAfterServerUpdate: continuation,
        supportsPassiveSteering: false,
      });
      const { threadId } = t;
      yield* t.send(read(threadId, "head-a", true));
      yield* t.emit(Provider.turnCompleted(threadId));
      yield* t.drain;

      // PR wake starts on an idle thread; restart before EffectWorker sends it to the provider.
      yield* t.send(read(threadId, "head-a", false));
      const before = yield* projectionOf(t.orchestrator, threadId);
      const wakeBefore = before.runs[1]!;
      assert.deepEqual([wakeBefore.status, wakeBefore.startedAt], ["starting", null]);

      if (how === "clean") yield* t.reconcile("shutdown");
      yield* t.reconcile("startup");
      const afterReconcile = yield* projectionOf(t.orchestrator, threadId);
      assert.deepEqual(
        afterReconcile.runs.map((r) => [r.id, r.userMessageId, r.status, r.queueHeld === true]),
        [
          [before.runs[0]!.id, before.runs[0]!.userMessageId, "completed", false],
          [wakeBefore.id, wakeBefore.userMessageId, "queued", false],
        ],
      );

      yield* t.startPrWakes;
      yield* t.starts("head-a passed");
      yield* t.emit(Provider.turnCompleted(threadId));
      yield* t.drain;
      const done = yield* projectionOf(t.orchestrator, threadId);
      assert.deepEqual(
        done.runs.map((r) => [r.id, r.userMessageId, r.status]),
        [
          [before.runs[0]!.id, before.runs[0]!.userMessageId, "completed"],
          [wakeBefore.id, wakeBefore.userMessageId, "completed"],
        ],
      );
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

it.effect(
  "cancels a PR wake whose provider acceptance cannot be known instead of delivering twice",
  () => {
    const s = Story.make({
      name: "pr-wake-unknown-acceptance",
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
    });
    const t = Thread.ref("unknown-accept");
    return s(
      Story.runningTurn(t, "work"),
      Story.when(watch(t, true), read(t, "head-a", true)),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(read(t, "head-a", false)),
      // startTurn is already in flight (run is marked running, no providerTurn stored yet).
      Story.call(Provider.startTurn, { threadId: t, text: "head-a passed" }),
      Story.runs(t, ["completed", "running"]),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("10 minutes"),
      Story.runs(t, ["completed", "cancelled"]),
    );
  },
);

it.effect("does not resume an accepted running PR wake when continuation is off", () => {
  const s = Story.make({
    name: "pr-wake-accepted-cont-off",
    continueThreadsAfterServerUpdate: false,
    providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
  });
  const t = Thread.ref("accepted-off");
  return s(
    Story.runningTurn(t, "work"),
    Story.when(watch(t, true), read(t, "head-a", true)),
    Story.emit(Provider.turnCompleted(t)),
    Story.when(read(t, "head-a", false)),
    Story.turnStarts(t, "head-a passed"),
    Story.reconcile("startup", { abortInFlightCalls: true }),
    Story.advance("10 minutes"),
    Story.runs(t, ["completed", "cancelled"]),
  );
});

it.effect.each(["crash", "clean"] as const)(
  "starts a queued PR wake after %s restart (continuation off) while keeping user and agent holds",
  (how) =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle(`queued-pr-wake-off-${how}`, {
        continueThreadsAfterServerUpdate: false,
        supportsPassiveSteering: false,
      });
      const { threadId } = t;
      yield* t.send(read(threadId, "head-a", true));
      yield* t.send(Thread.queue(threadId, "user follow-up"));
      yield* t.send(
        Thread.queue(threadId, "agent note", { createdBy: "agent", creationSource: "mcp" }),
      );
      yield* t.send(read(threadId, "head-a", false));
      yield* t.drain;

      if (how === "clean") yield* t.reconcile("shutdown");
      yield* t.reconcile("startup");
      const recovered = yield* projectionOf(t.orchestrator, threadId);
      assert.deepEqual(
        recovered.runs.map((r) => [r.status, r.queueHeld === true]),
        [
          ["cancelled", false],
          ["queued", true],
          ["queued", true],
          ["queued", false],
        ],
      );

      yield* t.startPrWakes;
      yield* t.starts("head-a passed");
      yield* t.emit(Provider.turnCompleted(threadId));
      yield* t.drain;
      // Completing the PR wake must not release the held user or non-PR agent messages.
      const done = yield* projectionOf(t.orchestrator, threadId);
      assert.deepEqual(
        done.runs.map((r) => [r.status, r.queueHeld === true]),
        [
          ["cancelled", false],
          ["queued", true],
          ["queued", true],
          ["completed", false],
        ],
      );
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

it.effect(
  "runs a queued PR wake after the restart continuation finishes when continuation is on",
  () => {
    const s = Story.make({
      name: "pr-wake-after-continuation",
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
    });
    const t = Thread.ref("after-cont");
    return s(
      Story.runningTurn(t, "work"),
      Story.when(watch(t, true), read(t, "head-a", true)),
      Story.when(read(t, "head-a", false)),
      Story.runs(t, ["running", "queued"]),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      // Continuation runs first, then the queued PR wake runs automatically.
      Story.turnStarts(t, /Continue where you left off/),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "head-a passed"),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["cancelled", "completed", "completed"]),
    );
  },
);

it.effect("starts a queued PR wake when a restart continuation is skipped", () =>
  Effect.gen(function* () {
    const t = yield* ownAgentSettle("pr-wake-skipped-continuation", {
      continueThreadsAfterServerUpdate: true,
      supportsPassiveSteering: false,
    });
    const { threadId } = t;
    yield* t.send(read(threadId, "head-a", true));
    yield* t.send(read(threadId, "head-a", false));
    yield* t.drain;
    const activeRun = (yield* projectionOf(t.orchestrator, threadId)).runs[0]!;
    yield* t.reconcile("startup");
    // Simulate a continuation skipped (e.g. restart-limit) by calling recoverDelegatedTask directly.
    yield* t.orchestrator.recoverDelegatedTask(threadId, { sourceRunId: activeRun.id });
    yield* t.starts("head-a passed");
    yield* t.emit(Provider.turnCompleted(threadId));
    yield* t.drain;
    assert.deepEqual(
      (yield* projectionOf(t.orchestrator, threadId)).runs.map((r) => r.status),
      ["cancelled", "completed"],
    );
  }).pipe(Effect.scoped),
);

it.effect("delivers a PR wake at most once across two restarts and repeated reconciles", () =>
  Effect.gen(function* () {
    const t = yield* ownAgentSettle("pr-wake-two-restarts", {
      continueThreadsAfterServerUpdate: false,
      supportsPassiveSteering: false,
    });
    const { threadId } = t;
    yield* t.send(read(threadId, "head-a", true));
    yield* t.send(read(threadId, "head-a", false));
    const wakeMessageId = (yield* projectionOf(t.orchestrator, threadId)).runs[1]!.userMessageId;

    // Restart 1 + startup starts the wake (status: starting, provider never called yet).
    yield* t.reconcile("startup");
    yield* t.reconcile("startup");
    yield* t.startPrWakes;
    yield* t.startPrWakes;
    assert.deepEqual(
      (yield* projectionOf(t.orchestrator, threadId)).runs.map((r) => r.status),
      ["cancelled", "starting"],
    );

    // Restart 2 before the provider accepts the prompt -> back to queued, same message id.
    yield* t.reconcile("shutdown");
    yield* t.reconcile("startup");
    yield* t.startPrWakes;
    yield* t.starts("head-a passed");
    yield* t.emit(Provider.turnCompleted(threadId));
    yield* t.drain;

    const finalProjection = yield* projectionOf(t.orchestrator, threadId);
    assert.deepEqual(
      finalProjection.runs.map((r) => [r.userMessageId, r.status]),
      [
        [finalProjection.runs[0]!.userMessageId, "cancelled"],
        [wakeMessageId, "completed"],
      ],
    );
    assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
  }).pipe(Effect.scoped),
);

it.effect("cancels a stale queued PR wake at startup with zero provider turns", () =>
  Effect.gen(function* () {
    const t = yield* ownAgentSettle("pr-wake-stale-at-startup", {
      continueThreadsAfterServerUpdate: false,
      supportsPassiveSteering: false,
    });
    const { threadId } = t;
    yield* t.send(read(threadId, "head-a", true));
    yield* t.send(read(threadId, "head-a", false));
    yield* t.reconcile("startup");
    // A newer head arrived before startup promoted the older queued wake.
    yield* t.send(read(threadId, "head-b", true));
    yield* t.startPrWakes;
    yield* t.drain;
    assert.deepEqual(
      (yield* projectionOf(t.orchestrator, threadId)).runs.map((r) => r.status),
      ["cancelled", "cancelled"],
    );
    assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
  }).pipe(Effect.scoped),
);

it.effect("trims a stale pull request out of a combined queued PR wake at startup", () =>
  Effect.gen(function* () {
    const t = yield* ownAgentSettle("pr-wake-trimmed-at-startup", {
      continueThreadsAfterServerUpdate: false,
      supportsPassiveSteering: false,
    });
    const { threadId } = t;
    const pr2 = { host: "github.com", repository: "example/project", number: 2 };
    const { runs } = yield* projectionOf(t.orchestrator, threadId);
    yield* t.orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("trim:watch-pr2"),
      threadId,
      ...pr2,
      watching: true,
      expectedRunId: runs.at(-1)?.id ?? null,
      checksPending: true,
      link: { url: "https://github.com/example/project/pull/2", source: "agent" },
    });
    const watches = threadPullRequestsOf((yield* projectionOf(t.orchestrator, threadId)).thread);
    const w1 = watches.find((link) => link.number === 1)?.watch;
    const w2 = watches.find((link) => link.number === 2)?.watch;
    assert.isDefined(w1);
    assert.isDefined(w2);
    yield* t.orchestrator.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make("trim:combined-wake"),
      threadId,
      ...pr,
      startedAt: w1!.startedAt,
      watch: { ...w1!, headSha: "head-1", checksPending: false, passed: true },
      others: [
        {
          ...pr2,
          startedAt: w2!.startedAt,
          watch: { ...w2!, headSha: "head-2", checksPending: false, passed: true },
        },
      ],
      wake: {
        messageId: MessageId.make("message:pr-watch:combined"),
        text: "PR #1 passed\n\nPR #2 passed",
        notification: {
          source: { kind: "monitor" },
          summary: "2 pull requests updated",
          outcome: "completed",
        },
        sections: [
          { text: "PR #1 passed", summary: "PR #1 passed", outcome: "completed" },
          { text: "PR #2 passed", summary: "PR #2 passed", outcome: "completed" },
        ],
      },
    });
    yield* t.reconcile("startup");
    // Unwatch PR #1 before startup promotes the combined wake; only PR #2 remains current.
    yield* t.send(watch(threadId, false, false));
    yield* t.startPrWakes;
    yield* t.starts("PR #2 passed");
    yield* t.emit(Provider.turnCompleted(threadId));
    yield* t.drain;
    assert.deepEqual(
      (yield* projectionOf(t.orchestrator, threadId)).runs.map((r) => r.status),
      ["cancelled", "completed"],
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "starts a queued PR wake once after a provider error on a non-PR turn and keeps other holds",
  () => {
    const s = Story.make({
      name: "pr-wake-after-provider-error",
      continueThreadsAfterServerUpdate: false,
      providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
    });
    const t = Thread.ref("d3-non-pr");
    return s(
      Story.runningTurn(t, "work"),
      Story.when(watch(t, true), read(t, "head-a", true)),
      Story.when(Thread.queue(t, "user follow-up")),
      Story.when(Thread.queue(t, "agent note", { createdBy: "agent", creationSource: "mcp" })),
      Story.when(read(t, "head-a", false)),
      Story.emit(Provider.turnFailed(t, { message: "provider exploded" })),
      Story.turnStarts(t, "head-a passed"),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["failed", "queued:held", "queued:held", "completed"]),
    );
  },
);

it.effect("starts an unread steered PR wake once after a provider error on a non-PR turn", () => {
  const s = Story.make({
    name: "pr-wake-steered-after-provider-error",
    continueThreadsAfterServerUpdate: false,
    providers: { codex: { capabilities: { turns: { supportsPassiveSteering: true } } } },
  });
  const t = Thread.ref("d3-steered");
  return s(
    Story.runningTurn(t, "work"),
    Story.when(watch(t, true), read(t, "head-a", true)),
    Story.when(read(t, "head-a", false)),
    Story.call(Provider.steerTurn, { threadId: t, text: "head-a passed" }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.turnFailed(t, { message: "provider exploded" })),
    Story.turnStarts(t, "head-a passed"),
    Story.emit(Provider.turnCompleted(t)),
    Story.runs(t, ["failed", "completed"]),
  );
});

it.effect("holds a queued PR wake when the failed turn was itself a PR wake", () => {
  const s = Story.make({
    name: "pr-wake-failed-holds-next",
    continueThreadsAfterServerUpdate: false,
    providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
  });
  const t = Thread.ref("d3-pr-failed");
  return s(
    Story.runningTurn(t, "work"),
    Story.when(watch(t, true), read(t, "head-a", true)),
    Story.emit(Provider.turnCompleted(t)),
    Story.when(read(t, "head-a", false)),
    Story.turnStarts(t, "head-a passed"),
    Story.when(read(t, "head-b", true)),
    Story.when(read(t, "head-b", false)),
    Story.emit(Provider.turnFailed(t, { message: "provider exploded" })),
    Story.advance("10 minutes"),
    Story.runs(t, ["completed", "failed", "queued:held"]),
  );
});

it.effect(
  "keeps usage_limit, Stop hold, and validation_error behavior unchanged for PR wakes",
  () => {
    const s = Story.make({
      name: "pr-wake-controls",
      continueThreadsAfterServerUpdate: false,
      providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
    });
    const limited = Thread.ref("limited");
    const stopped = Thread.ref("stopped");
    const validated = Thread.ref("validated");
    return s(
      // usage_limit: PR wake waits without starting.
      Story.runningTurn(limited, "work"),
      Story.when(watch(limited, true), read(limited, "head-a", true)),
      Story.when(read(limited, "head-a", false)),
      Story.emit(
        Provider.turnFailed(limited, {
          message: "limit",
          class: "usage_limit",
          resetInMs: 3_600_000,
        }),
      ),
      Story.advance("2 hours"),
      Story.runs(limited, ["failed", "queued"]),
      // Stop: holds queued PR wake and ends the watch; stays held across restart.
      Story.runningTurn(stopped, "work"),
      Story.when(watch(stopped, true), read(stopped, "head-b", true)),
      Story.when(read(stopped, "head-b", false)),
      Story.when(Thread.stop(stopped)),
      Story.call(Provider.interruptTurn, { threadId: stopped }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(stopped)),
      Story.runs(stopped, ["interrupted", "queued:held"]),
      Story.reconcile("startup"),
      Story.runs(stopped, ["interrupted", "queued:held"]),
      // validation_error: does not hold the queue (PR wake and user message both proceed as before).
      Story.runningTurn(validated, "work"),
      Story.when(watch(validated, true), read(validated, "head-c", true)),
      Story.when(Thread.queue(validated, "user after validation")),
      Story.when(read(validated, "head-c", false)),
      Story.emit(
        Provider.turnFailed(validated, {
          message: "bad input",
          class: "validation_error",
        }),
      ),
      Story.turnStarts(validated, "head-c passed"),
      Story.emit(Provider.turnCompleted(validated)),
      Story.turnStarts(validated, "user after validation"),
      Story.emit(Provider.turnCompleted(validated)),
      Story.runs(validated, ["failed", "completed", "completed"]),
    );
  },
);

it.effect(
  "holds a queued PR wake when its provider instance is disabled or its worktree is missing",
  () =>
    Effect.gen(function* () {
      // Disabled instance: holds queued PR wake after failure and at startup.
      const disabled = yield* ownAgentSettle("pr-wake-disabled-instance", {
        continueThreadsAfterServerUpdate: false,
        supportsPassiveSteering: false,
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
      });
      yield* disabled.send(read(disabled.threadId, "head-a", true));
      yield* disabled.send(read(disabled.threadId, "head-a", false));
      yield* disabled.emit(
        Provider.turnFailed(disabled.threadId, { message: "provider exploded" }),
      );
      yield* disabled.drain;
      assert.deepEqual(
        (yield* projectionOf(disabled.orchestrator, disabled.threadId)).runs.map((r) => [
          r.status,
          r.queueHeld === true,
        ]),
        [
          ["failed", false],
          ["queued", true],
        ],
      );
      assert.isEmpty(disabled.calls.pending().filter(({ op }) => op === "startTurn"));

      // Missing worktree: holds queued PR wake across restart and does not start at startup.
      const missing = yield* ownAgentSettle("pr-wake-missing-worktree", {
        continueThreadsAfterServerUpdate: false,
        supportsPassiveSteering: false,
      });
      yield* missing.send(read(missing.threadId, "head-a", true));
      yield* missing.send(read(missing.threadId, "head-a", false));
      const runsBefore = (yield* projectionOf(missing.orchestrator, missing.threadId)).runs;
      const firstRun = runsBefore[0]!;
      yield* missing.eventSink.write({
        events: [
          {
            id: EventId.make("missing-wt:prep"),
            type: "run.updated",
            threadId: missing.threadId,
            runId: firstRun.id,
            providerInstanceId: firstRun.providerInstanceId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...firstRun,
              status: "preparing",
              startedAt: null,
              workspacePreparation: { type: "worktree", baseRef: "main" },
            },
          },
        ],
      });
      yield* missing.reconcile("startup");
      yield* missing.startPrWakes;
      yield* missing.drain;
      assert.deepEqual(
        (yield* projectionOf(missing.orchestrator, missing.threadId)).runs.map((r) => [
          r.status,
          r.queueHeld === true,
        ]),
        [
          ["interrupted", false],
          ["queued", true],
        ],
      );
      assert.isEmpty(missing.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

it.effect(
  "manual archive and restore supersedes a deferred self-archive waiting on an unread PR notice",
  () =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle("deferred-archive-manual-restore");
      const { threadId } = t;
      const notice = yield* captureEnded(endedNotice(threadId), t);
      const res = yield* t.archive;
      assert.deepEqual(res, { archivesWhenTurnEnds: true });
      yield* t.send(notice);
      yield* t.steers("Pull request merged");
      yield* t.emit(Provider.turnCompleted(threadId));
      yield* t.send(Thread.archive(threadId));
      yield* t.drain;
      yield* t.calls.check(Provider.unloadThread, { threadId });
      yield* t.calls.answer(Provider.unloadThread, () => Exit.succeed(undefined));
      yield* t.drain;
      yield* t.send(Thread.unarchive(threadId));
      yield* t.starts("Pull request merged");
      yield* t.emit(Provider.turnCompleted(threadId));
      yield* t.drain;
      const projection = yield* projectionOf(t.orchestrator, threadId);
      assert.isNull(projection.thread.archivedAt);
      assert.deepEqual(
        projection.runs.map((r) => r.status),
        ["completed", "completed"],
      );
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "unloadThread"));
    }).pipe(Effect.scoped),
);

it.effect(
  "starts an unheld queued PR wake behind an older unheld buffered provider notification when a continuation skips",
  () =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle("pr-wake-behind-buffered-skip", {
        continueThreadsAfterServerUpdate: false,
        supportsPassiveSteering: false,
      });
      const { threadId } = t;
      yield* t.send(read(threadId, "head-old", true));
      yield* t.send(
        Thread.queue(threadId, "buffered provider notice", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
      );
      yield* t.send(read(threadId, "head-old", false));
      yield* t.send(read(threadId, "head-a", true));
      yield* t.send(read(threadId, "head-a", false));
      yield* t.drain;

      const before = yield* projectionOf(t.orchestrator, threadId);
      const activeRun = before.runs[0]!;
      const activeTurn = before.providerTurns[0]!;
      const liveWakeMessageId = before.runs[3]!.userMessageId;
      const now = yield* DateTime.now;
      // Simulate a provider-exit cancellation with a pending continuation (buffered notice stays unheld).
      yield* t.outbox.enqueue([
        {
          id: `effect:restart-continuation:${activeRun.id}`,
          commandId: CommandId.make("command:provider-exit:buffered-skip"),
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: activeRun.id,
            cause: "provider_exit",
          },
        },
      ]);
      yield* t.eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:buffered-skip"),
        events: [
          {
            id: EventId.make("buffered-skip:cancel-turn"),
            type: "provider-turn.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeTurn, status: "cancelled", completedAt: now },
          },
          {
            id: EventId.make("buffered-skip:cancel-active"),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "cancelled", completedAt: now },
          },
        ],
      });

      // Real worker runs and skips the continuation; stale PR wake is cancelled and live PR wake starts ahead of the buffered notice.
      yield* t.starts("head-a passed");
      const duringWake = yield* projectionOf(t.orchestrator, threadId);
      assert.deepEqual(
        duringWake.runs.map((r) => [r.status, r.queueHeld === true]),
        [
          ["cancelled", false],
          ["queued", false],
          ["cancelled", false],
          ["running", false],
        ],
      );
      yield* t.emit(Provider.turnCompleted(threadId));
      // Completing the PR wake lets the remaining unheld queue proceed as today.
      yield* t.starts("buffered provider notice");
      yield* t.emit(Provider.turnCompleted(threadId));
      yield* t.drain;

      const done = yield* projectionOf(t.orchestrator, threadId);
      assert.deepEqual(
        done.runs.map((r) => [r.userMessageId, r.status]),
        [
          [before.runs[0]!.userMessageId, "cancelled"],
          [before.runs[2]!.userMessageId, "cancelled"],
          [liveWakeMessageId, "completed"],
          [before.runs[1]!.userMessageId, "completed"],
        ],
      );
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

it.effect(
  "does not start a buffered provider notification or held PR wake when no unheld PR wake is ready",
  () =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle("pr-wake-behind-buffered-none-ready", {
        continueThreadsAfterServerUpdate: false,
        supportsPassiveSteering: false,
      });
      const { threadId } = t;
      yield* t.send(read(threadId, "head-old", true));
      yield* t.send(
        Thread.queue(threadId, "buffered provider notice", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
      );
      yield* t.send(read(threadId, "head-old", false));
      yield* t.send(read(threadId, "head-a", true));
      yield* t.send(read(threadId, "head-a", false));
      yield* t.drain;

      const before = yield* projectionOf(t.orchestrator, threadId);
      const activeRun = before.runs[0]!;
      const liveWake = before.runs[3]!;
      const now = yield* DateTime.now;
      yield* t.outbox.enqueue([
        {
          id: `effect:restart-continuation:${activeRun.id}`,
          commandId: CommandId.make("command:provider-exit:none-ready"),
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: activeRun.id,
            cause: "provider_exit",
          },
        },
      ]);
      yield* t.eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:none-ready"),
        events: [
          {
            id: EventId.make("buffered-none-ready:cancel-active"),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "cancelled", completedAt: now },
          },
          {
            id: EventId.make("buffered-none-ready:hold-pr"),
            type: "run.updated",
            threadId,
            runId: liveWake.id,
            occurredAt: now,
            payload: { ...liveWake, queueHeld: true },
          },
        ],
      });

      yield* t.drain;
      const after = yield* projectionOf(t.orchestrator, threadId);
      assert.deepEqual(
        after.runs.map((r) => [r.status, r.queueHeld === true]),
        [
          ["cancelled", false],
          ["queued", false],
          ["cancelled", false],
          ["queued", true],
        ],
      );
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

it.effect(
  "replays a delayed ordinary automatic queue start after a restart continuation skips",
  () =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle("delayed-auto-start-skipped-cont", {
        continueThreadsAfterServerUpdate: false,
        supportsPassiveSteering: false,
      });
      const { threadId } = t;
      yield* t.send(
        Thread.queue(threadId, "buffered provider notice", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
      );
      yield* t.send(Thread.queue(threadId, "user follow-up"));
      yield* t.drain;
      const before = yield* projectionOf(t.orchestrator, threadId);
      const activeRun = before.runs[0]!;
      const activeTurn = before.providerTurns[0]!;
      const userRun = before.runs[2]!;
      const now = yield* DateTime.now;
      yield* t.outbox.enqueue([
        {
          id: `effect:restart-continuation:${activeRun.id}`,
          commandId: CommandId.make("command:restart-prepare:auto-start"),
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: activeRun.id,
            processLossCount: 0,
          },
        },
      ]);
      yield* t.eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:auto-start"),
        events: [
          {
            id: EventId.make("auto-start-skip:cancel-turn"),
            type: "provider-turn.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeTurn, status: "cancelled", completedAt: now },
          },
          {
            id: EventId.make("auto-start-skip:cancel-active"),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "cancelled", completedAt: now },
          },
          {
            id: EventId.make("auto-start-skip:hold-user"),
            type: "run.updated",
            threadId,
            runId: userRun.id,
            occurredAt: now,
            payload: { ...userRun, queueHeld: true },
          },
        ],
      });
      // Ordinary automatic start runs while the continuation is still pending and is deferred.
      yield* t.orchestrator.resumeQueuedRuns;
      assert.deepEqual(
        (yield* projectionOf(t.orchestrator, threadId)).runs.map((r) => [
          r.status,
          r.queueHeld === true,
        ]),
        [
          ["cancelled", false],
          ["queued", false],
          ["queued", true],
        ],
      );

      // Worker runs the continuation, which skips because continuation is disabled, and replays the deferred start.
      yield* t.starts("buffered provider notice");
      yield* t.emit(Provider.turnCompleted(threadId));
      yield* t.drain;
      assert.deepEqual(
        (yield* projectionOf(t.orchestrator, threadId)).runs.map((r) => [
          r.status,
          r.queueHeld === true,
        ]),
        [
          ["cancelled", false],
          ["completed", false],
          ["queued", true],
        ],
      );
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

it.effect(
  "keeps held messages and unrequested buffered notifications idle after a skipped continuation",
  () =>
    Effect.gen(function* () {
      const t = yield* ownAgentSettle("unrequested-buffered-skipped-cont", {
        continueThreadsAfterServerUpdate: false,
        supportsPassiveSteering: false,
      });
      const { threadId } = t;
      yield* t.send(
        Thread.queue(threadId, "buffered provider notice", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
      );
      yield* t.send(Thread.queue(threadId, "user follow-up"));
      yield* t.send(
        Thread.queue(threadId, "agent note", { createdBy: "agent", creationSource: "mcp" }),
      );
      yield* t.drain;
      const before = yield* projectionOf(t.orchestrator, threadId);
      const activeRun = before.runs[0]!;
      const userRun = before.runs[2]!;
      const agentRun = before.runs[3]!;
      const now = yield* DateTime.now;
      yield* t.outbox.enqueue([
        {
          id: `effect:restart-continuation:${activeRun.id}`,
          commandId: CommandId.make("command:restart-prepare:idle-control"),
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: activeRun.id,
            processLossCount: 0,
          },
        },
      ]);
      yield* t.eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:idle-control"),
        events: [
          {
            id: EventId.make("idle-control:cancel-active"),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "cancelled", completedAt: now },
          },
          {
            id: EventId.make("idle-control:hold-user"),
            type: "run.updated",
            threadId,
            runId: userRun.id,
            occurredAt: now,
            payload: { ...userRun, queueHeld: true },
          },
          {
            id: EventId.make("idle-control:hold-agent"),
            type: "run.updated",
            threadId,
            runId: agentRun.id,
            occurredAt: now,
            payload: { ...agentRun, queueHeld: true },
          },
        ],
      });
      // Real worker runs and skips the continuation with no deferred ordinary auto-start.
      yield* t.drain;
      assert.deepEqual(
        (yield* projectionOf(t.orchestrator, threadId)).runs.map((r) => [
          r.status,
          r.queueHeld === true,
        ]),
        [
          ["cancelled", false],
          ["queued", false],
          ["queued", true],
          ["queued", true],
        ],
      );
      assert.isEmpty(t.calls.pending().filter(({ op }) => op === "startTurn"));
    }).pipe(Effect.scoped),
);

const watchPrNumber = (threadId: ThreadId, number: number): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `watch PR #${number}`,
  threadId,
  build: Effect.fn("Story.watchPrNumber")(function* (ctx: CommandContext, id: ThreadId) {
    const { runs } = yield* projectionOf(ctx.orchestrator, id);
    return {
      type: "thread.pull-request.watch" as const,
      commandId: CommandId.make(
        `server:mcp-pr-watch:${id}:pr${number}:${ctx.nextCommandId("watch")}`,
      ),
      threadId: id,
      host: pr.host,
      repository: pr.repository,
      number,
      watching: true,
      expectedRunId: runs.at(-1)?.id ?? null,
      checksPending: true,
      link: { url: `https://github.com/example/project/pull/${number}`, source: "agent" as const },
    };
  }),
});

const readPrNumber = (
  threadId: ThreadId,
  number: number,
  headSha: string,
  checksPending: boolean,
): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `read PR #${number} ${headSha}`,
  threadId,
  build: Effect.fn("Story.readPrNumber")(function* (ctx: CommandContext, id: ThreadId) {
    const { thread } = yield* projectionOf(ctx.orchestrator, id);
    const active = threadPullRequestsOf(thread).find((link) => link.number === number)?.watch;
    assert.isDefined(active);
    return {
      type: "thread.pull-request-watch.sync",
      commandId: ctx.nextCommandId(`read-pr${number}`),
      threadId: id,
      host: pr.host,
      repository: pr.repository,
      number,
      startedAt: active!.startedAt,
      watch: { ...active!, headSha, checksPending, passed: !checksPending },
      ...(checksPending
        ? {}
        : {
            wake: {
              messageId: MessageId.make(`message:pr-watch:pr${number}:${headSha}`),
              text: `PR #${number} ${headSha} passed`,
              notification: {
                source: { kind: "monitor" },
                summary: `PR #${number} checks passed`,
                outcome: "completed",
              },
            },
          }),
    } as const satisfies OrchestrationV2InternalCommand;
  }) as unknown as Extract<CommandBuilder, { readonly peerId?: undefined }>["build"],
});

const heldPrWakeThroughRestartContinuation = (
  t: ThreadId,
  extraQueued?: CommandBuilder,
): ReadonlyArray<Steps> => [
  Story.runningTurn(t, "work"),
  Story.when(
    watchPrNumber(t, 1),
    watchPrNumber(t, 2),
    watchPrNumber(t, 3),
    readPrNumber(t, 1, "head-1", true),
    readPrNumber(t, 2, "head-2", true),
    readPrNumber(t, 3, "head-3", true),
  ),
  Story.emit(Provider.turnCompleted(t)),
  Story.when(readPrNumber(t, 1, "head-1", false)),
  Story.turnStarts(t, "PR #1 head-1 passed"),
  extraQueued === undefined
    ? Story.when(readPrNumber(t, 2, "head-2", false))
    : Story.when(extraQueued, readPrNumber(t, 2, "head-2", false)),
  Story.emit(Provider.turnFailed(t, { message: "provider exploded" })),
  Story.runs(
    t,
    extraQueued === undefined
      ? ["completed", "failed", "queued:held"]
      : ["completed", "failed", "queued:held", "queued:held"],
  ),
  Story.when(readPrNumber(t, 3, "head-3", false)),
  Story.turnStarts(t, "PR #3 head-3 passed"),
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.turnStarts(t, /Continue where you left off/),
  Story.runs(
    t,
    extraQueued === undefined
      ? ["completed", "failed", "queued:held", "cancelled", "running"]
      : ["completed", "failed", "queued:held", "queued:held", "cancelled", "running"],
  ),
  Story.emit(Provider.turnCompleted(t)),
];

it.effect("keeps a previously held PR wake held after a restart continuation completes", () => {
  const s = Story.make({
    name: "held-pr-wake-stays-held-after-continuation",
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
  });
  const t = Thread.ref("held-wake-cont");
  return s(
    ...heldPrWakeThroughRestartContinuation(t),
    Story.advance("10 minutes"),
    Story.runs(t, ["completed", "failed", "queued:held", "cancelled", "completed"]),
    Story.projection(t, (p) => {
      const heldWake = p.runs.find((run) => run.userMessageId === "message:pr-watch:pr2:head-2");
      assert.equal(heldWake?.status, "queued");
      assert.isTrue(heldWake?.queueHeld);
      assert.isDefined(p.runs.at(-1)?.restartContinuationOfRunId);
    }),
  );
});

it.effect(
  "releases held non-wake unattended messages after a restart continuation while keeping a held PR wake held",
  () => {
    const s = Story.make({
      name: "held-unattended-released-pr-wake-kept-after-continuation",
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
    });
    const t = Thread.ref("held-mixed-cont");
    return s(
      ...heldPrWakeThroughRestartContinuation(
        t,
        Thread.queue(t, "agent note", { createdBy: "agent", creationSource: "mcp" }),
      ),
      Story.turnStarts(t, /agent note/),
      Story.runs(t, ["completed", "failed", "queued:held", "cancelled", "completed", "running"]),
      Story.projection(t, (p) => {
        const heldWake = p.runs.find((run) => run.userMessageId === "message:pr-watch:pr2:head-2");
        assert.equal(heldWake?.status, "queued");
        assert.isTrue(heldWake?.queueHeld);
        const releasedAgent = p.runs.find(
          (run) => p.messages.find((msg) => msg.id === run.userMessageId)?.text === "agent note",
        );
        assert.equal(releasedAgent?.status, "running");
        assert.isNotTrue(releasedAgent?.queueHeld);
      }),
    );
  },
);

it.effect("releases a held PR wake once when an ordinary run succeeds after a continuation", () => {
  const s = Story.make({
    name: "held-pr-wake-released-by-ordinary-run-after-continuation",
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
  });
  const t = Thread.ref("held-wake-ordinary");
  return s(
    ...heldPrWakeThroughRestartContinuation(t),
    Story.runs(t, ["completed", "failed", "queued:held", "cancelled", "completed"]),
    Story.when(Thread.send(t, "resume work")),
    Story.turnStarts(t, "resume work"),
    Story.emit(Provider.turnCompleted(t)),
    Story.turnStarts(t, "PR #2 head-2 passed"),
    Story.emit(Provider.turnCompleted(t)),
    Story.advance("10 minutes"),
    Story.runs(t, ["completed", "failed", "cancelled", "completed", "completed", "completed"]),
    Story.projection(t, (p) => {
      const pr2Runs = p.runs.filter((run) => run.userMessageId === "message:pr-watch:pr2:head-2");
      assert.deepEqual(
        pr2Runs.map((run) => run.status),
        ["completed"],
      );
    }),
  );
});

it.effect("starts an unheld queued PR wake once after a restart continuation completes", () => {
  const s = Story.make({
    name: "unheld-pr-wake-starts-once-after-continuation",
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
  });
  const t = Thread.ref("unheld-wake-cont");
  return s(
    Story.runningTurn(t, "work"),
    Story.when(
      watchPrNumber(t, 1),
      watchPrNumber(t, 2),
      readPrNumber(t, 1, "head-1", true),
      readPrNumber(t, 2, "head-2", true),
    ),
    Story.emit(Provider.turnCompleted(t)),
    Story.when(readPrNumber(t, 1, "head-1", false)),
    Story.turnStarts(t, "PR #1 head-1 passed"),
    Story.when(readPrNumber(t, 2, "head-2", false)),
    Story.runs(t, ["completed", "running", "queued"]),
    Story.reconcile("startup", { abortInFlightCalls: true }),
    Story.turnStarts(t, /Continue where you left off/),
    Story.emit(Provider.turnCompleted(t)),
    Story.turnStarts(t, "PR #2 head-2 passed"),
    Story.emit(Provider.turnCompleted(t)),
    Story.advance("10 minutes"),
    Story.runs(t, ["completed", "cancelled", "completed", "completed"]),
    Story.projection(t, (p) => {
      const pr2Runs = p.runs.filter((run) => run.userMessageId === "message:pr-watch:pr2:head-2");
      assert.deepEqual(
        pr2Runs.map((run) => run.status),
        ["completed"],
      );
    }),
  );
});
