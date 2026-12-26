import { expect, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskSchedule, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  type ScheduledTaskDepsOptions,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as ProcessRunner from "../processRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const projectId = ProjectId.make("project-shutdown");
const threadId = ThreadId.make("thread-shutdown");

type Send = ThreadManagementService.ThreadManagementService["Service"]["sendToThread"];

const at = (hour: number, minute = 0, day = 1) =>
  DateTime.makeZonedUnsafe(
    { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
    { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
  );
const setClock = (time: DateTime.DateTime) => TestClock.setTime(DateTime.toEpochMillis(time));
const isoOf = (time: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(time));

/** One server process: its services live until the returned scope closes. */
const startServer = (
  sql: SqlClient.SqlClient,
  send: (real: Send) => Send,
  options: ScheduledTaskDepsOptions = {},
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(
      Layer.fresh(
        makeScheduledTaskServiceLayer({
          ...options,
          sql,
          decorateThreadManagement: (real) => ({ ...real, sendToThread: send(real.sendToThread) }),
        }),
      ),
      scope,
    );
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const timers = Context.get(context, ScheduledTaskService.ScheduledTimers);
    return { context, stopTimers: timers.stop, stop: Scope.close(scope, Exit.void) };
  });

/** A task due at 09:00 on a thread, with the server started at 08:00 on the given `send`. */
const startWithTask = (
  schedule: ScheduledTaskSchedule,
  send: (real: Send) => Send,
  options: ScheduledTaskDepsOptions = {},
  overrides: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    yield* setClock(at(8));
    const sql = yield* SqlClient.SqlClient;
    const server = yield* startServer(sql, send, options);
    const task = yield* Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed-thread-shutdown"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: makeThread(threadId, now, {
              projectId,
              // A gate script needs a folder to run in.
              ...(overrides.gateScript === undefined ? {} : { worktreePath: "/repo" }),
            }),
          },
        ],
      });
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* service.upsert(
        yield* decodeUpsertInput({
          title: "Nightly notes",
          prompt: "Update the notes.",
          enabled: true,
          schedule,
          projectId,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          ...overrides,
        }),
      );
      return created.task;
    }).pipe(Effect.provide(server.context));
    return { sql, server, task };
  });

const readRow = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly status: string;
    readonly nextRunAt: string | null;
    readonly runCount: number;
  }>`
    SELECT last_run_status AS "status", next_run_at AS "nextRunAt", run_count AS "runCount"
    FROM scheduled_tasks
  `.pipe(Effect.map((rows) => rows[0]!));

/** Starts a second server on the same database and lets it poll. Returns how often it sent. */
const restart = (sql: SqlClient.SqlClient, options: ScheduledTaskDepsOptions = {}) =>
  Effect.gen(function* () {
    const sends = yield* Ref.make(0);
    yield* startServer(
      sql,
      (real) => (input) =>
        Ref.update(sends, (count) => count + 1).pipe(Effect.andThen(real(input))),
      options,
    );
    yield* TestClock.adjust("6 seconds");
    yield* TestClock.adjust("6 seconds");
    return yield* Ref.get(sends);
  });

/** Moves the clock past the 09:00 slot and one poll. */
const reachSlot = TestClock.adjust("1 hour").pipe(Effect.andThen(TestClock.adjust("6 seconds")));

const processRunOutput = (code: number): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const strictModel = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.1-terra",
  options: [],
};
const strictTask = { threadMode: "continue", modelRoute: { role: "report", strict: true } };

/** Options under which a strict route resolves to `strictModel` at once. */
const strictOptions = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const options: ScheduledTaskDepsOptions = {
    settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
    providerRegistry: {
      ...registry,
      getProviders: Effect.succeed([
        {
          driver: ProviderDriverKind.make("codex"),
          instanceId: strictModel.instanceId,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-07-01T00:00:00.000Z",
          models: [
            {
              slug: strictModel.model,
              name: "GPT 6.1 Terra",
              isCustom: false,
              capabilities: { optionDescriptors: [] },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ]),
    },
    childProcessSpawner: ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand") return Effect.die("Expected StandardCommand");
      const argument = (name: string) => command.args[command.args.indexOf(name) + 1];
      const reply = {
        action: "run",
        allow: true,
        ok: true,
        scheduled_task: argument("--scheduled-task"),
        run: argument("--run"),
        role: argument("--role"),
        target: {
          providerInstanceId: strictModel.instanceId,
          model: strictModel.model,
          options: strictModel.options,
        },
      };
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(77),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.die("unused"),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.die("unused"),
          stdin: null as never,
          stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(reply))),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => null as never,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  };
  return options;
}).pipe(Effect.provide(ProviderRegistry.layerEmpty));

const schedules: ReadonlyArray<readonly [string, ScheduledTaskSchedule]> = [
  ["once", { type: "once", runAt: isoOf(at(9)) }],
  ["interval", { type: "interval", everyMs: 3_600_000 }],
  ["fixed_time", { type: "fixed_time", timeOfDay: "09:00" }],
];

it.effect.each(schedules)(
  "runs a %s task again when shutdown cut it before the prompt was accepted",
  ([, schedule]) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const { sql, server } = yield* startWithTask(
        schedule,
        () => () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
      );
      yield* TestClock.adjust("1 hour");
      yield* TestClock.adjust("6 seconds");
      yield* Deferred.await(reached);
      yield* server.stop;
      expect(yield* readRow(sql)).toMatchObject({ status: "running", runCount: 0 });

      expect(yield* restart(sql)).toBe(1);
      expect(yield* readRow(sql)).toMatchObject({ status: "succeeded", runCount: 1 });
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(schedules)("never resends a %s prompt accepted before shutdown", ([, schedule]) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const { sql, server } = yield* startWithTask(
      schedule,
      (real) => (input) =>
        real(input).pipe(
          Effect.tap(() => Deferred.succeed(reached, undefined)),
          Effect.andThen(Effect.never),
        ),
    );
    yield* TestClock.adjust("1 hour");
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.await(reached);
    yield* server.stop;

    expect(yield* restart(sql)).toBe(0);
    expect((yield* readRow(sql)).status).not.toBe("running");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("runs a task again when its shutdown interrupt came with an error", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const { sql, server } = yield* startWithTask(
      { type: "interval", everyMs: 3_600_000 },
      () => () =>
        Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.die("cleanup failed")),
        ),
    );
    yield* TestClock.adjust("1 hour");
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.await(reached);
    yield* server.stop;

    expect(yield* readRow(sql)).toMatchObject({ status: "running", runCount: 0 });
    expect(yield* restart(sql)).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("releases a run interrupted while the server stays up", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const { sql } = yield* startWithTask(
      { type: "interval", everyMs: 3_600_000 },
      () => () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.interrupt)),
    );
    yield* TestClock.adjust("1 hour");
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.await(reached);
    yield* TestClock.adjust("6 seconds");

    expect(yield* readRow(sql)).toMatchObject({ status: "failed", runCount: 1 });
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("logs a missed fixed-time slot that a newer one replaces", () => {
  const skipped: Array<unknown> = [];
  const captureLogs = Logger.layer([
    Logger.make(({ message }) => {
      const [text, fields] = message as ReadonlyArray<unknown>;
      if (text === "Skipping schedule task run") skipped.push(fields);
    }),
  ]);
  return Effect.gen(function* () {
    const { sql, server } = yield* startWithTask(
      { type: "fixed_time", timeOfDay: "09:00" },
      (real) => real,
    );
    yield* server.stop;
    // Off across the first slot, back five minutes into the next day's.
    yield* setClock(at(9, 5, 2));

    expect(yield* restart(sql)).toBe(1);
    expect(skipped).toMatchObject([
      { reason: "missed", missedRunAt: isoOf(at(9)), rescheduledTo: isoOf(at(9, 0, 2)) },
    ]);
    expect((yield* readRow(sql)).nextRunAt).toBe(isoOf(at(9, 0, 3)));
  }).pipe(Effect.scoped, Effect.provide([SqlitePersistence.layerMemory, captureLogs]));
});

it.effect(
  "runs a strict timer again when the stop step cut it before the prompt was accepted",
  () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const options = yield* strictOptions;
      const { sql, server } = yield* startWithTask(
        { type: "once", runAt: isoOf(at(9)) },
        () => () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
        options,
        strictTask,
      );
      yield* reachSlot;
      yield* Deferred.await(reached);
      yield* server.stopTimers;
      yield* server.stop;
      expect(yield* readRow(sql)).toMatchObject({ status: "running", runCount: 0 });

      expect(yield* restart(sql, options)).toBe(1);
      expect(yield* readRow(sql)).toMatchObject({ status: "succeeded", runCount: 1 });
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["plain", "strict"] as const)(
  "stops waiting for a %s run that ignores the interrupt, and its late error records nothing",
  (kind) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const failSend = yield* Deferred.make<void>();
      const options = kind === "strict" ? yield* strictOptions : {};
      const { sql, server } = yield* startWithTask(
        { type: "once", runAt: isoOf(at(9)) },
        () => () =>
          Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(failSend)),
            Effect.andThen(Effect.die("session closed")),
            Effect.uninterruptible,
          ),
        options,
        kind === "strict" ? strictTask : {},
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(failSend, undefined));
      yield* reachSlot;
      yield* Deferred.await(reached);
      const stopping = yield* Effect.forkScoped(server.stopTimers);
      yield* TestClock.adjust("1900 millis");
      expect(stopping.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("100 millis");
      yield* Fiber.join(stopping);

      yield* Deferred.succeed(failSend, undefined);
      yield* server.stop;
      expect(yield* readRow(sql)).toMatchObject({ status: "running", runCount: 0 });
      expect(yield* restart(sql, options)).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("starts no timed run after the stop step", () =>
  Effect.gen(function* () {
    const sends = yield* Ref.make(0);
    const { sql, server } = yield* startWithTask(
      { type: "once", runAt: isoOf(at(9)) },
      (real) => (input) =>
        Ref.update(sends, (count) => count + 1).pipe(Effect.andThen(real(input))),
    );
    yield* server.stopTimers;
    yield* reachSlot;
    yield* server.stop;
    expect(yield* Ref.get(sends)).toBe(0);
    expect(yield* readRow(sql)).toMatchObject({ status: "never", nextRunAt: isoOf(at(9)) });

    expect(yield* restart(sql)).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["manual", "webhook"] as const)("the stop step leaves a %s run alone", (kind) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const sent = yield* Deferred.make<void>();
    const { sql, server, task } = yield* startWithTask(
      kind === "manual"
        ? { type: "interval", everyMs: 3_600_000 }
        : { type: "webhook", signature: null },
      (real) => (input) =>
        Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(real(input)),
          Effect.tap(() => Deferred.succeed(sent, undefined)),
        ),
    );
    const service = Context.get(server.context, ScheduledTaskService.ScheduledTaskService);
    const body = new TextEncoder().encode("{}");
    const run = yield* Effect.forkScoped(
      kind === "manual"
        ? service.runNow({ id: task.id }).pipe(Effect.asVoid)
        : service
            .triggerWebhook({
              hookId: task.id,
              token: task.webhook!.path.split("/").at(-1)!,
              method: "POST",
              path: `/api/hooks/${task.id}`,
              query: "",
              headers: { "content-type": "application/json" },
              body,
              bodyText: "{}",
            })
            .pipe(Effect.asVoid),
    );
    yield* Deferred.await(reached);
    yield* server.stopTimers;
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(sent);
    yield* Fiber.join(run);
    yield* service.findSettled(task.id);
    expect(yield* readRow(sql)).toMatchObject({ status: "succeeded", runCount: 1 });
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  ["error", Effect.die("send failed")],
  ["error beside an interrupt", Effect.interrupt.pipe(Effect.ensuring(Effect.die("cleanup")))],
] as const)("releases a run that ends with an %s while the server stays up", ([, failure]) =>
  Effect.gen(function* () {
    const { sql } = yield* startWithTask(
      { type: "interval", everyMs: 3_600_000 },
      () => () => failure,
    );
    yield* reachSlot;
    yield* TestClock.adjust("6 seconds");
    expect(yield* readRow(sql)).toMatchObject({ status: "failed", runCount: 1 });
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("logs a replaced slot once while its gate script runs over several polls", () => {
  const skipped: Array<unknown> = [];
  const captureLogs = Logger.layer([
    Logger.make(({ message }) => {
      const [text, fields] = message as ReadonlyArray<unknown>;
      if (text === "Skipping schedule task run") skipped.push(fields);
    }),
  ]);
  return Effect.gen(function* () {
    const gateStarted = yield* Deferred.make<void>();
    const gateDone = yield* Deferred.make<void>();
    const { sql, server } = yield* startWithTask(
      { type: "fixed_time", timeOfDay: "09:00" },
      (real) => real,
      {},
      { gateScript: "test -f ready" },
    );
    yield* server.stop;
    yield* setClock(at(9, 5, 2));

    const sent = yield* Deferred.make<void>();
    yield* startServer(
      sql,
      () => () => Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
      {
        processRunner: {
          run: () =>
            Deferred.succeed(gateStarted, undefined).pipe(
              Effect.andThen(Deferred.await(gateDone)),
              Effect.as(processRunOutput(0)),
            ),
        },
      },
    );
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.await(gateStarted);
    yield* TestClock.adjust("5 seconds").pipe(Effect.repeat({ times: 3 }));
    yield* Deferred.succeed(gateDone, undefined);
    yield* Deferred.await(sent);
    yield* TestClock.adjust("6 seconds");

    expect(skipped).toMatchObject([
      { reason: "missed", missedRunAt: isoOf(at(9)), rescheduledTo: isoOf(at(9, 0, 2)) },
    ]);
    expect((yield* readRow(sql)).nextRunAt).toBe(isoOf(at(9, 0, 3)));
  }).pipe(Effect.scoped, Effect.provide([SqlitePersistence.layerMemory, captureLogs]));
});
