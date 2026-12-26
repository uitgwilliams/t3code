import { expect, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
const startServer = (sql: SqlClient.SqlClient, send: (real: Send) => Send) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(
      Layer.fresh(
        makeScheduledTaskServiceLayer({
          sql,
          decorateThreadManagement: (real) => ({ ...real, sendToThread: send(real.sendToThread) }),
        }),
      ),
      scope,
    );
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    return { context, stop: Scope.close(scope, Exit.void) };
  });

/** A task due at 09:00 on a thread, with the server started at 08:00 on the given `send`. */
const startWithTask = (schedule: ScheduledTaskSchedule, send: (real: Send) => Send) =>
  Effect.gen(function* () {
    yield* setClock(at(8));
    const sql = yield* SqlClient.SqlClient;
    const server = yield* startServer(sql, send);
    yield* Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed-thread-shutdown"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: makeThread(threadId, now, { projectId }),
          },
        ],
      });
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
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
        }),
      );
    }).pipe(Effect.provide(server.context));
    return { sql, server };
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
const restart = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const sends = yield* Ref.make(0);
    yield* startServer(
      sql,
      (real) => (input) =>
        Ref.update(sends, (count) => count + 1).pipe(Effect.andThen(real(input))),
    );
    yield* TestClock.adjust("6 seconds");
    yield* TestClock.adjust("6 seconds");
    return yield* Ref.get(sends);
  });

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

it.effect("releases a run whose shutdown interrupt came with an error", () =>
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

    expect(yield* readRow(sql)).toMatchObject({ status: "failed", runCount: 1 });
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
