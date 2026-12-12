import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  SwitchWriterId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as SwitchFence from "./SwitchFence.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer,
      SwitchFence.layer.pipe(Layer.provide(ProjectionStore.layer)),
      EffectOutbox.layer,
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Source",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
}

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const source = makeThread(sourceId, now);
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

const planSwitch = Effect.fn("EventSink.test.planSwitch")(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const fence = yield* SwitchFence.SwitchFence;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:transaction");
  const thread = makeThread(threadId, now);
  yield* sink.write({
    events: [
      {
        id: EventId.make("switch-source"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  for (const writerId of SwitchWriterId.literals)
    yield* fence.recordAck({ writerId, generation: 0 });
  const target = { ...thread.modelSelection, model: "new-model" };
  const request = {
    requestId: "transaction",
    threadId,
    expected: thread.modelSelection,
    generation: 0,
    target,
  };
  const commandId = CommandId.make("switch:transaction");
  const planned = {
    commandId,
    threadId,
    commandType: "thread.switch.fenced",
    acceptedAt: now,
    switchFence: { request, probeBackgroundWork: () => Effect.succeed(false) },
    events: [
      {
        id: EventId.make("transaction:switched"),
        type: "thread.provider-switched" as const,
        threadId,
        occurredAt: now,
        payload: { ...thread, modelSelection: target },
      },
    ],
    effects: [
      {
        id: "effect:switch:transaction:detach",
        commandId,
        threadId,
        request: {
          type: "provider-session.detach" as const,
          providerSessionId: ProviderSessionId.make("old-session"),
        },
      },
    ],
  };
  return { sink, fence, now, thread, planned, request };
});

it.effect.each(["request_pending", "generation_mismatch"] as const)(
  "I8: the commit rejects $reason introduced after planning",
  (reason) =>
    Effect.gen(function* () {
      const { sink, fence, now, planned, request, thread } = yield* planSwitch();
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      if (reason === "request_pending") {
        yield* sink.write({
          events: [
            {
              id: EventId.make("pending-before-commit"),
              type: "runtime-request.updated",
              threadId: thread.id,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make("request:before-commit"),
                nodeId: NodeId.make("node:before-commit"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
      } else {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TRIGGER advance_before_switch_guard
          AFTER INSERT ON orchestration_command_receipts
          WHEN NEW.command_id = 'switch:transaction'
          BEGIN UPDATE orchestration_switch_fence SET generation = 1 WHERE id = 1; END
        `;
      }
      const sequence = yield* sink.latestSequence({ threadId: thread.id });
      const result = yield* sink.commitCommand(planned);
      assert.isFalse(result.committed);
      assert.equal(result.receipt.status, "rejected");
      assert.include(yield* fence.lookup(request), { state: "rejected", reason });
      assert.deepEqual(yield* projections.getThread(thread.id), thread);
      assert.deepEqual(yield* outbox.listByCommandId(planned.commandId), []);
      assert.equal(yield* sink.latestSequence({ threadId: thread.id }), sequence);
    }).pipe(Effect.provide(layer)),
);

it.effect("I9: the receipt, projection and outbox commit together or roll back together", () =>
  Effect.gen(function* () {
    const { sink, fence, planned, request, thread } = yield* planSwitch();
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sequence = yield* sink.latestSequence({ threadId: thread.id });
    yield* sql`
      CREATE TRIGGER abort_switch_receipt BEFORE INSERT ON orchestration_switch_receipts
      BEGIN SELECT RAISE(ABORT, 'switch commit failed'); END
    `;
    yield* sink.commitCommand(planned).pipe(Effect.flip);
    assert.deepEqual(yield* fence.lookup(request), {
      state: "unknown",
      requestId: request.requestId,
    });
    assert.deepEqual(yield* projections.getThread(thread.id), thread);
    assert.deepEqual(yield* outbox.listByCommandId(planned.commandId), []);
    assert.equal(yield* sink.latestSequence({ threadId: thread.id }), sequence);
    yield* sql`DROP TRIGGER abort_switch_receipt`;

    const committed = yield* sink.commitCommand(planned);
    assert.isTrue(committed.committed);
    assert.equal(committed.receipt.status, "accepted");
    assert.lengthOf(committed.storedEvents, 1);
    const receipt = yield* fence.lookup(request);
    assert.include(receipt, { state: "applied", sequence: committed.receipt.resultSequence });
    assert.deepPropertyVal(receipt, "selection", request.target);
    assert.deepPropertyVal(receipt, "previous", thread.modelSelection);
    assert.deepEqual((yield* projections.getThread(thread.id)).modelSelection, request.target);
    assert.deepEqual(
      (yield* outbox.listByCommandId(planned.commandId)).map(({ request }) => request),
      [planned.effects[0]!.request],
    );
  }).pipe(Effect.provide(layer)),
);
