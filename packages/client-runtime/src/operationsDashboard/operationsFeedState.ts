import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OperationsFeed, OperationsFeedEvent } from "@t3tools/contracts/operations/feed";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { isAuthorizationFailure, runStreamInSession } from "../rpc/client.ts";
import { provideEnvironmentStreamPermissions } from "../state/runtime.ts";
import {
  createOperationsAccess,
  makeOperationsBindings,
  type OperationsAccess,
  type OperationsIdentity,
  type OperationsUnavailableStatus,
} from "./operationsState.ts";

export interface OperationsFeedState {
  readonly status: OperationsUnavailableStatus | "loading" | "ready";
  readonly feed: OperationsFeed | null;
  readonly checkedAt: string | null;
  readonly failure: {
    readonly reason: Extract<OperationsFeedEvent, { readonly _tag: "failed" }>["reason"];
    readonly attemptedAt: string;
  } | null;
}

type Snapshot<T> = OperationsFeedState & { readonly transport: T | null };
const EMPTY = { feed: null, checkedAt: null, failure: null } as const;
const INITIAL = { ...EMPTY, status: "loading", transport: null } as const;

const applyEvent = <T>(s: Snapshot<T>, e: OperationsFeedEvent, transport: T): Snapshot<T> =>
  e._tag === "feed"
    ? { status: "ready", feed: e.feed, checkedAt: e.checkedAt, failure: null, transport }
    : e._tag === "checked"
      ? { ...s, status: "ready", checkedAt: e.checkedAt, failure: null, transport }
      : {
          ...s,
          status: "ready",
          failure: { reason: e.reason, attemptedAt: e.attemptedAt },
          transport,
        };

/** @internal */
export function makeOperationsFeedQuery<T extends object, R, E, StreamError>(
  runtime: Atom.AtomRuntime<R, E>,
  reads: {
    readonly access: (id: EnvironmentId) => Atom.Atom<OperationsAccess<T>>;
    readonly subscribeFeed: (
      id: EnvironmentId,
      transport: T,
    ) => Stream.Stream<OperationsFeedEvent, StreamError, R | AtomRegistry.AtomRegistry>;
  },
) {
  const bindings = makeOperationsBindings(reads.access);
  const feeds = Atom.family((id: EnvironmentId) => {
    const binding = bindings(id);
    const cache = Atom.family((identity: OperationsIdentity) => {
      const transportAtom = Atom.make((get) => {
        const current = get(binding);
        return current.identity?.fingerprint === identity.fingerprint ? current.transport : null;
      }).pipe(Atom.setIdleTTL(0));

      return runtime
        .atom((get) => {
          const transport = get(transportAtom);
          const self = Option.getOrUndefined(get.self<AsyncResult.AsyncResult<Snapshot<T>>>());
          let state: Snapshot<T> = self ? AsyncResult.getOrElse(self, () => INITIAL) : INITIAL;
          if (transport === null) return Stream.make({ ...state, transport: null });
          const sub = (): Stream.Stream<Snapshot<T>, never, R | AtomRegistry.AtomRegistry> =>
            Stream.suspend(() =>
              reads.subscribeFeed(id, transport).pipe(
                Stream.map((event) => (state = applyEvent(state, event, transport))),
                Stream.catchCause((cause) => {
                  if (Cause.hasInterruptsOnly(cause)) return Stream.empty;
                  if (isAuthorizationFailure(cause)) {
                    state = { ...EMPTY, status: "denied", transport };
                    return Stream.make(state);
                  }
                  return Stream.fromEffect(Effect.sleep(10_000)).pipe(
                    Stream.drain,
                    Stream.concat(sub()),
                  );
                }),
              ),
            );
          return sub();
        })
        .pipe(Atom.setIdleTTL(0));
    });

    return Atom.make((get): OperationsFeedState => {
      const current = get(binding);
      if (current.identity === null) return { ...EMPTY, status: current.status };
      const snap = AsyncResult.getOrElse(get(cache(current.identity)), () => null);
      const { feed, checkedAt, failure } = snap ?? EMPTY;
      const status =
        current.status !== "ready"
          ? current.status
          : snap !== null && snap.transport === current.transport
            ? snap.status
            : "loading";
      return { status, feed, checkedAt, failure };
    }).pipe(Atom.setIdleTTL(0));
  });

  return { operationsFeed: (id: EnvironmentId) => feeds(id) };
}

/** @public Shared activity feed atom family for the web and mobile Operations screens. */
export function createOperationsFeedAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const { access, reject } = createOperationsAccess(
    runtime,
    (ops) => ops?.read === true && ops?.feed === true,
  );
  return makeOperationsFeedQuery(runtime, {
    access,
    subscribeFeed: (id, transport) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const atoms = yield* AtomRegistry.AtomRegistry;
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          return registry
            .runStream(id, runStreamInSession(transport, WS_METHODS.operationsSubscribeFeed, {}))
            .pipe(
              provideEnvironmentStreamPermissions(runtime, atoms),
              Stream.tapError(reject(atoms, id, transport)),
            );
        }),
      ),
  });
}
