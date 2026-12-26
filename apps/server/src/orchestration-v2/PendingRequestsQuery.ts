import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpPendingRequest,
  OrchestratorMcpPendingRequestKind,
} from "@t3tools/contracts/orchestratorMcp";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export interface ThreadPendingRequestSummary {
  readonly count: number;
  readonly oldestCreatedAt: string | null;
}

export const EMPTY_PENDING_REQUEST_SUMMARY: ThreadPendingRequestSummary = {
  count: 0,
  oldestCreatedAt: null,
};

function pendingRequestKindForRuntimeRequest(
  kind: OrchestrationV2RuntimeRequest["kind"],
): OrchestratorMcpPendingRequestKind | null {
  switch (kind) {
    case "user_input":
      return "user-input";
    case "command":
    case "file-read":
    case "file-change":
    case "mcp-elicitation":
    case "permission":
      return "approval";
    case "dynamic_tool_call":
    case "auth_refresh":
      return null;
  }
}

interface SortablePendingRequest {
  readonly requestId: string;
  readonly kind: OrchestratorMcpPendingRequestKind;
  readonly createdAt: string;
  readonly createdAtMs: number;
}

function comparePendingRequests(
  left: Pick<SortablePendingRequest, "createdAtMs" | "requestId">,
  right: Pick<SortablePendingRequest, "createdAtMs" | "requestId">,
): number {
  if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
  if (left.requestId < right.requestId) return -1;
  if (left.requestId > right.requestId) return 1;
  return 0;
}

/**
 * Derive a thread's pending approval, user-input and secret requests from a single
 * projection read so `pendingRequests` and `pendingRequestCount` stay consistent.
 */
export function pendingRequestsFromRecords(projection: {
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
  readonly runtimeRequests: ReadonlyArray<
    Pick<OrchestrationV2RuntimeRequest, "id" | "kind" | "status" | "createdAt">
  >;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
}): Array<OrchestratorMcpPendingRequest> {
  const entries: Array<SortablePendingRequest> = [];

  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    const kind = pendingRequestKindForRuntimeRequest(request.kind);
    if (kind === null) continue;
    entries.push({
      requestId: request.id,
      kind,
      createdAt: DateTime.formatIso(request.createdAt),
      createdAtMs: DateTime.toEpochMillis(request.createdAt),
    });
  }

  const activeRunIds = new Set(
    projection.runs.flatMap((run) => (ACTIVE_RUN_STATUSES.has(run.status) ? [run.id] : [])),
  );
  for (const item of projection.turnItems ?? []) {
    if (
      item.type !== "secret_request" ||
      item.status !== "waiting" ||
      item.secretStatus !== "pending" ||
      item.runId === null ||
      !activeRunIds.has(item.runId)
    ) {
      continue;
    }
    const createdAt = item.startedAt ?? item.updatedAt;
    entries.push({
      requestId: item.id,
      kind: "secret",
      createdAt: DateTime.formatIso(createdAt),
      createdAtMs: DateTime.toEpochMillis(createdAt),
    });
  }

  entries.sort(comparePendingRequests);
  return entries.map(({ requestId, kind, createdAt }) => ({
    requestId,
    kind,
    createdAt,
  }));
}

interface PendingRequestTimestampRow {
  readonly thread_id: string;
  readonly request_id: string;
  readonly created_at: string;
}

/**
 * Batch-read per-thread pending request count and oldest timestamp in one read-only transaction.
 * Unions pending runtime requests (approval/user-input) with pending `secret_request` cards on active runs.
 */
export function readPendingRequestSummariesByThreadId(
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
): Effect.Effect<ReadonlyMap<ThreadId, ThreadPendingRequestSummary>, SqlError.SqlError> {
  if (threadIds.length === 0) {
    return Effect.succeed(new Map());
  }
  const encodedThreadIds = JSON.stringify(threadIds);
  return sql
    .withTransaction(
      Effect.all([
        sql<PendingRequestTimestampRow>`
          SELECT
            thread_id,
            runtime_request_id AS request_id,
            created_at
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id IN (SELECT value FROM json_each(${encodedThreadIds}))
            AND status = 'pending'
            AND kind IN (
              'command',
              'file-read',
              'file-change',
              'mcp-elicitation',
              'permission',
              'user_input'
            )
        `,
        sql<PendingRequestTimestampRow>`
          SELECT
            secret.thread_id AS thread_id,
            secret.turn_item_id AS request_id,
            COALESCE(json_extract(secret.payload_json, '$.startedAt'), secret.updated_at) AS created_at
          FROM orchestration_v2_projection_runs r
            INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          CROSS JOIN orchestration_v2_projection_turn_items secret
            INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
          WHERE r.thread_id IN (SELECT value FROM json_each(${encodedThreadIds}))
            AND r.status IN ('preparing', 'starting', 'running', 'waiting')
            AND secret.thread_id = r.thread_id
            AND secret.run_id = r.run_id
            AND secret.status IN ('pending', 'running', 'waiting')
            AND secret.type = 'secret_request'
            AND secret.status = 'waiting'
            AND json_extract(secret.payload_json, '$.secretStatus') = 'pending'
        `,
      ]),
    )
    .pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([runtimeRows, secretRows]) => {
        const oldestByThread = new Map<
          ThreadId,
          { count: number; oldest: { createdAt: string; createdAtMs: number; requestId: string } }
        >();
        for (const row of [...runtimeRows, ...secretRows]) {
          const threadId = ThreadId.make(row.thread_id);
          const createdAt = DateTime.makeUnsafe(row.created_at);
          const candidate = {
            createdAt: DateTime.formatIso(createdAt),
            createdAtMs: DateTime.toEpochMillis(createdAt),
            requestId: row.request_id,
          };
          const existing = oldestByThread.get(threadId);
          if (existing === undefined) {
            oldestByThread.set(threadId, { count: 1, oldest: candidate });
          } else {
            existing.count += 1;
            if (comparePendingRequests(candidate, existing.oldest) < 0) {
              existing.oldest = candidate;
            }
          }
        }
        const summaries = new Map<ThreadId, ThreadPendingRequestSummary>();
        for (const [threadId, entry] of oldestByThread) {
          summaries.set(threadId, {
            count: entry.count,
            oldestCreatedAt: entry.oldest.createdAt,
          });
        }
        return summaries;
      }),
    );
}
