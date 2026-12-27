import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { loadOperationsData } from "./OperationsLoader.ts";
import { blockersProjection } from "./projections/blockersProjection.ts";
import { kanbanProjection } from "./projections/kanbanProjection.ts";
import { overviewTotals } from "./projections/overviewTotals.ts";
import { pendingCardsProjection } from "./projections/pendingCardsProjection.ts";
import { workersProjection } from "./projections/workersProjection.ts";

const environmentId = EnvironmentId.make("fixture");
const recent = "2026-12-19T20:00:00.000Z";
const old = "2026-12-01T20:00:00.000Z";
const now = Date.parse(recent);
const cutoff = now - 24 * 60 * 60 * 1_000;
const privateText = "SENTINEL_LABEL QUESTION ANSWER PATH NON_PR_URL STDERR";
const columns = ["pending", "running", "reviewing", "blocked", "completed"] as const;

it.effect(
  "loads only useful threads and the run evidence needed for requests, cards and claims",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const openLink = {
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
          syncedAt: recent,
        },
      };
      for (const [id, updatedAt, payload] of [
        ["omitted", old, { pullRequests: [{ ...openLink, source: "stack-dismissed" }] }],
        ["history", old, {}],
        [
          "runless",
          old,
          { creationSource: "provider", lineage: { relationshipToParent: "subagent" } },
        ],
        ["long", recent, {}],
        ["settled", old, { settledOverride: "settled", settledAt: recent }],
        ["settled-old", old, { settledOverride: "settled", settledAt: old }],
        ["failed", old, {}],
        ["open-pr", old, { pullRequests: [openLink] }],
        ["link", old, {}],
        ["relay", old, {}],
        ["other-project", recent, {}],
      ] as const) {
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${id}, ${id === "other-project" ? "outside" : "project"}, ${id}, 'codex', 'local', 'default',
          ${old}, ${updatedAt}, ${JSON.stringify({ ...payload, worktreePath: privateText })})
      `;
      }
      yield* sql`
      WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM numbers WHERE i < 2475)
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      SELECT printf('long-%04d', i), 'long', i, 'codex', CASE i WHEN 2475 THEN 'failed'
        WHEN 2474 THEN 'completed' WHEN 2473 THEN 'running' ELSE 'cancelled' END,
        strftime('%Y-%m-%dT%H:%M:%fZ', ${old}, printf('+%d seconds', i)),
        CASE i WHEN 2475 THEN ${recent} END, '{}'
      FROM numbers
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('omitted-run', 'omitted', 1, 'codex', 'completed', ${old}, ${old}, '{}'),
        ('history-run', 'history', 1, 'codex', 'completed', ${old}, ${old}, '{}'),
        ('settled-run', 'settled', 1, 'codex', 'failed', ${old}, ${old}, '{}'),
        ('settled-old-run', 'settled-old', 1, 'codex', 'failed', ${old}, ${old}, '{}'),
        ('failed-run', 'failed', 1, 'codex', 'interrupted', ${old}, ${old}, '{}')
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, root_node_id, kind, status, started_at, payload_json)
      VALUES ('request-node', 'long', 'long-0002', 'request-node', 'root_turn', 'failed', ${old}, '{}'),
        ('native-node', 'runless', NULL, 'native-node', 'root_turn', 'running', ${old}, '{}')
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('request', 'long', 'request-node', 'user_input', 'pending', ${recent},
        ${JSON.stringify({ responseCapability: { type: "not_resumable", reason: privateText }, answers: privateText })})
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('secret', 'long', 'long-2473', 1, 'secret_request', 'waiting', ${old},
        ${JSON.stringify({ secretStatus: "pending", label: privateText })}),
        ('link-card', 'link', NULL, 1, 'link_request', 'waiting', ${old},
        ${JSON.stringify({ url: privateText })}),
        ('previous-link', 'long', NULL, 2, 'link_request', 'waiting', ${old}, '{}')
    `;
      yield* sql`
      INSERT INTO g3_desk_card_relays
        (environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation, card_kind,
         origin_id, origin_revision, desk_thread_id, desk_generation, state, fallback_deadline_at, updated_at)
      VALUES (${environmentId}, 'handoff', 'project', 'item', 'relay', 'worker', 'relayed_question',
        'origin', 1, 'desk', 1, 'attached_to_desk', 0, ${old})
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json)
      VALUES ('pt-long', 'long', 'codex', 'codex', 'active', ${recent}, '{}')
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET provider_thread_id = 'pt-long'
      WHERE run_id = 'long-2473'
    `;
      const input = {
        environmentId,
        projectIds: [ProjectId.make("project")],
        cutoff,
        now,
        claims: Array.from({ length: 2000 }, (_, index) => ({
          workerThreadId: ThreadId.make(index === 0 ? "history" : "long"),
          runId: RunId.make(index === 0 ? "history-run" : "long-0001"),
          pr: null,
          repo: "owner/repo",
        })),
      };
      const data = yield* loadOperationsData(input);
      expect(data.coverage).toBe("covered");
      expect(data.count).toBe(8);
      expect(data.threads.map(({ threadId }) => threadId)).toEqual([
        "long",
        "history",
        "failed",
        "link",
        "open-pr",
        "relay",
        "runless",
        "settled",
      ]);
      const long = data.threads.find(({ threadId }) => threadId === "long")!;
      expect(long.provider).toBe("codex");
      expect(data.threads.find(({ threadId }) => threadId === "history")?.provider).toBe("unknown");
      expect(long.runs.map(({ runId }) => runId)).toEqual([
        "long-2474",
        "long-2473",
        "long-0002",
        "long-0001",
      ]);
      expect(long.runs.at(-1)?.createdAt).toBe("2026-12-01T20:00:01.000Z");
      expect(data.requests).toMatchObject([{ requestId: "request", runId: "long-0002" }]);
      expect(data.turnItems.map(({ requestId }) => requestId)).toEqual(["link-card", "secret"]);
      expect(JSON.stringify(data)).not.toContain(privateText);

      const decisions = yield* pendingCardsProjection({ environmentId, ...data, now });
      expect(decisions.pending.map(({ requestId }) => requestId).sort()).toEqual([
        "handoff",
        "link-card",
        "secret",
      ]);
      expect(decisions.blockersByThread.get(long.threadId)).toBe("pending_decision_blocking");
      const work = kanbanProjection({
        ...data,
        board: null,
        cutoff,
        decisions: new Map([[environmentId, decisions]]),
      });
      expect(blockersProjection(work).map(({ reasonCode }) => reasonCode)).toContain(
        "linked_pr_checks_failed",
      );
      expect(workersProjection(work, now).map(({ threadId }) => threadId)).toContain("runless");
      expect(work.page("completed").items).toMatchObject([{ threadRef: { threadId: "settled" } }]);

      const full = kanbanProjection({
        threads: [
          ...data.threads,
          {
            ...long,
            threadId: ThreadId.make("omitted"),
            updatedAt: old,
            runs: [
              {
                runId: RunId.make("omitted-run"),
                status: "completed",
                createdAt: old,
                updatedAt: old,
              },
            ],
          },
          {
            ...long,
            threadId: ThreadId.make("settled-old"),
            updatedAt: old,
            settledAt: old,
            settled: true,
            runs: [
              {
                runId: RunId.make("settled-old-run"),
                status: "failed",
                createdAt: old,
                updatedAt: old,
              },
            ],
          },
        ],
        linkedPrs: data.linkedPrs,
        board: null,
        cutoff,
        decisions: new Map([[environmentId, decisions]]),
      });
      expect(columns.map((column) => full.page(column))).toEqual(
        columns.map((column) => work.page(column)),
      );
      expect(workersProjection(full, now)).toEqual(workersProjection(work, now));
      expect(blockersProjection(full)).toEqual(blockersProjection(work));

      for (const [reviewDecision, checksState, pendingReason] of [
        ["approved", "passing", "idle_open_pr_approved"],
        [null, null, "idle_open_pr_unreviewed"],
      ] as const) {
        yield* sql`
          UPDATE orchestration_v2_projection_threads SET payload_json = ${JSON.stringify({
            pullRequests: [
              { ...openLink, snapshot: { ...openLink.snapshot, reviewDecision, checksState } },
            ],
          })} WHERE thread_id = 'open-pr'
        `;
        const idle = yield* loadOperationsData(input);
        const pending = yield* pendingCardsProjection({ ...idle, environmentId, now });
        const kanban = kanbanProjection({ ...idle, cutoff, board: null });
        const totals = overviewTotals(
          idle,
          kanban,
          pending,
          [],
          () => true,
        )(ProjectId.make("project"));
        expect(kanban.page("pending").items).toContainEqual(
          expect.objectContaining({
            threadRef: { threadId: "open-pr", environmentId },
            pendingReason,
            prRef: expect.objectContaining({ checksState, headVerification: "unknown" }),
          }),
        );
        expect(totals.progress?.pending).toBe(work.page("pending").totalCount + 1);
        expect(totals.progress?.pending).toBe(kanban.page("pending").totalCount);
      }

      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'secret'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted' WHERE run_id = 'long-2473'`;
      const withoutSecret = yield* loadOperationsData(input);
      const reconciled = yield* pendingCardsProjection({ environmentId, ...withoutSecret, now });
      expect(reconciled.blockersByThread.has(long.threadId)).toBe(false);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "reports partial coverage and withholds the count when the candidate cap is reached",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
      WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM numbers WHERE i < 8193)
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      SELECT printf('thread-%05d', i), 'project', 'Title', 'codex', 'local', 'default', ${old}, ${recent}, '{}'
      FROM numbers
    `;
      const data = yield* loadOperationsData({ environmentId, cutoff, now, claims: [] });
      expect(data).toMatchObject({ coverage: "partial", count: null });
      expect(data.threads).toHaveLength(8192);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect.each([
  ["non-ASCII repo", "other", old, null, "open", "running", recent, "blocked"],
  ["archived failing", "project", old, null, "open", "running", recent, "blocked"],
  ["other project failing", "other", null, null, "open", "running", recent, "blocked"],
  [
    "recently finished",
    "project",
    null,
    null,
    "merged",
    "done",
    "2026-12-19T19:00:00.000Z",
    "completed",
  ],
  ["aged out", "project", null, null, "merged", "done", "2026-12-16T20:00:00.000Z", null],
  ["deleted link", "project", null, old, "open", "running", recent, "pending"],
  ["selected link", "project", null, null, "open", "running", recent, "blocked"],
  ["bound deleted linker", "project", null, old, "open", "running", recent, "pending"],
] as const)(
  "loads a claim's linked PR: %s",
  ([name, project, archivedAt, deletedAt, state, status, updatedAt, column]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const link = {
        host: "GitHub.COM",
        repository: name === "non-ASCII repo" ? "Owner/Kepo" : "Owner/Repo",
        number: 12,
        url: "https://github.com/owner/repo/pull/12",
        source: "manual",
        snapshot: { state, title: "PR", isDraft: false, checksState: "failing", syncedAt: recent },
      };
      const pullRequests =
        name === "other project failing"
          ? [link, { ...link, repository: "owner/another-repo" }]
          : [link];
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES ('linker', ${project}, 'Linker', 'codex', 'local', 'default',
              ${old}, '2026-12-16T20:00:00.000Z', ${archivedAt}, ${deletedAt}, ${JSON.stringify({ pullRequests })})
    `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('worker', 'project', 'Worker', 'codex', 'local', 'default', ${old}, ${old}, '{}')
      `;
      const projectId = ProjectId.make("project");
      const claim = {
        environmentId,
        owningProjectId: projectId,
        taskId: "task",
        pickId: "pick",
        repo: name === "non-ASCII repo" ? "owner/kepo" : "owner/repo",
        pr: name === "other project failing" ? link.url : "#12",
        status,
        createdAt: updatedAt,
        updatedAt,
        workerThreadId: ThreadId.make("worker"),
        runId: null,
      };
      const claims =
        name === "bound deleted linker"
          ? [
              claim,
              { ...claim, pickId: "deleted", workerThreadId: ThreadId.make("linker"), pr: null },
            ]
          : [claim];
      const data = yield* loadOperationsData({
        environmentId,
        projectIds: [projectId],
        cutoff,
        now,
        claims,
      });
      const work = kanbanProjection({ ...data, cutoff, board: { claims, stale: [] } });
      if (column === null) {
        expect(columns.flatMap((key) => work.page(key).items)).toEqual([]);
        expect(work.droppedUnresolvedWorkItems).toBe(0);
      } else {
        expect(work.page(column).items).toContainEqual(
          expect.objectContaining({
            pickId: "pick",
            ...(column === "blocked" && { blockerCode: "linked_pr_checks_failed" }),
            ...(column === "pending" && { pendingReason: "unknown_source_state" }),
          }),
        );
      }
      expect(data.linkedPrs).toHaveLength(deletedAt === null ? 1 : 0);
      expect(data.threads.map(({ threadId }) => threadId)).toEqual(
        name === "bound deleted linker"
          ? ["linker", "worker"]
          : name === "selected link"
            ? ["worker", "linker"]
            : ["worker"],
      );
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("selects old threads by independent work evidence and reconciles waiting cards", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const middle = "2026-12-02T20:00:00.000Z";
    const open = {
      host: "github.com",
      repository: "owner/repo",
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      source: "manual",
    };
    const cases = [
      { id: "active", run: "running" },
      { id: "queued", run: "queued" },
      { id: "request", request: true },
      { id: "secret", run: "waiting", item: "secret_request" },
      { id: "old-secret", run: "completed", item: "secret_request", omitted: true },
      { id: "waiting-link", item: "link_request" },
      { id: "authored", item: "link_request", message: { createdBy: "user" }, omitted: true },
      {
        id: "scheduled",
        item: "link_request",
        message: { createdBy: "user", scheduledTaskId: "task" },
      },
      { id: "completed", item: "link_request", run: "completed", omitted: true },
      {
        id: "legacy-compact",
        item: "link_request",
        run: "completed",
        message: { text: "\u00a0/COMPACT\t", createdBy: "agent", creationSource: "server" },
      },
      {
        id: "marked-compact",
        item: "link_request",
        run: "completed",
        message: { text: "/compact", idleCompaction: {} },
      },
      {
        id: "compact-attachment",
        item: "link_request",
        run: "completed",
        omitted: true,
        message: { text: "/compact", idleCompaction: {}, attachments: ["attachment"] },
      },
      {
        id: "runless",
        payload: { creationSource: "provider", lineage: { relationshipToParent: "subagent" } },
        node: true,
      },
      { id: "unsynced-pr", payload: { pullRequests: [open] } },
      {
        id: "open-pr",
        payload: {
          pullRequests: [
            {
              ...open,
              snapshot: { state: "open", title: "Open", isDraft: false, syncedAt: recent },
            },
          ],
        },
      },
      { id: "relay", relay: environmentId },
      { id: "foreign-relay", relay: "other-env", omitted: true },
      { id: "recent-worker", run: "completed", recentRun: true },
      { id: "no-settle-time", run: "failed", payload: { settledOverride: "settled" } },
      { id: "settled-at-only", run: "failed", payload: { settledAt: recent } },
      { id: "old-settled-at", run: "failed", payload: { settledAt: middle }, omitted: true },
      { id: "unsettled-failure", run: "failed" },
      { id: "claim", claim: true },
      { id: "archived", run: "running", archived: true, omitted: true },
      { id: "deleted", run: "running", deleted: true, omitted: true },
    ] satisfies ReadonlyArray<{
      id: string;
      run?: string;
      request?: boolean;
      item?: string;
      omitted?: boolean;
      message?: object;
      payload?: object;
      node?: boolean;
      relay?: string;
      recentRun?: boolean;
      claim?: boolean;
      archived?: boolean;
      deleted?: boolean;
    }>;
    for (const row of cases) {
      const { id } = row;
      const runId = `run-${id}`;
      const messageId = `message-${id}`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, archived_at, deleted_at, payload_json)
        VALUES (${id}, 'project', ${id}, 'codex', 'local', 'default', ${old}, ${old},
          ${row.archived ? old : null}, ${row.deleted ? old : null}, ${JSON.stringify(row.payload ?? {})})
      `;
      if (row.run)
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${runId}, ${id}, 1, 'codex', ${row.run}, ${middle},
          ${row.recentRun ? recent : null}, ${JSON.stringify({ userMessageId: messageId })})
      `;
      if (row.message)
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${messageId}, ${id}, 'user', 0, ${middle}, ${middle}, ${JSON.stringify(row.message)})
      `;
      if (row.item)
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, ${id}, ${row.run ? runId : null}, 1, ${row.item}, 'waiting', ${old},
          '{"secretStatus":"pending"}')
      `;
      if (row.node)
        yield* sql`
        INSERT INTO orchestration_v2_projection_nodes
          (node_id, thread_id, root_node_id, kind, status, started_at, payload_json)
        VALUES (${id}, ${id}, ${id}, 'root_turn', 'running', ${old}, '{}')
      `;
      if (row.request)
        yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES (${id}, ${id}, 'node', 'user_input', 'pending', ${old},
          '{"responseCapability":{"type":"message"}}')
      `;
      if (row.relay)
        yield* sql`
        INSERT INTO g3_desk_card_relays
          (environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation, card_kind,
           origin_id, origin_revision, desk_thread_id, desk_generation, state, fallback_deadline_at, updated_at)
        VALUES (${row.relay}, ${id}, 'project', ${id}, ${id}, 'worker', 'relayed_question',
          ${id}, 1, 'desk', 1, 'attached_to_desk', 0, ${old})
      `;
    }
    const input = {
      environmentId,
      cutoff,
      now,
      claims: cases
        .filter((row) => row.claim)
        .map(({ id }) => ({
          workerThreadId: ThreadId.make(id),
          runId: null,
          repo: "owner/repo",
          pr: null,
        })),
    };
    const data = yield* loadOperationsData(input);
    const expected = cases
      .filter((row) => !row.omitted && !row.claim)
      .map(({ id }) => id)
      .sort();
    expect(data.threads.map(({ threadId }) => threadId)).toEqual(["claim", ...expected]);
    expect(data.turnItems.map(({ threadId }) => threadId)).toEqual([
      "legacy-compact",
      "marked-compact",
      "scheduled",
      "secret",
      "waiting-link",
    ]);
    expect(
      data.threads.find(({ threadId }) => threadId === "recent-worker")?.runs[0]?.updatedAt,
    ).toBe(recent);
    expect(data.relayCandidatesComplete).toBe(true);

    yield* sql`DROP TABLE g3_desk_card_relays`;
    const noRelay = yield* loadOperationsData(input);
    expect(noRelay).toMatchObject({ coverage: "covered", relayCandidatesComplete: false });
    expect(noRelay.threads.map(({ threadId }) => threadId)).toEqual([
      "claim",
      ...expected.filter((id) => id !== "relay"),
    ]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("reports partial coverage when the request row cap is reached", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('requests', 'project', 'Requests', 'codex', 'local', 'default', ${old}, ${old}, '{}')
    `;
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 32769)
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      SELECT printf('request-%05d', i), 'requests', 'node', 'user_input', 'pending', ${old},
        '{"responseCapability":{"type":"message"}}' FROM n
    `;
    const data = yield* loadOperationsData({ environmentId, cutoff, now, claims: [] });
    expect(data).toMatchObject({ coverage: "partial", count: null });
    expect(data.requests).toHaveLength(32768);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("marks coverage partial when linked PR rows exceed the cap", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const pullRequests = Array.from({ length: 32_769 }, (_, index) => ({
      host: "github.com",
      repository: "owner/repo",
      number: index + 1,
      url: `https://github.com/owner/repo/pull/${index + 1}`,
      source: "manual",
      snapshot: null,
    }));
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('linker', 'project', 'Linker', 'codex', 'local', 'default',
        ${recent}, ${recent}, ${JSON.stringify({ pullRequests })})`;
    const data = yield* loadOperationsData({ environmentId, cutoff, now, claims: [] });
    expect(data).toMatchObject({ coverage: "partial", count: null });
    expect(data.linkedPrs).toHaveLength(32_768);

    const foreign = yield* loadOperationsData({
      environmentId,
      cutoff,
      now,
      projectIds: [ProjectId.make("outside")],
      claims: pullRequests.map(({ number }) => ({
        pr: number,
        repo: "owner/repo",
        workerThreadId: null,
        runId: null,
      })),
    });
    expect(foreign).toMatchObject({ coverage: "partial", count: null });
    expect(foreign.linkedPrs).toHaveLength(32_768);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

const projectP = ProjectId.make("p");
const projectX = ProjectId.make("x");
const pr7 = {
  host: "github.com",
  repository: "owner/repo",
  number: 7,
  url: "https://github.com/Owner/Repo/pull/7",
  source: "manual",
};
const open7 = {
  ...pr7,
  snapshot: {
    state: "open",
    title: "Open",
    isDraft: false,
    syncedAt: old,
    reviewDecision: "review-required",
  },
  watch: { headSha: "local-head" },
};

it.effect.each([
  { copies: 1, tied: false },
  { copies: 1, tied: true },
  { copies: 32_769, tied: false },
])(
  "uses one PR snapshot across projects ($copies older foreign copies, tied: $tied)",
  ({ copies, tied }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const merged = {
        ...pr7,
        url: "https://github.com/owner/repo/pull/7",
        snapshot: { ...open7.snapshot, state: "merged", title: "Merged", syncedAt: recent },
        watch: { headSha: "foreign-head" },
      };
      const local = tied ? { ...open7, snapshot: { ...open7.snapshot, syncedAt: recent } } : open7;
      const newer = "2026-12-20T20:00:00.000Z";
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('z-local', ${projectP}, '', 'codex', 'local', 'default', ${old}, ${recent},
              ${JSON.stringify({ settledAt: recent, pullRequests: [local] })}),
        ('x-live', ${projectX}, 'Live', 'codex', 'local', 'default', ${old}, ${recent},
              ${JSON.stringify({ pullRequests: [merged] })}),
        ('x-missing', ${projectX}, 'Missing', 'codex', 'local', 'default', ${old}, ${recent},
              ${JSON.stringify({ pullRequests: [{ ...pr7, snapshot: null }] })}),
        ('x-incomplete', ${projectX}, 'Incomplete', 'codex', 'local', 'default', ${old}, ${old},
              ${JSON.stringify({ pullRequests: [{ ...merged, snapshot: { ...merged.snapshot, title: undefined, syncedAt: newer } }] })}),
        ('x-dismissed', ${projectX}, 'Dismissed', 'codex', 'local', 'default', ${old}, ${old},
              ${JSON.stringify({ pullRequests: [{ ...merged, source: "stack-dismissed", snapshot: { ...merged.snapshot, syncedAt: newer } }] })}),
        ('y-submillis', ${projectX}, 'Submillis', 'codex', 'local', 'default', ${old}, ${old},
              ${JSON.stringify({ pullRequests: tied ? [{ ...local, snapshot: { ...local.snapshot, syncedAt: recent.replace(".000Z", ".0009Z") } }] : [] })}),
        ('x-unrelated', ${projectX}, 'Unrelated', 'codex', 'local', 'default', ${old}, ${recent},
              ${JSON.stringify({ pullRequests: [{ ...merged, repository: "other/repo", snapshot: { ...merged.snapshot, state: "open" } }] })})
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('done', 'z-local', 1, 'codex', 'completed', ${old}, ${recent}, '{}'),
        ('live', 'x-live', 1, 'codex', 'running', ${recent}, NULL, '{}')
    `;
      yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${copies})
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      SELECT printf('a-old-%05d', i), ${projectX}, 'Old', 'codex', 'local', 'default', ${old}, ${old},
        ${JSON.stringify({ pullRequests: [{ ...merged, snapshot: { ...merged.snapshot, syncedAt: old } }] })}
      FROM n
    `;
      const claim = {
        environmentId,
        owningProjectId: projectX,
        taskId: "task",
        pickId: "pick",
        repo: pr7.repository,
        pr: 7,
        status: "running",
        updatedAt: recent,
        createdAt: recent,
        workerThreadId: null,
        runId: null,
      };
      const results = [];
      for (const projectIds of [[projectP], undefined]) {
        const claims = copies === 1 ? [] : [claim];
        const data = yield* loadOperationsData({
          environmentId,
          cutoff,
          now,
          claims,
          ...(projectIds && { projectIds }),
        });
        expect(data.coverage).toBe("covered");
        const decisions = yield* pendingCardsProjection({ ...data, environmentId, now });
        const board = kanbanProjection({
          ...data,
          cutoff,
          board: { claims, stale: [] },
          projectId: projectIds?.[0],
        });
        let evidenceLookups = 0;
        const trackedBoard = {
          ...board,
          pullRequestEvidence: (envId: EnvironmentId, key: string) => {
            evidenceLookups++;
            return board.pullRequestEvidence(envId, key);
          },
        };
        const totals = overviewTotals(data, trackedBoard, decisions, claims, () => true)(projectP);
        expect(evidenceLookups).toBe(1);
        const cards = columns
          .flatMap((column) => board.page(column).items)
          .filter((card) => card.projectId === projectP);
        results.push({ totals, cards });
      }
      expect(results[1]).toEqual(results[0]);
      for (const { totals, cards } of results) {
        expect(totals).toMatchObject({
          linkedOpenPrCount: 0,
          linkedPrChecksSummary: { passing: 0, failing: 0, pending: 0, unknown: 0 },
        });
        expect(cards).toMatchObject([
          {
            column: "completed",
            title: "Merged",
            prRef: {
              state: "merged",
              syncedAt: recent,
              url: pr7.url,
              lastObservedHeadSha: "local-head",
              headObservedAt: local.snapshot.syncedAt,
            },
          },
        ]);
      }

      if (copies > 1) {
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'x-live'`;
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.pullRequests[0].snapshot.syncedAt', ${recent})
        WHERE thread_id = 'z-local'
      `;
        const data = yield* loadOperationsData({
          environmentId,
          cutoff,
          now,
          claims: [claim],
          projectIds: [projectP],
        });
        expect(data.coverage).toBe("covered");
        const board = kanbanProjection({
          ...data,
          cutoff,
          board: { claims: [claim], stale: [] },
          projectId: projectP,
        });
        expect(board.page("reviewing").items).toMatchObject([
          { threadRef: { threadId: "z-local" }, prRef: { state: "open", url: pr7.url } },
        ]);
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.pullRequests[0].repository', 'é/' || thread_id)
          WHERE thread_id LIKE 'a-old-%'
        `;
        const overflow = yield* loadOperationsData({
          environmentId,
          cutoff,
          now,
          claims: [],
          projectIds: [projectP],
        });
        expect(overflow).toMatchObject({ coverage: "partial", count: null });
      }
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("keeps a foreign board's archived PR out of its thread owner's totals", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("archive");
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, archived_at, payload_json)
      VALUES (${threadId}, ${projectP}, 'Archive', 'codex', 'local', 'default', ${old}, ${old}, ${old},
        ${JSON.stringify({ pullRequests: [open7] })})
    `;
    const claim = {
      environmentId,
      owningProjectId: projectX,
      taskId: "task",
      pickId: "pick",
      repo: pr7.repository,
      pr: null,
      status: "running",
      updatedAt: recent,
      createdAt: recent,
      workerThreadId: threadId,
      runId: null,
    };
    for (const claims of [[], [claim], [{ ...claim, owningProjectId: projectP }]]) {
      const data = yield* loadOperationsData({ environmentId, cutoff, now, claims });
      const decisions = yield* pendingCardsProjection({ ...data, environmentId, now });
      const board = kanbanProjection({ ...data, cutoff, board: { claims, stale: [] } });
      const totals = overviewTotals(data, board, decisions, claims, () => true);
      expect(totals(projectP).linkedOpenPrCount).toBe(
        claims[0]?.owningProjectId === projectP ? 1 : 0,
      );
      expect(totals().linkedOpenPrCount).toBe(claims.length);
    }
    const claims = [{ ...claim, pr: 7 }];
    const data = yield* loadOperationsData({ environmentId, cutoff, now, claims });
    const decisions = yield* pendingCardsProjection({ ...data, environmentId, now });
    const board = kanbanProjection({ ...data, cutoff, board: { claims, stale: [] } });
    const totals = overviewTotals(data, board, decisions, claims, () => true);
    expect(totals(projectP).linkedOpenPrCount).toBe(0);
    expect(totals(projectX).linkedOpenPrCount).toBe(1);
    expect(totals().linkedOpenPrCount).toBe(1);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
