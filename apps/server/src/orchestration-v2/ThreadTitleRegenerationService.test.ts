import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChatAttachmentId,
  CommandId,
  type ChatAttachment,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { placeholderThreadTitle } from "./placeholderThreadTitle.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:title-regeneration");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in title regeneration tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

function makeHarness(
  options: {
    readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
    readonly threadTitleInstructions?: string;
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-title-regeneration" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(
    options.threadTitleInstructions === undefined
      ? {}
      : { threadTitleInstructions: options.threadTitleInstructions },
  );
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: "Project",
              workspaceRoot: "/repo",
              defaultModelSelection: modelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              leadThreadId: null,
              scheduleHolderThreadId: null,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-06-20T00:00:00.000Z",
              updatedAt: "2026-06-20T00:00:00.000Z",
              deletedAt: null,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = ThreadTitleRegeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        Layer.mock(TextGeneration.TextGeneration)({ generateThreadTitle }),
        layerServerSettings,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      layerDatabase,
    ),
    generateThreadTitle,
  };
}

function createThread(input: {
  readonly command: string;
  readonly thread: string;
  readonly worktreePath?: string;
  readonly titleRenamed?: boolean;
  readonly createdBy?: "user" | "agent";
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(input.thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(input.command),
      threadId,
      projectId,
      title: "Seed title",
      ...(input.titleRenamed === undefined ? {} : { titleRenamed: input.titleRenamed }),
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath ?? null,
      createdBy: input.createdBy ?? "user",
      creationSource: input.createdBy === "agent" ? "mcp" : "web",
    });
    return threadId;
  });
}

function dispatchUserMessage(input: {
  readonly command: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly messageId?: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(input.command),
      threadId: input.threadId,
      messageId: input.messageId ?? MessageId.make(`${input.command}:message`),
      ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
      text: input.text,
      attachments: input.attachments ?? [],
      modelSelection,
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });
}

/** Records a settled source run with one exchange, as a provider turn would. */
function recordRun(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly user: string;
  readonly assistant: string;
  readonly status?: "completed" | "rolled_back";
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`${input.threadId}:provider`);
    const message = (role: "user" | "assistant", text: string) => ({
      id: EventId.make(`${input.runId}:${role}`),
      type: "message.updated" as const,
      threadId: input.threadId,
      runId: input.runId,
      occurredAt: now,
      payload: {
        id: MessageId.make(`${input.runId}:${role}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${input.runId}:created`),
          type: "run.created",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: input.ordinal,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`${input.runId}:user`),
            rootNodeId: null,
            activeAttemptId: null,
            status: input.status ?? "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`${input.runId}:provider-thread`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver: adapter.driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: input.ordinal,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        message("user", input.user),
        message("assistant", input.assistant),
      ],
    });
  });
}

function armRegeneration(input: { readonly command: string; readonly threadId: ThreadId }) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const requestId = CommandId.make(input.command);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: requestId,
      threadId: input.threadId,
      regenerateTitle: true,
    });
    return requestId;
  });
}

/** Forks a source thread at its middle run, between a rolled-back run and later work. */
function forkSeededSource(prefix: string, sideChat = false, rollbackPriorRun = true) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sourceThreadId = yield* createThread({
      command: `${prefix}:create`,
      thread: `${prefix}:source`,
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:0`),
      ordinal: 1,
      user: "Rolled back attempt",
      assistant: "Discarded.",
      status: rollbackPriorRun ? "rolled_back" : "completed",
    });
    yield* TestClock.adjust(1);
    const forkRunId = RunId.make(`${prefix}:run:1`);
    yield* recordRun({
      threadId: sourceThreadId,
      runId: forkRunId,
      ordinal: 2,
      user: "Move session storage from Redis to Postgres",
      assistant: "Sessions now persist in the Postgres sessions table.",
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:2`),
      ordinal: 3,
      user: "Later work the fork never saw",
      assistant: "Done.",
    });
    const forkThreadId = ThreadId.make(`${prefix}:target`);
    yield* threads.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`${prefix}:fork`),
      sourceThreadId,
      targetThreadId: forkThreadId,
      sourcePoint: { type: "run", runId: forkRunId },
      sideChat,
      createdBy: "user",
      creationSource: "web",
    });
    return { sourceThreadId, forkRunId, forkThreadId };
  });
}

describe("ThreadTitleRegenerationService", () => {
  it.effect("keeps a title set before the first message unless it is a placeholder", () =>
    Effect.gen(function* () {
      const seed = "work on this and pr to dev";
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // An MCP launch names the thread, or leaves a placeholder, and sends no message.
        for (const [key, title, titleRenamed, compactFirst, expectedTitle, generates] of [
          [
            "preset",
            "[API] #4821 - retry webhook deliveries after a timeout",
            false,
            false,
            undefined,
            false,
          ],
          ["placeholder", placeholderThreadTitle("Parent", 0), false, false, seed, true],
          ["named like a placeholder", "Release thread 2", true, false, undefined, false],
          ["named, then compacted", "Release notes", true, true, undefined, false],
          ["draft titled by its /compact", "/compact", false, true, seed, true],
          ["launch named /compact", "/compact", true, true, undefined, false],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:${key}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`command:title:${key}:create`),
            threadId,
            projectId,
            title,
            ...(titleRenamed ? { titleRenamed } : {}),
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
          });
          if (compactFirst) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:title:${key}:compact`),
              threadId,
              messageId: MessageId.make(`command:title:${key}:compact:message`),
              text: "/compact",
              titleSeed: "/compact",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          }
          const requestId = CommandId.make(`command:title:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle ?? title, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            generates,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("arms and clears the regeneration marker through metadata commands", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = yield* createThread({
          command: "command:title:arm:create",
          thread: "thread:title:arm",
        });

        const firstRequest = yield* armRegeneration({ command: "command:title:arm:1", threadId });
        const armed = yield* threads.getThreadProjection(threadId);
        assert.equal(armed.thread.titleRegeneration?.requestId, firstRequest);
        assert.deepEqual(
          (yield* outbox.listByCommandId(firstRequest)).map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
        );

        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:abandon"),
          threadId,
          regenerateTitle: false,
        });
        const abandoned = yield* threads.getThreadProjection(threadId);
        assert.isNotOk(abandoned.thread.titleRegeneration);

        yield* armRegeneration({ command: "command:title:arm:2", threadId });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:rename"),
          threadId,
          title: "Manual title",
        });
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.equal(renamed.thread.title, "Manual title");
        assert.isNotOk(renamed.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("lands the regenerated title from the conversation digest", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Fresh title" }),
      });
      const fs = yield* FileSystem.FileSystem;
      const existingWorktree = yield* fs.makeTempDirectoryScoped({ prefix: "title-worktree-" });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const cases = [
          { name: "removed", worktreePath: "/repo-worktrees/removed-by-cleanup", cwd: "/repo" },
          { name: "existing", worktreePath: existingWorktree, cwd: existingWorktree },
        ];
        for (const [index, testCase] of cases.entries()) {
          const threadId = yield* createThread({
            command: `command:title:landing:${testCase.name}:create`,
            thread: `thread:title:landing:${testCase.name}`,
            worktreePath: testCase.worktreePath,
          });
          yield* dispatchUserMessage({
            command: `command:title:landing:${testCase.name}:message`,
            threadId,
            text: "Investigate the flaky login test",
          });
          const requestId = yield* armRegeneration({
            command: `command:title:landing:${testCase.name}:1`,
            threadId,
          });

          yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const call = harness.generateThreadTitle.mock.calls[index]?.[0];
          assert.equal(call?.previousTitle, "Seed title");
          assert.equal(call?.cwd, testCase.cwd);
          assert.include(call?.message, "USER:\nInvestigate the flaky login test");
          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, "Fresh title");
          assert.isNotOk(projection.thread.titleRegeneration);
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId,
            status: "renamed",
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ name: "its first message", followUp: true }])(
    "titles a fork with $name from the source history up to the fork point",
    ({ followUp }) =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const { forkThreadId } = yield* forkSeededSource("thread:title:fork");
          const requestId = CommandId.make("command:title:fork:request");
          const messageId = MessageId.make("command:title:fork:request:message");
          if (followUp) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: requestId,
              threadId: forkThreadId,
              messageId,
              text: "Try SQLite instead",
              titleSeed: "Try SQLite instead",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          } else {
            yield* armRegeneration({ command: requestId, threadId: forkThreadId });
          }

          yield* titleRegeneration.execute({
            threadId: forkThreadId,
            requestId,
            kind: followUp ? { type: "initial", messageId } : { type: "regenerate" },
          });

          const call = harness.generateThreadTitle.mock.calls[0]?.[0];
          assert.equal(call?.message, followUp ? "Try SQLite instead" : "");
          assert.equal(call?.forkSource?.title, "Seed title");
          assert.include(call?.forkSource?.history, "Move session storage from Redis to Postgres");
          assert.include(call?.forkSource?.history, "Sessions now persist in the Postgres");
          assert.notInclude(call?.forkSource?.history, "Later work the fork never saw");
          assert.notInclude(call?.forkSource?.history, "Rolled back attempt");
          const fork = yield* threads.getThreadRecords(forkThreadId, []);
          assert.equal(fork.thread.title, "Generated title");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("clears the marker and keeps the title when generation fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail:
                "Codex CLI command failed: OpenAI Codex\nuser\nConversation text\nmodel unavailable\n",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:failure:create",
          thread: "thread:title:failure",
        });
        yield* dispatchUserMessage({
          command: "command:title:failure:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:failure:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: "model unavailable",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("retries an initial title after a transient failure", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "Codex CLI request timed out.",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:timeout:create",
          thread: "thread:title:timeout",
        });
        yield* dispatchUserMessage({
          command: "command:title:timeout:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:timeout", threadId });
        const messageId = MessageId.make("command:title:timeout:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);

        assert.equal(harness.generateThreadTitle.mock.calls.length, 3);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
  describe("early image refinement", () => {
    const screenshot: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make("screenshot"),
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 1_024,
    };

    const refineRequested = (requestId: CommandId) =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        return (yield* outbox.listByCommandId(requestId)).some(
          (effect) =>
            effect.request.type === "thread-title.generate" &&
            effect.request.kind.type === "refine",
        );
      });

    const refineStatus = (requestId: CommandId) =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        return Option.getOrUndefined(yield* outbox.get(`effect:${requestId}:thread-title.generate`))
          ?.status;
      });

    const refineKind = (requestId: CommandId) => ({
      type: "refine" as const,
      messageId: MessageId.make(`${requestId}:message`),
    });

    /** Creates a thread, sends prior text prompts, then a prompt with a screenshot. */
    const sendScreenshotAfter = (input: {
      readonly key: string;
      readonly priorTexts: ReadonlyArray<string>;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly titleRenamed?: boolean;
      readonly createdBy?: "user" | "agent";
    }) =>
      Effect.gen(function* () {
        const threadId = yield* createThread({
          command: `command:refine:${input.key}:create`,
          thread: `thread:refine:${input.key}`,
          ...(input.titleRenamed === undefined ? {} : { titleRenamed: input.titleRenamed }),
          ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
        });
        for (const [index, text] of input.priorTexts.entries()) {
          yield* dispatchUserMessage({
            command: `command:refine:${input.key}:prior:${index}`,
            threadId,
            text,
          });
        }
        const requestId = yield* sendScreenshot(
          threadId,
          `command:refine:${input.key}:screenshot`,
          input.attachments,
        );
        return { threadId, requestId };
      });

    const sendScreenshot = (
      threadId: ThreadId,
      command: string,
      attachments: ReadonlyArray<ChatAttachment> = [screenshot],
    ) =>
      dispatchUserMessage({ command, threadId, text: "Here is what I see", attachments }).pipe(
        Effect.as(CommandId.make(command)),
      );

    it.effect("silently refines the title when user message #2, #3 or #4 carries an image", () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          generateTitle: () => Effect.succeed({ title: "Refined title" }),
          threadTitleInstructions: "Lead with the affected component.",
        });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          for (const priorCount of [1, 2, 3]) {
            const { threadId, requestId } = yield* sendScreenshotAfter({
              key: `message-${priorCount + 1}`,
              priorTexts: Array.from({ length: priorCount }, (_, index) => `Prompt ${index + 1}`),
            });
            assert.isTrue(yield* refineRequested(requestId), `message #${priorCount + 1}`);
            const pending = yield* threads.getThreadProjection(threadId);
            assert.equal(pending.thread.title, "Seed title");
            assert.isNotOk(pending.thread.titleRegeneration);

            yield* titleRegeneration.execute({ threadId, requestId, kind: refineKind(requestId) });

            const call = harness.generateThreadTitle.mock.calls.at(-1)?.[0];
            assert.equal(call?.previousTitle, "Seed title");
            assert.include(call?.message, "USER:\nPrompt 1");
            assert.include(call?.message, "Here is what I see");
            assert.deepEqual(call?.attachments, [screenshot]);
            assert.equal(call?.instructions, "Lead with the affected component.");
            const settled = yield* threads.getThreadProjection(threadId);
            assert.equal(settled.thread.title, "Refined title");
            assert.isFalse(settled.thread.titleRenamed ?? false);
            assert.isNotOk(settled.thread.titleRegeneration);
            assert.isNotOk(settled.thread.lastTitleRegeneration);
          }
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("keeps the triggering screenshot among the attachments sent for titling", () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const files: ReadonlyArray<ChatAttachment> = [1, 2, 3, 4].map((index) => ({
            type: "file",
            id: ChatAttachmentId.make(`log-${index}`),
            name: `log-${index}.txt`,
            mimeType: "text/plain",
            sizeBytes: 10,
          }));
          const { threadId, requestId } = yield* sendScreenshotAfter({
            key: "image-and-files",
            priorTexts: ["Prompt 1"],
            attachments: [screenshot, ...files],
          });

          yield* titleRegeneration.execute({ threadId, requestId, kind: refineKind(requestId) });

          const attachments = harness.generateThreadTitle.mock.calls[0]?.[0]?.attachments ?? [];
          assert.lengthOf(attachments, 4);
          assert.deepEqual(attachments[0], screenshot);
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("skips text-only, late, renamed and agent-created threads", () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          for (const testCase of [
            { key: "text-only", priorTexts: ["Prompt 1"], attachments: [] },
            { key: "first", priorTexts: [] },
            { key: "message-5", priorTexts: ["One", "Two", "Three", "Four"] },
            {
              key: "message-5-past-a-page",
              priorTexts: [
                "One",
                ...Array.from({ length: 8 }, () => "/compact"),
                "Two",
                "Three",
                "Four",
              ],
            },
            { key: "renamed", priorTexts: ["Prompt 1"], titleRenamed: true },
            { key: "agent", priorTexts: ["Prompt 1"], createdBy: "agent" as const },
          ]) {
            const { requestId } = yield* sendScreenshotAfter(testCase);
            assert.isFalse(yield* refineRequested(requestId), testCase.key);
          }
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect(
      "counts only human prompts, skipping maintenance, scheduled runs and approval replies",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness();
          yield* Effect.gen(function* () {
            const { requestId } = yield* sendScreenshotAfter({
              key: "compact",
              priorTexts: ["Prompt 1", ...Array.from({ length: 10 }, () => "/compact"), "Prompt 2"],
            });
            assert.isTrue(yield* refineRequested(requestId));

            const threadId = yield* createThread({
              command: "command:refine:scheduled:create",
              thread: "thread:refine:scheduled",
            });
            yield* dispatchUserMessage({
              command: "command:refine:scheduled:human",
              threadId,
              text: "Prompt 1",
            });
            for (const index of [1, 2, 3, 4]) {
              yield* dispatchUserMessage({
                command: `command:refine:scheduled:run:${index}`,
                threadId,
                text: `Scheduled check ${index}`,
                scheduledTaskId: ScheduledTaskId.make("schedule:daily"),
              });
            }
            const scheduledRequest = yield* sendScreenshot(
              threadId,
              "command:refine:scheduled:screenshot",
            );
            assert.isTrue(yield* refineRequested(scheduledRequest));

            const approvalThreadId = yield* createThread({
              command: "command:refine:approval:create",
              thread: "thread:refine:approval",
            });
            yield* dispatchUserMessage({
              command: "command:refine:approval:human",
              threadId: approvalThreadId,
              text: "Prompt 1",
            });
            for (const index of [1, 2, 3, 4]) {
              yield* dispatchUserMessage({
                command: `command:refine:approval:feedback:${index}`,
                threadId: approvalThreadId,
                text: `Use the other approach ${index}`,
                messageId: MessageId.make(`approval-feedback:request-${index}`),
              });
            }
            const approvalRequest = yield* sendScreenshot(
              approvalThreadId,
              "command:refine:approval:screenshot",
            );
            assert.isTrue(yield* refineRequested(approvalRequest));

            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            assert.deepEqual(yield* projectionStore.getEarlyHumanPromptIds(threadId, 4), [
              MessageId.make("command:refine:scheduled:human:message"),
              MessageId.make("command:refine:scheduled:screenshot:message"),
            ]);
            assert.deepEqual(yield* projectionStore.getEarlyHumanPromptIds(approvalThreadId, 2), [
              MessageId.make("command:refine:approval:human:message"),
              MessageId.make("command:refine:approval:screenshot:message"),
            ]);
          }).pipe(Effect.provide(harness.layer));
        }),
    );

    it.effect("does not refine again when a stored message is redelivered", () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const { threadId, requestId } = yield* sendScreenshotAfter({
            key: "redelivery",
            priorTexts: ["Prompt 1"],
          });
          assert.isTrue(yield* refineRequested(requestId));
          const redelivery = CommandId.make("command:refine:redelivery:again");
          yield* dispatchUserMessage({
            command: redelivery,
            threadId,
            text: "Here is what I see",
            attachments: [screenshot],
            messageId: MessageId.make(`${requestId}:message`),
          });
          assert.isFalse(yield* refineRequested(redelivery));
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("leaves an explicit regeneration in flight to finish with its outcome", () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          generateTitle: () => Effect.succeed({ title: "Regenerated title" }),
        });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const threadId = yield* createThread({
            command: "command:refine:manual-first:create",
            thread: "thread:refine:manual-first",
          });
          yield* dispatchUserMessage({
            command: "command:refine:manual-first:prior",
            threadId,
            text: "Prompt 1",
          });
          const manual = yield* armRegeneration({
            command: "command:refine:manual-first:regenerate",
            threadId,
          });
          const screenshotRequest = yield* sendScreenshot(
            threadId,
            "command:refine:manual-first:screenshot",
          );
          assert.isFalse(yield* refineRequested(screenshotRequest));

          yield* titleRegeneration.execute({
            threadId,
            requestId: manual,
            kind: { type: "regenerate" },
          });
          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, "Regenerated title");
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId: manual,
            status: "renamed",
          });
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("drops a refinement superseded by a rename, regeneration or newer refinement", () =>
      Effect.gen(function* () {
        let nextTitle = "Unused";
        const harness = makeHarness({ generateTitle: () => Effect.succeed({ title: nextTitle }) });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;

          const renamed = yield* sendScreenshotAfter({ key: "renamed", priorTexts: ["Prompt 1"] });
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:refine:renamed:rename"),
            threadId: renamed.threadId,
            title: "Manual title",
          });
          assert.equal(yield* refineStatus(renamed.requestId), "cancelled");
          nextTitle = "Stale refinement";
          yield* titleRegeneration.execute({
            threadId: renamed.threadId,
            requestId: renamed.requestId,
            kind: refineKind(renamed.requestId),
          });
          assert.equal(
            (yield* threads.getThreadProjection(renamed.threadId)).thread.title,
            "Manual title",
          );

          const regenerated = yield* sendScreenshotAfter({
            key: "regenerated",
            priorTexts: ["Prompt 1"],
          });
          const manual = yield* armRegeneration({
            command: "command:refine:regenerated:regenerate",
            threadId: regenerated.threadId,
          });
          assert.equal(yield* refineStatus(regenerated.requestId), "cancelled");
          nextTitle = "Regenerated title";
          yield* titleRegeneration.execute({
            threadId: regenerated.threadId,
            requestId: manual,
            kind: { type: "regenerate" },
          });
          nextTitle = "Stale refinement";
          yield* titleRegeneration.execute({
            threadId: regenerated.threadId,
            requestId: regenerated.requestId,
            kind: refineKind(regenerated.requestId),
          });
          assert.equal(
            (yield* threads.getThreadProjection(regenerated.threadId)).thread.title,
            "Regenerated title",
          );

          const older = yield* sendScreenshotAfter({ key: "race", priorTexts: ["Prompt 1"] });
          const newer = yield* sendScreenshot(older.threadId, "command:refine:race:newer");
          assert.isTrue(yield* refineRequested(newer));
          assert.equal(yield* refineStatus(older.requestId), "cancelled");
          assert.equal(yield* refineStatus(newer), "pending");
          nextTitle = "Newer refinement";
          yield* titleRegeneration.execute({
            threadId: older.threadId,
            requestId: newer,
            kind: refineKind(newer),
          });
          nextTitle = "Older refinement";
          yield* titleRegeneration.execute({
            threadId: older.threadId,
            requestId: older.requestId,
            kind: refineKind(older.requestId),
          });
          assert.equal(
            (yield* threads.getThreadProjection(older.threadId)).thread.title,
            "Newer refinement",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    );
  });
});
