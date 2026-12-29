import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2InternalCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { AuthenticatedInput, OrchestratorV2 } from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSendReceipts from "../src/persistence/ThreadSendReceipts.ts";
import { threadPullRequestsOf } from "../src/sourceControl/threadPullRequests.ts";
import * as McpToolkitSupport from "../testkit/McpToolkitSupport.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import {
  type CommandBuilder,
  type CommandContext,
  projectionOf,
} from "../testkit/story/ThreadCommands.ts";

const pr = { host: "github.com", repository: "example/project", number: 1 };
const watchPr = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "watch pull request",
  threadId,
  build: Effect.fn("Story.queueHoldsWatchPr")(function* (ctx: CommandContext, id: ThreadId) {
    const { runs } = yield* projectionOf(ctx.orchestrator, id);
    return {
      type: "thread.pull-request.watch" as const,
      commandId: CommandId.make(`server:mcp-pr-watch:${id}:${ctx.nextCommandId("watch")}`),
      threadId: id,
      ...pr,
      watching: true,
      expectedRunId: runs.at(-1)?.id ?? null,
      checksPending: true,
      link: { url: "https://github.com/example/project/pull/1", source: "agent" as const },
    };
  }),
});
const prWake = (threadId: ThreadId, headSha: string): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `pr wake ${headSha}`,
  threadId,
  build: Effect.fn("Story.queueHoldsPrWake")(function* (ctx: CommandContext, id: ThreadId) {
    const { thread } = yield* projectionOf(ctx.orchestrator, id);
    const active = threadPullRequestsOf(thread)[0]?.watch;
    assert.isDefined(active);
    return {
      type: "thread.pull-request-watch.sync",
      commandId: ctx.nextCommandId("pr-wake"),
      threadId: id,
      ...pr,
      startedAt: active!.startedAt,
      watch: { ...active!, headSha, checksPending: false, passed: true },
      wake: {
        messageId: MessageId.make(`message:pr-watch:${id}:${headSha}`),
        text: `${headSha} passed`,
        notification: {
          source: { kind: "monitor" },
          summary: "Checks passed",
          outcome: "completed",
        },
      },
    } as const satisfies OrchestrationV2InternalCommand;
  }) as unknown as Extract<CommandBuilder, { readonly peerId?: undefined }>["build"],
});

const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const altModel = { instanceId: ProviderInstanceId.make("codex_alt"), model: "gpt-5.5" };
const claudeModel = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
const queuedAgent = { createdBy: "agent", creationSource: "mcp", explicitQueue: true } as const;

describe("Spec: Queue and Holds", () => {
  it.effect("delivers typed messages in order before waiting agents and a finished child", () => {
    const story = Story.make({ name: "queue-typed-before-child" });
    const parent = Thread.ref("typed-parent");
    const child = Thread.ref("typed-child");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return story(
      Story.runningTurn(parent, "active"),
      Story.when(Thread.delegate(parent, "child work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /child work/),
      Story.when(
        Thread.queue(parent, "agent one", agent),
        Thread.queue(parent, "agent two", agent),
      ),
      Story.emit(Provider.assistantMessage(child, "WORK_FINISHED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.runs(parent, ["running", "queued", "queued", "queued"]),
      Story.when(Thread.queue(parent, "typed one"), Thread.queue(parent, "typed two")),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, "typed one"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, "typed two"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /WORK_FINISHED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /\bagent one$/),
      Story.call(Provider.steerTurn, { threadId: parent, text: /\bagent two$/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect.each(["failure", "restart"] as const)(
    "keeps manual placement through %s and Resume after another typed message",
    (hold) => {
      const story = Story.make({
        name: `queue-typed-${hold}`,
        continueThreadsAfterServerUpdate: false,
      });
      const thread = Thread.ref("typed-reorder");
      return story(
        Story.runningTurn(thread, "active"),
        Story.when(
          Thread.queue(thread, "moved agent", { createdBy: "agent", creationSource: "mcp" }),
          Thread.queue(thread, "typed one"),
        ),
        Story.projection(thread, (p) => {
          assert.equal(p.runs[2]?.queuePosition, 1);
        }),
        Story.when(Thread.reorderQueued(thread, 1, 0)),
        Story.when(
          Thread.queue(thread, "scheduled", {
            scheduledTaskId: ScheduledTaskId.make("task:queued"),
          }),
          Thread.queue(thread, "typed two"),
          Thread.queue(thread, "later agent", { createdBy: "agent", creationSource: "mcp" }),
        ),
        hold === "restart"
          ? Story.reconcile("startup")
          : Story.emit(Provider.turnFailed(thread, { message: "HTTP 502" })),
        Story.runs(thread, [
          hold === "restart" ? "cancelled" : "failed",
          "queued:held",
          "queued:held",
          "queued:held",
          "queued:held",
          "queued:held",
        ]),
        Story.when(Thread.resumeQueue(thread)),
        ...[/\bmoved agent$/, "typed one", "typed two", /\bscheduled$/, /\blater agent$/].flatMap(
          (text) => [Story.turnStarts(thread, text), Story.emit(Provider.turnCompleted(thread))],
        ),
      );
    },
  );

  it.effect("leaves agent-session sends behind waiting messages despite their user stamp", () => {
    const story = Story.make({ name: "queue-agent-session" });
    const thread = Thread.ref("agent-session");
    return story(
      Story.runningTurn(thread, "active"),
      Story.when(
        Thread.queue(thread, "first agent", { createdBy: "agent", creationSource: "mcp" }),
        Thread.queue(thread, "headless agent"),
        Thread.queue(thread, "forwarded user", { creationSource: "server" }),
      ),
      Story.projection(thread, (p) => {
        const headless = p.messages.find((message) => message.text === "headless agent");
        assert.equal(headless?.createdBy, "user");
        assert.equal(
          headless?.authenticatedEvidence?.status === "unverified" &&
            headless.authenticatedEvidence.reason,
          "agent-origin",
        );
      }),
      Story.emit(Provider.turnCompleted(thread)),
      ...["forwarded user", /\bfirst agent$/, "headless agent"].flatMap((text) => [
        Story.turnStarts(thread, text),
        Story.emit(Provider.turnCompleted(thread)),
      ]),
    ).pipe(
      Effect.provideService(AuthenticatedInput, {
        status: "unverified",
        reason: "agent-origin",
        transportClass: "unknown",
      }),
    );
  });

  it.effect.each(["provider_error", "usage_limit"] as const)(
    "holds a queued message after a %s failure until resumed or reset passes",
    (failureClass) => {
      const story = Story.make({ name: `queue-hold-${failureClass}` });
      const t1 = Thread.ref(`queue-hold-${failureClass}`);
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "queued")),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Provider failed",
            class: failureClass,
            code: "provider_failed",
            ...(failureClass === "usage_limit" ? { resetInMs: 60 * 60_000 } : {}),
          }),
        ),
        ...(failureClass === "provider_error"
          ? [
              Story.runs(t1, ["failed", "queued:held"]),
              Story.when(Thread.resumeQueue(t1)),
              Story.turnStarts(t1, "queued"),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["failed", "completed"]),
            ]
          : [
              Story.resumeQueuedRuns(),
              Story.runs(t1, ["failed", "queued"]),
              Story.projection(t1, (p) => {
                assert.isFalse(p.turnItems.some((item) => item.runId === p.runs[1]?.id));
              }),
              Story.when(Thread.resumeQueue(t1)),
              Story.rejected("OrchestratorDispatchError", /Continue the limited thread/),
              Story.runs(t1, ["failed", "queued"]),
            ]),
      );
    },
  );

  it.effect("releases held agent messages once a later run completes, not the user's", () => {
    const story = Story.make({ name: "queue-release-held-agent" });
    const t1 = Thread.ref("held-agent");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(
        Thread.queue(t1, "agent-issue", { createdBy: "agent", creationSource: "server" }),
        Thread.queue(t1, "user-follow-up"),
      ),
      Story.emit(Provider.turnFailed(t1, { message: "transient 502" })),
      Story.runs(t1, ["failed", "queued:held", "queued:held"]),

      // A new turn completing releases the held agent message while leaving the user's held.
      Story.when(Thread.send(t1, "tick", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "tick"),
      Story.runs(t1, ["failed", "queued:held", "queued:held", "running"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "agent-issue"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect(
    "releases held agent messages after a fresh idle pull request wake completes, not the user's",
    () => {
      const story = Story.make({
        name: "queue-release-fresh-idle-pr-wake",
        providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
      });
      const t1 = Thread.ref("held-agent-fresh-pr-wake");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(watchPr(t1)),
        Story.when(
          Thread.queue(t1, "agent-issue", { createdBy: "agent", creationSource: "server" }),
          Thread.queue(t1, "user-follow-up"),
        ),
        Story.emit(Provider.turnFailed(t1, { message: "transient 502" })),
        Story.runs(t1, ["failed", "queued:held", "queued:held"]),

        // A fresh watch update on the idle thread did not bypass a hold and releases unattended holds.
        Story.when(prWake(t1, "head-a")),
        Story.turnStarts(t1, "head-a passed"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "agent-issue"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "keeps held agent messages when a queued pull request wake starts past a provider error",
    () => {
      const story = Story.make({
        name: "queue-keep-held-bypass-pr-wake",
        providers: { codex: { capabilities: { turns: { supportsPassiveSteering: false } } } },
      });
      const t1 = Thread.ref("held-agent-bypass-pr-wake");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(watchPr(t1)),
        Story.when(
          Thread.queue(t1, "agent-issue", { createdBy: "agent", creationSource: "server" }),
          Thread.queue(t1, "user-follow-up"),
          prWake(t1, "head-a"),
        ),
        Story.emit(Provider.turnFailed(t1, { message: "transient 502" })),
        Story.turnStarts(t1, "head-a passed"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "queued:held", "queued:held", "completed"]),
      );
    },
  );

  it.effect.each(["the reset passes", "the user resumes"] as const)(
    "holds a limited provider's queue through another provider's turn until %s",
    (release) => {
      const story = Story.make({
        name: `queue-limit-switch-${release}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref(`limit-switch-${release}`);
      return story(
        Story.when(Thread.create(t1, { modelSelection: codexModel })),
        Story.when(Thread.send(t1, "limited")),
        Story.turnStarts(t1, "limited"),
        Story.when(Thread.queue(t1, "queued-codex", { modelSelection: codexModel })),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),

        // A turn on another provider unloads codex and completes while codex remains limited.
        Story.when(Thread.send(t1, "alt-turn", { modelSelection: altModel })),
        Story.call(story.providers.codex.unloadThread, { threadId: t1 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, { threadId: t1, text: /alt-turn/ }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["failed", "queued", "completed"]),

        ...(release === "the reset passes"
          ? [Story.advance("61 minutes"), Story.resumeQueuedRuns()]
          : [
              Story.when(Thread.resumeQueue(t1)),
              Story.call(story.providers.codex_alt.unloadThread, { threadId: t1 }),
              Story.succeed(story.providers.codex_alt.unloadThread),
            ]),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /queued-codex/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts queued agent and scheduled deliveries on a model selection set while they waited",
    () => {
      const picked = { ...codexModel, model: "gpt-5.5" };
      const story = Story.make({
        name: "queue-later-model-pick",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("later-pick-agent");
      const t2 = Thread.ref("later-pick-scheduled");
      return story(
        // Agent message with no explicit model inherits the selection picked while waiting.
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "agent msg", { createdBy: "agent", creationSource: "mcp" })),
        Story.when(Thread.setModel(t1, picked)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.call(story.providers.codex.applyModelSelection, { threadId: t1 }),
        Story.succeed(story.providers.codex.applyModelSelection),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /agent msg/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, picked);
          assert.deepEqual(p.thread.modelSelection, picked);
        }),

        // Scheduled task delivery follows a provider/model change made while the queue was held.
        Story.runningTurn(t2, "busy"),
        Story.when(
          Thread.queue(t2, "scheduled prompt", {
            scheduledTaskId: ScheduledTaskId.make("task:later-pick"),
          }),
        ),
        Story.when(Thread.stop(t2)),
        Story.call(story.providers.codex.interruptTurn, { threadId: t2 }),
        Story.succeed(story.providers.codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(t2)),
        Story.when(Thread.setModel(t2, altModel)),
        Story.when(Thread.resumeQueue(t2)),
        Story.call(story.providers.codex.unloadThread, { threadId: t2 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, {
          threadId: t2,
          text: /scheduled prompt/,
        }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t2)),
        Story.emit(Provider.turnCompleted(t2)),
        Story.projection(t2, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, altModel);
          assert.equal(p.thread.providerInstanceId, altModel.instanceId);
        }),
      );
    },
  );

  it.effect("places held queued messages after a continuation that started first", () => {
    const story = Story.make({ name: "queue-continuation-order" });
    const t1 = Thread.ref("continuation-order");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "first-queued"), Thread.queue(t1, "second-queued")),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      Story.when(Thread.send(t1, "continue")),
      Story.turnStarts(t1, "continue"),
      Story.when(Thread.resumeQueue(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "first-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        const texts = p.runs.map(
          (run) => p.messages.find((msg) => msg.id === run.userMessageId)?.text,
        );
        assert.deepEqual(texts, ["active", "continue", "first-queued", "second-queued"]);
        const ordinals = p.runs.map((run) => run.ordinal);
        assert.deepEqual(
          ordinals,
          ordinals.toSorted((a, b) => a - b),
        );
      }),
    );
  });

  it.effect(
    "rejects moving a queued message ahead of a wake notification and starts wakes behind a failure",
    () => {
      const story = Story.make({ name: "queue-wake-ordering" });
      const t1 = Thread.ref("wake-ordering");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(
          Thread.queue(t1, "provider-wake", {
            createdBy: "agent",
            creationSource: "provider",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
          }),
          Thread.queue(t1, "queued-user"),
        ),
        // The reorder command cannot target a wake notification.
        Story.when(Thread.reorderQueued(t1, 1, 0)),
        Story.rejected("OrchestratorDispatchError", /cannot be reordered ahead/),

        // When the active run fails, the provider wake still starts while the user's message is held.
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.turnStarts(t1, "provider-wake"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "queued:held"]),
      );
    },
  );

  it.effect("edits, re-targets provider/model, and removes queued runs", () => {
    const story = Story.make({
      name: "queue-edit-remove",
      defaultModel: claudeModel,
      providers: {
        claude: { driver: "claudeAgent" },
        codex: { driver: "codex" },
        codex_alt: { driver: "codex" },
      },
    });
    const t1 = Thread.ref("queue-edit");
    const editedSelection = {
      ...altModel,
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: true },
      ],
    };
    return story(
      Story.when(Thread.create(t1, { modelSelection: claudeModel })),
      Story.when(Thread.send(t1, "active")),
      Story.call(story.providers.claude.startTurn, { threadId: t1, text: "active" }),
      Story.succeed(story.providers.claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.when(
        Thread.queue(t1, "original", { modelSelection: codexModel }),
        Thread.queue(t1, "to-remove", { modelSelection: codexModel }),
      ),

      Story.when(
        Thread.editQueued(t1, 0, {
          text: "edited prompt",
          modelSelection: editedSelection,
        }),
      ),
      Story.when(Thread.cancelQueued(t1, 1)),
      Story.projection(t1, (p) => {
        const edited = p.runs[1]!;
        const cancelled = p.runs[2]!;
        assert.deepEqual(edited.modelSelection, editedSelection);
        assert.equal(cancelled.status, "cancelled");
        assert.isFalse(
          p.visibleTurnItems.some(
            (row) => row.item.type === "user_message" && row.item.runId === cancelled.id,
          ),
        );
      }),

      Story.emit(Provider.turnCompleted(t1)),
      Story.call(story.providers.claude.unloadThread, { threadId: t1 }),
      Story.succeed(story.providers.claude.unloadThread),
      Story.call(story.providers.codex_alt.startTurn, {
        threadId: t1,
        text: /edited prompt/,
      }),
      Story.succeed(story.providers.codex_alt.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "cancelled"]),
    );
  });

  it.effect("folds waiting plain agent messages into one turn while keeping each separate", () => {
    const story = Story.make({ name: "queue-fold-three-agents" });
    const t = Thread.ref("fold-three");
    const [senderA, senderB] = [Thread.ref("sender-a"), Thread.ref("sender-b")];
    const linked = {
      environmentId: EnvironmentId.make("env:peer"),
      threadId: Thread.ref("peer-sender"),
      title: "Peer",
    };
    return story(
      Story.runningTurn(t, "active"),
      Story.when(
        Thread.queue(t, "agent one", { ...queuedAgent, senderThreadId: senderA }),
        Thread.queue(t, "agent two", { ...queuedAgent, senderThreadId: senderB }),
        Thread.queue(t, "agent three", { ...queuedAgent, linkedSender: linked }),
      ),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /\bagent one$/),
      Story.call(Provider.steerTurn, { threadId: t, text: /\bagent two$/ }),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: t, text: /\bagent three$/ }),
      Story.succeed(Provider.steerTurn),
      Story.projection(t, (p) => {
        const running = p.runs.find((run) => run.status === "running");
        const folded = p.messages.filter((m) => m.runId === running?.id);
        assert.deepEqual(
          folded.map((m) => m.text),
          ["agent one", "agent two", "agent three"],
        );
        assert.equal(new Set(folded.map((m) => m.id)).size, 3);
        assert.deepEqual(
          [folded[0]?.senderThreadId, folded[1]?.senderThreadId],
          [senderA, senderB],
        );
        assert.deepEqual(folded[2]?.linkedSender, linked);
      }),
      Story.when(Thread.queue(t, "agent late", queuedAgent)),
      Story.emit(Provider.turnRunning(t, 120)),
      Story.runs(t, ["completed", "running", "cancelled", "cancelled", "queued"]),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /\bagent late$/),
      Story.emit(Provider.turnCompleted(t)),
    );
  });

  it.effect("respects person, completion, model and person-turn fold boundaries", () => {
    const story = Story.make({ name: "queue-fold-boundaries", defaultModel: codexModel });
    const [personT, parent, child, models] = [
      Thread.ref("fold-person"),
      Thread.ref("fold-comp-parent"),
      Thread.ref("fold-comp-child"),
      Thread.ref("fold-models"),
    ];
    const otherModel = { ...codexModel, model: "gpt-5.5" };
    return story(
      Story.runningTurn(personT, "active"),
      Story.when(
        Thread.queue(personT, "agent one", queuedAgent),
        Thread.queue(personT, "person stop"),
        Thread.queue(personT, "agent after person", queuedAgent),
      ),
      Story.when(Thread.reorderQueued(personT, 1, 0)),
      Story.emit(Provider.turnCompleted(personT)),
      Story.turnStarts(personT, /\bagent one$/),
      Story.runs(personT, ["completed", "running", "queued", "queued"]),
      Story.emit(Provider.turnCompleted(personT)),
      Story.turnStarts(personT, "person stop"),
      Story.runs(personT, ["completed", "completed", "running", "queued"]),
      Story.emit(Provider.turnCompleted(personT)),
      Story.turnStarts(personT, /\bagent after person$/),
      Story.emit(Provider.turnCompleted(personT)),

      Story.runningTurn(parent, "active"),
      Story.when(Thread.delegate(parent, "child work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /child work/),
      Story.when(Thread.queue(parent, "agent first", queuedAgent)),
      Story.advance("1 second"),
      Story.emit(Provider.assistantMessage(child, "CHILD_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.advance("1 second"),
      Story.when(Thread.queue(parent, "agent second", queuedAgent)),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /\bagent first$/),
      Story.call(Provider.steerTurn, { threadId: parent, text: /\bagent second$/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /CHILD_DONE/),
      Story.emit(Provider.turnCompleted(parent)),

      Story.runningTurn(models, "active"),
      Story.when(
        Thread.queue(models, "same one", { ...queuedAgent, modelSelection: codexModel }),
        Thread.queue(models, "other model", { ...queuedAgent, modelSelection: otherModel }),
        Thread.queue(models, "same after", { ...queuedAgent, modelSelection: codexModel }),
      ),
      Story.emit(Provider.turnCompleted(models)),
      Story.turnStarts(models, /\bsame one$/),
      Story.runs(models, ["completed", "running", "queued", "queued"]),
      Story.emit(Provider.turnCompleted(models)),
      Story.turnStarts(models, /\bother model$/),
      Story.runs(models, ["completed", "completed", "running", "queued"]),
      Story.emit(Provider.turnCompleted(models)),
      Story.turnStarts(models, /\bsame after$/),
      Story.emit(Provider.turnCompleted(models)),
    );
  });

  it.effect.each(["declined", "unread"] as const)(
    "returns %s folded agent messages in order, behind a person's message, with no duplicate",
    (outcome) => {
      const story = Story.make({
        name: `queue-fold-${outcome}`,
        ...(outcome === "unread"
          ? { providers: { codex: { driver: "codex", reportsSteerAcceptance: true } } }
          : {}),
      });
      const t = Thread.ref(`fold-${outcome}`);
      const answerSteer = (op: typeof Provider.steerTurn) =>
        outcome === "declined" ? Story.fail(op, Provider.steerDeclined()) : Story.succeed(op);
      return story(
        Story.runningTurn(t, "active"),
        Story.when(
          Thread.queue(t, "agent one", queuedAgent),
          Thread.queue(t, "agent two", queuedAgent),
          Thread.queue(t, "agent three", queuedAgent),
          Thread.queue(t, "agent fresh", { ...queuedAgent, freshContext: true }),
        ),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /\bagent one$/),
        Story.call(Provider.steerTurn, { threadId: t, text: /\bagent two$/ }),
        Story.when(Thread.queue(t, "person priority")),
        answerSteer(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: t, text: /\bagent three$/ }),
        answerSteer(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, "person priority"),
        Story.projection(t, (p) => {
          const queued = p.runs
            .filter((run) => run.status === "queued")
            .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
          assert.deepEqual(
            queued.map((run) => p.messages.find((m) => m.id === run.userMessageId)?.text),
            ["agent two", "agent three", "agent fresh"],
          );
          assert.equal(p.messages.filter((m) => m.text === "agent two").length, 1);
          assert.equal(p.messages.filter((m) => m.text === "agent three").length, 1);
        }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /\bagent two$/),
        Story.call(Provider.steerTurn, { threadId: t, text: /\bagent three$/ }),
        Story.succeed(Provider.steerTurn),
        ...(outcome === "unread"
          ? [Story.emit(Provider.steerUpdated(t, { status: "completed" }))]
          : []),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /\bagent fresh$/),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  it.effect("resolves a waiting sender and keeps its send receipt when its message folds", () => {
    const driver = ProviderDriverKind.make("codex");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    let onSteer: (text: string) => Effect.Effect<boolean> = () => Effect.succeed(false);
    const base = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: codexModel.instanceId,
      driver,
      model: codexModel.model,
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns,
    });
    const adapter = {
      ...base,
      openSession: (input: Parameters<typeof base.openSession>[0]) =>
        base.openSession(input).pipe(
          Effect.map((s) => ({
            ...s,
            steerTurn: (st: Parameters<typeof s.steerTurn>[0]) =>
              onSteer(st.message.text).pipe(Effect.asVoid),
          })),
        ),
    };
    const layer = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-queue-fold-wait-",
      runEffectWorker: true,
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
      settings: { providerInstances: { [codexModel.instanceId]: { driver, enabled: true } } },
    });
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const [projectId, threadId] = [ProjectId.make("project:fold-wait"), Thread.ref("fold-wait")];
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:fold-wait"),
        threadId,
        projectId,
        title: "Fold wait",
        modelSelection: codexModel,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        createdBy: "user",
        creationSource: "web",
      });
      const finish = (i: number) =>
        Queue.offer(turns[i]!.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turns[i]!.turn.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${turns[i]!.turn.attemptId}`),
          runOrdinal: turns[i]!.turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
      const send = (key: string, text: string, agent: boolean) =>
        threads.sendToThread({
          projectId,
          commandId: CommandId.make(`send:${key}`),
          threadId,
          messageId: MessageId.make(`msg:${key}`),
          ...(agent ? { recordSendReceipt: true as const } : {}),
          text,
          attachments: [],
          mode: agent ? "queue" : "auto",
          createdBy: agent ? "agent" : "user",
          creationSource: agent ? "mcp" : "web",
        });
      const beforeFirstSend = yield* orchestrator.getThreadEventSequence(threadId);
      yield* send("active", "active", false);
      yield* orchestrator
        .streamStoredEventsFrom({
          threadId,
          afterSequence: beforeFirstSend,
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const [a1, a2] = [yield* send("a1", "agent one", true), yield* send("a2", "agent two", true)];
      const waiter = yield* threads
        .waitForThread({ projectId, threadId, runId: a2.run.id, timeoutMs: 60_000 })
        .pipe(Effect.forkScoped);
      const steeredSignal = yield* Deferred.make<string>();
      onSteer = (text) => Deferred.succeed(steeredSignal, text);
      yield* finish(0);
      assert.include(yield* Deferred.await(steeredSignal), "agent two");
      assert.isUndefined(waiter.pollUnsafe());
      yield* finish(1);
      const waited = yield* Fiber.join(waiter);
      assert.equal(waited.timedOut, false);
      assert.equal(waited.run?.id, a1.run.id);
      assert.equal(waited.run?.status, "completed");
      const receipt = yield* ThreadSendReceipts.get(threadId, a2.message.id).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      assert.equal(receipt?.state, "committed");
      assert.equal(receipt?.commandId, CommandId.make("send:a2"));
    }).pipe(Effect.provide(layer), Effect.scoped);
  });
});
