import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Option from "effect/Option";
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
  "backs off with stale results, resets on success and evicts the oldest of 64 projects",
  () =>
    Effect.gen(function* () {
      let next: typeof success | typeof failure | { kind: "not_configured" } = success;
      let random = 0.5;
      let calls = 0;
      const scheduler = yield* makeBoardScheduler(
        () =>
          Effect.sync(() => {
            calls++;
            return next;
          }),
        () => random,
      );
      const read = (id: string) => scheduler(environmentId, ProjectId.make(id), false);
      const first = yield* read("first");
      expect(first.kind).toBe("current");
      next = failure;
      let failures = 0;
      for (const [sample, delay] of [
        [0, 25_500],
        [1, 69_000],
        [0.5, 120_000],
        [0.5, 300_000],
        [0.5, 300_000],
      ] as const) {
        random = sample;
        failures++;
        expect(yield* read("first")).toMatchObject({
          kind: "stale",
          board: { active: false },
          consecutiveFailures: failures,
          ...(first.kind === "current" && { lastSuccessAt: first.lastSuccessAt }),
        });
        yield* TestClock.adjust(`${delay - 1} millis`);
        const before = calls;
        expect((yield* read("first")).kind).toBe("stale");
        expect(
          (yield* scheduler.observeBoard(environmentId, ProjectId.make("first"), true))?.kind,
        ).toBe("stale");
        expect(calls).toBe(before);
        yield* TestClock.adjust("1 millis");
      }
      expect((yield* read("absent")).kind).toBe("unavailable");
      next = success;
      expect(yield* read("first")).toMatchObject({ kind: "current", consecutiveFailures: 0 });
      next = failure;
      expect(yield* read("first")).toMatchObject({ kind: "stale", consecutiveFailures: 1 });
      next = success;
      for (let index = 0; index < 63; index++) yield* read(`extra-${index}`);
      expect((yield* read("first")).kind).toBe("stale");
      yield* read("extra-63");
      yield* TestClock.adjust("30 seconds");
      next = failure;
      expect(yield* read("first")).toMatchObject({ kind: "stale", consecutiveFailures: 2 });
      expect(yield* read("extra-0")).toMatchObject({ kind: "unavailable", consecutiveFailures: 1 });

      const cached = yield* read("extra-63");
      expect(cached).toMatchObject({ kind: "stale", consecutiveFailures: 1 });
      yield* TestClock.adjust("30 seconds");
      next = { kind: "not_configured" };
      expect(yield* read("extra-63")).toEqual({ kind: "not_configured" });
      next = failure;
      expect(yield* read("extra-63")).toMatchObject({
        kind: "unavailable",
        consecutiveFailures: 1,
      });
    }).pipe(Effect.scoped),
);

it.effect(
  "waits for a closing read and keeps the same project independent across environments",
  () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<EnvironmentId>();
      const closing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const otherEnvironment = EnvironmentId.make("other");
      const id = ProjectId.make("project");
      let first = true;
      const scheduler = yield* makeBoardScheduler(
        (environment) =>
          Effect.gen(function* () {
            yield* Queue.offer(starts, environment);
            if (first) {
              first = false;
              return yield* Effect.never.pipe(
                Effect.ensuring(
                  Deferred.succeed(closing, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  ),
                ),
              );
            }
            return success;
          }),
        () => 0.5,
      );
      const original = yield* scheduler(environmentId, id, false).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      expect(yield* Queue.take(starts)).toBe(environmentId);
      const interrupting = yield* Fiber.interrupt(original).pipe(Effect.forkChild);
      yield* Deferred.await(closing);
      yield* Effect.gen(function* () {
        const replacement = yield* scheduler(environmentId, id, false).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(replacement.pollUnsafe()).toBeUndefined();
        expect(yield* Queue.size(starts)).toBe(0);
        const independent = yield* scheduler(otherEnvironment, id, false).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(yield* Queue.poll(starts)).toEqual(Option.some(otherEnvironment));
        expect(yield* Fiber.join(independent)).toMatchObject({ kind: "current" });
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.await(replacement)).toMatchObject(Exit.succeed({ kind: "current" }));
        expect(yield* Queue.take(starts)).toBe(environmentId);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(interrupting);
    }).pipe(Effect.scoped),
);

it.effect("settles repeated reads after the scheduler scope closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const scheduler = yield* makeBoardScheduler(
      () => Effect.succeed(success),
      () => 0.5,
    ).pipe(Effect.provideService(Scope.Scope, scope));
    yield* Scope.close(scope, Exit.void);
    const read = scheduler(environmentId, ProjectId.make("closed"), false);
    expect((yield* Effect.exit(read))._tag).toBe("Failure");
    const second = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
    expect(second.pollUnsafe()).toMatchObject({ _tag: "Failure" });
  }),
);

it.effect("settles two replacement reads when the scheduler closes during job cleanup", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const closing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let starts = 0;
    const scheduler = yield* makeBoardScheduler(
      () =>
        Effect.sync(() => ++starts).pipe(
          Effect.flatMap((attempt) =>
            attempt === 1
              ? Effect.never.pipe(
                  Effect.ensuring(
                    Deferred.succeed(closing, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                    ),
                  ),
                )
              : Effect.succeed(success),
          ),
        ),
      () => 0.5,
    ).pipe(Effect.provideService(Scope.Scope, scope));
    const read = scheduler(environmentId, ProjectId.make("closing"), false);
    const original = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
    const interrupting = yield* Fiber.interrupt(original).pipe(Effect.forkChild);
    yield* Deferred.await(closing);
    const first = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
    const second = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
    expect(first.pollUnsafe()).toBeUndefined();
    expect(second.pollUnsafe()).toBeUndefined();
    const shutdown = yield* Scope.close(scope, Exit.void).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(shutdown);
    yield* Fiber.join(interrupting);
    yield* Effect.yieldNow;
    expect(first.pollUnsafe()?._tag).toBe("Failure");
    expect(second.pollUnsafe()?._tag).toBe("Failure");
    expect(starts).toBe(1);
  }),
);

it.effect(
  "observes cold and stale boards without waiting and interrupts refresh on scope close",
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const started = yield* Queue.unbounded<ProjectId>();
      const stopped = yield* Queue.unbounded<ProjectId>();
      const gate = yield* Deferred.make<void>();
      const pendingRefresh = yield* Deferred.make<void>();
      let calls = 0;
      const projectId = ProjectId.make("project");
      const scheduler = yield* makeBoardScheduler(
        (_, id) =>
          Queue.offer(started, id).pipe(
            Effect.andThen(
              Effect.suspend(() => Deferred.await(calls++ === 0 ? gate : pendingRefresh)),
            ),
            Effect.as(success),
            Effect.ensuring(Queue.offer(stopped, id)),
          ),
        () => 0.5,
      ).pipe(Scope.provide(scope));
      expect(yield* scheduler.observeBoard(environmentId, projectId, true)).toBeNull();
      expect(yield* Queue.take(started)).toBe(projectId);
      const waiter = yield* scheduler(environmentId, projectId, true).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(waiter);
      yield* Queue.take(stopped);
      expect(yield* scheduler.observeBoard(environmentId, projectId, true)).toMatchObject({
        kind: "current",
      });

      yield* TestClock.adjust("61 seconds");
      expect(yield* scheduler.observeBoard(environmentId, projectId, true)).toMatchObject({
        kind: "stale",
        board: { active: false },
        code: "refresh_pending",
      });
      expect(yield* Queue.take(started)).toBe(projectId);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Queue.take(stopped)).toBe(projectId);
    }),
);
