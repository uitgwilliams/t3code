import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  WS_METHODS,
  sessionGrantsScope,
  type AuthSessionState,
  type OperationsStreamEvent,
  type OperationsSummary,
  type OperationsSummaryInput,
  type OperationsViewInput,
  type OperationsViewResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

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

type UnavailableStatus = "connecting" | "disconnected" | "denied" | "unsupported";

/** @internal */
export type OperationsAccess<T> =
  | { readonly status: UnavailableStatus }
  | { readonly status: "ready"; readonly transport: T; readonly session: AuthSessionState };

interface Target<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

interface OperationsReads<T, R, ReadError, StreamError> {
  readonly access: (id: EnvironmentId) => Atom.Atom<OperationsAccess<T>>;
  readonly hello: (
    target: Target<OperationsSummaryInput>,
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
  readonly status: UnavailableStatus | "loading" | "ready" | "error";
  readonly data: A | null;
  readonly lastSuccessAt: number | null;
  readonly error: unknown;
}

type Identity = { readonly fingerprint: string };
type Binding<T> = {
  readonly status: UnavailableStatus | "ready";
  readonly identity: Identity | null;
  readonly transport: T | null;
};

const EMPTY = { data: null, lastSuccessAt: null, error: null };
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const READ_SCOPE = AuthOrchestrationReadScope;
const AUTOMATIC_INTERVAL_MS = 10_000;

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
export function makeOperationsQueries<T extends object, R, E, ReadError, StreamError>(
  runtime: Atom.AtomRuntime<R, E>,
  reads: OperationsReads<T, R, ReadError, StreamError>,
) {
  const bindings = Atom.family((id: EnvironmentId) =>
    Atom.make((get): Binding<T> => {
      const access = get(reads.access(id));
      const previous = Option.getOrUndefined(get.self<Binding<T>>());
      if (access.status !== "ready") {
        const identity =
          access.status === "disconnected" || access.status === "connecting"
            ? (previous?.identity ?? null)
            : null;
        return {
          status: identity === null ? access.status : "disconnected",
          identity,
          transport: null,
        };
      }
      if (
        access.session.sessionId === undefined ||
        !sessionGrantsScope(access.session, READ_SCOPE)
      ) {
        return { status: "denied", identity: null, transport: null };
      }
      const key = fingerprint(access.session);
      const identity =
        previous?.identity?.fingerprint === key ? previous.identity : { fingerprint: key };
      return { status: "ready", identity, transport: access.transport };
    }).pipe(Atom.setIdleTTL(0)),
  );

  const scopes = Atom.family((key: string) => {
    const target = summaryTarget(key);
    const binding = bindings(target.environmentId);
    return Atom.family((identity: Identity) => {
      const transportAtom = Atom.make((get) => {
        const current = get(binding);
        return current.identity === identity ? current.transport : null;
      });
      const revision = Atom.make<{ readonly transport: T; readonly value: number } | null>(
        null,
      ).pipe(Atom.setIdleTTL(0));
      const hello = runtime
        .atom((get) => {
          get.mount(revision);
          const transport = get(transportAtom);
          return transport === null
            ? Stream.never
            : reads.hello(target, transport).pipe(
                Stream.filter((event) => {
                  const floor = get.once(revision);
                  if (
                    get.once(transportAtom) !== transport ||
                    (floor?.transport === transport && event.revision < floor.value)
                  )
                    return false;
                  get.set(revision, { transport, value: event.revision });
                  return true;
                }),
                Stream.catch(() => Stream.empty),
              );
        })
        .pipe(Atom.setIdleTTL(0));
      return { hello, revision, transportAtom };
    });
  });

  function queryFamily<
    Input extends OperationsSummaryInput,
    A extends OperationsSummary | OperationsViewResult,
  >(
    parse: (key: string) => Target<Input>,
    execute: (
      target: Target<Input>,
      transport: T,
    ) => Effect.Effect<A, ReadError, R | AtomRegistry.AtomRegistry>,
  ) {
    return Atom.family((key: string) => {
      const target = parse(key);
      const binding = bindings(target.environmentId);
      const scopeForIdentity = scopes(summaryKey(target));
      const refresh = Atom.make(() => ({})).pipe(Atom.setIdleTTL(0));
      const cache = Atom.family((identity: Identity) => {
        const scope = scopeForIdentity(identity);
        return runtime
          .atom<OperationsQueryState<A> & { readonly transport: T | null }, never>((get) =>
            Effect.gen(function* () {
              const queue = yield* Queue.sliding<void>(1);
              let manual = false;
              let recovery = false;
              let active = true;
              let lastStart = -Infinity;
              let snapshot: OperationsQueryState<A> & { readonly transport: T | null } = {
                ...EMPTY,
                status: "loading",
                transport: null,
              };
              get.mount(scope.revision);
              get.mount(scope.hello);
              get.subscribe(
                scope.transportAtom,
                (transport) => {
                  if (transport !== null) {
                    recovery = false;
                    Queue.offerUnsafe(queue, undefined);
                  }
                },
                { immediate: true },
              );
              get.subscribe(refresh, () => {
                manual = true;
                recovery = false;
                Queue.offerUnsafe(queue, undefined);
              });
              get.addFinalizer(() => {
                active = false;
              });

              const publish = (value: typeof snapshot) => {
                snapshot = value;
                get.setSelf(AsyncResult.success(value));
              };
              const fetch = Effect.gen(function* () {
                yield* Queue.take(queue);
                let remaining =
                  lastStart + AUTOMATIC_INTERVAL_MS - (yield* Clock.currentTimeMillis);
                while (!manual && remaining > 0) {
                  yield* Queue.take(queue).pipe(Effect.timeoutOption(remaining));
                  remaining = lastStart + AUTOMATIC_INTERVAL_MS - (yield* Clock.currentTimeMillis);
                }
                yield* Queue.clear(queue);
                manual = false;
                const transport = get.once(scope.transportAtom);
                if (!active || transport === null) return;
                lastStart = yield* Clock.currentTimeMillis;
                const result = yield* Effect.exit(execute(target, transport));
                if (!active || get.once(scope.transportAtom) !== transport) return;
                if (result._tag === "Failure") {
                  if (!Cause.hasInterruptsOnly(result.cause)) {
                    publish({
                      ...snapshot,
                      status: "error",
                      error: Cause.squash(result.cause),
                      transport,
                    });
                  }
                  return;
                }
                const data = result.value;
                const floor = get.once(scope.revision);
                if (floor?.transport === transport && data.revision < floor.value) {
                  if (!recovery) {
                    recovery = true;
                    Queue.offerUnsafe(queue, undefined);
                  } else {
                    publish({
                      ...snapshot,
                      status: "error",
                      error: new Error("stale_revision"),
                      transport,
                    });
                  }
                  return;
                }
                recovery = false;
                get.set(scope.revision, { transport, value: data.revision });
                publish({
                  status: "ready",
                  data,
                  lastSuccessAt: yield* Clock.currentTimeMillis,
                  error: null,
                  transport,
                });
              });
              return yield* Effect.forever(fetch);
            }),
          )
          .pipe(Atom.setIdleTTL(0));
      });

      return Atom.readable(
        (get): OperationsQueryState<A> => {
          const current = get(binding);
          if (current.identity === null) {
            return { ...EMPTY, status: current.status === "ready" ? "loading" : current.status };
          }
          const snapshot = AsyncResult.getOrElse(get(cache(current.identity)), () => null);
          const { data, lastSuccessAt, error } = snapshot ?? EMPTY;
          const status =
            current.status !== "ready"
              ? current.status
              : snapshot !== null && snapshot.transport === current.transport
                ? snapshot.status
                : "loading";
          return { status, data, lastSuccessAt, error };
        },
        (invalidate) => invalidate(refresh),
      ).pipe(Atom.setIdleTTL(0));
    });
  }

  const summaries = queryFamily(summaryTarget, reads.getSummary);
  const views = queryFamily((key) => {
    const [summary, view] = JSON.parse(key) as [string, OperationsViewInput["view"]];
    const target = summaryTarget(summary);
    return { ...target, input: { ...target.input, view } };
  }, reads.getView);

  const hellos = Atom.family((key: string) => {
    const target = summaryTarget(key);
    const scopeForIdentity = scopes(key);
    return Atom.make((get) => {
      const current = get(bindings(target.environmentId));
      if (current.identity === null || current.transport === null) return null;
      const hello = get(scopeForIdentity(current.identity).hello);
      return hello.waiting || hello._tag !== "Success" ? null : hello.value;
    }).pipe(Atom.setIdleTTL(0));
  });

  return {
    operationsSummary: (target: Target<OperationsSummaryInput>) => summaries(summaryKey(target)),
    operationsView: (target: Target<OperationsViewInput>) =>
      views(JSON.stringify([summaryKey(target), target.input.view])),
    operationsHello: (target: Target<OperationsSummaryInput>) => hellos(summaryKey(target)),
  };
}

/** @public Shared query families for the web and mobile Operations screens. */
export function createOperationsDashboardAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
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
      const hasRoute = (id: string) =>
        routes.some(({ target }) => connectionRouteId(target) === id);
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
          if (config.environment.capabilities.operations?.read !== true) {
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
    hello: (target, transport) =>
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
