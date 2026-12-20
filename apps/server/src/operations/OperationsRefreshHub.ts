import type { EnvironmentId, OrchestrationV2DomainEvent, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OperationsSources from "./OperationsSources.ts";

type TimerHint = {
  readonly focus: ProjectId | undefined;
  readonly memberProjectIds?: readonly ProjectId[];
  readonly window: "24h" | "7d";
  expiry: number | null;
  drop: number | null;
};
type Subscriber = {
  readonly projectId: ProjectId | undefined;
  readonly window: "24h" | "7d";
  readonly queue: Queue.Queue<number>;
};
type Inflight = {
  readonly revision: number;
  readonly done: Deferred.Deferred<Exit.Exit<unknown, unknown>>;
  fiber?: Fiber.Fiber<unknown, unknown>;
  waiters: number;
};
type CacheEntry = Inflight | { readonly revision: number; readonly value: unknown; done?: never };

export const relevantOperationsEventTypes = [
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.metadata-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "run.created",
  "run.updated",
  "runtime-request.updated",
] as const satisfies readonly OrchestrationV2DomainEvent["type"][];

const relevantSet: ReadonlySet<string> = new Set(relevantOperationsEventTypes);

export function isRelevantOperationsEvent(event: OrchestrationV2DomainEvent): boolean {
  if (event.type === "turn-item.updated") {
    return event.payload.type === "secret_request" || event.payload.type === "link_request";
  }
  if (event.type === "node.updated") {
    return event.payload.kind === "root_turn" && event.payload.runId === null;
  }
  return relevantSet.has(event.type);
}

function earliestDeadline(hints: Iterable<TimerHint>, subs: Iterable<Subscriber>) {
  let min = Number.POSITIVE_INFINITY;
  for (const h of hints) {
    for (const s of subs) {
      const ok =
        h.focus === undefined
          ? s.projectId === undefined
          : !s.projectId || s.projectId === h.focus || h.memberProjectIds?.includes(s.projectId);
      if (!ok) continue;
      if (h.expiry !== null && h.expiry < min) min = h.expiry;
      if (s.window === h.window && h.drop !== null && h.drop < min) min = h.drop;
    }
  }
  return Number.isFinite(min) ? min : null;
}

export class OperationsRefreshHub extends Context.Service<
  OperationsRefreshHub,
  {
    readonly currentRevision: () => number;
    readonly load: <A, E>(
      key: string,
      run: (revision: number) => Effect.Effect<A, E>,
      isCacheable: (value: A) => boolean,
    ) => Effect.Effect<A, E>;
    readonly observeTimerHint: (hint: TimerHint) => Effect.Effect<void>;
    readonly subscribe: <A extends { readonly revision: number }, E>(
      input: { readonly projectId?: ProjectId; readonly window?: "24h" | "7d" },
      hello: Effect.Effect<A, E>,
    ) => Stream.Stream<A | { readonly _tag: "update"; readonly revision: number }, E>;
  }
>()("t3/operations/OperationsRefreshHub") {}

const make = Effect.fn("OperationsRefreshHub.make")(function* <E>(
  domainEvents: Stream.Stream<OrchestrationV2DomainEvent, E>,
) {
  const hubScope = yield* Scope.Scope;
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const host = yield* OperationsSources.OperationsSources;

  let revision = Math.max(0, Math.floor(yield* Clock.currentTimeMillis));
  const subscribers = new Set<Subscriber>();
  const cache = new Map<string, CacheEntry>();
  const timerHints = new Map<string, TimerHint>();
  const boardRetryAt = new Map<ProjectId, number>();
  const hubWake = yield* Queue.sliding<void>(1);
  const boardWake = yield* Queue.sliding<void>(1);
  const lifecycle = Semaphore.makeUnsafe(1);
  let activeScope: Scope.Closeable | null = null;
  let dropCacheFiber: Fiber.Fiber<void> | null = null;
  let dirty: { first: number; last: number } | null = null;
  let timer: { deadline: number; fireAt: number } | null = null;

  const rememberCache = (key: string, entry: CacheEntry) => {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  };
  const bumpRevision = (now: number) => {
    revision = Math.max(revision + 1, Math.floor(now));
    cache.clear();
    return revision;
  };
  const syncTimer = (now: number, notify = true) => {
    const next = earliestDeadline(timerHints.values(), subscribers);
    if (next === null) timer = null;
    else if (next !== timer?.deadline)
      timer = { deadline: next, fireAt: Math.max(now + 1_000, next) };
    if (notify) Queue.offerUnsafe(hubWake, undefined);
  };
  // Untraced internal transitions run under caller spans or background hub loops.
  const markDirty = Effect.fnUntraced(function* () {
    if (!activeScope) return;
    const now = yield* Clock.currentTimeMillis;
    if (dirty) dirty.last = now;
    else {
      dirty = { first: now, last: now };
      Queue.offerUnsafe(hubWake, undefined);
    }
  });

  const runScheduler = Effect.forever(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const coalesceAt = dirty
        ? Math.min(dirty.last + 2_000, dirty.first + 5_000)
        : Number.POSITIVE_INFINITY;
      const nextAt = Math.min(coalesceAt, timer?.fireAt ?? Number.POSITIVE_INFINITY);
      if (!Number.isFinite(nextAt)) return yield* Queue.take(hubWake);
      if (nextAt > now)
        return yield* Effect.raceFirst(
          Effect.sleep(Duration.millis(nextAt - now)),
          Queue.take(hubWake),
        );
      if (timer && timer.fireAt <= now) {
        for (const [k, h] of timerHints) {
          if (h.expiry !== null && h.expiry <= now) h.expiry = null;
          if (h.drop !== null && h.drop <= now) h.drop = null;
          if (h.expiry === null && h.drop === null) timerHints.delete(k);
        }
        timer = null;
        syncTimer(now, false);
      }
      dirty = null;
      const next = bumpRevision(now);
      for (const sub of subscribers) Queue.offerUnsafe(sub.queue, next);
    }),
  );

  const watchDomainEvents = Effect.fnUntraced(function* () {
    let attempt = 0;
    while (true) {
      const exit = yield* Effect.exit(
        Stream.runForEach(domainEvents, (e) => {
          attempt = 0;
          return isRelevantOperationsEvent(e) ? markDirty() : Effect.void;
        }),
      );
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return;
      attempt++;
      yield* Effect.logWarning("OperationsRefreshHub domainEvents stream ended; resubscribing", {
        attempt,
        cause: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "ended",
      });
      yield* markDirty();
      yield* Effect.sleep(Duration.millis(Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5))));
    }
  });

  type RegistryResult = Effect.Success<
    ReturnType<OperationsSources.OperationsSources["Service"]["projects"]>
  >;
  const runBoardLoop = Effect.fnUntraced(function* (
    envId: EnvironmentId,
    initial: Exclude<RegistryResult, { readonly kind: "not_configured" }>,
  ) {
    let pending: RegistryResult | null = initial;
    let lastKind: "registered" | "failure" = initial.kind;
    while (true) {
      const reg: RegistryResult = pending ?? (yield* host.projects());
      pending = null;
      if (reg.kind === "not_configured") return;
      if (reg.kind !== lastKind) {
        lastKind = reg.kind;
        yield* markDirty();
      }
      const now = yield* Clock.currentTimeMillis;
      let nextWakeAt = Number.POSITIVE_INFINITY;
      if (reg.kind === "registered") {
        const focused = new Set<ProjectId>();
        for (const s of subscribers)
          if (s.projectId) focused.add(reg.members.get(s.projectId)?.projectId ?? s.projectId);
        for (const { projectId } of reg.projects.values()) {
          const isFocused = focused.has(projectId);
          const interval = isFocused ? 60_000 : 180_000;
          const obs = yield* host.observeBoard(envId, projectId, isFocused, { background: true });
          if (obs?.kind === "not_configured") continue;
          const due =
            obs?.kind === "current"
              ? Date.parse(obs.lastSuccessAt) + interval
              : obs && !(obs.kind === "stale" && obs.code === "refresh_pending")
                ? Math.max(boardRetryAt.get(projectId) ?? 0, now + 30_000)
                : now + interval;
          if (due < nextWakeAt) nextWakeAt = due;
        }
      } else {
        nextWakeAt = now + ([...subscribers].some((s) => s.projectId) ? 60_000 : 180_000);
      }
      const target = Number.isFinite(nextWakeAt) ? nextWakeAt : now + 60_000;
      const wait = Math.max(1_000, target - (yield* Clock.currentTimeMillis));
      yield* Effect.raceFirst(Effect.sleep(Duration.millis(wait)), Queue.take(boardWake));
    }
  });

  const register = Effect.fn("OperationsRefreshHub.registerSubscriber")(function* (input: {
    readonly projectId?: ProjectId;
    readonly window?: "24h" | "7d";
  }) {
    return yield* lifecycle.withPermit(
      Effect.gen(function* () {
        const sub: Subscriber = {
          projectId: input.projectId,
          window: input.window ?? "24h",
          queue: yield* Queue.sliding<number>(1),
        };
        subscribers.add(sub);
        if (subscribers.size > 1) {
          Queue.offerUnsafe(boardWake, undefined);
          syncTimer(yield* Clock.currentTimeMillis);
          return sub;
        }
        if (dropCacheFiber) yield* Fiber.interrupt(dropCacheFiber);
        dropCacheFiber = null;
        yield* Queue.clear(hubWake);
        yield* Queue.clear(boardWake);
        bumpRevision(yield* Clock.currentTimeMillis);
        const scope = (activeScope = yield* Scope.fork(hubScope));
        const envId = yield* environment.getEnvironmentId;
        const fork = <A, E2>(e: Effect.Effect<A, E2>) =>
          Effect.forkIn(e, scope, { startImmediately: true });
        const relaySig =
          sql`SELECT state, COUNT(*) AS n, MAX(updated_at) AS u, SUM(origin_revision) AS r,
          SUM(desk_generation) AS g, MIN(expires_at_ms) AS e1, MAX(expires_at_ms) AS e2, MIN(expires_at) AS e3
          FROM g3_desk_card_relays WHERE environment_id = ${envId} GROUP BY state ORDER BY state`.pipe(
            NodeSqliteClient.readOnly,
            Effect.map(JSON.stringify),
            Effect.orElseSucceed(() => "error"),
          );
        yield* fork(watchDomainEvents());
        yield* fork(runScheduler);
        yield* fork(
          Effect.flatMap(relaySig, (initial) => {
            let last = initial;
            return Effect.forever(
              Effect.sleep("10 seconds").pipe(
                Effect.andThen(relaySig),
                Effect.flatMap((next) =>
                  next === last ? Effect.void : ((last = next), markDirty()),
                ),
              ),
            );
          }),
        );
        const initialReg = yield* host.projects();
        if (initialReg.kind === "not_configured") return sub;
        if (host.boardUpdates) {
          yield* fork(
            Stream.runForEach(host.boardUpdates, (u) => {
              boardRetryAt.set(u.projectId, u.retryAt);
              Queue.offerUnsafe(boardWake, undefined);
              return u.changed ? markDirty() : Effect.void;
            }).pipe(Effect.ignore),
          );
        }
        yield* fork(runBoardLoop(envId, initialReg));
        return sub;
      }),
    );
  });

  const unregister = Effect.fn("OperationsRefreshHub.unregisterSubscriber")(function* (
    sub: Subscriber,
  ) {
    return yield* lifecycle.withPermit(
      Effect.gen(function* () {
        subscribers.delete(sub);
        if (subscribers.size > 0) {
          Queue.offerUnsafe(boardWake, undefined);
          syncTimer(yield* Clock.currentTimeMillis);
          return;
        }
        const scope = activeScope;
        activeScope = dirty = timer = null;
        timerHints.clear();
        boardRetryAt.clear();
        if (scope) yield* Scope.close(scope, Exit.void);
        if (host.cancelBackgroundRefreshes) yield* host.cancelBackgroundRefreshes;
        dropCacheFiber = yield* Effect.sleep("30 seconds").pipe(
          Effect.andThen(Effect.sync(() => void (subscribers.size === 0 && cache.clear()))),
          Effect.forkIn(hubScope, { startImmediately: true }),
        );
      }),
    );
  });

  const load = <A, E2>(
    key: string,
    run: (rev: number) => Effect.Effect<A, E2>,
    isCacheable: (value: A) => boolean,
  ): Effect.Effect<A, E2> =>
    Effect.suspend(() =>
      subscribers.size === 0
        ? run(revision)
        : Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const rev = revision;
              const hit = cache.get(key);
              if (hit?.revision === rev && !hit.done) {
                rememberCache(key, hit);
                return hit.value as A;
              }
              const entry: Inflight =
                hit?.revision === rev && hit.done
                  ? (rememberCache(key, hit), hit.waiters++, hit)
                  : { revision: rev, done: Deferred.makeUnsafe(), waiters: 1 };
              if (!entry.fiber) {
                rememberCache(key, entry);
                entry.fiber = yield* Effect.exit(restore(run(rev))).pipe(
                  Effect.tap((exit) =>
                    Effect.sync(() => {
                      if (cache.get(key) === entry) {
                        if (
                          Exit.isSuccess(exit) &&
                          isCacheable(exit.value) &&
                          revision === rev &&
                          subscribers.size > 0
                        )
                          rememberCache(key, { revision: rev, value: exit.value });
                        else cache.delete(key);
                      }
                      Deferred.doneUnsafe(entry.done, Exit.succeed(exit));
                    }),
                  ),
                  Effect.forkIn(hubScope, { startImmediately: true }),
                );
              }
              const exit = yield* restore(Deferred.await(entry.done)).pipe(
                Effect.onInterrupt(() =>
                  Effect.suspend(() =>
                    --entry.waiters > 0
                      ? Effect.void
                      : (cache.get(key) === entry && cache.delete(key),
                        entry.fiber ? Fiber.interrupt(entry.fiber) : Effect.void),
                  ),
                ),
              );
              return Exit.isSuccess(exit)
                ? (exit.value as A)
                : yield* Effect.failCause(exit.cause as Cause.Cause<E2>);
            }),
          ),
    );

  const observeTimerHint = Effect.fnUntraced(function* (hint: TimerHint) {
    if (subscribers.size === 0) return;
    const key = `${hint.window}:${hint.focus ?? ""}`;
    if (hint.expiry === null && hint.drop === null) timerHints.delete(key);
    else timerHints.set(key, { ...hint });
    syncTimer(yield* Clock.currentTimeMillis);
  });

  const subscribe = <A extends { readonly revision: number }, E2>(
    input: { readonly projectId?: ProjectId; readonly window?: "24h" | "7d" },
    hello: Effect.Effect<A, E2>,
  ) =>
    Stream.unwrap(
      Effect.map(Effect.acquireRelease(register(input), unregister), (sub) => {
        let last = -1;
        return Stream.concat(
          Stream.fromEffect(
            hello.pipe(Effect.tap((e) => Effect.sync(() => void (last = e.revision)))),
          ),
          Stream.fromQueue(sub.queue).pipe(
            Stream.filter((rev) => rev > last),
            Stream.map((rev) => ({ _tag: "update" as const, revision: (last = rev) })),
          ),
        );
      }),
    );

  return OperationsRefreshHub.of({
    currentRevision: () => revision,
    load,
    observeTimerHint,
    subscribe,
  });
});

export const layerWithEvents = <E>(domainEvents: Stream.Stream<OrchestrationV2DomainEvent, E>) =>
  Layer.effect(OperationsRefreshHub, make(domainEvents));

export const layer = Layer.unwrap(
  Effect.map(Orchestrator.OrchestratorV2, (o) => layerWithEvents(o.streamDomainEvents)),
);
