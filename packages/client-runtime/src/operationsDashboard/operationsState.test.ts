import { describe, expect, it, vi } from "@effect/vitest";
import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  OperationsStreamEvent,
  OperationsSummary,
  OperationsViewResult,
} from "@t3tools/contracts/operations/m1";
import type { OperationsViewInput } from "@t3tools/contracts/operations/common";
import type { ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createOperationsDashboardAtoms,
  makeOperationsQueries,
  operationsHasMore,
  type OperationsAccess,
} from "./operationsState.ts";
import { createOperationsFeedAtoms } from "./operationsFeedState.ts";

const environmentId = EnvironmentId.make("east");
const west = EnvironmentId.make("west");
const target = { environmentId, input: { view: "workers" as const } };
const transport = {};
const auth = (id = "first", scopes = [AuthOrchestrationReadScope]): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "t3_session",
  },
  sessionId: AuthSessionId.make(id),
  scopes,
});
const ready = (session = auth(), connection = transport): OperationsAccess<object> => ({
  status: "ready",
  transport: connection,
  session,
});
type Workers = Extract<OperationsViewResult, { _tag: "workers" }>;
const workers = (totalCount: number | null, revision = 0): Workers => ({
  _tag: "workers",
  revision,
  sources: [],
  totalCount,
  items: [],
  truncated: true,
  nextCursor: "opaque",
});

const summary = (revision: number): OperationsSummary => ({
  revision,
  sources: [],
  truncated: false,
  projects: [],
  rollup: {
    projectCount: 0,
    progress: null,
    linkedOpenPrCount: null,
    linkedPrChecksSummary: null,
    openDecisionCount: null,
    deliveryIssueCount: null,
  },
  fieldCoverage: {
    projects: "covered",
    leadThreadId: "covered",
    rolesAndMembers: "covered",
    repos: "covered",
    leadHealth: "covered",
    progress: "covered",
    linkedPrs: "covered",
    decisions: "covered",
    ci: "covered",
  },
});

const helloEvent = (revision: number): OperationsStreamEvent => ({
  _tag: "hello",
  revision,
  sources: [],
  viewCounts: { overview: 4 },
});

const setup = (
  helloRevision: (transport: object) => number | null = () => 1,
  live?: {
    readonly view?: (input: OperationsViewInput) => Effect.Effect<OperationsViewResult>;
    readonly summary?: () => Effect.Effect<OperationsSummary>;
    readonly subscribe?: (connection: object) => Stream.Stream<OperationsStreamEvent, string>;
    readonly target?: typeof target | { environmentId: EnvironmentId; input: OperationsViewInput };
  },
) =>
  Effect.gen(function* () {
    const reads = yield* Queue.unbounded<{
      cursor: string | undefined;
      reply: Deferred.Deferred<OperationsViewResult, string>;
    }>();
    const events = yield* Queue.unbounded<OperationsStreamEvent, string>();
    const access = Atom.family((_id: EnvironmentId) =>
      Atom.make<OperationsAccess<object>>(ready()),
    );
    const read = vi.fn(
      ({ input }: { input: OperationsViewInput }) =>
        live?.view?.(input) ??
        Effect.gen(function* () {
          const reply = yield* Deferred.make<OperationsViewResult, string>();
          yield* Queue.offer(reads, { cursor: input.cursor, reply });
          return yield* Deferred.await(reply);
        }),
    );
    const hello = vi.fn((_target: unknown, connection: object) => {
      const revision = helloRevision(connection);
      return (revision === null ? Stream.empty : Stream.make(helloEvent(revision))).pipe(
        Stream.concat(
          live?.subscribe?.(connection) ?? (live ? Stream.fromQueue(events) : Stream.empty),
        ),
      );
    });
    const clock = yield* Clock.Clock;
    const queries = makeOperationsQueries(Atom.runtime(Layer.succeed(Clock.Clock, clock)), {
      access,
      subscribe: hello,
      getView: read,
      getSummary: live?.summary ?? (() => Effect.die("unexpected summary")),
    });
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        let cancelled = false;
        queueMicrotask(() => {
          if (!cancelled) task();
        });
        return () => {
          cancelled = true;
        };
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const atom = queries.operationsView(live?.target ?? target);
    const stopInitial = registry.mount(atom);
    const request = Queue.take(reads);
    const replies = request.pipe(Effect.map(({ reply }) => reply));
    const waitFor = (value: OperationsViewResult) =>
      AtomRegistry.getResult(
        registry,
        Atom.make((get) => {
          const state = get(atom);
          return state.data === value ? AsyncResult.success(state) : AsyncResult.initial();
        }),
      );
    return {
      atom,
      access,
      registry,
      queries,
      read,
      hello,
      replies,
      request,
      events,
      waitFor,
      stopInitial,
    };
  });

describe("operations queries", () => {
  it.effect("reads again after unmounting and remounting the same session", () =>
    Effect.gen(function* () {
      const { atom, registry, read, replies, waitFor, stopInitial } = yield* setup();
      const initial = workers(1, 1);
      yield* Deferred.succeed(yield* replies, initial);
      yield* waitFor(initial);
      stopInitial();
      yield* TestClock.adjust(0);
      const stop = registry.mount(atom);
      yield* TestClock.adjust(0);
      expect(read).toHaveBeenCalledTimes(2);
      stop();
    }),
  );
  it.effect("reads again after access is restored to the same session and transport", () =>
    Effect.gen(function* () {
      const { atom, access, registry, read, replies, waitFor } = yield* setup();
      const initial = workers(1, 1);
      yield* Deferred.succeed(yield* replies, initial);
      yield* waitFor(initial);
      const signal = access(environmentId);
      registry.set(signal, { status: "denied" });
      expect(registry.get(atom)).toMatchObject({ status: "denied", data: null });
      yield* TestClock.adjust(0);
      registry.set(signal, ready());
      yield* TestClock.adjust(0);
      expect(read).toHaveBeenCalledTimes(2);
      const restored = workers(2, 1);
      yield* Deferred.succeed(yield* replies, restored);
      yield* waitFor(restored);
    }),
  );
  it.effect("accepts hello completion and equal revisions, rejecting older revisions", () =>
    Effect.gen(function* () {
      const { atom, hello, registry, replies, waitFor, read } = yield* setup();
      const first = yield* replies;
      const initial = workers(1, 1);
      yield* Deferred.succeed(first, initial);
      yield* waitFor(initial);
      registry.refresh(atom);
      const stale = yield* replies;
      yield* Deferred.succeed(stale, workers(2));
      yield* TestClock.adjust("10 seconds");
      expect(read).toHaveBeenCalledTimes(3);
      const next = yield* replies;
      expect(registry.get(atom).data).toBe(initial);
      const equal = workers(3, 1);
      yield* Deferred.succeed(next, equal);
      yield* waitFor(equal);
      expect(hello).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("stops after one stale recovery until another trigger", () =>
    Effect.gen(function* () {
      const { atom, registry, replies, read } = yield* setup();
      yield* Deferred.succeed(yield* replies, workers(1, 0));
      yield* TestClock.adjust("9 seconds");
      expect(read).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(yield* replies, workers(2, 0));
      yield* TestClock.adjust("30 seconds");
      expect(read).toHaveBeenCalledTimes(2);
      expect(registry.get(atom).status).toBe("error");
    }),
  );

  it.effect("resets the revision floor on a new transport", () =>
    Effect.gen(function* () {
      const nextTransport = {};
      const { atom, access, registry, replies, waitFor } = yield* setup((current) =>
        current === nextTransport ? 0 : 40,
      );
      const first = yield* replies;
      const initial = workers(1, 40);
      yield* Deferred.succeed(first, initial);
      yield* waitFor(initial);
      registry.refresh(atom);
      const old = yield* replies;
      registry.set(access(environmentId), { status: "disconnected" });
      registry.set(access(environmentId), ready(auth(), nextTransport));
      yield* Deferred.succeed(old, workers(9, 41));
      yield* TestClock.adjust("10 seconds");
      const next = yield* replies;
      const result = workers(2, 1);
      yield* Deferred.succeed(next, result);
      yield* TestClock.adjust("1 second");
      expect(registry.get(atom).data).toBe(result);
    }),
  );

  it.effect("retains disconnected data and coalesces reconnects behind the automatic floor", () =>
    Effect.gen(function* () {
      const { atom, access, hello, read, registry, replies, waitFor } = yield* setup();
      const signal = access(environmentId);
      registry.mount(atom);
      const first = yield* replies;
      const initial = workers(1, 1);
      yield* Deferred.succeed(first, initial);
      yield* waitFor(initial);
      registry.set(signal, { status: "disconnected" });
      expect(registry.get(atom)).toMatchObject({ status: "disconnected", data: initial });
      expect(registry.get(atom).lastSuccessAt).not.toBeNull();
      expect(registry.get(atom)).not.toHaveProperty("transport");
      registry.set(signal, { status: "connecting" });
      yield* TestClock.adjust("1 second");
      expect(hello).toHaveBeenCalledTimes(1);
      expect(registry.get(atom).status).toBe("disconnected");
      registry.set(signal, ready(auth(), {}));
      yield* TestClock.adjust("8 seconds");
      expect(read).toHaveBeenCalledTimes(1);
      registry.set(signal, { status: "disconnected" });
      registry.set(signal, ready(auth(), {}));
      yield* TestClock.adjust("1 second");
      const trailing = yield* replies;
      const resynced = workers(2, 1);
      yield* Deferred.succeed(trailing, resynced);
      yield* waitFor(resynced);
      yield* TestClock.adjust("30 seconds");
      expect(read).toHaveBeenCalledTimes(2);
      expect(hello).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect("keeps the query mounted when the old socket interrupts its request", () =>
    Effect.gen(function* () {
      const { access, registry, replies, waitFor, read } = yield* setup();
      const old = yield* replies;
      registry.set(access(environmentId), { status: "disconnected" });
      yield* Deferred.interrupt(old);
      registry.set(access(environmentId), ready(auth(), {}));
      yield* TestClock.adjust("10 seconds");
      const current = yield* replies;
      const result = workers(2, 1);
      yield* Deferred.succeed(current, result);
      yield* waitFor(result);
      expect(read).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect.each(["new_session", "narrowed", "rejected", "logout"] as const)(
    "evicts on %s and ignores a late reply",
    (change) =>
      Effect.gen(function* () {
        const { atom, access, registry, replies, read, waitFor } = yield* setup();
        const signal = access(environmentId);
        registry.mount(atom);
        const first = yield* replies;
        const initial = workerPage(["a"], "start");
        yield* Deferred.succeed(first, initial);
        yield* waitFor(initial);
        registry.set(atom, "workers");
        yield* Deferred.succeed(yield* replies, workerPage(["b"], null));
        yield* TestClock.adjust(0);
        expect(pageIds(registry.get(atom).data)).toEqual(["a", "b"]);
        registry.refresh(atom);
        const late = yield* replies;
        if (change !== "logout") registry.set(signal, { status: "disconnected" });
        const next =
          change === "new_session"
            ? ready(auth("second"), {})
            : change === "narrowed"
              ? ready(auth("first", []), {})
              : { status: "denied" as const };
        registry.set(signal, next);
        expect(registry.get(atom).data).toBeNull();
        yield* Deferred.succeed(late, workers(3, 1));
        yield* TestClock.adjust("30 seconds");
        expect(registry.get(atom).data).toBeNull();
        expect(read).toHaveBeenCalledTimes(change === "new_session" ? 4 : 3);
        if (change === "new_session") {
          const newFirst = workerPage(["c"], "new-session");
          yield* Deferred.succeed(yield* replies, newFirst);
          yield* waitFor(newFirst);
          expect(read).toHaveBeenCalledTimes(4);
        }
      }),
  );

  it.effect("isolates every request field and environment and releases unmounted reads", () =>
    Effect.gen(function* () {
      const { access, atom, hello, queries, registry, replies, waitFor, read, stopInitial } =
        yield* setup();
      const unmount = stopInitial;
      const reply = yield* replies;
      const result = workerPage(["a"], "old-scope");
      yield* Deferred.succeed(reply, result);
      yield* waitFor(result);
      registry.set(atom, "workers");
      yield* Deferred.succeed(yield* replies, workerPage(["b"], null));
      yield* TestClock.adjust(0);
      expect(pageIds(registry.get(atom).data)).toEqual(["a", "b"]);
      for (const other of [
        { ...target, input: { ...target.input, window: "7d" as const } },
        { ...target, input: { ...target.input, projectId: ProjectId.make("project") } },
        { ...target, input: { view: "kanban" as const } },
        { ...target, environmentId: west },
      ]) {
        const stop = registry.mount(queries.operationsView(other));
        expect(registry.get(queries.operationsView(other)).data).toBeNull();
        yield* replies;
        stop();
      }
      unmount();
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      registry.set(access(environmentId), ready(auth(), {}));
      yield* TestClock.adjust("30 seconds");
      expect(read).toHaveBeenCalledTimes(6);
      expect(hello).toHaveBeenCalledTimes(4);
    }),
  );
});

const connectedTarget = new PrimaryConnectionTarget({
  environmentId,
  label: "East",
  httpBaseUrl: "https://east.example.test",
  wsBaseUrl: "wss://east.example.test",
});

it.effect.each([
  {
    supported: false,
    feed: false,
    scopes: [AuthOrchestrationReadScope],
    status: "unsupported",
    feedStatus: "unsupported",
  },
  {
    supported: true,
    feed: false,
    scopes: [AuthOrchestrationReadScope],
    status: "ready",
    feedStatus: "unsupported",
  },
  { supported: true, feed: true, scopes: [], status: "denied", feedStatus: "denied" },
  {
    supported: true,
    feed: true,
    scopes: [AuthOrchestrationReadScope],
    status: "ready",
    feedStatus: "ready",
  },
] as const)(
  "gates both query families, hello, and feed by capability and scope ($status/$feedStatus)",
  ({ supported, feed, scopes, status, feedStatus }) =>
    Effect.gen(function* () {
      const config = {
        environment: {
          environmentId,
          capabilities: supported
            ? { operations: { read: true, ...(feed ? { feed: true } : {}) } }
            : {},
        },
      } as ServerConfig;
      const summary = vi.fn(() => Effect.succeed({ revision: 0, sources: [] }));
      const view = vi.fn(() => Effect.succeed(workers(0)));
      const subscribe = vi.fn(() =>
        Stream.make({
          _tag: "hello",
          revision: 0,
          sources: [],
          viewCounts: { overview: null },
        }).pipe(Stream.concat(Stream.never)),
      );
      const subscribeFeed = vi.fn(() =>
        Stream.make({
          _tag: "checked" as const,
          checkedAt: "2026-03-04T12:00:00.000Z",
        }).pipe(Stream.concat(Stream.never)),
      );
      const transport = {
        initialConfig: Effect.succeed(config),
        client: {
          [WS_METHODS.operationsGetSummary]: summary,
          [WS_METHODS.operationsGetView]: view,
          [WS_METHODS.operationsSubscribe]: subscribe,
          [WS_METHODS.operationsSubscribeFeed]: subscribeFeed,
        },
      } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: connectedTarget,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(transport)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some({
            environmentId,
            label: connectedTarget.label,
            target: connectedTarget,
            httpBaseUrl: connectedTarget.httpBaseUrl,
            socketUrl: connectedTarget.wsBaseUrl,
            httpAuthorization: null,
          }),
        ),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(
        new Map([
          [environmentId, { target: connectedTarget, profile: Option.none(), enabled: true }],
        ]),
      );
      const env = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        runStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        run: (_id, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } satisfies Pick<
        EnvironmentRegistry.EnvironmentRegistry["Service"],
        "entries" | "followStream" | "runStream" | "run"
      > as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, env),
          layerRemoteHttpClient(async () => Response.json(auth("id", [...scopes]))),
        ),
      );
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const operations = createOperationsDashboardAtoms(runtime);
      const feedAtoms = createOperationsFeedAtoms(runtime);
      const viewAtom = operations.operationsView(target);
      const summaryAtom = operations.operationsSummary({ environmentId, input: {} });
      const helloAtom = operations.operationsHello({ environmentId, input: {} });
      const feedAtom = feedAtoms.operationsFeed(environmentId);
      yield* AtomRegistry.mount(registry, helloAtom);
      yield* AtomRegistry.getResult(
        registry,
        Atom.make((get) => {
          const results = [get(viewAtom), get(summaryAtom)];
          const hello = get(helloAtom);
          const feedState = get(feedAtom);
          return results.every((result) => result.status === status) &&
            (status !== "ready" || hello !== null) &&
            feedState.status === feedStatus
            ? AsyncResult.success(results)
            : AsyncResult.initial();
        }),
      );
      const calls = status === "ready" ? 1 : 0;
      expect(view).toHaveBeenCalledTimes(calls);
      expect(summary).toHaveBeenCalledTimes(calls);
      expect(subscribe).toHaveBeenCalledTimes(calls);
      expect(subscribeFeed).toHaveBeenCalledTimes(feedStatus === "ready" ? 1 : 0);
      if (calls) expect(subscribe).toHaveBeenCalledWith({ updates: true });
    }),
);

const workerPage = (
  ids: readonly string[],
  nextCursor: string | null,
  {
    revision = 1,
    totalCount = 2,
    sources = [],
  }: {
    revision?: number;
    totalCount?: number | null;
    sources?: Workers["sources"];
  } = {},
): Workers => ({
  ...workers(totalCount, revision),
  items: ids.map((id) => ({
    environmentId,
    projectId: ProjectId.make("p"),
    threadId: ThreadId.make(id),
    title: id,
    activeRunId: null,
    provider: ProviderDriverKind.make("codex"),
    role: "thread",
    status: "unknown",
    startedAt: null,
    lastActivityAt: "2026-12-20T00:00:00Z",
    pathsCount: null,
    isRunlessNative: false,
  })),
  nextCursor,
  sources,
});

const pageIds = (data: OperationsViewResult | null) =>
  data?._tag === "workers" ? data.items.map(({ threadId }) => threadId) : undefined;

it.effect(
  "loads more immediately once per list and retains it on failed or disconnected requests",
  () =>
    Effect.gen(function* () {
      const { access, atom, registry, request, replies, waitFor, read } = yield* setup();
      const initial = workerPage(["a"], "first");
      yield* Deferred.succeed(yield* replies, initial);
      yield* waitFor(initial);
      expect(operationsHasMore(registry.get(atom).data, "workers")).toBe(true);
      expect(operationsHasMore(registry.get(atom).data, "blockers")).toBe(false);
      registry.set(atom, "workers");
      registry.set(atom, "workers");
      registry.set(atom, "blockers");
      expect(registry.get(atom).loadingMore).toEqual(["workers"]);
      const load = yield* request;
      expect(load.cursor).toBe("first");
      yield* Deferred.fail(load.reply, "page failed");
      yield* TestClock.adjust(0);
      expect(registry.get(atom)).toMatchObject({
        data: initial,
        error: "page failed",
        loadingMore: [],
      });
      expect(read).toHaveBeenCalledTimes(2);
      registry.set(atom, "workers");
      const lost = yield* request;
      registry.set(access(environmentId), { status: "disconnected" });
      yield* Deferred.succeed(lost.reply, workerPage(["b"], null));
      yield* TestClock.adjust(0);
      expect(registry.get(atom)).toMatchObject({
        data: initial,
        error: { reason: "disconnected" },
        status: "disconnected",
        loadingMore: [],
      });
      expect(read).toHaveBeenCalledTimes(3);
    }),
);

it.effect.each([
  [2, 3],
  [3, 2],
] as const)(
  "refreshes loaded pages atomically and follows an update across revisions %i and %i",
  ([firstRevision, secondRevision]) =>
    Effect.gen(function* () {
      const { atom, registry, events, request, replies, waitFor, read } = yield* setup(() => 1, {});
      const initial = workerPage(["a"], "first");
      yield* Deferred.succeed(yield* replies, initial);
      yield* waitFor(initial);
      registry.set(atom, "workers");
      expect(
        (yield* request.pipe(
          Effect.tap(({ reply }) => Deferred.succeed(reply, workerPage(["b"], null))),
        )).cursor,
      ).toBe("first");
      yield* TestClock.adjust(0);
      expect(registry.get(atom).data).toMatchObject({ truncated: false });
      expect(pageIds(registry.get(atom).data)).toEqual(["a", "b"]);
      registry.refresh(atom);
      const first = yield* request;
      expect(first.cursor).toBeUndefined();
      const sources: Workers["sources"] = [
        {
          sourceId: "router_feed",
          availability: "available",
          state: "live",
          coverage: "covered",
          lastSuccessAt: null,
          lastAttemptAt: null,
          consecutiveFailures: 0,
        },
      ];
      yield* Deferred.succeed(
        first.reply,
        workerPage(["c"], "fresh", { revision: firstRevision, sources }),
      );
      yield* TestClock.adjust(0);
      expect(read).toHaveBeenCalledTimes(4);
      const second = yield* request;
      expect(second.cursor).toBe("fresh");
      expect(pageIds(registry.get(atom).data)).toEqual(["a", "b"]);
      yield* Queue.offer(events, { _tag: "update", revision: 3 });
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(second.reply, workerPage(["d"], null, { revision: secondRevision }));
      yield* TestClock.adjust(0);
      expect(pageIds(registry.get(atom).data)).toEqual(["c", "d"]);
      expect(registry.get(atom).data).toMatchObject({ revision: 2, sources, truncated: false });
      yield* TestClock.adjust("10 seconds");
      expect(read).toHaveBeenCalledTimes(5);
      expect((yield* request).cursor).toBeUndefined();
    }),
);

it.effect.each([null, 3])("deduplicates ids and handles terminal totals of %s", (totalCount) =>
  Effect.gen(function* () {
    const { atom, registry, request, replies, read, waitFor } = yield* setup();
    const initial = workerPage(["a"], "first", { totalCount });
    yield* Deferred.succeed(yield* replies, initial);
    yield* waitFor(initial);
    registry.set(atom, "workers");
    yield* Deferred.succeed(yield* replies, workerPage(["a", "b"], null, { totalCount }));
    if (totalCount !== null) {
      yield* TestClock.adjust(0);
      expect(read).toHaveBeenCalledTimes(3);
      const restart = yield* request;
      expect(restart.cursor).toBeUndefined();
      yield* Deferred.succeed(restart.reply, workerPage(["a"], "retry", { totalCount }));
      const next = yield* request;
      expect(next.cursor).toBe("retry");
      yield* Deferred.succeed(next.reply, workerPage(["b"], null, { totalCount }));
    }
    yield* TestClock.adjust(0);
    expect(read).toHaveBeenCalledTimes(totalCount === null ? 2 : 4);
    expect(pageIds(registry.get(atom).data)).toEqual(["a", "b"]);
    expect(registry.get(atom).data).toMatchObject({
      truncated: true,
      totalCount,
      nextCursor: null,
    });
  }),
);

it.effect.each([false, true])("restarts a cursor mismatch once (second mismatch: %s)", (again) =>
  Effect.gen(function* () {
    const { atom, registry, request, replies, waitFor, read } = yield* setup();
    const initial = workerPage(["a"], "first");
    const mismatch: OperationsViewResult = {
      _tag: "cursorMismatch",
      view: "workers",
      revision: 50,
      sources: [],
    };
    yield* Deferred.succeed(yield* replies, initial);
    yield* waitFor(initial);
    registry.set(atom, "workers");
    yield* Deferred.succeed(yield* replies, mismatch);
    yield* TestClock.adjust(0);
    expect(read).toHaveBeenCalledTimes(3);
    const restart = yield* request;
    expect(restart.cursor).toBeUndefined();
    yield* Deferred.succeed(restart.reply, workerPage(["c"], "fresh"));
    const next = yield* request;
    expect(next.cursor).toBe("fresh");
    expect(registry.get(atom).data).toBe(initial);
    yield* Deferred.succeed(next.reply, again ? mismatch : workerPage(["d"], null));
    yield* TestClock.adjust(0);
    expect(read).toHaveBeenCalledTimes(4);
    expect(pageIds(registry.get(atom).data)).toEqual(again ? ["a"] : ["c", "d"]);
    expect(registry.get(atom).error).toEqual(
      again ? expect.objectContaining({ reason: "cursor_mismatch" }) : null,
    );
  }),
);

it.effect.each([Cause.fail("stream failed"), Cause.die("stream defect")])(
  "retries a failed subscription at ten seconds and refreshes from the new hello (%s)",
  (cause) =>
    Effect.gen(function* () {
      const failures = yield* Queue.unbounded<OperationsStreamEvent, string>();
      let revision = 1;
      const { hello, read, replies, waitFor, stopInitial, registry, queries } = yield* setup(
        () => revision,
        {
          subscribe: () => Stream.fromQueue(failures),
          summary: () => Effect.succeed(summary(revision)),
        },
      );
      const stopSummary = registry.mount(queries.operationsSummary({ environmentId, input: {} }));
      const initial = workers(1, 1);
      yield* Deferred.succeed(yield* replies, initial);
      yield* waitFor(initial);
      expect(hello).toHaveBeenCalledTimes(1);
      yield* Queue.failCause(failures, cause);
      yield* TestClock.adjust(0);
      revision = 2;
      yield* TestClock.adjust("9 seconds");
      expect(hello).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust("1 second");
      expect(hello).toHaveBeenCalledTimes(2);
      const fresh = workers(1, 2);
      yield* Deferred.succeed(yield* replies, fresh);
      yield* waitFor(fresh);
      expect(hello).toHaveBeenCalledTimes(2);
      stopInitial();
      stopSummary();
      yield* TestClock.adjust("30 seconds");
      expect(hello).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(2);
    }),
);

it.effect.each(["hello", "update"] as const)(
  "uses a stream %s below a sibling reply's revision to refresh a lagging query",
  (kind) =>
    Effect.gen(function* () {
      let rev = 1;
      const readSummary = vi.fn(() => Effect.succeed(summary(rev)));
      const { atom, events, hello, read, replies, waitFor, registry, queries } = yield* setup(
        () => 1,
        { summary: readSummary },
      );
      const summaryAtom = queries.operationsSummary({ environmentId, input: {} });
      registry.mount(summaryAtom);
      const initial = workers(1, 1);
      yield* Deferred.succeed(yield* replies, initial);
      yield* waitFor(initial);
      rev = 6;
      registry.refresh(summaryAtom);
      yield* TestClock.adjust("10 seconds");
      expect(read).toHaveBeenCalledTimes(1);
      yield* Queue.offer(
        events,
        kind === "hello" ? helloEvent(5) : { _tag: "update", revision: 5 },
      );
      yield* TestClock.adjust(0);
      expect(read).toHaveBeenCalledTimes(2);
      const fresh = workers(1, 6);
      yield* Deferred.succeed(yield* replies, fresh);
      yield* waitFor(fresh);
      yield* TestClock.adjust("30 seconds");
      expect(read).toHaveBeenCalledTimes(2);
      expect(readSummary).toHaveBeenCalledTimes(2);
      expect(hello).toHaveBeenCalledTimes(1);
      expect(registry.get(atom).data).toBe(fresh);
    }),
);

const encodedSize = (reply: unknown) => new TextEncoder().encode(JSON.stringify(reply)).byteLength;

const sizedReply = <A extends OperationsSummary | OperationsViewResult>(
  reply: A,
  size: number,
): A => {
  const source = {
    sourceId: "t3_projections",
    availability: "available",
    state: "live",
    coverage: "covered",
    lastSuccessAt: null,
    lastAttemptAt: null,
    consecutiveFailures: 0,
    scopeKey: "",
  } as const;
  const remaining = size - encodedSize({ ...reply, sources: [source] });
  return {
    ...reply,
    sources: [
      { ...source, scopeKey: "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2) },
    ],
  };
};

const emptyPage = { items: [], totalCount: 0, nextCursor: null, truncated: false } as const;
const trafficViews = {
  overview: (revision: number) => ({ _tag: "overview", ...summary(revision) }) as const,
  kanban: (revision: number) =>
    ({
      _tag: "kanban",
      revision,
      sources: [],
      columns: {
        pending: emptyPage,
        running: emptyPage,
        reviewing: emptyPage,
        blocked: emptyPage,
        completed: emptyPage,
      },
    }) as const,
  workers: (revision: number) =>
    ({ _tag: "workers", revision, sources: [], ...emptyPage }) as const,
  blockers: (revision: number) =>
    ({ _tag: "blockers", revision, sources: [], ...emptyPage }) as const,
};

it.effect.each([
  ["overview", 4.4, 6, 6],
  ["kanban", 49, 4, 4],
  ["workers", 94, 3, 2],
  ["blockers", 94, 3, 2],
] as const)(
  "keeps %s plus summary under 256 KiB/min averaged over ten busy minutes",
  ([view, kib, firstMinute, laterMinutes]) =>
    Effect.gen(function* () {
      let revision = 1;
      const viewCounts = Array.from({ length: 10 }, () => 0);
      const summaryCounts = [...viewCounts];
      const count = <A>(reply: A, counts: number[]) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const minute = Math.floor(now / 60_000);
            if (minute < counts.length) counts[minute]!++;
            return reply;
          }),
        );
      const viewBytes = Math.round(kib * 1024);
      const summaryBytes = 4608;
      const { events, registry, queries, hello } = yield* setup(() => revision, {
        target: { environmentId, input: { view } },
        view: () => count(sizedReply(trafficViews[view](revision), viewBytes), viewCounts),
        summary: () => count(sizedReply(summary(revision), summaryBytes), summaryCounts),
      });
      registry.mount(queries.operationsSummary({ environmentId, input: {} }));
      for (let i = 0; i < 120; i++) {
        yield* TestClock.adjust("5 seconds");
        yield* Queue.offer(events, { _tag: "update", revision: ++revision });
      }
      expect(hello).toHaveBeenCalledTimes(1);
      const minutes = viewCounts.map(
        (value, i) => value * viewBytes + summaryCounts[i]! * summaryBytes,
      );
      const average = minutes.reduce((sum, bytes) => sum + bytes, 0) / minutes.length;
      expect(average).toBeLessThan(256 * 1024);
      expect(viewCounts).toEqual([firstMinute, ...Array<number>(9).fill(laterMinutes)]);
      expect(summaryCounts).toEqual(Array<number>(10).fill(6));
    }),
);

it.effect("charges all replies in a failed refresh chain as UTF-8 before refreshing again", () =>
  Effect.gen(function* () {
    const { atom, events, registry, request, replies, read, waitFor } = yield* setup(() => 1, {});
    const initial = workerPage(["a"], "initial");
    yield* Deferred.succeed(yield* replies, initial);
    yield* waitFor(initial);
    registry.set(atom, "workers");
    yield* Deferred.succeed(yield* replies, workerPage(["b"], null));
    yield* TestClock.adjust(0);
    registry.refresh(atom);
    const large = 94 * 1024;
    const first = sizedReply(workerPage(["c"], "fresh"), large + 1);
    const failure = sizedReply(
      {
        _tag: "unavailable",
        view: "workers",
        reason: "source_unavailable",
        revision: 1,
        sources: [],
      } as const,
      large,
    );
    expect([encodedSize(first), encodedSize(failure)]).toEqual([large + 1, large]);
    yield* Deferred.succeed(yield* replies, first);
    yield* Deferred.succeed(yield* replies, failure);
    yield* Queue.offer(events, { _tag: "update", revision: 2 });
    yield* TestClock.adjust(0);
    const timers = yield* TestClock.testClockWith((clock) =>
      Effect.sync(() => clock.stateUnsafe().sleeps.map(([deadline]) => deadline)),
    );
    expect(timers).toContain(58_751);
    yield* TestClock.adjust(58_750);
    expect(read).toHaveBeenCalledTimes(4);
    expect(pageIds(registry.get(atom).data)).toEqual(["a", "b"]);
    yield* TestClock.adjust(1);
    expect(read).toHaveBeenCalledTimes(5);
    expect((yield* request).cursor).toBeUndefined();
  }),
);

it.effect("pages a Kanban column independently and cancels a refresh partway through", () =>
  Effect.gen(function* () {
    const { atom, access, registry, request, replies, read } = yield* setup(() => 1, {
      target: { environmentId, input: { view: "kanban" } },
    });
    const card = (cardKey: string) =>
      ({
        cardKey,
        title: cardKey,
        environmentId,
        projectId: ProjectId.make("p"),
        column: "pending",
        source: "t3_projections",
        linkedPrCount: null,
        updatedAt: "2026-12-20T00:00:00Z",
      }) as const;
    const page = (id: string, cursor: string | null) => ({
      ...trafficViews.kanban(1),
      columns: {
        ...trafficViews.kanban(1).columns,
        pending: { items: [card(id)], totalCount: 2, nextCursor: cursor, truncated: true },
        running: { ...emptyPage, totalCount: 3, nextCursor: "running", truncated: true },
      },
    });
    yield* Deferred.succeed(yield* replies, page("p1", "pending"));
    yield* TestClock.adjust(0);
    registry.set(atom, "pending");
    const load = yield* request;
    expect(load.cursor).toBe("pending");
    yield* Deferred.succeed(load.reply, {
      _tag: "kanbanColumn",
      column: "pending",
      revision: 1,
      sources: [],
      items: [card("p2")],
      totalCount: 2,
      nextCursor: null,
      truncated: true,
    });
    yield* TestClock.adjust(0);
    const loaded = registry.get(atom).data;
    expect(loaded).toMatchObject({
      _tag: "kanban",
      columns: {
        pending: { items: [card("p1"), card("p2")], truncated: false },
        running: { items: [], nextCursor: "running" },
      },
    });
    registry.refresh(atom);
    yield* Deferred.succeed(yield* replies, page("p3", "fresh-pending"));
    const late = yield* request;
    expect(late.cursor).toBe("fresh-pending");
    registry.set(access(environmentId), { status: "disconnected" });
    yield* Deferred.succeed(late.reply, {
      _tag: "kanbanColumn",
      column: "pending",
      revision: 2,
      sources: [],
      items: [card("p4")],
      totalCount: 2,
      nextCursor: null,
      truncated: true,
    });
    yield* TestClock.adjust(0);
    expect(registry.get(atom).data).toBe(loaded);
    expect(read).toHaveBeenCalledTimes(4);
  }),
);

it.effect("merges Blockers by id even when two blockers point to the same thread", () =>
  Effect.gen(function* () {
    const { atom, registry, request, replies } = yield* setup(() => 1, {
      target: { environmentId, input: { view: "blockers" } },
    });
    const blocker = (id: string) =>
      ({
        id,
        environmentId,
        projectId: ProjectId.make("p"),
        title: id,
        severity: "high",
        kind: "stale_claim",
        coverage: "covered",
        reasonCode: "stale_claim",
        remedyCode: "reconcile_claim",
        observedAt: "2026-12-20T00:00:00Z",
        target: { kind: "thread", environmentId, threadId: ThreadId.make("shared") },
      }) as const;
    const first = {
      ...trafficViews.blockers(1),
      items: [blocker("a")],
      totalCount: 2,
      truncated: true,
      nextCursor: "blockers-next",
    };
    yield* Deferred.succeed(yield* replies, first);
    yield* TestClock.adjust(0);
    registry.set(atom, "blockers");
    const load = yield* request;
    expect(load.cursor).toBe("blockers-next");
    yield* Deferred.succeed(load.reply, {
      ...first,
      items: [blocker("a"), blocker("b")],
      nextCursor: null,
    });
    yield* TestClock.adjust(0);
    expect(registry.get(atom).data).toMatchObject({
      items: [blocker("a"), blocker("b")],
      truncated: false,
    });
    expect(operationsHasMore(registry.get(atom).data, "blockers")).toBe(false);
  }),
);

it.effect("shows hello on an open stream and clears it when the transport changes", () =>
  Effect.gen(function* () {
    const nextTransport = {};
    const { access, events, registry, queries, replies } = yield* setup(
      (connection) => (connection === nextTransport ? null : 1),
      {},
    );
    const atom = queries.operationsHello({ environmentId, input: {} });
    registry.mount(atom);
    yield* Deferred.succeed(yield* replies, workers(1, 1));
    yield* TestClock.adjust(0);
    expect(registry.get(atom)).toEqual(helloEvent(1));
    registry.set(access(environmentId), ready(auth(), nextTransport));
    yield* TestClock.adjust(0);
    expect(registry.get(atom)).toBeNull();
    yield* Queue.offer(events, helloEvent(2));
    yield* TestClock.adjust(0);
    expect(registry.get(atom)).toEqual(helloEvent(2));
  }),
);

it.effect.each(["first load", "refresh"] as const)(
  "publishes a reply after a newer update during %s",
  (mode) =>
    Effect.gen(function* () {
      const { atom, events, read, registry, replies, waitFor } = yield* setup(() => 1, {});
      if (mode === "refresh") {
        const initial = workers(1, 1);
        yield* Deferred.succeed(yield* replies, initial);
        yield* waitFor(initial);
        registry.refresh(atom);
      }
      const request = yield* replies;
      yield* Queue.offer(events, { _tag: "update", revision: 3 });
      yield* TestClock.adjust(0);
      const received = workers(2, 2);
      yield* Deferred.succeed(request, received);
      yield* TestClock.adjust(0);
      expect(registry.get(atom).data).toBe(received);
      const count = mode === "refresh" ? 2 : 1;
      yield* TestClock.adjust("9 seconds");
      expect(read).toHaveBeenCalledTimes(count);
      yield* TestClock.adjust("1 second");
      expect(read).toHaveBeenCalledTimes(count + 1);
      const fresh = workers(3, 3);
      yield* Deferred.succeed(yield* replies, fresh);
      yield* waitFor(fresh);
      yield* TestClock.adjust("30 seconds");
      expect(read).toHaveBeenCalledTimes(count + 1);
    }),
);

it.effect("restores the loaded page depth after an unavailable refresh", () =>
  Effect.gen(function* () {
    const { atom, registry, replies, request, read, waitFor } = yield* setup();
    const initial = workerPage(["a"], "first");
    yield* Deferred.succeed(yield* replies, initial);
    yield* waitFor(initial);
    registry.set(atom, "workers");
    yield* Deferred.succeed(yield* replies, workerPage(["b"], null));
    yield* TestClock.adjust(0);
    registry.refresh(atom);
    const unavailable = {
      _tag: "unavailable",
      view: "workers",
      reason: "source_unavailable",
      revision: 2,
      sources: [],
    } as const;
    yield* Deferred.succeed(yield* replies, unavailable);
    yield* waitFor(unavailable);
    registry.refresh(atom);
    yield* Deferred.succeed(yield* replies, workerPage(["c"], "recovered", { revision: 3 }));
    yield* TestClock.adjust(0);
    expect(read).toHaveBeenCalledTimes(5);
    const next = yield* request;
    expect(next.cursor).toBe("recovered");
    yield* Deferred.succeed(next.reply, workerPage(["d"], null, { revision: 3 }));
    yield* TestClock.adjust(0);
    expect(pageIds(registry.get(atom).data)).toEqual(["c", "d"]);
  }),
);
