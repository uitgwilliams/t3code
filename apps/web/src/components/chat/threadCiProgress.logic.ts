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
}

export function isThreadCiProgressActive(
  checks: ReadonlyArray<PullRequestCheck>,
  options: { readonly isDraft?: boolean | undefined } = {},
): boolean {
  return (
    classifyPullRequestChecks(checks, { isDraft: options.isDraft }) === "pending" &&
    !checks.some((check) => check.status === "action-required")
  );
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

/**
 * Keep the displayed percent monotonic for a single PR head SHA so newly queued jobs or early
 * completions do not pull the bar backward; reset when the PR or head SHA changes.
 */
export function clampCiProgressPercent(
  previous: CiProgressHighWater | null,
  headKey: string,
  percent: number | null,
): CiProgressHighWater {
  if (previous === null || previous.headKey !== headKey) {
    return { headKey, percent };
  }
  if (percent === null) return previous;
  const nextPercent = previous.percent === null ? percent : Math.max(previous.percent, percent);
  if (nextPercent === previous.percent) return previous;
  return { headKey, percent: nextPercent };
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
