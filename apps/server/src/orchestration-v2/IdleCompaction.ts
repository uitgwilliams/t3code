import {
  isCompactionCommandMessage,
  isListedThreadLineage,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type RunAttemptId,
} from "@t3tools/contracts";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import { isActiveRun } from "./CommandPolicy.ts";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
const ANTIGRAVITY_COMPACTION_THRESHOLD = 135_000;
const ANTIGRAVITY_COMPACTION_RETRY_INCREMENT = 25_000;

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

function idleCompactionSource(
  {
    thread,
    runs,
    messages,
    providerThreads,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  driver: "claudeAgent" | "antigravity",
) {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun =
    driver === "antigravity"
      ? latestExecutedRun(runs)
      : runs.reduce<OrchestrationV2Run | null>((latest, run) => {
          if (run.status === "cancelled" && run.startedAt === null) return latest;
          return latest === null || run.ordinal > latest.ordinal ? run : latest;
        }, null);
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  if (
    message === undefined ||
    (driver === "antigravity"
      ? isCompactionCommandMessage(message)
      : message.text.trim().toLowerCase() === "/compact")
  )
    return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    contextTransfers.some(
      (transfer) =>
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending" &&
        (transfer.type === "merge_back" || driver === "antigravity"),
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems:
        driver === "antigravity"
          ? turnItems
          : turnItems.filter((item) => item.type !== "subagent" || item.origin !== "app_owned"),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  if (
    providerThread?.driver !== driver ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return null;
  return { latestRun, providerThread };
}

/**
 * When an idle Claude thread should compact before its last request's prompt cache expires.
 */
export function idleCompactionWindow(records: IdleCompactionRecords, nowMs: number) {
  const source = idleCompactionSource(records, nowMs, "claudeAgent");
  if (source === null) return null;
  const { latestRun, providerThread } = source;
  const { providerTurns } = records;
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  if ((usages[0]?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. Treat it as unknown and skip.
  const expiresAt = usages[0]?.promptCacheExpiresAt;
  const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId: latestRun.id, startMs: endMs - LEAD_MS, endMs };
}

export function antigravityCompactionCandidate(records: IdleCompactionRecords, nowMs: number) {
  const source = idleCompactionSource(records, nowMs, "antigravity");
  if (
    source === null ||
    records.thread.modelSelection.instanceId !== records.thread.providerInstanceId ||
    records.runs.some((run) => run.status === "queued" || isActiveRun(run))
  )
    return null;
  const { latestRun, providerThread } = source;
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (
    providerThread.status !== "idle" ||
    latestRun.activeAttemptId === null ||
    nativeThreadId == null
  )
    return null;

  const turnsByAttempt = new Map<RunAttemptId, OrchestrationV2ProviderTurn>();
  for (const turn of records.providerTurns) {
    if (turn.providerThreadId !== providerThread.id || turn.runAttemptId === null) continue;
    const previous = turnsByAttempt.get(turn.runAttemptId);
    if (previous === undefined || turn.ordinal > previous.ordinal) {
      turnsByAttempt.set(turn.runAttemptId, turn);
    }
  }
  const completedUsage = (run: OrchestrationV2Run) => {
    if (run.status !== "completed" || run.activeAttemptId === null) return undefined;
    const turn = turnsByAttempt.get(run.activeAttemptId);
    if (
      turn?.status !== "completed" ||
      (turn.nativeThreadRef !== undefined && turn.nativeThreadRef.nativeId !== nativeThreadId)
    )
      return undefined;
    return turn.tokenUsage?.usedTokens;
  };
  const usedTokens = completedUsage(latestRun);
  if (usedTokens === undefined || usedTokens < ANTIGRAVITY_COMPACTION_THRESHOLD) return null;

  const lastAttempt = records.runs.reduce<OrchestrationV2Run | null>((latest, run) => {
    const attempt = run.antigravityCompaction;
    if (
      attempt?.providerThreadId !== providerThread.id ||
      attempt.nativeThreadId !== nativeThreadId
    )
      return latest;
    return latest === null || run.ordinal > latest.ordinal ? run : latest;
  }, null);
  const attempted = lastAttempt?.antigravityCompaction;
  if (attempted?.sourceRunId === latestRun.id) return null;
  if (
    lastAttempt !== null &&
    attempted !== undefined &&
    usedTokens < attempted.usedTokens + ANTIGRAVITY_COMPACTION_RETRY_INCREMENT &&
    !records.runs.some(
      (run) =>
        (run.id === lastAttempt.id || runRanAfter(run, lastAttempt)) &&
        (completedUsage(run) ?? ANTIGRAVITY_COMPACTION_THRESHOLD) <
          ANTIGRAVITY_COMPACTION_THRESHOLD,
    )
  )
    return null;

  return {
    source: {
      sourceRunId: latestRun.id,
      sourceAttemptId: latestRun.activeAttemptId,
      providerThreadId: providerThread.id,
      providerSessionId: providerThread.providerSessionId,
      nativeThreadId,
    },
    usedTokens,
  };
}
