import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeSharedReads } from "./OperationsSharedReads.ts";

it.effect.each([
  "relay expiry",
  "window cutoff",
  "board replacement",
  "board freshness",
  "retry at capacity",
] as const)("validates each result's own %s on cache hits and for late joiners", (reason) =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const atCapacity = reason === "retry at capacity";
      const cutoff = reason === "relay expiry" || reason === "window cutoff" || atCapacity;
      let board = { current: true };
      const reads = yield* makeSharedReads(
        { currentRevision: () => 0, subscriberScope: () => scope },
        (value: { board: typeof board; deadline: number | null }) => value.deadline,
        (value) => value.board === board && value.board.current,
      );
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const retryStarted = yield* Deferred.make<void>();
      const retryRelease = yield* Deferred.make<void>();
      const filler = Effect.never;
      const fill = (key: number) =>
        Effect.forkIn(reads(String(key), 0, filler), scope, {
          startImmediately: true,
        });
      let starts = 0;
      const load = Effect.gen(function* () {
        const value = { board, deadline: cutoff && starts === 0 ? 1_000 : null };
        if (++starts === 1) {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        } else if (atCapacity) {
          yield* Deferred.succeed(retryStarted, undefined);
          yield* Deferred.await(retryRelease);
        }
        return value;
      });
      const read = reads("project", 0, load);
      const original = yield* Effect.forkChild(
        atCapacity ? Effect.tap(read, () => fill(7)) : read,
        { startImmediately: true },
      );
      yield* Deferred.await(entered);
      if (atCapacity) {
        for (let key = 0; key < 7; key++) yield* fill(key);
      }
      const old = board;
      if (cutoff) yield* TestClock.adjust("1 second");
      if (reason === "board replacement") board = { current: true };
      if (reason === "board freshness") board.current = false;
      const second = yield* Effect.forkChild(read, { startImmediately: true });
      const third = yield* Effect.forkChild(read, { startImmediately: true });
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(original)).board).toBe(old);
      if (atCapacity) {
        yield* Deferred.await(retryStarted);
        yield* Deferred.succeed(retryRelease, undefined);
      }
      const fresh = yield* Fiber.join(second);
      expect(yield* Fiber.join(third)).toBe(fresh);
      expect(fresh).toMatchObject({ board, deadline: null });
      expect(starts).toBe(2);
      if (reason === "board freshness") board = { current: true };
      else board.current = false;
      expect((yield* read).board).toBe(board);
      expect(starts).toBe(3);
    }),
  ),
);

it.effect("keeps eight running loads, shares them without a subscriber, and cancels orphans", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const reads = yield* makeSharedReads(
        { currentRevision: () => 0, subscriberScope: () => null },
        (_: number) => null,
        () => true,
      );
      const release = yield* Deferred.make<void>();
      let starts = 0;
      let stops = 0;
      const started = yield* Queue.unbounded<number>();
      const load = Effect.sync(() => ++starts).pipe(
        Effect.tap((id) => Queue.offer(started, id).pipe(Effect.andThen(Deferred.await(release)))),
        Effect.ensuring(Effect.sync(() => void stops++)),
      );
      const fork = (key: string) =>
        Effect.forkChild(reads(key, 0, load), { startImmediately: true });
      const original = yield* fork("0");
      expect(yield* Queue.take(started)).toBe(1);
      for (let key = 1; key < 8; key++) {
        yield* fork(String(key));
        yield* Queue.take(started);
      }
      const overflow = yield* fork("overflow");
      expect(yield* Queue.take(started)).toBe(9);
      const another = yield* fork("overflow");
      expect(yield* Queue.take(started)).toBe(10);
      const joiner = yield* fork("0");
      yield* Fiber.interrupt(original);
      expect(stops).toBe(0);
      yield* Fiber.interrupt(another);
      expect(stops).toBe(1);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(joiner)).toBe(1);
      expect(yield* Fiber.join(overflow)).toBe(9);
      expect(starts).toBe(10);
      expect(yield* reads("0", 0, load)).toBe(11);

      const entered = yield* Deferred.make<void>();
      const closing = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<void>();
      const orphan = reads(
        "orphan",
        0,
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(
            Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(stop))),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const last = yield* Effect.forkChild(orphan, { startImmediately: true });
        yield* Deferred.await(entered);
        const cancel = yield* Effect.forkChild(Fiber.interrupt(last), { startImmediately: true });
        yield* Deferred.await(closing);
        const replacement = yield* Effect.forkChild(reads("orphan", 0, load), {
          startImmediately: true,
        });
        expect(starts).toBe(11);
        yield* Deferred.succeed(stop, undefined);
        yield* Fiber.join(cancel);
        expect(yield* Fiber.join(replacement)).toBe(12);
      }).pipe(Effect.ensuring(Deferred.succeed(stop, undefined)));
    }),
  ),
);

it.effect("evicts the oldest finished read and never retains failed or obsolete loads", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      let revision = 0;
      const reads = yield* makeSharedReads<number, "read failed">(
        { currentRevision: () => revision, subscriberScope: () => scope },
        (_: number) => null,
        () => true,
      );
      let starts = 0;
      const count = Effect.sync(() => ++starts);
      for (let key = 0; key < 8; key++) yield* reads(String(key), revision, count);
      expect(yield* reads("0", revision, count)).toBe(1);
      yield* reads("8", revision, count);
      expect(yield* reads("1", revision, count)).toBe(2);
      expect(yield* reads("0", revision, count)).toBe(10);
      expect((yield* Effect.exit(reads("defect", revision, Effect.die("read failed"))))._tag).toBe(
        "Failure",
      );
      expect(yield* reads("defect", revision, count)).toBe(11);
      const failed = reads("failure", revision, Effect.fail("read failed" as const));
      expect(yield* Effect.flip(failed)).toBe("read failed");
      expect(yield* reads("failure", revision, Effect.succeed(99))).toBe(99);

      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const old = yield* reads(
        "delayed",
        revision,
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return yield* count;
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      revision++;
      expect(yield* reads("delayed", revision, count)).toBe(12);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(old)).toBe(13);
      expect(yield* reads("delayed", 0, count)).toBe(14);
      expect(yield* reads("delayed", revision, count)).toBe(12);
    }),
  ),
);

it.effect(
  "counts the ten-second lifetime from the start even when the registry has no boards",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const reads = yield* makeSharedReads(
          { currentRevision: () => 0, subscriberScope: () => scope },
          (_: number) => null,
          () => true,
        );
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const first = yield* reads(
          "project",
          0,
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(1),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("9 seconds");
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(first)).toBe(1);
        expect(yield* reads("project", 0, Effect.succeed(2))).toBe(1);
        yield* TestClock.adjust("1 second");
        expect(yield* reads("project", 0, Effect.succeed(2))).toBe(2);
      }),
    ),
);
