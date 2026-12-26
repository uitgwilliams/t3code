import { EventId, type NodeId, type RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as ProjectionStore from "./ProjectionStore.ts";

type NodeStatus = OrchestrationV2ExecutionNode["status"];

const LIVE_STATUSES = ["pending", "running", "waiting"] as const;
const ENDED_STATUSES = ["completed", "interrupted", "failed", "cancelled", "rolled_back"] as const;
const isLive = (status: string) => (LIVE_STATUSES as ReadonlyArray<string>).includes(status);
const isEnded = (status: string) => (ENDED_STATUSES as ReadonlyArray<string>).includes(status);

// Items whose work can keep going after the run that started it.
const OUTLIVING_ITEM_TYPES = ["command_execution", "dynamic_tool", "subagent"] as const;

const IdListJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeIdList = Schema.encodeSync(IdListJson);
const decodeIdList = Schema.decodeEffect(IdListJson);

/** Subagent nodes pass: a follow-up legitimately reopens a delegated or native subagent. */
const canReviveNode = (event: OrchestrationV2DomainEvent) =>
  event.type === "node.updated" &&
  event.payload.kind !== "subagent" &&
  isLive(event.payload.status);

/** Whether a turn item reports the end of work that can outlive its run. */
export const endsOutlivingWork = (event: OrchestrationV2DomainEvent) =>
  event.type === "turn-item.updated" &&
  event.payload.nodeId !== null &&
  (OUTLIVING_ITEM_TYPES as ReadonlyArray<string>).includes(event.payload.type) &&
  isEnded(event.payload.status);

/** The `withoutRevivedNodes` check as a condition for an event stored by one statement. */
export const revivesEndedNode = (
  sql: SqlClient.SqlClient,
  event: OrchestrationV2DomainEvent,
): Statement.Fragment | undefined =>
  event.type === "node.updated" && canReviveNode(event)
    ? sql`EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_nodes node
        JOIN orchestration_v2_projection_runs run
          ON run.run_id = node.run_id AND run.thread_id = node.thread_id
        WHERE node.node_id = ${event.payload.id}
          AND node.status IN ${sql.in(ENDED_STATUSES)}
          AND run.status IN ${sql.in(ENDED_STATUSES)}
      )`
    : undefined;

/** Drops provider or server updates that would make an ended node of an ended run live again. */
// Runs inside every event write, whose span already traces it.
export const withoutRevivedNodes = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const liveNodeIds = events.flatMap((event) =>
    event.type === "node.updated" && canReviveNode(event) ? [event.payload.id] : [],
  );
  if (liveNodeIds.length === 0) return events;
  const stored = yield* sql<{
    readonly node_id: NodeId;
    readonly run_id: RunId;
    readonly run_status: OrchestrationV2Run["status"];
  }>`
    SELECT node.node_id, run.run_id, run.status AS run_status
    FROM orchestration_v2_projection_nodes node
    JOIN orchestration_v2_projection_runs run
      ON run.run_id = node.run_id AND run.thread_id = node.thread_id
    WHERE node.node_id IN ${sql.in(liveNodeIds)}
      AND node.status IN ${sql.in(ENDED_STATUSES)}
  `;
  if (stored.length === 0) return events;
  // A preparation retry reopens its root node just before its run in the same write.
  const runStatuses = new Map(
    events.flatMap((event) =>
      event.type === "run.updated" ? [[event.payload.id, event.payload.status] as const] : [],
    ),
  );
  const revived = new Set(
    stored
      .filter((row) => isEnded(runStatuses.get(row.run_id) ?? row.run_status))
      .map((row) => row.node_id),
  );
  return events.filter(
    (event) =>
      event.type !== "node.updated" ||
      !revived.has(event.payload.id) ||
      !isLive(event.payload.status),
  );
});

/** A node whose own work reported no end stopped with its run, so it never reads as completed. */
function stoppedWith(runStatus: OrchestrationV2Run["status"]): NodeStatus {
  return runStatus === "cancelled" || runStatus === "rolled_back" ? runStatus : "interrupted";
}

/**
 * Ends the live nodes left by the just-applied events: all of a run's when the run ends, and one
 * that outlived its run when its own work ends. Work still going keeps its node live.
 */
// Runs inside every event write, whose span already traces it.
export const nodeEndings = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const byRun = new Map<string, OrchestrationV2DomainEvent>();
  const byNode = new Map<string, OrchestrationV2DomainEvent>();
  const bySubagent = new Map<string, OrchestrationV2DomainEvent>();
  for (const { event } of storedEvents) {
    if (event.type === "run.created" || event.type === "run.updated") {
      if (isEnded(event.payload.status)) byRun.set(event.payload.id, event);
    } else if (event.type === "subagent.updated") {
      if (isEnded(event.payload.status)) bySubagent.set(event.payload.id, event);
    } else if (event.type === "runtime-request.updated") {
      if (event.payload.status !== "pending") byNode.set(event.payload.nodeId, event);
    } else if (
      event.type === "turn-item.updated" &&
      event.payload.nodeId !== null &&
      endsOutlivingWork(event)
    ) {
      byNode.set(event.payload.nodeId, event);
    }
  }
  if (byRun.size + byNode.size + bySubagent.size === 0) return [];

  const runIds = encodeIdList([...byRun.keys()]);
  const nodeIds = encodeIdList([...byNode.keys(), ...bySubagent.keys()]);
  const rows = yield* sql<{
    readonly payload_json: string;
    readonly run_status: OrchestrationV2Run["status"];
    readonly ancestor_ids: string;
    readonly own_status: NodeStatus | null;
    readonly own_completed_at: string | null;
  }>`
    WITH RECURSIVE
    ended_run AS MATERIALIZED (
      SELECT run_id, thread_id, status FROM orchestration_v2_projection_runs
      WHERE run_id IN (
          SELECT value FROM json_each(${runIds})
          UNION
          SELECT run_id FROM orchestration_v2_projection_nodes
          WHERE node_id IN (SELECT value FROM json_each(${nodeIds}))
        )
        AND status IN ${sql.in(ENDED_STATUSES)}
    ),
    live_node AS MATERIALIZED (
      SELECT node.node_id, node.thread_id, node.kind, node.payload_json, ended_run.status AS run_status
      FROM ended_run
      CROSS JOIN orchestration_v2_projection_nodes node
        ON node.thread_id = ended_run.thread_id AND node.run_id = ended_run.run_id
      WHERE node.status IN ${sql.in(LIVE_STATUSES)}
    ),
    lineage (node_id, ancestor_id) AS (
      SELECT node_id, node_id FROM live_node
      UNION
      SELECT lineage.node_id, node.parent_node_id
      FROM lineage
      CROSS JOIN orchestration_v2_projection_nodes node ON node.node_id = lineage.ancestor_id
      WHERE node.parent_node_id IS NOT NULL
    )
    SELECT
      live_node.payload_json,
      live_node.run_status,
      (
        SELECT json_group_array(ancestor_id) FROM lineage
        WHERE lineage.node_id = live_node.node_id
      ) AS ancestor_ids,
      COALESCE(subagent.status, item.status) AS own_status,
      json_extract(
        COALESCE(subagent.payload_json, item.payload_json), '$.completedAt'
      ) AS own_completed_at
    FROM live_node
    LEFT JOIN orchestration_v2_projection_subagents subagent
      ON subagent.subagent_id = live_node.node_id
    LEFT JOIN orchestration_v2_projection_turn_items item
      ON item.turn_item_id = (
        SELECT turn_item_id FROM orchestration_v2_projection_turn_items
        WHERE node_id = live_node.node_id AND status IN ${sql.in(ENDED_STATUSES)}
        ORDER BY ordinal DESC LIMIT 1
      )
    WHERE live_node.kind = 'root_turn' OR NOT (
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items open_item
        WHERE open_item.node_id = live_node.node_id
          AND open_item.type IN ${sql.in(OUTLIVING_ITEM_TYPES)}
          AND open_item.status IN ${sql.in(LIVE_STATUSES)}
      )
      OR EXISTS (
        SELECT 1 FROM lineage
        JOIN orchestration_v2_projection_subagents open_subagent
          ON open_subagent.subagent_id = lineage.ancestor_id
        WHERE lineage.node_id = live_node.node_id
          AND open_subagent.status IN ${sql.in(LIVE_STATUSES)}
      )
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests request
        WHERE request.thread_id = live_node.thread_id
          AND request.node_id = live_node.node_id
          AND request.status = 'pending'
      )
    )
  `;

  const endings: Array<OrchestrationV2DomainEvent> = [];
  for (const row of rows) {
    const node = yield* ProjectionStore.decodeNodePayload(row.payload_json);
    const ancestors = yield* decodeIdList(row.ancestor_ids);
    const trigger =
      (node.runId === null ? undefined : byRun.get(node.runId)) ??
      byNode.get(node.id) ??
      ancestors.map((id) => bySubagent.get(id)).find((event) => event !== undefined);
    if (trigger === undefined) continue;
    const isRoot = node.kind === "root_turn";
    const ownStatus = isRoot || row.own_status === "idle" ? null : row.own_status;
    const completedAt =
      ownStatus === null || row.own_completed_at === null
        ? trigger.occurredAt
        : Option.match(DateTime.make(row.own_completed_at), {
            onNone: () => trigger.occurredAt,
            onSome: DateTime.toUtc,
          });
    endings.push({
      // One event ends a node at most once, so a retried write cannot store a second ending.
      id: EventId.make(`event:run-ended:${trigger.id}:${node.id}`),
      type: "node.updated",
      threadId: node.threadId,
      ...(node.runId === null ? {} : { runId: node.runId }),
      nodeId: node.id,
      ...(trigger.driver === undefined ? {} : { driver: trigger.driver }),
      ...(trigger.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: trigger.providerInstanceId }),
      cleanup: true,
      occurredAt: trigger.occurredAt,
      payload: {
        ...node,
        status: isRoot
          ? (row.run_status as NodeStatus)
          : (ownStatus ?? stoppedWith(row.run_status)),
        completedAt,
      },
    });
  }
  return endings;
});
