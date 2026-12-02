import { pullRequestChecksRefreshIntervalMs } from "@t3tools/client-runtime/pull-request-checks";
import type { AsyncResult } from "effect/reactivity";
import type { PullRequestCheck } from "@t3tools/contracts";

import { useLiveRefresh } from "./useLiveRefresh";

const EMPTY_PULL_REQUEST_CHECKS_REFRESH_INTERVAL_MS = 45_000;

export const isSettledWithoutChecks = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Success" && result.value === null;

export function usePullRequestChecksRefresh(input: {
  refresh: (() => void) | null;
  enabled: boolean;
  key: string;
  checks: ReadonlyArray<PullRequestCheck>;
}) {
  useLiveRefresh(input.refresh, {
    key: input.key,
    enabled: input.enabled,
    coalesceInterval: true,
    intervalMs:
      input.checks.length === 0
        ? EMPTY_PULL_REQUEST_CHECKS_REFRESH_INTERVAL_MS
        : pullRequestChecksRefreshIntervalMs(input.checks),
  });
}
