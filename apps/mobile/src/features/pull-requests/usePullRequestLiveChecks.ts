import { useFocusEffect } from "@react-navigation/native";
import {
  latestPullRequestHeadUpdatedAt,
  latestPullRequestObservedAt,
  PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS,
  resolvePullRequestDetailChecks,
  resolvePullRequestPanelChecksPolling,
} from "@t3tools/client-runtime/pull-request-checks";
import type { PullRequestDetail } from "@t3tools/contracts";
import { useEnvironmentServerConfig } from "../../state/entities";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";

/**
 * Re-reads only the checks while an open change request is on screen, so a running CI shows up
 * without paying for a full detail read every poll. Draft PRs fall back to a slow detail refresh
 * so external draft-to-ready transitions are picked up without polling checks.
 */
export function usePullRequestLiveChecks(
  params: PullRequestParams,
  detail: PullRequestDetail | null,
  refreshDetail?: (() => void) | undefined,
): PullRequestDetail | null {
  const target = pullRequestTarget(params);
  const connected = usePullRequestConnected(target.environmentId);
  const supported =
    useEnvironmentServerConfig(target.environmentId)?.environment.capabilities.pullRequestChecks ===
    true;
  const checks = useEnvironmentQuery(
    supported && detail !== null ? composerPullRequests.checks(target) : null,
  );
  // Both reads carry the server's observedAt; without it the poll is the fresher stream.
  const live = resolvePullRequestDetailChecks(detail, checks.data, true);
  const liveChecks = live?.checks ?? [];
  const polling = resolvePullRequestPanelChecksPolling({
    state: live?.state,
    isDraft: live?.isDraft,
    provider: live?.provider,
    checks: liveChecks,
    observedAt: latestPullRequestObservedAt(checks.data?.observedAt, live?.observedAt),
    headUpdatedAt: latestPullRequestHeadUpdatedAt(checks.data?.updatedAt, live?.updatedAt),
    checksHeadSha: checks.data?.headSha,
    detailHeadSha: live?.headSha,
    checksUpdatedAt: checks.data?.updatedAt,
  });
  // A failed read keeps polling; only a host that answers "no checks" (null) stops it.
  const checksPollEnabled =
    connected &&
    supported &&
    live?.state === "open" &&
    !(checks.isSuccess && checks.data === null) &&
    !polling.pollDraftState;
  const draftRefreshEnabled = connected && refreshDetail !== undefined && polling.pollDraftState;
  const { refresh } = checks;
  useFocusEffect(() => {
    if (checksPollEnabled) {
      const timer = setInterval(refresh, polling.intervalMs);
      return () => clearInterval(timer);
    }
    if (draftRefreshEnabled && refreshDetail !== undefined) {
      const timer = setInterval(refreshDetail, PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS);
      return () => clearInterval(timer);
    }
    return undefined;
  });
  return live;
}
