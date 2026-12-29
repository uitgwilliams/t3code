import { describe, expect, it, vi } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  authScopeRequiredResponse,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OPERATIONS_FEED_SCHEMA,
  type OperationsFeed,
  type OperationsFeedEvent,
} from "@t3tools/contracts/operations/feed";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";

import { makeOperationsFeedQuery, type OperationsFeedState } from "./operationsFeedState.ts";
import type { OperationsAccess } from "./operationsState.ts";

const environmentId = EnvironmentId.make("east");
const auth = (id = "first", scopes = [AuthOrchestrationReadScope]): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "t3",
  },
  sessionId: AuthSessionId.make(id),
  scopes,
});
const ready = (session = auth(), transport: object = {}): OperationsAccess<object> => ({
  status: "ready",
  transport,
  session,
});
const sampleFeed = (hash: string): OperationsFeed => ({
  schema: OPERATIONS_FEED_SCHEMA,
  complete: true,
  contentHash: hash,
  sections: { "Needs you": [], Running: [], Blocked: [], Finished: [] },
  sectionComplete: { "Needs you": true, Running: true, Blocked: true, Finished: true },
  sectionUnavailable: { "Needs you": [], Running: [], Blocked: [], Finished: [] },
});
const stateOf = (
  status: OperationsFeedState["status"],
  feed: OperationsFeed | null = null,
  checkedAt: string | null = null,
  failure: OperationsFeedState["failure"] = null,
): OperationsFeedState => ({ status, feed, checkedAt, failure });
const deniedError = new EnvironmentAuthorizationError({
  ...authScopeRequiredResponse(AuthOrchestrationReadScope),
  message: "Missing scope.",
});
const ts = (m: string) => `2026-03-04T12:${m}:00.000Z`;

const setup = (initial: OperationsAccess<object> = ready()) =>
  Effect.gen(function* () {
    let active = 0;
    const streams = new Map<
      object,
      Queue.Queue<OperationsFeedEvent, EnvironmentAuthorizationError | string>
    >();
    const access = Atom.family((_id: EnvironmentId) =>
      Atom.make<OperationsAccess<object>>(initial),
    );
    const subscribeFeed = vi.fn((_id: EnvironmentId, t: object) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const q =
            streams.get(t) ??
            (yield* Queue.unbounded<OperationsFeedEvent, EnvironmentAuthorizationError | string>());
          streams.set(t, q);
          active++;
          return Stream.fromQueue(q).pipe(Stream.ensuring(Effect.sync(() => void active--)));
        }),
      ),
    );
    const { operationsFeed } = makeOperationsFeedQuery(
      Atom.runtime(Layer.succeed(Clock.Clock, yield* Clock.Clock)),
      { access, subscribeFeed },
    );
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        let off = false;
        queueMicrotask(() => !off && task());
        return () => void (off = true);
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const atom = operationsFeed(environmentId);
    const unmount = registry.mount(atom);
    const emit = (t: object, ev: OperationsFeedEvent) =>
      Queue.offer(streams.get(t)!, ev).pipe(Effect.andThen(TestClock.adjust(0)));
    const fail = (t: object, err: EnvironmentAuthorizationError | string) =>
      Queue.fail(streams.get(t)!, err).pipe(Effect.andThen(TestClock.adjust(0)));
    return {
      atom,
      access,
      registry,
      subscribeFeed,
      emit,
      fail,
      unmount,
      get active() {
        return active;
      },
    };
  });

describe("operations feed state", () => {
  it.effect(
    "applies feed, checked, and failed events, retains across disconnect, and recovers",
    () =>
      Effect.gen(function* () {
        const [t1, t2, f1, f2] = [{}, {}, sampleFeed("h1"), sampleFeed("h2")];
        const { atom, access, registry, subscribeFeed, emit, unmount } = yield* setup(
          ready(auth(), t1),
        );
        yield* TestClock.adjust(0);
        expect(registry.get(atom)).toEqual(stateOf("loading"));

        yield* emit(t1, { _tag: "feed", feed: f1, checkedAt: ts("00") });
        expect(registry.get(atom)).toEqual(stateOf("ready", f1, ts("00")));

        const failure = { reason: "read_failed" as const, attemptedAt: ts("02") };
        yield* emit(t1, { _tag: "failed", ...failure });
        expect(registry.get(atom)).toEqual(stateOf("ready", f1, ts("00"), failure));

        yield* emit(t1, { _tag: "checked", checkedAt: ts("04") });
        expect(registry.get(atom)).toEqual(stateOf("ready", f1, ts("04")));

        registry.set(access(environmentId), { status: "disconnected" });
        yield* TestClock.adjust(0);
        expect(registry.get(atom)).toEqual(stateOf("disconnected", f1, ts("04")));

        registry.set(access(environmentId), ready(auth(), t2));
        yield* TestClock.adjust(0);
        expect(subscribeFeed).toHaveBeenCalledTimes(2);
        expect(registry.get(atom)).toEqual(stateOf("loading", f1, ts("04")));

        yield* emit(t2, { _tag: "feed", feed: f2, checkedAt: ts("06") });
        expect(registry.get(atom)).toEqual(stateOf("ready", f2, ts("06")));
        unmount();
      }),
  );

  it.effect.each(["connecting", "disconnected", "denied", "unsupported"] as const)(
    "reports initial %s without subscribing",
    (status) =>
      Effect.gen(function* () {
        const { atom, registry, subscribeFeed } = yield* setup({ status });
        yield* TestClock.adjust(0);
        expect(registry.get(atom)).toEqual(stateOf(status));
        expect(subscribeFeed).not.toHaveBeenCalled();
      }),
  );

  it.effect.each(["new_session", "permission_lost", "denied"] as const)(
    "drops feed at once on %s",
    (change) =>
      Effect.gen(function* () {
        const [t1, t2, f1] = [{}, {}, sampleFeed("secret")];
        const { atom, access, registry, emit } = yield* setup(ready(auth("first"), t1));
        yield* TestClock.adjust(0);
        yield* emit(t1, { _tag: "feed", feed: f1, checkedAt: ts("00") });
        expect(registry.get(atom).feed).toBe(f1);

        registry.set(
          access(environmentId),
          change === "new_session"
            ? ready(auth("second"), t2)
            : change === "permission_lost"
              ? ready(auth("first", []), t2)
              : { status: "denied" },
        );
        expect(registry.get(atom)).toEqual(
          stateOf(change === "new_session" ? "loading" : "denied"),
        );
        yield* emit(t1, { _tag: "feed", feed: sampleFeed("late"), checkedAt: ts("01") });
        expect(registry.get(atom).feed).toBeNull();
      }),
  );

  it.effect("ends refused requests as denied without retrying and unsubscribes on unmount", () =>
    Effect.gen(function* () {
      const [t1, t2] = [{}, {}];
      const s = yield* setup(ready(auth(), t1));
      yield* TestClock.adjust(0);
      expect(s.active).toBe(1);

      yield* s.emit(t1, { _tag: "feed", feed: sampleFeed("h1"), checkedAt: ts("00") });
      yield* s.fail(t1, deniedError);
      expect(s.registry.get(s.atom)).toEqual(stateOf("denied"));
      yield* TestClock.adjust("5 minutes");
      expect(s.subscribeFeed).toHaveBeenCalledTimes(1);

      s.registry.set(s.access(environmentId), ready(auth(), t2));
      yield* TestClock.adjust(0);
      expect(s.active).toBe(1);
      s.unmount();
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      yield* TestClock.adjust(0);
      expect(s.active).toBe(0);
    }),
  );
});
