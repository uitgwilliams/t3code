import type { OperationsViewResult } from "@t3tools/contracts/operations/m1";

import { rowPosition } from "../viewBudget.ts";
import type { kanbanProjection } from "./kanbanProjection.ts";

type Blocker = Extract<OperationsViewResult, { readonly _tag: "blockers" }>["items"][number];

const leadHealthGroup = 1;

export const blockerPosition = (blocker: Blocker) =>
  blocker.id.startsWith("lead_health:")
    ? rowPosition("", blocker.id, leadHealthGroup)
    : rowPosition(blocker.observedAt, blocker.id);

export const isLegacyBlockerPosition = ([group, at]: ReturnType<typeof blockerPosition>) =>
  group === leadHealthGroup && at !== Number.MIN_SAFE_INTEGER;

const descriptions = {
  stale_claim: ["stale_claim", "release_stale_claim"],
  stale_claim_parallel_unreleased: ["stale_claim", "release_stale_claim"],
  lead_sync_drift: ["lead_health", "reconcile_claim"],
  failed_or_interrupted_run: ["failed_or_interrupted_run", "inspect_run"],
  unresumable_pending_request: ["unresumable_pending_request", "start_successor_run"],
  pending_decision_blocking: ["pending_decision_blocking", "inspect_pending_decision"],
  decision_delivery_issue: ["decision_delivery_issue", "inspect_delivery_issue"],
  linked_pr_checks_failed: ["linked_pr_checks_failed", "inspect_pull_request"],
} as const;

export function blockersProjection(
  board: ReturnType<typeof kanbanProjection>,
  relayComplete?: boolean,
): Blocker[] {
  const blocked = board.page("blocked", 0, Number.POSITIVE_INFINITY).items;
  return blocked.flatMap((card): Blocker[] => {
    if (card.column !== "blocked") return [];
    const { environmentId, projectId, blockerCode: reasonCode, prRef, threadRef } = card;
    const [kind, remedyCode] = descriptions[reasonCode];
    const coverage =
      kind === "linked_pr_checks_failed"
        ? "linked_only"
        : (kind === "decision_delivery_issue" || kind === "pending_decision_blocking") &&
            (relayComplete ?? board.decisions?.get(environmentId)?.relayCoverageComplete) === false
          ? "partial"
          : "covered";
    return [
      {
        environmentId,
        projectId,
        id: card.cardKey,
        title: card.title,
        observedAt: card.updatedAt,
        severity: "high",
        kind,
        reasonCode,
        remedyCode,
        coverage,
        target:
          kind === "linked_pr_checks_failed" && prRef
            ? {
                kind: "pr",
                environmentId,
                host: prRef.host,
                repository: prRef.repository,
                number: prRef.number,
                url: prRef.url,
              }
            : threadRef
              ? { kind: "thread", ...threadRef }
              : { kind: "roles", environmentId, roleScope: `project:${projectId}` },
      },
    ];
  });
}
