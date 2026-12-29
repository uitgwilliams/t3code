import * as NodeOS from "node:os";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeUitLeadSource, type UitLeadConfig } from "./uitLeadSource.ts";
import { makeUitDeskFeedSource, type OperationsFeedReadResult } from "./uitDeskFeedSource.ts";

type Source = Effect.Success<ReturnType<typeof makeUitLeadSource>>;
type ReadResult = Effect.Success<ReturnType<Source["read"]>>;
type Board = Extract<ReadResult, { kind: "success" }>["board"];
type FailureCode = Extract<ReadResult, { kind: "failure" }>["code"];
type Freshness = {
  readonly lastAttemptAt: string;
  readonly consecutiveFailures: number;
};
type BoardResult =
  | (Freshness & {
      readonly kind: "current";
      readonly board: Board;
      readonly lastSuccessAt: string;
    })
  | (Freshness & {
      readonly kind: "stale";
      readonly board: Board;
      readonly lastSuccessAt: string;
      readonly code: FailureCode | "refresh_pending";
    })
  | (Freshness & {
      readonly kind: "unavailable";
      readonly lastSuccessAt: null;
      readonly code: FailureCode;
    })
  | { readonly kind: "not_configured" };
type Cached = {
  readonly result: Exclude<BoardResult, { kind: "not_configured" }>;
  readonly retryAt: number;
};
type BoardUpdate = {
  readonly projectId: ProjectId;
  readonly changed: boolean;
  readonly retryAt: number;
};
type Job = {
  readonly key: string;
  readonly gate: Deferred.Deferred<void>;
  fiber?: Fiber.Fiber<BoardResult>;
  waiters: number;
  focusedWaiters: number;
  running: boolean;
  closing: boolean;
  pruned: boolean;
};

const maxTrackedBoards = 64;
export const trackedBoardProjects = (
  projects: ReadonlyMap<string, { readonly projectId: ProjectId }>,
) =>
  [...projects.values()]
    .map((p) => p.projectId)
    .toSorted((a, b) => a.localeCompare(b))
    .slice(0, maxTrackedBoards);

const boardKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `${environmentId.length}:${environmentId}${projectId}`;

const boardSignature = (r: BoardResult | undefined) =>
  !r
    ? "none"
    : r.kind === "current"
      ? JSON.stringify([r.kind, r.board])
      : r.kind === "not_configured"
        ? r.kind
        : JSON.stringify([
            r.kind,
            r.code,
            r.consecutiveFailures,
            r.lastAttemptAt,
            "board" in r ? r.board : null,
          ]);

const backoffMs = [30_000, 60_000, 120_000, 300_000] as const;

export const makeBoardScheduler = Effect.fn("OperationsSources.makeBoardScheduler")(function* (
  read: (environmentId: EnvironmentId, projectId: ProjectId) => Effect.Effect<ReadResult>,
  random: () => number,
) {
  const scope = yield* Scope.Scope;
  const jobs = new Map<string, Job>();
  const queue = new Set<Job>();
  const cache = new Map<string, Cached>();
  const listeners = new Set<(update: BoardUpdate) => void>();
  const exposedPending = new Set<string>();
  const trackedByEnv = new Map<EnvironmentId, ReadonlySet<ProjectId>>();
  let running = 0;

  const notify = (
    k: string,
    projectId: ProjectId,
    prev: BoardResult | undefined,
    r: BoardResult,
    retryAt = 0,
  ) => {
    const changed = exposedPending.delete(k) || boardSignature(prev) !== boardSignature(r);
    for (const listener of listeners) listener({ projectId, changed, retryAt });
  };

  const dispatch = () => {
    while (running < 2 && queue.size > 0) {
      let next: Job | undefined;
      for (const job of queue) {
        next ??= job;
        if (job.focusedWaiters) {
          next = job;
          break;
        }
      }
      if (!next) return;
      queue.delete(next);
      next.running = true;
      running++;
      Deferred.doneUnsafe(next.gate, Effect.void);
    }
  };

  const remember = (key: string, entry: Cached) => {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > maxTrackedBoards) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
  };

  const run = Effect.fn("OperationsSources.runBoardJob")(function* (
    job: Job,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    yield* Deferred.await(job.gate);
    const lastAttemptAt = DateTime.formatIso(yield* DateTime.now);
    const observed = yield* read(environmentId, projectId);
    const now = yield* Clock.currentTimeMillis;
    const tracked = trackedByEnv.get(environmentId);
    const retired = job.pruned || (tracked !== undefined && !tracked.has(projectId));
    const previous = retired ? undefined : cache.get(job.key)?.result;
    if (observed.kind === "not_configured") {
      if (previous) {
        cache.delete(job.key);
        notify(job.key, projectId, previous, observed, 0);
      }
      return observed;
    }
    if (observed.kind === "success") {
      const result = {
        kind: "current",
        board: observed.board,
        consecutiveFailures: 0,
        lastSuccessAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        lastAttemptAt,
      } as const;
      if (!retired) {
        remember(job.key, { result, retryAt: 0 });
        notify(job.key, projectId, previous, result, 0);
      }
      return result;
    }
    const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
    const delay = backoffMs[consecutiveFailures - 1] ?? 300_000;
    const facts = { code: observed.code, lastAttemptAt, consecutiveFailures };
    const result =
      previous && "board" in previous
        ? ({
            kind: "stale",
            board: previous.board,
            lastSuccessAt: previous.lastSuccessAt,
            ...facts,
          } as const)
        : ({ kind: "unavailable", lastSuccessAt: null, ...facts } as const);
    const retryAt = now + delay * (0.85 + 0.3 * random());
    if (!retired) {
      remember(job.key, { result, retryAt });
      notify(job.key, projectId, previous, result, retryAt);
    }
    return result;
  });

  const isClosed = () => scope.state._tag === "Closed";

  const readBoard = Effect.fn("OperationsSources.readBoard")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    focused: boolean,
  ) {
    const key = boardKey(environmentId, projectId);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (isClosed()) return yield* Effect.interrupt;
        const cached = cache.get(key);
        if (cached) {
          remember(key, cached);
          if (now < cached.retryAt) return cached.result;
        }
        let job = jobs.get(key);
        while (job?.closing && job.fiber) {
          yield* restore(Fiber.await(job.fiber));
          job = jobs.get(key);
        }
        if (isClosed()) return yield* Effect.interrupt;
        if (!job) {
          const created: Job = {
            key,
            gate: Deferred.makeUnsafe(),
            waiters: 0,
            focusedWaiters: 0,
            running: false,
            closing: false,
            pruned: false,
          };
          job = created;
          jobs.set(key, created);
          queue.add(created);
          created.fiber = yield* run(created, environmentId, projectId).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (jobs.get(key) === created) jobs.delete(key);
                queue.delete(created);
                if (created.running) running--;
                dispatch();
              }),
            ),
            restore,
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }
        const waiting = job;
        const fiber = waiting.fiber;
        if (!fiber) return yield* Effect.die("Board job has no fiber");
        waiting.waiters++;
        if (focused) waiting.focusedWaiters++;
        dispatch();
        return yield* restore(Fiber.join(fiber)).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              waiting.waiters--;
              if (focused) waiting.focusedWaiters--;
              if (waiting.waiters || (jobs.get(key) !== waiting && !waiting.pruned))
                return Effect.void;
              waiting.closing = true;
              queue.delete(waiting);
              return Fiber.interrupt(fiber);
            }),
          ),
        );
      }),
    );
  });
  const refreshing = new Map<string, Fiber.Fiber<BoardResult>>();
  const cancelling = new Set<Fiber.Fiber<BoardResult>>();
  const isFresh = (lastSuccessAt: string, focused: boolean, now: number) =>
    now - Date.parse(lastSuccessAt) < (focused ? 60_000 : 180_000);
  const peekBoard = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    focused: boolean,
    now: number,
  ) => {
    const key = boardKey(environmentId, projectId);
    const previous = cache.get(key)?.result;
    return previous?.kind === "current" &&
      !jobs.has(key) &&
      !refreshing.has(key) &&
      isFresh(previous.lastSuccessAt, focused, now)
      ? previous
      : null;
  };
  const observeBoard = Effect.fn("OperationsSources.observeBoard")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    focused: boolean,
    options?: { readonly background?: boolean },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const key = boardKey(environmentId, projectId);
    if (isClosed()) return yield* Effect.interrupt;
    const cached = cache.get(key);
    if (cached && now < cached.retryAt) return cached.result;
    const previous = cached?.result;
    if (previous?.kind === "current" && isFresh(previous.lastSuccessAt, focused, now))
      return previous;

    if (!refreshing.has(key)) {
      const tracked = trackedByEnv.get(environmentId);
      if (!options?.background && tracked !== undefined && !tracked.has(projectId)) {
        for (const listener of listeners) listener({ projectId, changed: false, retryAt: 0 });
      }
      const fiber = yield* readBoard(environmentId, projectId, focused).pipe(
        Effect.ensuring(
          Effect.sync(() => void (refreshing.get(key) === fiber && refreshing.delete(key))),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      );
      if (fiber.pollUnsafe() === undefined) refreshing.set(key, fiber);
    }
    if (previous?.kind === "current") {
      if (!options?.background) exposedPending.add(key);
      return { ...previous, kind: "stale", code: "refresh_pending" } as const;
    }
    return previous ?? null;
  });
  const boardUpdates = Stream.callback<BoardUpdate>((updates) => {
    const fn = (u: BoardUpdate) => void Queue.offerUnsafe(updates, u);
    return Effect.acquireRelease(
      Effect.sync(() => void listeners.add(fn)),
      () => Effect.sync(() => void listeners.delete(fn)),
    );
  });
  const cancelBackgroundRefreshes = Effect.suspend(() => {
    const fibers = [...refreshing.values(), ...cancelling];
    refreshing.clear();
    exposedPending.clear();
    trackedByEnv.clear();
    return fibers.length ? Fiber.interruptAll(fibers) : Effect.void;
  });
  const pruneBoards = (envId: EnvironmentId, keep: ReadonlySet<ProjectId>) =>
    Effect.suspend(() => {
      const initialized = trackedByEnv.has(envId);
      trackedByEnv.set(envId, new Set(keep));
      const prefix = `${envId.length}:${envId}`;
      const isRemoved = (k: string) =>
        k.startsWith(prefix) && !keep.has(k.slice(prefix.length) as ProjectId);
      let wokeInit = false;
      const wakeOnInit = (k: string) => {
        if (initialized || wokeInit) return;
        wokeInit = true;
        const projectId = k.slice(prefix.length) as ProjectId;
        for (const listener of listeners) listener({ projectId, changed: false, retryAt: 0 });
      };
      for (const k of cache.keys()) {
        if (!isRemoved(k)) continue;
        cache.delete(k);
        exposedPending.delete(k);
        wakeOnInit(k);
      }
      for (const k of exposedPending) if (isRemoved(k)) exposedPending.delete(k);
      for (const [k, job] of jobs) {
        if (!isRemoved(k)) continue;
        job.pruned = true;
        jobs.delete(k);
        wakeOnInit(k);
      }
      const fibers: Fiber.Fiber<BoardResult>[] = [];
      for (const [k, fiber] of refreshing) {
        if (!isRemoved(k)) continue;
        refreshing.delete(k);
        cancelling.add(fiber);
        fiber.addObserver(() => cancelling.delete(fiber));
        fibers.push(fiber);
        wakeOnInit(k);
      }
      return fibers.length
        ? Effect.forkIn(Fiber.interruptAll(fibers), scope, { startImmediately: true }).pipe(
            Effect.asVoid,
          )
        : Effect.void;
    });
  return Object.assign(readBoard, {
    observeBoard,
    peekBoard,
    boardUpdates,
    cancelBackgroundRefreshes,
    pruneBoards,
  });
});

export class OperationsSources extends Context.Service<
  OperationsSources,
  {
    readonly projects: Source["projects"];
    readonly readBoard: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      focused: boolean,
    ) => Effect.Effect<BoardResult>;
    readonly observeBoard: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      focused: boolean,
      options?: { readonly background?: boolean },
    ) => Effect.Effect<BoardResult | null>;
    readonly peekBoard?: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      focused: boolean,
      now: number,
    ) => BoardResult | null;
    readonly boardUpdates?: Stream.Stream<BoardUpdate>;
    readonly cancelBackgroundRefreshes?: Effect.Effect<void>;
    readonly pruneBoards?: (
      envId: EnvironmentId,
      keep: ReadonlySet<ProjectId>,
    ) => Effect.Effect<void>;
    readonly readFeed?: () => Effect.Effect<OperationsFeedReadResult>;
  }
>()("t3/operations/OperationsSources") {}

export const layer = (config: Omit<UitLeadConfig, "enabled"> & { readonly feedBinary?: string }) =>
  Layer.effect(
    OperationsSources,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const optIn = yield* Config.String("T3CODE_OPERATIONS_HOST_SOURCES").pipe(
        Config.withDefault(""),
      );
      const enabled = optIn === "1";
      const source = yield* makeUitLeadSource({ ...config, enabled });
      const feedSource = yield* makeUitDeskFeedSource({
        ...config,
        binary: config.feedBinary ?? path.join(config.home, ".local", "bin", "uit-desk"),
        enabled,
      });
      const schedule = yield* makeBoardScheduler(source.read, Math.random);
      const readBoard = Effect.fn("OperationsSources.resolveAndRead")(function* (
        environmentId: EnvironmentId,
        projectId: ProjectId,
        focused: boolean,
      ) {
        const registry = yield* source.projects();
        if (registry.kind === "not_configured") return registry;
        // Resolve members before scheduling so all views of a board share the coordinating key.
        const project =
          registry.kind === "registered"
            ? (registry.projects.get(projectId) ?? registry.members.get(projectId))
            : undefined;
        if (registry.kind === "registered" && !project) {
          return {
            kind: "unavailable",
            code: "unregistered_project",
            lastAttemptAt: DateTime.formatIso(yield* DateTime.now),
            lastSuccessAt: null,
            consecutiveFailures: 0,
          } as const;
        }
        return yield* schedule(environmentId, project?.projectId ?? projectId, focused);
      });
      return OperationsSources.of({
        projects: source.projects,
        observeBoard: schedule.observeBoard,
        peekBoard: schedule.peekBoard,
        readBoard,
        boardUpdates: schedule.boardUpdates,
        cancelBackgroundRefreshes: schedule.cancelBackgroundRefreshes,
        pruneBoards: schedule.pruneBoards,
        readFeed: feedSource.read,
      });
    }),
  );

export const layerDisabled = Layer.succeed(OperationsSources, {
  projects: Effect.fn("OperationsSources.disabledProjects")(() =>
    Effect.succeed({ kind: "not_configured" } as const),
  ),
  observeBoard: Effect.fn("OperationsSources.disabledObservation")(() => Effect.succeed(null)),
  readBoard: Effect.fn("OperationsSources.disabledRead")(() =>
    Effect.succeed({ kind: "not_configured" } as const),
  ),
  readFeed: Effect.fn("OperationsSources.disabledFeed")(() =>
    Effect.succeed({ kind: "failed", reason: "not_available" } as const),
  ),
});

export const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const optIn = yield* Config.String("T3CODE_OPERATIONS_HOST_SOURCES").pipe(
      Config.withDefault(""),
    );
    if (optIn !== "1") return layerDisabled;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const { homedir: home, username: user } = NodeOS.userInfo();
    return layer({
      stateDir,
      home,
      user,
      primaryUserdata: path.join(home, ".t3", "userdata"),
      binary: path.join(home, ".local", "bin", "uit-lead"),
      feedBinary: path.join(home, ".local", "bin", "uit-desk"),
    });
  }),
);
