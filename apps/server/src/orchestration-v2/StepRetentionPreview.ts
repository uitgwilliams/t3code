import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ToolOutputRetention } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { shownThreads } from "./StepRetention.ts";

const PAGE_SIZE = 128;
const MAX_REFERENCES = 4096;
export const MAX_TOOL_PAYLOAD_BYTES = 1024 ** 2;
const MIN_OUTPUT_BYTES = 4 * 1024;
const encodeToolNames = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/** A reviewed ordinary project and tool names approved for plain-text result measurement. */
export type StepRetentionPreviewOptions = ToolOutputRetention;

export const eligibleRetentionThread = (
  sql: SqlClient.SqlClient,
  cutoff: string,
  includeSettledSubagents: boolean = false,
) => {
  const optedInSubagent = includeSettledSubagents
    ? sql`json_extract(thread.payload_json, '$.lineage.relationshipToParent') IS 'subagent'`
    : sql`0`;
  return sql`
  CASE WHEN octet_length(thread.payload_json) <= ${MAX_TOOL_PAYLOAD_BYTES}
  AND json_valid(thread.payload_json) THEN
  thread.deleted_at IS NULL AND julianday(thread.updated_at) < julianday(${cutoff})
  AND json_extract(thread.payload_json, '$.settledOverride') IS NOT 'active'
  AND CASE WHEN thread.archived_at IS NOT NULL
    THEN julianday(thread.archived_at) < julianday(${cutoff})
    ELSE julianday(json_extract(thread.payload_json, '$.settledAt')) < julianday(${cutoff})
  END
  AND (json_extract(thread.payload_json, '$.unsettledAt') IS NULL
    OR julianday(json_extract(thread.payload_json, '$.unsettledAt')) < julianday(${cutoff}))
  AND CASE WHEN ${optedInSubagent} THEN
    json_extract(thread.payload_json, '$.forkedFrom.type') = 'node'
    AND json_type(thread.payload_json, '$.forkedFrom.nodeId') = 'text'
    AND json_type(thread.payload_json, '$.lineage.parentThreadId') = 'text'
    AND json_extract(thread.payload_json, '$.lineage.parentThreadId') <> thread.thread_id
    AND json_type(thread.payload_json, '$.lineage.rootThreadId') = 'text'
    AND json_extract(thread.payload_json, '$.lineage.rootThreadId') <> thread.thread_id
    AND (thread.archived_at IS NOT NULL
      OR json_extract(thread.payload_json, '$.settledOverride') IS 'settled')
    AND (json_extract(thread.payload_json, '$.unsettledAt') IS NULL
      OR julianday(json_extract(thread.payload_json, '$.unsettledAt')) <
        julianday(coalesce(thread.archived_at, json_extract(thread.payload_json, '$.settledAt'))))
  ELSE
    json_extract(thread.payload_json, '$.lineage.rootThreadId') = thread.thread_id
    AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') IS NULL
    AND json_extract(thread.payload_json, '$.lineage.parentThreadId') IS NULL
    AND json_extract(thread.payload_json, '$.forkedFrom') IS NULL
  END
  AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
  AND json_extract(thread.payload_json, '$.lineage.workflowStep') IS NOT 1
  AND json_extract(thread.payload_json, '$.workflowRun') IS NULL
  AND json_extract(thread.payload_json, '$.delegatedFrom') IS NULL
  AND json_extract(thread.payload_json, '$.launchedFrom') IS NULL
  AND json_extract(thread.payload_json, '$.pinnedAt') IS NULL
  AND json_extract(thread.payload_json, '$.guestShare') IS NULL
  AND json_extract(thread.payload_json, '$.handoff') IS NULL
  AND json_extract(thread.payload_json, '$.limitRecovery') IS NULL
  AND json_extract(thread.payload_json, '$.linkedPullRequest') IS NULL
  AND json_type(thread.payload_json, '$.pullRequests[0]') IS NULL
  AND EXISTS (SELECT 1 FROM projection_projects AS project
    WHERE project.project_id = thread.project_id AND project.deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM projection_projects AS role
    WHERE role.lead_thread_id = thread.thread_id OR role.schedule_holder_thread_id = thread.thread_id)
  AND EXISTS (SELECT 1 FROM g3_desk_generation_fence WHERE id = 1
    AND project_id IS NOT thread.project_id
    AND active_thread_id IS NOT thread.thread_id AND previous_thread_id IS NOT thread.thread_id)
  AND NOT EXISTS (SELECT 1 FROM g3_desk_retired_threads AS retired WHERE retired.thread_id = thread.thread_id)
  AND NOT EXISTS (SELECT 1 FROM scheduled_tasks AS task
    WHERE task.thread_id = thread.thread_id OR task.pending_outcome_thread_id = thread.thread_id)
  AND NOT EXISTS (SELECT 1 FROM workflow_steps AS step WHERE step.thread_id = thread.thread_id)
  AND NOT EXISTS (SELECT 1 FROM pending_settle_scripts AS script WHERE script.thread_id = thread.thread_id)
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS run
    WHERE run.thread_id = thread.thread_id AND run.status IN ('preparing', 'queued', 'starting', 'running', 'waiting'))
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
    WHERE turn.thread_id = thread.thread_id AND turn.completed_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes AS root
    INDEXED BY orchestration_v2_projection_nodes_live_idx
    WHERE root.thread_id = thread.thread_id AND root.kind = 'root_turn'
      AND root.status IN ('pending', 'starting', 'running', 'waiting'))
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
    WHERE request.thread_id = thread.thread_id AND request.resolved_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox AS effect
    WHERE effect.thread_id = thread.thread_id AND effect.status NOT IN ('succeeded', 'cancelled'))
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_context_transfers AS transfer
    WHERE transfer.source_thread_id = thread.thread_id
      AND NOT (${optedInSubagent} AND transfer.type IN ('subagent_spawn', 'subagent_result')
        AND transfer.status IN ('consumed', 'failed', 'superseded')))
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_context_transfers AS transfer
    WHERE transfer.target_thread_id = thread.thread_id
      AND NOT (${optedInSubagent} AND transfer.type IN ('subagent_spawn', 'subagent_result')
        AND transfer.status IN ('consumed', 'failed', 'superseded')))
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents AS child WHERE child.thread_id = thread.thread_id)
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents AS parent
    WHERE parent.child_thread_id = thread.thread_id
      AND NOT (${optedInSubagent}
        AND parent.status IN ('completed', 'failed', 'cancelled', 'interrupted')
        AND (parent.completion_delivery_state IS NULL
          OR parent.completion_delivery_state IN ('acknowledged', 'delivered', 'disposed'))))
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads AS fork
    WHERE (CASE WHEN json_valid(fork.payload_json)
      THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
      -- IN keeps the indexed JSON expression free of the thread ID column's text affinity.
      AND (CASE WHEN json_valid(fork.payload_json)
        THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END) IN (thread.thread_id))
END
`;
};

export const eligibleRetentionOutputBytes = (
  sql: SqlClient.SqlClient,
  cutoff: string,
  toolNames: string,
  includeStructuredCuResults = false,
) => {
  const output = sql`json_extract(item.payload_json, '$.output')`;
  const outputType = sql`json_type(item.payload_json, '$.output')`;
  const outputBytes = sql`octet_length(${output})`;
  const toolName = sql`json_extract(item.payload_json, '$.toolName')`;
  const noViewedImage = sql`json_extract(item.payload_json, '$.viewedImagePath') IS NULL`;
  const structuredCu = includeStructuredCuResults
    ? sql`
      WHEN item.type = 'dynamic_tool' AND ${toolName} IN ('cua.call_tool', 'mcp__cua__call_tool')
        AND ${noViewedImage} AND ${outputType} IN ('object', 'array')
        AND ${outputBytes} >= ${MIN_OUTPUT_BYTES} THEN ${outputBytes}
    `
    : sql``;
  return sql`
  CASE WHEN item.type IN ('command_execution', 'dynamic_tool')
  AND item.status = 'completed' AND item.output_expired = 0 AND item.inline_work_output = 0
  AND item.parent_item_id IS NULL
  AND julianday(item.updated_at) < julianday(${cutoff})
  AND octet_length(item.payload_json) > ${MIN_OUTPUT_BYTES}
  AND octet_length(item.payload_json) <= ${MAX_TOOL_PAYLOAD_BYTES}
  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items AS child
    WHERE child.parent_item_id = item.turn_item_id)
THEN CASE WHEN json_valid(item.payload_json) THEN CASE WHEN
  json_extract(item.payload_json, '$.type') = item.type
  AND json_extract(item.payload_json, '$.status') = 'completed'
  AND json_type(item.payload_json, '$.completedAt') = 'text'
  AND julianday(json_extract(item.payload_json, '$.completedAt')) < julianday(${cutoff})
  AND json_extract(item.payload_json, '$.outputOmitted') IS NOT 1
  AND json_extract(item.payload_json, '$.outputExpired') IS NOT 1
THEN CASE
  WHEN ${outputType} = 'text' AND (
    (item.type = 'command_execution'
      AND json_type(item.payload_json, '$.exitCode') = 'integer'
      AND json_extract(item.payload_json, '$.exitCode') = 0
      AND json_extract(item.payload_json, '$.outputIndicatesFailure') IS NOT 1
      AND json_extract(item.payload_json, '$.savedOutputPath') IS NULL
      AND json_extract(item.payload_json, '$.monitor') IS NOT 1
      AND json_extract(item.payload_json, '$.completionWake') IS NULL)
    OR (item.type = 'dynamic_tool'
      AND ${toolName} IN (SELECT value FROM json_each(${toolNames}))
      AND ${toolName} NOT LIKE '%preview_recording_stop' AND ${noViewedImage}
      AND substr(ltrim(${output}, char(9,10,13,32)), 1, 1) NOT IN ('{', '[', '"'))
  ) AND ${outputBytes} > ${MIN_OUTPUT_BYTES} THEN ${outputBytes}
  ${structuredCu}
END END END END
`;
};

export interface RetentionCandidate {
  readonly ordinal: number;
  readonly turn_item_id: TurnItemId;
  readonly payload_bytes: number;
  readonly bytes: number | null;
}

export const scanStepRetention = Effect.fn("StepRetention.scan")(function* <E = never>(
  sql: SqlClient.SqlClient,
  options: StepRetentionPreviewOptions,
  consume?: (
    threadId: ThreadId,
    candidates: ReadonlyArray<RetentionCandidate>,
    cutoff: string,
    toolNames: string,
  ) => Effect.Effect<void, E>,
  betweenPages: Effect.Effect<void> = Effect.void,
) {
  const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 30 }));
  const toolNames = yield* encodeToolNames(options.dynamicToolNames);
  const outputBytesForItem = eligibleRetentionOutputBytes(
    sql,
    cutoff,
    toolNames,
    options.includeStructuredCuResults,
  );
  let candidateCount = 0;
  let outputBytes = 0;
  let threadsOverReferenceLimit = 0;
  let after = { updated_at: "", row_id: 0 };
  const shown = yield* sql<{ readonly thread_id: string }>`
      WITH RECURSIVE ${shownThreads(sql)}
      SELECT thread_id FROM shown WHERE thread_id IS NOT NULL LIMIT ${MAX_REFERENCES + 1}
    `.pipe(NodeSqliteClient.readOnly);
  const protectionLimitReached = shown.length > MAX_REFERENCES;
  if (protectionLimitReached) {
    return {
      cutoff,
      candidateCount,
      outputBytes,
      threadsOverReferenceLimit,
      protectionLimitReached,
    };
  }
  const protectedSources = new Set(shown.map((row) => row.thread_id));

  for (;;) {
    const threads = yield* sql<{
      readonly row_id: number;
      readonly updated_at: string;
      readonly thread_id: ThreadId;
      readonly eligible: number;
    }>`
        WITH page AS MATERIALIZED (
          SELECT rowid AS row_id, updated_at
          FROM orchestration_v2_projection_threads
            INDEXED BY orchestration_v2_projection_threads_project_updated_idx
          WHERE project_id = ${options.projectId} AND updated_at < ${cutoff}
            AND (updated_at, rowid) > (${after.updated_at}, ${after.row_id})
          ORDER BY updated_at, rowid LIMIT ${PAGE_SIZE}
        )
        SELECT page.*, thread.thread_id,
          ${eligibleRetentionThread(sql, cutoff, options.includeSettledSubagents)} AS eligible
        FROM page JOIN orchestration_v2_projection_threads AS thread ON thread.rowid = page.row_id
        ORDER BY page.updated_at, page.row_id
      `.pipe(NodeSqliteClient.readOnly);
    for (const thread of threads) {
      if (thread.eligible !== 1 || protectedSources.has(thread.thread_id)) continue;
      const readPage = (cursor: { readonly ordinal: number; readonly turn_item_id: string }) => sql`
          SELECT ordinal, turn_item_id, parent_item_id, rowid AS row_id
          FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
          WHERE thread_id = ${thread.thread_id}
            AND (ordinal, turn_item_id) > (${cursor.ordinal}, ${cursor.turn_item_id})
          ORDER BY ordinal, turn_item_id LIMIT ${PAGE_SIZE}
        `;
      const references = new Set<string>();
      const start = { ordinal: -1, turn_item_id: "" };
      for (let cursor = start; ;) {
        const items = yield* sql<{
          readonly ordinal: number;
          readonly turn_item_id: string;
          readonly parent_item_id: string | null;
        }>`SELECT ordinal, turn_item_id, parent_item_id FROM (${readPage(cursor)})`.pipe(
          NodeSqliteClient.readOnly,
        );
        for (const item of items) {
          if (item.parent_item_id !== null) references.add(item.parent_item_id);
        }
        yield* betweenPages;
        const last = items.at(-1);
        if (!last || items.length < PAGE_SIZE || references.size > MAX_REFERENCES) break;
        cursor = last;
        yield* Effect.yieldNow;
      }
      if (references.size > MAX_REFERENCES) {
        threadsOverReferenceLimit++;
        continue;
      }

      for (let cursor = start; ;) {
        const items = yield* sql<RetentionCandidate>`
            WITH page AS MATERIALIZED (${readPage(cursor)})
            SELECT page.ordinal, page.turn_item_id, octet_length(item.payload_json) AS payload_bytes,
              ${outputBytesForItem} AS bytes
            FROM page JOIN orchestration_v2_projection_turn_items AS item ON item.rowid = page.row_id
            ORDER BY page.ordinal, page.turn_item_id
          `.pipe(NodeSqliteClient.readOnly);
        const candidates: RetentionCandidate[] = [];
        for (const item of items) {
          if (item.bytes === null) continue;
          candidateCount++;
          outputBytes += item.bytes;
          if (consume !== undefined) candidates.push(item);
        }
        if (consume !== undefined && candidates.length > 0) {
          yield* consume(thread.thread_id, candidates, cutoff, toolNames);
        }
        yield* betweenPages;
        const last = items.at(-1);
        if (!last || items.length < PAGE_SIZE) break;
        cursor = last;
        yield* Effect.yieldNow;
      }
    }
    yield* betweenPages;
    const last = threads.at(-1);
    if (!last || threads.length < PAGE_SIZE) break;
    after = last;
    yield* Effect.yieldNow;
  }
  return { cutoff, candidateCount, outputBytes, threadsOverReferenceLimit, protectionLimitReached };
});

export const previewStepRetention = (
  sql: SqlClient.SqlClient,
  options: StepRetentionPreviewOptions,
) => scanStepRetention(sql, options);
