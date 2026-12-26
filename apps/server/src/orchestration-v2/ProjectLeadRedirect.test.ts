import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import { HumanMessageEnvironment } from "./UserInputProvenance.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("The test inspects work before provider execution"),
} as ProviderAdapter.ProviderAdapter["Service"];
const database = SqlitePersistence.layerMemory;
const layer = Layer.merge(
  ProjectStore.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "project-lead-redirect" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);
const makeLayerCleanup = (
  beforeRemove: (path: string) => Effect.Effect<void> = () => Effect.void,
) =>
  layer.pipe(
    Layer.provide(
      ResourceCleanupService.layer.pipe(
        Layer.provide(
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (fs) => ({
              ...fs,
              remove: (path, options) =>
                beforeRemove(path).pipe(Effect.andThen(fs.remove(path, options))),
            })),
          ),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(PreviewManager.PreviewManager)({ close: () => Effect.void }),
            Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
            Layer.mock(DeviceService.DeviceService)({
              sessionsForThread: () => Effect.succeed([]),
            }),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              deleteForThread: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.effect(
        ServerConfig.ServerConfig,
        ProviderReplayHarness.makeReplayServerConfig("redirect-attachment-cleanup"),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

const layerCleanup = makeLayerCleanup();

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");
const leadId = ThreadId.make("lead");
const workerId = ThreadId.make("worker");
const leadTitle = "Planning lead";
const modelSelection = { instanceId, model: "gpt-5" };
const now = "2026-12-02T18:00:00.000Z";
const uploadId = ChatAttachmentId.make("worker-11111111-1111-4111-8111-111111111111-txt");

type Send = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

const setup = Effect.fn("ProjectLeadRedirectTest.setup")(function* (
  options: {
    readonly lead?: boolean;
    readonly parentEnvironmentId?: EnvironmentId;
    readonly workerDelegated?: boolean;
    readonly scheduleHolder?: boolean;
  } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const meta = {
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
  } as const;
  yield* projects.apply({
    ...meta,
    eventId: EventId.make("project-created"),
    sequence: 1,
    type: "project.created",
    payload: {
      projectId,
      title: projectId,
      workspaceRoot: "/project",
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
  for (const threadId of [leadId, workerId]) {
    const delegated = threadId === workerId && options.workerDelegated !== false;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: threadId === leadId ? leadTitle : threadId,
      modelSelection,
      branch: null,
      worktreePath: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: delegated ? "agent" : "user",
      creationSource: delegated ? "mcp" : "web",
      ...(delegated
        ? {
            linkOrigin: { sessionId: "parent-session", label: "Lead" },
            delegatedFrom: {
              environmentId: options.parentEnvironmentId ?? environmentId,
              threadId: leadId,
              title: "Lead",
            },
          }
        : {}),
    });
  }
  const setLead = (nextLeadId: ThreadId | null) =>
    projects.apply({
      ...meta,
      eventId: EventId.make(`lead:${nextLeadId}`),
      sequence: nextLeadId === null ? 3 : 2,
      type: "project.meta-updated",
      payload: {
        projectId,
        leadThreadId: nextLeadId,
        ...(options.scheduleHolder ? { scheduleHolderThreadId: workerId } : {}),
        updatedAt: now,
      },
    });
  if (options.lead !== false) yield* setLead(leadId);

  const message = (id: string, overrides: Partial<Send> = {}): Send => ({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${id}`),
    threadId: workerId,
    messageId: MessageId.make(id),
    text: "Use the attached notes.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  });
  const send = (command: Send) =>
    orchestrator
      .dispatch(command)
      .pipe(Effect.provideService(HumanMessageEnvironment, environmentId));
  const records = (threadId: ThreadId) =>
    orchestrator.getThreadRecords(threadId, ["messages", "runs"]);

  return { message, send, records, setLead, orchestrator };
});

const setupAttachmentCleanup = Effect.fn("ProjectLeadRedirectTest.setupAttachmentCleanup")(
  function* () {
    const fixture = yield* setup();
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const attachment = {
      id: uploadId,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      type: "file",
    } as const;
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (path === null) return yield* Effect.die("Missing test attachment path");
    yield* fileSystem.writeFileString(path, "lead notes");

    const deleteThread = (threadId: ThreadId) =>
      fixture.orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`delete:${threadId}`),
        threadId,
      });
    const sendRedirect = Effect.gen(function* () {
      yield* fixture.send(fixture.message("with-file", { attachments: [attachment] }));
      const queued = (yield* fixture.records(leadId)).runs.find((run) => run.status === "queued");
      assert.isDefined(queued);
      return queued;
    });
    const dropForwardedAttachment = (runId: RunId) =>
      fixture.orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("drop-forwarded-attachment"),
        threadId: leadId,
        runId,
        text: "Proceed without the attachment.",
        attachments: [],
      });
    return {
      ...fixture,
      attachment,
      deleteThread,
      sendRedirect,
      dropForwardedAttachment,
      drain: worker.drain(),
      readFile: fileSystem.readFileString(path),
      fileExists: fileSystem.exists(path),
    };
  },
);

describe("project lead message routing", () => {
  it.effect("queues a human message on the busy lead and records it on its worker once", () =>
    Effect.gen(function* () {
      const { message, send, records, setLead } = yield* setup();
      yield* send(message("lead-is-busy", { threadId: leadId }));

      const attachments = [
        {
          id: ChatAttachmentId.make("worker-11111111-1111-4111-8111-111111111111"),
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 10,
          type: "file",
        },
      ] as const;
      const original = message("original", { attachments });
      const retry = { ...original, commandId: CommandId.make("send:retry") };
      const results = yield* Effect.all([send(original), send(retry)], { concurrency: 2 });
      assert.equal(results.filter((result) => result.replayed).length, 1);
      const accepted = results[0].replayed ? retry : original;
      yield* setLead(null);
      const receipt = yield* send(accepted);
      assert.isTrue(receipt.replayed);
      assert.isNotEmpty(receipt.storedEvents);
      assert.isTrue(
        (yield* send(message("original", { commandId: CommandId.make("send:after-clear") })))
          .replayed,
      );

      const lead = yield* records(leadId);
      assert.deepEqual(
        lead.runs.map((run) => run.status),
        ["starting", "queued"],
      );
      const forwarded = lead.messages.find((item) => item.id === lead.runs[1]?.userMessageId);
      assert.equal(forwarded?.role, "user");
      assert.include(forwarded?.text, "/threads/environment/worker");
      assert.include(forwarded?.text, "message ID: original");
      assert.include(forwarded?.text, original.text);
      assert.deepEqual(forwarded?.attachments, attachments);

      const worker = yield* records(workerId);
      assert.isEmpty(worker.runs);
      assert.lengthOf(worker.messages, 1);
      assert.equal(worker.messages[0]?.role, "user");
      assert.equal(worker.messages[0]?.id, original.messageId);
      assert.deepEqual(worker.messages[0]?.attachments, attachments);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("redirects from a settled worker but lets a direct message reopen it", () =>
    Effect.gen(function* () {
      const { message, send, records, orchestrator } = yield* setup();
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-worker"),
        threadId: workerId,
      });

      yield* send(message("from-settled-worker"));
      const settled = yield* records(workerId);
      assert.equal(settled.thread.settledOverride, "settled");
      assert.isEmpty(settled.runs);
      const lead = yield* records(leadId);
      assert.lengthOf(lead.runs, 1);
      assert.include(lead.messages[0]?.text, "message ID: from-settled-worker");

      yield* send(message("direct-to-settled-worker", { text: "!direct Keep working here." }));
      const reopened = yield* records(workerId);
      assert.notEqual(reopened.thread.settledOverride, "settled");
      assert.deepEqual(
        reopened.runs.map((run) => run.userMessageId),
        ["direct-to-settled-worker"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["delete worker", "delete lead", "edit lead queue"] as const)(
    "keeps a redirected upload until its last reference is removed when we %s first",
    (first) =>
      Effect.gen(function* () {
        const fixture = yield* setupAttachmentCleanup();
        yield* fixture.send(
          fixture.message("lead-is-busy", {
            threadId: leadId,
            dispatchMode: { type: "defer_start" },
          }),
        );
        const queued = yield* fixture.sendRedirect;
        yield* first === "edit lead queue"
          ? fixture.dropForwardedAttachment(queued.id)
          : fixture.deleteThread(first === "delete worker" ? workerId : leadId);
        yield* fixture.drain;
        assert.equal(yield* fixture.readFile, "lead notes");
        yield* fixture.deleteThread(first === "delete worker" ? leadId : workerId);
        yield* fixture.drain;
        assert.isFalse(yield* fixture.fileExists);
      }).pipe(Effect.provide(layerCleanup)),
  );

  it.effect("keeps a redirected upload referenced by another lead message after a queue edit", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttachmentCleanup();
      yield* fixture.send(
        fixture.message("lead-is-busy", {
          threadId: leadId,
          dispatchMode: { type: "defer_start" },
          attachments: [fixture.attachment],
        }),
      );
      const queued = yield* fixture.sendRedirect;
      yield* fixture.dropForwardedAttachment(queued.id);
      yield* fixture.drain;
      yield* fixture.deleteThread(workerId);
      yield* fixture.drain;
      assert.equal(yield* fixture.readFile, "lead notes");
      yield* fixture.deleteThread(leadId);
      yield* fixture.drain;
      assert.isFalse(yield* fixture.fileExists);
    }).pipe(Effect.provide(layerCleanup)),
  );

  it.effect("refuses a send reusing a redirected upload while cleanup is unlinking it", () =>
    Effect.gen(function* () {
      const beforeUnlink = yield* Deferred.make<void>();
      const unlink = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const fixture = yield* setupAttachmentCleanup();
        yield* fixture.send(
          fixture.message("lead-is-busy", {
            threadId: leadId,
            dispatchMode: { type: "defer_start" },
          }),
        );
        const queued = yield* fixture.sendRedirect;
        yield* fixture.dropForwardedAttachment(queued.id);
        yield* fixture.drain;
        yield* fixture.deleteThread(workerId);
        const cleanup = yield* fixture.drain.pipe(Effect.forkChild);
        yield* Deferred.await(beforeUnlink);
        assert.isTrue(yield* fixture.fileExists);
        const reuse = (id: string) =>
          fixture.send(
            fixture.message(id, { threadId: leadId, attachments: [fixture.attachment] }),
          );
        const duringCleanup = yield* reuse("reuse-during-cleanup").pipe(Effect.result);
        yield* Deferred.succeed(unlink, undefined);
        yield* Fiber.join(cleanup);
        assert.isFalse(yield* fixture.fileExists);
        assert.isTrue(
          Result.isFailure(duringCleanup),
          "a send committed before the file was unlinked",
        );
        const afterCleanup = yield* reuse("reuse-after-cleanup").pipe(Effect.result);
        for (const result of [duringCleanup, afterCleanup]) {
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) {
            assert.instanceOf(
              result.failure,
              Orchestrator.OrchestratorCommandPreviouslyRejectedError,
            );
            assert.include(result.failure.message, "An attachment is no longer available.");
          }
        }
        assert.isFalse(
          (yield* fixture.records(leadId)).messages.some((message) =>
            message.attachments.some((attachment) => attachment.id === fixture.attachment.id),
          ),
        );
      }).pipe(
        Effect.provide(
          makeLayerCleanup((path) =>
            path.endsWith(`/${uploadId}.txt`)
              ? Deferred.succeed(beforeUnlink, undefined).pipe(
                  Effect.andThen(Deferred.await(unlink)),
                )
              : Effect.void,
          ),
        ),
      );
    }),
  );

  it.effect(
    "keeps a redirected upload shown in a live fork after the lead and worker are deleted",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttachmentCleanup();
        const eventSink = yield* EventSink.EventSinkV2;
        yield* fixture.send(
          fixture.message("earlier-lead-message", {
            threadId: leadId,
            dispatchMode: { type: "defer_start" },
            attachments: [fixture.attachment],
          }),
        );
        const [source] = (yield* fixture.records(leadId)).runs;
        assert.isDefined(source);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("complete-fork-source"),
              type: "run.updated",
              threadId: leadId,
              runId: source.id,
              occurredAt: source.requestedAt,
              payload: { ...source, status: "completed", completedAt: source.requestedAt },
            },
          ],
        });
        const forkId = ThreadId.make("lead-fork");
        yield* fixture.orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("create-lead-fork"),
          sourceThreadId: leadId,
          targetThreadId: forkId,
          sourcePoint: { type: "run", runId: source.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* fixture.send(
          fixture.message("lead-is-busy", {
            threadId: leadId,
            dispatchMode: { type: "defer_start" },
          }),
        );
        yield* fixture.sendRedirect;
        yield* fixture.deleteThread(leadId);
        yield* fixture.drain;
        assert.equal(yield* fixture.readFile, "lead notes");
        yield* fixture.deleteThread(workerId);
        yield* fixture.drain;
        assert.equal(yield* fixture.readFile, "lead notes");
        yield* fixture.deleteThread(forkId);
        yield* fixture.drain;
        assert.isFalse(yield* fixture.fileExists);
      }).pipe(Effect.provide(layerCleanup)),
  );

  it.effect.each([
    [IDLE_COMPACTION_TEXT, "web"],
    ["/logout", "web"],
    ["/goal Work on this thread", "web"],
    ["  /context all", "mobile"],
    ["/plugin:command.v2", "web"],
  ] as const)("runs %s on the worker when sent from %s", ([text, creationSource]) =>
    Effect.gen(function* () {
      const { message, send, records } = yield* setup();
      yield* send(message("native-command", { text, creationSource }));
      const worker = yield* records(workerId);
      assert.deepEqual(
        worker.runs.map((run) => run.userMessageId),
        ["native-command"],
      );
      assert.equal(worker.messages[0]?.text, text);
      assert.isEmpty((yield* records(leadId)).messages);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a resumed run and subsequent queue edits on the worker", () =>
    Effect.gen(function* () {
      const { message, send, records, orchestrator } = yield* setup();
      yield* send(message("start-worker", { text: "!direct Start on this worker." }));
      const source = (yield* records(workerId)).runs[0];
      if (source === undefined) return yield* Effect.die("Missing worker run");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-worker"),
        threadId: workerId,
      });
      yield* send(message("resume-worker", { manualContinuationOfRunId: source.id }));
      const resumed = (yield* records(workerId)).runs[1];
      assert.equal(resumed?.manualContinuationOfRunId, source.id);

      const queued = message("queued-worker", {
        text: "!direct Keep this on the worker.",
        dispatchMode: { type: "queue_after_active" },
      });
      yield* send(queued);
      const run = (yield* records(workerId)).runs.find(
        (run) => run.userMessageId === queued.messageId,
      );
      if (run === undefined) return yield* Effect.die("Missing queued worker run");
      yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-worker"),
          threadId: workerId,
          runId: run.id,
          text: "Edited without the direct prefix.",
        })
        .pipe(Effect.provideService(HumanMessageEnvironment, environmentId));
      assert.equal(
        (yield* records(workerId)).messages.find((item) => item.id === queued.messageId)?.text,
        "Edited without the direct prefix.",
      );
      assert.isEmpty((yield* records(leadId)).messages);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["web", "mobile"] as const)(
    "acknowledges the original %s message and shows the lead notice in replay and history",
    (creationSource) =>
      Effect.gen(function* () {
        const { message, send, orchestrator } = yield* setup();
        const original = message("acknowledged", { creationSource });
        yield* send(original);
        const replay = yield* send(original);
        assert.isTrue(replay.replayed);
        const replayedItems = replay.storedEvents.flatMap(({ event }) =>
          event.threadId === workerId && event.type === "turn-item.updated" ? [event.payload] : [],
        );
        assert.deepEqual(
          replayedItems.map((item) =>
            item.type === "user_message" ? [item.type, item.messageId, item.status] : [item.type],
          ),
          [["user_message", original.messageId, "completed"], ["system_notice"]],
        );
        const { projection } = yield* orchestrator.getThreadSnapshotWindow(workerId, {
          rowLimit: 10,
          userTurnLimit: 5,
          deferWork: true,
        });
        assert.deepEqual(
          projection.visibleTurnItems.map(({ item }) => item),
          replayedItems,
        );
        const page = yield* orchestrator.getTimelinePage(workerId, { limit: 10, view: "activity" });
        assert.deepEqual(
          page.items.map(({ item }) => item),
          replayedItems,
        );
        const notice = page.items[1]?.item;
        assert.equal(
          notice?.type === "system_notice" ? notice.message : null,
          `Message sent to ${leadTitle}.`,
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("deduplicates a worker send retried after lead activation", () =>
    Effect.gen(function* () {
      const { message, send, records, setLead } = yield* setup({ lead: false });
      const original = message("sent-before-lead");
      yield* send(original);
      yield* setLead(leadId);
      const replay = yield* send({ ...original, commandId: CommandId.make("retry-after-lead") });
      assert.isTrue(replay.replayed);
      assert.deepEqual(
        (yield* records(workerId)).runs.map((run) => run.userMessageId),
        [original.messageId],
      );
      assert.isEmpty((yield* records(leadId)).runs);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("redirects a locally delegated child by its parent lineage", () =>
    Effect.gen(function* () {
      const { message, send, records, orchestrator } = yield* setup();
      yield* send(message("lead-start", { threadId: leadId }));
      const parent = (yield* records(leadId)).runs[0];
      assert.isDefined(parent);
      if (parent?.rootNodeId == null) return yield* Effect.die("Lead has no root node");
      const delegated = yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-child"),
        parentThreadId: leadId,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId,
        createdBy: "agent",
        creationSource: "mcp",
        task: "Investigate the problem",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const child = delegated.storedEvents.find(({ event }) => event.type === "thread.created");
      if (child === undefined) return yield* Effect.die("Delegation did not create a child");
      yield* send(message("child-message", { threadId: child.event.threadId }));

      const lead = yield* records(leadId);
      assert.isTrue(lead.messages.some((item) => item.text.includes("message ID: child-message")));
      const worker = yield* records(child.event.threadId);
      assert.lengthOf(worker.runs, 1);
      assert.isTrue(
        worker.messages.some(
          (item) => item.role === "user" && item.id === "child-message" && item.runId === null,
        ),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["thread.archive", "thread.settle"] as const)(
    "passes the send through after %s on the lead",
    (type) =>
      Effect.gen(function* () {
        const { message, send, records, orchestrator } = yield* setup();
        yield* orchestrator.dispatch({
          type,
          commandId: CommandId.make("close-lead"),
          threadId: leadId,
        });
        yield* send(message("original"));
        assert.deepEqual(
          (yield* records(workerId)).messages.map((item) => item.id),
          ["original"],
        );
        assert.isEmpty((yield* records(leadId)).messages);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("redirects ordinary prompts while preserving the direct prefix boundary", () =>
    Effect.gen(function* () {
      const { message, send, records } = yield* setup();
      yield* send(message("direct", { text: "!direct\nProceed here." }));
      yield* send(message("not-direct", { text: "!directly" }));
      yield* send(message("file-path", { text: "/src/example.ts needs a fix." }));
      const worker = yield* records(workerId);
      assert.isTrue(worker.messages.some((item) => item.text === "!direct\nProceed here."));
      const lead = yield* records(leadId);
      assert.lengthOf(lead.messages, 2);
      assert.isTrue(lead.messages.some((item) => item.text.includes("message ID: not-direct")));
      assert.isTrue(lead.messages.some((item) => item.text.includes("message ID: file-path")));
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["no project lead", { lead: false }],
    ["a user-owned thread", { workerDelegated: false }],
    [
      "a worker with a parent in another environment",
      { parentEnvironmentId: EnvironmentId.make("other") },
    ],
    ["the schedule holder", { scheduleHolder: true }],
  ] as const)("leaves %s on its intended thread", ([, options]) =>
    Effect.gen(function* () {
      const { message, send, records } = yield* setup(options);
      yield* send(message("original"));
      assert.deepEqual(
        (yield* records(workerId)).messages.map((item) => item.id),
        ["original"],
      );
      assert.isEmpty((yield* records(leadId)).messages);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps agent and scheduled sends on the worker", () =>
    Effect.gen(function* () {
      const { message, send, records, orchestrator } = yield* setup();
      yield* send(message("agent", { createdBy: "agent", creationSource: "mcp" }));
      yield* send(message("scheduled", { scheduledTaskId: ScheduledTaskId.make("schedule") }));
      yield* orchestrator.dispatch(message("without-human-provenance"));
      assert.sameMembers(
        (yield* records(workerId)).messages.map((item) => item.id),
        ["agent", "scheduled", "without-human-provenance"],
      );
      assert.isEmpty((yield* records(leadId)).messages);
    }).pipe(Effect.provide(layer)),
  );
});
