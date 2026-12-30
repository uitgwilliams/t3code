import {
  OPERATIONS_FEED_SCHEMA,
  type OperationsFeed,
  type OperationsFeedEvent,
} from "@t3tools/contracts/operations/feed";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeOperationsFeed } from "./OperationsFeed.ts";
import type { OperationsFeedReadResult } from "./uitDeskFeedSource.ts";

const sampleFeed = (hash: string): OperationsFeed => ({
  schema: OPERATIONS_FEED_SCHEMA,
  complete: true,
  contentHash: hash,
  sections: { "Needs you": [], Running: [], Blocked: [], Finished: [] },
  sectionComplete: { "Needs you": true, Running: true, Blocked: true, Finished: true },
  sectionUnavailable: { "Needs you": [], Running: [], Blocked: [], Finished: [] },
});
const openViewer = (stream: Stream.Stream<OperationsFeedEvent>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const q = yield* stream.pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(scope));
    return { take: Queue.take(q), close: Scope.close(scope, Exit.void) };
  });
const ts = (t: string) => `2026-03-04T${t}.000Z`;

it.effect(
  "enforces no-viewer idle, single run for two viewers, 2m limit, and checked on same hash",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(ts("12:00:00")));
      let runs = 0;
      let gate = yield* Deferred.make<OperationsFeedReadResult>();
      const started = yield* Queue.unbounded<number>();
      const feed = yield* makeOperationsFeed(() =>
        Queue.offer(started, ++runs).pipe(Effect.andThen(Deferred.await(gate))),
      );

      yield* TestClock.adjust("10 hours");
      expect(runs).toBe(0);

      const [v1, v2] = [yield* openViewer(feed.subscribe), yield* openViewer(feed.subscribe)];
      expect(yield* Queue.take(started)).toBe(1);
      const f1 = sampleFeed("hash-a");
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.succeed(gate, { kind: "feed", feed: f1 });
      const e1 = { _tag: "feed", feed: f1, checkedAt: ts("22:00:15") };
      expect([yield* v1.take, yield* v2.take]).toEqual([e1, e1]);
      yield* v1.close;
      yield* v2.close;

      for (const step of ["45 seconds", "59 seconds"] as const) {
        yield* TestClock.adjust(step);
        const v = yield* openViewer(feed.subscribe);
        expect(yield* v.take).toEqual(e1);
        yield* TestClock.adjust(0);
        expect(runs).toBe(1);
        if (step === "45 seconds") yield* v.close;
        else {
          gate = yield* Deferred.make<OperationsFeedReadResult>();
          yield* TestClock.adjust("1 second");
          expect(yield* Queue.take(started)).toBe(2);
          yield* Deferred.succeed(gate, { kind: "feed", feed: sampleFeed("hash-a") });
          expect(yield* v.take).toEqual({ _tag: "checked", checkedAt: ts("22:02:00") });
          const newcomer = yield* openViewer(feed.subscribe);
          expect(yield* newcomer.take).toEqual({
            _tag: "feed",
            feed: f1,
            checkedAt: ts("22:02:00"),
          });
          yield* v.close;
          yield* newcomer.close;
        }
      }
    }).pipe(Effect.scoped),
);

it.effect(
  "finishes an in-flight run after last viewer leaves, stops after, and ends on shutdown",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(ts("12:00:00")));
      let [runs, interrupted] = [0, false];
      let gate = yield* Deferred.make<OperationsFeedReadResult>();
      const started = yield* Queue.unbounded<number>();
      const serverScope = yield* Scope.make();
      const feed = yield* makeOperationsFeed(() =>
        Queue.offer(started, ++runs).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.onInterrupt(() => Effect.sync(() => void (interrupted = true))),
        ),
      ).pipe(Scope.provide(serverScope));

      const v1 = yield* openViewer(feed.subscribe);
      expect(yield* Queue.take(started)).toBe(1);
      yield* v1.close;
      expect(interrupted).toBe(false);

      const f1 = sampleFeed("hash-inflight");
      yield* Deferred.succeed(gate, { kind: "feed", feed: f1 });
      yield* TestClock.adjust("5 minutes");
      expect(runs).toBe(1);

      gate = yield* Deferred.make<OperationsFeedReadResult>();
      const v2 = yield* openViewer(feed.subscribe);
      expect(yield* v2.take).toEqual({ _tag: "feed", feed: f1, checkedAt: ts("12:00:00") });
      expect(yield* Queue.take(started)).toBe(2);
      yield* Scope.close(serverScope, Exit.void);
      expect(interrupted).toBe(true);
      yield* TestClock.adjust("5 minutes");
      expect(runs).toBe(2);
      expect(Exit.isFailure(yield* Effect.exit(v2.take))).toBe(true);
      yield* v2.close;
    }),
);

it.effect.each([
  [
    "synchronous throw",
    (): Effect.Effect<OperationsFeedReadResult> => {
      throw new Error("SENTINEL_THROW");
    },
  ],
  ["self-interruption", () => Effect.interrupt],
] as const)("recovers and keeps refreshing after $0", ([_label, failRead]) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(ts("12:00:00")));
    const [f1, f2] = [sampleFeed("h1"), sampleFeed("h2")];
    const script: Array<() => Effect.Effect<OperationsFeedReadResult>> = [
      () => Effect.succeed({ kind: "feed", feed: f1 }),
      failRead,
      () => Effect.succeed({ kind: "feed", feed: f2 }),
    ];
    let runs = 0;
    const logs: unknown[] = [];
    const feed = yield* makeOperationsFeed(() => script[runs++]!()).pipe(
      Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))])),
    );

    const viewer = yield* openViewer(feed.subscribe);
    expect(yield* viewer.take).toEqual({ _tag: "feed", feed: f1, checkedAt: ts("12:00:00") });
    yield* TestClock.adjust("2 minutes");
    yield* TestClock.adjust("2 minutes");
    expect(runs).toBe(3);
    expect([yield* viewer.take, yield* viewer.take]).toEqual([
      { _tag: "failed", reason: "read_failed", attemptedAt: ts("12:02:00") },
      { _tag: "feed", feed: f2, checkedAt: ts("12:04:00") },
    ]);
    expect(JSON.stringify(logs)).not.toContain("SENTINEL");
    yield* viewer.close;
  }).pipe(Effect.scoped),
);

it.effect(
  "keeps feed on failure/defect, informs newcomers, redacts logs, recovers, and isolates slow viewers",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(ts("12:00:00")));
      const [f1, f2, f3] = [sampleFeed("h1"), sampleFeed("h2"), sampleFeed("h3")];
      const script: Array<() => Effect.Effect<OperationsFeedReadResult>> = [
        () => Effect.succeed({ kind: "feed", feed: f1 }),
        () => Effect.succeed({ kind: "failed", reason: "not_available" }),
        () => Effect.die(new Error("SENTINEL_DEFECT")),
        () => Effect.succeed({ kind: "feed", feed: f2 }),
        () => Effect.succeed({ kind: "feed", feed: f3 }),
        () => Effect.succeed({ kind: "feed", feed: f3 }),
        () => Effect.succeed({ kind: "failed", reason: "read_failed" }),
      ];
      let step = 0;
      const logs: unknown[] = [];
      const feed = yield* makeOperationsFeed(() => script[step++]!()).pipe(
        Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))])),
      );

      const fast = yield* openViewer(feed.subscribe);
      const slowEvents: OperationsFeedEvent[] = [];
      const [slowGate, slowFirst, slowDone] = [
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
      ];
      const slowFiber = yield* feed.subscribe.pipe(
        Stream.mapEffect((event) =>
          Effect.gen(function* () {
            slowEvents.push(event);
            if (slowEvents.length === 1) {
              yield* Deferred.succeed(slowFirst, undefined);
              yield* Deferred.await(slowGate);
            } else if (event._tag === "failed" && event.reason === "read_failed")
              yield* Deferred.succeed(slowDone, undefined);
          }),
        ),
        Stream.runDrain,
        Effect.forkChild,
      );

      expect(yield* fast.take).toEqual({ _tag: "feed", feed: f1, checkedAt: ts("12:00:00") });
      yield* Deferred.await(slowFirst);

      const expected: ReadonlyArray<OperationsFeedEvent> = [
        { _tag: "failed", reason: "not_available", attemptedAt: ts("12:02:00") },
        { _tag: "failed", reason: "read_failed", attemptedAt: ts("12:04:00") },
        { _tag: "feed", feed: f2, checkedAt: ts("12:06:00") },
        { _tag: "feed", feed: f3, checkedAt: ts("12:08:00") },
        { _tag: "checked", checkedAt: ts("12:10:00") },
        { _tag: "failed", reason: "read_failed", attemptedAt: ts("12:12:00") },
      ];
      for (const [i, event] of expected.entries()) {
        yield* TestClock.adjust("2 minutes");
        expect(yield* fast.take).toEqual(event);
        if (i === 0) {
          const newcomer = yield* openViewer(feed.subscribe);
          expect([yield* newcomer.take, yield* newcomer.take]).toEqual([
            { _tag: "feed", feed: f1, checkedAt: ts("12:00:00") },
            event,
          ]);
          yield* newcomer.close;
        }
      }
      expect(JSON.stringify(logs)).not.toContain("SENTINEL_DEFECT");

      yield* Deferred.succeed(slowGate, undefined);
      yield* Deferred.await(slowDone);
      expect(slowEvents).toEqual([
        { _tag: "feed", feed: f1, checkedAt: ts("12:00:00") },
        { _tag: "feed", feed: f3, checkedAt: ts("12:10:00") },
        { _tag: "failed", reason: "read_failed", attemptedAt: ts("12:12:00") },
      ]);
      yield* Fiber.interrupt(slowFiber);
      yield* fast.close;
    }).pipe(Effect.scoped),
);
