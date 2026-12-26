import { it as effectIt } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadStreamItem,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { awaitAtom, makeAtomRuntime, recordRpcStream } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { createDeskPmQuestionsAtom } from "./deskPmQuestions.ts";
import { threadKey } from "./entities.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./environmentShells.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { v2Now, v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { createEnvironmentThreadStateAtoms } from "./threads.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

const environmentId = EnvironmentId.make("local");
const deskId = ThreadId.make("desk");
const first = ThreadId.make("pm-a");
const second = ThreadId.make("pm-b");
const desk = { environmentId, threadId: deskId };

const questions = [
  {
    id: "color",
    header: "Color",
    question: "Which color?",
    multiSelect: false,
    options: [
      { value: "r", label: "Red", description: "Warm", preview: "#f00" },
      { value: "g", label: "Green", description: "" },
    ],
  },
];

type Block = NonNullable<ServerConfig["deskPmQuestionCards"]>;
const config = (block: Partial<Block> = {}, enabledSetting = true) =>
  ({
    settings: { deskPmQuestionCardsEnabled: enabledSetting },
    deskPmQuestionCards: {
      enabled: true,
      answeringEnabled: false,
      deskThreadId: deskId,
      eligiblePmThreadIds: [first, second],
      canAnswer: false,
      ...block,
    },
  }) as unknown as ServerConfig;

const at = (value: string) => DateTime.makeUnsafe(value);
const request = (id: string, extra: Record<string, unknown> = {}) => ({
  id: RuntimeRequestId.make(id),
  nodeId: "node",
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "live" },
  createdAt: v2Now,
  ...extra,
});
const item = (type: string, extra: Record<string, unknown> = {}) => ({
  type,
  runId: "run",
  status: "waiting",
  startedAt: v2Now,
  updatedAt: v2Now,
  ...extra,
});
const card = (id: string, extra: Record<string, unknown> = {}) =>
  item("user_input_request", { requestId: RuntimeRequestId.make(id), questions, ...extra });
const projection = (parts: Record<string, unknown>) =>
  ({
    ...v2Projection,
    runs: [{ id: "run", status: "running", requestedAt: v2Now }],
    ...parts,
  }) as unknown as OrchestrationV2ThreadProjection;
const asking = (id: string, extra: Record<string, unknown> = {}) =>
  projection({ runtimeRequests: [request(id, extra)], turnItems: [card(id)] });

const state = (
  data: OrchestrationV2ThreadProjection | null,
  extra: Partial<EnvironmentThreadState> = {},
): EnvironmentThreadState => ({
  ...EMPTY_ENVIRONMENT_THREAD_STATE,
  data: Option.fromNullishOr(data),
  status: data === null ? "empty" : "live",
  ...extra,
});

const pending = { id: "slot", kind: "user_input", createdAt: v2Now, blocking: true };
const shellFor = (
  threadId: ThreadId,
  source: Partial<OrchestrationV2ThreadShell> = {},
): EnvironmentThreadShell =>
  presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: threadId,
    projectId: ProjectId.make(`project-${threadId}`),
    pendingRuntimeRequest: pending as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
    ...source,
  });

function setup() {
  const configAtom = Atom.make<ServerConfig | null>(config()).pipe(Atom.keepAlive);
  const shellStateAtom = Atom.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    status: "live",
  }).pipe(Atom.keepAlive);
  const connectionPhaseAtom = Atom.make<EnvironmentConnectionPhase | undefined>("connected").pipe(
    Atom.keepAlive,
  );
  const shells = Atom.family((id: ThreadId) =>
    Atom.make<EnvironmentThreadShell | null>(shellFor(id)).pipe(Atom.keepAlive),
  );
  const states = Atom.family((id: ThreadId) =>
    Atom.make(state(asking(`request-${id}`))).pipe(Atom.keepAlive),
  );
  const shellReads = new Set<string>();
  const subscribed = new Set<string>();
  const subscriptions = Atom.family((id: ThreadId) =>
    Atom.make((get) => {
      subscribed.add(id);
      get.addFinalizer(() => subscribed.delete(id));
      return get(states(id));
    }).pipe(Atom.setIdleTTL(0)),
  );
  const questionsAtom = createDeskPmQuestionsAtom({
    serverConfigAtom: () => configAtom,
    shellStateAtom: () => shellStateAtom,
    connectionPhaseAtom: () => connectionPhaseAtom,
    threadShellAtom: (ref: ScopedThreadRef) => {
      shellReads.add(threadKey(ref));
      return shells(ref.threadId);
    },
    confirmedThreadStateAtom: (ref) => subscriptions(ref.threadId),
  });
  // The registry drops unused atoms in a scheduled task; `settle` runs those.
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  const settle = () => {
    while (tasks.length > 0) tasks.shift()!();
  };
  const watch = (ref: ScopedThreadRef | null = desk) => {
    const unmount = registry.mount(questionsAtom(ref));
    return { unmount, read: () => registry.get(questionsAtom(ref)) };
  };
  return {
    registry,
    settle,
    configAtom,
    shellStateAtom,
    connectionPhaseAtom,
    shells,
    states,
    shellReads,
    subscribed,
    watch,
  };
}

it("R-1 gives each question as stored, with its PM, project, time and posted state", () => {
  const app = setup();
  app.registry.set(
    app.states(second),
    state(
      projection({
        runtimeRequests: [request("posted", { responseCapability: { type: "message" } })],
        turnItems: [card("posted", { subject: { type: "plan" } })],
      }),
    ),
  );
  const result = app.watch().read();
  expect(result.questions).toStrictEqual([
    {
      threadId: second,
      projectId: "project-pm-b",
      requestId: "posted",
      createdAt: v2Now,
      blocking: false,
      subject: { type: "plan" },
      questions,
    },
    {
      threadId: first,
      projectId: "project-pm-a",
      requestId: "request-pm-a",
      createdAt: v2Now,
      blocking: true,
      questions,
    },
  ]);
  expect(result.questions[0]!.questions).toBe(questions);
});

it("R-2 reads nothing unless the config names the viewed thread as Desk", () => {
  for (const value of [
    null,
    { settings: {} } as ServerConfig,
    config({ enabled: false }),
    config({ deskThreadId: null }),
    config({ deskThreadId: ThreadId.make("other") }),
    config({}, false),
  ]) {
    const app = setup();
    app.registry.set(app.configAtom, value);
    expect(app.watch().read()).toEqual({ questions: [], links: [], unknown: [], names: {} });
    expect([...app.shellReads, ...app.subscribed]).toEqual([]);
  }
  const app = setup();
  expect(app.watch(null).read().questions).toEqual([]);
  app.registry.set(app.configAtom, config({ eligiblePmThreadIds: [second] }));
  app.registry.set(app.shells(first), shellFor(first, { title: "Desk PM" }));
  app.watch();
  expect([...app.shellReads]).toEqual([threadKey({ environmentId, threadId: second })]);
  expect([...app.subscribed]).toEqual([second]);
});

it("R-3 subscribes a PM only while Desk is viewed and its shell has something pending", () => {
  const app = setup();
  app.registry.set(app.shells(second), shellFor(second, { pendingRuntimeRequest: null }));
  const view = app.watch();
  expect([...app.subscribed]).toEqual([first]);
  app.registry.set(app.shells(first), shellFor(first, { pendingRuntimeRequest: null }));
  app.settle();
  expect([...app.subscribed]).toEqual([]);
  app.registry.set(app.shells(first), shellFor(first));
  expect([...app.subscribed]).toEqual([first]);
  app.registry.set(app.configAtom, config({}, false));
  app.settle();
  expect([...app.subscribed]).toEqual([]);
  app.registry.set(app.configAtom, config());
  expect([...app.subscribed]).toEqual([first]);
  view.unmount();
  app.settle();
  expect([...app.subscribed]).toEqual([]);
});

it("R-4 shows secrets, approvals and sign-in requests only as contentless links", () => {
  const app = setup();
  // The approval holds the shell's one pending slot; the question behind it is still found.
  app.registry.set(
    app.shells(first),
    shellFor(first, {
      pendingRuntimeRequest: {
        ...pending,
        kind: "command",
      } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
    }),
  );
  app.registry.set(
    app.states(first),
    state(
      projection({
        runtimeRequests: [
          request("approve", { kind: "command" }),
          request("sign-in", { kind: "auth_refresh" }),
          request("ask"),
        ],
        turnItems: [
          item("approval_request", { requestId: "approve", prompt: "rm -rf private" }),
          card("ask"),
          item("secret_request", { label: "private label" }),
          item("link_request", { url: "https://example.com/private" }),
        ],
      }),
    ),
  );
  // A card the bounded snapshot left out is still linked, from the shell.
  app.registry.set(
    app.shells(second),
    shellFor(second, {
      pendingRuntimeRequest: {
        ...pending,
        userOnly: true,
      } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
    }),
  );
  app.registry.set(app.states(second), state(projection({})));
  const view = app.watch();
  expect(view.read().questions.map((entry) => entry.requestId)).toEqual(["ask"]);
  expect(view.read().links).toStrictEqual([
    { threadId: first, kind: "approval" },
    { threadId: first, kind: "other" },
    { threadId: first, kind: "secret" },
    { threadId: second, kind: "other" },
  ]);
  // A secret whose run ended and a link the user has since replied past no longer ask.
  app.registry.set(
    app.states(first),
    state(
      projection({
        runs: [{ id: "run", status: "interrupted", requestedAt: v2Now }],
        messages: [{ createdBy: "user", updatedAt: at("2026-06-21T00:00:00Z") }],
        turnItems: [item("secret_request"), item("link_request")],
      }),
    ),
  );
  expect(view.read().links).toEqual([{ threadId: second, kind: "other" }]);
});

it("R-5 drops what can no longer be answered, anywhere it was closed", () => {
  const app = setup();
  const view = app.watch();
  const open = () => view.read().questions.map((entry) => entry.threadId);
  expect(open()).toEqual([first, second]);
  for (const closed of [
    asking("x", { status: "resolved" }),
    asking("x", { status: "cancelled" }),
    asking("x", { responseCapability: { type: "not_resumable", reason: "ended" } }),
    projection({
      runtimeRequests: [request("x")],
      turnItems: [card("x"), item("run_interrupt_request", { status: "completed" })],
    }),
  ]) {
    app.registry.set(app.states(first), state(closed));
    expect(open()).toEqual([second]);
  }
  app.registry.set(app.states(first), state(asking("x")));
  for (const gone of [null, shellFor(first, { archivedAt: v2Now })]) {
    app.registry.set(app.shells(first), gone);
    expect(open()).toEqual([second]);
    expect(view.read().unknown).toEqual([]);
  }
  app.registry.set(app.shells(first), shellFor(first));
  app.registry.set(app.states(first), state(null, { status: "deleted" }));
  expect(open()).toEqual([second]);
  app.registry.set(app.configAtom, config({ eligiblePmThreadIds: [first] }));
  expect(open()).toEqual([]);
});

it("R-6 still shows a question older than a day", () => {
  const app = setup();
  app.registry.set(
    app.states(first),
    state(asking("old", { createdAt: at("2020-01-01T00:00:00Z") })),
  );
  expect(app.watch().read().questions[0]!.requestId).toBe("old");
});

it("R-7 orders by time then id, and keeps its value through unrelated PM updates", () => {
  const app = setup();
  const two = projection({
    runtimeRequests: [request("c"), request("a", { createdAt: at("2026-06-21T00:00:00Z") })],
    turnItems: [card("c"), card("a")],
  });
  app.registry.set(app.states(first), state(two));
  app.registry.set(app.states(second), state(asking("b")));
  const view = app.watch();
  const before = view.read();
  expect(before.questions.map((entry) => entry.requestId)).toEqual(["b", "c", "a"]);
  app.registry.set(app.states(first), state({ ...two, updatedAt: at("2026-06-22T00:00:00Z") }));
  app.registry.set(app.shells(first), shellFor(first, { updatedAt: at("2026-06-22T00:00:00Z") }));
  app.registry.set(app.shellStateAtom, { ...EMPTY_SHELL_STATE, status: "live" });
  expect(view.read()).toBe(before);
  app.registry.set(app.shells(first), shellFor(first, { title: "Renamed" }));
  expect(view.read().names[first]).toBe("Renamed");
});

it("R-8 tells unknown apart from none, one PM at a time", () => {
  const app = setup();
  app.registry.set(app.states(first), state(null, { error: Option.some({} as never) }));
  const view = app.watch();
  expect(view.read().questions.map((entry) => entry.threadId)).toEqual([second]);
  expect(view.read().unknown).toEqual([{ threadId: first, reason: "failed" }]);
  for (const [value, reason] of [
    [state(null), "loading"],
    [state(asking("x"), { status: "synchronizing" }), "loading"],
    [state(asking("x"), { status: "cached" }), "disconnected"],
  ] as const) {
    app.registry.set(app.states(first), value);
    expect(view.read().unknown).toEqual([{ threadId: first, reason }]);
  }
  app.registry.set(app.shells(first), null);
  app.registry.set(app.shells(second), null);
  expect(view.read().unknown).toEqual([]);
  for (const [status, reason] of [
    ["empty", "loading"],
    ["cached", "disconnected"],
  ] as const) {
    app.registry.set(app.shellStateAtom, { ...EMPTY_SHELL_STATE, status });
    expect(view.read().unknown).toEqual([
      { threadId: first, reason },
      { threadId: second, reason },
    ]);
  }
});

it("V-8 turns a pending question whose text is missing into a link, not endless loading", () => {
  const app = setup();
  app.registry.set(app.states(first), state(projection({ runtimeRequests: [request("x")] })));
  const view = app.watch();
  expect(view.read().links).toEqual([{ threadId: first, kind: "question" }]);
  expect(view.read().unknown).toEqual([]);
});

const askingTwice = projection({
  runtimeRequests: [request("answered"), request("open")],
  turnItems: [card("answered"), card("open"), item("secret_request")],
});

it("F-1 takes questions and links only from a live read without error", () => {
  const app = setup();
  const view = app.watch();
  const from = (threadId: ThreadId) => [
    ...view.read().questions.filter((entry) => entry.threadId === threadId),
    ...view.read().links.filter((entry) => entry.threadId === threadId),
  ];
  for (const [value, reason] of [
    [state(askingTwice, { status: "cached" }), "disconnected"],
    [state(askingTwice, { status: "synchronizing" }), "loading"],
    [state(askingTwice, { status: "empty" }), "loading"],
    [state(askingTwice, { error: Option.some({} as never) }), "failed"],
  ] as const) {
    app.registry.set(app.states(first), value);
    expect(from(first)).toEqual([]);
    expect(view.read().unknown).toEqual([{ threadId: first, reason }]);
    expect(from(second)).toHaveLength(1);
  }
  app.registry.set(app.states(first), state(askingTwice));
  expect(from(first)).toHaveLength(3);
  // A thread that still says live under a shell that is not adds nothing either.
  app.registry.set(app.shellStateAtom, { ...EMPTY_SHELL_STATE, status: "cached" });
  expect([...view.read().questions, ...view.read().links]).toEqual([]);
  expect([...app.subscribed].toSorted()).toEqual([first, second]);
});

const offShell = { ...EMPTY_SHELL_STATE, snapshot: Option.some({} as never) };

it("F-2 never lists a PM known to be archived or deleted, in any connection state", () => {
  for (const status of ["live", "cached", "synchronizing", "empty"] as const) {
    for (const shell of [
      shellFor(first, { archivedAt: v2Now }),
      shellFor(first, { deletedAt: v2Now }),
      // Archiving and deleting both take the row out of the shell snapshot.
      null,
    ]) {
      const app = setup();
      app.registry.set(app.shellStateAtom, { ...offShell, status });
      app.registry.set(app.shells(first), shell);
      const result = app.watch().read();
      expect(Object.keys(result.names)).not.toContain(first);
      expect(
        [...result.questions, ...result.links, ...result.unknown].map((entry) => entry.threadId),
      ).not.toContain(first);
    }
    const app = setup();
    app.registry.set(app.states(first), state(null, { status: "deleted" }));
    app.registry.set(app.shellStateAtom, { ...offShell, status });
    expect(
      app
        .watch()
        .read()
        .unknown.map((entry) => entry.threadId),
    ).not.toContain(first);
  }
});

it("F-2 gives no notice for a live PM with nothing pending", () => {
  const app = setup();
  app.registry.set(app.shellStateAtom, { ...offShell, status: "live" });
  app.registry.set(app.shells(first), shellFor(first, { pendingRuntimeRequest: null }));
  const result = app.watch().read();
  expect(result.unknown).toEqual([]);
  expect(result.names[first]).toBeUndefined();
});

it("F-6 says disconnected, not loading, before the first shell snapshot", () => {
  const app = setup();
  app.registry.set(app.shells(first), null);
  app.registry.set(app.shells(second), null);
  const view = app.watch();
  const reasons = () => view.read().unknown.map((entry) => entry.reason);
  for (const status of ["empty", "synchronizing"] as const) {
    app.registry.set(app.shellStateAtom, { ...EMPTY_SHELL_STATE, status });
    for (const phase of ["available", "offline", "reconnecting", "error", "unsupported"] as const) {
      app.registry.set(app.connectionPhaseAtom, phase);
      expect(reasons()).toEqual(["disconnected", "disconnected"]);
    }
    for (const phase of ["connecting", "connected", undefined] as const) {
      app.registry.set(app.connectionPhaseAtom, phase);
      expect(reasons()).toEqual(["loading", "loading"]);
    }
  }
  app.registry.set(app.connectionPhaseAtom, "offline");
  app.registry.set(app.shellStateAtom, { ...EMPTY_SHELL_STATE, error: Option.some({} as never) });
  expect(reasons()).toEqual(["failed", "failed"]);
});

const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const storedRequest = (id: string): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make(id),
  nodeId: NodeId.make(`node-${id}`),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "message" },
  createdAt: v2Now,
  resolvedAt: null,
});
const twoQuestions: OrchestrationV2ThreadProjection = {
  ...Story.Thread.projection({
    threadId: first,
    turnItems: ["a", "b"].map((id, ordinal) => ({
      id: TurnItemId.make(`card-${id}`),
      threadId: first,
      runId: null,
      nodeId: NodeId.make(`node-${id}`),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "running",
      title: null,
      startedAt: v2Now,
      completedAt: null,
      updatedAt: v2Now,
      type: "user_input_request",
      requestId: RuntimeRequestId.make(id),
      questions: [{ id: "q", header: "Q", question: `Question ${id}?`, options: [] }],
    })),
  }),
  runtimeRequests: [storedRequest("a"), storedRequest("b")],
};
const answeredA: OrchestrationV2ThreadStreamItem = {
  kind: "event",
  sequence: 2,
  event: {
    id: EventId.make("answered-a"),
    type: "runtime-request.updated",
    threadId: first,
    occurredAt: v2Now,
    payload: { ...storedRequest("a"), status: "resolved", resolvedAt: v2Now },
  },
};
const synced = Story.Thread.synced();

effectIt.effect("R-5 shows no retained question until the new subscription confirms it", () => {
  const box = Story.Thread.box("local");
  return Story.make({ name: "desk-warm-return", hosts: [box] })(
    Story.Client.registerBearer(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    Story.do("view Desk, leave, return, reconnect", (story) =>
      Effect.gen(function* () {
        const subs = yield* recordRpcStream(
          story.host(box),
          ORCHESTRATION_V2_WS_METHODS.subscribeThread,
          { encode: encodeStreamItem },
        );
        const registry = story.atomRegistry;
        const threads = createEnvironmentThreadStateAtoms(yield* makeAtomRuntime(story));
        const ref = { environmentId, threadId: first };
        const confirmed = createEnvironmentThreadDetailAtoms(threads.confirmedStateAtom).stateAtom;
        const ordinary = createEnvironmentThreadDetailAtoms(threads.stateAtom).stateAtom(ref);
        const deskAtom = createDeskPmQuestionsAtom({
          serverConfigAtom: () => Atom.make(config({ eligiblePmThreadIds: [first] })),
          shellStateAtom: () =>
            Atom.make<EnvironmentShellState>({ ...EMPTY_SHELL_STATE, status: "live" }),
          connectionPhaseAtom: () => Atom.make("connected" as const),
          threadShellAtom: () => Atom.make(shellFor(first)),
          confirmedThreadStateAtom: confirmed,
        })(desk);
        const read = () => {
          const { questions, unknown } = registry.get(deskAtom);
          return [
            ...questions.map((entry) => String(entry.requestId)),
            ...unknown.map((entry) => entry.reason),
          ];
        };
        const awaitDesk = (...expected: ReadonlyArray<string>) =>
          awaitAtom(registry, deskAtom, () => read().join() === expected.join());
        const enter = () => {
          const unmounts = [registry.mount(deskAtom), registry.mount(ordinary)];
          return () => unmounts.forEach((unmount) => unmount());
        };
        const awaitRetained = Effect.all([
          awaitAtom(registry, confirmed(ref), (next) => Option.isSome(next.data)),
          awaitAtom(registry, ordinary, (next) => Option.isSome(next.data)),
        ]);

        let leave = enter();
        let sub = yield* subs.take();
        sub.send(Story.Thread.snapshot(1, twoQuestions), synced);
        yield* awaitDesk("a", "b");
        leave();
        yield* Deferred.await(sub.closed);

        // A was answered while Desk was closed.
        leave = enter();
        sub = yield* subs.take();
        expect(sub.input).toMatchObject({ afterSequence: 1 });
        yield* awaitRetained;
        expect(read()).toEqual(["loading"]);
        expect(registry.get(ordinary).status).toBe("live");
        sub.send(answeredA);
        yield* awaitAtom(registry, ordinary, (next) => next.status === "synchronizing");
        expect(read()).toEqual(["loading"]);
        sub.send(synced);
        yield* awaitDesk("b");
        leave();
        yield* Deferred.await(sub.closed);

        // Nothing changed this time. The ordinary reader stays live and hears nothing.
        leave = enter();
        sub = yield* subs.take();
        yield* awaitRetained;
        expect(read()).toEqual(["loading"]);
        const heard: Array<EnvironmentThreadState> = [];
        const stop = registry.subscribe(ordinary, (next) => heard.push(next));
        sub.send(synced);
        yield* awaitDesk("b");
        expect(registry.get(ordinary).status).toBe("live");
        expect(heard).toEqual([]);
        stop();

        yield* Story.Client.reconnect(box).run(story);
        sub = yield* subs.take();
        expect(read()).toEqual(["loading"]);
        sub.send(synced);
        yield* awaitDesk("b");
        leave();
        yield* Deferred.await(sub.closed);

        // No completion marker: the ordinary thread stays live, and Desk claims nothing.
        leave = enter();
        yield* subs.take();
        yield* awaitRetained;
        expect(registry.get(ordinary).status).toBe("live");
        expect(read()).toEqual(["loading"]);
        leave();
      }),
    ),
  );
});
