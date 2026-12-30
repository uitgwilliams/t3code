import type { OperationsFeed, OperationsFeedEvent } from "@t3tools/contracts/operations/feed";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { OperationsFeedFailureReason, OperationsFeedReadResult } from "./uitDeskFeedSource.ts";

const REFRESH_INTERVAL_MS = 120_000;
type Subscriber = {
  readonly signal: Queue.Queue<void, Cause.Done>;
  seenFeed: number;
  seenChecked: number;
  seenFailure: number;
};

export const makeOperationsFeed = Effect.fn("OperationsFeed.make")(function* (
  read: () => Effect.Effect<OperationsFeedReadResult>,
) {
  const scope = yield* Scope.Scope;
  const monoMs = Effect.map(Clock.monotonicTimeNanos, (ns) => Number(ns / 1_000_000n));
  const wake = yield* Queue.sliding<void>(1);
  const subscribers = new Set<Subscriber>();

  let closed = false;
  let lastRunStartedMs: number | null = null;
  let [feedVer, checkedVer, failureVer] = [0, 0, 0];
  let lastGood: { readonly feed: OperationsFeed; readonly checkedAt: string } | null = null;
  let latestFailure: {
    readonly reason: OperationsFeedFailureReason;
    readonly attemptedAt: string;
  } | null = null;

  const nextEvent = (sub: Subscriber): OperationsFeedEvent | null => {
    if (lastGood && sub.seenFeed < feedVer) {
      sub.seenFeed = feedVer;
      sub.seenChecked = checkedVer;
      return { _tag: "feed", ...lastGood };
    }
    if (lastGood && sub.seenChecked < checkedVer) {
      sub.seenChecked = checkedVer;
      return { _tag: "checked", checkedAt: lastGood.checkedAt };
    }
    if (latestFailure && sub.seenFailure < failureVer) {
      sub.seenFailure = failureVer;
      return { _tag: "failed", ...latestFailure };
    }
    return null;
  };

  // Untraced internal runner step; read() owns the host-command span.
  const runOnce = Effect.fnUntraced(function* () {
    const fiber = yield* Effect.forkChild(Effect.suspend(read), { startImmediately: true });
    const exit = yield* Fiber.await(fiber);
    let result: OperationsFeedReadResult;
    if (Exit.isFailure(exit)) {
      yield* Effect.logWarning("OperationsFeed read failed").pipe(
        Effect.annotateLogs({ reason: "read_failed" }),
      );
      result = { kind: "failed", reason: "read_failed" };
    } else result = exit.value;
    const stampedAt = DateTime.formatIso(yield* DateTime.now);
    if (result.kind === "feed") {
      latestFailure = null;
      checkedVer++;
      if (!lastGood || lastGood.feed.contentHash !== result.feed.contentHash) {
        feedVer++;
        lastGood = { feed: result.feed, checkedAt: stampedAt };
      } else lastGood = { feed: lastGood.feed, checkedAt: stampedAt };
    } else {
      failureVer++;
      latestFailure = { reason: result.reason, attemptedAt: stampedAt };
    }
    for (const sub of subscribers) Queue.offerUnsafe(sub.signal, undefined);
  });

  const runner = Effect.forever(
    Effect.gen(function* () {
      yield* Queue.clear(wake);
      if (subscribers.size === 0) return yield* Queue.take(wake);
      const now = yield* monoMs;
      if (subscribers.size === 0) return;
      const waitMs = lastRunStartedMs === null ? 0 : lastRunStartedMs + REFRESH_INTERVAL_MS - now;
      if (waitMs > 0)
        return yield* Effect.raceFirst(Effect.sleep(Duration.millis(waitMs)), Queue.take(wake));
      lastRunStartedMs = now;
      yield* runOnce();
    }),
  );

  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      closed = true;
      for (const sub of subscribers) Queue.endUnsafe(sub.signal);
    }),
  );
  yield* Effect.forkIn(runner, scope, { startImmediately: true });

  const subscribe: Stream.Stream<OperationsFeedEvent> = Stream.unwrap(
    Effect.map(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const sub: Subscriber = {
            signal: yield* Queue.sliding<void, Cause.Done>(1),
            seenFeed: 0,
            seenChecked: 0,
            seenFailure: 0,
          };
          const initial: OperationsFeedEvent[] = [];
          if (!closed) {
            for (let e = nextEvent(sub); e !== null; e = nextEvent(sub)) initial.push(e);
            subscribers.add(sub);
            Queue.offerUnsafe(wake, undefined);
          }
          return { sub, initial };
        }),
        ({ sub }) =>
          Effect.sync(() => {
            subscribers.delete(sub);
            Queue.endUnsafe(sub.signal);
            if (subscribers.size === 0) Queue.offerUnsafe(wake, undefined);
          }),
      ),
      ({ sub, initial }) =>
        Stream.concat(
          Stream.fromIterable(initial),
          Stream.unfold(
            undefined,
            // Untraced per-event pull loop for subscriber delivery.
            Effect.fnUntraced(function* () {
              while (!closed) {
                const event = nextEvent(sub);
                if (event !== null) return [event, undefined] as const;
                const taken = yield* Effect.exit(Queue.take(sub.signal));
                if (Exit.isFailure(taken)) {
                  if (Cause.hasInterruptsOnly(taken.cause)) return yield* Effect.interrupt;
                  return;
                }
              }
            }),
          ),
        ),
    ),
  );

  return { subscribe };
});
