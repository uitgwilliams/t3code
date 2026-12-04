import {
  PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS,
  pullRequestCheckDisplayName,
  pullRequestChecksRefreshIntervalMs,
  shouldPollPullRequestChecks,
  shouldPollPullRequestDraftState,
} from "@t3tools/client-runtime/pull-request-checks";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadPullRequestLink } from "@t3tools/contracts";
import { ChevronDownIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { isSettledWithoutChecks } from "~/hooks/usePullRequestChecksRefresh";
import {
  linkedPullRequestDetailAtom,
  pullRequestEnvironment,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import { useEnvironmentQueryRefresh, useEnvironmentQuerySelector } from "~/state/query";

import { pullRequestCheckStatusLabel } from "../pullRequest/pullRequestPresentation";
import { ComposerBanner } from "./ComposerBanner";
import {
  advanceCiProgressClock,
  clampCiProgressPercent,
  createCiProgressTicker,
  estimateCiJob,
  estimateThreadCiProgress,
  isThreadCiProgressActive,
  type CiProgressClockAnchor,
  type CiProgressHighWater,
} from "./threadCiProgress.logic";

const never = () => () => {};
const noTick = () => 0;

const ciProgressTick = createCiProgressTicker();

export function ThreadCiProgress({
  environmentId,
  projectId,
  links,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  links: ReadonlyArray<ThreadPullRequestLink>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const link = resolveThreadCurrentPullRequestLink(links);
  const reference =
    link === null
      ? null
      : { projectId, host: link.host, repository: link.repository, number: link.number };
  const atom =
    reference === null ||
    (link !== null && link.snapshot !== null && link.snapshot.state !== "open")
      ? null
      : pullRequestEnvironment.checks({
          environmentId,
          input: reference,
        });
  const sharedSummary = useSharedPullRequestSummary(environmentId, reference);
  const result = useEnvironmentQuerySelector(atom, selectEnvironmentQueryData);
  const checksSettledEmpty = useEnvironmentQuerySelector(atom, isSettledWithoutChecks);
  const query = useEnvironmentQueryRefresh(atom);
  const checks = result?.checks ?? [];
  const isDraft = (sharedSummary?.isDraft ?? link?.snapshot?.isDraft) === true;
  const prState = result?.state ?? sharedSummary?.state ?? link?.snapshot?.state ?? "open";
  const headUpdatedAt = sharedSummary?.updatedAt ?? link?.snapshot?.updatedAt ?? link?.linkedAt;
  const key = `workspace-pr-checks:${environmentId}:${projectId}:${link?.host}:${link?.repository}:${link?.number}`;
  const visible =
    atom !== null && !checksSettledEmpty && (result === null || result.state === "open");
  const pollTiming = {
    loaded: result !== null,
    isDraft,
    observedAt: result?.observedAt,
    headUpdatedAt,
  };
  const pollEnabled = visible && shouldPollPullRequestChecks({ checks, ...pollTiming });
  const draftRefreshEnabled =
    visible && shouldPollPullRequestDraftState({ state: prState, isDraft, checks });
  const summaryAtom =
    draftRefreshEnabled && reference !== null
      ? linkedPullRequestDetailAtom({ environmentId, input: reference })
      : null;
  const summaryQuery = useEnvironmentQueryRefresh(summaryAtom);
  useLiveRefresh(
    () => {
      if (!query.isPending()) query.refresh();
    },
    {
      enabled: pollEnabled,
      key,
      coalesceInterval: true,
      intervalMs: pullRequestChecksRefreshIntervalMs(checks, pollTiming),
    },
  );
  useLiveRefresh(
    () => {
      if (!summaryQuery.isPending()) summaryQuery.refresh();
    },
    {
      enabled: draftRefreshEnabled,
      key: `workspace-pr-draft:${key}`,
      coalesceInterval: true,
      intervalMs: PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS,
    },
  );
  const observedAt = result?.observedAt ?? 0;
  const active =
    visible && link !== null && observedAt > 0 && isThreadCiProgressActive(checks, { isDraft });
  const localNow = useSyncExternalStore(
    active ? ciProgressTick.subscribe : never,
    active ? ciProgressTick.getSnapshot : noTick,
    noTick,
  );
  const [storedAnchor, setAnchor] = useState<CiProgressClockAnchor | null>(null);
  const [storedHighWater, setHighWater] = useState<CiProgressHighWater | null>(null);

  const clock = advanceCiProgressClock(storedAnchor, key, observedAt, active ? localNow : 0);
  if (clock.anchor !== storedAnchor) setAnchor(clock.anchor);

  const headSha = result?.headSha ?? sharedSummary?.headSha ?? link?.watch?.headSha ?? null;
  const headKey = headSha === null ? key : `${key}:${headSha}`;
  const estimate =
    visible && link !== null
      ? estimateThreadCiProgress(checks, clock.now, {
          isDraft,
          loaded: result !== null,
          headUpdatedAt,
        })
      : null;
  const pending =
    estimate !== null && (estimate.state === "running" || estimate.state === "queued");
  const highWater = clampCiProgressPercent(
    storedHighWater,
    headKey,
    checks,
    pending ? estimate.percent : null,
    pending,
  );
  if (highWater !== storedHighWater) setHighWater(highWater);

  if (!visible || link === null || estimate === null) return null;
  const percent = pending ? (highWater?.percent ?? estimate.percent) : estimate.percent;
  const state = {
    waiting: gt("Waiting for checks"),
    none: gt("No checks reported"),
    draft: gt("Draft: CI runs when ready"),
    skipped: gt("Checks skipped"),
    queued: gt("CI queued"),
    failed: gt("CI failed"),
    passed: gt("CI passed"),
    blocked: gt("Awaiting approval"),
    running: gt("CI running"),
  }[estimate.state];
  const timing =
    estimate.state !== "running" && estimate.state !== "queued"
      ? null
      : estimate.overrunMs > 0
        ? gt("+{minutes} min over estimate", { minutes: Math.ceil(estimate.overrunMs / 60_000) })
        : estimate.remainingMs !== null
          ? gt("~{minutes} min left", {
              minutes: Math.max(1, Math.ceil(estimate.remainingMs / 60_000)),
            })
          : estimate.queuedCount > 0
            ? gt("{count, plural, one {{count} job queued} other {{count} jobs queued}}", {
                count: estimate.queuedCount,
              })
            : percent === null
              ? gt("Estimating…")
              : null;

  const occurrences = new Map<string, number>();
  return (
    <ComposerBanner.Root detached className="mb-1">
      <details className="group/ci">
        <ComposerBanner.Row
          render={<summary />}
          className="cursor-pointer list-none [&::-webkit-details-marker]:hidden"
        >
          <ComposerBanner.Content>
            <span className="font-medium">#{link.number}</span>
            <span className="text-muted-foreground">{state}</span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="pr-2 tabular-nums">
            {percent === null ? null : (
              <>
                <progress
                  className="h-1.5 w-16 overflow-hidden rounded-full border-0 bg-muted accent-info [&::-moz-progress-bar]:bg-info [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-info"
                  aria-label={gt("Estimated CI progress")}
                  max={100}
                  value={percent}
                />
                <span>{percent}%</span>
              </>
            )}
            {timing === null ? null : <span>{timing}</span>}
            <ChevronDownIcon
              aria-hidden
              className="size-3 text-muted-foreground group-open/ci:rotate-180"
            />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <div className="max-h-48 overflow-y-auto border-t border-border px-3 py-2">
          {checks.length === 0 ? (
            state
          ) : (
            <ul className="space-y-1">
              {checks.map((check) => {
                const identity = JSON.stringify([check.name, check.url]);
                const occurrence = occurrences.get(identity) ?? 0;
                occurrences.set(identity, occurrence + 1);
                const timing = estimateCiJob(check, clock.now);
                const name = pullRequestCheckDisplayName(check.name);
                return (
                  <li key={`${identity}:${occurrence}`} className="flex justify-between gap-2">
                    {check.url === null ? (
                      name
                    ) : (
                      <a
                        href={check.url}
                        target="_blank"
                        rel="noreferrer"
                        className="hover:underline"
                      >
                        {name}
                      </a>
                    )}
                    <span className="shrink-0 text-muted-foreground">
                      {timing === null || timing.remainingMs < 0
                        ? pullRequestCheckStatusLabel(check, messages)
                        : `${timing.percent}%`}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </details>
    </ComposerBanner.Root>
  );
}
