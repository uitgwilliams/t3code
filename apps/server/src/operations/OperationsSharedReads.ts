import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import type { OperationsRefreshHub } from "./OperationsRefreshHub.ts";

const limit = 8;
const lifetimeMs = 10_000;

type Flight<A, E> = {
  readonly startedAt: number;
  readonly fiber: Fiber.Fiber<A, E>;
  waiters: number;
  closing?: true;
  retry?: Flight<A, E>;
};

export const makeSharedReads = Effect.fn("OperationsSharedReads.make")(function* <A, E = never>(
  hub: Pick<OperationsRefreshHub["Service"], "currentRevision" | "subscriberScope">,
  deadline: (value: A) => number | null,
  current: (value: A, now: number) => boolean,
) {
  const scope = yield* Scope.Scope;
  const clock = yield* Clock.clockWith(Effect.succeed);
  const elapsedMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  const running = new Map<string, Flight<A, E>>();
  const finished = new Map<
    string,
    {
      readonly value: A;
      readonly startedAt: number;
      readonly subscriberScope: Scope.Scope;
      readonly timer: Fiber.Fiber<void>;
    }
  >();

  const remaining = (value: A, startedAt: number, now: number) =>
    Math.min(lifetimeMs - (elapsedMs() - startedAt), (deadline(value) ?? Infinity) - now);
  const reusable = (value: A, startedAt: number, now: number) =>
    remaining(value, startedAt, now) > 0 && current(value, now);
  const remove = (key: string) => {
    const entry = finished.get(key);
    finished.delete(key);
    entry?.timer.interruptUnsafe();
  };
  const remember = Effect.fn("OperationsSharedReads.remember")(function* (
    key: string,
    revision: number,
    subscriberScope: Scope.Scope | null,
    startedAt: number,
    value: A,
  ) {
    if (!subscriberScope || hub.subscriberScope() !== subscriberScope) return;
    if (revision !== hub.currentRevision()) return;
    const now = clock.currentTimeMillisUnsafe();
    if (!reusable(value, startedAt, now)) return;
    remove(key);
    if (finished.size >= limit) remove(finished.keys().next().value!);
    const timer = yield* Effect.forkIn(
      Effect.sleep(remaining(value, startedAt, now)),
      subscriberScope,
    );
    finished.set(key, { value, startedAt, subscriberScope, timer });
    timer.addObserver(() => {
      if (finished.get(key)?.timer === timer) finished.delete(key);
    });
  });

  const read = Effect.fn("OperationsSharedReads.read")(function* (
    scopeKey: string,
    revision: number,
    load: Effect.Effect<A, E>,
    previous?: Flight<A, E>,
  ): Effect.fn.Return<A, E> {
    const key = `${revision}:${scopeKey}`;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const cached = finished.get(key);
        const now = clock.currentTimeMillisUnsafe();
        if (
          cached &&
          cached.subscriberScope === hub.subscriberScope() &&
          reusable(cached.value, cached.startedAt, now)
        )
          return cached.value;
        if (cached) remove(key);

        let flight = previous?.retry ?? running.get(key);
        if (flight?.closing) {
          if (previous?.retry === flight) delete previous.retry;
          yield* restore(Fiber.await(flight.fiber));
          return yield* restore(read(scopeKey, revision, load, previous));
        }
        const joined = flight !== undefined;
        if (!flight) {
          const admit = running.size < limit;
          if (!admit && !previous) return yield* restore(load);
          const startedAt = elapsedMs();
          const subscriberScope = hub.subscriberScope();
          const fiber = yield* Effect.forkIn(
            load.pipe(
              Effect.tap((value) => remember(key, revision, subscriberScope, startedAt, value)),
            ),
            scope,
          );
          flight = { startedAt, fiber, waiters: 0 };
          if (admit) {
            running.set(key, flight);
            fiber.addObserver(() => {
              if (running.get(key)?.fiber === fiber) running.delete(key);
            });
          }
        }
        if (previous) previous.retry = flight;
        const selected = flight;
        selected.waiters++;
        const value = yield* restore(Fiber.join(selected.fiber)).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (--selected.waiters > 0 || selected.fiber.pollUnsafe()) return Effect.void;
              selected.closing = true;
              if (previous?.retry === selected) delete previous.retry;
              return Fiber.interrupt(selected.fiber);
            }),
          ),
        );
        if (
          joined &&
          !previous &&
          !reusable(value, selected.startedAt, clock.currentTimeMillisUnsafe())
        ) {
          return yield* restore(read(scopeKey, revision, load, selected));
        }
        return value;
      }),
    );
  });

  return read;
});
