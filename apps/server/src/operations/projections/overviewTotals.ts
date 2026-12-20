import type { OperationsSummary, ProjectId } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

import type { loadOperationsData } from "../OperationsLoader.ts";
import { claimPullRequestKey, type kanbanProjection } from "./kanbanProjection.ts";
import type { pendingCardsProjection } from "./pendingCardsProjection.ts";
import { pullRequestKey } from "./workItemBucketing.ts";

type Data = Effect.Success<ReturnType<typeof loadOperationsData>>;
type Decisions = Effect.Success<ReturnType<typeof pendingCardsProjection>>;
type Board = ReturnType<typeof kanbanProjection>;
type Claims = NonNullable<Parameters<typeof kanbanProjection>[0]["board"]>["claims"];
type Snapshot = Data["linkedPrs"][number]["link"]["snapshot"];
type Totals = Omit<OperationsSummary["rollup"], "projectCount">;
const emptyProgress = { pending: 0, running: 0, reviewing: 0, blocked: 0, doneInWindow: 0 };

export const unknownTotals: Totals = {
  progress: null,
  linkedOpenPrCount: null,
  linkedPrChecksSummary: null,
  openDecisionCount: null,
  deliveryIssueCount: null,
};

export function overviewTotals(
  data: Data,
  board: Board,
  decisions: Decisions,
  claims: Claims,
  boardsCovered: (projectId?: ProjectId) => boolean,
) {
  const projectsByThread = new Map(data.threads.map((t) => [t.threadId, t.owningProjectId]));
  const snapshots = new Map<string, Snapshot>();
  const linksByProject = new Map<ProjectId, Map<string, Snapshot>>();
  const claimsByProject = new Map<ProjectId, Set<string>>();
  const unknownPrProjects = new Set<ProjectId>();
  const rollupLinks = new Set<string>();
  const observe = (index: Map<string, Snapshot>, key: string, snapshot: Snapshot) => {
    const previous = index.get(key);
    if (!previous || (snapshot && snapshot.syncedAt > previous.syncedAt)) index.set(key, snapshot);
  };
  for (const { link, threadId } of data.linkedPrs) {
    const key = pullRequestKey(link);
    observe(snapshots, key, link.snapshot);
    const id = projectsByThread.get(threadId);
    if (id === undefined) continue;
    const links = linksByProject.get(id) ?? new Map<string, Snapshot>();
    observe(links, key, link.snapshot);
    linksByProject.set(id, links);
    rollupLinks.add(key);
  }
  for (const claim of claims) {
    const key = claimPullRequestKey(claim);
    if (key === null) unknownPrProjects.add(claim.owningProjectId);
    if (key == null) continue;
    const keys = claimsByProject.get(claim.owningProjectId) ?? new Set<string>();
    keys.add(key);
    claimsByProject.set(claim.owningProjectId, keys);
    rollupLinks.add(key);
  }

  const progress = new Map(board.projects.map((p) => [p.projectId, p.progress]));
  const decisionCounts = new Map<ProjectId, number>();
  const issueCounts = new Map<ProjectId, number>();
  for (const [rows, counts] of [
    [decisions.pending, decisionCounts],
    [decisions.deliveryIssues, issueCounts],
  ] as const) {
    for (const row of rows) counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
  }
  const relayComplete = data.relayCandidatesComplete && decisions.relayCoverageComplete;
  const workBoardsCovered = boardsCovered();
  return (projectId?: ProjectId): Totals => {
    if (data.coverage === "partial") return unknownTotals;
    const links = new Map(projectId === undefined ? undefined : linksByProject.get(projectId));
    const claimed = projectId === undefined ? rollupLinks : (claimsByProject.get(projectId) ?? []);
    for (const key of claimed) observe(links, key, snapshots.get(key) ?? null);
    const checks = { passing: 0, failing: 0, pending: 0, unknown: 0 };
    let linkedOpenPrCount = 0;
    let missingSnapshot =
      !boardsCovered(projectId) ||
      (projectId === undefined ? unknownPrProjects.size > 0 : unknownPrProjects.has(projectId));
    for (const snapshot of links.values()) {
      if (!snapshot) missingSnapshot = true;
      else if (snapshot.state === "open") {
        linkedOpenPrCount++;
        checks[snapshot.checksState ?? "unknown"]++;
      }
    }
    return {
      progress: !workBoardsCovered
        ? null
        : projectId === undefined
          ? {
              pending: board.page("pending", 0, 0).totalCount,
              running: board.page("running", 0, 0).totalCount,
              reviewing: board.page("reviewing", 0, 0).totalCount,
              blocked: board.page("blocked", 0, 0).totalCount,
              doneInWindow: board.page("completed", 0, 0).totalCount,
            }
          : (progress.get(projectId) ?? emptyProgress),
      linkedOpenPrCount: missingSnapshot ? null : linkedOpenPrCount,
      linkedPrChecksSummary: missingSnapshot ? null : checks,
      openDecisionCount: !relayComplete
        ? null
        : projectId === undefined
          ? decisions.openDecisionCount
          : (decisionCounts.get(projectId) ?? 0),
      deliveryIssueCount: !relayComplete
        ? null
        : projectId === undefined
          ? decisions.deliveryIssueCount
          : (issueCounts.get(projectId) ?? 0),
    };
  };
}
