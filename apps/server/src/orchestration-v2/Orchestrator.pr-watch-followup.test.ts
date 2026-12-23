import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AgentUnwatchRun, agentUnwatchItemPrefix } from "./delegatedTaskWatch.ts";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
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

const firstHead = () => [
  Story.runningTurn(parent, "Check the pull request"),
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
const noFollowup = () => [
  Story.runs(parent, ["completed", "completed"]),
  Story.projection(parent, ({ contextTransfers }) =>
    assert.lengthOf(
      contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
      1,
    ),
  ),
];
const oneFollowup = (report: RegExp) => [
  Story.turnStarts(parent, report),
  Story.emit(Provider.turnCompleted(parent)),
  Story.reconcile(),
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
    restart(),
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
    Story.reconcile(),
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
