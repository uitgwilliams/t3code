import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as OperationsSources from "./OperationsSources.ts";

type TimerHint = {
  readonly focus: ProjectId | undefined;
  readonly memberProjectIds?: readonly ProjectId[];
  readonly window: "24h" | "7d";
  expiry: number | null;
  drop: number | null;
  workersDrop?: number | null;
};
type Subscriber = {
  readonly projectId: ProjectId | undefined;
  readonly window: "24h" | "7d";
  readonly queue: Queue.Queue<number>;
};
export const relevantOperationsEventTypes = [
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.auto-settle-set",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.tags-updated",
  "thread.issue-synced",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.guest-share-updated",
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

function matchesSubscriber(hint: TimerHint, sub: Subscriber): boolean {
  return hint.focus === undefined
    ? sub.projectId === undefined
    : !sub.projectId ||
        sub.projectId === hint.focus ||
        Boolean(hint.memberProjectIds?.includes(sub.projectId));
}

function minDeadline(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function earliestDeadline(hints: Iterable<TimerHint>, subs: Iterable<Subscriber>) {
  let min = Number.POSITIVE_INFINITY;
  for (const h of hints) {
    for (const s of subs) {
      if (!matchesSubscriber(h, s)) continue;
      if (h.expiry !== null && h.expiry < min) min = h.expiry;
      if (h.workersDrop != null && h.workersDrop < min) min = h.workersDrop;
      if (s.window === h.window && h.drop !== null && h.drop < min) min = h.drop;
    }
  }
  return Number.isFinite(min) ? min : null;
}

export class OperationsRefreshHub extends Context.Service<
  OperationsRefreshHub,
  {
    readonly currentRevision: () => number;
    readonly subscriberScope: () => Scope.Scope | null;
    readonly observeRegistryFailure: Effect.Effect<void>;
    readonly observeTimerHint: (hint: TimerHint) => Effect.Effect<void>;
    readonly subscribe: <A extends { readonly revision: number }, E>(
      input: { readonly projectId?: ProjectId; readonly window?: "24h" | "7d" },
      hello: Effect.Effect<A, E>,
    ) => Stream.Stream<A | { readonly _tag: "update"; readonly revision: number }, E>;
  }
>()("t3/operations/OperationsRefreshHub") {}

type RegistryResult = Effect.Success<
  ReturnType<OperationsSources.OperationsSources["Service"]["projects"]>
>;

export function registrySignature(reg: RegistryResult): string {
  if (reg.kind !== "registered") return reg.kind === "failure" ? `failure:${reg.code}` : reg.kind;
  const projects = [...reg.projects.values()]
    .map((p) => [p.projectId, p.shortName] as const)
    .toSorted((a, b) => a[0].localeCompare(b[0]));
  const members = [...reg.members.entries()]
    .map(([member, owner]) => [member, owner.projectId] as const)
    .toSorted((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify([projects, members]);
}

const make = Effect.fn("OperationsRefreshHub.make")(function* <EOpen, EStream>(
  openEvents: Effect.Effect<Stream.Stream<OrchestrationV2DomainEvent, EStream>, EOpen>,
) {
  const hubScope = yield* Scope.Scope;
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const host = yield* OperationsSources.OperationsSources;
  const monoMs = Effect.map(Clock.monotonicTimeNanos, (ns) => Number(ns / 1_000_000n));

  let revision = Math.max(0, Math.floor(yield* Clock.currentTimeMillis));
  const subscribers = new Set<Subscriber>();
  const timerHints = new Map<string, TimerHint>();
  const boardRetryAt = new Map<ProjectId, number>();
  const hubWake = yield* Queue.sliding<void>(1);
  const boardWake = yield* Queue.sliding<void>(1);
  const lifecycle = Semaphore.makeUnsafe(1);
  let registryFailedInRead = false;
  let activeScope: Scope.Closeable | null = null;
  let dirty: { first: number; last: number } | null = null;
  let timer: { deadline: number; fireAt: number } | null = null;

  const bumpRevision = (now: number) => {
    revision = Math.max(revision + 1, Math.floor(now));
    return revision;
  };
  const pruneHint = (h: TimerHint): boolean => {
    let matchExpiry = false;
    let matchDrop = false;
    for (const s of subscribers) {
      if (!matchesSubscriber(h, s)) continue;
      matchExpiry = true;
      if (s.window === h.window) matchDrop = true;
      if (matchExpiry && matchDrop) break;
    }
    if (!matchExpiry) {
      h.expiry = null;
      h.workersDrop = null;
    }
    if (!matchDrop) h.drop = null;
    return h.expiry !== null || h.drop !== null || h.workersDrop != null;
  };
  const syncTimer = (now: number, notify = true) => {
    const next = earliestDeadline(timerHints.values(), subscribers);
    if (next === null) timer = null;
    else if (next !== timer?.deadline) {
      const floorFireAt = Math.max(now + 1_000, next);
      timer = {
        deadline: next,
        fireAt: timer && next < timer.deadline ? Math.min(timer.fireAt, floorFireAt) : floorFireAt,
      };
    }
    if (notify) Queue.offerUnsafe(hubWake, undefined);
  };
  // Untraced internal transitions run under caller spans or background hub loops.
  const markDirty = Effect.fnUntraced(function* () {
    if (!activeScope) return;
    const now = yield* monoMs;
    if (dirty) dirty.last = now;
    else {
      dirty = { first: now, last: now };
      Queue.offerUnsafe(hubWake, undefined);
    }
  });

  const runScheduler = Effect.forever(
    Effect.gen(function* () {
      const wallNow = yield* Clock.currentTimeMillis;
      const mNow = yield* monoMs;
      const coalesceWait = dirty
        ? mNow < dirty.first
          ? 0
          : Math.min(dirty.last + 2_000, dirty.first + 5_000) - mNow
        : Number.POSITIVE_INFINITY;
      const timerWait = timer ? Math.min(timer.fireAt - wallNow, 60_000) : Number.POSITIVE_INFINITY;
      const waitMs = Math.min(coalesceWait, timerWait);
      if (!Number.isFinite(waitMs)) return yield* Queue.take(hubWake);
      if (waitMs > 0)
        return yield* Effect.raceFirst(Effect.sleep(Duration.millis(waitMs)), Queue.take(hubWake));
      if (timer && timer.fireAt <= wallNow) {
        for (const [k, h] of timerHints) {
          if (h.expiry !== null && h.expiry <= wallNow) h.expiry = null;
          if (h.drop !== null && h.drop <= wallNow) h.drop = null;
          if (h.workersDrop != null && h.workersDrop <= wallNow) h.workersDrop = null;
          if (h.expiry === null && h.drop === null && h.workersDrop == null) timerHints.delete(k);
        }
        timer = null;
        syncTimer(wallNow, false);
      }
      dirty = null;
      const next = bumpRevision(wallNow);
      for (const sub of subscribers) Queue.offerUnsafe(sub.queue, next);
    }),
  );

  const watchDomainEvents = Effect.fnUntraced(function* () {
    let attempt = 0;
    while (true) {
      const opened = yield* Effect.exit(openEvents);
      let reason: "open_failed" | "stream_failed" | "stream_ended";
      if (Exit.isFailure(opened)) {
        if (Cause.hasInterruptsOnly(opened.cause)) return;
        reason = "open_failed";
      } else {
        const openedAt = yield* monoMs;
        yield* markDirty();
        const exit = yield* Effect.exit(
          Stream.runForEach(opened.value, (e) =>
            isRelevantOperationsEvent(e) ? markDirty() : Effect.void,
          ),
        );
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return;
        if ((yield* monoMs) - openedAt >= 30_000) attempt = 0;
        reason = Exit.isFailure(exit) ? "stream_failed" : "stream_ended";
        yield* markDirty();
      }
      attempt++;
      yield* Effect.logWarning("OperationsRefreshHub domainEvents resubscribing", {
        reason,
        attempt,
      });
      yield* Effect.sleep(Duration.millis(Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5))));
    }
  });

  const runBoardLoop = Effect.fn("OperationsRefreshHub.runBoardLoop")(function* (
    envId: EnvironmentId,
    scope: Scope.Scope,
  ) {
    let lastSig: string | null = null;
    let listeningBoards = false;
    let trackedProjects: ReadonlySet<ProjectId> | null = null;
    const sweepPace = () => ([...subscribers].some((s) => s.projectId) ? 60_000 : 180_000);
    while (true) {
      const pass = yield* Effect.exit(
        Effect.gen(function* () {
          const sawReadFailure = registryFailedInRead;
          const reg = yield* host.projects();
          const recovered = sawReadFailure && reg.kind !== "failure";
          if (recovered) registryFailedInRead = false;
          const sig = registrySignature(reg);
          if (recovered || sig !== lastSig) {
            lastSig = sig;
            yield* markDirty();
          }
          if (reg.kind === "not_configured") {
            trackedProjects = new Set();
            boardRetryAt.clear();
            if (host.pruneBoards) yield* host.pruneBoards(envId, trackedProjects);
            return "stop" as const;
          }
          if (!listeningBoards && host.boardUpdates) {
            listeningBoards = true;
            yield* Effect.forkIn(
              Stream.runForEach(host.boardUpdates, (u) => {
                Queue.offerUnsafe(boardWake, undefined);
                if (trackedProjects && !trackedProjects.has(u.projectId)) return Effect.void;
                boardRetryAt.set(u.projectId, u.retryAt);
                return u.changed ? markDirty() : Effect.void;
              }).pipe(Effect.ignore),
              scope,
              { startImmediately: true },
            );
          }
          const now = yield* Clock.currentTimeMillis;
          let nextWakeAt = Number.POSITIVE_INFINITY;
          if (reg.kind === "registered") {
            const tracked = OperationsSources.trackedBoardProjects(reg.projects);
            trackedProjects = new Set(tracked);
            for (const id of boardRetryAt.keys())
              if (!trackedProjects.has(id)) boardRetryAt.delete(id);
            if (host.pruneBoards) yield* host.pruneBoards(envId, trackedProjects);
            const focused = new Set<ProjectId>();
            for (const s of subscribers)
              if (s.projectId) focused.add(reg.members.get(s.projectId)?.projectId ?? s.projectId);
            for (const projectId of tracked) {
              const isFocused = focused.has(projectId);
              const interval = isFocused ? 60_000 : 180_000;
              const obs = yield* host.observeBoard(envId, projectId, isFocused, {
                background: true,
              });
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
            nextWakeAt = now + sweepPace();
          }
          const target = Number.isFinite(nextWakeAt) ? nextWakeAt : now + 60_000;
          return Math.min(180_000, Math.max(1_000, target - (yield* Clock.currentTimeMillis)));
        }),
      );
      let wait: number;
      if (Exit.isFailure(pass)) {
        if (Cause.hasInterruptsOnly(pass.cause)) return;
        yield* Effect.logWarning("OperationsRefreshHub board sweep failed", {
          reason: "board_sweep_failed",
        });
        wait = sweepPace();
      } else {
        if (pass.value === "stop") return;
        wait = pass.value;
      }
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
        let createdScope: Scope.Closeable | null = null;
        subscribers.add(sub);
        return yield* Effect.gen(function* () {
          if (subscribers.size > 1) {
            const now = yield* Clock.currentTimeMillis;
            bumpRevision(now);
            Queue.offerUnsafe(boardWake, undefined);
            syncTimer(now);
            return sub;
          }
          yield* Queue.clear(hubWake);
          yield* Queue.clear(boardWake);
          bumpRevision(yield* Clock.currentTimeMillis);
          const scope = (createdScope = activeScope = yield* Scope.fork(hubScope));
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
          yield* fork(runBoardLoop(envId, scope));
          return sub;
        }).pipe(
          Effect.onError(() =>
            Effect.suspend(() => {
              subscribers.delete(sub);
              if (!createdScope) return Effect.void;
              activeScope = dirty = timer = null;
              registryFailedInRead = false;
              timerHints.clear();
              boardRetryAt.clear();
              return Scope.close(createdScope, Exit.void);
            }),
          ),
        );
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
          for (const [k, h] of timerHints) {
            if (!pruneHint(h)) timerHints.delete(k);
          }
          Queue.offerUnsafe(boardWake, undefined);
          syncTimer(yield* Clock.currentTimeMillis);
          return;
        }
        const scope = activeScope;
        activeScope = dirty = timer = null;
        registryFailedInRead = false;
        timerHints.clear();
        boardRetryAt.clear();
        if (scope) yield* Scope.close(scope, Exit.void);
        if (host.cancelBackgroundRefreshes) yield* host.cancelBackgroundRefreshes;
      }),
    );
  });

  const observeTimerHint = Effect.fnUntraced(function* (hint: TimerHint) {
    const now = yield* Clock.currentTimeMillis;
    if (subscribers.size === 0) return;
    const key = `${hint.window}:${hint.focus ?? ""}`;
    const prev = timerHints.get(key);
    const expiry = minDeadline(prev?.expiry ?? null, hint.expiry);
    const drop = minDeadline(prev?.drop ?? null, hint.drop);
    const workersDrop = minDeadline(prev?.workersDrop ?? null, hint.workersDrop ?? null);
    if (expiry === null && drop === null && workersDrop === null) return;
    const memberProjectIds =
      prev?.memberProjectIds?.length || hint.memberProjectIds?.length
        ? [...new Set([...(prev?.memberProjectIds ?? []), ...(hint.memberProjectIds ?? [])])]
        : undefined;
    const merged: TimerHint = {
      focus: hint.focus,
      ...(memberProjectIds !== undefined && { memberProjectIds }),
      window: hint.window,
      expiry,
      drop,
      workersDrop,
    };
    if (!pruneHint(merged)) return;
    timerHints.set(key, merged);
    syncTimer(now);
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
    subscriberScope: () => activeScope,
    observeRegistryFailure: Effect.sync(() => {
      if (subscribers.size === 0 || registryFailedInRead) return;
      registryFailedInRead = true;
      Queue.offerUnsafe(boardWake, undefined);
    }),
    observeTimerHint,
    subscribe,
  });
});

const layerWithEventOpener = <EOpen, EStream>(
  openEvents: Effect.Effect<Stream.Stream<OrchestrationV2DomainEvent, EStream>, EOpen>,
) => Layer.effect(OperationsRefreshHub, make(openEvents));

export const layerWithEvents = <E>(domainEvents: Stream.Stream<OrchestrationV2DomainEvent, E>) =>
  layerWithEventOpener(Effect.succeed(domainEvents));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    return layerWithEventOpener(
      Effect.suspend(() =>
        Effect.map(events.latestAgentSequence(), (seq) => orchestrator.streamDomainEventsFrom(seq)),
      ),
    );
  }),
);
