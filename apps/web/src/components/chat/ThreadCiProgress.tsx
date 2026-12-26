import { minuteTick, toServerClock } from "@t3tools/client-runtime/clock";
import {
  PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS,
  pullRequestCheckDisplayName,
  shouldPollPullRequestChecks,
  shouldPollPullRequestDraftState,
} from "@t3tools/client-runtime/pull-request-checks";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestCheck,
  PullRequestRepoWorkflowRun,
  PullRequestRepoWorkflowRuns,
} from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { ChevronDownIcon } from "lucide-react";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { ordinal, part, plural, useGT, useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import {
  linkedPullRequestDetailAtom,
  pullRequestEnvironment,
  useThreadCiObservations,
  useWorkingPullRequestKeys,
} from "~/state/pullRequests";
import { useEnvironmentQueryRefresh, useEnvironmentQuerySelector } from "~/state/query";
import { cn } from "~/lib/utils";

import { pullRequestCheckStatusLabel } from "../pullRequest/pullRequestPresentation";
import { ComposerBanner } from "./ComposerBanner";
import {
  actionsRunId,
  advanceCiProgressClock,
  buildThreadCiQueue,
  clampCiProgressPercent,
  createCiProgressTicker,
  estimateCiJob,
  estimateThreadCiProgress,
  isOpenThreadCiPullRequest,
  isThreadCiProgressActive,
  isWithinCiRecentWindow,
  lastCiResultAtMs,
  partitionThreadCiHistory,
  selectHeaderFailedCiEntries,
  selectThreadCiLead,
  threadCiChecksRefreshSchedule,
  type CiProgressClockAnchor,
  type CiProgressHighWater,
  type ThreadCiState,
} from "./threadCiProgress.logic";

const never = () => () => {};
const noTick = () => 0;
const noMinute = () => "";
const emptyChecks: ReadonlyArray<PullRequestCheck> = [];
const ciProgressTick = createCiProgressTicker();
const queueRow = "flex min-h-6 min-w-0 items-center gap-2 px-1";
const detailsSummary = "cursor-pointer list-none [&::-webkit-details-marker]:hidden";

const selectRepoQueue = (
  result: AsyncResult.AsyncResult<PullRequestRepoWorkflowRuns | null, unknown>,
) => (result._tag === "Success" ? result.value : undefined);

type Gt = ReturnType<typeof useGT>;
type Observation = ReturnType<typeof useThreadCiObservations>[number];

function entryOf(observation: Observation) {
  const { result, summary, link } = observation;
  const checks = result?.checks ?? emptyChecks;
  const isDraft = (summary?.isDraft ?? link.snapshot?.isDraft) === true;
  const observedAt = result?.observedAt ?? 0;
  const headUpdatedAt = summary?.updatedAt ?? link.snapshot?.updatedAt ?? link.linkedAt;
  const timing = { loaded: result !== null, isDraft, observedAt, headUpdatedAt };
  const estimate = estimateThreadCiProgress(checks, observedAt, timing);
  const headSha = result?.headSha ?? summary?.headSha ?? link.watch?.headSha ?? undefined;
  const lastResultAt = lastCiResultAtMs({
    checks,
    resultUpdatedAt: result?.updatedAt,
    summaryUpdatedAt: summary?.updatedAt,
    link,
  });
  return { ...observation, checks, timing, estimate, state: estimate.state, headSha, lastResultAt };
}

type Entry = ReturnType<typeof entryOf>;

function stateLabel(state: ThreadCiState, gt: Gt) {
  switch (state) {
    case "waiting":
      return gt`Waiting for checks`;
    case "none":
      return gt`No checks reported`;
    case "draft":
      return gt`Draft: CI runs when ready`;
    case "skipped":
      return gt`Checks skipped`;
    case "queued":
      return gt`CI queued`;
    case "failed":
      return gt`CI failed`;
    case "passed":
      return gt`CI passed`;
    case "blocked":
      return gt`Awaiting approval`;
    case "running":
      return gt`CI running`;
  }
}

function elapsedLabel(ms: number, gt: Gt, detail = false): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return gt`${{ hours: Math.floor(minutes / 60) }}h`;
  if (minutes === 0) return gt`${{ seconds }}s`;
  if (detail) return gt`${{ minutes }}m ${{ seconds: seconds % 60 }}s`;
  return gt`${{ minutes }}m`;
}

function ageLabel(ms: number, gt: Gt): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return gt`${{ days: Math.floor(hours / 24) }}d ago`;
  if (hours >= 1) return gt`${{ hours }}h ago`;
  if (minutes >= 1) return gt`${{ minutes }}m ago`;
  return gt`${{ seconds }}s ago`;
}

function olderToggleLabel(
  summary: { readonly total: number; readonly passed: number; readonly failed: number },
  gt: Gt,
): string {
  const { total, passed, failed } = summary;
  if (passed > 0 && failed > 0) {
    return gt`Show ${{ count: total }} older · ${{ passed }} passed, ${{ failed }} failed`;
  }
  if (passed > 0) {
    return gt`Show ${{ count: total }} older · ${{ passed }} passed`;
  }
  if (failed > 0) {
    return gt`Show ${{ count: total }} older · ${{ failed }} failed`;
  }
  return gt`Show ${{ count: total }} older`;
}

function shortRepositoryName(repository: string): string {
  return repository.split("/").at(-1) ?? repository;
}

function isPending(state: ThreadCiState) {
  return state === "running" || state === "queued" || state === "waiting";
}

function repoOf(link: ThreadPullRequestLink) {
  return { host: link.host.toLowerCase(), repository: link.repository.toLowerCase() };
}

function repoKey(link: ThreadPullRequestLink) {
  const { host, repository } = repoOf(link);
  return host + "/" + repository;
}

function ThreadCiChecksRefresh({
  entry,
  environmentId,
  state,
  headline,
}: {
  entry: Entry;
  environmentId: EnvironmentId;
  state: ThreadCiState;
  headline: boolean;
}) {
  const { atom, reference, link, summary, checks, timing, result } = entry;
  const query = useEnvironmentQueryRefresh(atom);
  const key = `workspace-pr-checks:${environmentId}:${reference.projectId}:${link.host}:${link.repository}:${link.number}`;
  const draftRefreshEnabled = shouldPollPullRequestDraftState({
    state: result?.state ?? summary?.state ?? link.snapshot?.state ?? "open",
    isDraft: timing.isDraft,
    checks,
  });
  const summaryQuery = useEnvironmentQueryRefresh(
    draftRefreshEnabled ? linkedPullRequestDetailAtom({ environmentId, input: reference }) : null,
  );
  useLiveRefresh(
    () => {
      if (!query.isPending()) query.refresh();
    },
    {
      key,
      enabled: shouldPollPullRequestChecks({ checks, ...timing }),
      ...threadCiChecksRefreshSchedule({
        checks,
        timing,
        state,
        headline,
        reportedStates: [link.snapshot?.checksState, summary?.checksState],
      }),
    },
  );
  useLiveRefresh(
    () => {
      if (!summaryQuery.isPending()) summaryQuery.refresh();
    },
    {
      key: "workspace-pr-draft:" + key,
      enabled: draftRefreshEnabled,
      coalesceInterval: true,
      intervalMs: PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS,
    },
  );
  return null;
}

function CiStateMark({ state }: { state: ThreadCiState }) {
  const mark =
    state === "passed" ? "✓" : state === "failed" ? "✕" : state === "running" ? "●" : "○";
  return (
    <span
      aria-hidden
      className={cn("w-3 shrink-0 text-center text-3xs", {
        "text-info": state === "running",
        "text-success": state === "passed",
        "text-error": state === "failed",
        "text-muted-foreground": state !== "running" && state !== "passed" && state !== "failed",
      })}
    >
      {mark}
    </span>
  );
}

function CiProgressBar({ percent, compact = false }: { percent: number; compact?: boolean }) {
  const gt = useGT();
  return (
    <progress
      className={cn(
        "h-1.5 shrink-0 overflow-hidden rounded-full border-0 bg-muted accent-info [&::-moz-progress-bar]:bg-info [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-info",
        compact ? "hidden w-10 @sm:block" : "w-10 @sm:w-16",
      )}
      aria-label={gt`Estimated CI progress`}
      max={100}
      value={percent}
    />
  );
}

function CiChecks({
  checks,
  now,
  state,
}: {
  checks: ReadonlyArray<PullRequestCheck>;
  now: number;
  state: ThreadCiState;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (checks.length === 0) return <span>{stateLabel(state, gt)}</span>;

  const occurrences = new Map<string, number>();
  return (
    <ul className="space-y-1">
      {checks.map((check) => {
        const identity = JSON.stringify([check.name, check.url]);
        const occurrence = occurrences.get(identity) ?? 0;
        occurrences.set(identity, occurrence + 1);
        const timing = estimateCiJob(check, now);
        const name = pullRequestCheckDisplayName(check.name);
        return (
          <li key={identity + ":" + occurrence} className="flex justify-between gap-2">
            {check.url === null ? (
              <span className="min-w-0 truncate">{name}</span>
            ) : (
              <a
                href={check.url}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 truncate hover:underline"
              >
                {name}
              </a>
            )}
            <span
              className={cn(
                "shrink-0 text-muted-foreground",
                check.status === "failure" && "text-error",
              )}
            >
              {timing === null || timing.remainingMs < 0
                ? pullRequestCheckStatusLabel(check, messages)
                : String(timing.percent) + "%"}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function QueuePosition({ position }: { position?: number | undefined }) {
  return (
    <span aria-hidden className="w-4 shrink-0 text-right tabular-nums text-muted-foreground">
      {position}
    </span>
  );
}

function RunElapsed({ run, now }: { run: PullRequestRepoWorkflowRun; now: number }) {
  const gt = useGT();
  const elapsed = now - (run.startedAt ?? run.queuedAt);
  return (
    <>
      <span className="@sm:hidden">{elapsedLabel(elapsed, gt)}</span>
      <span className="hidden @sm:inline">
        {run.status === "queued"
          ? gt`waiting ${{ elapsed: elapsedLabel(elapsed, gt) }}`
          : elapsedLabel(elapsed, gt, true)}
      </span>
    </>
  );
}

function LinkedCiRow({
  entry,
  state,
  now,
  run,
  position,
  tagged,
  percent,
  repoLabel,
  resultAgeMs,
  muted = false,
}: {
  entry: Entry;
  state: ThreadCiState;
  now: number;
  run?: PullRequestRepoWorkflowRun | undefined;
  position?: number | undefined;
  tagged?: boolean;
  percent?: number | null | undefined;
  repoLabel?: string | undefined;
  resultAgeMs?: number | null | undefined;
  muted?: boolean;
}) {
  const gt = useGT();
  const title = entry.summary?.title ?? entry.link.snapshot?.title ?? run?.title;
  const runChecks =
    run === undefined
      ? emptyChecks
      : entry.checks.filter((check) => actionsRunId(check) === run.id);
  const checks = runChecks.length > 0 ? runChecks : entry.checks;
  const failed = checks.filter(
    (check) => check.status === "failure" || check.status === "cancelled",
  ).length;
  const checkNow = Math.max(entry.timing.observedAt, now);
  const ageText = resultAgeMs != null ? ageLabel(resultAgeMs, gt) : null;
  const highlightFailed = run === undefined && state === "failed";
  return (
    <li>
      <details className="group/ci-run">
        <summary
          className={cn(
            queueRow,
            detailsSummary,
            "rounded-md",
            highlightFailed ? "bg-error/5 hover:bg-error/10" : "hover:bg-foreground/5",
          )}
        >
          {tagged ? <QueuePosition position={position} /> : null}
          <CiStateMark state={state} />
          <span
            className={cn(
              "shrink-0 font-medium",
              muted && !highlightFailed && "text-muted-foreground",
            )}
          >
            #{entry.link.number}
          </span>
          {tagged ? (
            <span className="shrink-0 rounded-sm bg-info/10 px-1 text-info">
              <span className="@sm:hidden">{gt`here`}</span>
              <span className="hidden @sm:inline">{gt`this thread`}</span>
            </span>
          ) : null}
          <span className="hidden min-w-0 flex-1 truncate text-muted-foreground @sm:inline">
            {title}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2 tabular-nums text-muted-foreground">
            {state === "running" && percent != null ? (
              <>
                <CiProgressBar percent={percent} compact />
                <span>{percent}%</span>
              </>
            ) : null}
            {run !== undefined ? (
              <RunElapsed run={run} now={now} />
            ) : state === "failed" && failed > 0 ? (
              <>
                <span className="text-error">
                  {gt`${{ failed }} of ${{ count: checks.length }} failed`}
                </span>
                {repoLabel !== undefined || ageText !== null ? (
                  <span className="hidden @sm:inline">
                    {[repoLabel, ageText].filter((part) => part != null).join(" · ")}
                  </span>
                ) : null}
              </>
            ) : state === "passed" && ageText !== null ? (
              <>
                {repoLabel !== undefined ? (
                  <span className="hidden @sm:inline">{repoLabel + " · " + ageText}</span>
                ) : null}
                <span className={repoLabel !== undefined ? "@sm:hidden" : undefined}>
                  {ageText}
                </span>
              </>
            ) : (
              <>
                {repoLabel !== undefined ? (
                  <span className="hidden @sm:inline">{repoLabel + " · "}</span>
                ) : null}
                <span className={cn(state === "failed" && "text-error")}>
                  {stateLabel(state, gt)}
                </span>
              </>
            )}
            <ChevronDownIcon aria-hidden className="size-3 group-open/ci-run:rotate-180" />
          </span>
        </summary>
        <div
          className={cn(
            "mx-1 mb-1 border-l border-border py-1 pr-1 pl-3",
            tagged ? "ml-8 @sm:ml-12" : "ml-5",
          )}
        >
          <CiChecks checks={checks} now={checkNow} state={state} />
        </div>
      </details>
    </li>
  );
}

function UnlinkedCiRow({
  run,
  label,
  position,
  href,
  now,
}: {
  run: PullRequestRepoWorkflowRun;
  label: string;
  position: number;
  href: string;
  now: number;
}) {
  return (
    <li>
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className={cn(
          queueRow,
          "rounded-md text-muted-foreground opacity-80 hover:bg-foreground/5 hover:text-foreground hover:opacity-100",
        )}
      >
        <QueuePosition position={position} />
        <CiStateMark state={run.status} />
        <span className="min-w-0 truncate font-medium">{label}</span>
        <span className="hidden min-w-0 flex-1 truncate @sm:inline">
          {run.pullRequestNumbers.length > 0
            ? run.title || run.name
            : [run.event, run.headSha.slice(0, 7), run.name].filter(Boolean).join(" · ")}
        </span>
        <span className="ml-auto shrink-0 pr-5 tabular-nums">
          <RunElapsed run={run} now={now} />
        </span>
      </a>
    </li>
  );
}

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
  const workingPullRequestKeys = useWorkingPullRequestKeys(links);
  const observations = useThreadCiObservations(environmentId, projectId, links);
  const openObservations: Array<Observation> = [];
  const closedObservations: Array<Observation> = [];
  for (const observation of observations) {
    if (
      isOpenThreadCiPullRequest({
        link: observation.link,
        resultState: observation.result?.state,
        summaryState: observation.summary?.state,
      })
    ) {
      openObservations.push(observation);
    } else {
      closedObservations.push(observation);
    }
  }
  const entries = openObservations.map(entryOf);
  const needsMinuteClock = entries.some(
    (entry) => entry.state !== "running" && entry.state !== "queued",
  );
  const minuteNow = useSyncExternalStore(
    needsMinuteClock ? minuteTick.subscribe : never,
    needsMinuteClock ? minuteTick.getSnapshot : noMinute,
    noMinute,
  );
  const serverNowMs =
    minuteNow === "" ? 0 : toServerClock(environmentId, Date.parse(minuteNow + ":00.000Z"));
  const entriesObservedNow = entries.reduce(
    (latest, entry) => Math.max(latest, entry.timing.observedAt),
    0,
  );
  const checkObservedNow = Math.max(serverNowMs, entriesObservedNow);
  const checkLead = selectThreadCiLead(
    entries.map((entry) => ({
      link: entry.link,
      state: entry.state,
      lastResultAt: entry.lastResultAt,
      recent: isWithinCiRecentWindow(entry.lastResultAt, checkObservedNow),
      entry,
    })),
  );
  const repositoryKey = checkLead === null ? "" : repoKey(checkLead.link);
  const repo = checkLead === null ? null : repoOf(checkLead.link);
  const repoAtom =
    repo === null ? null : pullRequestEnvironment.repoWorkflowRuns({ environmentId, input: repo });
  const answer = useEnvironmentQuerySelector(repoAtom, selectRepoQueue);
  const repoQuery = useEnvironmentQueryRefresh(repoAtom);
  const repoEntries = entries.filter((entry) => repoKey(entry.link) === repositoryKey);
  const closedRepoPullRequests = [
    ...links
      .filter(
        (link) =>
          repoKey(link) === repositoryKey &&
          link.snapshot !== null &&
          link.snapshot.state !== "open",
      )
      .map((link) => ({
        number: link.number,
        headSha: link.watch?.headSha ?? undefined,
      })),
    ...closedObservations
      .filter((observation) => repoKey(observation.link) === repositoryKey)
      .map((observation) => ({
        number: observation.link.number,
        headSha:
          observation.result?.headSha ??
          observation.summary?.headSha ??
          observation.link.watch?.headSha ??
          undefined,
        checks: observation.result?.checks,
      })),
  ];
  const pendingChecks = repoEntries.some(({ state }) => isPending(state));
  const repoQueue =
    answer == null
      ? null
      : buildThreadCiQueue(repoEntries, answer.runs, {
          excludedPullRequests: closedRepoPullRequests,
        });
  const externalChecks =
    repoQueue !== null &&
    repoQueue.linkedStates.size === 0 &&
    repoEntries.some(({ checks }) => checks.length > 0) &&
    repoEntries.every(
      ({ result, checks }) =>
        result !== null && checks.every((check) => actionsRunId(check) === null),
    );
  const queue = externalChecks ? null : repoQueue;
  useLiveRefresh(
    () => {
      if (!repoQuery.isPending()) repoQuery.refresh();
    },
    {
      enabled:
        repoAtom !== null &&
        answer !== null &&
        !externalChecks &&
        (pendingChecks || (queue?.rows.length ?? 0) > 0),
      key: "workspace-repo-workflows:" + environmentId + ":" + repositoryKey,
      coalesceInterval: true,
      intervalMs: 45_000,
    },
  );

  const observedNow = Math.max(answer?.observedAt ?? 0, entriesObservedNow);
  const baseHistoryNow = Math.max(serverNowMs, observedNow);
  const resolvedEntries = entries.map((entry) => {
    const runState = queue?.linkedStates.get(entry);
    const state = entry.state === "running" ? entry.state : (runState ?? entry.state);
    return {
      link: entry.link,
      state,
      lastResultAt: entry.lastResultAt,
      recent: isWithinCiRecentWindow(entry.lastResultAt, baseHistoryNow),
      entry,
    };
  });
  const lead = selectThreadCiLead(resolvedEntries);
  const [expanded, setExpanded] = useState(false);
  const [showOlder, setShowOlder] = useState(false);
  const ticking =
    (lead !== null && isThreadCiProgressActive(lead.entry.checks, lead.entry.timing)) ||
    (expanded && (queue?.rows.length ?? 0) > 0);
  const localNow = useSyncExternalStore(
    ticking ? ciProgressTick.subscribe : never,
    ticking ? ciProgressTick.getSnapshot : noTick,
    noTick,
  );
  const [checkAnchor, setCheckAnchor] = useState<CiProgressClockAnchor | null>(null);
  const [queueAnchor, setQueueAnchor] = useState<CiProgressClockAnchor | null>(null);
  const [storedHighWater, setHighWater] = useState<CiProgressHighWater | null>(null);
  const key = lead === null ? "" : environmentId + ":" + threadPullRequestKeyOf(lead.link);
  const clock = advanceCiProgressClock(
    checkAnchor,
    key,
    lead?.entry.timing.observedAt ?? 0,
    localNow,
  );
  if (clock.anchor !== checkAnchor) setCheckAnchor(clock.anchor);
  const queueClock = advanceCiProgressClock(
    queueAnchor,
    repositoryKey,
    answer?.observedAt ?? 0,
    localNow,
  );
  if (queueClock.anchor !== queueAnchor) setQueueAnchor(queueClock.anchor);

  if (lead === null) return null;
  const { entry, state, link } = lead;
  const estimate = estimateThreadCiProgress(entry.checks, clock.now, entry.timing);
  const headSha = entry.headSha;
  const headKey = headSha == null ? key : key + ":" + headSha;
  const estimating = state === "running" || state === "queued";
  const estimatePercent = estimating && estimate.percent === 100 ? null : estimate.percent;
  const highWater = clampCiProgressPercent(
    storedHighWater,
    headKey,
    entry.checks,
    estimating ? estimatePercent : null,
    estimating,
  );
  if (highWater !== storedHighWater) setHighWater(highWater);

  const historyNow = Math.max(baseHistoryNow, queueClock.now, clock.now);
  const hideProgress =
    resolvedEntries.every((item) => item.state === "passed") &&
    (entries.length > 1 || queue !== null);
  const percent = hideProgress
    ? null
    : estimating
      ? (highWater?.percent ?? estimatePercent)
      : estimatePercent;
  const timing = !estimating
    ? null
    : estimate.overrunMs > 0
      ? gt`+${{ minutes: Math.ceil(estimate.overrunMs / 60_000) }} min over estimate`
      : estimate.remainingMs !== null
        ? gt`~${{ minutes: Math.max(1, Math.ceil(estimate.remainingMs / 60_000)) }} min left`
        : estimate.queuedCount > 0
          ? gt`${plural(
              { count: estimate.queuedCount },
              {
                one: part`${{ count: estimate.queuedCount }} job queued`,
                other: part`${{ count: estimate.queuedCount }} jobs queued`,
              },
            )}`
          : percent === null
            ? gt`Estimating…`
            : null;
  const failed = selectHeaderFailedCiEntries(resolvedEntries, {
    lead,
    now: historyNow,
    workingPullRequestKeys,
    keyOf: threadPullRequestKeyOf,
  });
  const waiting = state === "queued" ? (queue?.waiting(entry) ?? null) : null;
  const linkedQueued = resolvedEntries.filter(
    (item) => item !== lead && item.state === "queued",
  ).length;
  const queueSummary =
    queue === null
      ? linkedQueued > 0
        ? gt`+${{ count: linkedQueued }} queued`
        : null
      : queue.rows.length === 0
        ? gt`repo queue empty`
        : failed.length > 0 && queue.running === 1 && queue.queued > 0 && state === "running"
          ? gt`repo: ${{ queued: queue.queued }} queued`
          : gt`repo: ${{ running: queue.running }} running · ${{ queued: queue.queued }} queued`;
  const otherRuns =
    queue === null ? linkedQueued : queue.rows.length - Number(queue.linkedStates.has(entry));
  const inQueue = new Set(
    queue === null ? [] : resolvedEntries.filter((item) => queue.linkedStates.has(item.entry)),
  );
  const history = partitionThreadCiHistory(resolvedEntries, {
    inQueue,
    now: historyNow,
  });
  const hasQueueRows = queue !== null && repo !== null && queue.rows.length > 0;
  const hasActiveAboveHistory = hasQueueRows || history.active.length > 0;
  const singleInlineChecks =
    queue === null &&
    entries.length === 1 &&
    history.recent.length === 0 &&
    history.older.length === 0;

  const repoLabelFor = (target: ThreadPullRequestLink) =>
    repoKey(target) === repositoryKey ? undefined : shortRepositoryName(target.repository);
  const resultAgeFor = (lastResultAt: number | null) =>
    historyNow > 0 && lastResultAt !== null ? Math.max(0, historyNow - lastResultAt) : null;

  return (
    <ComposerBanner.Root detached className="mb-1">
      {resolvedEntries.map((item) => (
        <ThreadCiChecksRefresh
          key={threadPullRequestKeyOf(item.link)}
          entry={item.entry}
          environmentId={environmentId}
          state={item.state}
          headline={item === lead}
        />
      ))}
      <details className="group/ci" onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <ComposerBanner.Row
          render={<summary />}
          className={cn(detailsSummary, "rounded-xl hover:bg-foreground/5")}
        >
          <ComposerBanner.Icon>
            <CiStateMark state={state} />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="gap-1.5">
            <span className="shrink-0 font-medium">
              {hideProgress && entries.length > 1
                ? gt`${{ count: entries.length }} PRs`
                : "#" + link.number}
            </span>
            <span className="truncate text-muted-foreground @sm:shrink-0">
              {stateLabel(state, gt)}
            </span>
            {waiting === null ? null : (
              <span className="truncate text-muted-foreground">
                {" · "}
                {gt`${ordinal(
                  { position: waiting.position },
                  {
                    one: part`${{ position: waiting.position }}st`,
                    two: part`${{ position: waiting.position }}nd`,
                    few: part`${{ position: waiting.position }}rd`,
                    other: part`${{ position: waiting.position }}th`,
                  },
                )} in line`}
                {waiting.behind.length === 0 ? null : (
                  <span className="hidden @md:inline">
                    {" · "}
                    {gt`behind ${{ runs: waiting.behind.join(", ") }}`}
                  </span>
                )}
              </span>
            )}
            {failed.length === 0 ? null : (
              <span className="hidden shrink-0 rounded-full bg-error/10 px-1.5 text-error @sm:inline">
                {failed.length === 1
                  ? gt`#${{ number: failed[0]!.link.number }} failed`
                  : gt`${{ count: failed.length }} failed`}
              </span>
            )}
            {queueSummary === null ? null : (
              <span className="shrink-0 rounded-full bg-muted px-1.5 text-muted-foreground">
                {otherRuns === 0 ? (
                  queueSummary
                ) : (
                  <>
                    <span className="hidden @sm:inline">{queueSummary}</span>
                    <span className="@sm:hidden" aria-label={queueSummary}>
                      +{otherRuns}
                    </span>
                  </>
                )}
              </span>
            )}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="gap-1.5 pr-2 tabular-nums">
            {percent === null ? null : (
              <>
                <CiProgressBar percent={percent} />
                <span>{percent}%</span>
              </>
            )}
            {timing === null ? null : <span className="hidden @sm:inline">{timing}</span>}
            <ChevronDownIcon
              aria-hidden
              className="size-3 text-muted-foreground group-open/ci:rotate-180"
            />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        {expanded ? (
          <div className="max-h-60 overflow-y-auto border-t border-border px-2 py-1.5">
            {singleInlineChecks ? (
              <CiChecks checks={entry.checks} now={clock.now} state={state} />
            ) : (
              <>
                {hasQueueRows ? (
                  <>
                    <div className="mb-1 flex justify-between gap-2 px-1 text-muted-foreground">
                      <span className="hidden truncate @sm:inline">
                        {gt`CI queue · ${{ repository: repo.repository }}`}
                      </span>
                      <span className="truncate @sm:hidden">
                        {gt`CI queue · ${{ repository: shortRepositoryName(repo.repository) }}`}
                      </span>
                      <span className="hidden shrink-0 @sm:inline">
                        {gt`updated ${{ elapsed: elapsedLabel(queueClock.now - (answer?.observedAt ?? 0), gt) }} ago`}
                      </span>
                    </div>
                    <ol className="space-y-0.5">
                      {queue.rows.map(({ run, linked, label }, index) =>
                        linked === null ? (
                          <UnlinkedCiRow
                            key={run.id}
                            run={run}
                            now={queueClock.now}
                            label={label}
                            position={index + 1}
                            href={
                              "https://" +
                              repo.host +
                              "/" +
                              repo.repository +
                              "/actions/runs/" +
                              run.id
                            }
                          />
                        ) : (
                          <LinkedCiRow
                            key={run.id}
                            entry={linked}
                            state={run.status}
                            run={run}
                            now={queueClock.now}
                            position={index + 1}
                            tagged
                            percent={linked === entry ? percent : linked.estimate.percent}
                          />
                        ),
                      )}
                    </ol>
                  </>
                ) : null}
                {history.active.length > 0 ? (
                  <ul className={cn("space-y-0.5", hasQueueRows && "mt-1.5")}>
                    {history.active.map((item) => (
                      <LinkedCiRow
                        key={threadPullRequestKeyOf(item.link)}
                        entry={item.entry}
                        state={item.state}
                        now={item.entry === entry ? clock.now : item.entry.timing.observedAt}
                        percent={item.entry === entry ? percent : item.entry.estimate.percent}
                        repoLabel={repoLabelFor(item.link)}
                      />
                    ))}
                  </ul>
                ) : null}
                {history.recent.length > 0 ? (
                  <>
                    <h3
                      className={cn(
                        "mb-1 px-1 text-muted-foreground",
                        hasActiveAboveHistory && "mt-2",
                      )}
                    >
                      {gt`Last 24 hours`}
                    </h3>
                    <ul className="space-y-0.5">
                      {history.recent.map((item) => (
                        <LinkedCiRow
                          key={threadPullRequestKeyOf(item.link)}
                          entry={item.entry}
                          state={item.state}
                          now={historyNow}
                          repoLabel={repoLabelFor(item.link)}
                          resultAgeMs={resultAgeFor(item.lastResultAt)}
                        />
                      ))}
                    </ul>
                  </>
                ) : null}
                {history.older.length > 0 ? (
                  showOlder ? (
                    <>
                      <h3
                        className={cn(
                          "mb-1 px-1 text-muted-foreground",
                          (hasActiveAboveHistory || history.recent.length > 0) && "mt-2",
                        )}
                      >
                        {gt`Older`}
                      </h3>
                      <ul className="space-y-0.5">
                        {history.older.map((item) => (
                          <LinkedCiRow
                            key={threadPullRequestKeyOf(item.link)}
                            entry={item.entry}
                            state={item.state}
                            now={historyNow}
                            repoLabel={repoLabelFor(item.link)}
                            resultAgeMs={resultAgeFor(item.lastResultAt)}
                            muted
                          />
                        ))}
                      </ul>
                      <button
                        type="button"
                        aria-expanded
                        onClick={() => setShowOlder(false)}
                        className={cn(
                          queueRow,
                          "mt-1 w-full rounded-md text-left text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                        )}
                      >
                        <ChevronDownIcon aria-hidden className="size-3 shrink-0 rotate-180" />
                        <span>{gt`Show less`}</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-expanded={false}
                      onClick={() => setShowOlder(true)}
                      className={cn(
                        queueRow,
                        "w-full rounded-md text-left text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                        (hasActiveAboveHistory || history.recent.length > 0) && "mt-1",
                      )}
                    >
                      <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
                      <span className="truncate">{olderToggleLabel(history.olderSummary, gt)}</span>
                    </button>
                  )
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </details>
    </ComposerBanner.Root>
  );
}
