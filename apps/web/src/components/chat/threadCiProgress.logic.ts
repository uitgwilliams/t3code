import {
  classifyPullRequestChecks,
  isWaitingForFreshHeadChecks,
} from "@t3tools/client-runtime/pull-request-checks";
import type { PullRequestCheck } from "@t3tools/contracts";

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
  options: { readonly isDraft?: boolean | undefined } = {},
): boolean {
  return (
    classifyPullRequestChecks(checks, { isDraft: options.isDraft }) === "pending" &&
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

const ACTIONS_WORKFLOW_RUN_URL_PATTERN =
  /\/actions\/runs\/([^/?#]+)(?:\/attempts\/(\d+))?(?:[/?#]|$)/;

function parseCiProgressRunIdentity(
  url: string | null,
): { readonly runId: string; readonly attempt: number } | null {
  if (url === null) return null;
  const match = ACTIONS_WORKFLOW_RUN_URL_PATTERN.exec(url);
  if (match === null || match[1] === undefined) return null;
  const attempt = match[2] === undefined ? 1 : Math.max(1, Number.parseInt(match[2], 10));
  return { runId: match[1], attempt };
}

function extractPendingCiProgressRuns(
  checks: ReadonlyArray<PullRequestCheck>,
): ReadonlyMap<string, number> {
  const runs = new Map<string, number>();
  for (const check of checks) {
    if (check.placeholder === true || check.status !== "pending") continue;
    const identity = parseCiProgressRunIdentity(check.url);
    if (identity === null) continue;
    const current = runs.get(identity.runId);
    if (current === undefined || identity.attempt > current) {
      runs.set(identity.runId, identity.attempt);
    }
  }
  return runs;
}

function hasNewOrHigherAttemptRun(
  previousRuns: ReadonlyMap<string, number>,
  nextRuns: ReadonlyMap<string, number>,
): boolean {
  for (const [runId, attempt] of nextRuns) {
    const previousAttempt = previousRuns.get(runId);
    if (previousAttempt === undefined || attempt > previousAttempt) {
      return true;
    }
  }
  return false;
}

/**
 * Keep the displayed percent monotonic within a single pending CI pass so newly queued jobs,
 * queued-to-job transitions, or transient polls without duration estimates do not pull the bar
 * backward; reset when the PR, head SHA, or workflow run/attempt changes or when the pass ends.
 */
export function clampCiProgressPercent(
  previous: CiProgressHighWater | null,
  headKey: string,
  checks: ReadonlyArray<PullRequestCheck>,
  percent: number | null,
  pending: boolean,
): CiProgressHighWater | null {
  if (!pending) return null;
  const nextRuns = extractPendingCiProgressRuns(checks);
  if (
    previous === null ||
    previous.headKey !== headKey ||
    hasNewOrHigherAttemptRun(previous.runs, nextRuns)
  ) {
    const runs =
      previous !== null && previous.headKey === headKey
        ? new Map(
            Array.from(nextRuns, ([runId, attempt]) => [
              runId,
              Math.max(previous.runs.get(runId) ?? 0, attempt),
            ]),
          )
        : nextRuns;
    return { headKey, percent, runs };
  }
  const nextPercent =
    percent === null
      ? previous.percent
      : previous.percent === null
        ? percent
        : Math.max(previous.percent, percent);
  if (nextPercent === previous.percent) {
    return previous;
  }
  return { headKey, percent: nextPercent, runs: previous.runs };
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
  const state =
    classification === "failing"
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
