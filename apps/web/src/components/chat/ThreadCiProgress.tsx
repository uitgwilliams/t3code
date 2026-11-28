import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadPullRequestLink } from "@t3tools/contracts";
import { ChevronDownIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";

import { usePullRequestChecksRefresh } from "~/hooks/usePullRequestChecksRefresh";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQueryRefresh, useEnvironmentQuerySelector } from "~/state/query";

import { pullRequestCheckStatusLabel } from "../pullRequest/pullRequestPresentation";
import { estimateCiJob, estimateThreadCiProgress } from "./threadCiProgress.logic";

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
  const atom =
    link === null || (link.snapshot !== null && link.snapshot.state !== "open")
      ? null
      : pullRequestEnvironment.checks({
          environmentId,
          input: { projectId, host: link.host, repository: link.repository, number: link.number },
        });
  const result = useEnvironmentQuerySelector(atom, selectEnvironmentQueryData);
  const query = useEnvironmentQueryRefresh(atom);
  const checks = result?.checks ?? [];
  const key = `thread-ci:${environmentId}:${projectId}:${link?.url ?? ""}`;
  usePullRequestChecksRefresh({
    refresh: () => {
      if (!query.isPending()) query.refresh();
    },
    enabled: atom !== null && (result === null || result.state === "open"),
    key,
    checks,
  });
  if (atom === null || link === null || (result !== null && result.state !== "open")) return null;
  const observedAt = result?.observedAt ?? 0;
  const estimate = estimateThreadCiProgress(checks, observedAt);
  const state = {
    waiting: gt("Waiting for checks"),
    queued: gt("CI queued"),
    failed: gt("CI failed"),
    passed: gt("CI passed"),
    blocked: gt("Awaiting approval"),
    running: gt("CI running"),
  }[estimate.state];
  const timing =
    estimate.state !== "running"
      ? null
      : estimate.overrunMs > 0
        ? gt("+{minutes} min over estimate", { minutes: Math.ceil(estimate.overrunMs / 60_000) })
        : estimate.remainingMs === null
          ? gt("Estimating…")
          : gt("~{minutes} min left", {
              minutes: Math.max(1, Math.ceil(estimate.remainingMs / 60_000)),
            });

  return (
    <details className="mb-1 rounded-lg border border-border bg-card text-xs">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <span className="font-medium">#{link.number}</span>
        <span className="text-muted-foreground">{state}</span>
        <span className="ml-auto flex items-center gap-2 tabular-nums">
          {estimate.percent === null ? null : (
            <>
              <progress
                className="h-1.5 w-16 overflow-hidden rounded-full border-0 bg-muted accent-info [&::-moz-progress-bar]:bg-info [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-info"
                aria-label={gt("Estimated CI progress")}
                max={100}
                value={estimate.percent}
              />
              <span>{estimate.percent}%</span>
            </>
          )}
          {timing === null ? null : <span>{timing}</span>}
          <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground" />
        </span>
      </summary>
      <div className="max-h-48 overflow-y-auto border-t border-border px-3 py-2">
        {checks.length === 0 ? (
          state
        ) : (
          <ul className="space-y-1">
            {checks.map((check) => {
              const timing = estimateCiJob(check, observedAt);
              return (
                <li key={`${check.name}:${check.url ?? ""}`} className="flex justify-between gap-2">
                  {check.url === null ? (
                    check.name
                  ) : (
                    <a
                      href={check.url}
                      target="_blank"
                      rel="noreferrer"
                      className="hover:underline"
                    >
                      {check.name}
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
  );
}
