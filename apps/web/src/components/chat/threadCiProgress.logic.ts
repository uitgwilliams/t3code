import type { PullRequestCheck } from "@t3tools/contracts";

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

export function estimateThreadCiProgress(checks: ReadonlyArray<PullRequestCheck>, now: number) {
  const pending = checks.filter((check) => check.status === "pending");
  const failed = checks.some((check) => check.status === "failure" || check.status === "cancelled");
  const blocked = checks.some((check) => check.status === "action-required");
  const state =
    checks.length === 0
      ? "waiting"
      : failed
        ? "failed"
        : blocked
          ? "blocked"
          : pending.length === 0
            ? "passed"
            : pending.every((check) => check.queued === true)
              ? "queued"
              : "running";

  const timings = pending.flatMap((check) => estimateCiJob(check, now) ?? []);
  const longest = timings.reduce<(typeof timings)[number] | null>(
    (longest, job) => (longest === null || job.remainingMs > longest.remainingMs ? job : longest),
    null,
  );
  const overrunMs = Math.max(0, ...timings.map((job) => -job.remainingMs));
  const completeEstimate =
    state === "running" && timings.length === pending.length ? longest : null;
  return {
    state,
    percent: state === "passed" ? 100 : (completeEstimate?.percent ?? null),
    remainingMs: overrunMs > 0 ? null : (completeEstimate?.remainingMs ?? null),
    overrunMs,
  };
}
