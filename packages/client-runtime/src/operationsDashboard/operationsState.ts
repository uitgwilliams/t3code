import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  OperationsStreamEvent,
  OperationsSummary,
  OperationsViewResult,
} from "@t3tools/contracts/operations/m1";
import type {
  OperationsCapabilities,
  OperationsSubscribeInput,
  OperationsSummaryInput,
  OperationsViewInput,
} from "@t3tools/contracts/operations/common";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { connectionRouteId, connectionRoutes } from "../connection/routes.ts";
import { requestInSession, runStreamInSession, type EnvironmentRpcInput } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentCatalogAtoms } from "../state/connections.ts";
import {
  environmentConnectionAtom,
  provideEnvironmentRpcPermissions,
  provideEnvironmentStreamPermissions,
} from "../state/runtime.ts";
import { createEnvironmentSessionAtoms, sessionDeniesScope } from "../state/session.ts";

import {
  operationsHasMore,
  OperationsReadError,
  readOperationsPages,
  type OperationsList,
  type OperationsViewData,
} from "./operationsPaging.ts";

export {
  operationsHasMore,
  type OperationsList,
  type OperationsViewData,
} from "./operationsPaging.ts";
export type OperationsViewTarget = Target<Omit<OperationsViewInput, "cursor">>;

export type OperationsUnavailableStatus = "connecting" | "disconnected" | "denied" | "unsupported";

/** @internal */
export type OperationsAccess<T> =
  | { readonly status: OperationsUnavailableStatus }
  | { readonly status: "ready"; readonly transport: T; readonly session: AuthSessionState };

interface Target<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

interface OperationsReads<T, R, ReadError, StreamError> {
  readonly access: (id: EnvironmentId) => Atom.Atom<OperationsAccess<T>>;
  readonly subscribe: (
    target: Target<OperationsSubscribeInput>,
    transport: T,
  ) => Stream.Stream<OperationsStreamEvent, StreamError, R | AtomRegistry.AtomRegistry>;
  readonly getSummary: (
    target: Target<OperationsSummaryInput>,
    transport: T,
  ) => Effect.Effect<OperationsSummary, ReadError, R | AtomRegistry.AtomRegistry>;
  readonly getView: (
    target: Target<OperationsViewInput>,
    transport: T,
  ) => Effect.Effect<OperationsViewResult, ReadError, R | AtomRegistry.AtomRegistry>;
}

export interface OperationsQueryState<A> {
  readonly status: OperationsUnavailableStatus | "loading" | "ready" | "error";
  readonly data: A | null;
  readonly lastSuccessAt: number | null;
  readonly error: unknown;
}

type PagedState<A> = OperationsQueryState<A> & { readonly loadingMore: readonly OperationsList[] };
export type OperationsViewState = PagedState<OperationsViewData>;

/** @internal */
export type OperationsIdentity = { readonly fingerprint: string };
type Binding<T> = {
  readonly status: OperationsUnavailableStatus | "ready";
  readonly identity: OperationsIdentity | null;
  readonly transport: T | null;
};

const EMPTY = { data: null, lastSuccessAt: null, error: null, loadingMore: [] };
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const READ_SCOPE = AuthOrchestrationReadScope;
const AUTOMATIC_INTERVAL_MS = 10_000;
const VIEW_BYTES_PER_MINUTE = 192 * 1024;
const SUMMARY_BYTES_PER_MINUTE = 48 * 1024;
const STALE_REVISION = new OperationsReadError({ reason: "stale_revision" });
const DISCONNECTED = new OperationsReadError({ reason: "disconnected" });
const encoder = new TextEncoder();
const replyBytes = (reply: OperationsSummary | OperationsViewResult) =>
  encoder.encode(JSON.stringify(reply)).byteLength;

const fingerprint = (session: AuthSessionState) =>
  JSON.stringify([
    session.sessionId,
    [...new Set(session.scopes)].sort(),
    [...new Set(session.permissions)].sort(),
  ]);

const summaryKey = ({ environmentId, input }: Target<OperationsSummaryInput>) =>
  JSON.stringify([environmentId, input.projectId, input.window]);

const summaryTarget = (key: string): Target<OperationsSummaryInput> => {
  const [id, projectId, window] = JSON.parse(key) as [
    EnvironmentId,
    NonNullable<OperationsSummaryInput["projectId"]> | null,
    NonNullable<OperationsSummaryInput["window"]> | null,
  ];
  return {
    environmentId: EnvironmentId.make(id),
    input: {
      ...(projectId === null ? {} : { projectId }),
      ...(window === null ? {} : { window }),
    },
  };
};

/** @internal */
export function makeOperationsBindings<T>(
  access: (id: EnvironmentId) => Atom.Atom<OperationsAccess<T>>,
) {
  return Atom.family((id: EnvironmentId) =>
    Atom.make((get): Binding<T> => {
      const current = get(access(id));
      const previous = Option.getOrUndefined(get.self<Binding<T>>());
      if (current.status !== "ready") {
        const identity =
          current.status === "disconnected" || current.status === "connecting"
            ? (previous?.identity ?? null)
            : null;
        return {
          status: identity === null ? current.status : "disconnected",
          identity,
          transport: null,
        };
      }
      if (
        current.session.sessionId === undefined ||
        !sessionGrantsScope(current.session, READ_SCOPE)
      ) {
        return { status: "denied", identity: null, transport: null };
      }
      const key = fingerprint(current.session);
      const identity =
        previous?.identity?.fingerprint === key ? previous.identity : { fingerprint: key };
      return { status: "ready", identity, transport: current.transport };
    }).pipe(Atom.setIdleTTL(0)),
  );
}

/** @internal */
export function makeOperationsQueries<T extends object, R, E, ReadError, StreamError>(
  runtime: Atom.AtomRuntime<R, E>,
  reads: OperationsReads<T, R, ReadError, StreamError>,
) {
  const bindings = makeOperationsBindings(reads.access);

  const scopes = Atom.family((key: string) => {
    const target = summaryTarget(key);
    const binding = bindings(target.environmentId);
    return Atom.family((identity: OperationsIdentity) => {
      const transportAtom = Atom.make((get) => {
        const current = get(binding);
        return current.identity?.fingerprint === identity.fingerprint ? current.transport : null;
      });
      type Observation = { readonly transport: T; readonly value: number };
      const revision = Atom.make<Observation | null>(null).pipe(Atom.setIdleTTL(0));
      const notice = Atom.make<Observation | null>(null).pipe(Atom.setIdleTTL(0));
      const hello = runtime
        .atom((get) => {
          get.mount(revision);
          get.mount(notice);
          const transport = get(transportAtom);
          return transport === null
            ? Stream.never
            : Stream.unwrap(
                Effect.sync(() =>
                  reads.subscribe(
                    { ...target, input: { ...target.input, updates: true } },
                    transport,
                  ),
                ),
              ).pipe(
                // A subscription RPC can defect without closing its transport.
                Stream.catchCause((cause) => Stream.fail(cause)),
                Stream.retry(Schedule.spaced(AUTOMATIC_INTERVAL_MS)),
                Stream.filter(
                  (event): event is Extract<OperationsStreamEvent, { _tag: "hello" }> => {
                    if (get.once(transportAtom) !== transport) return false;
                    const observation = { transport, value: event.revision };
                    const floor = get.once(revision);
                    const acceptedHello =
                      event._tag === "hello" &&
                      (floor?.transport !== transport || event.revision >= floor.value);
                    if (acceptedHello) get.set(revision, observation);
                    get.set(notice, observation);
                    return acceptedHello;
                  },
                ),
                Stream.map((event) => ({ transport, event })),
              );
        })
        .pipe(Atom.setIdleTTL(0));
      return { hello, notice, revision, transportAtom };
    });
  });

  function queryFamily<
    Input extends OperationsSummaryInput,
    A extends OperationsSummary | OperationsViewData,
  >(
    parse: (key: string) => Target<Input>,
    budget: number,
    execute: (
      target: Target<Input>,
      transport: T,
      account: (
        reply: OperationsSummary | OperationsViewResult,
        first: boolean,
      ) => Effect.Effect<void, OperationsReadError>,
      previous: { data: A | null; sameTransport: boolean },
      loaded: ReadonlyMap<OperationsList, number>,
      more: OperationsList | null,
    ) => Effect.Effect<
      { data: A; counts?: ReadonlyMap<OperationsList, number> },
      ReadError | OperationsReadError,
      R | AtomRegistry.AtomRegistry
    >,
    canLoad?: (data: A | null, list: OperationsList) => boolean,
  ) {
    type Snapshot = PagedState<A> & { readonly transport: T | null };
    return Atom.family((key: string) => {
      const target = parse(key);
      const binding = bindings(target.environmentId);
      const scopeForIdentity = scopes(summaryKey(target));
      const refresh = Atom.make(() => ({})).pipe(Atom.setIdleTTL(0));
      const load = Atom.make<{ list: OperationsList } | null>(null).pipe(Atom.setIdleTTL(0));
      const cache = Atom.family((identity: OperationsIdentity) => {
        const scope = scopeForIdentity(identity);
        return runtime
          .atom<Snapshot, never>((get) =>
            Effect.gen(function* () {
              const queue = yield* Queue.sliding<void>(1);
              let manual = false;
              let automatic = false;
              let recovery = false;
              let active = true;
              let cancel: Deferred.Deferred<never, OperationsReadError> | undefined;
              let nextAutomatic = -Infinity;
              let update: { transport: T; value: number } | null = null;
              const pending = new Set<OperationsList>();
              let loaded: ReadonlyMap<OperationsList, number> = new Map();
              let snapshot: Snapshot = { ...EMPTY, status: "loading", transport: null };
              const wake = () => Queue.offerUnsafe(queue, undefined);
              const publish = (value: typeof snapshot) => {
                snapshot = value;
                get.setSelf(AsyncResult.success(value));
              };
              get.mount(scope.revision);
              get.mount(scope.hello);
              get.subscribe(
                scope.transportAtom,
                (transport) => {
                  if (cancel) Deferred.doneUnsafe(cancel, Effect.fail(DISCONNECTED));
                  if (pending.size > 0) {
                    pending.clear();
                    publish({ ...snapshot, status: "error", error: DISCONNECTED, loadingMore: [] });
                  }
                  if (transport !== null) {
                    automatic = true;
                    recovery = false;
                    wake();
                  }
                },
                { immediate: true },
              );
              get.subscribe(scope.notice, (notice) => {
                if (notice === null || notice.transport !== get.once(scope.transportAtom)) return;
                if (update?.transport === notice.transport && update.value >= notice.value) return;
                update = notice;
                recovery = false;
                wake();
              });
              get.subscribe(refresh, () => {
                manual = true;
                recovery = false;
                wake();
              });
              get.subscribe(load, (request) => {
                if (
                  !request ||
                  pending.has(request.list) ||
                  !canLoad?.(snapshot.data, request.list)
                )
                  return;
                const transport = get.once(scope.transportAtom);
                if (transport === null) {
                  publish({ ...snapshot, status: "error", error: DISCONNECTED });
                  return;
                }
                pending.add(request.list);
                publish({ ...snapshot, loadingMore: [...pending] });
                wake();
              });
              get.addFinalizer(() => {
                active = false;
              });

              const fetch = Effect.gen(function* () {
                yield* Queue.take(queue);
                let remaining = nextAutomatic - (yield* Clock.currentTimeMillis);
                while (!manual && pending.size === 0 && remaining > 0) {
                  yield* Queue.take(queue).pipe(Effect.timeoutOption(remaining));
                  remaining = nextAutomatic - (yield* Clock.currentTimeMillis);
                }
                const transport = get.once(scope.transportAtom);
                const more = pending.values().next().value ?? null;
                const shown =
                  snapshot.transport === transport ? (snapshot.data?.revision ?? -1) : -1;
                const refreshNeeded =
                  automatic || (update?.transport === transport && update.value > shown);
                if (!manual && more === null && !refreshNeeded) return;
                if (!active || transport === null) return;
                if (more === null) {
                  manual = false;
                  automatic = false;
                  update = null;
                }
                const start = yield* Clock.currentTimeMillis;
                let bytes = 0;
                const account = (reply: OperationsSummary | OperationsViewResult, first: boolean) =>
                  Effect.suspend(() => {
                    bytes += replyBytes(reply);
                    if (!active || get.once(scope.transportAtom) !== transport)
                      return Effect.fail(DISCONNECTED);
                    if (first) {
                      const floor = get.once(scope.revision);
                      if (floor?.transport === transport && reply.revision < floor.value)
                        return Effect.fail(STALE_REVISION);
                      get.set(scope.revision, { transport, value: reply.revision });
                    }
                    return Effect.void;
                  });
                const cancelled = yield* Deferred.make<never, OperationsReadError>();
                cancel = cancelled;
                const result = yield* Effect.exit(
                  execute(
                    target,
                    transport,
                    account,
                    {
                      data: snapshot.data,
                      sameTransport: snapshot.transport === transport,
                    },
                    loaded,
                    more,
                  ).pipe(Effect.raceFirst(Deferred.await(cancelled))),
                );
                cancel = undefined;
                nextAutomatic = Math.max(
                  nextAutomatic,
                  start + Math.max(AUTOMATIC_INTERVAL_MS, Math.ceil((bytes * 60_000) / budget)),
                );
                if (!active) return;
                if (
                  get.once(scope.transportAtom) !== transport ||
                  Deferred.isDoneUnsafe(cancelled)
                ) {
                  if (!Deferred.isDoneUnsafe(cancelled) && more !== null && pending.delete(more))
                    publish({
                      ...snapshot,
                      status: "error",
                      error: DISCONNECTED,
                      loadingMore: [...pending],
                    });
                  return;
                }
                if (more !== null) pending.delete(more);
                if (pending.size > 0 || manual || automatic || update !== null) wake();
                const loadingMore = [...pending];
                const error = result._tag === "Failure" ? Cause.squash(result.cause) : null;
                if (result._tag === "Failure") {
                  if (error === STALE_REVISION && more === null && !recovery) {
                    recovery = true;
                    automatic = true;
                    wake();
                  } else if (more !== null || !Cause.hasInterruptsOnly(result.cause)) {
                    publish({ ...snapshot, status: "error", error, transport, loadingMore });
                  }
                  return;
                }
                recovery = false;
                loaded = result.value.counts ?? loaded;
                publish({
                  status: "ready",
                  data: result.value.data,
                  lastSuccessAt: yield* Clock.currentTimeMillis,
                  error: null,
                  transport,
                  loadingMore,
                });
              });
              return yield* Effect.forever(fetch);
            }),
          )
          .pipe(Atom.setIdleTTL(0));
      });

      return Atom.writable(
        (get): PagedState<A> => {
          const current = get(binding);
          if (current.identity === null) return { ...EMPTY, status: current.status };
          const snapshot = AsyncResult.getOrElse(get(cache(current.identity)), () => null);
          const { data, lastSuccessAt, error, loadingMore } = snapshot ?? EMPTY;
          const status =
            current.status !== "ready"
              ? current.status
              : snapshot !== null && snapshot.transport === current.transport
                ? snapshot.status
                : "loading";
          return { status, data, lastSuccessAt, error, loadingMore };
        },
        (ctx, list: OperationsList) => ctx.set(load, { list }),
        (invalidate) => invalidate(refresh),
      ).pipe(Atom.setIdleTTL(0));
    });
  }

  const summaries = queryFamily(
    summaryTarget,
    SUMMARY_BYTES_PER_MINUTE,
    (target, transport, account) =>
      reads.getSummary(target, transport).pipe(
        Effect.tap((reply) => account(reply, true)),
        Effect.map((data) => ({ data })),
      ),
  );
  const views = queryFamily<OperationsViewTarget["input"], OperationsViewData>(
    (key): OperationsViewTarget => {
      const [summary, view] = JSON.parse(key) as [string, OperationsViewInput["view"]];
      const target = summaryTarget(summary);
      return { ...target, input: { ...target.input, view } };
    },
    VIEW_BYTES_PER_MINUTE,
    (target, transport, account, previous, loaded, more) =>
      readOperationsPages<ReadError | OperationsReadError, R | AtomRegistry.AtomRegistry>(
        (cursor) =>
          reads
            .getView(
              {
                ...target,
                input: cursor === undefined ? target.input : { ...target.input, cursor },
              },
              transport,
            )
            .pipe(
              Effect.tap((reply) =>
                account(reply, cursor === undefined && reply._tag !== "cursorMismatch"),
              ),
            ),
        loaded,
        previous.data && more
          ? {
              data: previous.data,
              list: more,
              restart: !previous.sameTransport,
            }
          : null,
      ),
    operationsHasMore,
  );

  const hellos = Atom.family((key: string) => {
    const target = summaryTarget(key);
    const scopeForIdentity = scopes(key);
    return Atom.make((get) => {
      const current = get(bindings(target.environmentId));
      if (current.identity === null || current.transport === null) return null;
      const hello = get(scopeForIdentity(current.identity).hello);
      return hello._tag === "Success" && hello.value.transport === current.transport
        ? hello.value.event
        : null;
    }).pipe(Atom.setIdleTTL(0));
  });

  return {
    operationsSummary: (
      target: Target<OperationsSummaryInput>,
    ): Atom.Atom<OperationsQueryState<OperationsSummary>> => summaries(summaryKey(target)),
    operationsView: (
      target: OperationsViewTarget,
    ): Atom.Writable<OperationsViewState, OperationsList> =>
      views(JSON.stringify([summaryKey(target), target.input.view])),
    operationsHello: (target: Target<OperationsSummaryInput>) => hellos(summaryKey(target)),
  };
}

/** @internal */
export function createOperationsAccess<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  supports: (operations: OperationsCapabilities | undefined) => boolean = (ops) =>
    ops?.read === true,
) {
  const environments = createEnvironmentCatalogAtoms(runtime);
  const sessions = createEnvironmentSessionAtoms(runtime);
  const refused = Atom.family((_id: EnvironmentId) =>
    Atom.make<RpcSession | null>(null).pipe(Atom.setIdleTTL(0)),
  );
  const access = Atom.family((id: EnvironmentId) => {
    const connection = environmentConnectionAtom(runtime, id);
    const configForTransport = Atom.family((transport: RpcSession) =>
      runtime.atom(transport.initialConfig).pipe(Atom.setIdleTTL(0)),
    );

    type RoutedAccess = OperationsAccess<RpcSession> & { readonly route?: string };
    return Atom.make((get): RoutedAccess => {
      const catalog = get(environments.catalogValueAtom);
      if (!catalog.isReady) return { status: "connecting" };
      const entry = catalog.entries.get(id);
      if (entry === undefined) return { status: "denied" };
      const routes = connectionRoutes(entry);
      const hasRoute = (routeId: string) =>
        routes.some(({ target }) => connectionRouteId(target) === routeId);
      const previousRoute = Option.getOrUndefined(get.self<RoutedAccess>())?.route;
      const current = AsyncResult.getOrElse(get(connection), () => null);
      const failure = current?.[0].lastFailure;
      if (current?.[0].phase === "blocked" && failure?._tag === "ConnectionBlockedError") {
        return { status: "denied" };
      }
      if (current?.[0].phase === "connected" && Option.isSome(current[1])) {
        const transport = current[1].value;
        if (get(refused(id)) === transport) return { status: "denied" };
        const config = AsyncResult.getOrElse(get(configForTransport(transport)), () => null);
        if (config !== null) {
          if (config.environment.environmentId !== id) return { status: "denied" };
          if (!supports(config.environment.capabilities.operations)) {
            return { status: "unsupported" };
          }
          const result = get(sessions.sessionSnapshotAtom(id));
          if (
            result._tag === "Failure" &&
            sessionDeniesScope(AsyncResult.failure(result.cause), READ_SCOPE)
          ) {
            return { status: "denied" };
          }
          // The shared lookup retains its last success while waiting for the new socket.
          if (
            !result.waiting &&
            result._tag === "Success" &&
            result.value.transport === transport
          ) {
            const { session, route } = result.value;
            return hasRoute(route) &&
              session.sessionId !== undefined &&
              sessionGrantsScope(session, READ_SCOPE)
              ? { status: "ready", session, transport, route }
              : { status: "denied" };
          }
        }
      }
      if (previousRoute !== undefined && !hasRoute(previousRoute)) return { status: "denied" };
      return previousRoute === undefined
        ? { status: "connecting" }
        : { status: "disconnected", route: previousRoute };
    }).pipe(Atom.setIdleTTL(0));
  });

  const reject =
    (registry: AtomRegistry.AtomRegistry, id: EnvironmentId, transport: RpcSession) =>
    (error: unknown) =>
      Effect.sync(() => {
        if (isAuthorizationError(error)) {
          const current = registry.get(access(id));
          if (current.status === "ready" && current.transport === transport)
            registry.set(refused(id), transport);
        }
      });

  return { access, reject };
}

/** @public Shared query families for the web and mobile Operations screens. */
export function createOperationsDashboardAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const { access, reject } = createOperationsAccess(runtime);

  const read =
    <Tag extends typeof WS_METHODS.operationsGetView | typeof WS_METHODS.operationsGetSummary>(
      tag: Tag,
    ) =>
    (target: Target<EnvironmentRpcInput<Tag>>, transport: RpcSession) =>
      Effect.gen(function* () {
        const atoms = yield* AtomRegistry.AtomRegistry;
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        return yield* registry
          .run(target.environmentId, requestInSession(transport, tag, target.input))
          .pipe(
            provideEnvironmentRpcPermissions(runtime, atoms),
            Effect.tapError(reject(atoms, target.environmentId, transport)),
          );
      });

  return makeOperationsQueries(runtime, {
    access,
    getSummary: read(WS_METHODS.operationsGetSummary),
    getView: read(WS_METHODS.operationsGetView),
    subscribe: (target, transport) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const atoms = yield* AtomRegistry.AtomRegistry;
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          return registry
            .runStream(
              target.environmentId,
              runStreamInSession(transport, WS_METHODS.operationsSubscribe, target.input),
            )
            .pipe(
              provideEnvironmentStreamPermissions(runtime, atoms),
              Stream.tapError(reject(atoms, target.environmentId, transport)),
            );
        }),
      ),
  });
}
