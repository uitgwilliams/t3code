import {
  classifyPullRequestChecks,
  isWaitingForFreshHeadChecks,
} from "@t3tools/client-runtime/pull-request-checks";
import type { PullRequestCheck } from "@t3tools/contracts";

export interface EstimateThreadCiProgressOptions {
  readonly isDraft?: boolean | undefined;
  readonly loaded?: boolean | undefined;
  readonly headUpdatedAt?: string | number | null | undefined;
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
