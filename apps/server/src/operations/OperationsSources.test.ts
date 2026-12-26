import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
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

      const peek = (focused: boolean) =>
        Effect.map(Clock.currentTimeMillis, (now) =>
          scheduler.peekBoard(environmentId, projectId, focused, now),
        );
      yield* TestClock.adjust("60 seconds");
      expect(yield* peek(true)).toBeNull();
      expect(yield* peek(false)).toMatchObject({ kind: "current" });
      expect(yield* Queue.size(started)).toBe(0);
      expect(yield* scheduler.observeBoard(environmentId, projectId, true)).toMatchObject({
        kind: "stale",
        board: { active: false },
        code: "refresh_pending",
      });
      expect(yield* Queue.take(started)).toBe(projectId);
      expect(yield* peek(false)).toBeNull();
      yield* Scope.close(scope, Exit.void);
      expect(yield* Queue.take(stopped)).toBe(projectId);
    }),
);

it.effect(
  "fences pruned in-flight reads from cache/notify on success, failure and not_configured and allows re-added projects a fresh read without leaking concurrency",
  () =>
    Effect.gen(function* () {
      const updates = yield* Queue.unbounded<{
        readonly projectId: ProjectId;
        readonly changed: boolean;
        readonly retryAt: number;
      }>();
      const ids = Array.from({ length: 65 }, (_, i) =>
        ProjectId.make(`b-${String(i + 1).padStart(2, "0")}`),
      );
      const b01 = ids[0]!;
      const b64 = ids[63]!;
      const b65 = ids[64]!;
      const gateOld64 = yield* Deferred.make<void>();
      const old64Entered = yield* Deferred.make<void>();
      const gateFail = yield* Deferred.make<void>();
      const failEntered = yield* Deferred.make<void>();
      const gateNotCfg1 = yield* Deferred.make<void>();
      const notCfg1Entered = yield* Deferred.make<void>();
      const gateRe1 = yield* Deferred.make<void>();
      const re1Entered = yield* Deferred.make<void>();
      const gateRe2 = yield* Deferred.make<void>();
      const re2Entered = yield* Deferred.make<void>();
      const gateSlot1 = yield* Deferred.make<void>();
      const slot1Entered = yield* Deferred.make<void>();
      const gateSlot2 = yield* Deferred.make<void>();
      const slot2Entered = yield* Deferred.make<void>();
      const projFail = ProjectId.make("b-fail");
      const projNotCfg = ProjectId.make("b-notcfg");
      const projRe = ProjectId.make("b-re");
      const pSlot1 = ProjectId.make("slot-1");
      const pSlot2 = ProjectId.make("slot-2");
      let reAttempts = 0;
      let notCfgAttempts = 0;
      let b01Reads = 0;

      const scheduler = yield* makeBoardScheduler(
        (_envId, projectId) =>
          Effect.gen(function* () {
            if (projectId === b01) b01Reads++;
            if (projectId === b64) {
              yield* Deferred.succeed(old64Entered, undefined);
              yield* Deferred.await(gateOld64);
              return success;
            }
            if (projectId === projFail) {
              yield* Deferred.succeed(failEntered, undefined);
              yield* Deferred.await(gateFail);
              return failure;
            }
            if (projectId === projNotCfg) {
              if (++notCfgAttempts === 1) {
                yield* Deferred.succeed(notCfg1Entered, undefined);
                yield* Deferred.await(gateNotCfg1);
                return { kind: "not_configured" } as const;
              }
              return success;
            }
            if (projectId === projRe) {
              const n = ++reAttempts;
              if (n === 1) {
                yield* Deferred.succeed(re1Entered, undefined);
                yield* Effect.uninterruptible(Deferred.await(gateRe1));
                return { kind: "success", board: { active: false } } as const;
              }
              yield* Deferred.succeed(re2Entered, undefined);
              yield* Deferred.await(gateRe2);
              return {
                kind: "success",
                board: {
                  active: true,
                  projectId: projRe,
                  coverage: "covered",
                  skippedTasks: 0,
                  skippedStale: 0,
                  claims: [],
                  stale: [],
                  leadDisagreement: null,
                  scheduleHolderMissing: false,
                  rotateLead: { rotate: false },
                },
              } as const;
            }
            if (projectId === pSlot1) {
              yield* Deferred.succeed(slot1Entered, undefined);
              yield* Deferred.await(gateSlot1);
              return success;
            }
            if (projectId === pSlot2) {
              yield* Deferred.succeed(slot2Entered, undefined);
              yield* Deferred.await(gateSlot2);
              return success;
            }
            return success;
          }),
        () => 0.5,
      );
      yield* Stream.runForEach(scheduler.boardUpdates, (u) => Queue.offer(updates, u)).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );

      // 1. Cache 63 fresh boards (b-01..b-63), hold b-64 in flight, prune b-64 & admit b-65, finish b-65, then finish old b-64.
      yield* scheduler.pruneBoards(environmentId, new Set(ids.slice(0, 64)));
      for (const id of ids.slice(0, 63)) yield* scheduler(environmentId, id, false);
      expect(b01Reads).toBe(1);
      const old64Fiber = yield* Effect.forkScoped(scheduler(environmentId, b64, false), {
        startImmediately: true,
      });
      yield* Deferred.await(old64Entered);

      const trackedWith65 = new Set([...ids.slice(0, 63), b65]);
      yield* scheduler.pruneBoards(environmentId, trackedWith65);
      yield* scheduler(environmentId, b65, false);
      yield* TestClock.adjust("10 millis");
      yield* Queue.clear(updates);

      // Release old b-64 -> must NOT cache, must NOT notify, and must NOT evict b-01!
      yield* Deferred.succeed(gateOld64, undefined);
      expect((yield* Fiber.join(old64Fiber)).kind).toBe("current");
      yield* TestClock.adjust("10 millis");
      expect(yield* Queue.poll(updates)).toEqual(Option.none());
      expect(yield* scheduler.observeBoard(environmentId, b01, false)).toMatchObject({
        kind: "current",
      });
      expect(b01Reads).toBe(1);

      // 2. Old pruned read failing must write nothing and send no notification.
      yield* scheduler.pruneBoards(environmentId, new Set([b01, projFail]));
      const failFiber = yield* Effect.forkScoped(scheduler(environmentId, projFail, false), {
        startImmediately: true,
      });
      yield* Deferred.await(failEntered);
      yield* scheduler.pruneBoards(environmentId, new Set([b01]));
      yield* Queue.clear(updates);
      yield* Deferred.succeed(gateFail, undefined);
      expect((yield* Fiber.join(failFiber)).kind).toBe("unavailable");
      yield* TestClock.adjust("10 millis");
      expect(yield* Queue.poll(updates)).toEqual(Option.none());

      // 3. Old pruned read returning not_configured must not delete a re-added project's fresh cache or notify.
      yield* scheduler.pruneBoards(environmentId, new Set([b01, projNotCfg]));
      const notCfgFiber = yield* Effect.forkScoped(scheduler(environmentId, projNotCfg, false), {
        startImmediately: true,
      });
      yield* Deferred.await(notCfg1Entered);
      yield* scheduler.pruneBoards(environmentId, new Set([b01]));
      yield* scheduler.pruneBoards(environmentId, new Set([b01, projNotCfg]));
      expect((yield* scheduler(environmentId, projNotCfg, false)).kind).toBe("current");
      yield* TestClock.adjust("10 millis");
      yield* Queue.clear(updates);
      yield* Deferred.succeed(gateNotCfg1, undefined);
      expect((yield* Fiber.join(notCfgFiber)).kind).toBe("not_configured");
      yield* TestClock.adjust("10 millis");
      expect(yield* Queue.poll(updates)).toEqual(Option.none());
      expect(yield* scheduler.observeBoard(environmentId, projNotCfg, false)).toMatchObject({
        kind: "current",
      });

      // 4. Project removed and re-added mid-read (via observeBoard + uninterruptible old read) gets a fresh read whose result wins; old read does not overwrite or leak running slots.
      yield* scheduler.pruneBoards(environmentId, new Set([b01, projRe]));
      expect(yield* scheduler.observeBoard(environmentId, projRe, true)).toBeNull();
      yield* Deferred.await(re1Entered);
      yield* scheduler.pruneBoards(environmentId, new Set([b01]));
      yield* scheduler.pruneBoards(environmentId, new Set([b01, projRe]));
      expect(yield* scheduler.observeBoard(environmentId, projRe, true)).toBeNull();
      yield* Deferred.await(re2Entered);
      expect(reAttempts).toBe(2);
      yield* Deferred.succeed(gateRe2, undefined);
      yield* TestClock.adjust("10 millis");
      expect(yield* scheduler.observeBoard(environmentId, projRe, true)).toMatchObject({
        kind: "current",
        board: { active: true },
      });
      yield* Queue.clear(updates);

      // Old read #1 finishes after #2 -> writes nothing, notifies nothing, and releases its running slot cleanly.
      yield* Deferred.succeed(gateRe1, undefined);
      yield* TestClock.adjust("10 millis");
      expect(yield* Queue.poll(updates)).toEqual(Option.none());
      expect(yield* scheduler.observeBoard(environmentId, projRe, true)).toMatchObject({
        kind: "current",
        board: { active: true },
      });

      // Verify both concurrency slots are free (both reads enter simultaneously before either completes).
      yield* scheduler.pruneBoards(environmentId, new Set([pSlot1, pSlot2]));
      const f1 = yield* Effect.forkScoped(scheduler(environmentId, pSlot1, false), {
        startImmediately: true,
      });
      const f2 = yield* Effect.forkScoped(scheduler(environmentId, pSlot2, false), {
        startImmediately: true,
      });
      yield* Deferred.await(slot1Entered);
      yield* Deferred.await(slot2Entered);
      yield* Deferred.succeed(gateSlot1, undefined);
      yield* Deferred.succeed(gateSlot2, undefined);
      expect((yield* Fiber.join(f1)).kind).toBe("current");
      expect((yield* Fiber.join(f2)).kind).toBe("current");
    }).pipe(Effect.scoped),
);

it.effect("only reports a not-configured board when it removes an observation", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project");
    let next: typeof success | { readonly kind: "not_configured" } = success;
    const scheduler = yield* makeBoardScheduler(
      () => Effect.sync(() => next),
      () => 0.5,
    );
    const updates = yield* Queue.unbounded<{
      readonly projectId: ProjectId;
      readonly changed: boolean;
    }>();
    yield* Stream.runForEach(scheduler.boardUpdates, (update) => Queue.offer(updates, update)).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* scheduler(environmentId, projectId, false);
    expect(yield* Queue.take(updates)).toMatchObject({ projectId, changed: true });

    next = { kind: "not_configured" };
    yield* scheduler(environmentId, projectId, false);
    expect(yield* Queue.take(updates)).toMatchObject({ projectId, changed: true });

    yield* scheduler(environmentId, projectId, false);
    yield* TestClock.adjust("1 millis");
    expect(yield* Queue.poll(updates)).toEqual(Option.none());
  }).pipe(Effect.scoped),
);

it.effect("waits for a pruned refresh to finish cancelling at shutdown", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project");
    const started = yield* Deferred.make<void>();
    const cancelling = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const scheduler = yield* makeBoardScheduler(
      () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Deferred.succeed(cancelling, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ),
        ),
      () => 0.5,
    );
    yield* Effect.gen(function* () {
      yield* scheduler.pruneBoards(environmentId, new Set([projectId]));
      yield* scheduler.observeBoard(environmentId, projectId, false, { background: true });
      yield* Deferred.await(started);
      yield* scheduler.pruneBoards(environmentId, new Set());
      yield* Deferred.await(cancelling);

      const shutdown = yield* scheduler.cancelBackgroundRefreshes.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      expect(shutdown.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(shutdown);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
  }).pipe(Effect.scoped),
);
