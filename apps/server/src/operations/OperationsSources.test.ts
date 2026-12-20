import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { makeBoardScheduler } from "./OperationsSources.ts";

const environmentId = EnvironmentId.make("env");
const success = { kind: "success", board: { active: false } } as const;
const failure = { kind: "failure", code: "invalid_board" } as const;

it.effect("shares reads, promotes focused work, and cancels queued and last running waiters", () =>
  Effect.gen(function* () {
    const starts = yield* Queue.unbounded<string>();
    const stops = yield* Queue.unbounded<string>();
    const complete = yield* Deferred.make<void>();
    const scheduler = yield* makeBoardScheduler(
      (_, projectId) =>
        Queue.offer(starts, projectId).pipe(
          Effect.andThen(Deferred.await(complete)),
          Effect.as(success),
          Effect.ensuring(Queue.offer(stops, projectId)),
        ),
      () => 0.5,
    );
    const request = (id: string, focused = false) =>
      scheduler(environmentId, ProjectId.make(id), focused).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
    const a = yield* request("a");
    const sharedA = yield* request("a", true);
    const b = yield* request("b");
    expect(yield* Queue.take(starts)).toBe("a");
    expect(yield* Queue.take(starts)).toBe("b");
    const cancelled = yield* request("cancelled");
    const background = yield* request("background");
    const promoted = yield* request("promoted");
    const focused = yield* request("promoted", true);
    expect(yield* Queue.size(starts)).toBe(0);
    yield* Fiber.interrupt(cancelled);
    yield* Fiber.interrupt(a);
    expect(yield* Queue.size(stops)).toBe(0);
    yield* Fiber.interrupt(sharedA);
    expect(yield* Queue.take(stops)).toBe("a");
    expect(yield* Queue.take(starts)).toBe("promoted");
    yield* Fiber.interrupt(b);
    expect(yield* Queue.take(starts)).toBe("background");
    yield* Deferred.succeed(complete, undefined);
    for (const fiber of [background, promoted, focused]) {
      expect(yield* Fiber.join(fiber)).toMatchObject({ kind: "current", board: { active: false } });
    }
    expect(yield* Queue.size(starts)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect(
  "backs off with stale results, resets on success and evicts the oldest of 16 projects",
  () =>
    Effect.gen(function* () {
      let next: typeof success | typeof failure = success;
      let calls = 0;
      const scheduler = yield* makeBoardScheduler(
        () =>
          Effect.sync(() => {
            calls++;
            return next;
          }),
        () => 0.5,
      );
      const read = (id: string) => scheduler(environmentId, ProjectId.make(id), false);
      const first = yield* read("first");
      expect(first.kind).toBe("current");
      next = failure;
      let failures = 0;
      for (const seconds of [30, 60, 120, 300, 300]) {
        failures++;
        expect(yield* read("first")).toMatchObject({
          kind: "stale",
          board: { active: false },
          consecutiveFailures: failures,
          ...(first.kind === "current" && { lastSuccessAt: first.lastSuccessAt }),
        });
        yield* TestClock.adjust(`${seconds * 1000 - 1} millis`);
        const before = calls;
        expect((yield* read("first")).kind).toBe("stale");
        expect(calls).toBe(before);
        yield* TestClock.adjust("1 millis");
      }
      expect((yield* read("absent")).kind).toBe("unavailable");
      next = success;
      expect(yield* read("first")).toMatchObject({ kind: "current", consecutiveFailures: 0 });
      for (let index = 0; index < 16; index++) yield* read(`extra-${index}`);
      next = failure;
      expect(yield* read("first")).toMatchObject({ kind: "unavailable", consecutiveFailures: 1 });
    }).pipe(Effect.scoped),
);
