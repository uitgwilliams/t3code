import { useFocusEffect } from "@react-navigation/native";
import {
  PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS,
  pullRequestChecksRefreshIntervalMs,
  resolvePullRequestDetailChecks,
  shouldPollPullRequestChecks,
  shouldPollPullRequestDraftState,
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
  const pollTiming = {
    loaded: live !== null,
    isDraft: live?.isDraft,
    observedAt: checks.data?.observedAt ?? live?.observedAt,
    headUpdatedAt: live?.updatedAt,
  };
  // A failed read keeps polling; only a host that answers "no checks" (null) stops it.
  const checksPollEnabled =
    connected &&
    supported &&
    live?.state === "open" &&
    !(checks.isSuccess && checks.data === null) &&
    shouldPollPullRequestChecks({ checks: liveChecks, ...pollTiming });
  const draftRefreshEnabled =
    connected &&
    refreshDetail !== undefined &&
    shouldPollPullRequestDraftState({
      state: live?.state,
      isDraft: live?.isDraft,
      checks: liveChecks,
    });
  const intervalMs = pullRequestChecksRefreshIntervalMs(liveChecks, pollTiming);
  const { refresh } = checks;
  useFocusEffect(() => {
    if (checksPollEnabled) {
      const timer = setInterval(refresh, intervalMs);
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
