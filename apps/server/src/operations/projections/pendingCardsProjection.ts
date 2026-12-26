import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type Run = { readonly runId: RunId; readonly status: string; readonly createdAt: string };
type Thread = {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly deletedAt: string | null;
  readonly archivedAt: string | null;
  readonly runs: readonly Run[];
};
type CardIdentity = {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly createdAt: string;
  readonly runId: RunId | null;
};
type Request = CardIdentity & {
  readonly kind: string;
  readonly status: string;
  readonly responseCapability: { readonly type: string };
};
type TurnItem = CardIdentity & {
  readonly kind: string;
  readonly status: string;
  readonly secretStatus?: string | null;
  readonly waitsOnUser?: boolean;
};
type Input = {
  readonly environmentId: EnvironmentId;
  readonly threads: readonly Thread[];
  readonly requests: readonly Request[];
  readonly turnItems: readonly TurnItem[];
  readonly now: number;
};
type Relay = {
  readonly handoff_key: string;
  readonly project_id: ProjectId;
  readonly pm_thread_id: ThreadId;
  readonly consumer_thread_id: ThreadId | null;
  readonly native_item_id: string | null;
  readonly item_id: string;
  readonly card_kind: "user_input" | "approval" | "relayed_question" | "secret_request";
  readonly origin_id: string;
  readonly origin_revision: number;
  readonly callback_request_id: string | null;
  readonly answer_delivery_mode: string | null;
  readonly desk_thread_id: ThreadId;
  readonly desk_generation: number;
  readonly state: string;
  readonly expires_at: string | null;
  readonly expires_at_ms: number | null;
  readonly updated_at: string;
};

type BlockerCode =
  | "pending_decision_blocking"
  | "decision_delivery_issue"
  | "unresumable_pending_request";

const humanKinds = new Set([
  "user_input",
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
const liveRuns = new Set(["preparing", "starting", "running", "waiting"]);
const expires = new Set(["reserved", "attached_to_desk", "needs_resurface", "option_a_active"]);
const answered = new Set(["answer_committed", "dispatched"]);
const delivery = new Set(["uncertain", "delivery_failed", "rollback_draining"]);
const relayKey = (threadId: ThreadId, kind: string, id: string, standalone = false) =>
  JSON.stringify([threadId, kind, id, standalone]);

function isActiveUnresumableRequest(request: Request, thread: Thread): boolean {
  const requestRun = thread.runs.find((run) => run.runId === request.runId);
  const baseline = Date.parse(requestRun?.createdAt ?? request.createdAt);
  return (
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    request.status === "pending" &&
    humanKinds.has(request.kind) &&
    request.responseCapability.type === "not_resumable" &&
    !thread.runs.some(
      (run) =>
        run.runId !== request.runId &&
        Date.parse(run.createdAt) > baseline &&
        (liveRuns.has(run.status) || run.status === "completed"),
    )
  );
}

function destination(environmentId: EnvironmentId, threadId: ThreadId) {
  return { kind: "thread" as const, environmentId, threadId };
}

function relayRef(row: Relay) {
  return {
    handoffKey: row.handoff_key,
    deskThreadId: row.desk_thread_id,
    deskGeneration: row.desk_generation,
    originRevision: row.origin_revision,
    cardKind: row.card_kind,
    state: row.state,
  };
}

type Card = CardIdentity & {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly kind: string;
  readonly status: "pending" | "waiting";
  readonly blocking: boolean;
  readonly destination: ReturnType<typeof destination>;
  readonly deskRef?: ReturnType<typeof relayRef>;
};

export const pendingCardsProjection = Effect.fn("Operations.pendingCardsProjection")(function* (
  input: Input,
) {
  const sql = yield* SqlClient.SqlClient;
  const { environmentId } = input;
  const limit = 32_768;
  const rows = yield* sql<Relay>`
    SELECT environment_id, handoff_key, project_id, item_id, pm_thread_id, consumer_thread_id,
           card_kind, origin_id, origin_revision, callback_request_id, native_item_id,
           answer_delivery_mode, desk_thread_id, desk_generation, state, expires_at,
           expires_at_ms, updated_at
    FROM g3_desk_card_relays
    WHERE environment_id = ${environmentId}
      AND state NOT IN ('acknowledged', 'declined', 'expired', 'cancelled', 'orphaned', 'cancelled_for_option_a')
    ORDER BY origin_revision DESC, updated_at DESC, handoff_key ASC
    LIMIT ${limit + 1}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => null),
  );

  let relayCoverageComplete = rows !== null && rows.length <= limit;
  let nextExpiryAtMs: number | null = null;
  const threads = new Map(
    input.threads
      .filter((thread) => thread.deletedAt === null && thread.archivedAt === null)
      .map((thread) => [thread.threadId, thread]),
  );
  const nativeSecrets = new Set(
    input.turnItems
      .filter((item) => item.kind === "secret_request" && item.secretStatus === "pending")
      .map((item) => relayKey(item.threadId, item.kind, item.requestId)),
  );
  const relays = new Map<string, Relay>();
  const seenRelayKeys = new Set<string>();
  for (const row of rows?.slice(0, limit) ?? []) {
    const secretThreadId = row.consumer_thread_id ?? row.pm_thread_id;
    const matchesSecret =
      row.card_kind === "secret_request" &&
      threads.has(secretThreadId) &&
      nativeSecrets.has(relayKey(secretThreadId, row.card_kind, row.native_item_id ?? row.item_id));
    if (!threads.has(row.pm_thread_id) && !matchesSecret) continue;
    if (row.card_kind === "relayed_question" && row.callback_request_id !== null) {
      relayCoverageComplete = false;
      continue;
    }
    const standalone = row.callback_request_id === null;
    const key = relayKey(
      row.pm_thread_id,
      row.card_kind,
      row.callback_request_id ??
        (row.card_kind === "relayed_question" ? row.origin_id : row.handoff_key),
      standalone,
    );
    if (seenRelayKeys.has(key)) continue;
    seenRelayKeys.add(key);
    if (expires.has(row.state)) {
      const expiry = row.expires_at_ms ?? Date.parse(row.expires_at ?? "");
      if (expiry <= input.now) continue;
      if (Number.isFinite(expiry)) nextExpiryAtMs = Math.min(nextExpiryAtMs ?? expiry, expiry);
    }
    if (standalone && row.card_kind !== "relayed_question") relayCoverageComplete = false;
    // Secret cards always use the live native item and its thread, with no relay metadata.
    if (row.card_kind !== "secret_request") relays.set(key, row);
  }

  const pending: Card[] = [];
  const deliveryIssues: Array<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly deskRef: ReturnType<typeof relayRef>;
  }> = [];
  const blockersByThread = new Map<ThreadId, BlockerCode>();
  const unresumable = new Set<ThreadId>();
  const add = (identity: CardIdentity, kind: string, blocking: boolean, row?: Relay) => {
    const { threadId, requestId, runId, createdAt } = identity;
    const projectId = threads.get(threadId)!.projectId;
    if (row && answered.has(row.state)) return;
    if (row && delivery.has(row.state)) {
      deliveryIssues.push({
        environmentId,
        projectId,
        threadId,
        requestId,
        deskRef: relayRef(row),
      });
      blockersByThread.set(threadId, "decision_delivery_issue");
      return;
    }
    pending.push({
      environmentId,
      projectId,
      threadId,
      requestId,
      runId,
      createdAt,
      kind,
      blocking,
      status: kind === "secret_request" || kind === "link_request" ? "waiting" : "pending",
      destination: destination(
        environmentId,
        row?.state === "attached_to_desk" ? row.desk_thread_id : threadId,
      ),
      ...(row && { deskRef: relayRef(row) }),
    });
    if (blocking && !blockersByThread.has(threadId))
      blockersByThread.set(threadId, "pending_decision_blocking");
  };

  for (const request of input.requests) {
    const thread = threads.get(request.threadId);
    if (!thread || request.status !== "pending" || !humanKinds.has(request.kind)) continue;
    const key = relayKey(
      request.threadId,
      request.kind === "user_input" ? "user_input" : "approval",
      request.requestId,
    );
    const row = relays.get(key);
    if (row?.callback_request_id === request.requestId) {
      relays.delete(key);
      if (answered.has(row.state) || delivery.has(row.state)) {
        add(request, request.kind, true, row);
        continue;
      }
    }
    if (isActiveUnresumableRequest(request, thread)) unresumable.add(request.threadId);
    if (
      request.responseCapability.type === "live" ||
      request.responseCapability.type === "message"
    ) {
      add(
        request,
        request.kind,
        request.responseCapability.type === "live",
        row?.callback_request_id === request.requestId ? row : undefined,
      );
    }
  }

  for (const row of relays.values()) {
    if (
      (row.callback_request_id !== null && !delivery.has(row.state)) ||
      row.state === "reserved" ||
      answered.has(row.state)
    )
      continue;
    if (
      row.card_kind !== "relayed_question" &&
      !(row.callback_request_id !== null && delivery.has(row.state)) &&
      row.state !== "attached_to_desk" &&
      row.state !== "needs_resurface"
    )
      continue;
    add(
      {
        threadId: row.pm_thread_id,
        requestId: row.callback_request_id ?? row.handoff_key,
        runId: null,
        createdAt: row.updated_at,
      },
      row.card_kind,
      row.answer_delivery_mode !== "message",
      row,
    );
  }

  const liveRunIds = new Map(
    Array.from(threads.values(), (thread) => [
      thread.threadId,
      new Set(thread.runs.filter((run) => liveRuns.has(run.status)).map((run) => run.runId)),
    ]),
  );
  const seenTurnItems = new Set<string>();
  for (const item of input.turnItems) {
    if (!threads.has(item.threadId) || item.status !== "waiting") continue;
    const secret =
      item.kind === "secret_request" &&
      item.secretStatus === "pending" &&
      item.runId !== null &&
      liveRunIds.get(item.threadId)?.has(item.runId);
    const link = item.kind === "link_request" && item.waitsOnUser === true;
    if (!secret && !link) continue;
    const key = relayKey(item.threadId, item.kind, item.requestId);
    if (seenTurnItems.has(key)) continue;
    seenTurnItems.add(key);
    add(item, item.kind, Boolean(secret));
  }
  for (const threadId of unresumable) {
    if (!blockersByThread.has(threadId))
      blockersByThread.set(threadId, "unresumable_pending_request");
  }

  return {
    relayCoverageComplete,
    nextExpiryAtMs,
    pending,
    deliveryIssues,
    blockersByThread,
    openDecisionCount: relayCoverageComplete ? pending.length : null,
    deliveryIssueCount: relayCoverageComplete ? deliveryIssues.length : null,
  };
});
