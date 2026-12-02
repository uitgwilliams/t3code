import {
  pullRequestChecksRefreshIntervalMs,
  type PullRequestChecksTiming,
} from "@t3tools/client-runtime/pull-request-checks";
import type { AsyncResult } from "effect/reactivity";
import type { PullRequestCheck } from "@t3tools/contracts";

import { useLiveRefresh } from "./useLiveRefresh";

export const isSettledWithoutChecks = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Success" && result.value === null;

export function usePullRequestChecksRefresh(
  input: {
    refresh: (() => void) | null;
    enabled: boolean;
    key: string;
    checks: ReadonlyArray<PullRequestCheck>;
    loaded?: boolean | undefined;
    isDraft?: boolean | undefined;
  } & PullRequestChecksTiming,
) {
  useLiveRefresh(input.refresh, {
    key: input.key,
    enabled: input.enabled,
    coalesceInterval: true,
    intervalMs: pullRequestChecksRefreshIntervalMs(input.checks, {
      loaded: input.loaded,
      isDraft: input.isDraft,
      observedAt: input.observedAt,
      headUpdatedAt: input.headUpdatedAt,
    }),
  });
}
