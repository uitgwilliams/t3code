import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { historicalMessage, limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import type * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { expireOldToolOutput } from "./StepRetentionExpiry.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
  makeProviderThread,
  makeRun,
  makeTurnItem,
  makeThread as makeFixtureThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Turn item compaction",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function threadCreated(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  return {
    id: EventId.make("event:turn-item-compaction:thread"),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId,
    occurredAt: now,
    payload: thread,
  } satisfies OrchestrationV2DomainEvent;
}

const itemSpecs = [
  { key: "command", type: "command_execution", ordinal: 10 },
  { key: "reasoning", type: "reasoning", ordinal: 20 },
  { key: "todo", type: "todo_list", ordinal: 30 },
  { key: "commanded", type: "command_execution", ordinal: 40 },
] as const;

function itemEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  spec: (typeof itemSpecs)[number],
  revision: number,
  eventId = `event:turn-item-compaction:${spec.key}:${revision}`,
): OrchestrationV2DomainEvent {
  const id = TurnItemId.make(`turn-item:compaction:${spec.key}`);
  const growing = `${spec.key}:${revision}:` + "x".repeat((revision + 1) * 192);
  const completed = revision === 69;
  const base = {
    id,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: spec.ordinal,
    status: completed ? ("completed" as const) : ("running" as const),
    title: spec.key,
    startedAt: now,
    completedAt: completed ? now : null,
    updatedAt: now,
  };
  let payload: OrchestrationV2TurnItem;
  switch (spec.type) {
    case "command_execution":
      payload = {
        ...base,
        type: "command_execution",
        input: `run ${spec.key}`,
        output: growing,
      };
      break;
    case "reasoning":
      payload = { ...base, type: "reasoning", text: growing, streaming: !completed };
      break;
    case "todo_list":
      payload = {
        ...base,
        type: "todo_list",
        planId: PlanId.make("plan:turn-item-compaction"),
        steps: [{ id: "step", text: growing, status: completed ? "completed" : "running" }],
        explanation: growing,
      };
      break;
  }
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  };
}

function subagentEvents(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
  eventSuffix = String(revision),
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const id = NodeId.make("subagent:turn-item-compaction");
  const prompt = revision === 0 ? "Review prompt A. ".repeat(40) : "Review prompt B. ".repeat(40);
  const progress = `Review progress ${revision}`;
  return [
    {
      id: EventId.make(`event:turn-item-compaction:subagent:${eventSuffix}`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:turn-item-compaction-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: {
          driver: providerDriver,
          nativeId: "compaction-review",
          strength: "strong",
        },
        prompt,
        progress,
        title: "Review",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
    {
      id: EventId.make(`event:turn-item-compaction:subagent-item:${eventSuffix}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:compaction:subagent"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 50,
        status: "running",
        title: "Review",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: id,
        origin: "provider_native",
        driver: providerDriver,
        providerInstanceId,
        childThreadId: null,
        prompt,
        progress,
        result: null,
      },
    },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
}

const insertRunningRunUpdate = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        'event:prune:run-running', 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', '2026-11-01T00:00:00.000Z', 'server', '{"status":"running"}', '{}', 2
      ) RETURNING sequence
    `,
  );

const remainingEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

it.effect.each([false, true])(
  "prunes events the projections cover once the retained day has passed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      for (const revision of [0, 1, 2]) {
        yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], revision)] });
      }
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      yield* insertRunningRunUpdate(threadId);
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[1], 0)] });

      // The first pass only marks the head; nothing is a day old yet.
      assert.equal((yield* prune()).deletedEventCount, 0);
      const markedThrough = yield* eventStore.latestSequence();

      // Repeating prompt A borrows it from the anchors written before the mark.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 3)] });
      const highWater = yield* eventStore.latestSequence();
      const projection = yield* projections.getThreadProjection(threadId);

      yield* TestClock.adjust("23 hours");
      assert.equal((yield* prune()).deletedEventCount, 0);
      yield* TestClock.adjust("1 hour");
      assert.equal((yield* prune()).deletedEventCount, 4);

      assert.deepEqual(yield* remainingEventIds(threadId), [
        "event:turn-item-compaction:thread",
        "event:turn-item-compaction:subagent:0",
        "event:turn-item-compaction:subagent-item:0",
        "event:prune:run-running",
        "event:turn-item-compaction:subagent:repeat",
        "event:turn-item-compaction:subagent-item:repeat",
        "event:turn-item-compaction:command:3",
      ]);
      assert.equal(yield* events.prunedThroughSequence, markedThrough);
      assert.equal(yield* eventStore.latestSequence(), highWater);
      assert.equal(yield* eventStore.latestSequence({ threadId }), highWater);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), projection);
      const repeated = yield* eventStore
        .read({ threadId, eventType: "subagent.updated", afterSequence: markedThrough })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        Array.from(repeated, (stored) =>
          stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
        ),
        ["Review prompt A. ".repeat(40)],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { offline: false, otherStreams: 0 },
  { offline: true, otherStreams: 0 },
  // Online cleanup reads stream heads a page at a time, newest stream key first.
  { offline: false, otherStreams: 600 },
])(
  "keeps the anchor a retained stream head borrows from (offline=$offline, other streams=$otherStreams)",
  ({ offline, otherStreams }) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-head");
      // Half sort above the thread kind and half above this stream, so the walk crosses both.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${otherStreams})
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        SELECT
          'event:other-stream:' || i, CASE WHEN i % 2 = 0 THEN 'zz-other' ELSE 'thread' END,
          'thread:zz-other-' || i, 1, 'message.updated', ${DateTime.formatIso(now)}, 'server',
          '{}', '{}', 2
        FROM n
        WHERE ${otherStreams} > 0
      `;
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      // The stream's newest row borrows prompt A, so it is kept below the boundary.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* prune();
      yield* TestClock.adjust("1 day");
      assert.isAbove((yield* prune()).deletedEventCount, 0);

      assert.include(
        yield* remainingEventIds(threadId),
        "event:turn-item-compaction:subagent-item:0",
      );
      const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      const head = Array.from(stored).at(-1)?.event;
      assert.deepEqual(
        head?.type === "turn-item.updated" && head.payload.type === "subagent"
          ? head.payload.prompt
          : null,
        "Review prompt A. ".repeat(40),
      );
    }).pipe(Effect.provide(layerTest)),
);

function messageUpdated(threadId: ThreadId, now: DateTime.Utc, text: string) {
  return {
    id: EventId.make(`event:purge:${threadId}:message`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make(`message:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  } satisfies OrchestrationV2DomainEvent;
}

const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    Effect.gen(function* () {
      yield* sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make(`event:purge:${thread.id}`) }],
      });
      yield* sink.write({ events: [messageUpdated(thread.id, now, `secret in ${thread.id}`)] });
      yield* sink.write({
        events: [itemEvent(thread.id, now, itemSpecs[0], 0, `event:purge:${thread.id}:item`)],
      });
    }),
  );

const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:purge:${thread.id}:deleted`),
          type: "thread.deleted",
          threadId: thread.id,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    }),
  );

const contentRowCount = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES, (table) =>
      sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

const searchMatches = (text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${`"${text}"`}
    `,
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

const ingest = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) => sink.write({ events }));

const pruneSteps = Effect.flatMap(ProjectionMaintenance.ProjectionMaintenanceV2, (maintenance) =>
  maintenance.pruneSteps(),
);

const itemIds = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThreadProjection(threadId),
  ).pipe(Effect.map((projection) => projection.turnItems.map((item) => String(item.id))));

it.effect("previews old successful deferred output across pages while keeping protected rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projectId = ProjectId.make("ordinary-project");
    const old = DateTime.formatIso(yield* DateTime.now);
    const now = DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 31 }));
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id)
      VALUES (${projectId}, 'Ordinary', '/project', '[]', ${old}, ${old}, 'pm')
    `;
    yield* sql`INSERT INTO g3_desk_retired_threads (environment_id, thread_id) VALUES ('old-env', 'desk')`;
    yield* sql`
      WITH ids(id) AS (VALUES ('old'), ('pm'), ('desk'), ('pinned'), ('fork-source'), ('middle-fork'), ('fork'), ('active'), ('recent'))
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, archived_at, deleted_at, payload_json
      )
      SELECT id, ${projectId}, id, 'codex', 'full-access', 'default', ${old}, ${old},
        CASE WHEN id = 'recent' THEN ${now} END,
        CASE WHEN id = 'middle-fork' THEN ${old} END,
        json_object('lineage', json_object('rootThreadId', id), 'settledAt', ${old},
          'pinnedAt', CASE WHEN id = 'pinned' THEN ${old} END,
          'forkedFrom', CASE id WHEN 'fork' THEN json_object('type','run','threadId','middle-fork')
            WHEN 'middle-fork' THEN json_object('type','run','threadId','fork-source') END,
          'settledOverride', CASE WHEN id = 'active' THEN 'active' END)
      FROM ids
    `;
    yield* sql`
      WITH RECURSIVE numbers(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 133),
      items AS (
        SELECT thread_id, n, thread_id || ':' || n AS id,
          CASE WHEN n = 130 THEN 'dynamic_tool' ELSE 'command_execution' END AS type
        FROM orchestration_v2_projection_threads CROSS JOIN numbers
        WHERE thread_id = 'old' OR n = 1
      )
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
      )
      SELECT id, thread_id, CASE WHEN n = 132 THEN 'old:2' END, n, type, 'completed', ${old},
        CASE WHEN n = 127 THEN '{' ELSE json_object(
          'type', type, 'status', 'completed', 'completedAt', ${old}, 'toolName', 'read_text',
          'exitCode', CASE WHEN n = 129 THEN 1 ELSE 0 END,
          'output', CASE WHEN n BETWEEN 3 AND 128 THEN 'short' WHEN n = 131 THEN ${"x".repeat(4096)}
            WHEN n = 133 THEN printf('%.*c', 1024 * 1024 + 1, 'x')
            ELSE ${"é".repeat(2100)} END
        ) END, 0
      FROM items
    `;
    yield* TestClock.adjust("31 days");
    const totals = yield* maintenance.previewSteps({ projectId, dynamicToolNames: ["read_text"] });
    assert.include(totals, { candidateCount: 2, outputBytes: 8400, threadsOverReferenceLimit: 0 });
    const read = sql<{ readonly count: number; readonly bytes: number }>`
      SELECT COUNT(*) AS count, SUM(octet_length(payload_json)) AS bytes
      FROM orchestration_v2_projection_turn_items
    `;
    const before = yield* read;
    assert.include(yield* maintenance.previewSteps({ projectId, dynamicToolNames: [] }), {
      candidateCount: 1,
      outputBytes: 4200,
    });
    assert.deepEqual(yield* read, before);
  }).pipe(Effect.provide(layerTest)),
);

const retentionProject = ProjectId.make("expiry-cohort");
const retentionOptions = { projectId: retentionProject, dynamicToolNames: ["read_text"] };

const makeRetentionFixture = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink.EventSinkV2;
  const old = yield* DateTime.now;
  const iso = DateTime.formatIso(old);
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${retentionProject}, 'Ordinary', '/project', '[]', ${iso}, ${iso})
  `;
  const create = (
    key: string,
    lengths: ReadonlyArray<number>,
    overrides: Partial<OrchestrationV2AppThread> = {},
  ) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:expiry:${key}`);
      const thread = {
        ...makeThread(threadId, old),
        projectId: retentionProject,
        archivedAt: old,
        ...overrides,
      };
      const items = lengths.map((length, index) => {
        const id = TurnItemId.make(`${threadId}:tool:${index}`);
        const output = "é".repeat(length / 2);
        return index === 1
          ? makeDynamicToolItem(threadId, id, old, { output, toolName: "read_text" })
          : makeTurnItem(threadId, id, old, {
              type: "command_execution",
              input: "tool",
              output,
              exitCode: 0,
            });
      });
      yield* sink.write({
        events: [
          threadCreatedEvent(`${threadId}:created`, thread),
          ...items.map((item) => turnItemUpdatedEvent(`${item.id}:original`, item)),
        ],
      });
      return { threadId, items };
    });
  return { sql, sink, iso, old, create };
});

it.effect("expires only opted-in structured CU output older than 30 days", () =>
  Effect.gen(function* () {
    const { sql, sink, old, create } = yield* makeRetentionFixture();
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId } = yield* create("structured-cu", []);
    const toolName = "cua.call_tool";
    const image = [{ type: "image", mimeType: "image/png", data: "A".repeat(800_000) }];
    const exactFloor = { result: "a".repeat(4096 - '{"result":""}'.length) };
    const screenshot = makeDynamicToolItem(threadId, TurnItemId.make("screenshot"), old, {
      toolName,
      title: "Capture screenshot",
      input: { service: "browser", tool: "screenshot" },
      output: image,
    });
    const variants = {
      object: { toolName: "mcp__cua__call_tool", output: exactFloor },
      otherTool: { toolName: "cua.desktop_page_read" },
      otherSpelling: { toolName: "cua.call_tool_extra" },
      wrappedString: { output: JSON.stringify(exactFloor) },
      belowFloor: { output: { result: exactFloor.result.slice(1) } },
      overCap: { output: [{ ...image[0], data: "A".repeat(1024 ** 2) }] },
      inlineApp: { output: { ...exactFloor, t3McpApp: { resourceUri: "ui://fixture/app" } } },
      viewedImage: { viewedImagePath: "/fixture/screenshot.png" },
      failed: { status: "failed" as const },
      referenced: {},
      reference: { parentItemId: TurnItemId.make("referenced"), output: null },
    };
    yield* sink.write({
      events: [
        turnItemUpdatedEvent("screenshot", screenshot),
        ...Object.entries(variants).map(([key, overrides]) =>
          turnItemUpdatedEvent(key, {
            ...screenshot,
            output: exactFloor,
            id: TurnItemId.make(key),
            ...overrides,
          }),
        ),
      ],
    });
    const child = yield* create("structured-cu-child", [], {
      lineage: {
        rootThreadId: threadId,
        parentThreadId: threadId,
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: NodeId.make("task") },
    });
    const childItem = makeDynamicToolItem(
      child.threadId,
      TurnItemId.make("child-screenshot"),
      old,
      {
        toolName,
        output: exactFloor,
      },
    );
    yield* sink.write({ events: [turnItemUpdatedEvent("child-screenshot", childItem)] });
    const basePolicy = { projectId: retentionProject, dynamicToolNames: [toolName] };
    const enabled = { ...basePolicy, includeStructuredCuResults: true };
    yield* TestClock.adjust("30 days");
    assert.equal((yield* maintenance.previewSteps(enabled)).candidateCount, 0);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* maintenance.previewSteps(basePolicy)).candidateCount, 0);
    const disabled = { ...basePolicy, includeStructuredCuResults: false };
    assert.equal(yield* expireOldToolOutput(sql, sink, disabled, () => true), 0);
    const preview = yield* maintenance.previewSteps(enabled);
    assert.include(preview, {
      candidateCount: 2,
      outputBytes: Buffer.byteLength(JSON.stringify(image)) + 4096,
    });

    const read = projections.getThreadProjection(threadId);
    const before = (yield* read).turnItems;
    const [row] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${screenshot.id}
    `;
    assert.equal(
      yield* sink.expireToolOutput({
        ...disabled,
        threadId,
        cutoff: preview.cutoff,
        toolNames: JSON.stringify(basePolicy.dynamicToolNames),
        items: [
          { item: before.find(({ id }) => id === screenshot.id)!, originalJson: row!.payload_json },
        ],
        enabled: () => true,
      }),
      0,
    );

    assert.equal(
      yield* expireOldToolOutput(sql, sink, enabled, () => true),
      preview.candidateCount,
    );
    assert.equal((yield* maintenance.previewSteps(enabled)).candidateCount, 0);
    const after = (yield* read).turnItems;
    assert.deepEqual(
      after,
      before.map((item) => {
        if (item.type !== "dynamic_tool" || (item.id !== screenshot.id && item.id !== "object"))
          return item;
        const { output: _output, ...rest } = item;
        return { ...rest, outputExpired: true };
      }),
    );
    const bothOptedIn = { ...enabled, includeSettledSubagents: true };
    assert.equal((yield* maintenance.previewSteps(bothOptedIn)).candidateCount, 1);
    assert.equal(yield* expireOldToolOutput(sql, sink, bothOptedIn, () => true), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("opts old settled and archived subagent forks into preview and expiry", () =>
  Effect.gen(function* () {
    const { sql, sink, iso, old, create } = yield* makeRetentionFixture();
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const parent = ThreadId.make("thread:expiry:parent");
    const subagent = {
      lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
      forkedFrom: { type: "node", nodeId: NodeId.make("task") },
      archivedAt: null,
      settledOverride: "settled",
      settledAt: old,
    } as const;
    const makeChild = (key: string, patch: Partial<OrchestrationV2AppThread> = {}) =>
      create(key, [6_000], { ...subagent, ...patch });
    const settled = yield* makeChild("settled");
    yield* makeChild("archived", { archivedAt: old, settledAt: null, settledOverride: null });
    const protectedThreads = {
      unconfirmed: yield* makeChild("unconfirmed", { settledOverride: null }),
      active: yield* makeChild("active", { archivedAt: old, settledOverride: "active" }),
      reopened: yield* makeChild("reopened", {
        unsettledAt: DateTime.add(old, { hours: 1 }),
      }),
      young: yield* makeChild("young", { settledAt: DateTime.add(old, { days: 2 }) }),
      userFork: yield* makeChild("user-fork", {
        lineage: { ...subagent.lineage, relationshipToParent: "fork" },
        forkedFrom: { type: "run", threadId: parent, runId: RunId.make("source") },
      }),
      pinned: yield* makeChild("pinned", { pinnedAt: old }),
      pm: yield* makeChild("pm"),
      deskActive: yield* makeChild("desk-active"),
      deskPrevious: yield* makeChild("desk-previous"),
      deskRetired: yield* makeChild("desk-retired"),
      queued: yield* makeChild("queued"),
      liveTask: yield* makeChild("live-task"),
      pendingDelivery: yield* makeChild("pending-delivery"),
      claimedDelivery: yield* makeChild("claimed-delivery"),
      ownsSubagent: yield* makeChild("owns-subagent"),
      pendingMerge: yield* makeChild("pending-merge"),
      activeTransfer: yield* makeChild("active-transfer"),
      parentItem: yield* makeChild("parent-item"),
      childItem: yield* makeChild("child-item"),
      shownSource: yield* makeChild("shown-source"),
    };
    const p = protectedThreads;
    yield* create("run-fork", [], {
      forkedFrom: { type: "run", threadId: p.shownSource.threadId, runId: RunId.make("shown") },
    });
    yield* sink.write({
      events: [
        runEvent(
          "queued-child-run",
          "run.created",
          makeRun(p.queued.threadId, RunId.make("queued-child"), old, { status: "queued" }),
        ),
      ],
    });
    yield* sql`UPDATE projection_projects SET lead_thread_id = ${p.pm.threadId}`;
    yield* sql`
      UPDATE g3_desk_generation_fence
      SET environment_id = 'env', project_id = 'desk-project', desk_generation = 2,
        active_thread_id = ${p.deskActive.threadId}, previous_thread_id = ${p.deskPrevious.threadId},
        previous_generation = 1, rotated_at = ${iso}, last_idempotency_key = 'rotation'
    `;
    yield* sql`INSERT INTO g3_desk_retired_threads VALUES ('env', ${p.deskRetired.threadId})`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
         completion_delivery_state, updated_at, payload_json)
      VALUES
        ('task', ${parent}, 'parent-node', 'codex', ${settled.threadId}, 'app_owned', 'completed', 'delivered', ${iso}, '{}'),
        ('live-task', ${parent}, 'parent-node', 'codex', ${p.liveTask.threadId}, 'app_owned', 'waiting', NULL, ${iso}, '{}'),
        ('pending-task', ${parent}, 'parent-node', 'codex', ${p.pendingDelivery.threadId}, 'app_owned', 'completed', 'pending', ${iso}, '{}'),
        ('claimed-task', ${parent}, 'parent-node', 'codex', ${p.claimedDelivery.threadId}, 'app_owned', 'completed', 'claimed', ${iso}, '{}'),
        ('owned-task', ${p.ownsSubagent.threadId}, 'parent-node', 'codex', NULL, 'app_owned', 'completed', 'delivered', ${iso}, '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
      VALUES ('spawn', ${parent}, ${settled.threadId}, 'subagent_spawn', 'consumed', ${iso}, '{}'),
        ('result', ${settled.threadId}, ${parent}, 'subagent_result', 'consumed', ${iso}, '{}'),
        ('merge', ${p.pendingMerge.threadId}, ${parent}, 'merge_back', 'pending', ${iso}, '{}'),
        ('transfer', ${parent}, ${p.activeTransfer.threadId}, 'subagent_spawn', 'resolved_portable', ${iso}, '{}')
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET parent_item_id = ${p.parentItem.items[0]!.id}
      WHERE turn_item_id = ${p.childItem.items[0]!.id}
    `;
    yield* TestClock.adjust("31 days");

    assert.equal((yield* maintenance.previewSteps(retentionOptions)).candidateCount, 0);
    const disabled = { ...retentionOptions, includeSettledSubagents: false };
    assert.equal(yield* expireOldToolOutput(sql, sink, disabled, () => true), 0);
    const options = { ...retentionOptions, includeSettledSubagents: true };
    const queries = new Map<string, ReadonlyArray<unknown>>();
    const capture: Statement.Transformer = (statement) => {
      const [query, params] = statement.compile();
      if (
        query.includes("AS eligible") ||
        query.includes("AS bytes") ||
        query.includes("AND item.payload_json = ")
      ) {
        queries.set(query, params);
      }
      return Effect.succeed(statement);
    };
    const observed = Effect.provideService(Statement.CurrentTransformer, capture);
    const preview = yield* maintenance.previewSteps(options).pipe(observed);
    assert.include(preview, { candidateCount: 2, outputBytes: 12_000 });

    // Send stale candidates directly to the writer, bypassing the preview filters.
    for (const {
      threadId,
      items: [item],
    } of Object.values(protectedThreads)) {
      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item!.id}
      `;
      assert.equal(
        yield* sink
          .expireToolOutput({
            ...options,
            threadId,
            cutoff: preview.cutoff,
            toolNames: JSON.stringify(options.dynamicToolNames),
            items: [{ item: item!, originalJson: row!.payload_json }],
            enabled: () => true,
          })
          .pipe(observed),
        0,
        threadId,
      );
    }
    assert.equal(yield* expireOldToolOutput(sql, sink, options, () => true), 2);
    assert.equal((yield* maintenance.previewSteps(options)).candidateCount, 0);
    const tombstones = yield* sql`
      SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE output_expired = 1 ORDER BY thread_id
    `;
    assert.deepEqual(tombstones, [
      { thread_id: "thread:expiry:archived" },
      { thread_id: settled.threadId },
    ]);

    const plans = yield* Effect.forEach(queries, ([query, params]) =>
      sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
    );
    assert.lengthOf(plans, 4);
    const threadPlans = plans.filter((plan) =>
      plan.some(({ detail }) => detail.includes("transfer")),
    );
    assert.lengthOf(threadPlans, 2);
    for (const plan of threadPlans) {
      for (const alias of ["transfer", "parent", "fork"]) {
        assert.match(
          plan.map(({ detail }) => detail).join("\n"),
          new RegExp(`SEARCH ${alias} USING`),
        );
      }
    }
    const itemPlans = plans.filter((plan) => !threadPlans.includes(plan));
    for (const plan of itemPlans) {
      assert.include(
        plan.map(({ detail }) => detail).join("\n"),
        "SEARCH child USING COVERING INDEX orchestration_v2_retention_parent_item_idx",
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("pauses between retention scan pages even when no output qualifies", () =>
  Effect.gen(function* () {
    const { sql, sink, old, create } = yield* makeRetentionFixture();
    const parent = ThreadId.make("thread:expiry:parent");
    yield* create("small-output", [10], {
      lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
      forkedFrom: { type: "node", nodeId: NodeId.make("task") },
      archivedAt: null,
      settledOverride: "settled",
      settledAt: old,
    });
    yield* TestClock.adjust("31 days");

    let pauses = 0;
    const expired = yield* expireOldToolOutput(
      sql,
      sink,
      { ...retentionOptions, includeSettledSubagents: true },
      () => true,
      Effect.sync(() => {
        pauses++;
      }),
    );
    assert.equal(expired, 0);
    // One pause each for the reference, candidate, and thread pages.
    assert.equal(pauses, 3);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "commits expiry and its receipt atomically and keeps stale writes from restoring output",
  () =>
    Effect.gen(function* () {
      const { sql, sink, iso, old, create } = yield* makeRetentionFixture();
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = yield* create("atomic", [5_000, 8_000]);
      const cuItem = makeDynamicToolItem(threadId, TurnItemId.make("structured-cu"), old, {
        toolName: "cua.call_tool",
        output: { result: "d".repeat(8_000) },
      });
      yield* sink.write({ events: [turnItemUpdatedEvent("structured-cu", cuItem)] });
      const read = projections.getThreadProjection(threadId);
      const before = yield* read;
      const priorSequence = yield* sink.latestSequence({ threadId });
      yield* TestClock.adjust("31 days");

      yield* sql`CREATE TRIGGER fail_receipt BEFORE INSERT ON g3_tool_output_expiry_receipt
      BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`;
      const options = { ...retentionOptions, includeStructuredCuResults: true };
      const expire = expireOldToolOutput(sql, sink, options, () => true);
      assert.strictEqual((yield* expire.pipe(Effect.result))._tag, "Failure");
      assert.deepStrictEqual((yield* read).turnItems, before.turnItems);
      assert.strictEqual(yield* sink.latestSequence({ threadId }), priorSequence);
      assert.deepStrictEqual(yield* sql`SELECT * FROM g3_tool_output_expiry_receipt`, []);
      yield* sql`DROP TRIGGER fail_receipt`;

      let gateChecks = 0;
      const switchedOff = expireOldToolOutput(
        sql,
        {
          expireToolOutput: (batch) =>
            sink.expireToolOutput({
              ...batch,
              enabled: () => ++gateChecks < 4,
            }),
        },
        options,
        () => true,
      );
      const cancelled = yield* Effect.exit(switchedOff);
      assert.strictEqual(cancelled._tag, "Failure");
      assert.strictEqual(gateChecks, 4, "switches off after the receipt is written");
      assert.deepStrictEqual((yield* read).turnItems, before.turnItems);
      assert.strictEqual(yield* sink.latestSequence({ threadId }), priorSequence);
      assert.deepStrictEqual(yield* sql`SELECT * FROM g3_tool_output_expiry_receipt`, []);

      assert.strictEqual(yield* expire, 3);
      const expired = yield* read;
      assert.strictEqual(DateTime.formatIso(expired.updatedAt), iso);
      assert.deepStrictEqual(
        expired.turnItems.map((item) => item.ordinal),
        before.turnItems.map((item) => item.ordinal),
      );
      for (const item of expired.turnItems) {
        assert.include(item, { outputExpired: true, status: "completed" });
        assert.notProperty(item, "output");
      }
      const receipts = yield* sql<{
        readonly policy_version: number;
        readonly item_count: number;
        readonly reclaimed_payload_bytes: number;
      }>`
      SELECT * FROM g3_tool_output_expiry_receipt
    `;
      assert.lengthOf(receipts, 1);
      assert.include(receipts[0], { policy_version: 1, item_count: 3 });
      assert.isAbove(receipts[0]!.reclaimed_payload_bytes, 20_900);
      assert.strictEqual(yield* expire, 0);
      const committed = yield* sink
        .stream({ threadId, afterSequence: priorSequence })
        .pipe(Stream.take(3), Stream.runCollect);
      const expiredAt = DateTime.formatIso(yield* DateTime.now);
      assert.isTrue(
        committed.every(
          ({ event }) =>
            event.type === "turn-item.updated" &&
            event.cleanup === true &&
            DateTime.formatIso(event.occurredAt) === expiredAt,
        ),
      );

      const later = yield* DateTime.now;
      const stale = turnItemUpdatedEvent("late-stale-provider-tool", cuItem, later);
      assert.deepStrictEqual(yield* sink.write({ events: [stale] }), []);
      yield* projections.apply(stale);
      const afterReplay = yield* read;
      assert.deepStrictEqual(afterReplay.turnItems, expired.turnItems);
      assert.strictEqual(DateTime.formatIso(afterReplay.updatedAt), iso);
      const rebuilt = yield* Effect.flatMap(
        ProjectionReplay.ProjectionReplay,
        (replay) => replay.rebuild,
      ).pipe(Effect.provide(ProjectionReplay.layer));
      assert.isTrue(rebuilt.valid);
      assert.deepStrictEqual((yield* read).turnItems, expired.turnItems);
      assert.deepStrictEqual(yield* sql`SELECT * FROM g3_tool_output_expiry_receipt`, receipts);
      yield* (yield* ProjectionMaintenance.ProjectionMaintenanceV2).pruneSteps();
      assert.deepStrictEqual((yield* read).turnItems, expired.turnItems);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("rechecks protections and changed payloads at commit and bounds expiry quanta", () =>
  Effect.gen(function* () {
    const { sql, sink, create } = yield* makeRetentionFixture();
    const protectedKeys = ["pin", "reopen", "fork", "role", "reference", "revision"] as const;
    const threads = yield* Effect.forEach(protectedKeys, (key) => create(key, [6_000]));
    const { threadId: batchThreadId } = yield* create("batch", [
      ...Array.from({ length: 17 }, () => 6_000),
      160_000,
      160_000,
      700_000,
      1_048_578,
    ]);
    const batchBytes = sql<{ readonly bytes: number }>`
      SELECT sum(length(CAST(payload_json AS BLOB))) AS bytes
      FROM orchestration_v2_projection_turn_items WHERE thread_id = ${batchThreadId}
    `;
    const [before] = yield* batchBytes;
    yield* TestClock.adjust("31 days");
    const setThread = (threadId: ThreadId, field: string, value: string) => sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, ${field}, ${value})
      WHERE thread_id = ${threadId}
    `;
    const now = DateTime.formatIso(yield* DateTime.now);
    const changes = new Map([
      [threads[0]!.threadId, setThread(threads[0]!.threadId, "$.pinnedAt", now)],
      [threads[1]!.threadId, setThread(threads[1]!.threadId, "$.unsettledAt", now)],
      [
        threads[2]!.threadId,
        sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom', json_object('type', 'run', 'threadId', ${threads[2]!.threadId}))
        WHERE thread_id = ${threads[0]!.threadId}
      `,
      ],
      [
        threads[3]!.threadId,
        sql`UPDATE projection_projects SET lead_thread_id = ${threads[3]!.threadId}`,
      ],
      [
        threads[4]!.threadId,
        sql`
        UPDATE orchestration_v2_projection_turn_items SET parent_item_id = ${threads[4]!.items[0]!.id}
        WHERE turn_item_id = ${threads[0]!.items[0]!.id}
      `,
      ],
      [
        threads[5]!.threadId,
        sql`
        UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.output', ${"n".repeat(6_000)})
        WHERE turn_item_id = ${threads[5]!.items[0]!.id}
      `,
      ],
    ]);
    const quanta: Array<{ count: number; bytes: number }> = [];
    const guardedSink: Pick<EventSink.EventSinkV2Shape, "expireToolOutput"> = {
      expireToolOutput: (batch) =>
        Effect.gen(function* () {
          quanta.push({
            count: batch.items.length,
            bytes: batch.items.reduce((sum, item) => sum + Buffer.byteLength(item.originalJson), 0),
          });
          const change = changes.get(batch.threadId);
          if (change !== undefined) yield* change.pipe(Effect.orDie);
          return yield* sink.expireToolOutput(batch);
        }),
    };
    assert.strictEqual(
      yield* expireOldToolOutput(sql, guardedSink, retentionOptions, () => false),
      0,
    );
    assert.isEmpty(quanta);
    assert.strictEqual(
      yield* expireOldToolOutput(sql, guardedSink, retentionOptions, () => true),
      20,
    );
    assert.deepStrictEqual(
      quanta.slice(-4).map(({ count }) => count),
      [16, 2, 1, 1],
    );
    assert.isAtMost(quanta.at(-2)!.bytes, 256 * 1024);
    assert.isAbove(quanta.at(-1)!.bytes, 256 * 1024);
    assert.isAtMost(quanta.at(-1)!.bytes, 1024 ** 2);
    const [after] = yield* batchBytes;
    const receipts = yield* sql`
      SELECT item_count, reclaimed_payload_bytes FROM g3_tool_output_expiry_receipt
    `;
    assert.lengthOf(receipts, 1);
    assert.include(receipts[0], {
      item_count: 20,
      reclaimed_payload_bytes: before!.bytes - after!.bytes,
    });
    const protectedRows = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_turn_items
      WHERE thread_id IN ${sql.in(threads.map(({ threadId }) => threadId))} AND output_expired = 1
    `;
    assert.isEmpty(protectedRows);
    const plan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
      SELECT 1 FROM workflow_steps WHERE thread_id = ${threads[0]!.threadId}`;
    assert.match(plan[0]!.detail, /SEARCH .*workflow_steps_thread_id_idx/u);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("steps of idle threads go and everything a person reads stays", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const start = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => {
      const threadId = ThreadId.make(`thread:${id}`);
      const step = (name: string, ordinal: number, more: object = {}) =>
        turnItemUpdatedEvent(
          `event:${id}:${name}`,
          makeDynamicToolItem(threadId, TurnItemId.make(`${id}/${name}`), now, {
            ordinal,
            ...more,
          }),
        );
      return ingest([
        threadCreatedEvent(`event:${id}`, makeFixtureThread(threadId, now, overrides)),
        step("read", 1),
        step("unnamed", 2, { toolName: null }),
        step("failed", 3, { status: "failed" }),
        step("page", 4, { output: { htmlRender: { attachmentId: "page" } } }),
        step("recording", 5, { toolName: "mcp__t3-code__preview_recording_stop" }),
        turnItemUpdatedEvent(`event:${id}:answer`, {
          ...makeDynamicToolItem(threadId, TurnItemId.make(`${id}/answer`), now, { ordinal: 6 }),
          type: "assistant_message",
          messageId: MessageId.make(`message:${id}`),
          text: "Done",
          attachments: [],
          streaming: false,
        } as OrchestrationV2TurnItem),
      ]);
    };
    const lineage = (sideChat: boolean): OrchestrationV2AppThread["lineage"] => ({
      parentThreadId: ThreadId.make("thread:main"),
      rootThreadId: ThreadId.make("thread:main"),
      relationshipToParent: sideChat ? "fork" : "subagent",
      ...(sideChat ? { sideChat: true } : {}),
    });
    yield* start("main");
    yield* start("child", { lineage: lineage(false) });
    yield* start("side", { lineage: lineage(true) });
    yield* start("working", { lineage: lineage(false) });
    yield* start("forked");
    const forkOf = (source: string, id: string, deletedAt: DateTime.Utc | null) =>
      threadCreatedEvent(
        `event:${id}`,
        makeFixtureThread(ThreadId.make(`thread:${id}`), now, {
          deletedAt,
          forkedFrom: {
            type: "run",
            threadId: ThreadId.make(`thread:${source}`),
            runId: RunId.make(`run:${source}`),
          },
        }),
      );
    yield* ingest([forkOf("forked", "fork", now), forkOf("fork", "fork-of-fork", null)]);
    yield* start("native", { lineage: lineage(false) });
    yield* ingest([
      nodeUpdatedEvent(
        "event:native:root",
        makeNode(ThreadId.make("thread:native"), NodeId.make("node:native"), now, {
          kind: "root_turn",
          status: "running",
        }),
      ),
    ]);
    const working = ThreadId.make("thread:working");
    yield* ingest([
      runEvent(
        "event:working:run",
        "run.created",
        makeRun(working, RunId.make("run:working"), now, { status: "running" }),
      ),
    ]);
    const all = ["read", "unnamed", "failed", "page", "recording", "answer"];
    const kept = all.slice(2);
    const remaining = Effect.forEach(
      ["child", "main", "side", "working", "forked", "native"],
      (id) =>
        Effect.map(itemIds(ThreadId.make(`thread:${id}`)), (ids) =>
          ids.map((itemId) => itemId.slice(id.length + 1)),
        ),
    );

    yield* TestClock.adjust("47 hours");
    yield* pruneSteps;
    assert.deepEqual(yield* remaining, [all, all, all, all, all, all]);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* pruneSteps).deletedStepCount, 2);
    assert.deepEqual(yield* remaining, [kept, all, all, all, all, all]);
    yield* TestClock.adjust("28 days");
    yield* pruneSteps;
    // A file restore reads a side chat's steps, a running thread is not idle, and a live fork of a
    // deleted fork still shows the first thread's steps.
    assert.deepEqual(yield* remaining, [kept, kept, all, all, all, all]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("output from before a compaction shrinks two days later, once", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:compacted");
    const base = (name: string, ordinal: number) => {
      const {
        toolName: _toolName,
        input: _input,
        output: _output,
        type: _type,
        ...item
      } = makeDynamicToolItem(threadId, TurnItemId.make(name), now, { ordinal });
      return item;
    };
    const log = `${"line\n".repeat(4_000)}exited with exit code 2`;
    const items: ReadonlyArray<OrchestrationV2TurnItem> = [
      { ...base("command", 1), type: "command_execution", input: "make", output: log },
      makeDynamicToolItem(threadId, TurnItemId.make("tool"), now, {
        ordinal: 2,
        input: { path: "a.ts", content: "x".repeat(20_000) },
        output: { threadId: "thread:linked", text: log },
      }),
      makeDynamicToolItem(threadId, TurnItemId.make("recording"), now, {
        ordinal: 3,
        toolName: "mcp__t3-code__preview_recording_stop",
        output: { id: "recording", note: log },
      }),
      makeDynamicToolItem(threadId, TurnItemId.make("other-conversation"), now, {
        ordinal: 4,
        providerThreadId: ProviderThreadId.make("provider-thread:other"),
        output: log,
      }),
      {
        ...base("finished-after", 5),
        type: "command_execution",
        input: "make",
        output: log,
        updatedAt: DateTime.add(now, { minutes: 1 }),
      },
      { ...base("compaction", 6), type: "compaction", driver: TEST_PROVIDER_DRIVER },
      { ...base("later", 7), type: "command_execution", input: "make", output: log },
    ];
    yield* ingest([
      threadCreatedEvent("event:compacted", makeFixtureThread(threadId, now)),
      ...items.map((item) => turnItemUpdatedEvent(`event:${item.id}`, item)),
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const read = Effect.map(
      projections.getThreadProjection(threadId),
      (projection) => projection.turnItems,
    );
    const before = yield* read;
    const side = ThreadId.make("thread:compacted-side");
    yield* ingest([
      threadCreatedEvent(
        "event:compacted-side",
        makeFixtureThread(side, now, {
          lineage: {
            parentThreadId: threadId,
            rootThreadId: threadId,
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
      ),
      ...items.map((item) =>
        turnItemUpdatedEvent(`event:side:${item.id}`, {
          ...item,
          id: TurnItemId.make(`side:${item.id}`),
          threadId: side,
        }),
      ),
    ]);
    const sideRead = Effect.map(
      projections.getThreadProjection(side),
      (projection) => projection.turnItems,
    );
    const sideBefore = yield* sideRead;
    const handoff = (item: OrchestrationV2TurnItem) => historicalMessage(limitCommandOutput(item));

    yield* TestClock.adjust("47 hours");
    assert.equal((yield* pruneSteps).expiredOutputCount, 0);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* pruneSteps).expiredOutputCount, 2);
    const [command, tool, ...rest] = yield* read;
    assert.deepEqual(rest, before.slice(2));
    assert.deepEqual(yield* sideRead, sideBefore);
    // Another provider gets the same text, and the red mark outlives the output it was read from.
    assert.deepEqual(handoff(command!), handoff(before[0]!));
    assert.deepInclude(command, { outputIndicatesFailure: true });
    assert.deepInclude(tool, { output: { threadId: "thread:linked" }, outputExpired: true });
    assert.isBelow(JSON.stringify(tool).length, 6_000);
    assert.equal((yield* pruneSteps).expiredOutputCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("clients see the same thread after finished step nodes are dropped", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:nodes");
    const runId = RunId.make("run:nodes");
    const root = (attempt: number) => NodeId.make(`node:root:${attempt}`);
    const attempts = [1, 2].map((attemptOrdinal): OrchestrationV2DomainEvent => ({
      id: EventId.make(`event:attempt:${attemptOrdinal}`),
      type: "run-attempt.created",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: RunAttemptId.make(`attempt:${attemptOrdinal}`),
        runId,
        attemptOrdinal,
        providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        providerThreadId: ProviderThreadId.make("provider-thread:nodes"),
        providerTurnId: null,
        rootNodeId: root(attemptOrdinal),
        reason: attemptOrdinal === 1 ? "initial" : "steering_restart",
        status: attemptOrdinal === 1 ? "superseded" : "completed",
        startedAt: now,
        completedAt: now,
      },
    }));
    const step = (name: string, attempt: number, ordinal: number) => {
      const nodeId = NodeId.make(`node:${name}`);
      return [
        nodeUpdatedEvent(
          `event:node:${name}`,
          makeNode(threadId, nodeId, now, {
            runId,
            parentNodeId: root(attempt),
            rootNodeId: root(attempt),
            kind: "tool_call",
            status: "completed",
          }),
        ),
        turnItemUpdatedEvent(
          `event:item:${name}`,
          makeDynamicToolItem(threadId, TurnItemId.make(name), now, { runId, nodeId, ordinal }),
        ),
      ];
    };
    yield* ingest([
      threadCreatedEvent("event:nodes", makeFixtureThread(threadId, now)),
      runEvent("event:run", "run.created", makeRun(threadId, runId, now)),
      ...attempts,
      ...[1, 2].map((attempt) =>
        nodeUpdatedEvent(
          `event:root:${attempt}`,
          makeNode(threadId, root(attempt), now, { runId, kind: "root_turn", status: "completed" }),
        ),
      ),
      ...step("superseded", 1, 1),
      ...step("current", 2, 2),
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const read = Effect.map(projections.getThreadProjection(threadId), (projection) => ({
      ...projection,
      nodes: projection.nodes.toSorted((left, right) => left.id.localeCompare(right.id)),
    }));
    const before = yield* read;
    // Only the last attempt can be told from the run alone, so the superseded step keeps its node.
    assert.equal((yield* pruneSteps).deletedNodeCount, 1);
    assert.deepEqual(yield* read, before);
    assert.equal((yield* pruneSteps).deletedNodeCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a subagent that ended without an answer keeps its status", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:cancelled-child");
    const root = NodeId.make("node:child-root");
    const nodeId = NodeId.make("node:child-step");
    const node = (id: NodeId, kind: "root_turn" | "tool_call") =>
      nodeUpdatedEvent(
        `event:${id}`,
        makeNode(threadId, id, now, { rootNodeId: root, kind, status: "cancelled" }),
      );
    yield* ingest([
      threadCreatedEvent("event:child", makeFixtureThread(threadId, now)),
      node(root, "root_turn"),
      node(nodeId, "tool_call"),
      // Claude's child tools name neither a run nor a provider turn.
      turnItemUpdatedEvent(
        "event:child-item",
        makeDynamicToolItem(threadId, TurnItemId.make("child-step"), now, {
          nodeId,
          status: "cancelled",
        }),
      ),
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const rootStatus = Effect.map(
      projections.getThreadSnapshotWindow(threadId, { rowLimit: 75 }),
      ({ projection }) => projection.nodes.find((entry) => entry.id === root)?.status,
    );
    assert.equal(yield* rootStatus, "cancelled");
    assert.equal((yield* pruneSteps).deletedNodeCount, 1);
    assert.equal(yield* rootStatus, "cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted thread keeps only its tombstone", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-deleted"), now);
    const live = makeThread(ThreadId.make("thread:purge-live"), now);
    yield* writeThread(deleted, now);
    yield* writeThread(live, now);
    const liveProjection = yield* projections.getThreadProjection(live.id);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 1);

    yield* deleteThread(deleted, now);
    assert.isAbove(yield* maintenance.purgeDeletedThread(deleted.id), 0);

    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 0);
    assert.deepEqual(yield* remainingEventIds(deleted.id), [
      "event:purge:thread:purge-deleted",
      "event:purge:thread:purge-deleted:deleted",
    ]);
    const tombstone = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly deleted_at: string | null; readonly title: string }>`
        SELECT deleted_at, title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${deleted.id}
      `,
    );
    assert.isNotNull(tombstone[0]?.deleted_at ?? null);
    assert.equal(tombstone[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
    const leaked = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events
            WHERE stream_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          + (SELECT COUNT(*) FROM orchestration_v2_projection_threads
            WHERE thread_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          AS count
      `,
    );
    assert.equal(leaked[0]?.count, 0);
    assert.deepEqual(yield* projections.getThreadProjection(live.id), liveProjection);
    assert.equal(yield* maintenance.purgeDeletedThread(deleted.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted run-fork source stays until its last live fork is deleted", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const source = makeThread(ThreadId.make("thread:purge-source"), now);
    const fork: OrchestrationV2AppThread = {
      ...makeThread(ThreadId.make("thread:purge-fork"), now),
      forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:purge-source") },
    };
    yield* writeThread(source, now);
    yield* writeThread(fork, now);

    yield* deleteThread(source, now);
    assert.equal(yield* maintenance.purgeDeletedThread(source.id), 0);
    assert.isAbove(yield* contentRowCount(source.id), 0);

    yield* deleteThread(fork, now);
    yield* maintenance.purgeDeletedThread(fork.id);
    assert.equal(yield* contentRowCount(source.id), 0);
    assert.equal(yield* contentRowCount(fork.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a purge finds pending merge-backs without scanning every context transfer", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-merge-back-plan"), now);
    yield* writeThread(deleted, now);
    yield* deleteThread(deleted, now);

    const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const capture: Statement.Transformer = (statement) => {
      const [query, params] = statement.compile();
      if (query.includes("WITH RECURSIVE shown")) queries.push([query, params]);
      return Effect.succeed(statement);
    };
    yield* maintenance
      .purgeDeletedThread(deleted.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, capture));

    const [purgeable] = queries;
    assert.isDefined(purgeable);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${purgeable![0]}`,
      purgeable![1],
    )).map((row) => row.detail);
    // Walking a full index still visits every transfer ever made; only a partial index stays small.
    for (const step of plan.filter((detail) => detail.startsWith("SCAN transfer"))) {
      const index = /USING (?:COVERING )?INDEX (\S+)/.exec(step)?.[1];
      const [info] = yield* sql<{ readonly partial: number }>`
        SELECT partial FROM pragma_index_list('orchestration_v2_projection_context_transfers')
        WHERE name = ${index ?? ""}
      `;
      assert.equal(info?.partial, 1, step);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "the maintenance pass purges threads deleted before purging existed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const deleted = makeThread(ThreadId.make("thread:purge-backfill"), now);
      // Renamed to the placeholder before deletion; its first title is still on record.
      const renamed = makeThread(ThreadId.make("thread:purge-renamed"), now);
      yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
        sink.write({
          events: [{ ...threadCreated(renamed, now), id: EventId.make("event:purge:renamed") }],
        }),
      );
      yield* deleteThread({ ...renamed, title: ProjectionMaintenance.DELETED_THREAD_TITLE }, now);
      yield* writeThread(deleted, now);
      yield* deleteThread(deleted, now);
      // A late transcript import leaves a content event as the stream head.
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [itemEvent(deleted.id, now, itemSpecs[1], 0, "event:purge:late-item")],
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        ) VALUES (
          'effect:purge-backfill', 'command:purge-backfill', ${deleted.id}, 'terminal.cleanup',
          '{"type":"terminal.cleanup"}', 'pending', '2026-11-01T00:00:00.000Z',
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
        )
      `;

      // An earlier effect still reads the thread, so the pass waits for it.
      yield* prune();
      assert.isAbove(yield* contentRowCount(deleted.id), 0);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;

      assert.isAbove((yield* prune()).purgedRowCount, 0);
      assert.equal(yield* contentRowCount(deleted.id), 0);
      assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
      const stream = yield* EventStore.EventStoreV2.pipe(
        Effect.flatMap((store) => store.read({ threadId: deleted.id }).pipe(Stream.runCollect)),
      );
      assert.deepEqual(
        Array.from(stream, (stored) => stored.event.type),
        ["thread.created", "thread.deleted", "thread.deleted"],
      );
      const leaked = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${deleted.id}
          AND (payload_json LIKE '%reasoning:0%' OR payload_json LIKE ${`%${deleted.title}%`})
      `;
      assert.equal(leaked[0]?.count, 0);
      const renamedLeaks = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${renamed.id} AND payload_json LIKE ${`%${renamed.title}%`}
      `;
      assert.equal(renamedLeaks[0]?.count, 0);
      assert.equal((yield* prune()).purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted purge leaves a stream that still decodes", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:purge-interrupted"), now);
    yield* sink.write({ events: [{ ...threadCreated(thread, now), id: EventId.make("event:i") }] });
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "anchor") });
    yield* deleteThread(thread, now);
    // A late update borrows the anchor's prompt and becomes the stream head.
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "borrower") });

    const failAfterEvents: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("DELETE FROM orchestration_v2_effect_outbox")
        ? Effect.die("interrupted")
        : Effect.succeed(statement);
    const exit = yield* maintenance
      .purgeDeletedThread(thread.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
    assert.isTrue(exit._tag === "Failure");

    const stream = yield* eventStore.read({ threadId: thread.id }).pipe(Stream.runCollect);
    assert.equal(Array.from(stream).at(-1)?.event.type, "thread.deleted");
  }).pipe(Effect.provide(layerTest)),
);

const { layerAll: compactionReplayLayer } = makePersistenceLayers();

it.layer(compactionReplayLayer)("ProjectionMaintenanceV2 and ProjectionReplay", (it) => {
  it.effect("prunes covered history, imported v1 events, and legacy receipts", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:maintenance-compact");
      const thread = makeFixtureThread(threadId, now);
      const messageId = MessageId.make("message:maintenance-compact");
      const nodeId = NodeId.make("node:maintenance-compact");

      const threadStateEvent = (
        suffix: string,
        type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:maintenance-compact:${suffix}`),
        type,
        threadId,
        providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        occurredAt: now,
        payload: { ...thread, lastVisitedAt: now },
      });
      const userMessageEvent = (suffix: string, text: string) =>
        messageUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeMessage(threadId, messageId, now, { role: "user", text }),
        );
      const nodeStateEvent = (suffix: string, status: "running" | "completed") =>
        nodeUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeNode(threadId, nodeId, now, { status }),
        );
      const itemStateEvent = (suffix: string, text: string) =>
        turnItemUpdatedEvent(`event:maintenance-compact:${suffix}`, {
          id: TurnItemId.make("turn-item:maintenance-compact"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId,
          text,
          streaming: false,
        });

      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:maintenance-compact:create", thread),
          threadStateEvent("meta", "thread.metadata-updated"),
          threadStateEvent("visit-1", "thread.visited"),
          userMessageEvent("message-1", "streaming"),
          nodeStateEvent("node-1", "running"),
          itemStateEvent("item-1", "streaming"),
          itemStateEvent("item-middle", "still streaming"),
          ...Array.from({ length: 501 }, (_, index) =>
            threadStateEvent(`history-${index}`, "thread.visited"),
          ),
          threadStateEvent("tags-1", "thread.tags-updated"),
          threadStateEvent("visit-2", "thread.visited"),
          userMessageEvent("message-2", "final"),
          nodeStateEvent("node-2", "completed"),
          itemStateEvent("item-2", "final"),
          // Older clients skip tag events, so these must not remove the rename above.
          threadStateEvent("tags-2", "thread.tags-updated"),
        ],
      });
      const beforeCompaction = yield* projections.getThreadProjection(threadId);

      const importedV1ThreadId = "thread:maintenance-compact-v1-imported";
      const pendingV1ThreadId = "thread:maintenance-compact-v1-pending";
      const insertV1Event = (streamId: string, version: number) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        VALUES (
          ${`event:v1:${streamId}:${version}`}, 'thread', ${streamId}, ${version},
          'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1
        )
      `;
      yield* insertV1Event(importedV1ThreadId, 1);
      yield* insertV1Event(importedV1ThreadId, 2);
      yield* insertV1Event(pendingV1ThreadId, 1);
      yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
          imported_message_count, last_error
        )
        VALUES
          (${importedV1ThreadId}, ${nowIso}, ${nowIso}, ${nowIso}, 2, NULL),
          (${pendingV1ThreadId}, ${nowIso}, ${nowIso}, NULL, 0, NULL)
        ON CONFLICT(thread_id) DO NOTHING
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES
          ('command:maintenance-compact:legacy', 'thread', ${importedV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy'),
          ('command:maintenance-compact:pending', 'thread', ${pendingV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy')
        ON CONFLICT(command_id) DO NOTHING
      `;

      const marked = yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");
      const summary = yield* maintenance.pruneEventStore();
      assert.isAtLeast(summary.deletedEventCount, 504);
      assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 1);

      const remaining = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        remaining.map((row) => row.event_id),
        ["event:maintenance-compact:create", "event:maintenance-compact:tags-2"],
      );

      const remainingV1 = yield* sql<{ readonly stream_id: string }>`
        SELECT stream_id FROM orchestration_events
        WHERE application_event_version = 1
          AND stream_id IN (${importedV1ThreadId}, ${pendingV1ThreadId})
      `;
      assert.deepEqual(
        remainingV1.map((row) => row.stream_id),
        [pendingV1ThreadId],
      );

      const remainingReceipts = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_command_receipts
        WHERE command_id IN ('command:maintenance-compact:legacy', 'command:maintenance-compact:pending')
      `;
      assert.deepEqual(
        remainingReceipts.map((row) => row.command_id),
        ["command:maintenance-compact:pending"],
      );

      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES ('command:maintenance-compact:ordinary', 'thread', ${threadId}, ${nowIso}, 1, 'accepted', 'thread.turn.start')
      `;
      yield* sql`
        UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = ${nowIso}
        WHERE thread_id = ${pendingV1ThreadId}
      `;
      const afterImport = yield* maintenance.pruneEventStore();
      assert.equal(afterImport.deletedReceiptCount, 1);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeCompaction);
    }),
  );

  it.effect("verifies and rebuilds projections with cross-thread subagent relations", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:maintenance-cross-thread:parent");
      const childThreadId = ThreadId.make("thread:maintenance-cross-thread:child");
      const childProviderThreadId = ProviderThreadId.make(
        "provider-thread:maintenance-cross-thread:child",
      );
      const subagentId = NodeId.make("subagent:maintenance-cross-thread");
      const spawnTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:spawn");
      const resultTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:result");

      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:maintenance-cross:parent",
            makeFixtureThread(parentThreadId, now),
          ),
          threadCreatedEvent(
            "event:maintenance-cross:child",
            makeFixtureThread(childThreadId, now, {
              createdBy: "agent",
              creationSource: "provider",
              lineage: {
                parentThreadId,
                relationshipToParent: "subagent",
                rootThreadId: parentThreadId,
              },
            }),
          ),
          {
            id: EventId.make("event:maintenance-cross:subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            nodeId: subagentId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: subagentId,
              threadId: parentThreadId,
              runId: null,
              parentNodeId: NodeId.make("node:maintenance-cross:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: TEST_PROVIDER_DRIVER,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              providerThreadId: childProviderThreadId,
              childThreadId,
              nativeTaskRef: null,
              prompt: "Inspect the child flow",
              title: "Cross-thread child",
              model: TEST_MODEL_SELECTION.model,
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:maintenance-cross:spawn-transfer"),
            type: "context-transfer.created",
            threadId: childThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: spawnTransferId,
              type: "subagent_spawn",
              sourceThreadId: parentThreadId,
              targetThreadId: childThreadId,
              sourcePoint: { threadId: parentThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "agent",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
          providerThreadUpdatedEvent(
            "event:maintenance-cross:provider-thread",
            makeProviderThread(childThreadId, childProviderThreadId, now),
            now,
            parentThreadId,
          ),
          {
            id: EventId.make("event:maintenance-cross:result-transfer"),
            type: "context-transfer.created",
            threadId: parentThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: resultTransferId,
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { threadId: childThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "system",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
        ],
      });

      const assertCrossThreadProjection = Effect.gen(function* () {
        const parent = yield* projectionStore.getThreadProjection(parentThreadId);
        const child = yield* projectionStore.getThreadProjection(childThreadId);
        const expectedTransferIds = [spawnTransferId, resultTransferId].toSorted();
        assert.deepEqual(
          parent.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          child.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          parent.providerThreads.map((providerThread) => providerThread.id),
          [childProviderThreadId],
        );
        assert.equal(child.thread.activeProviderThreadId, childProviderThreadId);
      });

      yield* assertCrossThreadProjection;
      assert.isTrue((yield* replay.verify).valid);
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
        WHERE provider_thread_id = ${childProviderThreadId}
      `;
      assert.deepEqual(
        new Set((yield* replay.verify).unreadableThreadIds),
        new Set([parentThreadId, childThreadId]),
      );
      assert.isTrue((yield* replay.rebuild).valid);
      yield* assertCrossThreadProjection;
    }),
  );

  it.effect(
    "allocates collision-free item positions beyond 100 items and rebuilds equivalently",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const replay = yield* ProjectionReplay.ProjectionReplay;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:maintenance-many-items");
        const runId = RunId.make("run:maintenance-many-items");
        const providerThreadId = ProviderThreadId.make("provider-thread:maintenance-many-items");

        const items = Array.from({ length: 151 }, (_, index) =>
          makeDynamicToolItem(threadId, TurnItemId.make(`turn-item:many:${index}`), now, {
            runId,
            ordinal: index % 3,
            toolName: `tool-${index}`,
            input: { index },
            output: { completed: true },
          }),
        );

        yield* eventSink.write({
          events: [
            threadCreatedEvent("event:maintenance-many:thread", makeFixtureThread(threadId, now)),
            providerThreadUpdatedEvent(
              "event:maintenance-many:provider-thread",
              makeProviderThread(threadId, providerThreadId, now, { status: "active" }),
            ),
            runEvent("event:maintenance-many:run", "run.created", makeRun(threadId, runId, now)),
            ...items.map((item, index) =>
              turnItemUpdatedEvent(`event:maintenance-many:item:${index}`, item),
            ),
          ],
        });

        const beforeUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(beforeUpdate.thread.activeProviderThreadId, providerThreadId);
        const ordinals = beforeUpdate.turnItems.map((item) => item.ordinal);
        assert.lengthOf(ordinals, 151);
        assert.equal(new Set(ordinals).size, 151);
        assert.isTrue(ordinals.every((ordinal) => ordinal > 1_000_000));
        assert.isTrue(
          ordinals.every((ordinal, index) => index === 0 || ordinal > ordinals[index - 1]!),
        );

        yield* eventSink.write({
          events: [
            turnItemUpdatedEvent("event:maintenance-many:update", {
              ...items[0]!,
              ordinal: 99_999_999,
              title: "Updated",
            }),
          ],
        });
        const afterUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(afterUpdate.turnItems[0]?.ordinal, ordinals[0]);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
        assert.isTrue((yield* replay.verify).valid);

        yield* sql`
          UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
          WHERE turn_item_id = ${items[75]!.id}
        `;
        const broken = yield* replay.verify;
        assert.isFalse(broken.valid);
        assert.deepEqual(broken.unreadableThreadIds, [threadId]);

        const rebuilt = yield* replay.rebuild;
        assert.isTrue(rebuilt.valid);
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 151);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
      }),
  );
});

it.effect.each(["events", "receipts"] as const)(
  "allows writes while compaction waits for the reader to discover obsolete %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "compaction-reader-" });
      const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
      const maintenanceLayer = ProjectionMaintenance.layer.pipe(Layer.provideMerge(database));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
            imported_message_count, last_error
          ) VALUES ('imported', ${now}, ${now}, ${now}, 1, NULL)
        `;
        for (const streamId of ["imported", "pending"]) {
          if (kind === "events") {
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${streamId}, 'thread', ${streamId}, 1, 'thread.message-appended',
                ${now}, 'user', '{}', '{}', 1
              )
            `;
          } else {
            yield* sql`
              INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
                status, command_type
              ) VALUES (${streamId}, 'thread', ${streamId}, ${now}, 1, 'accepted', 'legacy')
            `;
          }
        }
        yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;

        const readerHeld = yield* Deferred.make<void>();
        const releaseReader = yield* Deferred.make<void>();
        const discoveryStarted = yield* Deferred.make<Tracer.Span>();
        const observeDiscovery: Statement.Transformer = (statement, _sql, _fiber, span) => {
          const [query] = statement.compile();
          const pageQuery =
            kind === "events" ? /^\s*SELECT\s+event\.sequence/ : /^\s*SELECT\s+receipt\.rowid/;
          return pageQuery.test(query)
            ? Deferred.succeed(discoveryStarted, span).pipe(
                Effect.andThen(Deferred.await(readerHeld)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };

        const compacted = yield* Deferred.make<void>();
        const compaction = yield* maintenance.pruneEventStore().pipe(
          Effect.provideService(Statement.CurrentTransformer, observeDiscovery),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
          Effect.tap(() => Deferred.succeed(compacted, undefined)),
          Effect.forkChild,
        );
        const discoverySpan = yield* Deferred.await(discoveryStarted);

        const reader = yield* sql
          .withTransaction(
            Deferred.succeed(readerHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReader)),
            ),
          )
          .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
        yield* Deferred.await(readerHeld);

        yield* sql`INSERT INTO concurrent_writes VALUES ('committed')`;
        assert.isFalse(yield* Deferred.isDone(compacted));
        assert.deepEqual(yield* sql`SELECT value FROM concurrent_writes`, [{ value: "committed" }]);

        if (kind === "events") {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              'after-bound', 'thread', 'imported', 2, 'thread.message-appended',
              ${now}, 'user', '{}', '{}', 1
            )
          `;
        } else {
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
              status, command_type
            ) VALUES ('after-bound', 'thread', 'imported', ${now}, 1, 'accepted', 'legacy')
          `;
        }

        yield* Deferred.succeed(releaseReader, undefined);
        yield* Fiber.join(reader);
        const result = yield* Fiber.join(compaction);
        assert.equal(discoverySpan.attributes.get("db.connection"), "reader");
        assert.equal(result.deletedEventCount, kind === "events" ? 1 : 0);
        assert.equal(result.deletedReceiptCount, kind === "receipts" ? 1 : 0);
        const retained =
          kind === "events"
            ? yield* sql`SELECT event_id AS id FROM orchestration_events ORDER BY sequence`
            : yield* sql`SELECT command_id AS id FROM orchestration_command_receipts ORDER BY rowid`;
        assert.deepEqual(retained, [{ id: "pending" }, { id: "after-bound" }]);
      }).pipe(Effect.provide(maintenanceLayer), TestClock.withLive);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const blankPayload = {
  "recent item event": `UPDATE orchestration_events SET payload_json = '' WHERE event_id = 'event:turn-item-compaction:command:2'`,
  "old run event": `UPDATE orchestration_events SET payload_json = '' WHERE event_id = 'event:prune:run-running'`,
  "event of a thread left to purge": `UPDATE orchestration_events SET payload_json = '' WHERE event_id = 'event:purge:thread:interrupted'`,
  "purged deleted thread": `UPDATE orchestration_v2_projection_threads SET payload_json = '' WHERE thread_id = 'thread:purged'`,
};

it.effect.each(
  Object.entries(blankPayload).flatMap(([damaged, damage]) =>
    [false, true].map((offline) => ({ damaged, damage, offline })),
  ),
)("history cleanup survives a blank $damaged (offline=$offline)", ({ damage, offline }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune");
    const purged = makeThread(ThreadId.make("thread:purged"), now);
    const interrupted = makeThread(ThreadId.make("thread:interrupted"), now);
    yield* ingest([threadCreated(makeThread(threadId, now), now)]);
    yield* ingest([itemEvent(threadId, now, itemSpecs[0], 0)]);
    yield* insertRunningRunUpdate(threadId);
    yield* ingest([itemEvent(threadId, now, itemSpecs[0], 1)]);
    yield* writeThread(purged, now);
    yield* deleteThread(purged, now);
    yield* maintenance.purgeDeletedThread(purged.id);
    yield* prune();
    yield* ingest([itemEvent(threadId, now, itemSpecs[0], 2)]);
    // Deleted, but its own purge never ran, so the pass has to remove its content.
    yield* writeThread(interrupted, now);
    yield* deleteThread(interrupted, now);

    yield* sql.unsafe(damage);
    yield* TestClock.adjust("1 day");
    assert.isAbove((yield* prune()).deletedEventCount, 0);
    assert.equal(yield* contentRowCount(interrupted.id), 0);
    assert.equal((yield* prune()).purgedRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a live fork keeps its history when the deleted fork between them is damaged", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const forkOf = (id: string, source: ThreadId): OrchestrationV2AppThread => ({
      ...makeThread(ThreadId.make(id), now),
      forkedFrom: { type: "run", threadId: source, runId: RunId.make(`run:${source}`) },
    });
    const source = makeThread(ThreadId.make("thread:source"), now);
    const middle = forkOf("thread:middle", source.id);
    yield* writeThread(source, now);
    yield* writeThread(middle, now);
    yield* writeThread(forkOf("thread:leaf", middle.id), now);
    yield* sql`
      INSERT INTO orchestration_v2_projection_context_transfers (
        context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
        payload_json
      ) VALUES (
        'transfer:middle', ${source.id}, ${middle.id}, 'fork', 'consumed',
        ${DateTime.formatIso(now)}, '{}'
      )
    `;
    yield* deleteThread(source, now);
    yield* deleteThread(middle, now);
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = ''
      WHERE thread_id = ${middle.id}
    `;

    yield* maintenance.pruneEventStore();
    assert.isAbove(yield* contentRowCount(source.id), 0);
  }).pipe(Effect.provide(layerTest)),
);
