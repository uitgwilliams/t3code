import type { MonitorsCiJob, MonitorsCiRecentJob, MonitorsCiState } from "@t3tools/contracts";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import {
  BanIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleIcon,
  CircleXIcon,
  ExternalLinkIcon,
} from "lucide-react";
import { useOpenLink } from "../../browser/useOpenLink";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  buildCiHistoryChart,
  ciJobBarColor,
  ciJobConclusion,
  ciJobEstimate,
  ciJobUrl,
  ciOldestWaitSec,
  ciPrUrl,
  classifyCiJobs,
  formatCiDuration,
  resolveCiFeedView,
  type CiConclusionKind,
} from "./ciTab.logic";
import { MonitorCiChart } from "./MonitorCiChart";

const CARD = "min-w-0 rounded-xl border bg-card p-3";
const DIM = "text-muted-foreground";
const NUM_R = "justify-self-end whitespace-nowrap tabular-nums";
const ROW =
  "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t py-2 text-xs first:border-t-0 @[640px]:items-center";
const JOB_COLS = "@[640px]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.7fr)_5.5rem_7rem]";
const REC_COLS = "@[640px]:grid-cols-[6.5rem_minmax(0,1.3fr)_minmax(0,1fr)_5.5rem_5.5rem]";
const TONE = {
  success: ["●", "bg-card"],
  outline: ["○", "bg-card"],
  secondary: ["○", "bg-card"],
  warning: ["◐", "border-warning/30 bg-warning-surface"],
  error: ["✕", "border-error/30 bg-error-surface"],
} as const;
const STATUS = {
  ok: ["success", msg("Live"), null],
  loading: ["outline", msg("Loading"), msg("Waiting for the first CI snapshot.")],
  disconnected: ["secondary", msg("Server disconnected"), null],
  unavailable: ["error", msg("Unavailable"), msg("CI readings are unavailable.")],
  unconfigured: ["outline", msg("Not set up"), msg("CI monitoring is not set up on this server.")],
  missing: ["outline", msg("Missing"), msg("CI snapshot file was not found.")],
  read_error: ["error", msg("Unreadable"), msg("CI snapshot could not be read.")],
  parse_error: ["error", msg("Unreadable"), msg("CI snapshot could not be parsed.")],
  unsupported_version: [
    "error",
    msg("Unsupported version"),
    msg("Unsupported CI snapshot version."),
  ],
  stale: ["warning", msg("Stale"), msg("CI snapshot is stale. This does not mean CI has failed.")],
} as const;
const CONCLUSION = {
  passed: [CircleCheckIcon, "text-success-foreground", msg({ context: "CI job result" })`Passed`],
  failed: [CircleXIcon, "text-error-foreground", msg({ context: "CI job result" })`Failed`],
  timed_out: [CircleXIcon, "text-error-foreground", msg({ context: "CI job result" })`Timed out`],
  cancelled: [BanIcon, DIM, msg({ context: "CI job result" })`Cancelled`],
  skipped: [CircleIcon, DIM, msg({ context: "CI job result" })`Skipped`],
  neutral: [CircleIcon, DIM, msg({ context: "CI job result" })`Neutral`],
  action_required: [
    CircleAlertIcon,
    "text-warning-foreground",
    msg({ context: "CI job result" })`Action required`,
  ],
  unknown: [CircleIcon, DIM, null],
} as const satisfies Record<CiConclusionKind, readonly [typeof CircleIcon, string, unknown]>;

export function MonitorCiTab({
  ci,
  connected,
  failed,
}: {
  ci: MonitorsCiState | null;
  connected: boolean;
  failed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const fmt = useClientSettings((s) => s.timestampFormat);
  const openLink = useOpenLink(null);
  const view = resolveCiFeedView(ci, connected, failed, nowMs);
  const age = view.ageSec === null ? null : formatCiDuration(view.ageSec);
  const ahead = view.aheadSec === null ? null : formatCiDuration(view.aheadSec);
  const na = gt`Not available`;
  const [variant, badgeMsg, fallback] = STATUS[view.kind];
  const [glyph, box] = TONE[variant];
  const statusDetail =
    view.kind === "ok"
      ? age && gt`Updated ${{ age }} ago`
      : view.kind === "unsupported_version" &&
          view.receivedVersion !== null &&
          view.expectedVersion !== null
        ? gt`Unsupported CI snapshot version: received ${{ received: view.receivedVersion }}, expected ${{ expected: view.expectedVersion }}.`
        : view.kind === "stale" && view.staleCause === "poll_failed"
          ? gt`Last CI poll failed.`
          : view.kind === "stale" && view.staleCause === "future"
            ? ahead
              ? gt`CI snapshot clock is ahead by ${{ ahead }}.`
              : gt`CI snapshot clock is ahead of this server.`
            : view.kind === "stale" && age
              ? gt`CI snapshot is ${{ age }} old. This does not mean CI has failed.`
              : fallback && m(fallback);
  const showOld =
    view.muted && age !== null && !(view.kind === "stale" && view.staleCause === "age");
  const statusBar = (
    <section role="status" className={cn("rounded-xl border px-3 py-2 text-xs", box)}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={variant}>
          <span aria-hidden>{glyph}</span>
          <span>{m(badgeMsg)}</span>
        </Badge>
        {statusDetail && (
          <p className={cn("min-w-0", view.kind === "ok" ? DIM : "text-foreground")}>
            {statusDetail}
          </p>
        )}
        {showOld && (
          <p className={cn("min-w-0 tabular-nums", DIM)}>
            {gt`Showing last snapshot from ${{ age }} ago.`}
          </p>
        )}
      </div>
      {view.kind === "loading" && (
        <div aria-busy="true" className="mt-3 grid gap-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      )}
    </section>
  );

  const snapshot = view.snapshot;
  if (snapshot === null) return <div className="grid gap-3">{statusBar}</div>;

  const jobs = classifyCiJobs(snapshot.jobs);
  const chart = buildCiHistoryChart(snapshot.history, snapshot.updatedAtMs);
  const oldestWait = jobs ? ciOldestWaitSec(jobs.waiting, nowMs) : null;
  const { recent, apiRequestsTotal } = snapshot;
  const dropped = snapshot.droppedRows ?? 0;
  const runningLabel = gt({ context: "CI job state" })`Running`;
  const waitingLabel = gt({ context: "CI job state" })`Waiting`;
  const jobsCount = (count: number) =>
    gt`${plural({ count }, { one: part`${{ count }} job`, other: part`${{ count }} jobs` })}`;
  const blockCount = (count: number) =>
    jobs?.capped
      ? gt`At least ${{ count }} (showing ${{ shown: jobs.shown }} of ${{ total: jobs.total }})`
      : jobsCount(count);
  const dur = (s: number | null) =>
    s === null ? <span className={DIM}>{na}</span> : formatCiDuration(s);
  const keyOf = (p: string, j: Pick<MonitorsCiJob, "jobId" | "repo" | "name">, i: number) =>
    j.jobId ?? `${p}:${j.repo ?? ""}:${j.name ?? ""}:${i}`;
  const link = (href: string, label: string, tone: "default" | "muted" = "default") => (
    <InlineButton
      tone={tone}
      className="max-w-full min-w-0"
      render={<a href={href} target="_blank" rel="noopener noreferrer" />}
      onClick={(e) => {
        e.preventDefault();
        void openLink(href, { event: e }).catch(console.error);
      }}
    >
      <span className="truncate">{label}</span>
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
    </InlineButton>
  );
  const repoEl = (j: Pick<MonitorsCiJob, "repo" | "pr" | "branch" | "workflow">) => {
    const prUrl = ciPrUrl(j.repo, j.pr);
    const prEl = prUrl ? (
      link(prUrl, `#${j.pr}`, view.muted ? "muted" : "default")
    ) : (
      <span className="shrink-0 tabular-nums">#{j.pr}</span>
    );
    return (
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 font-medium">
          {j.repo !== null && <span className="truncate">{j.repo}</span>}
          {j.pr !== null && prEl}
          {j.repo === null && j.pr === null && j.branch && (
            <span className="truncate">{j.branch}</span>
          )}
        </div>
        {j.workflow !== null && <div className={cn("truncate text-2xs", DIM)}>{j.workflow}</div>}
      </div>
    );
  };
  const nameEl = (j: Pick<MonitorsCiJob, "repo" | "jobId" | "name">) => {
    const label = j.name ?? (j.jobId === null ? gt`Unnamed job` : `#${j.jobId}`);
    const url = ciJobUrl(j.repo, j.jobId);
    return url ? link(url, label, "muted") : <span className="truncate">{label}</span>;
  };
  const renderJob = (job: MonitorsCiJob, i: number, mode: "running" | "waiting" | "other") => {
    const machine = job.bairHost ?? job.runner ?? job.pool;
    const elapsed =
      job.sinceMs === null ? null : Math.max(0, Math.floor((nowMs - job.sinceMs) / 1000));
    const est = mode === "running" ? ciJobEstimate(elapsed, job.estimateSec) : null;
    const estText = !est
      ? null
      : est.kind === "none"
        ? gt`No estimate`
        : est.kind === "over"
          ? gt`${{ duration: formatCiDuration(est.overSec) }} over`
          : gt`about ${{ percent: est.percent }}%`;
    return (
      <li key={keyOf(mode[0]!, job, i)} className={cn(ROW, JOB_COLS)}>
        {repoEl(job)}
        <div className={cn(NUM_R, "@[640px]:order-4")}>{dur(elapsed)}</div>
        <div className={cn("flex min-w-0 items-center gap-x-2 @[640px]:order-2", DIM)}>
          {nameEl(job)}
          {machine && <span className="truncate @[640px]:hidden">· {machine}</span>}
        </div>
        <div className={cn("hidden min-w-0 truncate @[640px]:order-3 @[640px]:block", DIM)}>
          {machine ?? na}
        </div>
        <div className="min-w-0 justify-self-end text-end @[640px]:order-5 @[640px]:w-full">
          {est ? (
            <>
              {est.kind !== "none" && (
                <div aria-hidden className="mb-1 h-1 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn("h-full rounded-full", ciJobBarColor(machine, chart))}
                    style={{ width: `${est.kind === "over" ? 100 : est.percent}%` }}
                  />
                </div>
              )}
              <span className={cn("text-2xs tabular-nums", DIM)}>{estText}</span>
            </>
          ) : (
            <Badge variant="outline">
              <span aria-hidden>○</span>
              <span>{mode === "other" ? job.status : waitingLabel}</span>
            </Badge>
          )}
        </div>
      </li>
    );
  };
  const renderRecent = (job: MonitorsCiRecentJob, i: number) => {
    const res = ciJobConclusion(job.conclusion);
    const [Icon, iconColor, msgLabel] = CONCLUSION[res.kind];
    const iso = job.finishedAtMs === null ? null : new Date(job.finishedAtMs).toISOString();
    const finished = iso && formatDayAwareTimestamp(iso, fmt, nowMs, undefined, m);
    return (
      <li key={keyOf("x", job, i)} className={cn(ROW, REC_COLS)}>
        <div className="inline-flex min-w-0 items-center gap-1.5">
          <Icon aria-hidden className={cn("size-3.5 shrink-0", iconColor)} />
          <span className="truncate">{msgLabel ? m(msgLabel) : res.raw}</span>
        </div>
        <div className={cn(NUM_R, "@[640px]:order-5", DIM)}>{finished ?? na}</div>
        <div className="min-w-0 @[640px]:order-2">{repoEl(job)}</div>
        <div className={cn(NUM_R, "@[640px]:order-4")}>{dur(job.durationSec)}</div>
        <div className={cn("col-span-2 min-w-0 @[640px]:order-3 @[640px]:col-span-1", DIM)}>
          {nameEl(job)}
        </div>
      </li>
    );
  };
  const cappedSub = jobs?.capped
    ? gt`List shortened: showing ${{ shown: jobs.shown }} of ${{ total: jobs.total }}`
    : null;
  const oldestText =
    oldestWait === null ? null : gt`Oldest ${{ duration: formatCiDuration(oldestWait) }}`;
  const recentCount = !recent
    ? undefined
    : recent.total > recent.items.length
      ? gt`Showing ${{ shown: recent.items.length }} of ${{ total: recent.total }}`
      : jobsCount(recent.total);
  const summary = [
    [
      runningLabel,
      jobs?.running.length ?? null,
      cappedSub ?? (chart ? gt`Peak ${{ peak: chart.peakRunning }}` : null),
    ],
    [waitingLabel, jobs?.waiting.length ?? null, cappedSub ?? oldestText],
  ] as const;

  const jobGroups: ReadonlyArray<
    readonly [string, readonly MonitorsCiJob[] | undefined, string, "running" | "waiting" | "other"]
  > = [
    [runningLabel, jobs?.running, gt`No running jobs.`, "running"],
    [waitingLabel, jobs?.waiting, gt`No waiting jobs.`, "waiting"],
    ...(jobs && jobs.other.length > 0 ? [[gt`Other jobs`, jobs.other, "", "other"] as const] : []),
  ];

  return (
    <div className="grid gap-3">
      {statusBar}
      <div className={cn("grid gap-3", view.muted && DIM)}>
        <section aria-label={gt`CI summary`} className={cn(CARD, "grid grid-cols-2 divide-x")}>
          {summary.map(([label, value, sub], idx) => (
            <div key={label} className={cn("min-w-0", idx === 0 ? "pe-3" : "ps-3")}>
              <div className={cn("text-xs", DIM)}>{label}</div>
              <div className="mt-1 text-xl font-semibold tabular-nums">
                {value === null ? (
                  <span className={cn("text-sm font-normal", DIM)}>{na}</span>
                ) : jobs?.capped ? (
                  <span className="text-base">{gt`At least ${{ count: value }}`}</span>
                ) : (
                  value
                )}
              </div>
              {sub && <div className={cn("text-2xs tabular-nums", DIM)}>{sub}</div>}
            </div>
          ))}
        </section>
        <MonitorCiChart chart={chart} muted={view.muted} live={view.kind === "ok"} nowMs={nowMs} />
        <section className={CARD}>
          {jobGroups.map(([title, list, emptyMsg, mode], idx) => (
            <div key={mode} className={cn(idx > 0 && "mt-4 border-t pt-3")}>
              <div className="mb-1 flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold">{title}</h3>
                {list && (
                  <span className={cn("text-2xs tabular-nums", DIM)}>
                    {blockCount(list.length)}
                  </span>
                )}
              </div>
              {!list || list.length === 0 ? (
                <p className={cn("text-xs", DIM)}>{!list ? na : emptyMsg}</p>
              ) : (
                <ul>{list.map((j, i) => renderJob(j, i, mode))}</ul>
              )}
            </div>
          ))}
        </section>
        <section className={CARD}>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold">{gt`Recent`}</h3>
            {recentCount && <span className={cn("text-2xs tabular-nums", DIM)}>{recentCount}</span>}
          </div>
          {!recent || recent.items.length === 0 ? (
            <p className={cn("text-xs", DIM)}>{!recent ? na : gt`No recent jobs.`}</p>
          ) : (
            <ul>{recent.items.map(renderRecent)}</ul>
          )}
        </section>
        {dropped > 0 && (
          <p className={cn("text-xs", DIM)}>
            {gt`${plural({ count: dropped }, { one: part`${{ count: dropped }} row in the CI snapshot could not be read.`, other: part`${{ count: dropped }} rows in the CI snapshot could not be read.` })}`}
          </p>
        )}
        <footer className={cn("border-t pt-2 text-xs tabular-nums", DIM)}>
          {apiRequestsTotal === null
            ? gt`CI status requests used: Not available`
            : gt`${plural({ count: apiRequestsTotal }, { one: part`${{ count: apiRequestsTotal }} CI status request used.`, other: part`${{ count: apiRequestsTotal }} CI status requests used.` })}`}
        </footer>
      </div>
    </div>
  );
}
