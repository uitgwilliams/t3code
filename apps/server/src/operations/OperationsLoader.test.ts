import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { loadOperationsData } from "./OperationsLoader.ts";
import { blockersProjection } from "./projections/blockersProjection.ts";
import { kanbanProjection } from "./projections/kanbanProjection.ts";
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
      const input = {
        environmentId,
        projectId: ProjectId.make("project"),
        cutoff,
        now,
        providerDrivers: new Map([
          [ProviderInstanceId.make("codex"), ProviderDriverKind.make("codex")],
        ]),
        claims: Array.from({ length: 2000 }, (_, index) => ({
          workerThreadId: ThreadId.make(index === 0 ? "history" : "long"),
          runId: RunId.make(index === 0 ? "history-run" : "long-0001"),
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
