import {
  ProviderDriverKind,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isIdleCompactionMessage } from "../orchestration-v2/idleCompactionSql.ts";
import { claimPullRequestKey, type kanbanProjection } from "./projections/kanbanProjection.ts";
import type { pendingCardsProjection } from "./projections/pendingCardsProjection.ts";
import { pullRequestKey } from "./projections/workItemBucketing.ts";

type Kanban = Parameters<typeof kanbanProjection>[0];
type Cards = Parameters<typeof pendingCardsProjection>[0];
type Thread = Kanban["threads"][number];
type Run = Thread["runs"][number];
type Claim = Pick<
  NonNullable<Kanban["board"]>["claims"][number],
  "workerThreadId" | "runId" | "repo" | "pr"
>;
type Request = Cards["requests"][number];
type TurnItem = Cards["turnItems"][number];
type Link = NonNullable<Kanban["linkedPrs"]>[number]["link"];
type ThreadRow = Pick<
  Thread,
  | "threadId"
  | "projectId"
  | "title"
  | "updatedAt"
  | "archivedAt"
  | "deletedAt"
  | "settledAt"
  | "runlessStatus"
> & {
  readonly driver: ProviderDriverKind | null;
  readonly instanceId: ProviderInstanceId;
  readonly model: string | null;
  readonly effort: string | null;
  readonly branch: string | null;
  readonly parentThreadId: ThreadId | null;
  readonly isProjectLead: 0 | 1 | null;
  readonly currentRunId: RunId | null;
  readonly settled: 0 | 1;
  readonly independentlySelected: 0 | 1;
  readonly bound: 0 | 1;
};
type LinkRow = Pick<Link, "host" | "repository" | "number" | "url" | "source"> & {
  readonly threadId: ThreadId;
  readonly state: NonNullable<Link["snapshot"]>["state"] | null;
  readonly title: string | null;
  readonly isDraft: 0 | 1 | null;
  readonly syncedAt: string | null;
  readonly checksState: NonNullable<Link["snapshot"]>["checksState"];
  readonly reviewDecision: NonNullable<Link["snapshot"]>["reviewDecision"];
  readonly headSha: NonNullable<Link["watch"]>["headSha"] | null;
};

function linkSnapshotTime(row: LinkRow) {
  const time =
    row.state === null || row.title === null || row.isDraft === null
      ? Number.NaN
      : Date.parse(row.syncedAt ?? "");
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

const threadLimit = 8_192;
const rowLimit = 32_768;
const activeRuns = "('preparing', 'starting', 'running', 'waiting')";
const unknownDriver = ProviderDriverKind.make("unknown");
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const loadOperationsData = Effect.fn("OperationsLoader.load")(
  function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectIds?: readonly ProjectId[];
    readonly now: number;
    readonly cutoff: number;
    readonly claims: readonly Claim[];
    readonly providerDrivers?: ReadonlyMap<ProviderInstanceId, ProviderDriverKind>;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const { environmentId } = input;
    const cutoff = DateTime.formatIso(DateTime.makeUnsafe(input.cutoff));
    const workerCutoff = DateTime.formatIso(DateTime.makeUnsafe(input.now - 2 * 60 * 60 * 1_000));
    const bindings = encodeJson(
      input.claims.flatMap(({ workerThreadId, runId }) =>
        workerThreadId === null ? [] : [[workerThreadId, runId]],
      ),
    );
    const active = sql.literal(activeRuns);
    const newest = sql`ORDER BY r.requested_at DESC, r.ordinal ASC LIMIT 1`;
    const isBound = sql`t.thread_id IN (SELECT thread_id FROM bound)`;
    const waiting = sql`
    i.status = 'waiting' AND i.type IN ('link_request', 'secret_request') AND (
      (i.type = 'secret_request' AND json_extract(i.payload_json, '$.secretStatus') = 'pending'
        AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
                    WHERE r.run_id = i.run_id AND r.thread_id = i.thread_id AND r.status IN ${active}))
      OR (i.type = 'link_request'
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = i.thread_id AND r.status = 'completed'
            AND r.requested_at > coalesce(json_extract(i.payload_json, '$.startedAt'), i.updated_at)
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages m
              WHERE m.message_id = json_extract(r.payload_json, '$.userMessageId')
                AND ${isIdleCompactionMessage(sql, "m")}
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages m
          WHERE m.thread_id = i.thread_id AND m.role = 'user'
            AND m.updated_at > coalesce(json_extract(i.payload_json, '$.startedAt'), i.updated_at)
            AND json_extract(m.payload_json, '$.createdBy') = 'user'
            AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
            AND NOT ${isIdleCompactionMessage(sql, "m")}
        ))
    )
  `;
    const liveRelays = yield* sql<{ threadId: ThreadId }>`
    SELECT DISTINCT pm_thread_id AS threadId FROM g3_desk_card_relays
    WHERE environment_id = ${environmentId}
      AND state NOT IN ('acknowledged', 'declined', 'expired', 'cancelled', 'orphaned', 'cancelled_for_option_a')
    ORDER BY pm_thread_id
    LIMIT ${rowLimit + 1}
  `.pipe(Effect.orElseSucceed(() => null));

    const foundThreads = yield* sql<ThreadRow>`
    WITH bound AS MATERIALIZED (
      SELECT DISTINCT json_extract(value, '$[0]') AS thread_id FROM json_each(${bindings})
    ), facts AS MATERIALIZED (
      SELECT t.thread_id, t.updated_at, t.deleted_at, t.archived_at,
        ${isBound} AS bound,
        json_extract(t.payload_json, '$.settledAt') AS settled_at,
        (json_extract(t.payload_json, '$.settledOverride') = 'settled'
          OR json_extract(t.payload_json, '$.settledAt') IS NOT NULL) IS TRUE AS settled,
        CASE WHEN json_extract(t.payload_json, '$.creationSource') = 'provider'
          AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          THEN (SELECT CASE WHEN n.status IN ('pending', 'running', 'waiting') THEN n.status END
                    FROM orchestration_v2_projection_nodes n
                WHERE n.thread_id = t.thread_id AND n.kind = 'root_turn' AND n.run_id IS NULL
                  AND n.status IN ('pending', 'starting', 'running', 'waiting')
                ORDER BY n.started_at DESC, n.node_id DESC LIMIT 1)
        END AS runless_status,
        coalesce(
          (SELECT r.run_id FROM orchestration_v2_projection_runs r
           WHERE r.thread_id = t.thread_id AND r.status IN ${active} ${newest}),
          (SELECT r.run_id FROM orchestration_v2_projection_runs r
           WHERE r.thread_id = t.thread_id ${newest})
        ) AS current_run_id
      FROM orchestration_v2_projection_threads t
      WHERE ${isBound} OR (t.deleted_at IS NULL
        ${
          input.projectIds === undefined
            ? sql``
            : sql`AND t.project_id IN (SELECT value FROM json_each(${encodeJson(input.projectIds)}))`
        })
    ), candidates AS (
    SELECT t.thread_id AS threadId, t.project_id AS projectId, substr(t.title, 1, 160) AS title,
      coalesce(t.provider_instance_id, t.default_provider) AS instanceId, pt.driver,
      t.updated_at AS updatedAt, t.archived_at AS archivedAt,
      t.deleted_at AS deletedAt, f.settled_at AS settledAt, f.runless_status AS runlessStatus,
      f.current_run_id AS currentRunId, f.settled,
      json_extract(t.payload_json, '$.modelSelection.model') AS model,
      coalesce(
        json_extract(t.payload_json, '$.modelSelection.options.effort'),
        json_extract(t.payload_json, '$.modelSelection.options.reasoningEffort'),
        (SELECT json_extract(option.value, '$.value')
         FROM json_each(t.payload_json, '$.modelSelection.options') option
         WHERE CASE WHEN option.type = 'object' THEN json_extract(option.value, '$.id') END
           IN ('effort', 'reasoningEffort')
         LIMIT 1)
      ) AS effort,
      json_extract(t.payload_json, '$.branch') AS branch,
      json_extract(t.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
      p.lead_thread_id = f.thread_id AS isProjectLead, f.bound,
      (f.deleted_at IS NULL AND (f.updated_at >= ${cutoff} OR f.settled_at >= ${cutoff}
      OR (f.archived_at IS NULL AND (
        f.runless_status IN ('pending', 'running', 'waiting') OR
        current.status IN ('queued', 'preparing', 'starting', 'running', 'waiting') OR
        coalesce(current.completed_at, json_extract(current.payload_json, '$.startedAt'),
                 current.requested_at) >= ${workerCutoff} OR
        ((NOT f.settled OR f.settled_at IS NULL) AND current.status IN ('failed', 'interrupted', 'rolled_back')) OR
        EXISTS (
          SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') pr
          WHERE json_extract(pr.value, '$.source') IS NOT 'stack-dismissed'
            AND (json_extract(pr.value, '$.snapshot.state') IS NULL
                 OR json_extract(pr.value, '$.snapshot.state') = 'open')
        ) OR f.thread_id IN (SELECT value FROM json_each(${encodeJson(
          (liveRelays ?? []).slice(0, rowLimit).map(({ threadId }) => threadId),
        )})) OR
        EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests q
                WHERE q.thread_id = f.thread_id AND q.status = 'pending') OR
        EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
                WHERE i.thread_id = f.thread_id AND i.type = 'link_request' AND ${waiting})
      )))) IS TRUE AS independentlySelected
    FROM facts f JOIN orchestration_v2_projection_threads t USING (thread_id)
    LEFT JOIN projection_projects p ON p.project_id = t.project_id
    LEFT JOIN orchestration_v2_projection_runs current ON current.run_id = f.current_run_id
    LEFT JOIN orchestration_v2_projection_provider_threads pt
      ON pt.provider_thread_id = coalesce(current.provider_thread_id, t.active_provider_thread_id)
    )
    SELECT * FROM candidates WHERE bound OR independentlySelected
    ORDER BY bound DESC, updatedAt DESC, threadId ASC
    LIMIT ${threadLimit + 1}
  `;

    const threads = foundThreads.slice(0, threadLimit);
    const selected = encodeJson(
      threads.map(({ threadId, currentRunId }) => [threadId, currentRunId]),
    );
    const selectedThreads = sql`
    SELECT json_extract(value, '$[0]') AS thread_id, json_extract(value, '$[1]') AS current_run_id
    FROM json_each(${selected})
  `;
    const requests = yield* sql<Omit<Request, "responseCapability"> & { capability: string }>`
    WITH selected AS MATERIALIZED (${selectedThreads})
    SELECT q.thread_id AS threadId, q.runtime_request_id AS requestId, q.kind, q.status,
      q.created_at AS createdAt, n.run_id AS runId,
      json_extract(q.payload_json, '$.responseCapability.type') AS capability
    FROM selected s JOIN orchestration_v2_projection_runtime_requests q USING (thread_id)
    LEFT JOIN orchestration_v2_projection_nodes n ON n.node_id = q.node_id AND n.thread_id = q.thread_id
    WHERE q.status = 'pending'
      AND q.kind IN ('user_input', 'command', 'file-read', 'file-change', 'mcp-elicitation', 'permission')
    ORDER BY q.thread_id, q.created_at, q.runtime_request_id
    LIMIT ${rowLimit + 1}
  `;
    const turnItems = yield* sql<Omit<TurnItem, "waitsOnUser">>`
    WITH selected AS MATERIALIZED (${selectedThreads})
    SELECT i.thread_id AS threadId, i.turn_item_id AS requestId, i.run_id AS runId,
      i.type AS kind, i.status,
      coalesce(json_extract(i.payload_json, '$.startedAt'), i.updated_at) AS createdAt,
      json_extract(i.payload_json, '$.secretStatus') AS secretStatus
    FROM selected JOIN orchestration_v2_projection_turn_items i USING (thread_id)
    WHERE ${waiting}
    ORDER BY i.thread_id, i.ordinal, i.turn_item_id
    LIMIT ${rowLimit + 1}
  `;
    const references = encodeJson([
      ...requests.slice(0, rowLimit).map(({ threadId, runId }) => [threadId, runId]),
      ...turnItems
        .slice(0, rowLimit)
        .filter(({ kind }) => kind === "secret_request")
        .map(({ threadId, runId }) => [threadId, runId]),
    ]);
    const runs = yield* sql<Run & { threadId: ThreadId }>`
    WITH selected AS MATERIALIZED (${selectedThreads}), evidence AS (
      SELECT thread_id, current_run_id AS run_id FROM selected
      UNION
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
      FROM json_each(${bindings})
      UNION
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
      FROM json_each(${references})
      UNION
      SELECT s.thread_id, (
        SELECT r.run_id FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = s.thread_id
          AND r.status IN ('preparing', 'starting', 'running', 'waiting', 'completed') ${newest}
      )
      FROM selected s
      WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests q
        WHERE q.thread_id = s.thread_id AND q.status = 'pending'
          AND json_extract(q.payload_json, '$.responseCapability.type') = 'not_resumable'
      )
    )
    SELECT r.thread_id AS threadId, r.run_id AS runId, r.status, r.requested_at AS createdAt,
      coalesce(r.completed_at, json_extract(r.payload_json, '$.startedAt'), r.requested_at) AS updatedAt
    FROM evidence e CROSS JOIN orchestration_v2_projection_runs r
    WHERE r.run_id = e.run_id AND r.thread_id = e.thread_id
    ORDER BY r.thread_id, r.requested_at DESC, r.ordinal ASC
    LIMIT ${rowLimit + 1}
  `;
    const claimedKeys = new Set(input.claims.map(claimPullRequestKey).filter((key) => key != null));
    const identity = sql`json_extract(pr.value, '$.host') AS host,
      json_extract(pr.value, '$.repository') AS repository, json_extract(pr.value, '$.number') AS number`;
    const details = sql`
      json_extract(pr.value, '$.url') AS url, json_extract(pr.value, '$.source') AS source,
      json_extract(pr.value, '$.snapshot.state') AS state,
      substr(json_extract(pr.value, '$.snapshot.title'), 1, 160) AS title,
      json_extract(pr.value, '$.snapshot.isDraft') AS isDraft,
      json_extract(pr.value, '$.snapshot.syncedAt') AS syncedAt,
      json_extract(pr.value, '$.snapshot.checksState') AS checksState,
      json_extract(pr.value, '$.snapshot.reviewDecision') AS reviewDecision,
      json_extract(pr.value, '$.watch.headSha') AS headSha
    `;
    const links = yield* sql<LinkRow>`
    WITH selected AS MATERIALIZED (${selectedThreads})
    SELECT t.thread_id AS threadId, ${identity}, ${details}
    FROM selected CROSS JOIN orchestration_v2_projection_threads t USING (thread_id)
    CROSS JOIN json_each(t.payload_json, '$.pullRequests') pr
    WHERE t.deleted_at IS NULL AND json_extract(pr.value, '$.source') IS NOT 'stack-dismissed'
    ORDER BY t.thread_id, pr.key
    LIMIT ${rowLimit + 1}
  `;
    const wanted = new Set(links.slice(0, rowLimit).map(pullRequestKey));
    for (const key of claimedKeys) wanted.add(key);
    const linkKey = sql`json_array(lower(host), lower(repository), number)`;
    const foreign =
      wanted.size === 0
        ? []
        : yield* sql<LinkRow>`
    WITH selected AS MATERIALIZED (${selectedThreads}), wanted AS MATERIALIZED (
      SELECT value AS key FROM json_each(${encodeJson([...wanted].slice(0, rowLimit))})
    ), wanted_numbers AS MATERIALIZED (
      SELECT DISTINCT json_extract(key, '$[2]') AS number FROM wanted
    ), candidates AS (
      SELECT t.thread_id AS threadId, pr.key AS ordinal, ${identity}, ${details}
      FROM orchestration_v2_projection_threads t
      CROSS JOIN json_each(t.payload_json, '$.pullRequests') pr
      WHERE t.deleted_at IS NULL AND t.thread_id NOT IN (SELECT thread_id FROM selected)
        AND (CASE WHEN json_valid(t.payload_json) THEN json_type(t.payload_json, '$.pullRequests[0]') END) IS NOT NULL
        AND json_extract(pr.value, '$.number') IN (SELECT number FROM wanted_numbers)
        AND json_extract(pr.value, '$.source') IS NOT 'stack-dismissed'
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY ${linkKey}
        ORDER BY CASE WHEN state IS NOT NULL AND title IS NOT NULL AND isDraft IS NOT NULL
          THEN unixepoch(syncedAt, 'subsec') END DESC, threadId, ordinal
      ) AS rank
      FROM candidates
      WHERE ${linkKey} IN (SELECT key FROM wanted)
        OR length(${linkKey}) <> length(CAST(${linkKey} AS BLOB))
    )
    SELECT threadId, host, repository, number, url, source, state, title, isDraft,
      syncedAt, checksState, reviewDecision, headSha
    FROM ranked WHERE rank = 1
    LIMIT ${rowLimit + 1}
  `;
    // SQLite folds ASCII only. Merge its Unicode candidates with the same key used by the projections.
    const foreignByKey = new Map<string, LinkRow>();
    for (const row of foreign.slice(0, rowLimit)) {
      const key = pullRequestKey(row);
      if (!wanted.has(key)) continue;
      const previous = foreignByKey.get(key);
      const observed = linkSnapshotTime(row);
      const prior = previous ? linkSnapshotTime(previous) : Number.NEGATIVE_INFINITY;
      if (
        !previous ||
        observed > prior ||
        (observed === prior && row.threadId < previous.threadId)
      ) {
        foreignByKey.set(key, row);
      }
    }

    const runsByThread = new Map<ThreadId, Run[]>();
    for (const { threadId, ...run } of runs.slice(0, rowLimit)) {
      const group = runsByThread.get(threadId);
      if (group) group.push(run);
      else runsByThread.set(threadId, [run]);
    }
    const coverage =
      foundThreads.length > threadLimit ||
      wanted.size > rowLimit ||
      [liveRelays ?? [], requests, turnItems, runs, links, foreign].some(
        (rows) => rows.length > rowLimit,
      )
        ? "partial"
        : "covered";
    return {
      coverage,
      count: coverage === "covered" ? threads.length : null,
      relayCandidatesComplete: liveRelays !== null && liveRelays.length <= rowLimit,
      threads: threads.map(
        ({
          model,
          effort,
          branch,
          driver,
          instanceId,
          parentThreadId,
          isProjectLead,
          settled,
          independentlySelected,
          bound: _bound,
          currentRunId: _,
          ...row
        }): Thread & { readonly independentlySelected: boolean } => ({
          ...row,
          environmentId,
          owningProjectId: row.projectId,
          provider: driver ?? input.providerDrivers?.get(instanceId) ?? unknownDriver,
          ...(typeof model === "string" && { model }),
          ...(typeof effort === "string" && { effort }),
          ...(branch !== null && { branch }),
          ...(parentThreadId !== null && { parentThreadId }),
          isProjectLead: isProjectLead === 1,
          settled: settled === 1,
          independentlySelected: independentlySelected === 1,
          runs: runsByThread.get(row.threadId) ?? [],
        }),
      ),
      requests: requests.slice(0, rowLimit).map(({ capability, ...row }): Request => ({
        ...row,
        responseCapability: { type: capability },
      })),
      turnItems: turnItems.slice(0, rowLimit).map((row): TurnItem => ({
        ...row,
        waitsOnUser: row.kind === "link_request",
      })),
      linkedPrs: [...links.slice(0, rowLimit), ...foreignByKey.values()].map(
        ({
          threadId,
          headSha,
          state,
          title,
          isDraft,
          syncedAt,
          checksState,
          reviewDecision,
          ...identity
        }) => ({
          environmentId,
          threadId,
          link: {
            ...identity,
            snapshot:
              state === null || title === null || isDraft === null || syncedAt === null
                ? null
                : { state, title, isDraft: isDraft === 1, syncedAt, checksState, reviewDecision },
            ...(headSha !== null && { watch: { headSha } }),
          } satisfies Link,
        }),
      ),
    };
  },
  (effect) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)).pipe(
      NodeSqliteClient.readOnly,
    ),
);
