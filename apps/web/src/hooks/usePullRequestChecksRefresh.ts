import type { PullRequestCheck } from "@t3tools/contracts/pullRequest";
import { useLiveRefresh } from "./useLiveRefresh";
import {
  resolvePullRequestPanelChecksPolling,
  type PullRequestChecksTiming,
} from "@t3tools/client-runtime/pull-request-checks";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

export const isSettledWithoutChecks = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Success" && result.value === null;

export function usePullRequestChecksRefresh(
  input: {
    refresh: (() => void) | null;
    enabled: boolean;
    key: string;
    checks: ReadonlyArray<PullRequestCheck>;
    intervalMs?: number | undefined;
    isDraft?: boolean | undefined;
    checksHeadSha?: string | undefined;
    checksUpdatedAt?: string | undefined;
    checksObservedAt?: number | undefined;
    headObservedAt?: number | undefined;
  } & PullRequestChecksTiming,
) {
  const intervalMs =
    input.intervalMs ??
    resolvePullRequestPanelChecksPolling({
      checks: input.checks,
      isDraft: input.isDraft,
      provider: input.provider,
      observedAt: input.observedAt,
      headUpdatedAt: input.headUpdatedAt,
      checksHeadSha: input.checksHeadSha,
      checksUpdatedAt: input.checksUpdatedAt,
      checksObservedAt: input.checksObservedAt,
      headObservedAt: input.headObservedAt,
    }).intervalMs;
  useLiveRefresh(input.refresh, {
    key: input.key,
    enabled: input.enabled,
    coalesceInterval: true,
    intervalMs,
  });
}
