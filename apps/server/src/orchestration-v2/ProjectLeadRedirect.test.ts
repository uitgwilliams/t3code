import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { HumanMessageEnvironment } from "./UserInputProvenance.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("The test inspects work before provider execution"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const layer = Layer.merge(
  ProjectStore.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "project-lead-redirect" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");
const leadId = ThreadId.make("lead");
const workerId = ThreadId.make("worker");
const modelSelection = { instanceId, model: "gpt-5" };
const now = "2026-12-02T18:00:00.000Z";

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
      title: threadId,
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
      assert.equal(worker.messages[0]?.role, "system");
      assert.include(worker.messages[0]?.text, "was forwarded");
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
          (item) => item.role === "system" && item.text.includes("child-message"),
        ),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("passes the send through when the lead has been archived", () =>
    Effect.gen(function* () {
      const { message, send, records, orchestrator } = yield* setup();
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-lead"),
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

  it.effect("passes the direct prefix through and preserves the token boundary", () =>
    Effect.gen(function* () {
      const { message, send, records } = yield* setup();
      yield* send(message("direct", { text: "!direct\nProceed here." }));
      yield* send(message("not-direct", { text: "!directly" }));
      const worker = yield* records(workerId);
      assert.isTrue(worker.messages.some((item) => item.text === "!direct\nProceed here."));
      const lead = yield* records(leadId);
      assert.lengthOf(lead.messages, 1);
      assert.include(lead.messages[0]?.text, "message ID: not-direct");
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
