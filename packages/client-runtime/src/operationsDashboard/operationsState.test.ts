import { describe, expect, it, vi } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  type AuthSessionState,
  type OperationsViewResult,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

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
  type OperationsAccess,
} from "./operationsState.ts";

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
const workers = (totalCount: number, revision = 0): OperationsViewResult => ({
  _tag: "workers",
  revision,
  sources: [],
  totalCount,
  items: [],
  truncated: true,
  nextCursor: "opaque",
});

const setup = (helloRevision: (transport: object) => number = () => 1) =>
  Effect.gen(function* () {
    const reads = yield* Queue.unbounded<Deferred.Deferred<OperationsViewResult>>();
    const access = Atom.family((_id: EnvironmentId) =>
      Atom.make<OperationsAccess<object>>(ready()),
    );
    const read = vi.fn(() =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<OperationsViewResult>();
        yield* Queue.offer(reads, reply);
        return yield* Deferred.await(reply);
      }),
    );
    const hello = vi.fn((_target: unknown, connection: object) =>
      Stream.make({
        _tag: "hello" as const,
        revision: helloRevision(connection),
        sources: [],
        viewCounts: { overview: 4 },
      }),
    );
    const clock = yield* Clock.Clock;
    const queries = makeOperationsQueries(Atom.runtime(Layer.succeed(Clock.Clock, clock)), {
      access,
      hello,
      getView: read,
      getSummary: () => Effect.die("unexpected summary"),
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
    const atom = queries.operationsView(target);
    const stopInitial = registry.mount(atom);
    const replies = Queue.take(reads);
    const waitFor = (value: OperationsViewResult) =>
      AtomRegistry.getResult(
        registry,
        Atom.make((get) => {
          const state = get(atom);
          return state.data === value ? AsyncResult.success(state) : AsyncResult.initial();
        }),
      );
    return { atom, access, registry, queries, read, hello, replies, waitFor, stopInitial };
  });

describe("operations queries", () => {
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
        const initial = workers(1, 1);
        yield* Deferred.succeed(first, initial);
        yield* waitFor(initial);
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
        expect(read).toHaveBeenCalledTimes(change === "new_session" ? 3 : 2);
      }),
  );

  it.effect("isolates every request field and environment and releases unmounted reads", () =>
    Effect.gen(function* () {
      const { access, hello, queries, registry, replies, waitFor, read, stopInitial } =
        yield* setup();
      const unmount = stopInitial;
      const reply = yield* replies;
      const result = workers(4, 1);
      yield* Deferred.succeed(reply, result);
      yield* waitFor(result);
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
      expect(read).toHaveBeenCalledTimes(5);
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
  { supported: false, scopes: [AuthOrchestrationReadScope], status: "unsupported" },
  { supported: true, scopes: [], status: "denied" },
  { supported: true, scopes: [AuthOrchestrationReadScope], status: "ready" },
] as const)(
  "gates both query families and hello by capability and scope ($status)",
  ({ supported, scopes, status }) =>
    Effect.gen(function* () {
      const config = {
        environment: {
          environmentId,
          capabilities: supported ? { operations: { read: true } } : {},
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
        }),
      );
      const transport = {
        initialConfig: Effect.succeed(config),
        client: {
          [WS_METHODS.operationsGetSummary]: summary,
          [WS_METHODS.operationsGetView]: view,
          [WS_METHODS.operationsSubscribe]: subscribe,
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
      const viewAtom = operations.operationsView(target);
      const summaryAtom = operations.operationsSummary({ environmentId, input: {} });
      const helloAtom = operations.operationsHello({ environmentId, input: {} });
      yield* AtomRegistry.mount(registry, helloAtom);
      yield* AtomRegistry.getResult(
        registry,
        Atom.make((get) => {
          const results = [get(viewAtom), get(summaryAtom)];
          const hello = get(helloAtom);
          return results.every((result) => result.status === status) &&
            (status !== "ready" || hello !== null)
            ? AsyncResult.success(results)
            : AsyncResult.initial();
        }),
      );
      const calls = status === "ready" ? 1 : 0;
      expect(view).toHaveBeenCalledTimes(calls);
      expect(summary).toHaveBeenCalledTimes(calls);
      expect(subscribe).toHaveBeenCalledTimes(calls);
    }),
);
