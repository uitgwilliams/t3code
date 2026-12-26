import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { OperationsStreamEvent } from "@t3tools/contracts/operations/m1";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as OperationsRefreshHub from "./OperationsRefreshHub.ts";
import { isRelevantOperationsEvent, relevantOperationsEventTypes } from "./OperationsRefreshHub.ts";
import * as Operations from "./OperationsService.ts";
import * as OperationsSources from "./OperationsSources.ts";
import { decodeBoard } from "./uitLeadSource.ts";

const environmentId = EnvironmentId.make("hub-test-env");
const projectA = ProjectId.make("proj-a");
const projectB = ProjectId.make("proj-b");

const ignoredEventTypes = [
  "thread.active-reordered",
  "thread.tool-overrides-updated",
  "thread.visited",
  "thread.marked-unread",
  "thread.visit-recorded",
  "run.background-work-cancelled",
  "run.output-submitted",
  "run-attempt.created",
  "run-attempt.updated",
  "subagent.updated",
  "provider-session.attached",
  "provider-session.updated",
  "provider-session.detached",
  "provider-thread.updated",
  "provider-turn.updated",
  "message.updated",
  "plan.updated",
  "checkpoint-scope.created",
  "checkpoint.captured",
  "checkpoint.rollback-requested",
  "context-handoff.updated",
  "context-transfer.created",
  "context-transfer.updated",
] as const satisfies readonly OrchestrationV2DomainEvent["type"][];

// Compile-time exhaustiveness guard: any new OrchestrationV2DomainEvent type fails typecheck here.
type UnclassifiedDomainEvent = Exclude<
  OrchestrationV2DomainEvent["type"],
  | (typeof relevantOperationsEventTypes)[number]
  | (typeof ignoredEventTypes)[number]
  | "turn-item.updated"
  | "node.updated"
>;
const exhaustiveEventClassification: UnclassifiedDomainEvent extends never ? true : never = true;

const fakeEvent = (
  type: OrchestrationV2DomainEvent["type"],
  payload: Record<string, unknown> = {},
) => ({ type, payload }) as unknown as OrchestrationV2DomainEvent;

const makeBoardJson = (projectId: ProjectId, status = "running") =>
  decodeBoard(
    JSON.stringify({
      projectId,
      active: true,
      scheduleHolderMissing: false,
      leadDisagreement: null,
      rotateLead: { rotate: false },
      stale: [],
      tasks: {
        pick1: {
          id: "t-1",
          pickId: "pick1",
          status,
          repo: "owner/repo",
          branch: "feat",
          model: null,
          effort: null,
          workerThreadId: null,
          runId: null,
          pr: null,
          createdAt: "2026-12-19T20:00:00.000Z",
          updatedAt: "2026-12-19T20:00:00.000Z",
        },
      },
    }),
    environmentId,
    projectId,
  )!;

const setupDb = Effect.fn("OperationsRefreshHub.test.setupDb")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE projection_projects`;
  yield* sql`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY, title TEXT NOT NULL, lead_thread_id TEXT,
      deleted_at TEXT, archived_at TEXT, scripts_json TEXT
    )
  `;
  yield* sql`INSERT INTO projection_projects VALUES ('proj-a', 'Project A', NULL, NULL, NULL, NULL), ('proj-b', 'Project B', NULL, NULL, NULL, NULL)`;
  return sql;
});

const makeHarness = Effect.fn("OperationsRefreshHub.test.makeHarness")(function* (options?: {
  readonly hostLayer?: Layer.Layer<OperationsSources.OperationsSources>;
  readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent, unknown>;
  readonly onStreamClose?: Effect.Effect<void>;
  readonly getEnvironmentId?: Effect.Effect<EnvironmentId>;
}) {
  const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  let eventSubscriptions = 0;
  let activeEventSubscriptions = 0;
  let streamClosed = yield* Deferred.make<void>();

  const defaultDomainEvents = Stream.unwrap(
    Effect.sync(() => {
      eventSubscriptions++;
      activeEventSubscriptions++;
      return Stream.fromQueue(eventQueue).pipe(
        Stream.ensuring(
          Effect.sync(() => {
            activeEventSubscriptions--;
          }).pipe(
            Effect.andThen(options?.onStreamClose ?? Effect.void),
            Effect.andThen(Deferred.succeed(streamClosed, undefined)),
          ),
        ),
      );
    }),
  );

  const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: options?.getEnvironmentId ?? Effect.succeed(environmentId),
    getDescriptor: Effect.die("unused"),
  });

  const hostLayer = options?.hostLayer ?? OperationsSources.layerDisabled;
  const fullLayer = Operations.layer.pipe(
    Layer.provideMerge(
      OperationsRefreshHub.layerWithEvents(options?.domainEvents ?? defaultDomainEvents),
    ),
    Layer.provide(hostLayer),
    Layer.provide(envLayer),
    Layer.provideMerge(Sqlite.layerMemory),
  );

  const ctx = yield* Layer.build(fullLayer);
  const emit = (event: OrchestrationV2DomainEvent) => Queue.offer(eventQueue, event);
  return {
    ctx,
    emit,
    get eventSubscriptions() {
      return eventSubscriptions;
    },
    get activeEventSubscriptions() {
      return activeEventSubscriptions;
    },
    resetClosed: () =>
      Effect.gen(function* () {
        streamClosed = yield* Deferred.make<void>();
      }),
    awaitClosed: () => Deferred.await(streamClosed),
  };
});

it.effect("classifies every domain event explicitly and ignores streaming noise", () =>
  Effect.gen(function* () {
    expect(exhaustiveEventClassification).toBe(true);
    for (const type of relevantOperationsEventTypes) {
      expect(isRelevantOperationsEvent(fakeEvent(type))).toBe(true);
    }
    for (const type of ignoredEventTypes) {
      expect(isRelevantOperationsEvent(fakeEvent(type))).toBe(false);
    }
    expect(
      isRelevantOperationsEvent(fakeEvent("turn-item.updated", { type: "secret_request" })),
    ).toBe(true);
    expect(
      isRelevantOperationsEvent(fakeEvent("turn-item.updated", { type: "link_request" })),
    ).toBe(true);
    for (const noisy of ["command_execution", "agent_message", "reasoning", "file_change"]) {
      expect(isRelevantOperationsEvent(fakeEvent("turn-item.updated", { type: noisy }))).toBe(
        false,
      );
    }
    expect(isRelevantOperationsEvent(fakeEvent("thread.model-selection-updated"))).toBe(true);
    expect(isRelevantOperationsEvent(fakeEvent("thread.provider-switched"))).toBe(true);
    expect(
      isRelevantOperationsEvent(fakeEvent("node.updated", { kind: "root_turn", runId: null })),
    ).toBe(true);
    expect(
      isRelevantOperationsEvent(fakeEvent("node.updated", { kind: "root_turn", runId: "run-1" })),
    ).toBe(false);
    expect(
      isRelevantOperationsEvent(fakeEvent("node.updated", { kind: "tool_call", runId: null })),
    ).toBe(false);
    // F-3: pinning a settled failed thread and rare thread mutations that change updatedAt/settledAt.
    for (const type of [
      "thread.pinned",
      "thread.unpinned",
      "thread.pin-reordered",
      "thread.snoozed",
      "thread.unsnoozed",
      "thread.auto-settle-set",
      "thread.tags-updated",
      "thread.issue-synced",
      "thread.runtime-mode-updated",
      "thread.interaction-mode-updated",
      "thread.guest-share-updated",
    ] as const) {
      expect(isRelevantOperationsEvent(fakeEvent(type))).toBe(true);
    }

    const harness = yield* makeHarness();
    yield* Effect.gen(function* () {
      const sql = yield* setupDb();
      const operations = yield* Operations.OperationsService;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('t-pin', 'proj-a', 'Settled Failed', 'codex', 'local', 'default', ${nowIso}, ${nowIso},
          ${JSON.stringify({ settledOverride: "settled", settledAt: nowIso })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('r-pin', 't-pin', 1, 'codex', 'failed', ${nowIso}, ${nowIso}, '{}')
      `;
      const updates = yield* operations
        .subscribe({ updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }));
      const hello = yield* Queue.take(updates);
      expect(hello._tag).toBe("hello");
      // Drain initial attach-sync invalidation (F-2) before checking streaming silence.
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(updates);

      for (let i = 0; i < 20; i++) {
        yield* harness.emit(fakeEvent("message.updated"));
        yield* harness.emit(fakeEvent("provider-turn.updated"));
        yield* harness.emit(fakeEvent("turn-item.updated", { type: "command_execution" }));
      }
      yield* TestClock.adjust("6 seconds");
      expect(yield* Queue.poll(updates)).toEqual(Option.none());

      yield* harness.emit(fakeEvent("turn-item.updated", { type: "secret_request" }));
      yield* TestClock.adjust("2 seconds");
      const update = yield* Queue.take(updates);
      expect(update._tag).toBe("update");
      expect(update.revision).toBeGreaterThan(hello.revision);

      // Pinning the settled failed thread clears settledOverride/settledAt and emits thread.pinned.
      const beforePin = yield* operations.getView({ view: "kanban" });
      expect(beforePin._tag === "kanban" ? beforePin.columns.completed.items.length : -1).toBe(1);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${JSON.stringify({ settledOverride: "active", settledAt: null })}
        WHERE thread_id = 't-pin'
      `;
      yield* harness.emit(fakeEvent("thread.pinned"));
      yield* TestClock.adjust("10 millis");
      yield* TestClock.adjust("2 seconds");
      const pinUpdate = yield* Queue.poll(updates);
      expect(Option.isSome(pinUpdate)).toBe(true);
      const afterPin = yield* operations.getView({ view: "kanban" });
      expect(afterPin._tag === "kanban" ? afterPin.columns.blocked.items.length : -1).toBe(1);
      expect(afterPin._tag === "kanban" ? afterPin.columns.completed.items.length : -1).toBe(0);
    }).pipe(Effect.provide(harness.ctx));
  }).pipe(Effect.scoped),
);

it.effect(
  "coalesces bursts to 2s trailing, caps steady streams at 5s, and drops stale slow frames",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_797_000_000_000);
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;

        // Legacy subscriber without updates sends one hello, ends, and starts no watcher.
        const legacy = yield* operations.subscribe({}).pipe(Stream.runCollect);
        expect(legacy).toHaveLength(1);
        expect(legacy[0]).toMatchObject({ _tag: "hello", revision: 1_797_000_000_000 });
        expect(harness.eventSubscriptions).toBe(0);

        // First updates:true subscriber starts ONE watcher and bumps revision after quiet period.
        const sub1Scope = yield* Scope.make();
        const sub1 = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(sub1Scope));
        const hello1 = yield* Queue.take(sub1);
        expect(hello1.revision).toBeGreaterThan(1_797_000_000_000);
        expect(harness.eventSubscriptions).toBe(1);

        // Burst: events at t=0, +1s, +1.5s emit ONE update at +3.5s (not at +2s or +3.4s).
        yield* harness.emit(fakeEvent("thread.created"));
        yield* TestClock.adjust("1 second");
        yield* harness.emit(fakeEvent("run.updated"));
        yield* TestClock.adjust("500 millis");
        yield* harness.emit(fakeEvent("thread.metadata-updated"));
        yield* TestClock.adjust("1900 millis");
        expect(yield* Queue.poll(sub1)).toEqual(Option.none());
        yield* TestClock.adjust("100 millis");
        const burstUpdate = yield* Queue.take(sub1);
        expect(burstUpdate).toEqual({ _tag: "update", revision: expect.any(Number) });
        expect(burstUpdate.revision).toBeGreaterThan(hello1.revision);
        expect(yield* Queue.poll(sub1)).toEqual(Option.none());

        // Steady stream every 1s still emits at 5s and 10s.
        let lastRev = burstUpdate.revision;
        for (let sec = 0; sec < 5; sec++) {
          yield* harness.emit(fakeEvent("run.updated"));
          yield* TestClock.adjust("1 second");
        }
        const cap1 = yield* Queue.take(sub1);
        expect(cap1.revision).toBeGreaterThan(lastRev);
        lastRev = cap1.revision;
        for (let sec = 0; sec < 5; sec++) {
          yield* harness.emit(fakeEvent("run.updated"));
          yield* TestClock.adjust("1 second");
        }
        const cap2 = yield* Queue.take(sub1);
        expect(cap2.revision).toBeGreaterThan(lastRev);

        // Slow subscriber keeps only the newest revision without blocking a fast subscriber.
        const slowScope = yield* Scope.make();
        const slowFiber = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkIn(slowScope));
        expect(harness.eventSubscriptions).toBe(1);

        // Push 3 distinct updates while slow subscriber only pulls 1 after hello.
        let newestRev = cap2.revision;
        for (let round = 0; round < 3; round++) {
          yield* harness.emit(fakeEvent("thread.settled"));
          yield* TestClock.adjust("2 seconds");
          const fast = yield* Queue.take(sub1);
          expect(fast.revision).toBeGreaterThan(newestRev);
          newestRev = fast.revision;
        }

        // Close slow subscriber (second viewer) -> watcher stays active for sub1.
        const slowFrames = yield* Fiber.join(slowFiber);
        yield* Scope.close(slowScope, Exit.void);
        expect(slowFrames[0]?._tag).toBe("hello");
        expect(slowFrames[1]?._tag).toBe("update");
        expect(harness.activeEventSubscriptions).toBe(1);

        // Slow pull via Stream.toQueue with capacity 1 verifies latest-only semantics directly:
        // Pause taking from sub1 across 3 updates using an unpolled Stream.take(1) after updates.
        const sub2Scope = yield* Scope.make();
        const sub2Stream = operations.subscribe({ updates: true });
        const pull = yield* Stream.toPull(sub2Stream).pipe(Scope.provide(sub2Scope));
        const sub2Hello = yield* pull;
        expect(sub2Hello).toMatchObject([{ _tag: "hello" }]);
        let latest = newestRev;
        for (let round = 0; round < 3; round++) {
          yield* harness.emit(fakeEvent("thread.unsettled"));
          yield* TestClock.adjust("2 seconds");
          const fast = yield* Queue.take(sub1);
          latest = fast.revision;
        }
        const slowNext = yield* pull;
        expect(slowNext).toEqual([{ _tag: "update", revision: latest }]);

        // Leaving both subscribers stops watcher immediately, and rejoining after quiet bumps revision.
        yield* Scope.close(sub2Scope, Exit.void);
        expect(harness.activeEventSubscriptions).toBe(1);
        yield* Scope.close(sub1Scope, Exit.void);
        yield* harness.awaitClosed();
        expect(harness.activeEventSubscriptions).toBe(0);

        const rejoinScope = yield* Scope.make();
        const rejoin = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(rejoinScope));
        const rejoinHello = yield* Queue.take(rejoin);
        expect(rejoinHello.revision).toBeGreaterThan(latest);
        yield* Scope.close(rejoinScope, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect(
  "triggers updates on relay expiry, subscribed window cutoffs, and 10s relay table edits",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
        const nowIso = iso(startMs);
        const expiringSoonIso = iso(startMs - 86_400_000 + 8_000);

        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES
          ('t-relay', 'proj-a', 'Relay Thread', 'codex', 'local', 'default', ${nowIso}, ${nowIso}, '{}'),
          ('t-done', 'proj-a', 'Done Thread', 'codex', 'local', 'default', ${expiringSoonIso}, ${expiringSoonIso},
           ${JSON.stringify({ settledOverride: "settled", settledAt: expiringSoonIso })})
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('r-done', 't-done', 1, 'codex', 'completed', ${expiringSoonIso}, ${expiringSoonIso}, '{}')
      `;
        yield* sql`
        INSERT INTO g3_desk_card_relays
          (environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation, card_kind,
           origin_id, origin_revision, desk_thread_id, desk_generation, state, fallback_deadline_at,
           expires_at, expires_at_ms, answer_provenance_json, updated_at)
        VALUES (${environmentId}, 'h-exp', 'proj-a', 'item-1', 't-relay', 'g1', 'relayed_question',
          'orig-1', 1, 'desk-1', 1, 'attached_to_desk', ${startMs + 30_000},
          ${iso(startMs + 4_000)}, ${startMs + 4_000}, '{"secret":"SENTINEL_PAYLOAD"}', ${nowIso})
      `;

        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ projectId: projectA, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        const hello = yield* Queue.take(updates);
        expect(hello._tag).toBe("hello");

        const initial = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(initial.rollup.openDecisionCount).toBe(1);
        expect(initial.rollup.progress?.doneInWindow).toBe(1);

        // Drain initial attach-sync invalidation at +2s, then F6(b) relay expires at +4s with NO domain event.
        yield* TestClock.adjust("2 seconds");
        const attachUpdate = yield* Queue.take(updates);
        expect(attachUpdate.revision).toBeGreaterThan(hello.revision);
        yield* TestClock.adjust("1999 millis");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());
        yield* TestClock.adjust("1 millis");
        const expiryUpdate = yield* Queue.take(updates);
        expect(expiryUpdate._tag).toBe("update");
        expect(expiryUpdate.revision).toBeGreaterThan(attachUpdate.revision);

        // Re-reading at +4s sees expired relay gone; also insert a relay expiring in 200ms to prove 1s floor.
        yield* sql`
        INSERT INTO g3_desk_card_relays
          (environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation, card_kind,
           origin_id, origin_revision, desk_thread_id, desk_generation, state, fallback_deadline_at,
           expires_at, expires_at_ms, updated_at)
        VALUES (${environmentId}, 'h-min', 'proj-a', 'item-2', 't-relay', 'g1', 'relayed_question',
          'orig-2', 1, 'desk-1', 1, 'attached_to_desk', ${startMs + 30_000},
          ${iso(startMs + 4_200)}, ${startMs + 4_200}, ${nowIso})
      `;
        const afterExpiry = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(afterExpiry.rollup.openDecisionCount).toBe(1);
        expect(afterExpiry.rollup.progress?.doneInWindow).toBe(1);

        // Minimum 1s floor: 200ms away does NOT fire at +4.2s, fires at +5.0s.
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());
        yield* TestClock.adjust("800 millis");
        const floorUpdate = yield* Queue.take(updates);
        expect(floorUpdate.revision).toBeGreaterThan(expiryUpdate.revision);

        // Re-reading at +5s sees h-min expired and re-arms timer for t-done leaving 24h window at +8001ms.
        const afterFloor = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(afterFloor.rollup.openDecisionCount).toBe(0);
        expect(afterFloor.rollup.progress?.doneInWindow).toBe(1);

        // B's earlier cutoff belongs only to the unfiltered read.
        const otherDoneIso = iso(startMs - 86_400_000 + 6_500);
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-done-b', 'proj-b', 'Done in B', 'codex', 'local', 'default', ${otherDoneIso}, ${otherDoneIso},
            ${JSON.stringify({ settledOverride: "settled", settledAt: otherDoneIso })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('r-done-b', 't-done-b', 1, 'codex', 'completed', ${otherDoneIso}, ${otherDoneIso}, '{}')
        `;
        const allBeforeDrop = yield* operations.getSummary({ window: "24h" });
        expect(allBeforeDrop.rollup.progress?.doneInWindow).toBe(2);
        yield* TestClock.adjust("1501 millis");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());
        const allAfterDrop = yield* operations.getSummary({ window: "24h" });
        expect(allAfterDrop.revision).toBe(allBeforeDrop.revision);
        expect(allAfterDrop.rollup.progress?.doneInWindow).toBe(1);

        // A's item leaves the window at +8001ms and raises a revision.
        yield* TestClock.adjust("1499 millis");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());
        yield* TestClock.adjust("1 millis");
        const lookbackUpdate = yield* Queue.take(updates);
        expect(lookbackUpdate.revision).toBeGreaterThan(floorUpdate.revision);
        const afterDrop = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(afterDrop.rollup.progress?.doneInWindow).toBe(0);

        // Direct Desk relay write with NO domain event is caught by the 10s table signature check (+2s coalesce).
        yield* sql`
        INSERT INTO g3_desk_card_relays
          (environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation, card_kind,
           origin_id, origin_revision, desk_thread_id, desk_generation, state, fallback_deadline_at, updated_at)
        VALUES (${environmentId}, 'h-poll', 'proj-a', 'item-3', 't-relay', 'g1', 'relayed_question',
          'orig-3', 1, 'desk-1', 1, 'attached_to_desk', ${startMs + 60_000}, ${iso(startMs + 8_001)})
      `;
        yield* TestClock.adjust("4 seconds");
        const pollUpdate = yield* Queue.take(updates);
        expect(pollUpdate.revision).toBeGreaterThan(lookbackUpdate.revision);

        // F-5: finished row with unresolved PR sits in Pending until crossing 24h cutoff, then drops with no event.
        const nowAfterPoll = yield* Clock.currentTimeMillis;
        const unresolvedIso = iso(nowAfterPoll - 86_400_000 + 6_000);
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-unres', 'proj-a', 'Unresolved PR', 'codex', 'local', 'default', ${unresolvedIso}, ${unresolvedIso},
            ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "owner/repo",
                  number: 901,
                  url: "https://github.com/owner/repo/pull/901",
                  source: "manual",
                  snapshot: null,
                },
              ],
            })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('r-unres', 't-unres', 1, 'codex', 'completed', ${unresolvedIso}, ${unresolvedIso}, '{}')
        `;
        yield* harness.emit(fakeEvent("thread.created"));
        yield* TestClock.adjust("10 millis");
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(updates);
        const beforeUnres = yield* operations.getView({
          projectId: projectA,
          window: "24h",
          view: "kanban",
        });
        expect(beforeUnres._tag === "kanban" ? beforeUnres.columns.pending.items.length : -1).toBe(
          1,
        );
        yield* TestClock.adjust("4 seconds");
        const unresDrop = yield* Queue.poll(updates);
        expect(Option.isSome(unresDrop)).toBe(true);
        const afterUnres = yield* operations.getView({
          projectId: projectA,
          window: "24h",
          view: "kanban",
        });
        expect(afterUnres._tag === "kanban" ? afterUnres.columns.pending.items.length : -1).toBe(0);

        // F-5 loader cut-off deadline: unbound row with unrecognized run status appears in Pending
        // (neither Completed nor finishedUnresolved) and drops out at updated_at + 24h + 1ms with no event.
        const nowBeforeLoaderDrop = yield* Clock.currentTimeMillis;
        const loaderDropIso = iso(nowBeforeLoaderDrop - 86_400_000 + 6_000);
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-loader-drop', 'proj-a', 'Unknown Run Status', 'codex', 'local', 'default', ${loaderDropIso}, ${loaderDropIso}, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('r-loader-drop', 't-loader-drop', 1, 'codex', 'future_status', ${loaderDropIso}, ${loaderDropIso}, '{}')
        `;
        yield* harness.emit(fakeEvent("thread.created"));
        yield* TestClock.adjust("10 millis");
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(updates);
        const beforeLoaderDrop = yield* operations.getView({
          projectId: projectA,
          window: "24h",
          view: "kanban",
        });
        expect(
          beforeLoaderDrop._tag === "kanban" ? beforeLoaderDrop.columns.pending.items.length : -1,
        ).toBe(1);
        yield* TestClock.adjust("4 seconds");
        const loaderDropUpdate = yield* Queue.poll(updates);
        expect(Option.isSome(loaderDropUpdate)).toBe(true);
        const afterLoaderDrop = yield* operations.getView({
          projectId: projectA,
          window: "24h",
          view: "kanban",
        });
        expect(
          afterLoaderDrop._tag === "kanban" ? afterLoaderDrop.columns.pending.items.length : -1,
        ).toBe(0);

        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect("keeps the pre-read revision when a change lands during a Summary read", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let holdRead = false;
    const harness = yield* makeHarness({
      hostLayer: Layer.effect(
        OperationsSources.OperationsSources,
        Effect.map(OperationsSources.OperationsSources, (host) => ({
          ...host,
          projects: () =>
            Effect.suspend(() =>
              holdRead
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
                : Effect.void,
            ).pipe(Effect.andThen(host.projects())),
        })),
      ).pipe(Layer.provide(OperationsSources.layerDisabled)),
    });
    yield* Effect.gen(function* () {
      yield* setupDb();
      const operations = yield* Operations.OperationsService;
      const subScope = yield* Scope.make();
      const updates = yield* operations
        .subscribe({ updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      yield* Queue.take(updates);
      yield* TestClock.adjust("2 seconds");
      const before = yield* Queue.take(updates);

      holdRead = true;
      const read = yield* operations
        .getSummary({})
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(entered);
      yield* harness.emit(fakeEvent("thread.created"));
      yield* TestClock.adjust("10 millis");
      yield* TestClock.adjust("2 seconds");
      const update = yield* Queue.take(updates);
      expect(update.revision).toBeGreaterThan(before.revision);

      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(read)).revision).toBe(before.revision);
      expect((yield* operations.getSummary({})).revision).toBe(update.revision);
      for (const view of ["overview", "kanban", "workers", "blockers"] as const) {
        expect((yield* operations.getView({ view })).revision).toBe(update.revision);
      }
      yield* Scope.close(subScope, Exit.void);
    }).pipe(Effect.provide(harness.ctx));
  }).pipe(Effect.scoped),
);

it.effect("leaves host board reads idle when host sources are disabled", () =>
  Effect.gen(function* () {
    let boardCalls = 0;
    const hostLayer = Layer.succeed(OperationsSources.OperationsSources, {
      projects: () => Effect.succeed({ kind: "not_configured" }),
      observeBoard: () =>
        Effect.sync(() => {
          boardCalls++;
          return null;
        }),
      readBoard: () =>
        Effect.sync(() => {
          boardCalls++;
          return { kind: "not_configured" } as const;
        }),
    });
    const harness = yield* makeHarness({ hostLayer });
    yield* Effect.gen(function* () {
      yield* setupDb();
      const operations = yield* Operations.OperationsService;

      const subScope = yield* Scope.make();
      const updates = yield* operations
        .subscribe({ projectId: projectA, updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      yield* Queue.take(updates);

      // Host sources off -> advancing 180s never runs observeBoard or readBoard.
      yield* TestClock.adjust("180 seconds");
      expect(boardCalls).toBe(0);
      yield* Scope.close(subScope, Exit.void);
    }).pipe(Effect.provide(harness.ctx));
  }).pipe(Effect.scoped),
);

// Type check that OperationsStreamEvent accepts both hello and update.
const _assertEventType = (e: OperationsStreamEvent) => e._tag;
void _assertEventType;

it.effect("resubscribes with backoff and marks dirty when domainEvents ends or fails", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const end1 = yield* Deferred.make<void>();
    const fail2 = yield* Deferred.make<void>();
    const fail3 = yield* Deferred.make<void>();
    const fail4 = yield* Deferred.make<void>();
    const liveQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const warnings: string[] = [];

    const domainEvents = Stream.unwrap(
      Effect.sync(() => {
        const n = ++attempts;
        if (n === 1) return Stream.fromEffect(Deferred.await(end1)).pipe(Stream.drain);
        if (n === 2)
          return Stream.fromEffect(
            Deferred.await(fail2).pipe(Effect.andThen(Effect.fail("PRIVATE_CAUSE_SECRET"))),
          ).pipe(Stream.drain);
        if (n === 3) {
          // Attaches quietly, then emits an event and fails before backoff can reset.
          return Stream.fromEffect(Deferred.await(fail3)).pipe(
            Stream.flatMap(() =>
              Stream.concat(
                Stream.make(fakeEvent("thread.created")),
                Stream.fail("PRIVATE_CAUSE_SECRET"),
              ),
            ),
          );
        }
        if (n === 4) {
          // Stays up >= 30s then fails -> resets backoff to 1s.
          return Stream.fromEffect(
            Deferred.await(fail4).pipe(Effect.andThen(Effect.fail("PRIVATE_CAUSE_SECRET"))),
          ).pipe(Stream.drain);
        }
        return Stream.fromQueue(liveQueue);
      }),
    );

    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(JSON.stringify(message));
    });

    const harness = yield* makeHarness({ domainEvents });
    yield* Effect.gen(function* () {
      yield* setupDb();
      const operations = yield* Operations.OperationsService;
      const subScope = yield* Scope.make();
      const updates = yield* operations
        .subscribe({ updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      const hello = yield* Queue.take(updates);
      expect(hello._tag).toBe("hello");
      expect(attempts).toBe(1);
      // Drain initial attach-sync update if emitted.
      yield* TestClock.adjust("2 seconds");
      yield* Queue.poll(updates);

      // Stream 1 ends cleanly -> logs warning (no raw cause text), marks dirty, resubscribes after 1s.
      yield* Deferred.succeed(end1, undefined);
      yield* TestClock.adjust("100 millis");
      expect(attempts).toBe(1);
      yield* TestClock.adjust("1 second");
      expect(attempts).toBe(2);
      yield* TestClock.adjust("2 seconds");
      const afterEnd = yield* Queue.poll(updates);
      expect(Option.isSome(afterEnd)).toBe(true);
      if (Option.isSome(afterEnd)) expect(afterEnd.value.revision).toBeGreaterThan(hello.revision);

      // Stream 2 fails and retries after a 2s backoff.
      yield* Deferred.succeed(fail2, undefined);
      yield* TestClock.adjust("1100 millis");
      expect(attempts).toBe(2);
      yield* TestClock.adjust("900 millis");
      yield* Queue.poll(updates);
      yield* TestClock.adjust("200 millis");
      expect(attempts).toBe(3);
      yield* TestClock.adjust("2 seconds");
      yield* Queue.poll(updates);

      // Stream 3 emitted an event and fails after <30s -> backoff MUST keep growing to 4s (not reset to 1s).
      yield* Deferred.succeed(fail3, undefined);
      yield* TestClock.adjust("2100 millis");
      expect(attempts).toBe(3);
      const failureUpdate = Option.getOrThrow(yield* Queue.poll(updates));
      yield* TestClock.adjust("2 seconds");
      expect(attempts).toBe(4);
      // Quiet reattach signals changes that may have occurred during backoff.
      yield* TestClock.adjust("2 seconds");
      const attachUpdate = Option.getOrThrow(yield* Queue.poll(updates));
      expect(attachUpdate.revision).toBeGreaterThan(failureUpdate.revision);

      // Stream 4 stays up >= 30s then fails -> backoff resets to 1s!
      yield* TestClock.adjust("30 seconds");
      yield* Deferred.succeed(fail4, undefined);
      yield* TestClock.adjust("1100 millis");
      expect(attempts).toBe(5);
      yield* TestClock.adjust("2 seconds");
      yield* Queue.poll(updates);

      // No warning leaked raw Cause.pretty error detail.
      expect(warnings.length).toBeGreaterThanOrEqual(4);
      for (const line of warnings) expect(line).not.toContain("PRIVATE_CAUSE_SECRET");

      // Stream 5 delivers live events normally.
      yield* Queue.offer(liveQueue, fakeEvent("thread.created"));
      yield* TestClock.adjust("10 millis");
      yield* TestClock.adjust("2 seconds");
      const liveUpdate = yield* Queue.poll(updates);
      expect(Option.isSome(liveUpdate)).toBe(true);

      // Leaving stops resubscription.
      yield* Scope.close(subScope, Exit.void);
      yield* TestClock.adjust("60 seconds");
      expect(attempts).toBe(5);
    }).pipe(Effect.provide(harness.ctx), Effect.provide(Logger.layer([logger])));
  }).pipe(Effect.scoped),
);

it.effect("serializes last-viewer shutdown against a joining viewer", () =>
  Effect.gen(function* () {
    const shutdownEntered = yield* Deferred.make<void>();
    const shutdownGate = yield* Deferred.make<void>();
    let gateShutdownOnce = true;

    const harness = yield* makeHarness({
      onStreamClose: Effect.suspend(() => {
        if (!gateShutdownOnce) return Effect.void;
        gateShutdownOnce = false;
        return Deferred.succeed(shutdownEntered, undefined).pipe(
          Effect.andThen(Deferred.await(shutdownGate)),
        );
      }),
    });

    yield* Effect.gen(function* () {
      yield* setupDb();
      const operations = yield* Operations.OperationsService;
      const hub = yield* OperationsRefreshHub.OperationsRefreshHub;

      // Viewer 1 joins and drains its initial attach invalidation.
      const sub1Scope = yield* Scope.make();
      const sub1 = yield* operations
        .subscribe({ updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(sub1Scope));
      yield* Queue.take(sub1);
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(sub1);

      // Viewer 1 leaves -> blocked inside Scope.close at shutdownGate.
      const close1 = yield* Scope.close(sub1Scope, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(shutdownEntered);

      // Viewer 2 joins while Viewer 1 is still shutting down.
      const sub2Scope = yield* Scope.make();
      const sub2Fiber = yield* operations
        .subscribe({ projectId: projectA, updates: true })
        .pipe(
          Stream.toQueue({ capacity: "unbounded" }),
          Scope.provide(sub2Scope),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* TestClock.adjust("10 millis");

      yield* Deferred.succeed(shutdownGate, undefined);
      yield* Fiber.join(close1);
      const sub2 = yield* Fiber.join(sub2Fiber);
      const hello2 = yield* Queue.take(sub2);
      expect(hello2._tag).toBe("hello");
      expect(harness.activeEventSubscriptions).toBe(1);
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(sub2);

      // Viewer 2's watcher survives and delivers subsequent domain events.
      yield* harness.emit(fakeEvent("thread.created"));
      yield* TestClock.adjust("10 millis");
      yield* TestClock.adjust("2 seconds");
      const arrived = yield* Queue.take(sub2);
      expect(arrived._tag).toBe("update");

      yield* hub.observeTimerHint({
        focus: projectA,
        window: "24h",
        expiry: (yield* Clock.currentTimeMillis) + 1_000,
        drop: null,
      });
      yield* Scope.close(sub2Scope, Exit.void);
      expect(harness.activeEventSubscriptions).toBe(0);
      yield* TestClock.adjust("35 seconds");
      expect(hub.currentRevision()).toBe(arrived.revision);
    }).pipe(Effect.provide(harness.ctx));
  }).pipe(Effect.scoped),
);

it.effect("rolls back a failed first subscription so the next viewer starts cleanly", () =>
  Effect.gen(function* () {
    let envCalls = 0;
    const harness = yield* makeHarness({
      getEnvironmentId: Effect.suspend(() =>
        ++envCalls === 1 ? Effect.die("env-defect") : Effect.succeed(environmentId),
      ),
    });

    yield* Effect.gen(function* () {
      yield* setupDb();
      const hub = yield* OperationsRefreshHub.OperationsRefreshHub;

      // First subscription dies inside register -> must leave zero subscribers and zero watchers.
      const failed = yield* Effect.exit(
        hub
          .subscribe({}, Effect.succeed({ revision: hub.currentRevision() }))
          .pipe(Stream.runCollect),
      );
      expect(Exit.isFailure(failed)).toBe(true);
      expect(harness.activeEventSubscriptions).toBe(0);

      // Next subscription starts watchers cleanly and cleans up on close.
      const subScope = yield* Scope.make();
      const sub = yield* hub
        .subscribe(
          {},
          Effect.sync(() => ({ revision: hub.currentRevision() })),
        )
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      const hello = yield* Queue.take(sub);
      expect(hello.revision).toBe(hub.currentRevision());
      expect(harness.activeEventSubscriptions).toBe(1);

      yield* Scope.close(subScope, Exit.void);
      expect(harness.activeEventSubscriptions).toBe(0);
    }).pipe(Effect.provide(harness.ctx));
  }).pipe(Effect.scoped),
);

it.effect("delivers coalesced updates within 5s even when wall clock steps backward", () =>
  Effect.gen(function* () {
    const baseClock = yield* Clock.Clock;
    let wallOffsetMs = 0;
    const shiftClock: Clock.Clock = {
      ...baseClock,
      currentTimeMillis: Effect.map(baseClock.currentTimeMillis, (ms) => ms + wallOffsetMs),
      currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallOffsetMs,
      currentTimeNanos: Effect.map(
        baseClock.currentTimeNanos,
        (ns) => ns + BigInt(wallOffsetMs) * 1_000_000n,
      ),
      currentTimeNanosUnsafe: () =>
        baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
    };

    yield* Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-20T01:00:00.000Z"));
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        const hello = yield* Queue.take(updates);
        // Drain initial attach-sync update if present.
        yield* TestClock.adjust("2 seconds");
        const baseRev = Option.match(yield* Queue.poll(updates), {
          onNone: () => hello.revision,
          onSome: (u) => u.revision,
        });

        // Mark dirty, then roll wall clock back 1 hour while monotonic clock and sleeps keep advancing.
        yield* harness.emit(fakeEvent("thread.created"));
        yield* TestClock.adjust("100 millis");
        wallOffsetMs = -3_600_000;
        yield* TestClock.adjust("5 seconds");
        const rolled = yield* Queue.poll(updates);
        expect(Option.isSome(rolled)).toBe(true);
        if (Option.isSome(rolled)) expect(rolled.value.revision).toBeGreaterThan(baseRev);
        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.provideService(Clock.Clock, shiftClock));
  }).pipe(Effect.scoped),
);

it.effect("preserves a new viewer's board refresh during last-viewer shutdown", () =>
  Effect.gen(function* () {
    const shutdownEntered = yield* Deferred.make<void>();
    const shutdownGate = yield* Deferred.make<void>();
    let gateShutdownOnce = true;

    let readCount = 0;
    const interruptedReads: number[] = [];
    const gate1 = yield* Deferred.make<void>();
    const gate2 = yield* Deferred.make<void>();

    const hostLayer = Layer.effect(
      OperationsSources.OperationsSources,
      Effect.gen(function* () {
        const schedule = yield* OperationsSources.makeBoardScheduler(
          (_envId, projectId) =>
            Effect.gen(function* () {
              const n = ++readCount;
              yield* Deferred.await(n === 1 ? gate1 : gate2).pipe(
                Effect.onInterrupt(() => Effect.sync(() => void interruptedReads.push(n))),
              );
              return { kind: "success" as const, board: makeBoardJson(projectId, `run-${n}`) };
            }),
          () => 0.5,
        );
        return OperationsSources.OperationsSources.of({
          projects: () =>
            Effect.succeed({
              kind: "registered" as const,
              projects: new Map([[projectA, { projectId: projectA, shortName: "A" }]]),
              members: new Map(),
            }),
          readBoard: schedule,
          observeBoard: schedule.observeBoard,
          boardUpdates: schedule.boardUpdates,
          cancelBackgroundRefreshes: schedule.cancelBackgroundRefreshes,
        });
      }),
    );

    const harness = yield* makeHarness({
      hostLayer,
      onStreamClose: Effect.suspend(() => {
        if (!gateShutdownOnce) return Effect.void;
        gateShutdownOnce = false;
        return Deferred.succeed(shutdownEntered, undefined).pipe(
          Effect.andThen(Deferred.await(shutdownGate)),
        );
      }),
    });

    yield* Effect.gen(function* () {
      yield* setupDb();
      const operations = yield* Operations.OperationsService;

      // Viewer 1 joins unfiltered (180s interval) and finishes board read #1; at +65s it is still fresh for Viewer 1 but stale for a focused Viewer 2 (60s).
      const sub1Scope = yield* Scope.make();
      const sub1 = yield* operations
        .subscribe({ updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(sub1Scope));
      yield* Queue.take(sub1);
      yield* Deferred.succeed(gate1, undefined);
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(sub1);
      expect(readCount).toBe(1);
      yield* TestClock.adjust("65 seconds");
      expect(readCount).toBe(1);

      // Viewer 1 leaves -> blocked inside Scope.close at shutdownGate.
      const close1 = yield* Scope.close(sub1Scope, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(shutdownEntered);

      // Viewer 2 joins while Viewer 1 is still shutting down.
      const sub2Scope = yield* Scope.make();
      const sub2Fiber = yield* operations
        .subscribe({ projectId: projectA, updates: true })
        .pipe(
          Stream.toQueue({ capacity: "unbounded" }),
          Scope.provide(sub2Scope),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* TestClock.adjust("10 millis");

      // Release Viewer 1's shutdown -> Viewer 1 must NOT cancel Viewer 2's board refresh.
      yield* Deferred.succeed(shutdownGate, undefined);
      yield* Fiber.join(close1);
      const sub2 = yield* Fiber.join(sub2Fiber);
      const hello2 = yield* Queue.take(sub2);
      expect(hello2._tag).toBe("hello");
      expect(harness.activeEventSubscriptions).toBe(1);
      yield* TestClock.adjust("10 millis");

      // Viewer 2's board refresh must survive and deliver its update.
      const activeRead = readCount;
      expect(activeRead).toBe(2);
      expect(interruptedReads).not.toContain(activeRead);
      yield* Deferred.succeed(gate2, undefined);
      yield* TestClock.adjust("10 millis");
      yield* TestClock.adjust("2 seconds");
      const arrived = yield* Queue.poll(sub2);
      expect(Option.isSome(arrived)).toBe(true);

      yield* Scope.close(sub2Scope, Exit.void);
    }).pipe(Effect.provide(harness.ctx));
  }).pipe(Effect.scoped),
);

const insertRelay = (
  sql: SqlClient.SqlClient,
  handoffKey: string,
  expiresAtMs: number,
  nowIso: string,
  projectId: ProjectId = projectA,
) =>
  sql`
    INSERT INTO g3_desk_card_relays
      (environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation, card_kind,
       origin_id, origin_revision, desk_thread_id, desk_generation, state, fallback_deadline_at,
       expires_at, expires_at_ms, updated_at)
    VALUES (${environmentId}, ${handoffKey}, ${projectId}, ${`item-${handoffKey}`}, 't-relay', 'g1',
      'relayed_question', ${`orig-${handoffKey}`}, 1, 'desk-1', 1, 'attached_to_desk',
      ${expiresAtMs + 30_000}, ${DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs))},
      ${expiresAtMs}, ${nowIso})
  `;

const insertCompletedThread = (
  sql: SqlClient.SqlClient,
  threadId: string,
  completedAtMs: number,
  projectId: ProjectId = projectA,
) => {
  const completedIso = DateTime.formatIso(DateTime.makeUnsafe(completedAtMs));
  return Effect.all([
    sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${threadId}, ${projectId}, ${threadId}, 'codex', 'local', 'default', ${completedIso}, ${completedIso},
        ${JSON.stringify({ settledOverride: "settled", settledAt: completedIso })})
    `,
    sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${`r-${threadId}`}, ${threadId}, 1, 'codex', 'completed', ${completedIso}, ${completedIso}, '{}')
    `,
  ]).pipe(Effect.asVoid);
};

it.effect.each([
  {
    name: "relay expiry",
    seed: (sql: SqlClient.SqlClient, startMs: number, nowIso: string) =>
      Effect.all([
        sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-relay', 'proj-a', 'Relay Thread', 'codex', 'local', 'default', ${nowIso}, ${nowIso}, '{}')
        `,
        insertRelay(sql, "h-1", startMs + 4_000, nowIso),
        insertRelay(sql, "h-2", startMs + 4_500, nowIso),
      ]).pipe(Effect.asVoid),
    count: (
      summary: Effect.Success<ReturnType<Operations.OperationsService["Service"]["getSummary"]>>,
    ) => summary.rollup.openDecisionCount,
  },
  {
    name: "24h window drop",
    seed: (sql: SqlClient.SqlClient, startMs: number) =>
      Effect.all([
        insertCompletedThread(sql, "t-done-1", startMs - 86_400_000 + 3_999),
        insertCompletedThread(sql, "t-done-2", startMs - 86_400_000 + 4_499),
      ]).pipe(Effect.asVoid),
    count: (
      summary: Effect.Success<ReturnType<Operations.OperationsService["Service"]["getSummary"]>>,
    ) => summary.rollup.progress?.doneInWindow ?? null,
  },
] as const)(
  "keeps a pending floor deadline when another viewer re-reads after expiry ($name)",
  (row) =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(startMs));
        yield* row.seed(sql, startMs, nowIso);

        const scopeA = yield* Scope.make();
        const scopeB = yield* Scope.make();
        const subA = yield* operations
          .subscribe({ projectId: projectA, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeA));
        const subB = yield* operations
          .subscribe({ projectId: projectA, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeB));
        yield* Queue.take(subA);
        yield* Queue.take(subB);

        // Drain initial attach-sync invalidation at +2s, then first deadline fires at +4s.
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(subA);
        yield* Queue.take(subB);
        yield* TestClock.adjust("2 seconds");
        const firstA = yield* Queue.take(subA);
        yield* Queue.take(subB);

        // Viewer A re-reads 50ms later -> sees 1 remaining item expiring in 450ms (floor +5050ms).
        yield* TestClock.adjust("50 millis");
        const summaryA = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(row.count(summaryA)).toBe(1);

        // Second item expires at +4500ms; Viewer B re-reads at +4600ms and sees 0.
        yield* TestClock.adjust("550 millis");
        const summaryB = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(row.count(summaryB)).toBe(0);

        // Viewer A must still receive the floor update at +5050ms and then no re-arm loop.
        yield* TestClock.adjust("450 millis");
        const secondA = yield* Queue.poll(subA);
        expect(Option.isSome(secondA)).toBe(true);
        if (Option.isSome(secondA)) expect(secondA.value.revision).toBeGreaterThan(firstA.revision);
        const refreshedA = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(row.count(refreshedA)).toBe(0);

        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.poll(subA)).toEqual(Option.none());
        yield* Scope.close(scopeB, Exit.void);
        yield* Scope.close(scopeA, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect(
  "delivers an update when a client reads Summary 300ms before relay expiry then Blockers 400ms later",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(startMs));
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-relay', 'proj-a', 'Relay Thread', 'codex', 'local', 'default', ${nowIso}, ${nowIso}, '{}')
        `;
        yield* insertRelay(sql, "h-only", startMs + 2_300, nowIso);

        // Another viewer is already connected and past its attach-sync update.
        const otherScope = yield* Scope.make();
        const other = yield* operations
          .subscribe({ projectId: projectB, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(otherScope));
        yield* Queue.take(other);
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(other);

        // Client opens projectA 300ms before its only relay expires, reading Summary (sees 1).
        const clientScope = yield* Scope.make();
        const client = yield* operations
          .subscribe({ projectId: projectA, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(clientScope));
        const hello = yield* Queue.take(client);
        const before = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(before.rollup.openDecisionCount).toBe(1);

        // 400ms later (100ms after expiry), client reads Blockers view (empty) before the 1s floor.
        yield* TestClock.adjust("400 millis");
        const blockers = yield* operations.getView({
          projectId: projectA,
          window: "24h",
          view: "blockers",
        });
        expect(blockers._tag === "blockers" ? blockers.items.length : -1).toBe(0);

        // The 1s floor still fires 600ms later so Summary refreshes from 1 to 0.
        yield* TestClock.adjust("600 millis");
        const update = yield* Queue.poll(client);
        expect(Option.isSome(update)).toBe(true);
        if (Option.isSome(update)) expect(update.value.revision).toBeGreaterThan(hello.revision);
        const after = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(after.rollup.openDecisionCount).toBe(0);

        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.poll(client)).toEqual(Option.none());
        yield* Scope.close(clientScope, Exit.void);
        yield* Scope.close(otherScope, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect(
  "preserves memberProjectIds across hint merges and learns a later deadline after the kept floor fires",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      let registryAvailable = true;
      const ownerRecord = { projectId: projectA, shortName: "Project A" } as const;
      const hostLayer = Layer.succeed(OperationsSources.OperationsSources, {
        projects: () =>
          Effect.sync(() =>
            registryAvailable
              ? ({
                  kind: "registered",
                  projects: new Map([[projectA, ownerRecord]]),
                  members: new Map([[projectB, ownerRecord]]),
                } as const)
              : ({ kind: "failure", code: "invalid_registry" } as const),
          ),
        observeBoard: () => Effect.succeed(null),
        readBoard: () => Effect.succeed({ kind: "not_configured" } as const),
      });
      const harness = yield* makeHarness({ hostLayer });
      yield* Effect.gen(function* () {
        const sql = yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(startMs));
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-relay', 'proj-a', 'Relay Thread', 'codex', 'local', 'default', ${nowIso}, ${nowIso}, '{}')
        `;
        yield* insertRelay(sql, "h-m1", startMs + 4_000, nowIso);
        yield* insertRelay(sql, "h-m2", startMs + 4_500, nowIso);
        yield* insertRelay(sql, "h-m3", startMs + 9_000, nowIso);

        // Viewer A subscribes to member projectB (resolved to focus projectA with memberProjectIds=[projectB]).
        const scopeA = yield* Scope.make();
        const subA = yield* operations
          .subscribe({ projectId: projectB, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeA));
        yield* Queue.take(subA);

        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(subA);
        yield* TestClock.adjust("2 seconds");
        const first = yield* Queue.take(subA);

        // At +4050ms, member viewer re-reads -> sees h-m2 (+4500ms) and h-m3 (+9000ms), arming floor at +5050ms.
        yield* TestClock.adjust("50 millis");
        expect(
          (yield* operations.getSummary({ projectId: projectB, window: "24h" })).rollup
            .openDecisionCount,
        ).toBe(2);

        // At +4600ms, registry transiently fails (memberProjectIds=[]) and a focus read sees only later h-m3 (+9000ms).
        yield* TestClock.adjust("550 millis");
        registryAvailable = false;
        expect(
          (yield* operations.getSummary({ projectId: projectA, window: "24h" })).rollup
            .openDecisionCount,
        ).toBe(1);

        // Member viewer must still match the pending +4500ms deadline and get the +5050ms floor update.
        yield* TestClock.adjust("450 millis");
        const floorUpdate = yield* Queue.poll(subA);
        expect(Option.isSome(floorUpdate)).toBe(true);
        if (Option.isSome(floorUpdate))
          expect(floorUpdate.value.revision).toBeGreaterThan(first.revision);

        // Re-reading after the floor update learns the later h-m3 deadline (+9000ms) and fires on time.
        registryAvailable = true;
        expect(
          (yield* operations.getSummary({ projectId: projectB, window: "24h" })).rollup
            .openDecisionCount,
        ).toBe(1);
        yield* TestClock.adjust("3949 millis");
        expect(yield* Queue.poll(subA)).toEqual(Option.none());
        yield* TestClock.adjust("1 millis");
        const laterUpdate = yield* Queue.poll(subA);
        expect(Option.isSome(laterUpdate)).toBe(true);
        expect(
          (yield* operations.getSummary({ projectId: projectB, window: "24h" })).rollup
            .openDecisionCount,
        ).toBe(0);

        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.poll(subA)).toEqual(Option.none());
        yield* Scope.close(scopeA, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect("caps timer waits at 60s so a forward 1h wall-clock jump fires within 60s", () =>
  Effect.gen(function* () {
    const baseClock = yield* Clock.Clock;
    let wallOffsetMs = 0;
    const shiftClock: Clock.Clock = {
      ...baseClock,
      currentTimeMillis: Effect.map(baseClock.currentTimeMillis, (ms) => ms + wallOffsetMs),
      currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallOffsetMs,
      currentTimeNanos: Effect.map(
        baseClock.currentTimeNanos,
        (ns) => ns + BigInt(wallOffsetMs) * 1_000_000n,
      ),
      currentTimeNanosUnsafe: () =>
        baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
    };

    yield* Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T01:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(startMs));
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-relay', 'proj-a', 'Relay Thread', 'codex', 'local', 'default', ${nowIso}, ${nowIso}, '{}')
        `;
        yield* insertRelay(sql, "h-jump", startMs + 3_660_000, nowIso);

        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ projectId: projectA, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        yield* Queue.take(updates);
        yield* TestClock.adjust("2 seconds");
        const attach = yield* Queue.take(updates);

        // Jump wall clock forward 1 hour after 70s elapsed so wall time passes the 61m deadline.
        yield* TestClock.adjust("70 seconds");
        wallOffsetMs = 3_600_000;
        yield* TestClock.adjust("60 seconds");
        const jumpUpdate = yield* Queue.poll(updates);
        expect(Option.isSome(jumpUpdate)).toBe(true);
        if (Option.isSome(jumpUpdate))
          expect(jumpUpdate.value.revision).toBeGreaterThan(attach.revision);

        expect(
          (yield* operations.getSummary({ projectId: projectA, window: "24h" })).rollup
            .openDecisionCount,
        ).toBe(0);
        yield* TestClock.adjust("5 minutes");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());
        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.provideService(Clock.Clock, shiftClock));
  }).pipe(Effect.scoped),
);

it.effect("emits one update for a lone deadline and none on an early 60s timer wake", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-12-20T01:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const harness = yield* makeHarness();
    yield* Effect.gen(function* () {
      const sql = yield* setupDb();
      const operations = yield* Operations.OperationsService;
      const hub = yield* OperationsRefreshHub.OperationsRefreshHub;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(startMs));
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('t-relay', 'proj-a', 'Relay Thread', 'codex', 'local', 'default', ${nowIso}, ${nowIso}, '{}')
      `;
      yield* insertRelay(sql, "h-lone", startMs + 180_000, nowIso);

      const subScope = yield* Scope.make();
      const updates = yield* operations
        .subscribe({ projectId: projectA, window: "24h", updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      yield* Queue.take(updates);
      yield* TestClock.adjust("2 seconds");
      const attach = yield* Queue.take(updates);
      const revAfterAttach = hub.currentRevision();

      // Early 60s wake before the 180s deadline must raise no update and no revision bump.
      yield* TestClock.adjust("60 seconds");
      expect(yield* Queue.poll(updates)).toEqual(Option.none());
      expect(hub.currentRevision()).toBe(revAfterAttach);

      // The lone deadline fires once at +180s and then emits nothing further.
      yield* TestClock.adjust("118 seconds");
      const fired = yield* Queue.poll(updates);
      expect(Option.isSome(fired)).toBe(true);
      if (Option.isSome(fired)) expect(fired.value.revision).toBeGreaterThan(attach.revision);
      expect(yield* Queue.poll(updates)).toEqual(Option.none());
      expect(
        (yield* operations.getSummary({ projectId: projectA, window: "24h" })).rollup
          .openDecisionCount,
      ).toBe(0);

      const revAfterExpiry = hub.currentRevision();
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.poll(updates)).toEqual(Option.none());
      expect(hub.currentRevision()).toBe(revAfterExpiry);
      yield* Scope.close(subScope, Exit.void);
    }).pipe(Effect.provide(harness.ctx));
  }).pipe(Effect.scoped),
);

it.effect(
  "refreshes boards at 60s focused / 180s unfocused, notifies first/changed/freshness only, and stops at 0 viewers",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const reads: Array<{ projectId: ProjectId; at: number }> = [];
      let gateA = yield* Deferred.make<void>();
      let gateB = yield* Deferred.make<void>();
      let nextA:
        | { kind: "success"; board: ReturnType<typeof makeBoardJson> }
        | { kind: "failure"; code: "timeout" } = {
        kind: "success",
        board: makeBoardJson(projectA, "running"),
      };
      const nextB = { kind: "success" as const, board: makeBoardJson(projectB, "running") };
      let cancelledReads = 0;
      let registryReads = 0;

      const hostLayer = Layer.effect(
        OperationsSources.OperationsSources,
        Effect.gen(function* () {
          const schedule = yield* OperationsSources.makeBoardScheduler(
            (_, projectId) =>
              Effect.gen(function* () {
                reads.push({ projectId, at: yield* Clock.currentTimeMillis });
                const gate = projectId === projectA ? gateA : gateB;
                yield* Deferred.await(gate).pipe(
                  Effect.onInterrupt(() => Effect.sync(() => void cancelledReads++)),
                );
                return projectId === projectA ? nextA : nextB;
              }),
            () => 0.5,
          );
          return OperationsSources.OperationsSources.of({
            projects: () =>
              Effect.sync(() => {
                registryReads++;
                return {
                  kind: "registered",
                  projects: new Map([
                    [projectA, { projectId: projectA, shortName: "A" }],
                    [projectB, { projectId: projectB, shortName: "B" }],
                  ]),
                  members: new Map(),
                } as const;
              }),
            readBoard: schedule,
            observeBoard: schedule.observeBoard,
            boardUpdates: schedule.boardUpdates,
            cancelBackgroundRefreshes: schedule.cancelBackgroundRefreshes,
          });
        }),
      );

      const harness = yield* makeHarness({ hostLayer });
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;

        // Zero subscribers -> zero board commands.
        yield* TestClock.adjust("200 seconds");
        expect(reads).toEqual([]);

        // Subscribe focusing projectA -> starts cold reads for A and B.
        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ projectId: projectA, updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        const hello = yield* Queue.take(updates);
        expect(hello._tag).toBe("hello");
        expect(reads.map((r) => r.projectId).sort()).toEqual([projectA, projectB]);

        const beforeRequests = registryReads;
        const [cold, coldView] = yield* Effect.all(
          [
            operations.getSummary({ projectId: projectA }),
            operations.getView({ projectId: projectA, view: "kanban" }),
          ],
          { concurrency: "unbounded" },
        );
        expect(registryReads).toBe(beforeRequests + 2);
        expect(cold.rollup.progress).toBeNull();
        expect(coldView).toMatchObject({
          _tag: "kanban",
          columns: { running: { totalCount: null } },
        });
        expect(reads.map((r) => r.projectId).sort()).toEqual([projectA, projectB]);

        // First boards arrive -> raises revision!
        yield* Deferred.succeed(gateA, undefined);
        yield* Deferred.succeed(gateB, undefined);
        yield* TestClock.adjust("2 seconds");
        const firstArrival = yield* Queue.take(updates);
        expect(firstArrival.revision).toBeGreaterThan(hello.revision);
        const warm = yield* operations.getSummary({ projectId: projectA });
        expect(warm.rollup.progress?.running).toBe(1);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());
        expect(reads.map((r) => r.projectId).sort()).toEqual([projectA, projectB]);

        // A refreshes at +60s. An unchanged board does not raise a revision.
        gateA = yield* Deferred.make<void>();
        gateB = yield* Deferred.make<void>();
        reads.length = 0;
        yield* TestClock.adjust("60 seconds");
        expect(reads.map((r) => r.projectId)).toEqual([projectA]);
        yield* Deferred.succeed(gateA, undefined);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());

        // Next 60s: A board changes -> raises revision!
        gateA = yield* Deferred.make<void>();
        nextA = { kind: "success", board: makeBoardJson(projectA, "done") };
        reads.length = 0;
        yield* TestClock.adjust("60 seconds");
        expect(reads.map((r) => r.projectId)).toEqual([projectA]);
        const pending = yield* operations.getSummary({ projectId: projectA });
        expect(pending.sources.find((s) => s.sourceId === "uit_lead_boards")).toMatchObject({
          state: "stale",
          lastErrorCode: "refresh_pending",
        });
        expect(reads.map((r) => r.projectId)).toEqual([projectA]);
        yield* Deferred.succeed(gateA, undefined);
        yield* TestClock.adjust("2 seconds");
        const changedBoard = yield* Queue.take(updates);
        expect(changedBoard.revision).toBeGreaterThan(firstArrival.revision);

        // Next 60s (total 180s since first arrival): BOTH A (focused 60s) and B (unfocused 180s) refresh.
        // Fail A to verify freshness change (current -> stale) raises revision!
        gateA = yield* Deferred.make<void>();
        nextA = { kind: "failure", code: "timeout" };
        reads.length = 0;
        yield* TestClock.adjust("60 seconds");
        expect(reads.map((r) => r.projectId).sort()).toEqual([projectA, projectB]);
        yield* Deferred.succeed(gateA, undefined);
        yield* Deferred.succeed(gateB, undefined);
        yield* TestClock.adjust("2 seconds");
        const freshnessDegraded = yield* Queue.take(updates);
        expect(freshnessDegraded.revision).toBeGreaterThan(changedBoard.revision);
        const firstFailSummary = yield* operations.getSummary({ projectId: projectA });
        expect(
          firstFailSummary.sources.find((s) => s.sourceId === "uit_lead_boards")
            ?.consecutiveFailures,
        ).toBe(1);

        // F-8: repeated board failure with same code updates failure count/attempt time and marks dirty.
        gateA = yield* Deferred.make<void>();
        nextA = { kind: "failure", code: "timeout" };
        reads.length = 0;
        yield* TestClock.adjust("30 seconds");
        expect(reads.map((r) => r.projectId)).toEqual([projectA]);
        yield* Deferred.succeed(gateA, undefined);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("2 seconds");
        const secondFailUpdate = yield* Queue.poll(updates);
        expect(Option.isSome(secondFailUpdate)).toBe(true);
        const secondFailSummary = yield* operations.getSummary({ projectId: projectA });
        expect(
          secondFailSummary.sources.find((s) => s.sourceId === "uit_lead_boards")
            ?.consecutiveFailures,
        ).toBe(2);

        // Start an in-flight refresh and unsubscribe -> in-flight read cancelled immediately, zero further reads.
        gateA = yield* Deferred.make<void>();
        nextA = { kind: "success", board: makeBoardJson(projectA, "done") };
        reads.length = 0;
        yield* TestClock.adjust("60 seconds");
        expect(reads.map((r) => r.projectId)).toEqual([projectA]);
        yield* Scope.close(subScope, Exit.void);
        expect(cancelledReads).toBe(1);
        reads.length = 0;
        yield* TestClock.adjust("300 seconds");
        expect(reads).toEqual([]);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect(
  "retries board loop on transient registry failure and still stops on not_configured",
  () =>
    Effect.gen(function* () {
      let failNextRegistryRead = false;
      let registryMode: "failure" | "registered" | "not_configured" = "failure";
      let shortNameA = "A";
      let includeMemberB = false;
      let reverseOrder = false;
      let projectCalls = 0;
      const reads: ProjectId[] = [];
      let gateA = yield* Deferred.make<void>();
      let gateB = yield* Deferred.make<void>();
      const boardB = makeBoardJson(projectB, "running");
      let nextA:
        | { readonly kind: "success"; readonly board: ReturnType<typeof makeBoardJson> }
        | { readonly kind: "failure"; readonly code: "timeout" } = {
        kind: "success",
        board: makeBoardJson(projectA, "running"),
      };

      const hostLayer = Layer.effect(
        OperationsSources.OperationsSources,
        Effect.gen(function* () {
          const schedule = yield* OperationsSources.makeBoardScheduler(
            (_envId, projectId) =>
              Effect.gen(function* () {
                reads.push(projectId);
                if (projectId === projectB) {
                  yield* Deferred.await(gateB);
                  return { kind: "success" as const, board: boardB };
                }
                yield* Deferred.await(gateA);
                return nextA;
              }),
            () => 0.5,
          );
          return OperationsSources.OperationsSources.of({
            projects: () =>
              Effect.sync(() => {
                projectCalls++;
                if (registryMode === "not_configured") return { kind: "not_configured" } as const;
                if (registryMode === "failure" || failNextRegistryRead) {
                  failNextRegistryRead = false;
                  return { kind: "failure", code: "invalid_registry" } as const;
                }
                const entries: Array<
                  [string, { readonly projectId: ProjectId; readonly shortName: string }]
                > = [
                  [projectA, { projectId: projectA, shortName: shortNameA }],
                  [projectB, { projectId: projectB, shortName: "B" }],
                ];
                const members = new Map<
                  string,
                  { readonly projectId: ProjectId; readonly shortName: string }
                >();
                if (includeMemberB) {
                  members.set(projectB, { projectId: projectA, shortName: shortNameA });
                }
                if (reverseOrder) entries.reverse();
                return {
                  kind: "registered" as const,
                  projects: new Map(entries),
                  members,
                };
              }),
            readBoard: schedule,
            observeBoard: schedule.observeBoard,
            boardUpdates: schedule.boardUpdates,
            cancelBackgroundRefreshes: schedule.cancelBackgroundRefreshes,
          });
        }),
      );

      const harness = yield* makeHarness({ hostLayer });
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ projectId: projectA, updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        const hello = yield* Queue.take(updates);
        expect(hello._tag).toBe("hello");
        expect(reads).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(updates);

        // Registry recovers -> next normal focused sweep (60s) picks up projectA and projectB.
        registryMode = "registered";
        yield* TestClock.adjust("58 seconds");
        expect(reads.toSorted()).toEqual([projectA, projectB]);
        yield* Deferred.succeed(gateA, undefined);
        yield* Deferred.succeed(gateB, undefined);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("2 seconds");
        const firstArrival = yield* Queue.poll(updates);
        expect(Option.isSome(firstArrival)).toBe(true);
        yield* Queue.clear(updates);

        // Transient mid-session registry failure -> loop keeps running and recovers on next sweep.
        registryMode = "failure";
        reads.length = 0;
        yield* TestClock.adjust("60 seconds");
        expect(reads).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        const failedUpdate = yield* Queue.poll(updates);
        expect(Option.isSome(failedUpdate)).toBe(true);

        gateA = yield* Deferred.make<void>();
        nextA = { kind: "success", board: makeBoardJson(projectA, "done") };
        registryMode = "registered";
        yield* TestClock.adjust("60 seconds");
        expect(reads).toEqual([projectA]);
        yield* Deferred.succeed(gateA, undefined);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("2 seconds");
        const recovered = yield* Queue.poll(updates);
        expect(Option.isSome(recovered)).toBe(true);
        yield* Queue.clear(updates);

        // F-7: adding member B to A (same kind "registered", unchanged board) must mark dirty!
        gateA = yield* Deferred.make<void>();
        gateB = yield* Deferred.make<void>();
        includeMemberB = true;
        reads.length = 0;
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.succeed(gateA, undefined);
        yield* Deferred.succeed(gateB, undefined);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("2 seconds");
        expect(Option.isSome(yield* Queue.poll(updates))).toBe(true);
        yield* Queue.clear(updates);

        // F-7: renaming shortName must mark dirty!
        gateA = yield* Deferred.make<void>();
        shortNameA = "A-renamed";
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.succeed(gateA, undefined);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("2 seconds");
        expect(Option.isSome(yield* Queue.poll(updates))).toBe(true);
        yield* Queue.clear(updates);

        // F-7: same 2-project registry in reversed Map order -> no spurious update.
        gateA = yield* Deferred.make<void>();
        reverseOrder = true;
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.succeed(gateA, undefined);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());

        const beforeRead = projectCalls;
        failNextRegistryRead = true;
        expect(yield* operations.getView({ view: "kanban" })).toMatchObject({
          columns: { running: { totalCount: null } },
        });
        yield* TestClock.adjust("5 seconds");
        expect(projectCalls).toBe(beforeRead + 2);
        expect(Option.isSome(yield* Queue.poll(updates))).toBe(true);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.poll(updates)).toEqual(Option.none());

        // not_configured marks dirty once before stopping the loop with zero further host commands.
        registryMode = "not_configured";
        reads.length = 0;
        yield* TestClock.adjust("60 seconds");
        yield* TestClock.adjust("2 seconds");
        expect(Option.isSome(yield* Queue.poll(updates))).toBe(true);
        const callsAfterStop = projectCalls;
        yield* TestClock.adjust("180 seconds");
        expect(projectCalls).toBe(callsAfterStop);
        expect(reads).toEqual([]);
        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect(
  "reads each registered board at most once per interval for 17 boards and bounds 65-board registries",
  () =>
    Effect.gen(function* () {
      const makeBoardHarness = (count: number) =>
        Effect.gen(function* () {
          const ids = Array.from({ length: count }, (_, i) =>
            ProjectId.make(`proj-${String(i + 1).padStart(2, "0")}`),
          );
          const counts = new Map<ProjectId, number>();
          let totalStarts = 0;

          const hostLayer = Layer.effect(
            OperationsSources.OperationsSources,
            Effect.gen(function* () {
              const schedule = yield* OperationsSources.makeBoardScheduler(
                (_envId, projectId) =>
                  Effect.sync(() => {
                    totalStarts++;
                    counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
                    return { kind: "success" as const, board: makeBoardJson(projectId, "running") };
                  }),
                () => 0.5,
              );
              return OperationsSources.OperationsSources.of({
                projects: () =>
                  Effect.succeed({
                    kind: "registered" as const,
                    projects: new Map(
                      ids.map((id) => [id, { projectId: id, shortName: id }] as const),
                    ),
                    members: new Map(),
                  }),
                readBoard: schedule,
                observeBoard: schedule.observeBoard,
                boardUpdates: schedule.boardUpdates,
                cancelBackgroundRefreshes: schedule.cancelBackgroundRefreshes,
              });
            }),
          );

          const harness = yield* makeHarness({ hostLayer });
          return { harness, ids, counts, getTotalStarts: () => totalStarts };
        });

      // 17 boards: each board read once in first 60s (under 180s unfocused interval), zero churn.
      const h17 = yield* makeBoardHarness(17);
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        yield* Queue.take(updates);
        yield* TestClock.adjust("60 seconds");
        expect(h17.getTotalStarts()).toBe(17);
        for (const id of h17.ids) expect(h17.counts.get(id)).toBe(1);
        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(h17.harness.ctx));

      // 65 boards: capped at 64 reads, 65th left unread (coverage stays partial), zero churn on views or sweeps.
      const h65 = yield* makeBoardHarness(65);
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        yield* Queue.take(updates);
        yield* TestClock.adjust("40 seconds");
        const summary = yield* operations.getSummary({});
        expect(summary.sources.find((s) => s.sourceId === "uit_lead_boards")?.coverage).toBe(
          "partial",
        );
        yield* TestClock.adjust("20 seconds");
        expect(h65.getTotalStarts()).toBe(64);
        expect(h65.counts.get(h65.ids[64]!)).toBeUndefined();
        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(h65.harness.ctx));

      // X-1: project registered between 180s sweeps wakes the board loop promptly, caches B (and
      // applies backoff when failing), and a late view read of a removed project neither caches,
      // evicts, nor loops.
      const projA = ProjectId.make("x-01");
      const projB = ProjectId.make("x-new-ok");
      const projFail = ProjectId.make("x-new-fail");
      let activeIds: ProjectId[] = [projA];
      const xCounts = new Map<ProjectId, number>();
      let xSchedule!: Effect.Success<ReturnType<typeof OperationsSources.makeBoardScheduler>>;

      const xHostLayer = Layer.effect(
        OperationsSources.OperationsSources,
        Effect.gen(function* () {
          xSchedule = yield* OperationsSources.makeBoardScheduler(
            (_envId, projectId) =>
              Effect.sync(() => {
                xCounts.set(projectId, (xCounts.get(projectId) ?? 0) + 1);
                if (projectId === projFail) {
                  return { kind: "failure" as const, code: "timeout" as const };
                }
                return { kind: "success" as const, board: makeBoardJson(projectId, "running") };
              }),
            () => 0.5,
          );
          return OperationsSources.OperationsSources.of({
            projects: () =>
              Effect.succeed({
                kind: "registered" as const,
                projects: new Map(
                  activeIds.map((id) => [id, { projectId: id, shortName: id }] as const),
                ),
                members: new Map(),
              }),
            readBoard: xSchedule,
            observeBoard: xSchedule.observeBoard,
            boardUpdates: xSchedule.boardUpdates,
            cancelBackgroundRefreshes: xSchedule.cancelBackgroundRefreshes,
            pruneBoards: xSchedule.pruneBoards,
          });
        }),
      );

      const hx = yield* makeHarness({ hostLayer: xHostLayer });
      yield* Effect.gen(function* () {
        yield* setupDb();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects (project_id, title)
          VALUES (${projA}, 'X01'), (${projB}, 'NewOK'), (${projFail}, 'NewFail')`;
        const operations = yield* Operations.OperationsService;
        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        yield* Queue.take(updates);
        // Complete initial sweep with only x-01 (next normal unfocused sweep is 180s away).
        yield* TestClock.adjust("2 seconds");
        while (Option.isSome(yield* Queue.poll(updates))) {
          /* drain attach + initial board update */
        }
        expect(xCounts.get(projA)).toBe(1);
        expect(xCounts.get(projB)).toBeUndefined();

        // 1. Register B between sweeps; view load triggers prompt sweep, caches B, sends update well before 180s.
        activeIds = [projA, projB];
        yield* operations.getSummary({});
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("2 seconds");
        expect(Option.isSome(yield* Queue.poll(updates))).toBe(true);
        const withB = yield* operations.getSummary({});
        expect(withB.rollup.progress).not.toBeNull();
        expect(withB.projects.find((p) => p.projectId === projB)?.leadStatus).toBe("active");
        const bReadsAfterCache = xCounts.get(projB) ?? 0;
        expect(bReadsAfterCache).toBeGreaterThanOrEqual(1);

        // Further revisions inside freshness window start zero new reads of B.
        for (let i = 0; i < 3; i++) {
          yield* hx.emit(fakeEvent("thread.created"));
          yield* TestClock.adjust("2 seconds");
          yield* Queue.take(updates);
          yield* operations.getSummary({});
        }
        expect(xCounts.get(projB)).toBe(bReadsAfterCache);

        // 2. Register failing project between sweeps: fresh view load wakes sweep, tracks it, and backoff applies across revisions.
        activeIds = [projA, projB, projFail];
        yield* operations.getSummary({ window: "7d" });
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("2 seconds");
        expect(Option.isSome(yield* Queue.poll(updates))).toBe(true);
        const failReadsAfterSweep = xCounts.get(projFail) ?? 0;
        expect(failReadsAfterSweep).toBeGreaterThanOrEqual(1);
        for (let i = 0; i < 3; i++) {
          yield* hx.emit(fakeEvent("thread.created"));
          yield* TestClock.adjust("2 seconds");
          yield* Queue.take(updates);
          yield* operations.getSummary({});
        }
        expect(xCounts.get(projFail)).toBe(failReadsAfterSweep);
        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(hx.ctx));

      // 3. Full 64-board cache; remove r-64 & admit r-65, then simulate a late view reading removed r-64.
      const rIds = Array.from({ length: 65 }, (_, i) =>
        ProjectId.make(`r-${String(i + 1).padStart(2, "0")}`),
      );
      let rActive: ProjectId[] = rIds.slice(0, 64);
      const rCounts = new Map<ProjectId, number>();
      let rRegReads = 0;
      const lateReadDone = yield* Deferred.make<void>();
      let watchLate = false;
      let rSchedule!: Effect.Success<ReturnType<typeof OperationsSources.makeBoardScheduler>>;

      const rHostLayer = Layer.effect(
        OperationsSources.OperationsSources,
        Effect.gen(function* () {
          rSchedule = yield* OperationsSources.makeBoardScheduler(
            (_envId, projectId) =>
              Effect.gen(function* () {
                rCounts.set(projectId, (rCounts.get(projectId) ?? 0) + 1);
                if (watchLate && projectId === rIds[63]) {
                  yield* Deferred.succeed(lateReadDone, undefined);
                }
                return { kind: "success" as const, board: makeBoardJson(projectId, "running") };
              }),
            () => 0.5,
          );
          return OperationsSources.OperationsSources.of({
            projects: () =>
              Effect.sync(() => {
                rRegReads++;
                return {
                  kind: "registered" as const,
                  projects: new Map(
                    rActive.map((id) => [id, { projectId: id, shortName: id }] as const),
                  ),
                  members: new Map(),
                };
              }),
            readBoard: rSchedule,
            observeBoard: rSchedule.observeBoard,
            boardUpdates: rSchedule.boardUpdates,
            cancelBackgroundRefreshes: rSchedule.cancelBackgroundRefreshes,
            pruneBoards: rSchedule.pruneBoards,
          });
        }),
      );

      const hr = yield* makeHarness({ hostLayer: rHostLayer });
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const subScope = yield* Scope.make();
        const updates = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
        yield* Queue.take(updates);
        // Complete initial 64-board sweep + attach update (all 64 boards fresh at t ~ 0..2s, next sweep at 180s).
        yield* TestClock.adjust("400 millis");
        yield* TestClock.adjust("2 seconds");
        yield* Queue.clear(updates);
        // Swap r-64 for r-65 and trigger prompt sweep via view load of r-65.
        rActive = [...rIds.slice(0, 63), rIds[64]!];
        yield* operations.getSummary({});
        yield* TestClock.adjust("400 millis");
        yield* TestClock.adjust("5 seconds");
        yield* Queue.clear(updates);
        const r01ReadsBeforeLate = rCounts.get(rIds[0]!) ?? 0;
        const regReadsBeforeLate = rRegReads;

        // Late view (holding stale registry) observes removed r-64: no cache entry, no eviction of r-01,
        // at most one extra registry sweep, no update, and no repeated wake.
        watchLate = true;
        expect(yield* rSchedule.observeBoard(environmentId, rIds[63]!, false)).toBeNull();
        yield* Deferred.await(lateReadDone);
        yield* TestClock.adjust("100 millis");
        yield* TestClock.adjust("100 millis");
        expect(rRegReads).toBe(regReadsBeforeLate + 1);
        yield* TestClock.adjust("30 seconds");
        expect(rRegReads).toBe(regReadsBeforeLate + 1);
        expect(yield* Queue.poll(updates)).toEqual(Option.none());
        // r-01 was not evicted (still current without a new host read).
        expect(yield* rSchedule.observeBoard(environmentId, rIds[0]!, false)).toMatchObject({
          kind: "current",
        });
        expect(rCounts.get(rIds[0]!)).toBe(r01ReadsBeforeLate);
        // r-64 was not cached (observing it returns null).
        watchLate = false;
        expect(yield* rSchedule.observeBoard(environmentId, rIds[63]!, false)).toBeNull();
        yield* TestClock.adjust("100 millis");
        yield* Scope.close(subScope, Exit.void);
      }).pipe(Effect.provide(hr.ctx));
    }).pipe(Effect.scoped),
);

it.effect("invalidates after a delayed first registry observation", () =>
  Effect.gen(function* () {
    // R-3: delayed first registry observation must send an update for the registry change.
    const firstRegGate = yield* Deferred.make<void>();
    let firstRegCalls = 0;
    let currentName = "A";
    const r3Host = Layer.succeed(OperationsSources.OperationsSources, {
      projects: () =>
        Effect.suspend(() => {
          if (++firstRegCalls === 1) {
            return Deferred.await(firstRegGate).pipe(
              Effect.map(() => ({
                kind: "registered" as const,
                projects: new Map([[projectA, { projectId: projectA, shortName: currentName }]]),
                members: new Map(),
              })),
            );
          }
          return Effect.succeed({
            kind: "registered" as const,
            projects: new Map([[projectA, { projectId: projectA, shortName: currentName }]]),
            members: new Map(),
          });
        }),
      observeBoard: () => Effect.succeed(null),
      readBoard: () => Effect.succeed({ kind: "not_configured" } as const),
    });

    const h3 = yield* makeHarness({ hostLayer: r3Host });
    yield* Effect.gen(function* () {
      yield* setupDb();
      const operations = yield* Operations.OperationsService;
      const subScope = yield* Scope.make();
      const updates = yield* operations
        .subscribe({ updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      yield* Queue.take(updates);
      // Let attach update fire while initial board-loop registry read is still held.
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(updates);

      // Change the registry before releasing the initial board-loop read.
      const initialSummary = yield* operations.getSummary({});
      expect(initialSummary.projects.find((p) => p.projectId === projectA)?.shortName).toBe("A");
      currentName = "Renamed A";
      yield* Deferred.succeed(firstRegGate, undefined);
      yield* TestClock.adjust("100 millis");
      yield* TestClock.adjust("2 seconds");
      expect(Option.isSome(yield* Queue.poll(updates))).toBe(true);
      const refreshed = yield* operations.getSummary({});
      expect(refreshed.projects.find((p) => p.projectId === projectA)?.shortName).toBe("Renamed A");
      yield* Scope.close(subScope, Exit.void);
    }).pipe(Effect.provide(h3.ctx));
  }).pipe(Effect.scoped),
);

it.effect("survives an unexpected board-loop defect and retries at normal sweep pace", () =>
  Effect.gen(function* () {
    // R-4: unexpected defect in one pass of board loop logs fixed reason (no cause text) and retries at normal pace.
    let sweepCalls = 0;
    const warnings: string[] = [];
    const r4Host = Layer.succeed(OperationsSources.OperationsSources, {
      projects: () =>
        Effect.suspend(() =>
          ++sweepCalls === 1
            ? Effect.die("PRIVATE_SWEEP_SECRET")
            : Effect.succeed({
                kind: "registered" as const,
                projects: new Map([[projectA, { projectId: projectA, shortName: "A" }]]),
                members: new Map(),
              }),
        ),
      observeBoard: () => Effect.succeed(null),
      readBoard: () => Effect.succeed({ kind: "not_configured" } as const),
    });
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(JSON.stringify(message));
    });
    const h4 = yield* makeHarness({ hostLayer: r4Host });
    yield* Effect.gen(function* () {
      yield* setupDb();
      const hub = yield* OperationsRefreshHub.OperationsRefreshHub;
      const subScope = yield* Scope.make();
      const sub = yield* hub
        .subscribe({ projectId: projectA }, Effect.succeed({ revision: hub.currentRevision() }))
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      yield* Queue.take(sub);
      yield* TestClock.adjust("100 millis");
      expect(sweepCalls).toBe(1);
      expect(warnings.length).toBeGreaterThanOrEqual(1);
      for (const w of warnings) expect(w).not.toContain("PRIVATE_SWEEP_SECRET");

      // Loop survived the defect and retries at the focused 60s sweep pace.
      yield* TestClock.adjust("60 seconds");
      expect(sweepCalls).toBe(2);

      // Unsubscribing still stops the loop cleanly.
      yield* Scope.close(subScope, Exit.void);
      yield* TestClock.adjust("180 seconds");
      expect(sweepCalls).toBe(2);
    }).pipe(Effect.provide(h4.ctx), Effect.provide(Logger.layer([logger])));
  }).pipe(Effect.scoped),
);

it.effect(
  "wakes the next sweep when a new project is observed during an older sweep that prunes its in-flight read",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      let registeredB = false;
      let holdNextSweepRegistry = false;
      const sweepRegEntered = yield* Deferred.make<void>();
      const sweepRegGate = yield* Deferred.make<void>();
      const bRead1Entered = yield* Deferred.make<void>();
      const bRead1Gate = yield* Deferred.make<void>();
      const bRead2Entered = yield* Deferred.make<void>();
      const bRead2Gate = yield* Deferred.make<void>();
      let bReads = 0;
      let bWakeEvents = 0;

      const hostLayer = Layer.effect(
        OperationsSources.OperationsSources,
        Effect.gen(function* () {
          const schedule = yield* OperationsSources.makeBoardScheduler(
            (_envId, projectId) =>
              Effect.gen(function* () {
                if (projectId === projectA) {
                  return { kind: "success" as const, board: makeBoardJson(projectA, "running") };
                }
                const n = ++bReads;
                if (n === 1) {
                  yield* Deferred.succeed(bRead1Entered, undefined);
                  // Keep old read alive across prune to prove pruned completion stays silent and writes nothing.
                  yield* Effect.uninterruptible(Deferred.await(bRead1Gate));
                  return { kind: "success" as const, board: { active: false as const } };
                }
                if (n === 2) {
                  yield* Deferred.succeed(bRead2Entered, undefined);
                  yield* Deferred.await(bRead2Gate);
                }
                return { kind: "success" as const, board: makeBoardJson(projectB, "running") };
              }),
            () => 0.5,
          );
          yield* Stream.runForEach(schedule.boardUpdates, (u) =>
            Effect.sync(() => {
              if (u.projectId === projectB && !u.changed) bWakeEvents++;
            }),
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          return OperationsSources.OperationsSources.of({
            projects: () =>
              Effect.gen(function* () {
                const snapshot = new Map<ProjectId, { projectId: ProjectId; shortName: string }>([
                  [projectA, { projectId: projectA, shortName: "A" }],
                  ...(registeredB
                    ? ([[projectB, { projectId: projectB, shortName: "B" }]] as const)
                    : []),
                ]);
                if (holdNextSweepRegistry) {
                  holdNextSweepRegistry = false;
                  yield* Deferred.succeed(sweepRegEntered, undefined);
                  yield* Deferred.await(sweepRegGate);
                }
                return { kind: "registered" as const, projects: snapshot, members: new Map() };
              }),
            readBoard: schedule,
            observeBoard: schedule.observeBoard,
            boardUpdates: schedule.boardUpdates,
            cancelBackgroundRefreshes: schedule.cancelBackgroundRefreshes,
            pruneBoards: schedule.pruneBoards,
          });
        }),
      );

      const harness = yield* makeHarness({ hostLayer });
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;

        // 1. Two unfocused subscribers (180s pace); initial sweep caches A and settles.
        const sub1Scope = yield* Scope.make();
        const sub1 = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(sub1Scope));
        yield* Queue.take(sub1);
        const sub2Scope = yield* Scope.make();
        const sub2 = yield* operations
          .subscribe({ updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(sub2Scope));
        yield* Queue.take(sub2);
        yield* TestClock.adjust("2 seconds");
        yield* Queue.clear(sub1);

        // 2. Trigger sweep #2 with an older registry snapshot {A} by closing sub2, and hold sweep #2 before pruneBoards.
        holdNextSweepRegistry = true;
        yield* Scope.close(sub2Scope, Exit.void);
        yield* Deferred.await(sweepRegEntered);

        // 3. Register B while sweep #2 holds {A}.
        registeredB = true;

        // 4. View observation sees B and starts B read #1 (untracked); repeated observation while in flight requests no extra wake.
        const obs1 = yield* operations.getSummary({ projectId: projectB });
        expect(obs1.projects.find((p) => p.projectId === projectB)?.leadStatus).toBe("unavailable");
        yield* Deferred.await(bRead1Entered);
        expect(bReads).toBe(1);
        yield* operations.getSummary({ projectId: projectB });
        yield* TestClock.adjust("10 millis");
        expect(bReads).toBe(1);
        expect(bWakeEvents).toBe(1);

        // 5. Release older sweep #2 -> prunes B read #1 (silent).
        yield* Deferred.succeed(sweepRegGate, undefined);
        yield* TestClock.adjust("10 millis");

        // 6. Release old pruned B read #1 -> pruned completion stays silent and writes nothing,
        //    while the next sweep runs promptly with no 180s wait, tracks B, and starts B read #2.
        yield* Deferred.succeed(bRead1Gate, undefined);
        yield* TestClock.adjust("100 millis");
        expect(bReads).toBe(2);
        yield* Deferred.await(bRead2Entered);
        // Old pruned read #1 returned { active: false }; it must not have been cached.
        const mid = yield* operations.getSummary({ projectId: projectB });
        expect(mid.projects.find((p) => p.projectId === projectB)?.leadStatus).toBe("unavailable");

        // Finish tracked B read #2 -> B becomes current/active and delivers update without 180s wait.
        yield* Deferred.succeed(bRead2Gate, undefined);
        yield* TestClock.adjust("2 seconds");
        const update = yield* Queue.poll(sub1);
        expect(Option.isSome(update)).toBe(true);
        const after = yield* operations.getSummary({ projectId: projectB });
        expect(after.projects.find((p) => p.projectId === projectB)?.leadStatus).toBe("active");
        expect(after.sources.find((s) => s.sourceId === "uit_lead_boards")?.state).toBe("fresh");

        yield* Scope.close(sub1Scope, Exit.void);
      }).pipe(
        Effect.ensuring(
          Effect.all([
            Deferred.succeed(sweepRegGate, undefined),
            Deferred.succeed(bRead1Gate, undefined),
            Deferred.succeed(bRead2Gate, undefined),
          ]).pipe(Effect.asVoid),
        ),
        Effect.provide(harness.ctx),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(
  [
    {
      name: "relay expiry",
      seed: (sql: SqlClient.SqlClient, startMs: number, nowIso: string) =>
        Effect.all([
          sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-relay', 'proj-a', 'Relay Thread', 'codex', 'local', 'default', ${nowIso}, ${nowIso}, '{}')
        `,
          insertRelay(sql, "h-away", startMs + 10_000, nowIso),
        ]).pipe(Effect.asVoid),
      count: (
        summary: Effect.Success<ReturnType<Operations.OperationsService["Service"]["getSummary"]>>,
      ) => summary.rollup.openDecisionCount,
    },
    {
      name: "24h window drop",
      seed: (sql: SqlClient.SqlClient, startMs: number) =>
        insertCompletedThread(sql, "t-done-away", startMs - 86_400_000 + 9_999),
      count: (
        summary: Effect.Success<ReturnType<Operations.OperationsService["Service"]["getSummary"]>>,
      ) => summary.rollup.progress?.doneInWindow ?? null,
    },
  ].flatMap((deadline) => [
    { ...deadline, mode: "reconnect" as const },
    { ...deadline, mode: "switch-and-back" as const },
  ]),
)(
  "bumps hello revision on rejoin without notifying other viewers when a deadline passes while away ($name, $mode)",
  (row) =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(startMs));
        yield* row.seed(sql, startMs, nowIso);

        if (row.mode === "reconnect") {
          const scopeB = yield* Scope.make();
          const subB = yield* operations
            .subscribe({ projectId: projectB, window: "24h", updates: true })
            .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeB));
          yield* Queue.take(subB);
          yield* TestClock.adjust("2 seconds");
          yield* Queue.take(subB);

          const scopeA1 = yield* Scope.make();
          const subA1 = yield* operations
            .subscribe({ projectId: projectA, window: "24h", updates: true })
            .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeA1));
          const helloA1 = yield* Queue.take(subA1);
          expect(yield* Queue.poll(subB)).toEqual(Option.none());

          const before = yield* operations.getSummary({ projectId: projectA, window: "24h" });
          expect(row.count(before)).toBe(1);
          expect(before.revision).toBe(helloA1.revision);

          yield* Scope.close(scopeA1, Exit.void);
          expect(harness.activeEventSubscriptions).toBe(1);

          yield* TestClock.adjust("2 minutes");
          expect(yield* Queue.poll(subB)).toEqual(Option.none());

          const scopeA2 = yield* Scope.make();
          const subA2 = yield* operations
            .subscribe({ projectId: projectA, window: "24h", updates: true })
            .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeA2));
          const helloA2 = yield* Queue.take(subA2);
          expect(helloA2._tag).toBe("hello");
          expect(helloA2.revision).toBeGreaterThan(before.revision);
          expect(harness.eventSubscriptions).toBe(1);
          expect(harness.activeEventSubscriptions).toBe(1);
          expect(yield* Queue.poll(subB)).toEqual(Option.none());

          const after = yield* operations.getSummary({ projectId: projectA, window: "24h" });
          expect(row.count(after)).toBe(0);
          expect(after.revision).toBe(helloA2.revision);

          yield* TestClock.adjust("10 seconds");
          expect(yield* Queue.poll(subB)).toEqual(Option.none());
          expect(yield* Queue.poll(subA2)).toEqual(Option.none());
          yield* Scope.close(scopeA2, Exit.void);
          yield* Scope.close(scopeB, Exit.void);
          return;
        }

        // Switch project A -> B -> A, opening each new subscription before the previous closes.
        const scopeA1 = yield* Scope.make();
        const subA1 = yield* operations
          .subscribe({ projectId: projectA, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeA1));
        yield* Queue.take(subA1);
        yield* TestClock.adjust("2 seconds");
        const attachA1 = yield* Queue.take(subA1);

        const before = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(row.count(before)).toBe(1);
        expect(before.revision).toBe(attachA1.revision);

        const scopeB = yield* Scope.make();
        const subB = yield* operations
          .subscribe({ projectId: projectB, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeB));
        const helloB = yield* Queue.take(subB);
        expect(yield* Queue.poll(subA1)).toEqual(Option.none());
        expect(harness.eventSubscriptions).toBe(1);
        expect(harness.activeEventSubscriptions).toBe(1);

        yield* Scope.close(scopeA1, Exit.void);
        expect(harness.activeEventSubscriptions).toBe(1);

        yield* TestClock.adjust("2 minutes");
        expect(yield* Queue.poll(subB)).toEqual(Option.none());

        const scopeA2 = yield* Scope.make();
        const subA2 = yield* operations
          .subscribe({ projectId: projectA, window: "24h", updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scopeA2));
        const helloA2 = yield* Queue.take(subA2);
        expect(helloA2._tag).toBe("hello");
        expect(helloA2.revision).toBeGreaterThan(before.revision);
        expect(helloA2.revision).toBeGreaterThan(helloB.revision);
        expect(yield* Queue.poll(subB)).toEqual(Option.none());
        expect(harness.eventSubscriptions).toBe(1);
        expect(harness.activeEventSubscriptions).toBe(1);

        yield* Scope.close(scopeB, Exit.void);
        const after = yield* operations.getSummary({ projectId: projectA, window: "24h" });
        expect(row.count(after)).toBe(0);
        expect(after.revision).toBe(helloA2.revision);

        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.poll(subA2)).toEqual(Option.none());
        yield* Scope.close(scopeA2, Exit.void);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);

it.effect(
  "raises revision on later join without extra board reads, delivers board changes across joins, and stops board work at last leave",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const reads: ProjectId[] = [];
      let gateA = yield* Deferred.make<void>();
      const gateB = yield* Deferred.make<void>();
      let nextA = makeBoardJson(projectA, "running");
      const boardB = makeBoardJson(projectB, "running");
      let cancelledReads = 0;

      const hostLayer = Layer.effect(
        OperationsSources.OperationsSources,
        Effect.gen(function* () {
          const schedule = yield* OperationsSources.makeBoardScheduler(
            (_envId, projectId) =>
              Effect.gen(function* () {
                reads.push(projectId);
                const gate = projectId === projectA ? gateA : gateB;
                yield* Deferred.await(gate).pipe(
                  Effect.onInterrupt(() => Effect.sync(() => void cancelledReads++)),
                );
                return {
                  kind: "success" as const,
                  board: projectId === projectA ? nextA : boardB,
                };
              }),
            () => 0.5,
          );
          return OperationsSources.OperationsSources.of({
            projects: () =>
              Effect.succeed({
                kind: "registered" as const,
                projects: new Map([
                  [projectA, { projectId: projectA, shortName: "A" }],
                  [projectB, { projectId: projectB, shortName: "B" }],
                ]),
                members: new Map(),
              }),
            readBoard: schedule,
            observeBoard: schedule.observeBoard,
            boardUpdates: schedule.boardUpdates,
            cancelBackgroundRefreshes: schedule.cancelBackgroundRefreshes,
            pruneBoards: schedule.pruneBoards,
          });
        }),
      );

      const harness = yield* makeHarness({ hostLayer });
      yield* Effect.gen(function* () {
        yield* setupDb();
        const operations = yield* Operations.OperationsService;
        const hub = yield* OperationsRefreshHub.OperationsRefreshHub;

        // Viewer 1 joins focused on projectA; initial boards settle at t=0..2s.
        const scope1 = yield* Scope.make();
        const sub1 = yield* operations
          .subscribe({ projectId: projectA, updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scope1));
        const hello1 = yield* Queue.take(sub1);
        expect(reads.toSorted()).toEqual([projectA, projectB]);
        yield* Deferred.succeed(gateA, undefined);
        yield* Deferred.succeed(gateB, undefined);
        yield* TestClock.adjust("2 seconds");
        const firstArrival = yield* Queue.take(sub1);
        expect(firstArrival.revision).toBeGreaterThan(hello1.revision);
        reads.length = 0;

        // Viewer 2 joins while boards are fresh: hello2 bumps revision without extra board reads, looping, or notifying Viewer 1.
        yield* TestClock.adjust("10 seconds");
        const scope2 = yield* Scope.make();
        const sub2 = yield* operations
          .subscribe({ projectId: projectA, updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scope2));
        const hello2 = yield* Queue.take(sub2);
        expect(hello2._tag).toBe("hello");
        expect(hello2.revision).toBeGreaterThan(firstArrival.revision);
        expect(reads).toEqual([]);
        expect(yield* Queue.poll(sub1)).toEqual(Option.none());
        yield* TestClock.adjust("20 seconds");
        expect(reads).toEqual([]);
        expect(yield* Queue.poll(sub1)).toEqual(Option.none());
        expect(yield* Queue.poll(sub2)).toEqual(Option.none());

        // At +60s since initial success, projectA's focused refresh starts; Viewer 3 joins during the in-flight board change.
        gateA = yield* Deferred.make<void>();
        nextA = makeBoardJson(projectA, "done");
        yield* TestClock.adjust("28 seconds");
        expect(reads).toEqual([projectA]);

        const scope3 = yield* Scope.make();
        const sub3 = yield* operations
          .subscribe({ projectId: projectA, updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scope3));
        const hello3 = yield* Queue.take(sub3);
        expect(hello3._tag).toBe("hello");
        expect(hello3.revision).toBeGreaterThan(hello2.revision);
        expect(reads).toEqual([projectA]);
        expect(yield* Queue.poll(sub1)).toEqual(Option.none());
        expect(yield* Queue.poll(sub2)).toEqual(Option.none());

        // Board change completes and marks dirty; Viewer 4 joins during the 2s coalesce window.
        yield* Deferred.succeed(gateA, undefined);
        yield* TestClock.adjust("500 millis");
        const scope4 = yield* Scope.make();
        const sub4 = yield* operations
          .subscribe({ projectId: projectA, updates: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scope4));
        const hello4 = yield* Queue.take(sub4);
        expect(hello4._tag).toBe("hello");
        expect(hello4.revision).toBeGreaterThan(hello3.revision);
        expect(reads).toEqual([projectA]);

        // Coalesce completes -> every viewer receives the board-change update above hello4.revision.
        yield* TestClock.adjust("1500 millis");
        const u1 = Option.getOrThrow(yield* Queue.poll(sub1));
        const u2 = Option.getOrThrow(yield* Queue.poll(sub2));
        const u3 = Option.getOrThrow(yield* Queue.poll(sub3));
        const u4 = Option.getOrThrow(yield* Queue.poll(sub4));
        expect(u1.revision).toBeGreaterThan(hello4.revision);
        expect(u2.revision).toBe(u1.revision);
        expect(u3.revision).toBe(u1.revision);
        expect(u4.revision).toBe(u1.revision);
        const refreshed = yield* operations.getSummary({ projectId: projectA });
        expect(refreshed.rollup.progress?.running).toBe(0);
        expect(refreshed.sources.find((s) => s.sourceId === "uit_lead_boards")?.state).toBe(
          "fresh",
        );

        // Next focused refresh at +60s stays alive while earlier viewers leave, and cancels completely on last leave.
        gateA = yield* Deferred.make<void>();
        nextA = makeBoardJson(projectA, "running");
        reads.length = 0;
        yield* TestClock.adjust("58 seconds");
        expect(reads).toEqual([projectA]);

        yield* Scope.close(scope4, Exit.void);
        yield* Scope.close(scope3, Exit.void);
        yield* Scope.close(scope2, Exit.void);
        expect(cancelledReads).toBe(0);

        yield* Scope.close(scope1, Exit.void);
        expect(cancelledReads).toBe(1);
        const revAfterLastLeave = hub.currentRevision();
        reads.length = 0;
        yield* TestClock.adjust("300 seconds");
        expect(reads).toEqual([]);
        expect(hub.currentRevision()).toBe(revAfterLastLeave);
      }).pipe(Effect.provide(harness.ctx));
    }).pipe(Effect.scoped),
);
