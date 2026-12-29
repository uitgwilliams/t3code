import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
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
import { ProviderAdapterSteerDeclinedError } from "@t3tools/provider-core/server/ProviderAdapter";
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
import type { ProviderOps } from "../testkit/story/ProviderOps.ts";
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
const makeAgentFile = (name: string) =>
  ChatFileAttachment.make({
    type: "file",
    id: ChatAttachmentId.make(
      `att-${name.replaceAll(".", "-")}-12345678-1234-1234-1234-123456789abc`,
    ),
    name,
    mimeType: "text/plain",
    sizeBytes: 12,
  });
const snoozeThread = (threadId: ThreadId, snoozedUntil: string | null): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: snoozedUntil === null ? "unsnooze" : "snooze",
  threadId,
  build: (ctx, tid) =>
    Effect.succeed(
      snoozedUntil === null
        ? {
            type: "thread.unsnooze" as const,
            commandId: ctx.nextCommandId("unsnooze"),
            threadId: tid,
            reason: "user" as const,
          }
        : {
            type: "thread.snooze" as const,
            commandId: ctx.nextCommandId("snooze"),
            threadId: tid,
            snoozedUntil,
          },
    ),
});
const autoResumeUsageLimit = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "usage-limit auto-resume",
  threadId,
  build: Effect.fn("Story.autoResumeUsageLimit")(function* (ctx, tid) {
    const { runs, turnItems } = yield* projectionOf(ctx.orchestrator, tid);
    const failed = runs.findLast((r) => r.status === "failed")!;
    const err = turnItems.findLast((i) => i.type === "error" && i.runId === failed.id);
    const resetAt = err?.type === "error" ? err.failure.resetAt : undefined;
    assert.isDefined(resetAt);
    const armId = ctx.nextCommandId("limit-arm");
    yield* ctx.orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: armId,
        threadId: tid,
        limitRecovery: { runId: failed.id, resetAt: resetAt!, autoResume: true, snooze: false },
      })
      .pipe(Effect.orDie);
    return {
      type: "message.dispatch" as const,
      commandId: ctx.nextCommandId("limit-resume"),
      threadId: tid,
      messageId: ctx.nextMessageId("limit-resume"),
      usageLimitContinuationOfRunId: failed.id,
      usageLimitRecoveryRequestId: armId,
      text: "Continue where you left off.",
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
      createdBy: "agent" as const,
      creationSource: "server" as const,
    };
  }),
});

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
      Story.turnStarts(parent, /agent one[\s\S]*agent two/),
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

  const completeTurn = (
    t: ThreadId,
    text: string | RegExp,
    opts?: { readonly provider?: ProviderOps; readonly attachments?: ReadonlyArray<string> },
  ) =>
    opts?.attachments === undefined
      ? [
          ...Story.turnStarts(t, text, opts?.provider ? { provider: opts.provider } : {}),
          Story.emit(Provider.turnCompleted(t)),
        ]
      : [
          Story.call((opts.provider ?? Provider).startTurn, {
            threadId: t,
            text,
            attachments: opts.attachments,
          }),
          Story.succeed((opts.provider ?? Provider).startTurn),
          Story.emit(Provider.turnRunning(t)),
          Story.emit(Provider.turnCompleted(t)),
        ];

  const finishSequence = (t: ThreadId, ...texts: ReadonlyArray<string | RegExp>) => [
    Story.emit(Provider.turnCompleted(t)),
    ...texts.flatMap((text) => completeTurn(t, text)),
  ];

  const makeAltCodexStory = (name: string, continueThreadsAfterServerUpdate?: boolean) =>
    Story.make({
      name,
      ...(continueThreadsAfterServerUpdate === undefined
        ? {}
        : { continueThreadsAfterServerUpdate }),
      defaultModel: altModel,
      providers: {
        codex_alt: { driver: "codex" },
        codex: {
          driver: "codex",
          scriptEnsureThread: true,
          reportsSteerAcceptance: false,
          capabilities: { turns: { supportsActiveSteering: false } },
        },
      },
    });

  const [senderA, senderB] = [Thread.ref("sender-a"), Thread.ref("sender-b")];
  const joinedPairRe = /sender-a[\s\S]*agent one[\s\S]*sender-b[\s\S]*agent two/;
  const crashReconcile = Story.reconcile("startup", { abortInFlightCalls: true });

  const agentPair = (
    t: ThreadId,
    file: string,
    opts?: { readonly pinFirst?: boolean; readonly pinSecond?: boolean },
  ) =>
    [
      Thread.queue(t, "agent one", {
        ...queuedAgent,
        senderThreadId: senderA,
        ...(opts?.pinFirst ? { modelSelection: codexModel } : {}),
      }),
      Thread.queue(t, "agent two", {
        ...queuedAgent,
        senderThreadId: senderB,
        attachments: [makeAgentFile(file)],
        ...(opts?.pinSecond ? { modelSelection: codexModel } : {}),
      }),
    ] as const;

  const parkAfterRunning = (
    providers: { readonly codex_alt: ProviderOps; readonly codex: ProviderOps },
    t: ThreadId,
    queued: ReadonlyArray<CommandBuilder>,
  ) => [
    Story.when(queued[0]!, ...queued.slice(1)),
    Story.emit(Provider.turnCompleted(t)),
    Story.call(providers.codex_alt.unloadThread, { threadId: t }),
    Story.succeed(providers.codex_alt.unloadThread),
    Story.call(providers.codex.ensureThread, { threadId: t }),
  ];

  const parkOnAltToCodex = (
    providers: { readonly codex_alt: ProviderOps; readonly codex: ProviderOps },
    t: ThreadId,
    queued: ReadonlyArray<CommandBuilder>,
  ) => [
    Story.when(
      Thread.create(t, { modelSelection: altModel }),
      Thread.send(t, "active", { modelSelection: altModel }),
    ),
    ...Story.turnStarts(t, "active", { provider: providers.codex_alt }),
    ...parkAfterRunning(providers, t, queued),
  ];

  const ensureAndComplete = (
    provider: ProviderOps,
    t: ThreadId,
    text: string | RegExp,
    attachments?: ReadonlyArray<string>,
  ) => [
    Story.call(provider.ensureThread, { threadId: t }),
    Story.succeed(provider.ensureThread),
    ...completeTurn(t, text, { provider, ...(attachments === undefined ? {} : { attachments }) }),
  ];

  it.effect(
    "joins waiting plain agent messages at turn start without steering, keeping provenance separate and excluding steering_restart",
    () => {
      const story = Story.make({
        name: "queue-join-core-no-steer",
        providers: {
          codex: {
            driver: "codex",
            reportsSteerAcceptance: false,
            capabilities: { turns: { supportsActiveSteering: false } },
          },
        },
      });
      const t = Thread.ref("join-core");
      const linked = {
        environmentId: EnvironmentId.make("env:peer"),
        threadId: Thread.ref("peer-sender"),
        title: "Peer",
      };
      return story(
        Story.runningTurn(t, "active"),
        Story.when(
          ...agentPair(t, "agent2.txt"),
          Thread.queue(t, "agent three", { ...queuedAgent, linkedSender: linked }),
        ),
        Story.emit(Provider.turnCompleted(t)),
        Story.call(Provider.startTurn, {
          threadId: t,
          text: /sender-a[\s\S]*agent one[\s\S]*sender-b[\s\S]*agent two[\s\S]*peer-sender[\s\S]*agent three/,
          attachments: ["agent2.txt"],
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t)),
        Story.projection(t, (p) => {
          const running = p.runs.find((run) => run.status === "running")!;
          const joined = p.messages.filter((m) => m.runId === running.id);
          assert.deepEqual(
            joined.map((m) => m.text),
            ["agent one", "agent two", "agent three"],
          );
          assert.equal(new Set(joined.map((m) => m.id)).size, 3);
          assert.isTrue(joined.every((m) => m.createdBy === "agent"));
          assert.deepEqual(
            [joined[0]?.senderThreadId, joined[1]?.senderThreadId],
            [senderA, senderB],
          );
          assert.deepEqual(joined[2]?.linkedSender, linked);
          assert.deepEqual(
            joined[1]?.attachments.map((a) => a.name),
            ["agent2.txt"],
          );
        }),
        Story.when(Thread.queue(t, "agent late", queuedAgent)),
        Story.runs(t, ["completed", "running", "cancelled", "cancelled", "queued"]),
        Story.when(Thread.steer(t, "restart steer", { deliveryIntent: "restart" })),
        Story.turnInterrupts(t),
        ...completeTurn(t, /^restart steer$/, { attachments: [] }),
        ...completeTurn(t, /\bagent late$/),
      );
    },
  );

  it.effect(
    "stops joining at person, completion, PR notification, model, held-queue, and char-cap boundaries (F3)",
    () => {
      const story = Story.make({
        name: "queue-join-boundaries",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex", capabilities: { turns: { supportsPassiveSteering: false } } },
        },
      });
      const [personT, compP, compC, prT, modelT, heldT, capT] = [
        "b-person",
        "b-comp-p",
        "b-comp-c",
        "b-pr",
        "b-model",
        "b-held",
        "b-cap",
      ].map(Thread.ref) as [ThreadId, ThreadId, ThreadId, ThreadId, ThreadId, ThreadId, ThreadId];
      const otherModel = { ...codexModel, model: "gpt-5.5" };
      const big = "x".repeat(Math.floor(PROVIDER_SEND_TURN_MAX_INPUT_CHARS * 0.6));
      return story(
        Story.runningTurn(personT, "active"),
        Story.when(
          Thread.queue(personT, "agent one", queuedAgent),
          Thread.queue(personT, "person stop"),
          Thread.queue(personT, "agent after person", queuedAgent),
        ),
        Story.when(Thread.reorderQueued(personT, 1, 0)),
        ...finishSequence(personT, /\bagent one$/, "person stop", /\bagent after person$/),

        // F3: intervening delegated completion and PR watch notification stop the scan.
        Story.runningTurn(compP, "active"),
        Story.when(Thread.delegate(compP, "child work", { as: compC, completionWake: "always" })),
        Story.turnStarts(compC, /child work/),
        Story.when(Thread.queue(compP, "agent first", queuedAgent)),
        Story.advance("1 second"),
        Story.emit(Provider.assistantMessage(compC, "CHILD_DONE")),
        Story.emit(Provider.turnCompleted(compC)),
        Story.call(Provider.steerTurn, { threadId: compP, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.advance("1 second"),
        Story.when(Thread.queue(compP, "agent second", queuedAgent)),
        ...finishSequence(compP, /\bagent first$/, /CHILD_DONE/, /\bagent second$/),

        Story.runningTurn(prT, "active"),
        Story.when(watchPr(prT), Thread.queue(prT, "agent before pr", queuedAgent)),
        Story.advance("1 second"),
        Story.when(prWake(prT, "head-1")),
        Story.advance("1 second"),
        Story.when(Thread.queue(prT, "agent after pr", queuedAgent)),
        ...finishSequence(prT, /\bagent before pr$/, /head-1 passed/, /\bagent after pr$/),

        Story.runningTurn(modelT, "active"),
        Story.when(
          Thread.queue(modelT, "same one", { ...queuedAgent, modelSelection: codexModel }),
          Thread.queue(modelT, "other model", { ...queuedAgent, modelSelection: otherModel }),
          Thread.queue(modelT, "same after", { ...queuedAgent, modelSelection: codexModel }),
        ),
        ...finishSequence(modelT, /\bsame one$/, /\bother model$/, /\bsame after$/),

        Story.runningTurn(heldT, "active"),
        Story.when(
          Thread.queue(heldT, "held agent one", queuedAgent),
          Thread.queue(heldT, "held agent two", queuedAgent),
          Thread.queue(heldT, "held person"),
        ),
        Story.emit(Provider.turnFailed(heldT, { message: "HTTP 502" })),
        Story.when(Thread.send(heldT, "tick", { createdBy: "agent", creationSource: "server" })),
        ...completeTurn(heldT, "tick"),
        ...completeTurn(heldT, /\bheld agent one$/),
        ...completeTurn(heldT, /\bheld agent two$/),
        Story.runs(heldT, ["failed", "queued:held", "completed", "completed", "completed"]),

        Story.runningTurn(capT, "active"),
        Story.when(
          Thread.queue(capT, `first ${big}`, queuedAgent),
          Thread.queue(capT, `second ${big}`, queuedAgent),
          Thread.queue(capT, "third small", queuedAgent),
        ),
        ...finishSequence(capT, /^[\s\S]*first x+$/, /second x+[\s\S]*third small/),
      );
    },
  );

  it.effect(
    "keeps manual order for person Send now and reordered agent before fresh boundary (F4)",
    () => {
      const story = Story.make({ name: "queue-join-f4-manual-order" });
      const [personT, agentT] = [Thread.ref("f4-person"), Thread.ref("f4-agent")];
      return story(
        Story.runningTurn(personT, "active"),
        Story.when(Thread.queue(personT, "person P"), Thread.queue(personT, "person Q")),
        Story.when(Thread.reorderQueued(personT, 1, 0), Thread.promoteQueued(personT, 1)),
        Story.call(Provider.steerTurn, { threadId: personT, text: "person P" }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.emit(Provider.turnCompleted(personT)),
        ...completeTurn(personT, "person Q"),
        ...completeTurn(personT, "person P"),

        Story.runningTurn(agentT, "active"),
        Story.when(
          Thread.queue(agentT, "agent A", queuedAgent),
          Thread.queue(agentT, "fresh boundary", { ...queuedAgent, freshContext: true }),
          Thread.queue(agentT, "agent B", queuedAgent),
        ),
        Story.when(Thread.reorderQueued(agentT, 2, 1)),
        Story.emit(Provider.turnCompleted(agentT)),
        ...completeTurn(agentT, /agent A[\s\S]*agent B/),
        ...completeTurn(agentT, /fresh boundary/),
      );
    },
  );

  it.effect.each(["F1-stop", "F2-order", "F5-wait-retry", "F6-unpinned"] as const)(
    "probe %s passes with start-time joining",
    (probe) => {
      const driver = ProviderDriverKind.make("codex");
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const steered: string[] = [];
      let onFirstF2Steer: (() => Effect.Effect<void>) | undefined;
      let queuedPersonInSteer = false;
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
              reportsSteerAcceptance: true,
              steerTurn: (st: Parameters<typeof s.steerTurn>[0]) => {
                const n = steered.push(st.message.text);
                const declined = new ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: st.providerThread.id,
                  providerTurnId: st.providerTurnId,
                });
                if (probe === "F2-order" && n === 1) {
                  queuedPersonInSteer = true;
                  return (onFirstF2Steer ? onFirstF2Steer() : Effect.void).pipe(
                    Effect.andThen(Effect.fail(declined)),
                  );
                }
                return probe === "F6-unpinned" ? Effect.fail(declined) : Effect.void;
              },
            })),
          ),
      };
      const layer = McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: `t3-join-${probe}-`,
        runEffectWorker: true,
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
        settings: { providerInstances: { [codexModel.instanceId]: { driver, enabled: true } } },
      });
      return Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const orchestrator = yield* OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make(`project:${probe}`);
        const t = Thread.ref(`probe-${probe}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${probe}`),
          threadId: t,
          projectId,
          title: probe,
          modelSelection: codexModel,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
        const send = (
          key: string,
          text: string,
          agent: boolean,
          opts?: { commandId?: string; mode?: "auto" | "queue" },
        ) =>
          threads.sendToThread({
            projectId,
            commandId: CommandId.make(opts?.commandId ?? `send:${probe}:${key}`),
            threadId: t,
            messageId: MessageId.make(`msg:${probe}:${key}`),
            ...(agent ? { recordSendReceipt: true as const } : {}),
            text,
            attachments: [],
            mode: opts?.mode ?? (agent ? "queue" : "auto"),
            createdBy: agent ? "agent" : "user",
            creationSource: agent ? "mcp" : "web",
          });
        onFirstF2Steer = () =>
          send("person", "person priority", false, { mode: "queue" }).pipe(
            Effect.asVoid,
            Effect.orDie,
          );
        const waitTurn = (afterSeq: number, status: "running" | "interrupted" = "running") =>
          orchestrator
            .streamStoredEventsFrom({
              threadId: t,
              afterSequence: afterSeq,
              eventType: status === "running" ? "provider-turn.updated" : "run.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "provider-turn.updated" || event.type === "run.updated") &&
                  event.payload.status === status,
              ),
              Stream.take(1),
              Stream.runDrain,
            );
        const endTurn = (i: number, status: "completed" | "interrupted" = "completed") =>
          Queue.offer(turns[i]!.events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turns[i]!.turn.providerThread.id,
            providerTurnId: ProviderTurnId.make(`provider-turn:${turns[i]!.turn.attemptId}`),
            runOrdinal: turns[i]!.turn.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
        let seq = yield* orchestrator.getThreadEventSequence(t);
        yield* send("active", "active", false);
        yield* waitTurn(seq);
        const a1 = yield* send("a1", "agent one", true);
        const a2 = yield* send("a2", "agent two", true, { commandId: `send:${probe}:a2` });
        if (probe === "F2-order") yield* send("a3", "agent three", true);
        const origWait =
          probe === "F5-wait-retry"
            ? yield* threads
                .waitForThread({ projectId, threadId: t, runId: a2.run.id, timeoutMs: 60_000 })
                .pipe(Effect.forkScoped)
            : undefined;
        seq = yield* orchestrator.getThreadEventSequence(t);
        yield* endTurn(0);
        yield* waitTurn(seq);
        if (probe === "F1-stop") {
          seq = yield* orchestrator.getThreadEventSequence(t);
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop:f1"),
            threadId: t,
          });
          yield* endTurn(1, "interrupted");
          yield* waitTurn(seq, "interrupted");
          const p = yield* orchestrator.getThreadProjection(t);
          assert.isFalse(
            p.turnItems.some(
              (i) => i.type === "system_notice" && i.title === "Steer delivery not confirmed",
            ),
          );
          assert.include(turns[1]!.turn.message.text, "agent two");
          return;
        }
        if (probe === "F2-order") {
          if (!queuedPersonInSteer)
            yield* send("person", "person priority", false, { mode: "queue" });
          assert.deepEqual(steered, []);
          assert.include(turns[1]!.turn.message.text, "agent three");
          seq = yield* orchestrator.getThreadEventSequence(t);
          yield* endTurn(1);
          yield* waitTurn(seq);
          assert.equal(turns[2]!.turn.message.text, "person priority");
          yield* endTurn(2);
          return;
        }
        if (probe === "F5-wait-retry") {
          const a2Retry = yield* send("a2", "agent two", true, { commandId: `send:${probe}:a2` });
          assert.equal(a2Retry.run.id, a1.run.id);
          const retryWait = yield* threads
            .waitForThread({ projectId, threadId: t, runId: a2Retry.run.id, timeoutMs: 60_000 })
            .pipe(Effect.forkScoped);
          yield* endTurn(1);
          const [w1, w2] = [yield* Fiber.join(origWait!), yield* Fiber.join(retryWait)];
          assert.include(turns[1]!.turn.message.text, "agent two");
          assert.deepEqual(
            [w1.timedOut, w1.run?.id, w2.timedOut, w2.run?.id],
            [false, a1.run.id, false, a1.run.id],
          );
          for (const id of [a1.message.id, a2.message.id]) {
            const receipt = yield* ThreadSendReceipts.get(t, id).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
            assert.equal(receipt?.state, "committed");
          }
          const proj = yield* orchestrator.getThreadProjection(t);
          assert.deepEqual(
            proj.messages.filter((m) => m.runId === a1.run.id).map((m) => m.text),
            ["agent one", "agent two"],
          );
          assert.equal(proj.runs.filter((r) => r.status === "queued").length, 0);
          return;
        }
        yield* send("a3", "agent three", true);
        const nextModel = { ...codexModel, model: "gpt-5.5" };
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("model:f6"),
          threadId: t,
          modelSelection: nextModel,
        });
        assert.include(turns[1]!.turn.message.text, "agent two");
        seq = yield* orchestrator.getThreadEventSequence(t);
        yield* endTurn(1);
        yield* waitTurn(seq);
        assert.include(turns[2]!.turn.message.text, "agent three");
        assert.deepEqual(turns[2]!.turn.modelSelection, nextModel);
        yield* endTurn(2);
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );

  it.effect(
    "case (a): Stop before provider accepts delivers all joined messages and attachments on Resume or next person message",
    () => {
      const story = makeAltCodexStory("queue-join-case-a-stop-before-accept");
      const cases = [
        [Thread.ref("case-a-resume"), (t: ThreadId) => Thread.continue(t), joinedPairRe],
        [
          Thread.ref("case-a-person"),
          (t: ThreadId) => Thread.send(t, "person follow up", { modelSelection: codexModel }),
          /sender-a[\s\S]*agent one[\s\S]*sender-b[\s\S]*agent two[\s\S]*person follow up/,
        ],
      ] as const;
      return story(
        ...cases.flatMap(([t, next, text]) => [
          ...parkOnAltToCodex(
            story.providers,
            t,
            agentPair(t, "stop-a2.txt", { pinFirst: true, pinSecond: true }),
          ),
          Story.when(Thread.stop(t)),
          Story.runs(t, ["completed", "interrupted", "cancelled"]),
          Story.when(next(t)),
          ...ensureAndComplete(story.providers.codex, t, text, ["stop-a2.txt"]),
        ]),
      );
    },
  );

  it.effect.each([true, false] as const)(
    "case (b): server exit between commit and provider send with continueThreadsAfterServerUpdate=%s",
    (continueAfterRestart) => {
      const story = makeAltCodexStory(
        `queue-join-case-b-${continueAfterRestart}`,
        continueAfterRestart,
      );
      const t = Thread.ref(`case-b-${continueAfterRestart}`);
      return story(
        ...parkOnAltToCodex(story.providers, t, [
          ...agentPair(t, "crash-a2.txt", { pinFirst: true }),
          Thread.queue(t, "agent three", { ...queuedAgent, modelSelection: codexModel }),
          Thread.queue(t, "agent four", { ...queuedAgent, modelSelection: altModel }),
        ]),
        crashReconcile,
        ...(continueAfterRestart
          ? ensureAndComplete(
              story.providers.codex,
              t,
              /sender-a[\s\S]*agent one[\s\S]*sender-b[\s\S]*agent two[\s\S]*agent three/,
              ["crash-a2.txt"],
            )
          : [
              Story.runs(t, [
                "completed",
                "cancelled",
                "queued:held",
                "queued:held",
                "queued:held",
              ]),
              Story.projection(t, (p) => {
                assert.isTrue(
                  p.messages.find((m) => m.text === "agent two")?.followsThreadSelection,
                );
              }),
              Story.when(Thread.resumeQueue(t)),
              ...ensureAndComplete(
                story.providers.codex,
                t,
                /sender-b[\s\S]*agent two[\s\S]*agent three/,
                ["crash-a2.txt"],
              ),
            ]),
        Story.call(story.providers.codex.unloadThread, { threadId: t }),
        Story.succeed(story.providers.codex.unloadThread),
        ...completeTurn(t, /agent four/, { provider: story.providers.codex_alt }),
      );
    },
  );

  it.effect(
    "case (c): recovery returns joined messages to the queue at MAX_RESENDS, stop requested, and blocked continuation",
    () => {
      const story = makeAltCodexStory("queue-join-case-c-recovery-cancel", true);
      const [maxT, blockedT, stopP, stopC] = [
        "c-max",
        "c-blocked",
        "c-stop-parent",
        "c-stop-child",
      ].map(Thread.ref) as [ThreadId, ThreadId, ThreadId, ThreadId];
      const pair = (t: ThreadId) => agentPair(t, "rec-a2.txt", { pinFirst: true, pinSecond: true });
      const resumeA2 = (t: ThreadId) => [
        Story.runs(t, ["completed", "cancelled", "queued:held"]),
        Story.when(Thread.resumeQueue(t)),
        ...ensureAndComplete(story.providers.codex, t, /sender-b[\s\S]*agent two$/, ["rec-a2.txt"]),
      ];
      return story(
        ...parkOnAltToCodex(story.providers, maxT, pair(maxT)),
        ...Array.from({ length: 3 }, () => [
          Story.advance("1 second"),
          crashReconcile,
          Story.call(story.providers.codex.ensureThread, { threadId: maxT }),
        ]).flat(),
        Story.advance("1 second"),
        crashReconcile,
        ...resumeA2(maxT),

        ...parkOnAltToCodex(story.providers, blockedT, pair(blockedT)),
        Story.when(snoozeThread(blockedT, "2099-01-01T00:00:00.000Z")),
        crashReconcile,
        Story.when(snoozeThread(blockedT, null)),
        ...resumeA2(blockedT),

        Story.when(
          Thread.create(stopP, { modelSelection: altModel }),
          Thread.send(stopP, "coordinate", { modelSelection: altModel }),
        ),
        ...Story.turnStarts(stopP, undefined, { provider: story.providers.codex_alt }),
        Story.when(Thread.delegate(stopP, "child init", { as: stopC, completionWake: "always" })),
        ...Story.turnStarts(stopC, undefined, { provider: story.providers.codex_alt }),
        ...parkAfterRunning(story.providers, stopC, pair(stopC)),
        Story.when(Thread.stop(stopP)),
        Story.call(story.providers.codex_alt.interruptTurn, { threadId: stopP }),
        crashReconcile,
        ...resumeA2(stopC),
      );
    },
  );

  it.effect(
    "case (d): start failure and usage limit before acceptance deliver all joined messages and attachments on retry or resume",
    () => {
      const story = Story.make({ name: "queue-join-case-d-fail-and-limit" });
      const [failT, limitManualT, limitAutoT] = [
        "d-start-fail",
        "d-limit-manual",
        "d-limit-auto",
      ].map(Thread.ref) as [ThreadId, ThreadId, ThreadId];
      const startJoined = (t: ThreadId) => [
        Story.runningTurn(t, "active"),
        Story.when(...agentPair(t, "fail-a2.txt")),
        Story.emit(Provider.turnCompleted(t)),
        Story.call(Provider.startTurn, {
          threadId: t,
          text: joinedPairRe,
          attachments: ["fail-a2.txt"],
        }),
      ];
      const limitCases = [
        [limitManualT, [], Thread.continue(limitManualT), joinedPairRe],
        [
          limitAutoT,
          [Story.advance("61 minutes")],
          autoResumeUsageLimit(limitAutoT),
          /sender-a[\s\S]*agent one[\s\S]*sender-b[\s\S]*agent two[\s\S]*Continue where you left off/,
        ],
      ] as const;
      return story(
        ...startJoined(failT),
        Story.when(Thread.queue(failT, "agent three", queuedAgent)),
        Story.fail(Provider.startTurn, Provider.startError("provider unavailable")),
        Story.runs(failT, ["completed", "failed", "cancelled", "queued:held"]),
        Story.when(Thread.resumeQueue(failT)),
        ...completeTurn(
          failT,
          /sender-a[\s\S]*agent one[\s\S]*sender-b[\s\S]*agent two[\s\S]*agent three/,
          { attachments: ["fail-a2.txt"] },
        ),
        ...limitCases.flatMap(([t, wait, resume, text]) => [
          ...startJoined(t),
          Story.succeed(Provider.startTurn),
          Story.emit(Provider.turnRunning(t)),
          Story.emit(
            Provider.turnFailed(t, {
              message: "Usage limit",
              class: "usage_limit",
              code: "usage_limit",
              resetInMs: 60 * 60_000,
              promptDropped: true,
            }),
          ),
          ...wait,
          Story.when(resume),
          ...completeTurn(t, text, { attachments: ["fail-a2.txt"] }),
        ]),
      );
    },
  );
});
