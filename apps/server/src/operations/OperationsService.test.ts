import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  OperationsStreamEvent,
  OperationsSummary,
  OperationsViewResult,
} from "@t3tools/contracts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Sources from "./OperationsSources.ts";
import { decodeBoard } from "./uitLeadSource.ts";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Operations from "./OperationsService.ts";
import { capabilities } from "./capabilities.ts";

const encodeSummary = Schema.encodeSync(OperationsSummary);
const encodeView = Schema.encodeSync(OperationsViewResult);
const encodeStreamEvent = Schema.encodeSync(OperationsStreamEvent);

const environmentId = EnvironmentId.make("test-env");
const fixture = (host = Sources.layerDisabled) =>
  Operations.layer.pipe(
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
    yield* sql`DROP TABLE orchestration_v2_projection_threads`;
    yield* sql`CREATE VIEW orchestration_v2_projection_threads AS SELECT 'SENTINEL_STDERR_SECRET' AS thread_id`;
    recording = true;
    const failedSummary = yield* operations.getSummary({});
    const errors = yield* Effect.forEach(capabilities.views, (view) =>
      operations.getView({ view }),
    );
    expect(summary).toMatchObject({
      projects: [{ shortName: "Safe", openDecisionCount: 1 }],
      rollup: { openDecisionCount: 1 },
    });
    expect(failedSummary).toMatchObject({
      rollup: { projectCount: 1, progress: null },
      fieldCoverage: { progress: "unavailable" },
    });
    errors.forEach((error) =>
      expect(error).toMatchObject({ _tag: "unavailable", reason: "source_unavailable" }),
    );
    const failedHello = yield* operations.subscribe({}).pipe(Stream.runCollect);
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
  const ownerRow = { projectId: owner, shortName: "Coordinating project" };
  const host = Layer.succeed(Sources.OperationsSources, {
    projects: () =>
      Effect.succeed({
        kind: "registered",
        projects: new Map([[owner, ownerRow]]),
        members: new Map([[member, ownerRow]]),
      }),
    observeBoard: () =>
      Effect.succeed({
        kind: "current",
        board,
        lastSuccessAt: now,
        lastAttemptAt: now,
        consecutiveFailures: 0,
      }),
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
      ["member-thread", member, now, {}],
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
    expect(JSON.stringify({ blockers, overview })).not.toMatch(/SENTINEL_/);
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
    board = { ...decoded, coverage: "covered" };
    yield* sql`DROP TABLE g3_desk_card_relays`;
    expect(yield* operations.getSummary(input)).toMatchObject({
      rollup: { openDecisionCount: null, deliveryIssueCount: null, linkedOpenPrCount: 1 },
      fieldCoverage: { decisions: "partial", progress: "partial" },
      sources: expect.arrayContaining([
        expect.objectContaining({ sourceId: "t3_projections", coverage: "partial" }),
      ]),
    });
  }).pipe(Effect.provide(fixture(host)));
});

it.effect("keeps ordered Kanban columns and real totals under a multibyte view budget", () =>
  Effect.gen(function* () {
    const sql = yield* setup();
    const stamp = "1970-01-01T00:00:00.000Z";
    const title = "\u0001".repeat(157) + "界😀";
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
          ${stamp}, ${stamp}, CASE i WHEN 1 THEN ${JSON.stringify({ branch })}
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
        nextCursor: null,
      });
      expect(page.items.map((item) => item.threadRef?.threadId)).toEqual(
        Array.from(
          { length: page.items.length },
          (_, i) => `${id}-${String(i + 1).padStart(2, "0")}`,
        ),
      );
      expect(page.items.length).toBeGreaterThan(0);
      expect(
        page.items.every(
          (item) => item.title.isWellFormed() && (item.branch?.isWellFormed() ?? true),
        ),
      ).toBe(true);
    }
    expect(Buffer.byteLength(JSON.stringify(encodeView(view)))).toBeLessThan(96 * 1024);
    for (const viewId of ["workers", "blockers"] as const) {
      const output = yield* operations.getView({ view: viewId });
      expect(output).toMatchObject({ _tag: viewId, truncated: true, nextCursor: null });
      expect(Buffer.byteLength(JSON.stringify(encodeView(output)))).toBeLessThan(96 * 1024);
    }
  }).pipe(Effect.provide(fixture())),
);
