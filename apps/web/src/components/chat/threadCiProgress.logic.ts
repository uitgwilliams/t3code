import {
  classifyPullRequestChecks,
  isWaitingForFreshHeadChecks,
  pullRequestChecksRefreshIntervalMs,
  type PullRequestChecksTiming,
} from "@t3tools/client-runtime/pull-request-checks";
import {
  resolveThreadListStatus,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import {
  comparePullRequestRepoWorkflowRuns,
  type PullRequestCheck,
  type PullRequestChecksState,
  type PullRequestRepoWorkflowRun,
  type PullRequestState,
} from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

export const CI_RECENT_WINDOW_MS = 24 * 60 * 60 * 1_000;
const CI_SETTLED_BACKGROUND_REFRESH_INTERVAL_MS = 5 * 60_000;

export type ThreadCiState = ReturnType<typeof estimateThreadCiProgress>["state"];

interface ThreadCiEntry {
  readonly link: ThreadPullRequestLink;
  readonly state: ThreadCiState;
  readonly recent?: boolean | undefined;
  readonly lastResultAt?: number | null | undefined;
}

/**
 * How often the CI panel reads one pull request's checks. A thread can link dozens, so those
 * with settled checks that are not in the headline are read far less often. The slow rate does
 * not coalesce: a refresh between two ticks would make the next tick skip, doubling the wait.
 */
export function threadCiChecksRefreshSchedule(input: {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly timing: PullRequestChecksTiming & {
    readonly loaded?: boolean | undefined;
    readonly isDraft?: boolean | undefined;
  };
  /** The state the panel shows, which also reflects runs seen in the repository queue. */
  readonly state: ThreadCiState;
  readonly headline: boolean;
  /** Rollups from the link snapshot and summary, which can be newer than `checks`. */
  readonly reportedStates?: ReadonlyArray<PullRequestChecksState | null | undefined>;
}): { readonly intervalMs: number; readonly coalesceInterval: boolean } {
  const { checks, timing, state } = input;
  const settled =
    timing.isDraft !== true &&
    (state === "passed" || state === "failed" || state === "skipped") &&
    // A failed rollup can still have jobs running.
    !checks.some((check) => check.status === "pending" || check.status === "action-required") &&
    checks.length > 0 &&
    input.reportedStates?.includes("pending") !== true;
  return settled && !input.headline
    ? { intervalMs: CI_SETTLED_BACKGROUND_REFRESH_INTERVAL_MS, coalesceInterval: false }
    : { intervalMs: pullRequestChecksRefreshIntervalMs(checks, timing), coalesceInterval: true };
}

function parsePositiveTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function isOpenThreadCiPullRequest(input: {
  readonly link: ThreadPullRequestLink;
  readonly resultState?: PullRequestState | null | undefined;
  readonly summaryState?: PullRequestState | null | undefined;
}): boolean {
  if (input.resultState != null && input.resultState !== "open") return false;
  if (input.summaryState != null && input.summaryState !== "open") return false;
  if (input.link.snapshot !== null && input.link.snapshot.state !== "open") return false;
  return true;
}

export function lastCiResultAtMs(input: {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly resultUpdatedAt?: string | null | undefined;
  readonly summaryUpdatedAt?: string | null | undefined;
  readonly link: ThreadPullRequestLink;
}): number | null {
  let latestCheckAt: number | null = null;
  for (const check of input.checks) {
    const at = parsePositiveTimestamp(check.completedAt) ?? parsePositiveTimestamp(check.startedAt);
    if (at !== null && (latestCheckAt === null || at > latestCheckAt)) {
      latestCheckAt = at;
    }
  }
  if (latestCheckAt !== null) return latestCheckAt;
  return (
    parsePositiveTimestamp(input.resultUpdatedAt) ??
    parsePositiveTimestamp(input.summaryUpdatedAt) ??
    parsePositiveTimestamp(input.link.snapshot?.updatedAt) ??
    parsePositiveTimestamp(input.link.linkedAt)
  );
}

export function isWithinCiRecentWindow(lastResultAt: number | null, now: number): boolean {
  if (now <= 0 || !Number.isFinite(now) || lastResultAt === null) return true;
  return now - lastResultAt <= CI_RECENT_WINDOW_MS;
}

function entryLeadPriority(entry: ThreadCiEntry): number {
  if (entry.state === "running") return 4;
  if (entry.state === "queued") return 3;
  if (entry.recent === false) return 0;
  return entry.state === "failed" ? 2 : 1;
}

function compareByLastResultDesc(left: ThreadCiEntry, right: ThreadCiEntry): number {
  const leftAt = left.lastResultAt ?? parsePositiveTimestamp(left.link.linkedAt) ?? 0;
  const rightAt = right.lastResultAt ?? parsePositiveTimestamp(right.link.linkedAt) ?? 0;
  return (
    rightAt - leftAt ||
    (parsePositiveTimestamp(right.link.linkedAt) ?? 0) -
      (parsePositiveTimestamp(left.link.linkedAt) ?? 0) ||
    right.link.number - left.link.number
  );
}

function compareThreadCiEntries(left: ThreadCiEntry, right: ThreadCiEntry) {
  return entryLeadPriority(right) - entryLeadPriority(left) || compareByLastResultDesc(left, right);
}

export function selectThreadCiLead<A extends ThreadCiEntry>(entries: ReadonlyArray<A>): A | null {
  return entries.reduce<A | null>((lead, entry) => {
    return lead === null || compareThreadCiEntries(entry, lead) < 0 ? entry : lead;
  }, null);
}

export function partitionThreadCiHistory<
  A extends {
    readonly link: ThreadPullRequestLink;
    readonly state: ThreadCiState;
    readonly lastResultAt: number | null;
  },
>(
  entries: ReadonlyArray<A>,
  options: {
    readonly inQueue: ReadonlySet<A>;
    readonly now: number;
  },
) {
  const active: Array<A> = [];
  const recent: Array<A> = [];
  const older: Array<A> = [];
  for (const entry of entries) {
    if (options.inQueue.has(entry)) continue;
    if (entry.state === "running" || entry.state === "queued") {
      active.push(entry);
    } else if (isWithinCiRecentWindow(entry.lastResultAt, options.now)) {
      recent.push(entry);
    } else {
      older.push(entry);
    }
  }
  active.sort(compareThreadCiEntries);
  recent.sort(compareByLastResultDesc);
  older.sort(compareByLastResultDesc);
  let passed = 0;
  let failed = 0;
  for (const entry of older) {
    if (entry.state === "passed") passed++;
    else if (entry.state === "failed") failed++;
  }
  return {
    active,
    recent,
    older,
    olderSummary: { total: older.length, passed, failed },
  };
}

export function selectHeaderFailedCiEntries<
  A extends {
    readonly link: ThreadPullRequestLink;
    readonly state: ThreadCiState;
    readonly lastResultAt: number | null;
  },
>(
  entries: ReadonlyArray<A>,
  options: {
    readonly lead: A;
    readonly now: number;
    readonly workingPullRequestKeys: ReadonlySet<string>;
    readonly keyOf: (link: ThreadPullRequestLink) => string;
  },
): ReadonlyArray<A> {
  return entries.filter(
    (entry) =>
      entry !== options.lead &&
      entry.state === "failed" &&
      isWithinCiRecentWindow(entry.lastResultAt, options.now) &&
      !options.workingPullRequestKeys.has(options.keyOf(entry.link)),
  );
}

export function collectWorkingPullRequestKeys(
  threads: ReadonlyArray<
    ThreadListStatusInput & {
      readonly deletedAt: string | null;
      readonly archivedAt: string | null;
      readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
    }
  >,
  keyOf: (link: ThreadPullRequestLink) => string,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const thread of threads) {
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.pullRequests.length === 0
    ) {
      continue;
    }
    const status = resolveThreadListStatus(thread);
    if (status !== "working" && status !== "preparing") continue;
    for (const link of visibleThreadPullRequests(thread.pullRequests)) {
      keys.add(keyOf(link));
    }
  }
  return keys;
}

export function actionsRunId(check: PullRequestCheck): number | null {
  const id = check.url?.match(/\/actions\/runs\/(\d+)(?:[/?#]|$)/)?.[1];
  return id === undefined ? null : Number(id);
}

export interface ExcludedThreadCiPullRequest {
  readonly number: number;
  readonly headSha?: string | undefined;
  readonly checks?: ReadonlyArray<PullRequestCheck> | undefined;
}

export function buildThreadCiQueue<
  A extends ThreadCiEntry & {
    readonly checks: ReadonlyArray<PullRequestCheck>;
    readonly headSha?: string | undefined;
  },
>(
  entries: ReadonlyArray<A>,
  runs: ReadonlyArray<PullRequestRepoWorkflowRun>,
  options: {
    readonly excludedPullRequests?: ReadonlyArray<ExcludedThreadCiPullRequest> | undefined;
  } = {},
) {
  const byNumber = new Map(entries.map((entry) => [entry.link.number, entry]));
  const byRun = new Map<number, A>();
  const byHead = new Map<string, A | null>();
  for (const entry of entries) {
    if (entry.headSha !== undefined) {
      byHead.set(entry.headSha, byHead.has(entry.headSha) ? null : entry);
    }
    for (const check of entry.checks) {
      const id = actionsRunId(check);
      if (id !== null) byRun.set(id, entry);
    }
  }
  const excludedNumbers = new Set<number>();
  const excludedRunIds = new Set<number>();
  const excludedHeadShas = new Set<string>();
  for (const excluded of options.excludedPullRequests ?? []) {
    excludedNumbers.add(excluded.number);
    if (excluded.headSha !== undefined) excludedHeadShas.add(excluded.headSha);
    for (const check of excluded.checks ?? []) {
      const id = actionsRunId(check);
      if (id !== null) excludedRunIds.add(id);
    }
  }
  const linkedStates = new Map<A, "running" | "queued">();
  let running = 0;
  const rows: Array<{
    readonly run: PullRequestRepoWorkflowRun;
    readonly linked: A | null;
    readonly label: string;
  }> = [];
  for (const run of runs.toSorted(comparePullRequestRepoWorkflowRuns)) {
    const directLinked =
      run.pullRequestNumbers.map((number) => byNumber.get(number)).find(Boolean) ??
      byRun.get(run.id) ??
      null;
    if (
      directLinked === null &&
      (excludedRunIds.has(run.id) ||
        run.pullRequestNumbers.some((number) => excludedNumbers.has(number)))
    ) {
      continue;
    }
    const isPrEventWithoutNumber =
      run.pullRequestNumbers.length === 0 &&
      ["pull_request", "pull_request_target"].includes(run.event);
    const linked =
      directLinked ?? (isPrEventWithoutNumber ? (byHead.get(run.headSha) ?? null) : null);
    if (linked === null && isPrEventWithoutNumber && excludedHeadShas.has(run.headSha)) {
      continue;
    }
    if (run.status === "running") running++;
    if (linked !== null && !linkedStates.has(linked)) linkedStates.set(linked, run.status);
    const number = linked?.link.number ?? run.pullRequestNumbers[0];
    rows.push({
      run,
      linked,
      label: number === undefined ? run.branch || run.name : `#${number}`,
    });
  }
  const finished = entries.filter((entry) => entry.state === "failed" && !linkedStates.has(entry));
  return {
    rows,
    running,
    queued: rows.length - running,
    linkedStates,
    finished,
    waiting(entry: A) {
      const index = rows.findIndex(
        ({ run, linked }) => run.status === "queued" && linked === entry,
      );
      return index < 0
        ? null
        : {
            position: index - running + 1,
            behind: rows.slice(0, index).map(({ label }) => label),
          };
    },
  };
}

export const CI_PROGRESS_TICK_INTERVAL_MS = 5_000;

export interface EstimateThreadCiProgressOptions {
  readonly isDraft?: boolean | undefined;
  readonly loaded?: boolean | undefined;
  readonly headUpdatedAt?: string | number | null | undefined;
}

export interface CiProgressClockAnchor {
  readonly scopeKey: string;
  readonly observedAt: number;
  readonly localAt: number;
}

export interface CiProgressHighWater {
  readonly headKey: string;
  readonly percent: number | null;
  readonly runs: ReadonlyMap<string, number>;
}

export interface CiProgressTickerOptions {
  readonly now?: () => number;
  readonly isVisible?: () => boolean;
  readonly onVisibilityChange?: (listener: () => void) => () => void;
}

function hasEstimatedCiDuration(checks: ReadonlyArray<PullRequestCheck>): boolean {
  return checks.some(
    (check) =>
      check.placeholder !== true &&
      check.status !== "skipped" &&
      check.estimatedDurationMs !== undefined,
  );
}

export function isThreadCiProgressActive(
  checks: ReadonlyArray<PullRequestCheck>,
  _options: { readonly isDraft?: boolean | undefined } = {},
): boolean {
  return (
    checks.some((check) => check.status === "pending" && check.placeholder !== true) &&
    !checks.some((check) => check.status === "action-required") &&
    hasEstimatedCiDuration(checks)
  );
}

/**
 * Shared 5s ticker that runs only while at least one visible bar subscribes, pauses while the
 * document is hidden, and publishes one shared timestamp per tick to every subscriber.
 */
export function createCiProgressTicker(options: CiProgressTickerOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const isVisible =
    options.isVisible ??
    (() => typeof document === "undefined" || document.visibilityState === "visible");
  const onVisibilityChange =
    options.onVisibilityChange ??
    ((listener: () => void) => {
      if (typeof document === "undefined") return () => {};
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    });
  const read = () => Math.floor(now() / 1_000) * 1_000;
  let value = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopVisibility: (() => void) | undefined;
  const listeners = new Set<() => void>();

  const clearTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const emit = () => {
    const next = read();
    if (next === value) return;
    value = next;
    for (const listener of listeners) listener();
  };

  const schedule = () => {
    if (timer !== undefined || listeners.size === 0 || !isVisible()) return;
    timer = setTimeout(() => {
      timer = undefined;
      emit();
      schedule();
    }, CI_PROGRESS_TICK_INTERVAL_MS);
  };

  const handleVisibilityChange = () => {
    if (!isVisible()) {
      clearTimer();
      return;
    }
    emit();
    schedule();
  };

  return {
    subscribe: (listener: () => void) => {
      if (listeners.size === 0) {
        value = read();
        stopVisibility = onVisibilityChange(handleVisibilityChange);
      }
      listeners.add(listener);
      schedule();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearTimer();
          stopVisibility?.();
          stopVisibility = undefined;
          value = 0;
        }
      };
    },
    getSnapshot: () => value,
  };
}

/**
 * Advance a poll's `observedAt` using local clock ticks between 45s checks polls so the bar moves
 * smoothly without coupling to client/server clock skew.
 */
export function advanceCiProgressClock(
  anchor: CiProgressClockAnchor | null,
  scopeKey: string,
  observedAt: number,
  localNow: number,
): { readonly anchor: CiProgressClockAnchor | null; readonly now: number } {
  if (
    observedAt <= 0 ||
    !Number.isFinite(observedAt) ||
    localNow <= 0 ||
    !Number.isFinite(localNow)
  ) {
    return { anchor: null, now: observedAt };
  }
  const nextAnchor =
    anchor !== null && anchor.scopeKey === scopeKey && anchor.observedAt === observedAt
      ? anchor
      : { scopeKey, observedAt, localAt: localNow };
  return {
    anchor: nextAnchor,
    now: observedAt + Math.max(0, localNow - nextAnchor.localAt),
  };
}

export function clampCiProgressPercent(
  previous: CiProgressHighWater | null,
  headKey: string,
  checks: ReadonlyArray<PullRequestCheck>,
  percent: number | null,
  pending: boolean,
): CiProgressHighWater | null {
  const head = previous?.headKey === headKey ? previous : null;
  if (!pending) {
    return head?.percent == null ? head : { ...head, percent: null };
  }

  // Keep every observed run on this head. GitHub can omit one while listing another.
  let updatedRuns: Map<string, number> | undefined;
  for (const check of checks) {
    if (check.placeholder || check.status !== "pending") continue;
    const runId = actionsRunId(check)?.toString();
    if (runId === undefined) continue;
    const attempt = check.runAttempt ?? 1;
    if (attempt > ((updatedRuns ?? head?.runs)?.get(runId) ?? 0)) {
      updatedRuns ??= new Map(head?.runs);
      updatedRuns.set(runId, attempt);
    }
  }
  if (head === null || updatedRuns !== undefined) {
    return { headKey, percent, runs: updatedRuns ?? new Map() };
  }
  if (percent === null || (head.percent !== null && percent <= head.percent)) return head;
  return { ...head, percent };
}

export function estimateCiJob(check: PullRequestCheck, now: number) {
  const start = Date.parse(check.startedAt ?? "");
  const duration = check.estimatedDurationMs;
  if (check.status !== "pending" || !Number.isFinite(start) || duration === undefined || now <= 0) {
    return null;
  }
  const elapsed = Math.max(0, now - start);
  return {
    percent: Math.min(99, Math.floor((100 * elapsed) / duration)),
    remainingMs: duration - elapsed,
  };
}

export function estimateThreadCiProgress(
  checks: ReadonlyArray<PullRequestCheck>,
  now: number,
  options: EstimateThreadCiProgressOptions = {},
) {
  const classification = classifyPullRequestChecks(checks, { isDraft: options.isDraft });
  const pending = checks.filter((check) => check.status === "pending");
  const blocked = checks.some((check) => check.status === "action-required");
  const waitingForFreshHead = isWaitingForFreshHeadChecks({
    checks,
    loaded: options.loaded === true,
    isDraft: options.isDraft,
    observedAt: now,
    headUpdatedAt: options.headUpdatedAt,
  });
  const activePending = pending.filter((check) => check.placeholder !== true);
  const state =
    activePending.length > 0 && !blocked
      ? activePending.every((check) => check.queued === true)
        ? "queued"
        : "running"
      : classification === "failing"
        ? "failed"
        : classification === "pending"
          ? blocked
            ? "blocked"
            : pending.every((check) => check.queued === true)
              ? "queued"
              : "running"
          : classification === "passing"
            ? "passed"
            : classification === "draft"
              ? "draft"
              : classification === "skipped"
                ? "skipped"
                : waitingForFreshHead
                  ? "waiting"
                  : "none";

  const timings = pending.flatMap((check) => estimateCiJob(check, now) ?? []);
  const longest = timings.reduce<(typeof timings)[number] | null>(
    (longest, job) => (longest === null || job.remainingMs > longest.remainingMs ? job : longest),
    null,
  );
  const overrunMs = Math.max(0, ...timings.map((job) => -job.remainingMs));
  const queuedCount = pending.filter(
    (check) => check.queued === true && check.placeholder !== true,
  ).length;
  const completeEstimate =
    state === "running" && timings.length === pending.length ? longest : null;
  return {
    state,
    percent:
      state === "passed"
        ? 100
        : state === "running" || state === "queued"
          ? workDonePercent(checks, now)
          : null,
    remainingMs: overrunMs > 0 ? null : (completeEstimate?.remainingMs ?? null),
    overrunMs,
    queuedCount,
  };
}

/**
 * Share of the run's estimated job time already spent. Jobs share a few self-hosted runners, so
 * queued jobs count as work still to do instead of hiding progress until the queue drains.
 */
function workDonePercent(checks: ReadonlyArray<PullRequestCheck>, now: number) {
  const jobs = checks.filter((check) => check.placeholder !== true && check.status !== "skipped");
  const known = jobs.flatMap((check) => check.estimatedDurationMs ?? []);
  if (known.length === 0) return null;
  const typical = known.reduce((sum, duration) => sum + duration, 0) / known.length;
  let total = 0;
  let done = 0;
  for (const check of jobs) {
    // A finished check with no history (e.g. a non-Actions status) carries no measurable work.
    const weight = check.estimatedDurationMs ?? (check.status === "pending" ? typical : 0);
    total += weight;
    if (check.status !== "pending") done += weight;
    else if (check.queued !== true) {
      const start = Date.parse(check.startedAt ?? "");
      if (Number.isFinite(start)) done += Math.min(weight, Math.max(0, now - start));
    }
  }
  return Math.min(99, Math.floor((100 * done) / total));
}
