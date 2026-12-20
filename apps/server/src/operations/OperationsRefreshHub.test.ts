import {
  EnvironmentId,
  OrchestrationV2DomainEvent,
  ProjectId,
  type OperationsStreamEvent,
} from "@t3tools/contracts";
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
