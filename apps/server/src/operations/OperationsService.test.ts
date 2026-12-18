import {
  EnvironmentId,
  ProjectId,
  OperationsStreamEvent,
  OperationsSummary,
  OperationsViewResult,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
const fixture = Operations.layer.pipe(
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("Operations reads only environment identity"),
    }),
  ),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const setup = Effect.fn("OperationsService.test.setup")(function* () {
  const sql = yield* SqlClient.SqlClient;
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
    expect(capabilities.views).toEqual(["overview"]);
    const summary = yield* operations.getSummary({});
    const view = yield* operations.getView({ view: "overview" });
    const hello = yield* operations.subscribe({}).pipe(Stream.runCollect);
    expect(summary.truncated).toBe(true);
    expect(summary.projects[0]).toMatchObject({ projectId: "id-003", leadThreadId: "lead-01" });
    expect(summary.projects.length).toBeLessThan(50);
    expect(summary.rollup.projectCount).toBeNull();
    expect(view).toMatchObject({ _tag: "overview", projects: summary.projects });
    expect(hello).toMatchObject([{ _tag: "hello", viewCounts: { overview: null } }]);
    expect(Buffer.byteLength(JSON.stringify(encodeSummary(summary)))).toBeLessThan(32 * 1024);
    expect(Buffer.byteLength(JSON.stringify(encodeView(view)))).toBeLessThan(96 * 1024);
    expect(
      Buffer.byteLength(JSON.stringify(hello.map((event) => encodeStreamEvent(event)))),
    ).toBeLessThan(16 * 1024);

    const scoped = yield* operations.getSummary({ projectId: ProjectId.make("id-004") });
    expect(scoped.projects.map((project) => project.projectId)).toEqual(["id-004"]);
    expect(scoped.rollup.projectCount).toBe(1);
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
    expect(yield* operations.getSummary({ projectId: ProjectId.make("id-004") })).toEqual(scoped);

    for (const view of [
      "kanban",
      "workers",
      "blockers",
      "pipeline",
      "decisions",
      "efficiency",
      "timeline",
    ] as const) {
      expect(yield* operations.getView({ view })).toMatchObject({
        _tag: "unavailable",
        view,
        reason: "not_implemented",
      });
    }
  }).pipe(Effect.provide(fixture)),
);

it.effect("keeps secret text out of success, SQL failure, logs and stream output", () => {
  const logs: string[] = [];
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
    yield* sql`CREATE TABLE private_fixture (secret_request TEXT, envelope_json TEXT, prompt TEXT, credential_fingerprint TEXT)`;
    yield* sql`INSERT INTO private_fixture VALUES (${sentinels.request}, ${sentinels.card}, ${sentinels.prompt}, ${sentinels.credential})`;
    const operations = yield* Operations.OperationsService;
    const summary = yield* operations.getSummary({});
    const view = yield* operations.getView({ view: "overview" });
    const hello = yield* operations.subscribe({}).pipe(Stream.runCollect);

    yield* sql`DROP TABLE projection_projects`;
    yield* sql`CREATE VIEW projection_projects AS SELECT 'SENTINEL_STDERR_SECRET' AS project_id, json_extract('{"key": 1}', 'SENTINEL_STDERR_SECRET') AS title, NULL AS lead_thread_id, NULL AS deleted_at, NULL AS archived_at`;
    const failedSummary = yield* operations.getSummary({});
    const errorView = yield* operations.getView({ view: "overview" });
    expect(summary).toMatchObject({ projects: [{ shortName: "Safe" }] });
    expect(failedSummary).toMatchObject({
      rollup: { projectCount: null },
      fieldCoverage: { projects: "unavailable" },
    });
    expect(errorView).toMatchObject({ _tag: "unavailable", reason: "source_unavailable" });
    const failedHello = yield* operations.subscribe({}).pipe(Stream.runCollect);
    expect(failedHello).toMatchObject([{ viewCounts: { overview: null } }]);
    expect(
      JSON.stringify({ summary, view, hello, failedSummary, errorView, failedHello, logs }),
    ).not.toMatch(/SENTINEL_/);
  }).pipe(
    Effect.provide(
      Layer.merge(
        fixture,
        Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))]),
      ),
    ),
  );
});
