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

export interface CiProgressCheckAttempt {
  readonly name: string;
  readonly pending: boolean;
  readonly url: string | null;
  readonly startedAt: string | undefined;
}

export interface CiProgressHighWater {
  readonly headKey: string;
  readonly percent: number | null;
  readonly checks: ReadonlyArray<CiProgressCheckAttempt>;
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

function toCiProgressCheckAttempts(
  checks: ReadonlyArray<PullRequestCheck>,
): ReadonlyArray<CiProgressCheckAttempt> {
  return checks.flatMap((check) =>
    check.placeholder === true
      ? []
      : [
          {
            name: check.name,
            pending: check.status === "pending",
            url: check.url,
            startedAt: check.startedAt,
          },
        ],
  );
}

function sameCiProgressCheckAttempts(
  left: ReadonlyArray<CiProgressCheckAttempt>,
  right: ReadonlyArray<CiProgressCheckAttempt>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a === undefined ||
      b === undefined ||
      a.name !== b.name ||
      a.pending !== b.pending ||
      a.url !== b.url ||
      a.startedAt !== b.startedAt
    ) {
      return false;
    }
  }
  return true;
}

function isRestartedCheckAttempt(
  prevCheck: CiProgressCheckAttempt,
  nextCheck: CiProgressCheckAttempt,
): boolean {
  if (prevCheck.url !== null && nextCheck.url !== null && prevCheck.url !== nextCheck.url) {
    return true;
  }
  if (!prevCheck.pending && nextCheck.pending) {
    return true;
  }
  if (
    nextCheck.pending &&
    prevCheck.startedAt !== undefined &&
    nextCheck.startedAt !== prevCheck.startedAt
  ) {
    return true;
  }
  return false;
}

function isSameCiProgressRun(
  previous: ReadonlyArray<CiProgressCheckAttempt>,
  next: ReadonlyArray<CiProgressCheckAttempt>,
): boolean {
  if (previous.length === 0) return true;
  if (next.length === 0) return false;

  const prevByName = new Map<string, Array<CiProgressCheckAttempt>>();
  for (const check of previous) {
    const group = prevByName.get(check.name);
    if (group === undefined) prevByName.set(check.name, [check]);
    else group.push(check);
  }

  const nextByName = new Map<string, Array<CiProgressCheckAttempt>>();
  for (const check of next) {
    const group = nextByName.get(check.name);
    if (group === undefined) nextByName.set(check.name, [check]);
    else group.push(check);
  }

  let matchedAny = false;
  for (const [name, nextGroup] of nextByName) {
    const prevGroup = prevByName.get(name);
    if (prevGroup === undefined) continue;
    matchedAny = true;

    const remainingPrev = [...prevGroup];
    const unmatchedAfterUrl: Array<CiProgressCheckAttempt> = [];

    for (const nextCheck of nextGroup) {
      if (nextCheck.url !== null) {
        const index = remainingPrev.findIndex((prevCheck) => prevCheck.url === nextCheck.url);
        if (index !== -1) {
          const [prevCheck] = remainingPrev.splice(index, 1);
          if (prevCheck !== undefined && isRestartedCheckAttempt(prevCheck, nextCheck)) {
            return false;
          }
          continue;
        }
      }
      unmatchedAfterUrl.push(nextCheck);
    }

    const unmatchedNext: Array<CiProgressCheckAttempt> = [];
    for (const nextCheck of unmatchedAfterUrl) {
      if (nextCheck.startedAt !== undefined) {
        const index = remainingPrev.findIndex(
          (prevCheck) =>
            prevCheck.startedAt === nextCheck.startedAt &&
            (prevCheck.url === null || nextCheck.url === null),
        );
        if (index !== -1) {
          const [prevCheck] = remainingPrev.splice(index, 1);
          if (prevCheck !== undefined && isRestartedCheckAttempt(prevCheck, nextCheck)) {
            return false;
          }
          continue;
        }
      }
      unmatchedNext.push(nextCheck);
    }

    const pairCount = Math.min(remainingPrev.length, unmatchedNext.length);
    for (let index = 0; index < pairCount; index += 1) {
      const prevCheck = remainingPrev[index];
      const nextCheck = unmatchedNext[index];
      if (
        prevCheck !== undefined &&
        nextCheck !== undefined &&
        isRestartedCheckAttempt(prevCheck, nextCheck)
      ) {
        return false;
      }
    }
  }

  return matchedAny;
}

/**
 * Keep the displayed percent monotonic within a single CI run attempt so newly queued jobs or
 * early completions do not pull the bar backward; reset when the PR, head SHA, or run attempt
 * changes or when the previous pass ends.
 */
export function clampCiProgressPercent(
  previous: CiProgressHighWater | null,
  headKey: string,
  checks: ReadonlyArray<PullRequestCheck>,
  percent: number | null,
  active: boolean,
): CiProgressHighWater | null {
  if (!active) return null;
  const nextChecks = toCiProgressCheckAttempts(checks);
  if (
    previous === null ||
    previous.headKey !== headKey ||
    !isSameCiProgressRun(previous.checks, nextChecks)
  ) {
    return { headKey, percent, checks: nextChecks };
  }
  const nextPercent =
    percent === null
      ? previous.percent
      : previous.percent === null
        ? percent
        : Math.max(previous.percent, percent);
  if (
    nextPercent === previous.percent &&
    sameCiProgressCheckAttempts(previous.checks, nextChecks)
  ) {
    return previous;
  }
  return { headKey, percent: nextPercent, checks: nextChecks };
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
