import type { OperationsSummary } from "@t3tools/contracts/operations/m1";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type * as Effect from "effect/Effect";

import type { loadOperationsData } from "../OperationsLoader.ts";
import {
  claimPullRequestKey,
  indexPullRequestEvidence,
  type kanbanProjection,
} from "./kanbanProjection.ts";
import type { pendingCardsProjection } from "./pendingCardsProjection.ts";
import { pullRequestKey } from "./workItemBucketing.ts";

type Data = Effect.Success<ReturnType<typeof loadOperationsData>>;
type Decisions = Effect.Success<ReturnType<typeof pendingCardsProjection>>;
type Board = ReturnType<typeof kanbanProjection>;
type Claims = NonNullable<Parameters<typeof kanbanProjection>[0]["board"]>["claims"];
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
  const threads = new Map(data.threads.map((thread) => [thread.threadId, thread]));
  const evidence = indexPullRequestEvidence(data.linkedPrs);
  const linksByProject = new Map<ProjectId, Set<string>>();
  const unknownPrProjects = new Set<ProjectId>();
  const rollupLinks = new Set<string>();
  const ownBindings = new Set(
    claims.flatMap(({ workerThreadId, owningProjectId }) =>
      workerThreadId !== null && threads.get(workerThreadId)?.owningProjectId === owningProjectId
        ? [workerThreadId]
        : [],
    ),
  );
  const addLink = (projectId: ProjectId, key: string) => {
    const links = linksByProject.get(projectId) ?? new Set<string>();
    links.add(key);
    linksByProject.set(projectId, links);
  };
  for (const { link, threadId } of data.linkedPrs) {
    const thread = threads.get(threadId);
    if (!thread) continue;
    const key = pullRequestKey(link);
    if (thread.independentlySelected || ownBindings.has(threadId))
      addLink(thread.owningProjectId, key);
    rollupLinks.add(key);
  }
  for (const claim of claims) {
    const key = claimPullRequestKey(claim);
    if (key === null) unknownPrProjects.add(claim.owningProjectId);
    if (key == null) continue;
    addLink(claim.owningProjectId, key);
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
    const links = projectId === undefined ? rollupLinks : (linksByProject.get(projectId) ?? []);
    const checks = { passing: 0, failing: 0, pending: 0, unknown: 0 };
    let linkedOpenPrCount = 0;
    let missingSnapshot =
      !boardsCovered(projectId) ||
      (projectId === undefined ? unknownPrProjects.size > 0 : unknownPrProjects.has(projectId));
    const environmentId = data.linkedPrs[0]?.environmentId;
    for (const key of links) {
      const snapshot =
        environmentId === undefined ? null : evidence(environmentId, key)?.link.snapshot;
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
