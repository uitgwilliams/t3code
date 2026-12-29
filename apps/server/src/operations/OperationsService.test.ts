import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OperationsStreamEvent,
  OperationsSummary,
  OperationsViewResult,
} from "@t3tools/contracts/operations/m1";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Sources from "./OperationsSources.ts";
import { decodeBoard } from "./uitLeadSource.ts";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OperationsRefreshHub from "./OperationsRefreshHub.ts";
import * as Operations from "./OperationsService.ts";
import { capabilities } from "./capabilities.ts";
import { blockerPosition } from "./projections/blockersProjection.ts";
import {
  comparePosition,
  fitViewRows,
  rowPosition,
  viewPage,
  viewRequestHash,
} from "./viewBudget.ts";

const encodeSummary = Schema.encodeSync(OperationsSummary);
const encodeView = Schema.encodeSync(OperationsViewResult);
const encodeStreamEvent = Schema.encodeSync(OperationsStreamEvent);

const environmentId = EnvironmentId.make("test-env");
const fixture = (
  host = Sources.layerDisabled,
  hub = OperationsRefreshHub.layerWithEvents(Stream.never),
) =>
  Operations.layer.pipe(
    Layer.provide(hub),
    Layer.provide(host),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.die("Operations reads only environment identity"),
      }),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
  );

const setup = Effect.fn("OperationsService.test.setup")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE projection_projects`;
  yield* sql`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY, title TEXT NOT NULL, lead_thread_id TEXT,
      deleted_at TEXT, archived_at TEXT, scripts_json TEXT
    )
  `;
  return sql;
});

it.effect("serves bounded UTF-8 Overview and summary pages and one hello", () =>
  Effect.gen(function* () {
    const sql = yield* setup();
    const title = "\u0001".repeat(159) + "😀";
    yield* sql`
      WITH RECURSIVE numbers(i) AS (
        SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i < 55
      )
      INSERT INTO projection_projects(project_id, title, lead_thread_id)
      SELECT printf('id-%03d', i), ${title}, 'lead-01' FROM numbers
    `;
    yield* sql`UPDATE projection_projects SET archived_at = 'old' WHERE project_id = 'id-001'`;
    yield* sql`UPDATE projection_projects SET deleted_at = 'old' WHERE project_id = 'id-002'`;

    const operations = yield* Operations.OperationsService;
    expect(capabilities.views).toEqual(["overview", "kanban", "workers", "blockers"]);
    expect(capabilities.feed).toBe(true);
    expect(yield* operations.subscribeFeed().pipe(Stream.take(1), Stream.runCollect)).toMatchObject(
      [{ _tag: "failed", reason: "not_available" }],
    );
    const summary = yield* operations.getSummary({});
    const view = yield* operations.getView({ view: "overview" });
    const hello = yield* operations.subscribe({}).pipe(Stream.runCollect);
    expect(summary.truncated).toBe(true);
    expect(summary.projects[0]).toMatchObject({ projectId: "id-003", leadThreadId: "lead-01" });
    expect(summary.projects.length).toBeLessThan(50);
    expect(summary.rollup.projectCount).toBeNull();
    expect(view).toMatchObject({ _tag: "overview", projects: summary.projects });
    expect(hello).toMatchObject([{ _tag: "hello", revision: 0, viewCounts: { overview: null } }]);
    expect(Buffer.byteLength(JSON.stringify(encodeSummary(summary)))).toBeLessThan(32 * 1024);
    expect(Buffer.byteLength(JSON.stringify(encodeView(view)))).toBeLessThan(96 * 1024);
    expect(
      Buffer.byteLength(JSON.stringify(hello.map((event) => encodeStreamEvent(event)))),
    ).toBeLessThan(16 * 1024);

    const scoped = yield* operations.getSummary({ projectId: ProjectId.make("id-004") });
    expect(scoped.projects.map((project) => project.projectId)).toEqual(["id-004"]);
    expect(scoped.rollup.projectCount).toBe(1);
    yield* sql`UPDATE projection_projects SET title = 'Short'`;
    expect((yield* operations.getSummary({})).projects).toHaveLength(50);
    yield* sql`
      WITH RECURSIVE numbers(i) AS (
        SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i < 201
      )
      INSERT INTO projection_projects(project_id, title, archived_at)
      SELECT printf('archived-%03d', i), 'Archived', 'old' FROM numbers
    `;
    expect(yield* operations.getSummary({})).toMatchObject({
      projects: [],
      truncated: true,
      rollup: { projectCount: null },
    });
    expect(
      (yield* operations.getSummary({ projectId: ProjectId.make("id-004") })).rollup.projectCount,
    ).toBe(1);

    for (const view of ["pipeline", "decisions", "efficiency", "timeline"] as const) {
      expect(yield* operations.getView({ view })).toMatchObject({
        _tag: "unavailable",
        view,
        reason: "not_implemented",
      });
    }
  }).pipe(Effect.provide(fixture())),
);

it.effect("shares four views after an update and expires an unconfigured host read", () => {
  let loads = 0;
  let hints = 0;
  const hub = Layer.effect(
    OperationsRefreshHub.OperationsRefreshHub,
    Effect.map(OperationsRefreshHub.OperationsRefreshHub, (service) => ({
      ...service,
      observeTimerHint: (hint: Parameters<typeof service.observeTimerHint>[0]) =>
        Effect.sync(() => void hints++).pipe(Effect.andThen(service.observeTimerHint(hint))),
    })),
  ).pipe(Layer.provide(OperationsRefreshHub.layerWithEvents(Stream.never)));
  const tracer = Tracer.make({
    span: (options) => {
      if (options.name === "OperationsLoader.load") loads++;
      return new Tracer.NativeSpan(options);
    },
  });
  return Effect.gen(function* () {
    yield* setup();
    const operations = yield* Operations.OperationsService;
    const subScope = yield* Scope.make();
    const first = yield* operations
      .subscribe({ updates: true })
      .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
    yield* Queue.take(first);
    const second = yield* operations
      .subscribe({ updates: true })
      .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
    yield* Queue.take(second);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Queue.take(first)).toMatchObject({ _tag: "update" });
    expect(yield* Queue.take(second)).toMatchObject({ _tag: "update" });

    loads = 0;
    hints = 0;
    for (let viewer = 0; viewer < 2; viewer++) {
      for (const view of capabilities.views) {
        expect(yield* operations.getView({ view })).toMatchObject({ _tag: view });
      }
    }
    expect(loads).toBe(1);
    expect(hints).toBe(8);
    yield* TestClock.adjust("10 seconds");
    yield* operations.getSummary({});
    expect(loads).toBe(2);
    yield* Scope.close(subScope, Exit.void);
    yield* operations.getSummary({});
    yield* operations.getSummary({});
    expect(loads).toBe(4);
  }).pipe(Effect.provide(fixture(Sources.layerDisabled, hub)), Effect.withTracer(tracer));
});

it.effect("drops finished Workers after two hours for a viewer on another window", () => {
  let hub: OperationsRefreshHub.OperationsRefreshHub["Service"];
  const workerHub = Layer.effect(
    OperationsRefreshHub.OperationsRefreshHub,
    Effect.tap(OperationsRefreshHub.OperationsRefreshHub, (service) =>
      Effect.sync(() => {
        hub = service;
      }),
    ),
  ).pipe(Layer.provide(OperationsRefreshHub.layerWithEvents(Stream.never)));
  return Effect.gen(function* () {
    const sql = yield* setup();
    const last = "2026-12-19T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(last) + 2 * 60 * 60 * 1_000 - 3_000);
    const operations = yield* Operations.OperationsService;
    const frames = yield* operations
      .subscribe({ updates: true, window: "7d" })
      .pipe(Stream.toQueue({ capacity: "unbounded" }));
    yield* Queue.take(frames);
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(frames);
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('worker', 'project', 'Worker', 'codex', 'local', 'default', ${last}, ${last}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('run', 'worker', 1, 'codex', 'completed', ${last}, ${last}, '{}')`;
    yield* operations.getView({ view: "workers", window: "24h" });
    yield* hub.observeTimerHint({
      focus: undefined,
      window: "24h",
      expiry: null,
      drop: null,
      workersDrop: Date.parse(last) + 2 * 60 * 60 * 1_000 + 5_001,
    });
    yield* TestClock.adjust("1 second");
    expect(yield* operations.getView({ view: "workers", window: "24h" })).toMatchObject({
      totalCount: 1,
    });
    yield* TestClock.adjust("1 millis");
    expect(Queue.sizeUnsafe(frames)).toBe(1);
    yield* TestClock.adjust("4 seconds");
    expect(Queue.sizeUnsafe(frames)).toBe(1);
    expect(yield* operations.getView({ view: "workers", window: "24h" })).toMatchObject({
      totalCount: 0,
    });
  }).pipe(Effect.scoped, Effect.provide(fixture(Sources.layerDisabled, workerHub)));
});

it.effect.each(["window", "Workers"] as const)(
  "expires a read at its own %s boundary with a different focused subscriber",
  (kind) =>
    Effect.gen(function* () {
      const sql = yield* setup();
      const completed = "2026-12-19T12:00:00.000Z";
      const age = kind === "window" ? 86_400_000 : 2 * 60 * 60 * 1_000;
      yield* TestClock.setTime(Date.parse(completed) + age - 5_000);
      yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('done', 'outside', 'Done', 'codex', 'local', 'default', ${completed}, ${completed},
        ${JSON.stringify({ settledOverride: "settled", settledAt: completed })})`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('done', 'done', 1, 'codex', 'completed', ${completed}, ${completed}, '{}')`;
      const operations = yield* Operations.OperationsService;
      const frames = yield* operations
        .subscribe({ projectId: ProjectId.make("other"), updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }));
      yield* Queue.take(frames);
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(frames);
      const count =
        kind === "window"
          ? operations
              .getSummary({})
              .pipe(Effect.map(({ rollup }) => rollup.progress?.doneInWindow))
          : operations
              .getView({ view: "workers" })
              .pipe(Effect.map((view) => (view._tag === "workers" ? view.totalCount : null)));
      expect(yield* count).toBe(1);
      yield* TestClock.adjust("3001 millis");
      expect(Queue.sizeUnsafe(frames)).toBe(0);
      expect(yield* count).toBe(0);
      expect((yield* operations.getSummary({ window: "7d" })).rollup.progress?.doneInWindow).toBe(
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(fixture())),
);

it.effect("keeps secret text out of success, SQL failure, logs and stream output", () => {
  const logs: string[] = [];
  const spans: Tracer.NativeSpan[] = [];
  let recording = false;
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      if (recording) spans.push(span);
      return span;
    },
  });
  return Effect.gen(function* () {
    const sql = yield* setup();
    const sentinels = {
      request: "SENTINEL_SECRET_LABEL SENTINEL_SECRET_FIELD",
      card: "SENTINEL_DESK_ENVELOPE SENTINEL_GRAHAM_REASON",
      prompt: "SENTINEL_PROMPT SENTINEL_BOARD_NOTE",
      credential: "SENTINEL_CREDENTIAL_FINGERPRINT SENTINEL_WEBHOOK_TOKEN",
      error: "SENTINEL_STDERR_SECRET",
    };
    yield* sql`INSERT INTO projection_projects VALUES ('project', 'Safe', NULL, NULL, NULL, ${JSON.stringify(sentinels)})`;
    const operations = yield* Operations.OperationsService;
    const now = "1970-01-01T00:00:00.000Z";
    const payload = JSON.stringify({ branch: "safe", worktreePath: "SENTINEL_PATH" });
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('thread', 'project', 'Safe', 'codex', 'local', 'default', ${now}, ${now}, ${payload})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('link', 'thread', NULL, 1, 'link_request', 'waiting', ${now},
        ${JSON.stringify({ label: sentinels.request, url: "https://SENTINEL_NON_PR_URL", question: sentinels.card, answers: sentinels.prompt })})
    `;
    recording = true;
    const summary = yield* operations.getSummary({});
    const views = yield* Effect.forEach(capabilities.views, (view) => operations.getView({ view }));
    expect(views.map((view) => view._tag)).toEqual(capabilities.views);
    views.forEach((view) => encodeView(view));
    const hello = yield* operations.subscribe({}).pipe(Stream.runCollect);

    recording = false;
    yield* sql`ALTER TABLE orchestration_v2_projection_threads RENAME TO saved_threads`;
    yield* sql`CREATE VIEW orchestration_v2_projection_threads AS SELECT * FROM SENTINEL_SQL_CAUSE`;
    const frames = yield* operations
      .subscribe({ updates: true })
      .pipe(Stream.toQueue({ capacity: "unbounded" }));
    yield* Queue.take(frames);
    recording = true;
    const failedSummary = yield* operations.getSummary({});
    const errors = yield* Effect.forEach(capabilities.views, (view) =>
      operations.getView({ view }),
    );
    expect(summary).toMatchObject({
      projects: [{ shortName: "Safe", openDecisionCount: 1 }],
      rollup: { openDecisionCount: 1 },
    });
    expect(summary.fieldCoverage.rolesAndMembers).toBe("not_covered");
    expect(failedSummary).toMatchObject({
      rollup: { projectCount: 1, progress: null },
      fieldCoverage: { progress: "unavailable" },
    });
    errors.forEach((error) =>
      expect(error).toMatchObject({ _tag: "unavailable", reason: "source_unavailable" }),
    );
    const failedHello = yield* operations.subscribe({}).pipe(Stream.runCollect);
    yield* sql`DROP VIEW orchestration_v2_projection_threads`;
    yield* sql`ALTER TABLE saved_threads RENAME TO orchestration_v2_projection_threads`;
    expect((yield* operations.getSummary({})).rollup.openDecisionCount).toBe(1);
    expect(
      JSON.stringify({
        summary,
        views,
        hello,
        failedSummary,
        errors,
        failedHello,
        logs,
        attributes: spans.map((span) => [...span.attributes]),
      }),
    ).not.toMatch(/SENTINEL_/);
  }).pipe(
    Effect.withTracer(tracer),
    Effect.provide(
      Layer.merge(
        fixture(),
        Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))]),
      ),
    ),
  );
});

const owner = ProjectId.make("owner");
const member = ProjectId.make("member");

it.effect("joins owned threads, cross-project claim PRs, board health and relay coverage", () => {
  const now = "2026-12-19T20:00:00.000Z";
  const decoded = decodeBoard(
    JSON.stringify({
      projectId: owner,
      active: true,
      scheduleHolderMissing: false,
      leadDisagreement: { registry: "SENTINEL_REGISTRY", projection: "SENTINEL_PROJECTION" },
      rotateLead: { rotate: false },
      stale: [],
      tasks: {
        pick: {
          id: "task",
          pickId: "pick",
          status: "running",
          repo: "owner/repo",
          branch: "feature",
          model: null,
          effort: null,
          workerThreadId: "member-thread",
          runId: null,
          pr: 12,
          createdAt: now,
          updatedAt: now,
        },
        malformed: {},
      },
    }),
    environmentId,
    owner,
  )!;
  if (!decoded.active) throw new Error("Fixture board should be active");
  let board = decoded;
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  let boardAvailable = true;
  const unavailable = {
    kind: "unavailable",
    code: "nonzero_exit",
    lastSuccessAt: null,
    lastAttemptAt: now,
    consecutiveFailures: 1,
  } as const;
  const boardObservation = () => {
    if (!boardAvailable) return unavailable;
    if (observation.board !== board) observation = { ...observation, board };
    return observation;
  };
  let observation = {
    kind: "current" as const,
    board,
    lastSuccessAt: now,
    lastAttemptAt: now,
    consecutiveFailures: 0,
  };
  const ownerRow = { projectId: owner, shortName: "Coordinating project" };
  const host = Layer.succeed(Sources.OperationsSources, {
    projects: () =>
      Effect.succeed({
        kind: "registered",
        projects: new Map([[owner, ownerRow]]),
        members: new Map([[member, ownerRow]]),
      }),
    observeBoard: () => Effect.sync(boardObservation),
    peekBoard: boardObservation,
    readBoard: () => Effect.die("The Operations service must not wait on a board read"),
  });
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const sql = yield* setup();
    yield* sql`INSERT INTO projection_projects VALUES
      ('owner', 'Owner', 'owner-lead', NULL, NULL, NULL), ('member', 'Member', NULL, NULL, NULL, NULL),
      ('outside', 'Outside', NULL, NULL, NULL, NULL)`;
    const link = {
      host: "github.com",
      repository: "owner/repo",
      number: 12,
      url: "https://github.com/owner/repo/pull/12",
      source: "manual",
      snapshot: {
        state: "open",
        title: "PR",
        isDraft: false,
        checksState: "failing",
        syncedAt: now,
      },
    };
    const past = "2026-12-16T20:00:00.000Z";
    for (const [id, project, updated, payload] of [
      [
        "member-thread",
        member,
        now,
        {
          pullRequests: [
            { ...link, snapshot: { ...link.snapshot, syncedAt: past, checksState: "passing" } },
          ],
        },
      ],
      ["settled", member, past, { settledOverride: "settled", settledAt: past }],
      [
        "outside-thread",
        "outside",
        now,
        { pullRequests: [link, { ...link, number: 13, snapshot: null }] },
      ],
    ] as const) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${id}, ${project}, ${id}, 'codex', 'local', 'default', ${past}, ${updated}, ${JSON.stringify(payload)})`;
    }
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('finished', 'settled', 1, 'codex', 'completed', ${past}, ${past}, '{}'),
        ('member-run', 'member-thread', 1, 'codex', 'completed', ${now}, ${now}, '{}')`;
    const operations = yield* Operations.OperationsService;
    const input = { projectId: owner, window: "7d" } as const;
    const subScope = yield* Scope.make();
    const frame = yield* operations
      .subscribe({ ...input, updates: true })
      .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
    yield* Queue.take(frame);
    const readCount = () => spans.filter(({ name }) => name === "OperationsLoader.load").length;
    const beforeAlias = readCount();
    const alias = yield* operations.getSummary({ ...input, projectId: member });
    expect(alias.projects.map(({ projectId }) => projectId)).toEqual([owner]);
    expect(readCount()).toBe(beforeAlias);
    board = { ...board, scheduleHolderMissing: true };
    yield* operations.getSummary(input);
    expect(readCount()).toBe(beforeAlias + 1);
    board = decoded;
    yield* operations.getSummary(input);
    boardAvailable = false;
    yield* operations.getSummary(input);
    const beforeUncovered = readCount();
    yield* operations.getSummary(input);
    expect(readCount()).toBe(beforeUncovered + 1);
    boardAvailable = true;

    yield* Scope.close(subScope, Exit.void);

    const kanban = yield* operations.getView({ ...input, view: "kanban" });
    const workers = yield* operations.getView({ ...input, view: "workers" });
    const blockers = yield* operations.getView({ ...input, view: "blockers" });
    const overview = yield* operations.getView({ ...input, view: "overview" });
    const summary = yield* operations.getSummary(input);
    expect(kanban).toMatchObject({
      _tag: "kanban",
      columns: {
        blocked: {
          totalCount: 1,
          items: [
            { memberProjectId: member, projectId: owner, blockerCode: "linked_pr_checks_failed" },
          ],
        },
        completed: { totalCount: 1, items: [{ memberProjectId: member }] },
      },
    });
    for (const view of [kanban, workers, blockers, overview]) encodeView(view);
    expect(workers).toMatchObject({
      _tag: "workers",
      totalCount: 1,
      items: [{ threadId: ThreadId.make("member-thread"), projectId: owner }],
    });
    expect(blockers).toMatchObject({
      _tag: "blockers",
      totalCount: 2,
      items: [{ kind: "linked_pr_checks_failed" }, { kind: "lead_health" }],
    });
    if (blockers._tag !== "blockers") throw new Error("expected Blockers");
    const health = blockers.items.find(({ kind }) => kind === "lead_health")!;
    const later = { ...health, id: "lead_health:z", observedAt: "2027-01-01T00:00:00.000Z" };
    expect(comparePosition(blockerPosition(health), blockerPosition(later))).toBeLessThan(0);
    expect(blockerPosition(health)).toEqual(
      blockerPosition({ ...health, observedAt: later.observedAt }),
    );
    const blockerInput = { ...input, view: "blockers" } as const;
    const legacyCursor = Buffer.from(
      JSON.stringify({
        v: 1,
        requestHash: viewRequestHash(environmentId, blockerInput),
        list: "blockers",
        position: rowPosition(health.observedAt, health.id, 1),
      }),
    ).toString("base64url");
    expect(yield* operations.getView({ ...blockerInput, cursor: legacyCursor })).toMatchObject({
      _tag: "cursorMismatch",
    });
    expect(overview).toEqual({ _tag: "overview", ...summary });
    expect(summary).toMatchObject({
      projects: [
        {
          projectId: owner,
          memberProjectIds: [member],
          leadThreadId: "owner-lead",
          leadStatus: "active",
          leadDisagreement: null,
          linkedOpenPrCount: 1,
          linkedPrChecksSummary: { failing: 1 },
          openDecisionCount: 0,
          deliveryIssueCount: 0,
          progress: { blocked: 1, doneInWindow: 1 },
        },
      ],
      rollup: {
        linkedOpenPrCount: 1,
        linkedPrChecksSummary: { failing: 1 },
        progress: { blocked: 1, doneInWindow: 1 },
      },
      fieldCoverage: { leadHealth: "partial", progress: "partial", rolesAndMembers: "covered" },
    });
    expect(
      JSON.stringify({
        blockers,
        overview,
        attributes: spans.map((span) => [...span.attributes]),
      }),
    ).not.toMatch(/SENTINEL_/);
    expect((yield* operations.getSummary({ projectId: owner })).rollup.progress?.doneInWindow).toBe(
      0,
    );
    const all = yield* operations.getSummary({});
    expect(all.projects.map((project) => project.projectId)).toEqual(["outside", owner]);
    expect(all.rollup.linkedOpenPrCount).toBeNull();
    expect(all.fieldCoverage.linkedPrs).toBe("partial");

    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = ${JSON.stringify({ pullRequests: [link] })} WHERE thread_id = 'outside-thread'`;
    expect((yield* operations.getSummary({})).rollup.linkedOpenPrCount).toBe(1);
    board = { ...decoded, coverage: "covered" };
    expect((yield* operations.getSummary(input)).fieldCoverage.progress).toBe("covered");
    const unresolved = {
      ...board.claims[0]!,
      pr: 999,
      pickId: "unresolved",
      taskId: "unresolved",
      workerThreadId: null,
      status: "done" as const,
    };
    board = { ...board, claims: [...board.claims, unresolved] };
    const pending = yield* operations.getView({ ...input, view: "kanban" });
    expect(pending).toMatchObject({
      _tag: "kanban",
      columns: { pending: { items: [{ pendingReason: "unknown_source_state" }] } },
    });
    encodeView(pending);
    board = {
      ...decoded,
      coverage: "covered",
      claims: [...decoded.claims, { ...unresolved, createdAt: past, updatedAt: past }],
    };
    expect(yield* operations.getSummary({ projectId: owner })).toMatchObject({
      fieldCoverage: { progress: "partial", leadHealth: "covered", decisions: "covered" },
    });
    board = {
      ...decoded,
      coverage: "covered",
      claims: [
        ...decoded.claims,
        {
          ...unresolved,
          repo: "invalid",
          pickId: "unknown-pr",
          taskId: "unknown-pr",
        },
      ],
    };
    for (const projectId of [owner, undefined]) {
      const missing = yield* operations.getSummary(projectId === undefined ? {} : { projectId });
      expect(missing.rollup).toMatchObject({
        linkedOpenPrCount: null,
        linkedPrChecksSummary: null,
      });
      expect(missing.projects.find((row) => row.projectId === owner)?.linkedOpenPrCount).toBeNull();
    }
    board = {
      ...decoded,
      coverage: "covered",
      claims: [...decoded.claims, { ...unresolved, pr: null }],
    };
    expect((yield* operations.getSummary(input)).rollup.linkedOpenPrCount).toBe(1);
    yield* sql`DROP TABLE g3_desk_card_relays`;
    expect(yield* operations.getSummary(input)).toMatchObject({
      rollup: { openDecisionCount: null, deliveryIssueCount: null, linkedOpenPrCount: 1 },
      fieldCoverage: { decisions: "partial", progress: "partial" },
      sources: expect.arrayContaining([
        expect.objectContaining({ sourceId: "t3_projections", coverage: "partial" }),
      ]),
    });
    for (const view of ["kanban", "workers", "blockers"] as const) {
      const incomplete = yield* operations.getView({ ...input, view });
      expect(incomplete._tag).toBe(view);
      if (incomplete._tag === "kanban") expect(incomplete.columns.blocked.totalCount).toBeNull();
      if (incomplete._tag === "blockers") expect(incomplete.totalCount).toBeNull();
      if (incomplete._tag === "workers") expect(incomplete.totalCount).toBe(1);
    }
  }).pipe(Effect.withTracer(tracer), Effect.provide(fixture(host)));
});

it.effect("keeps ordered Kanban columns and real totals under a multibyte view budget", () => {
  let registryReads = 0;
  const host = Layer.effect(
    Sources.OperationsSources,
    Effect.map(Sources.OperationsSources, (source) => ({
      ...source,
      projects: () => Effect.sync(() => registryReads++).pipe(Effect.andThen(source.projects())),
    })),
  ).pipe(Layer.provide(Sources.layerDisabled));
  return Effect.gen(function* () {
    const sql = yield* setup();
    const stamp = "1970-01-01T00:00:00.000Z";
    const title = "\u0001".repeat(158) + "界😀";
    for (const [status, branch] of [
      ["queued", "😀".repeat(30_000)],
      ["running", "界".repeat(1_000)],
      ["failed", "界".repeat(1_000)],
    ] as const) {
      yield* sql`
        WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i < ${status === "failed" ? 130 : 28})
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        SELECT printf('%s-%02d', ${status}, i), 'project', ${title}, 'codex', 'local', 'default',
          ${stamp}, ${stamp}, CASE
            WHEN i = 2 AND ${status} = 'running' THEN ${JSON.stringify({ branch: "a" + "😀".repeat(30_000) })}
            WHEN i = 2 AND ${status} = 'queued' THEN ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "owner/repo",
                  number: 1,
                  source: "manual",
                  url: "https://github.com/owner/repo/pull/1?" + "x".repeat(120_000),
                  snapshot: { state: "open", isDraft: false, syncedAt: stamp, title: "PR" },
                },
              ],
            })}
            WHEN i = 1 THEN ${JSON.stringify({ branch })}
            ELSE ${JSON.stringify({ branch: "界".repeat(1_000) })} END FROM numbers
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        SELECT 'run-' || thread_id, thread_id, 1, 'codex', ${status}, ${stamp}, '{}'
        FROM orchestration_v2_projection_threads WHERE thread_id LIKE ${status + "-%"}
      `;
    }
    const operations = yield* Operations.OperationsService;
    const view = yield* operations.getView({ view: "kanban" });
    expect(view._tag).toBe("kanban");
    if (view._tag !== "kanban") return;
    for (const [column, id] of [
      ["pending", "queued"],
      ["running", "running"],
      ["blocked", "failed"],
    ] as const) {
      const page = view.columns[column];
      expect(page).toMatchObject({
        totalCount: id === "failed" ? 130 : 28,
        truncated: true,
        nextCursor: expect.any(String),
      });
      expect(page.items.map((item) => item.threadRef?.threadId)).toEqual(
        Array.from(
          { length: page.items.length },
          (_, i) => `${id}-${String(i + (id === "queued" && i > 0 ? 2 : 1)).padStart(2, "0")}`,
        ),
      );
      expect(page.items.length).toBeGreaterThan(0);
      expect(
        page.items.every(
          (item) => item.title.isWellFormed() && (item.branch?.isWellFormed() ?? true),
        ),
      ).toBe(true);
    }
    expect(view.columns.pending.items[1]?.threadRef?.threadId).toBe("queued-03");
    expect(view.columns.running.items[2]?.threadRef?.threadId).toBe("running-03");
    const page = viewPage<{ title: string }>(2);
    fitViewRows(
      { page, filler: "x".repeat(96 * 1024 - 2048) },
      [
        {
          page,
          candidates: [{ title: "界".repeat(500) }, { title: "Small" }],
          list: "workers",
          position: (row) => rowPosition(stamp, row.title),
        },
      ],
      "hash",
    );
    expect(page).toMatchObject({ items: [], totalCount: 2, truncated: true });
    expect(Buffer.byteLength(JSON.stringify(encodeView(view)))).toBeLessThan(96 * 1024);
    yield* sql`UPDATE orchestration_v2_projection_runs
      SET requested_at = '1970-01-01T00:00:01.000Z' WHERE run_id = 'run-queued-28'`;
    for (const viewId of ["workers", "blockers"] as const) {
      const output = yield* operations.getView({ view: viewId });
      expect(output).toMatchObject({
        _tag: viewId,
        truncated: true,
        nextCursor: expect.any(String),
      });
      if (output._tag === "workers" || output._tag === "blockers") {
        expect(output.items.every((row) => row.title.isWellFormed())).toBe(true);
      }
      expect(Buffer.byteLength(JSON.stringify(encodeView(output)))).toBeLessThan(96 * 1024);
      if (output._tag !== "workers" && output._tag !== "blockers") throw new Error("expected list");
      const ids = [];
      let current = output;
      for (let i = 0; i < 30; i++) {
        ids.push(
          ...current.items.map((row) =>
            "threadId" in row
              ? row.threadId
              : row.target.kind === "thread"
                ? row.target.threadId
                : row.id,
          ),
        );
        if (current.nextCursor === null) break;
        const next = yield* operations.getView({ view: viewId, cursor: current.nextCursor });
        if (next._tag !== "workers" && next._tag !== "blockers") throw new Error("expected list");
        expect(next._tag).toBe(viewId);
        expect(Buffer.byteLength(JSON.stringify(encodeView(next)))).toBeLessThan(96 * 1024);
        current = next;
      }
      const expected = (id: string, length: number) =>
        Array.from({ length }, (_, i) => `${id}-${String(i + 1).padStart(2, "0")}`);
      expect(current.nextCursor).toBeNull();
      const expectedIds = [
        ...expected("failed", 130),
        ...(viewId === "workers" ? [...expected("queued", 27), ...expected("running", 28)] : []),
      ].sort();
      if (viewId === "workers") expectedIds.unshift("queued-28");
      expect(ids).toEqual(expectedIds);
    }

    yield* sql`UPDATE orchestration_v2_projection_threads SET title = thread_id, payload_json = json_remove(payload_json, '$.branch')`;
    const first = yield* operations.getView({ view: "kanban" });
    if (first._tag !== "kanban") throw new Error("expected Kanban");
    const pending = first.columns.pending;
    expect(pending.items).toHaveLength(25);
    expect(pending.items.at(-1)?.threadRef?.threadId).toBe("queued-26");
    const cursor = pending.nextCursor!;
    const token = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    expect(token).toMatchObject({
      v: 1,
      list: "pending",
      requestHash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(JSON.stringify(token)).not.toContain(title);
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'queued-26'`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET updated_at = '1970-01-01T00:01:00.000Z' WHERE thread_id = 'queued-27'`;
    const next = yield* operations.getView({ view: "kanban", cursor, window: "24h" });
    expect(encodeView(next)).toMatchObject({
      _tag: "kanbanColumn",
      column: "pending",
      nextCursor: null,
      items: [{ threadRef: { threadId: "queued-28" } }],
    });

    const readsBeforeBadCursors = registryReads;
    for (const input of [
      { view: "kanban", cursor: "broken" },
      {
        view: "kanban",
        cursor: Buffer.from(JSON.stringify({ ...token, v: 2 })).toString("base64url"),
      },
      {
        view: "kanban",
        cursor: Buffer.from(JSON.stringify({ ...token, list: "workers" })).toString("base64url"),
      },
      { view: "kanban", cursor, window: "7d" },
      { view: "kanban", cursor, projectId: ProjectId.make("project") },
      { view: "workers", cursor },
    ] as const) {
      expect(encodeView(yield* operations.getView(input))).toMatchObject({
        _tag: "cursorMismatch",
        view: input.view,
      });
    }
    expect(registryReads).toBe(readsBeforeBadCursors);
  }).pipe(Effect.provide(fixture(host)));
});

it.effect("focused views match unfiltered work across board and thread owners", () => {
  const now = "1970-01-01T00:00:00.000Z";
  const outside = ProjectId.make("outside");
  const solo = ProjectId.make("solo");
  const ownerRow = { projectId: owner, shortName: null };
  const boards = new Map([
    [
      owner,
      decodeBoard(
        JSON.stringify({
          projectId: owner,
          active: true,
          stale: [],
          leadDisagreement: null,
          scheduleHolderMissing: false,
          rotateLead: { rotate: false },
          tasks: Object.fromEntries(
            ["failed", "running", "solo", "owner-bound"].map((id) => [
              id,
              {
                id,
                pickId: id,
                status: id === "running" ? "done" : "running",
                workerThreadId: id,
                runId: null,
                repo: "owner/repo",
                pr: null,
                model: null,
                effort: null,
                branch: "work",
                createdAt: now,
                updatedAt: now,
              },
            ]),
          ),
        }),
        environmentId,
        owner,
      )!,
    ],
    [outside, { active: false } as const],
  ]);
  const observed = new Map<ProjectId, boolean>();
  const host = Layer.succeed(Sources.OperationsSources, {
    projects: () =>
      Effect.succeed({
        kind: "registered",
        projects: new Map([
          [owner, ownerRow],
          [outside, { projectId: outside, shortName: null }],
        ]),
        members: new Map([[member, ownerRow]]),
      }),
    observeBoard: (_, id, focused) =>
      Effect.sync(() => {
        observed.set(id, focused);
        const board = boards.get(id);
        return board
          ? ({
              kind: "current",
              board,
              lastAttemptAt: now,
              lastSuccessAt: now,
              consecutiveFailures: 0,
            } as const)
          : null;
      }),
    readBoard: () => Effect.die("unexpected blocking board read"),
  });
  return Effect.gen(function* () {
    const sql = yield* setup();
    yield* sql`INSERT INTO projection_projects (project_id,title) VALUES ('owner','P'), ('outside','X'), ('member','Member'), ('solo','Solo')`;
    const link = {
      host: "github.com",
      repository: "owner/repo",
      number: 12,
      source: "manual",
      url: "https://github.com/owner/repo/pull/12",
      snapshot: {
        state: "open",
        isDraft: false,
        syncedAt: now,
        title: "PR",
        checksState: "passing",
      },
    };
    for (const [id, project, status, payload] of [
      ["failed", outside, "failed", {}],
      ["running", outside, "running", { pullRequests: [link] }],
      ["solo", solo, "running", {}],
      ["member", member, "running", { pullRequests: [link] }],
      [
        "owner-bound",
        owner,
        "completed",
        { pullRequests: [{ ...link, number: 13, url: "https://github.com/owner/repo/pull/13" }] },
      ],
    ] as const) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${id},${project},${id},'codex','local','default',${now},${now},${JSON.stringify(payload)})`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES (${id},${id},1,'codex',${status},${now},'{}')`;
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${now}, updated_at = '1969-12-29T00:00:00.000Z'
      WHERE thread_id = 'owner-bound'`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('member-card','member',NULL,1,'link_request','waiting',${now},'{}'),
        ('foreign-card','running',NULL,1,'link_request','waiting',${now},'{}')`;
    const operations = yield* Operations.OperationsService;
    for (const view of capabilities.views) {
      const all = yield* operations.getView({ view });
      if (all._tag === "kanban") {
        expect(all.columns.blocked.items).toContainEqual(
          expect.objectContaining({
            projectId: owner,
            threadRef: { environmentId, threadId: "failed" },
            blockerCode: "failed_or_interrupted_run",
          }),
        );
        expect(all.columns.running.items).toContainEqual(
          expect.objectContaining({
            projectId: owner,
            threadRef: { environmentId, threadId: "running" },
            linkedPrCount: 1,
          }),
        );
      }
      if (all._tag === "overview") {
        const expectedPrs = { linkedOpenPrCount: 2, linkedPrChecksSummary: { passing: 2 } };
        expect(all.rollup).toMatchObject(expectedPrs);
        expect(all.projects.find((row) => row.projectId === owner)).toMatchObject(expectedPrs);
      }
      for (const [projectId, owningId] of [
        [owner, owner],
        [member, owner],
        [outside, outside],
        [solo, solo],
      ] as const) {
        observed.clear();
        const focused = yield* operations.getView({ view, projectId });
        expect(focused._tag).toBe(all._tag);
        if (focused._tag === "kanban" && all._tag === "kanban") {
          for (const column of [
            "pending",
            "running",
            "reviewing",
            "blocked",
            "completed",
          ] as const) {
            const items = all.columns[column].items.filter((item) => item.projectId === owningId);
            expect(focused.columns[column]).toMatchObject({ items, totalCount: items.length });
          }
        } else if (
          (focused._tag === "workers" || focused._tag === "blockers") &&
          (all._tag === "workers" || all._tag === "blockers")
        ) {
          const items = all.items.filter((item) => item.projectId === owningId);
          expect(focused).toMatchObject({ items, totalCount: items.length });
        } else if (focused._tag === "overview" && all._tag === "overview") {
          const expected = all.projects.find((row) => row.projectId === owningId)!;
          expect(focused.projects).toEqual([expected]);
          expect(focused.rollup).toMatchObject({
            projectCount: 1,
            progress: expected.progress,
            linkedOpenPrCount: expected.linkedOpenPrCount,
            linkedPrChecksSummary: expected.linkedPrChecksSummary,
            openDecisionCount: owningId === solo ? 0 : 1,
          });
        }
        expect(observed).toEqual(
          new Map([
            [owner, owningId === owner],
            [outside, owningId === outside],
          ]),
        );
      }
    }
    boards.delete(outside);
    expect(yield* operations.getSummary({ projectId: owner })).toMatchObject({
      fieldCoverage: { progress: "partial" },
      sources: expect.arrayContaining([
        expect.objectContaining({ sourceId: "uit_lead_boards", coverage: "partial" }),
      ]),
    });
  }).pipe(Effect.provide(fixture(host)));
});

it.effect("keeps capped loads partial with unknown totals", () =>
  Effect.gen(function* () {
    const sql = yield* setup();
    yield* sql`INSERT INTO projection_projects (project_id,title) VALUES ('project','Project')`;
    const now = "1970-01-01T00:00:00.000Z";
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 8193)
      INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      SELECT printf('t-%d',i),'project','Thread','codex','local','default',${now},${now},'{}' FROM n
    `;
    const operations = yield* Operations.OperationsService;
    const totals = {
      progress: null,
      linkedOpenPrCount: null,
      linkedPrChecksSummary: null,
      openDecisionCount: null,
      deliveryIssueCount: null,
    };
    expect(yield* operations.getSummary({})).toMatchObject({
      rollup: totals,
      projects: [totals],
      fieldCoverage: { progress: "partial" },
    });
    const kanban = yield* operations.getView({ view: "kanban" });
    expect(kanban).toMatchObject({
      _tag: "kanban",
      columns: { pending: { totalCount: null, truncated: true } },
    });
    const workers = yield* operations.getView({ view: "workers" });
    expect(workers).toMatchObject({ _tag: "workers", totalCount: null, truncated: true });
  }).pipe(Effect.provide(fixture())),
);

it.effect(
  "returns null for claim-dependent totals whenever a needed board has no usable data while preserving rows, stale boards, not_configured and Workers counts",
  () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 65 }, (_, i) =>
        ProjectId.make(`proj-${String(i + 1).padStart(2, "0")}`),
      );
      const firstId = ids[0]!;
      const lastId = ids[64]!;
      const unregId = ProjectId.make("proj-unreg");
      const now = "2026-12-19T12:00:00.000Z";
      let mode: "registered" | "failure" | "not_configured" = "registered";
      let registeredCount = 65;
      let staleFirst = false;
      let unavailableFirst = false;

      const makeBoard = (projectId: ProjectId) => ({
        active: true as const,
        projectId,
        coverage: "covered" as const,
        skippedTasks: 0,
        skippedStale: 0,
        claims: [],
        stale: [],
        leadDisagreement: null,
        scheduleHolderMissing: false,
        rotateLead: { rotate: false },
      });

      const host: Sources.OperationsSources["Service"] = {
        projects: () =>
          Effect.sync(() =>
            mode === "not_configured"
              ? ({ kind: "not_configured" } as const)
              : mode === "failure"
                ? ({ kind: "failure", code: "invalid_registry" } as const)
                : ({
                    kind: "registered" as const,
                    projects: new Map(
                      ids
                        .slice(0, registeredCount)
                        .map((id) => [id, { projectId: id, shortName: id }]),
                    ),
                    members: new Map(),
                  } as const),
          ),
        observeBoard: (_envId, projectId) =>
          Effect.sync(() =>
            unavailableFirst && projectId === firstId
              ? ({
                  kind: "unavailable",
                  lastSuccessAt: null,
                  lastAttemptAt: now,
                  consecutiveFailures: 1,
                  code: "timeout",
                } as const)
              : staleFirst && projectId === firstId
                ? ({
                    kind: "stale",
                    board: makeBoard(projectId),
                    lastSuccessAt: now,
                    lastAttemptAt: now,
                    consecutiveFailures: 1,
                    code: "timeout",
                  } as const)
                : ({
                    kind: "current",
                    board: makeBoard(projectId),
                    lastSuccessAt: now,
                    lastAttemptAt: now,
                    consecutiveFailures: 0,
                  } as const),
          ),
        readBoard: () => Effect.succeed({ kind: "not_configured" } as const),
      };

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(now));
        const sql = yield* setup();
        yield* sql`INSERT INTO projection_projects (project_id, title)
          VALUES (${firstId}, 'P01'), (${lastId}, 'P65'), (${unregId}, 'Unreg')`;
        for (const [tid, pid] of [
          ["t-first", firstId],
          ["t-last", lastId],
          ["t-unreg", unregId],
        ] as const) {
          yield* sql`INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES (${tid}, ${pid}, ${tid}, 'codex', 'local', 'default', ${now}, ${now}, '{}')`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES (${`r-${tid}`}, ${tid}, 1, 'codex', 'running', ${now}, NULL, '{}')`;
          yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
            (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
            VALUES (${`q-${tid}`}, ${tid}, 'n-1', 'user_input', 'pending', ${now}, '{"responseCapability":{"type":"live"}}')`;
        }
        const operations = yield* Operations.OperationsService;

        // 1. 65 boards focused on the 65th (past cap, unread): claim-dependent totals null, rows & Workers & decisions kept.
        const s65 = yield* operations.getSummary({ projectId: lastId });
        expect(s65.rollup).toMatchObject({
          progress: null,
          linkedOpenPrCount: null,
          linkedPrChecksSummary: null,
          openDecisionCount: 1,
          deliveryIssueCount: 0,
        });
        expect(s65.fieldCoverage).toMatchObject({ progress: "partial", linkedPrs: "partial" });
        const k65 = yield* operations.getView({ projectId: lastId, view: "kanban" });
        expect(k65._tag).toBe("kanban");
        if (k65._tag === "kanban") {
          expect(k65.columns.blocked.totalCount).toBeNull();
          expect(k65.columns.blocked.truncated).toBe(true);
          expect(k65.columns.blocked.items.length).toBe(1);
          expect(k65.columns.running.totalCount).toBeNull();
          expect(k65.columns.running.truncated).toBe(true);
        }
        const b65 = yield* operations.getView({ projectId: lastId, view: "blockers" });
        expect(b65).toMatchObject({ _tag: "blockers", totalCount: null, truncated: true });
        if (b65._tag === "blockers") expect(b65.items.length).toBe(1);
        const w65 = yield* operations.getView({ projectId: lastId, view: "workers" });
        expect(w65).toMatchObject({ _tag: "workers", totalCount: 1, truncated: false });

        // 2. 65 boards focused on a read board (1st): work totals are null because the 65th board is past the cap,
        //    while own-board PR totals and decisions stay exact.
        const s1 = yield* operations.getSummary({ projectId: firstId });
        expect(s1.rollup).toMatchObject({
          progress: null,
          linkedOpenPrCount: 0,
          linkedPrChecksSummary: { passing: 0, failing: 0, pending: 0, unknown: 0 },
          openDecisionCount: 1,
        });
        expect(s1.fieldCoverage).toMatchObject({ progress: "partial", linkedPrs: "linked_only" });
        const k1 = yield* operations.getView({ projectId: firstId, view: "kanban" });
        expect(k1).toMatchObject({
          _tag: "kanban",
          columns: {
            blocked: { totalCount: null, truncated: true },
            running: { totalCount: null, truncated: true },
          },
        });
        const b1 = yield* operations.getView({ projectId: firstId, view: "blockers" });
        expect(b1).toMatchObject({ _tag: "blockers", totalCount: null, truncated: true });

        // 3. 65 boards unfiltered: rollup, Kanban/Blockers, and all per-project progress are null;
        //    per-project PR counts keep own-board coverage (row 1 & unreg exact, row 65 null).
        const sAll = yield* operations.getSummary({});
        expect(sAll.rollup).toMatchObject({
          progress: null,
          linkedOpenPrCount: null,
          linkedPrChecksSummary: null,
          openDecisionCount: 3,
        });
        expect(sAll.projects.find((p) => p.projectId === firstId)).toMatchObject({
          progress: null,
          linkedOpenPrCount: 0,
        });
        expect(sAll.projects.find((p) => p.projectId === lastId)).toMatchObject({
          progress: null,
          linkedOpenPrCount: null,
          linkedPrChecksSummary: null,
          openDecisionCount: 1,
        });
        expect(sAll.projects.find((p) => p.projectId === unregId)).toMatchObject({
          progress: null,
          linkedOpenPrCount: 0,
        });
        const kAll = yield* operations.getView({ view: "kanban" });
        if (kAll._tag === "kanban") {
          expect(kAll.columns.blocked.totalCount).toBeNull();
          expect(kAll.columns.blocked.truncated).toBe(true);
          expect(kAll.columns.blocked.items.length).toBe(3);
        }
        const bAll = yield* operations.getView({ view: "blockers" });
        expect(bAll).toMatchObject({ _tag: "blockers", totalCount: null, truncated: true });

        // 4. Within the 64-board cap, a stale board still counts (last-known numbers stay exact).
        registeredCount = 64;
        staleFirst = true;
        const s1Stale = yield* operations.getSummary({ projectId: firstId });
        expect(s1Stale.rollup).toMatchObject({
          progress: { blocked: 1 },
          linkedOpenPrCount: 0,
        });
        const k1Stale = yield* operations.getView({ projectId: firstId, view: "kanban" });
        expect(k1Stale).toMatchObject({
          _tag: "kanban",
          columns: { blocked: { totalCount: 1, truncated: false } },
        });
        const b1Stale = yield* operations.getView({ projectId: firstId, view: "blockers" });
        expect(b1Stale).toMatchObject({ _tag: "blockers", totalCount: 1, truncated: false });
        staleFirst = false;

        // 4b. Unavailable board without older copy: claim-dependent totals null.
        unavailableFirst = true;
        const s1Unavail = yield* operations.getSummary({ projectId: firstId });
        expect(s1Unavail.rollup).toMatchObject({
          progress: null,
          linkedOpenPrCount: null,
          linkedPrChecksSummary: null,
          openDecisionCount: 1,
        });
        const k1Unavail = yield* operations.getView({ projectId: firstId, view: "kanban" });
        expect(k1Unavail).toMatchObject({
          _tag: "kanban",
          columns: { blocked: { totalCount: null, truncated: true } },
        });
        unavailableFirst = false;

        // 5. Registry failure: every claim-dependent number is null (focused & unfiltered), Workers & decisions stay.
        mode = "failure";
        const sFail = yield* operations.getSummary({ projectId: firstId });
        expect(sFail.rollup).toMatchObject({
          progress: null,
          linkedOpenPrCount: null,
          linkedPrChecksSummary: null,
          openDecisionCount: 1,
          deliveryIssueCount: 0,
        });
        expect(sFail.fieldCoverage).toMatchObject({
          progress: "partial",
          linkedPrs: "partial",
          rolesAndMembers: "unavailable",
        });
        const kFail = yield* operations.getView({ projectId: firstId, view: "kanban" });
        expect(kFail).toMatchObject({
          _tag: "kanban",
          columns: { blocked: { totalCount: null, truncated: true } },
        });
        const bFail = yield* operations.getView({ projectId: firstId, view: "blockers" });
        expect(bFail).toMatchObject({ _tag: "blockers", totalCount: null, truncated: true });
        const wFail = yield* operations.getView({ projectId: firstId, view: "workers" });
        expect(wFail).toMatchObject({ _tag: "workers", totalCount: 1, truncated: false });

        // 6. not_configured: no board needed, numbers stay.
        mode = "not_configured";
        const sOff = yield* operations.getSummary({});
        expect(sOff.rollup).toMatchObject({
          progress: { blocked: 3 },
          linkedOpenPrCount: 0,
          openDecisionCount: 3,
        });
        const kOff = yield* operations.getView({ view: "kanban" });
        expect(kOff).toMatchObject({
          _tag: "kanban",
          columns: { blocked: { totalCount: 3, truncated: false } },
        });
      }).pipe(Effect.provide(fixture(Layer.succeed(Sources.OperationsSources, host))));
    }),
);

it.effect(
  "keeps focused work totals null while another registered project's board is unread and turns exact once a cross-project binding claim arrives",
  () =>
    Effect.gen(function* () {
      const projA = ProjectId.make("proj-focus-a");
      const projB = ProjectId.make("proj-foreign-b");
      const now = "2026-12-19T12:00:00.000Z";
      let foreignArrived = false;

      const host: Sources.OperationsSources["Service"] = {
        projects: () =>
          Effect.succeed({
            kind: "registered" as const,
            projects: new Map([
              [projA, { projectId: projA, shortName: "A" }],
              [projB, { projectId: projB, shortName: "B" }],
            ]),
            members: new Map(),
          }),
        observeBoard: (envId, projectId) =>
          Effect.sync(() => {
            if (projectId === projA) {
              return {
                kind: "current" as const,
                board: {
                  active: true as const,
                  coverage: "covered" as const,
                  skippedTasks: 0,
                  skippedStale: 0,
                  claims: [],
                  stale: [],
                  leadDisagreement: null,
                  scheduleHolderMissing: false,
                  rotateLead: { rotate: false },
                },
                lastSuccessAt: now,
                lastAttemptAt: now,
                consecutiveFailures: 0,
              };
            }
            if (!foreignArrived) return null;
            return {
              kind: "current" as const,
              board: {
                active: true as const,
                coverage: "covered" as const,
                skippedTasks: 0,
                skippedStale: 0,
                claims: [
                  {
                    environmentId: envId,
                    owningProjectId: projB,
                    taskId: "task-b",
                    pickId: "pick-b",
                    status: "running",
                    repo: "uitgwilliams/t3code",
                    branch: "fix/b",
                    model: null,
                    effort: null,
                    pr: null,
                    createdAt: now,
                    updatedAt: now,
                    workerThreadId: ThreadId.make("t-blocked-a"),
                    runId: RunId.make("r-blocked-a"),
                  },
                ],
                stale: [],
                leadDisagreement: null,
                scheduleHolderMissing: true,
                rotateLead: { rotate: false },
              },
              lastSuccessAt: now,
              lastAttemptAt: now,
              consecutiveFailures: 0,
            };
          }),
        readBoard: () => Effect.succeed({ kind: "not_configured" } as const),
      };

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(now));
        const sql = yield* setup();
        yield* sql`INSERT INTO projection_projects (project_id, title)
          VALUES (${projA}, 'A'), (${projB}, 'B')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('t-blocked-a', ${projA}, 'Blocked A worker', 'codex', 'local', 'default', ${now}, ${now}, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('r-blocked-a', 't-blocked-a', 1, 'codex', 'running', ${now}, NULL, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
          VALUES ('q-blocked-a', 't-blocked-a', 'n-1', 'user_input', 'pending', ${now}, '{"responseCapability":{"type":"live"}}')`;
        const operations = yield* Operations.OperationsService;

        // Before projB's board arrives: focused work totals and per-project progress are null,
        // while own-board PR totals and visible rows remain intact.
        const beforeSummary = yield* operations.getSummary({ projectId: projA });
        expect(beforeSummary.rollup).toMatchObject({
          progress: null,
          linkedOpenPrCount: 0,
          linkedPrChecksSummary: { passing: 0, failing: 0, pending: 0, unknown: 0 },
          openDecisionCount: 1,
          deliveryIssueCount: 0,
        });
        expect(beforeSummary.fieldCoverage).toMatchObject({
          progress: "partial",
          linkedPrs: "linked_only",
        });
        expect(beforeSummary.projects.find((p) => p.projectId === projA)).toMatchObject({
          progress: null,
          linkedOpenPrCount: 0,
        });

        const beforeOverview = yield* operations.getSummary({});
        expect(beforeOverview.projects.find((p) => p.projectId === projA)).toMatchObject({
          progress: null,
          linkedOpenPrCount: 0,
        });
        expect(beforeOverview.projects.find((p) => p.projectId === projB)).toMatchObject({
          progress: null,
          linkedOpenPrCount: null,
        });

        const beforeKanban = yield* operations.getView({ projectId: projA, view: "kanban" });
        expect(beforeKanban._tag).toBe("kanban");
        if (beforeKanban._tag === "kanban") {
          expect(beforeKanban.columns.blocked.totalCount).toBeNull();
          expect(beforeKanban.columns.blocked.truncated).toBe(true);
          expect(beforeKanban.columns.blocked.items).toHaveLength(1);
          expect(beforeKanban.columns.running.totalCount).toBeNull();
          expect(beforeKanban.columns.running.truncated).toBe(true);
        }

        const beforeBlockers = yield* operations.getView({ projectId: projA, view: "blockers" });
        expect(beforeBlockers).toMatchObject({
          _tag: "blockers",
          totalCount: null,
          truncated: true,
        });
        if (beforeBlockers._tag === "blockers") expect(beforeBlockers.items).toHaveLength(1);

        yield* sql`ALTER TABLE g3_desk_card_relays RENAME TO saved_relays`;
        expect(yield* operations.getView({ projectId: projA, view: "blockers" })).toMatchObject({
          items: [
            expect.objectContaining({ kind: "pending_decision_blocking", coverage: "partial" }),
          ],
        });
        yield* sql`ALTER TABLE saved_relays RENAME TO g3_desk_card_relays`;

        // Once projB's board arrives with a claim bound to projA's blocked worker thread,
        // projA's blocked count drops to 0 and all focused/per-project totals become exact.
        foreignArrived = true;
        const afterSummary = yield* operations.getSummary({ projectId: projA });
        expect(afterSummary.rollup).toMatchObject({
          progress: { pending: 0, running: 0, reviewing: 0, blocked: 0, doneInWindow: 0 },
          linkedOpenPrCount: 0,
          linkedPrChecksSummary: { passing: 0, failing: 0, pending: 0, unknown: 0 },
          openDecisionCount: 1,
          deliveryIssueCount: 0,
        });
        expect(afterSummary.fieldCoverage).toMatchObject({
          progress: "covered",
          linkedPrs: "linked_only",
        });
        expect(afterSummary.projects.find((p) => p.projectId === projA)).toMatchObject({
          progress: { pending: 0, running: 0, reviewing: 0, blocked: 0, doneInWindow: 0 },
          linkedOpenPrCount: 0,
        });

        const afterOverview = yield* operations.getSummary({});
        expect(afterOverview.projects.find((p) => p.projectId === projA)).toMatchObject({
          progress: { pending: 0, running: 0, reviewing: 0, blocked: 0, doneInWindow: 0 },
        });
        expect(afterOverview.projects.find((p) => p.projectId === projB)).toMatchObject({
          progress: { pending: 0, running: 0, reviewing: 0, blocked: 1, doneInWindow: 0 },
        });

        const afterKanban = yield* operations.getView({ projectId: projA, view: "kanban" });
        expect(afterKanban).toMatchObject({
          _tag: "kanban",
          columns: {
            blocked: { totalCount: 0, truncated: false, items: [] },
            running: { totalCount: 0, truncated: false, items: [] },
          },
        });

        expect(yield* operations.getView({ view: "blockers" })).toMatchObject({
          items: expect.arrayContaining([expect.objectContaining({ id: `lead_health:${projB}` })]),
        });
        const afterBlockers = yield* operations.getView({ projectId: projA, view: "blockers" });
        expect(afterBlockers).toMatchObject({
          _tag: "blockers",
          totalCount: 0,
          truncated: false,
          items: [],
        });
      }).pipe(Effect.provide(fixture(Layer.succeed(Sources.OperationsSources, host))));
    }),
);

it.effect(
  "refreshes shared reads when project membership changes, keeps same-membership reads shared, and evicts old keys",
  () => {
    const now = "2026-12-19T20:00:00.000Z";
    const team = ProjectId.make("team");
    const memberA = ProjectId.make("member-a");
    const memberB = ProjectId.make("member-b");
    const decoded = decodeBoard(
      JSON.stringify({
        projectId: team,
        active: true,
        scheduleHolderMissing: false,
        leadDisagreement: null,
        rotateLead: { rotate: false },
        stale: [],
        tasks: {},
      }),
      environmentId,
      team,
    )!;
    const observation = {
      kind: "current" as const,
      board: decoded,
      lastSuccessAt: now,
      lastAttemptAt: now,
      consecutiveFailures: 0,
    };
    const teamRow = { projectId: team, shortName: "Team" };
    let members = new Map<string, typeof teamRow>();
    let loads = 0;
    let holdGate: {
      readonly entered: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
      enteredCount: number;
      secondWhileHeld: boolean;
    } | null = null;
    const tracer = Tracer.make({
      span: (options) => {
        if (options.name === "OperationsLoader.load") loads++;
        return new Tracer.NativeSpan(options);
      },
    });
    const host = Layer.succeed(Sources.OperationsSources, {
      projects: () =>
        Effect.sync(() => ({
          kind: "registered" as const,
          projects: new Map([[team, teamRow]]),
          members: new Map(members),
        })),
      observeBoard: () =>
        Effect.gen(function* () {
          const gate = holdGate;
          if (gate) {
            if (++gate.enteredCount === 1) {
              yield* Deferred.succeed(gate.entered, undefined);
              yield* Deferred.await(gate.release);
            } else {
              gate.secondWhileHeld = true;
            }
          }
          return observation;
        }),
      peekBoard: () => observation,
      readBoard: () => Effect.die("unexpected blocking board read"),
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* setup();
      yield* sql`INSERT INTO projection_projects (project_id, title)
        VALUES (${team}, 'Team'), (${memberA}, 'Member A'), (${memberB}, 'Member B')`;
      for (const [tid, pid] of [
        ["worker-a", memberA],
        ["worker-b", memberB],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${tid}, ${pid}, ${tid}, 'codex', 'local', 'default', ${now}, ${now}, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${`run-${tid}`}, ${tid}, 1, 'codex', 'running', ${now}, NULL, '{}')`;
      }
      const operations = yield* Operations.OperationsService;
      const subScope = yield* Scope.make();
      const frames = yield* operations
        .subscribe({ projectId: team, updates: true })
        .pipe(Stream.toQueue({ capacity: "unbounded" }), Scope.provide(subScope));
      yield* Queue.take(frames);
      yield* TestClock.adjust("2 seconds");
      const stable = yield* Queue.take(frames);

      const query = { view: "workers", projectId: team, window: "24h" } as const;
      loads = 0;

      // Warm cache with no members, then confirm repeated reads share one load.
      const empty = yield* operations.getView(query);
      expect(empty).toMatchObject({
        _tag: "workers",
        revision: stable.revision,
        totalCount: 0,
        items: [],
      });
      expect(yield* operations.getView(query)).toMatchObject({ _tag: "workers", totalCount: 0 });
      expect(loads).toBe(1);

      // Add memberA (board object, DB, and revision unchanged): worker-a must appear immediately.
      members = new Map([[memberA, teamRow]]);
      const withA = yield* operations.getView(query);
      expect(withA).toMatchObject({
        _tag: "workers",
        revision: stable.revision,
        totalCount: 1,
        items: [expect.objectContaining({ threadId: "worker-a", projectId: team })],
      });
      expect(loads).toBe(2);

      // Add memberB, then reorder the same members: reordering must share the cached load.
      members = new Map([
        [memberA, teamRow],
        [memberB, teamRow],
      ]);
      const withBoth = yield* operations.getView(query);
      expect(withBoth).toMatchObject({ _tag: "workers", totalCount: 2 });
      expect(loads).toBe(3);

      members = new Map([
        [memberB, teamRow],
        [memberA, teamRow],
      ]);
      const reordered = yield* operations.getView(query);
      expect(reordered).toMatchObject({ _tag: "workers", totalCount: 2 });
      expect(loads).toBe(3);

      // Remove memberA (board object, DB, and revision unchanged): only worker-b remains.
      members = new Map([[memberB, teamRow]]);
      const onlyB = yield* operations.getView(query);
      expect(onlyB).toMatchObject({
        _tag: "workers",
        revision: stable.revision,
        totalCount: 1,
        items: [expect.objectContaining({ threadId: "worker-b", projectId: team })],
      });
      expect(loads).toBe(4);

      // In-flight reads must not be shared across different memberships.
      members = new Map([
        [memberA, teamRow],
        [ProjectId.make("in-flight-1"), teamRow],
      ]);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      holdGate = { entered, release, enteredCount: 0, secondWhileHeld: false };
      const flight1 = yield* operations
        .getView(query)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(entered);
      members = new Map([
        [memberB, teamRow],
        [ProjectId.make("in-flight-2"), teamRow],
      ]);
      const flight2 = yield* operations
        .getView(query)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      const [res1, res2] = yield* Effect.all([Fiber.join(flight1), Fiber.join(flight2)]);
      expect(holdGate.secondWhileHeld).toBe(true);
      holdGate = null;
      expect(res1).toMatchObject({
        _tag: "workers",
        totalCount: 1,
        items: [expect.objectContaining({ threadId: "worker-a" })],
      });
      expect(res2).toMatchObject({
        _tag: "workers",
        totalCount: 1,
        items: [expect.objectContaining({ threadId: "worker-b" })],
      });
      expect(loads).toBe(6);

      // Concurrent reads with the same membership still share one in-flight load.
      members = new Map([[ProjectId.make("in-flight-shared"), teamRow]]);
      const sharedEntered = yield* Deferred.make<void>();
      const sharedRelease = yield* Deferred.make<void>();
      holdGate = {
        entered: sharedEntered,
        release: sharedRelease,
        enteredCount: 0,
        secondWhileHeld: false,
      };
      const shared1 = yield* operations
        .getView(query)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(sharedEntered);
      const shared2 = yield* operations
        .getView(query)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(sharedRelease, undefined);
      const [s1, s2] = yield* Effect.all([Fiber.join(shared1), Fiber.join(shared2)]);
      expect(holdGate.secondWhileHeld).toBe(false);
      holdGate = null;
      expect(s1).toEqual(s2);
      expect(loads).toBe(7);

      // Returned contract objects never expose internal pull-request evidence lookups.
      const summary = yield* operations.getSummary({ projectId: team, window: "24h" });
      expect("pullRequestEvidence" in summary).toBe(false);
      expect(JSON.stringify(encodeSummary(summary))).not.toContain("pullRequestEvidence");

      // Old membership keys still leave the cache by the limit of 8 and by the 10-second timer.
      for (let i = 1; i <= 8; i++) {
        members = new Map([[ProjectId.make(`evict-${i}`), teamRow]]);
        yield* operations.getView(query);
      }
      const afterEight = loads;
      members = new Map([[ProjectId.make("evict-1"), teamRow]]);
      yield* operations.getView(query);
      expect(loads).toBe(afterEight);

      members = new Map([[ProjectId.make("evict-9"), teamRow]]);
      yield* operations.getView(query);
      expect(loads).toBe(afterEight + 1);

      members = new Map([[ProjectId.make("evict-2"), teamRow]]);
      yield* operations.getView(query);
      expect(loads).toBe(afterEight + 1);

      members = new Map([[ProjectId.make("evict-1"), teamRow]]);
      yield* operations.getView(query);
      expect(loads).toBe(afterEight + 2);

      yield* TestClock.adjust("10 seconds");
      members = new Map([[ProjectId.make("evict-2"), teamRow]]);
      yield* operations.getView(query);
      expect(loads).toBe(afterEight + 3);

      yield* Scope.close(subScope, Exit.void);
    }).pipe(Effect.withTracer(tracer), Effect.provide(fixture(host)));
  },
);
