import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { OpenCodeRuntimeError } from "../OpenCodeRuntime.ts";
import * as OpenCode2Adapter from "./adapter.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";

const WORK = "/work/trial";
const SESSION = "ses_trial";
const BASE_URL = "http://opencode2.test";
const model = "opencode-go/deepseek-v4.1-flash";
const instanceId = ProviderInstanceId.make("opencode");
const trialSelection = {
  instanceId,
  model,
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" }],
};

/** Calls `onTask` as each scheduled fiber starts, before the fiber's first step. */
const schedulerBeforeEachTask = (onTask: () => void): Scheduler.Scheduler => {
  const base = new Scheduler.MixedScheduler();
  return {
    executionMode: base.executionMode,
    shouldYield: (fiber) => base.shouldYield(fiber),
    makeDispatcher: () => {
      const dispatcher = base.makeDispatcher();
      return {
        scheduleTask: (task, priority) =>
          dispatcher.scheduleTask(() => {
            onTask();
            task();
          }, priority),
        flush: () => dispatcher.flush(),
      };
    },
  };
};

const openAdapter = Effect.fn("openAdapter")(function* (options: {
  readonly trial: boolean;
  readonly checkAdmission?: Effect.Effect<void, OpenCodeRuntimeError>;
  readonly onRequest?: (request: string) => void;
}) {
  const requests: Array<string> = [];
  const located = (data: unknown) => ({ location: { directory: WORK }, data });
  const replies: Record<string, unknown> = {
    "GET /api/model": located([]),
    "GET /api/agent": located([
      {
        id: "build",
        name: "Build",
        request: { settings: {}, headers: {}, body: {} },
        mode: "primary",
        hidden: false,
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
    ]),
    "GET /api/command": located([{ name: "review" }]),
    "POST /api/session": {
      data: {
        id: SESSION,
        projectID: "global",
        title: "Trial",
        agent: "build",
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 1 },
        location: { directory: WORK },
      },
    },
    "GET /api/session/active": { data: {} },
    [`POST /api/session/${SESSION}/interrupt`]: { interrupted: false },
    [`GET /api/session/${SESSION}/message`]: { data: [], cursor: {} },
  };
  const opencode = yield* OpenCode2Client.make.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.sync(() => {
          const operation = `${request.method} ${url.pathname}`;
          requests.push(operation);
          options.onRequest?.(operation);
          const response =
            operation === "GET /api/event"
              ? new Response(
                  new ReadableStream({
                    start: (stream) =>
                      stream.enqueue(
                        new TextEncoder().encode(
                          `data: {"id":"evt_1","type":"server.connected","data":{}}\n\n`,
                        ),
                      ),
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                )
              : operation in replies
                ? Response.json(replies[operation])
                : new Response(null, { status: 204 });
          return HttpClientResponse.fromWeb(request, response);
        }),
      ),
    ),
  );
  const connection = {
    ...(yield* opencode.connect({ baseUrl: BASE_URL, password: "test" })),
    url: BASE_URL,
    version: "2.0.28",
    external: false,
    environment: {},
    processExit: Effect.never,
  };
  const server = OpenCode2Server.OpenCode2Server.of({
    withConnection: (use) => use(connection),
    forget: Effect.void,
    closeIdle: Effect.void,
    isRunning: Effect.succeed(true),
    connections: Stream.never,
  });
  const adapter = yield* OpenCode2Adapter.make(instanceId, (mode) =>
    Effect.succeed({
      server,
      sandbox: {
        mode,
        cwd: WORK,
        model,
        command: "",
        argv: [],
        checkInputs: () => Effect.void,
        writeBack: Effect.void,
      },
      checkAdmission: options.checkAdmission ?? Effect.void,
      enrolledProjects: [],
      allowGeneral: true,
    }),
  ).pipe(Effect.provideService(OpenCode2Server.OpenCode2Server, server));
  const openSession = AdapterHarness.open(adapter, {
    modelSelection: options.trial ? trialSelection : { instanceId, model },
    runtimePolicy: {
      cwd: WORK,
      ...(options.trial ? { runtimeMode: "full-access", openCodeTrialWorktree: WORK } : {}),
    },
  });
  const harness = yield* openSession;
  return {
    openSession,
    harness,
    thread: yield* harness.ensureThread(),
    commandsSent: () =>
      requests.filter((entry) => entry === `POST /api/session/${SESSION}/command`).length,
  };
});

const revoked = new OpenCodeRuntimeError({ operation: "trialSandbox", detail: "Trial revoked." });

it.effect("does not send a command whose trial is revoked before the sending fiber runs", () => {
  let admitted = true;
  let revokeOnNextTask = false;
  let turnNumber = 1;
  return Effect.gen(function* () {
    const { harness, openSession, thread, commandsSent } = yield* openAdapter({
      trial: true,
      checkAdmission: Effect.suspend(() => (admitted ? Effect.void : revoked)),
      onRequest: (request) => {
        revokeOnNextTask ||= turnNumber === 1 && request === `GET /api/session/${SESSION}/message`;
      },
    });

    yield* thread.startTurn("/review").pipe(Effect.exit);
    assert.isFalse(admitted);
    assert.strictEqual(commandsSent(), 0);
    assert.strictEqual((yield* harness.awaitEventOf("turn.terminal")).status, "failed");

    revokeOnNextTask = false;
    turnNumber = 2;
    admitted = true;
    // A trial session that ended a turn unfinished stays closed, so the next turn opens another.
    const next = yield* (yield* openSession).ensureThread();
    assert.strictEqual((yield* next.turn("/review")).terminal.status, "completed");
    assert.strictEqual(commandsSent(), 1);
    assert.lengthOf(harness.terminals(), 1);
  }).pipe(
    Effect.scoped,
    Effect.provide(AdapterHarness.testLayer()),
    Effect.provideService(
      Scheduler.Scheduler,
      schedulerBeforeEachTask(() => {
        if (revokeOnNextTask) admitted = false;
      }),
    ),
  );
});

it.effect("sends nothing when a command is interrupted during its admission check", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let historyRead = false;
    const { harness, thread, commandsSent } = yield* openAdapter({
      trial: true,
      checkAdmission: Effect.suspend(() =>
        historyRead
          ? Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      ),
      onRequest: (request) => {
        historyRead ||= request === `GET /api/session/${SESSION}/message`;
      },
    });

    const starting = yield* thread.startTurn("/review").pipe(Effect.forkScoped);
    yield* Deferred.await(checking);
    const running = yield* harness.awaitEventOf("provider_turn.updated");
    yield* harness.session.interruptTurn({
      providerThread: thread.currentProviderThread(),
      providerTurnId: running.providerTurn.id,
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(starting);

    assert.strictEqual(commandsSent(), 0);
    assert.strictEqual((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect.each([
  { kind: "an admitted trial's", trial: true },
  { kind: "an ordinary", trial: false },
])("runs $kind command", ({ trial }) =>
  Effect.gen(function* () {
    const { thread, commandsSent } = yield* openAdapter({ trial });
    const { terminal } = yield* thread.turn("/review");
    assert.strictEqual(commandsSent(), 1);
    assert.strictEqual(terminal.status, "completed");
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);
