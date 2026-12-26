import type { OperationsSummary, OperationsViewResult } from "@t3tools/contracts/operations/m1";

import { comparePosition, rowPosition } from "../viewBudget.ts";

type Kanban = Extract<OperationsViewResult, { readonly _tag: "kanban" }>;
type Column = keyof Kanban["columns"];
type KanbanCard = Kanban["columns"][Column]["items"][number];
export const cardPosition = (card: Pick<KanbanCard, "updatedAt" | "cardKey">) =>
  rowPosition(card.updatedAt, card.cardKey);

type PrRef = NonNullable<KanbanCard["prRef"]>;
type LinkedPr = Omit<PrRef, "state" | "isDraft"> & {
  readonly state: string | null;
  readonly isDraft: boolean | null;
  readonly title?: string | null;
};

type WorkItem = {
  readonly card: Omit<
    KanbanCard,
    "column" | "pendingReason" | "blockerCode" | "prRef" | "linkedPrCount" | "additionalPrNumbers"
  >;
  // Upstream joins supply the current scoped key and run evidence, including runless activity.
  readonly runStatus: string | null | undefined;
  readonly claimStatus: string | null | undefined;
  readonly linkedPrs: readonly LinkedPr[] | null;
  readonly claimPrKey?: string | null;
  readonly staleClaim?: "stale_claim" | "stale_claim_parallel_unreleased";
  readonly pendingBlocker?:
    | "pending_decision_blocking"
    | "decision_delivery_issue"
    | "unresumable_pending_request";
  readonly failedRunHasSuccessor?: boolean;
  readonly superseded?: boolean;
  readonly fallbackTitle?: string;
  readonly deleted?: boolean;
  readonly archived?: boolean;
  readonly settledAt?: string | null;
};

type PendingReason = NonNullable<KanbanCard["pendingReason"]> | "unknown_source_state";
type BlockerCode =
  | NonNullable<WorkItem["staleClaim"] | WorkItem["pendingBlocker"]>
  | "lead_sync_drift"
  | "failed_or_interrupted_run"
  | "linked_pr_checks_failed";
type Placement =
  | { readonly column: "pending"; readonly pendingReason: PendingReason }
  | { readonly column: "blocked"; readonly blockerCode: BlockerCode }
  | { readonly column: "running" | "reviewing" | "completed" };
type BucketedCard = Omit<KanbanCard, "column" | "pendingReason" | "blockerCode"> & Placement;

const executingRuns = new Set(["preparing", "starting", "running"]);
const failedRuns = new Set(["failed", "interrupted", "rolled_back"]);
const compareKeys = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const timestamp = (value: string | null) => {
  const parsed = value === null ? Number.NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};
const newestFirst = (left: string | null, right: string | null) =>
  timestamp(right) === timestamp(left) ? 0 : timestamp(right) - timestamp(left);

function hasPrFailure(pr: LinkedPr): boolean {
  return pr.checksState === "failing" || pr.reviewDecision === "changes-requested";
}

function isKnownPr(pr: LinkedPr | undefined): pr is PrRef & Pick<LinkedPr, "title"> {
  return (
    pr !== undefined &&
    (pr.state === "open" || pr.state === "closed" || pr.state === "merged") &&
    typeof pr.isDraft === "boolean"
  );
}

export function pullRequestKey(pr: Pick<LinkedPr, "host" | "repository" | "number">) {
  return JSON.stringify([pr.host.toLowerCase(), pr.repository.toLowerCase(), pr.number]);
}

function rankPrs(prs: readonly LinkedPr[], claimPrKey: WorkItem["claimPrKey"]) {
  const byKey = new Map<string, LinkedPr>();
  for (const pr of prs) {
    const key = pullRequestKey(pr);
    const previous = byKey.get(key);
    if (!previous || newestFirst(pr.syncedAt, previous.syncedAt) < 0) byKey.set(key, pr);
  }

  const stateRank = (pr: PrRef) => (pr.state === "open" ? 2 : pr.state === "merged" ? 1 : 0);
  const compareOpen = (left: PrRef, right: PrRef) =>
    Number(!right.isDraft && hasPrFailure(right)) - Number(!left.isDraft && hasPrFailure(left)) ||
    Number(left.isDraft) - Number(right.isDraft) ||
    Number(!right.isDraft && right.reviewDecision === "review-required") -
      Number(!left.isDraft && left.reviewDecision === "review-required") ||
    Number(pullRequestKey(right) === claimPrKey) - Number(pullRequestKey(left) === claimPrKey);
  const unique = Array.from(byKey.values());
  const ranked = unique
    .filter(isKnownPr)
    .sort(
      (left, right) =>
        stateRank(right) - stateRank(left) ||
        (left.state === "open" && right.state === "open" ? compareOpen(left, right) : 0) ||
        newestFirst(left.syncedAt, right.syncedAt) ||
        right.number - left.number ||
        compareKeys(left.host.toLowerCase(), right.host.toLowerCase()) ||
        compareKeys(left.repository.toLowerCase(), right.repository.toLowerCase()),
    );

  const claimPrUnobserved =
    claimPrKey !== undefined && (claimPrKey === null || !isKnownPr(byKey.get(claimPrKey)));
  return { ranked, count: unique.length, claimPrUnobserved };
}

function splitPrTitle({ title, ...ref }: PrRef & Pick<LinkedPr, "title">) {
  return { title, ref };
}

function hasUnresolvedPr(item: WorkItem, prs: ReturnType<typeof rankPrs>) {
  return item.linkedPrs === null || prs.claimPrUnobserved || prs.ranked.length < prs.count;
}

function isFinished(item: WorkItem) {
  const { claimStatus, runStatus } = item;
  const settledRun = runStatus === "completed" || runStatus === "cancelled";
  if (claimStatus === null) return settledRun;
  return (
    (claimStatus === "done" || claimStatus === "released") &&
    (settledRun ||
      runStatus === null ||
      (typeof runStatus === "string" && failedRuns.has(runStatus)))
  );
}

function classify(
  item: WorkItem,
  prs: ReturnType<typeof rankPrs>,
  cutoff: number,
): Placement | undefined {
  const { claimStatus, runStatus } = item;
  const executing = typeof runStatus === "string" && executingRuns.has(runStatus);
  const failed = typeof runStatus === "string" && failedRuns.has(runStatus);
  const terminalRun = runStatus === "completed" || runStatus === "cancelled";
  const activeClaim =
    claimStatus === "claimed" || claimStatus === "running" || claimStatus === "needs-input";
  const terminalClaim = claimStatus === "done" || claimStatus === "released";

  if (activeClaim && item.staleClaim) return { column: "blocked", blockerCode: item.staleClaim };
  if (item.pendingBlocker) return { column: "blocked", blockerCode: item.pendingBlocker };
  if (claimStatus === "needs-input") return { column: "blocked", blockerCode: "lead_sync_drift" };
  if (failed && !item.failedRunHasSuccessor && (activeClaim || claimStatus === null)) {
    return { column: "blocked", blockerCode: "failed_or_interrupted_run" };
  }

  const unknown: Placement = { column: "pending", pendingReason: "unknown_source_state" };
  const knownRun =
    runStatus === null ||
    executing ||
    terminalRun ||
    failed ||
    runStatus === "waiting" ||
    runStatus === "queued";

  const open = prs.ranked.filter((pr) => pr.state === "open");
  if (!executing && open.some((pr) => !pr.isDraft && hasPrFailure(pr))) {
    return { column: "blocked", blockerCode: "linked_pr_checks_failed" };
  }
  if (!executing && open.some((pr) => !pr.isDraft && pr.reviewDecision === "review-required")) {
    return { column: "reviewing" };
  }
  if (!knownRun || (!activeClaim && !terminalClaim && claimStatus !== null)) return unknown;
  if (executing || runStatus === "waiting" || (claimStatus === "running" && runStatus === null)) {
    return { column: "running" };
  }
  if (runStatus === "queued") return { column: "pending", pendingReason: "queued_run" };
  if (claimStatus === "claimed") return { column: "pending", pendingReason: "claimed_not_started" };

  const primary = open[0];
  if (primary) {
    const pendingReason = primary.isDraft
      ? "draft_pr_idle"
      : primary.reviewDecision === "approved"
        ? "idle_open_pr_approved"
        : "idle_open_pr_unreviewed";
    return { column: "pending", pendingReason };
  }
  if (claimStatus === "running" && failed && item.failedRunHasSuccessor) {
    return { column: "pending", pendingReason: "active_claim_awaiting_board_reconciliation" };
  }

  if (hasUnresolvedPr(item, prs)) return unknown;
  if (claimStatus === "running" && terminalRun) {
    return { column: "pending", pendingReason: "active_claim_awaiting_board_reconciliation" };
  }

  if (terminalClaim || terminalRun || prs.count > 0) {
    const settledAt = item.settledAt === undefined ? item.card.updatedAt : item.settledAt;
    const settledTime = timestamp(settledAt);
    if (!Number.isFinite(settledTime)) return unknown;
    return settledTime >= cutoff ? { column: "completed" } : undefined;
  }
  return unknown;
}

type ProjectProgress = NonNullable<OperationsSummary["projects"][number]["progress"]>;
type ProjectCounts = Pick<KanbanCard, "environmentId" | "projectId"> & {
  readonly progress: { -readonly [Key in keyof ProjectProgress]: number };
};

export function bucketWorkItems(items: readonly WorkItem[], cutoff: number) {
  const byKey = new Map<string, WorkItem>();
  for (const item of items) {
    const previous = byKey.get(item.card.cardKey);
    if (!previous || newestFirst(item.card.updatedAt, previous.card.updatedAt) < 0) {
      byKey.set(item.card.cardKey, item);
    }
  }

  const columns: Record<Column, BucketedCard[]> = {
    pending: [],
    running: [],
    reviewing: [],
    blocked: [],
    completed: [],
  };
  const projects = new Map<string, ProjectCounts>();
  const ordered = Array.from(byKey.values()).sort((left, right) =>
    comparePosition(cardPosition(left.card), cardPosition(right.card)),
  );

  let droppedUnresolvedWorkItems = 0;
  let earliestCompletedAtMs: number | null = null;
  for (const item of ordered) {
    if (item.deleted || item.superseded) continue;
    const prs = rankPrs(item.linkedPrs ?? [], item.claimPrKey);
    const placement = classify(item, prs, cutoff);
    const settledTime = timestamp(
      item.settledAt === undefined ? item.card.updatedAt : item.settledAt,
    );
    const finishedUnresolved =
      placement?.column === "pending" &&
      placement.pendingReason === "unknown_source_state" &&
      hasUnresolvedPr(item, prs) &&
      !item.linkedPrs?.some((pr) => pr.state === "open") &&
      isFinished(item);
    if (finishedUnresolved && settledTime < cutoff && Number.isFinite(settledTime)) {
      droppedUnresolvedWorkItems++;
      continue;
    }
    if (!placement || (item.archived && placement.column !== "completed")) continue;
    if ((placement.column === "completed" || finishedUnresolved) && Number.isFinite(settledTime)) {
      earliestCompletedAtMs =
        earliestCompletedAtMs === null ? settledTime : Math.min(earliestCompletedAtMs, settledTime);
    }

    const [rankedPrimary, ...additional] = prs.ranked;
    const primary = rankedPrimary && splitPrTitle(rankedPrimary);
    columns[placement.column].push({
      ...item.card,
      ...placement,
      title: (item.card.title || primary?.title || item.fallbackTitle || item.card.cardKey)
        .slice(0, 160)
        .toWellFormed(),
      linkedPrCount: item.linkedPrs == null || prs.claimPrUnobserved ? null : prs.count,
      ...(primary && { prRef: primary.ref }),
      ...(additional.length > 0 && {
        additionalPrNumbers: additional.slice(0, 5).map((pr) => pr.number),
      }),
    });

    const { environmentId, projectId } = item.card;
    const projectKey = JSON.stringify([environmentId, projectId]);
    let project = projects.get(projectKey);
    if (!project) {
      project = {
        environmentId,
        projectId,
        progress: { pending: 0, running: 0, reviewing: 0, blocked: 0, doneInWindow: 0 },
      };
      projects.set(projectKey, project);
    }
    project.progress[placement.column === "completed" ? "doneInWindow" : placement.column]++;
  }

  return {
    projects: Array.from(projects.values()),
    droppedUnresolvedWorkItems,
    earliestCompletedAtMs,
    page(column: Column, offset = 0, limit = 25) {
      const bucket = columns[column];
      const items = bucket.slice(offset, offset + limit);
      const end = offset + items.length;
      return {
        items,
        totalCount: bucket.length,
        nextOffset: items.length > 0 && end < bucket.length ? end : null,
      };
    },
  };
}
