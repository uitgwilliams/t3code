import type {
  MonitorsCiHistoryPoint,
  MonitorsCiJob,
  MonitorsCiSnapshot,
  MonitorsCiState,
} from "@t3tools/contracts";

const VALID_REPO = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9._-]{1,100})$/;
const VALID_DIGITS = /^[1-9]\d{0,24}$/;
const RUNNING = new Set(["in_progress", "running"]);
const WAITING = new Set(["queued", "waiting", "pending", "requested"]);
export const CI_SERIES_PALETTE = ["bg-warning", "bg-primary", "bg-success", "bg-guest"] as const;
export const CI_OTHER_COLOR = "bg-info";
export const CI_NEUTRAL_BAR = "bg-muted-foreground";
export type CiConclusionKind =
  | "passed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "skipped"
  | "neutral"
  | "action_required"
  | "unknown";
const CONCLUSIONS = new Map<string, CiConclusionKind>([
  ["success", "passed"],
  ["failure", "failed"],
  ["startup_failure", "failed"],
  ["timed_out", "timed_out"],
  ["cancelled", "cancelled"],
  ["canceled", "cancelled"],
  ["skipped", "skipped"],
  ["neutral", "neutral"],
  ["action_required", "action_required"],
]);

export function resolveCiFeedView(
  ci: MonitorsCiState | null,
  connected: boolean,
  failed: boolean,
  nowMs: number,
) {
  const kind = !connected
    ? ("disconnected" as const)
    : ci === null
      ? failed
        ? ("unavailable" as const)
        : ("loading" as const)
      : ci.state;
  const noData = kind === "loading" || kind === "unavailable" || kind === "unconfigured";
  const snapshot = noData ? null : (ci?.snapshot ?? null);
  const refMs = ci?.lastGoodAtMs ?? snapshot?.updatedAtMs ?? null;
  const delta = refMs === null ? null : Math.floor((nowMs - refMs) / 1000);
  const staleCause = kind === "stale" ? (ci?.staleCause ?? "age") : null;
  const live = kind === "ok" && !snapshot?.pollFailed;
  return {
    kind,
    staleCause,
    snapshot,
    live,
    muted: kind !== "ok" && snapshot !== null,
    clockMs: live ? nowMs : (refMs ?? nowMs),
    ageSec: delta === null ? null : Math.max(0, delta),
    aheadSec: staleCause === "future" && delta !== null && delta < 0 ? Math.abs(delta) : null,
    receivedVersion: ci?.receivedVersion ?? null,
    expectedVersion: ci?.expectedVersion ?? null,
  };
}

export function formatCiDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const p = (n: number) => String(n).padStart(2, "0");
  return m < 60 ? `${m}m ${p(s % 60)}s` : `${Math.floor(m / 60)}h ${p(m % 60)}m`;
}

export function ciJobEstimate(elapsed: number | null, est: number | null) {
  if (elapsed === null || est === null || !(est > 0)) return { kind: "none" } as const;
  return elapsed > est
    ? ({ kind: "over", overSec: Math.max(1, Math.floor(elapsed - est)) } as const)
    : ({ kind: "percent", percent: Math.min(100, Math.round((elapsed / est) * 100)) } as const);
}

export function classifyCiJobs(jobs: MonitorsCiSnapshot["jobs"]) {
  if (jobs === null) return null;
  const running: MonitorsCiJob[] = [];
  const waiting: MonitorsCiJob[] = [];
  const other: MonitorsCiJob[] = [];
  for (const j of jobs.items) {
    const s = j.status.toLowerCase();
    (RUNNING.has(s) ? running : WAITING.has(s) ? waiting : other).push(j);
  }
  return {
    running,
    waiting,
    other,
    shown: jobs.items.length,
    total: jobs.total,
    capped: jobs.total > jobs.items.length,
  };
}

export const ciElapsedSec = (sinceMs: number | null, atMs: number) =>
  sinceMs === null ? null : Math.max(0, Math.floor((atMs - sinceMs) / 1000));

export const ciOldestWaitSec = (waiting: readonly MonitorsCiJob[], atMs: number) =>
  waiting.reduce<number | null>((max, { sinceMs }) => {
    const sec = ciElapsedSec(sinceMs, atMs);
    return sec === null ? max : Math.max(max ?? 0, sec);
  }, null);

export const ciJobConclusion = (raw: string): { kind: CiConclusionKind; raw: string } => ({
  kind: CONCLUSIONS.get(raw.toLowerCase()) ?? "unknown",
  raw,
});

const safeRepo = (repo: string | null): repo is string => {
  const m = repo !== null && repo.length <= 140 ? VALID_REPO.exec(repo) : null;
  return (
    m !== null && !m[1]!.includes("..") && m[2] !== "." && m[2] !== ".." && !m[2]!.includes("..")
  );
};
export const ciPrUrl = (repo: string | null, pr: number | null) =>
  safeRepo(repo) && pr !== null && Number.isSafeInteger(pr) && pr > 0
    ? `https://github.com/${repo}/pull/${pr}`
    : null;
export const ciJobUrl = (repo: string | null, jobId: string | null) =>
  safeRepo(repo) && jobId !== null && VALID_DIGITS.test(jobId)
    ? `https://github.com/${repo}/runs/${jobId}`
    : null;

export function buildCiHistoryChart(history: MonitorsCiSnapshot["history"], updatedAtMs: number) {
  const pools = history ? Object.entries(history).filter(([, s]) => s.points.length > 0) : [];
  if (pools.length === 0) return null;
  const maxAt = Math.max(...pools.flatMap(([, s]) => s.points.map((p) => p.atMs)));
  const endMs = updatedAtMs >= maxAt && updatedAtMs - maxAt < 3_600_000 ? updatedAtMs : maxAt;
  const startMin = Math.floor(endMs / 60_000) - 59;
  const buckets = Array.from({ length: 60 }, (_, i) => ({
    atMs: (startMin + i) * 60_000,
    pts: new Map<string, MonitorsCiHistoryPoint>(),
  }));
  for (const [pool, { points }] of pools) {
    for (const pt of points) {
      const idx = Math.floor(pt.atMs / 60_000) - startMin;
      if (idx >= 0 && idx < 60 && (buckets[idx]!.pts.get(pool)?.atMs ?? -1) <= pt.atMs)
        buckets[idx]!.pts.set(pool, pt);
    }
  }
  const names = new Set<string>();
  let peakRunning = 0;
  let maxWaiting = 0;
  const slots = buckets.map(({ atMs, pts }) => {
    const bySeries = new Map<string, number>();
    if (pts.size === 0) return { atMs, gap: true, partial: false, waiting: null, bySeries };
    let waiting = 0;
    for (const [pool, pt] of pts) {
      waiting += pt.queued;
      const hosts = pt.hosts ? Object.entries(pt.hosts) : [];
      for (const [name, n] of hosts.length > 0
        ? hosts.map(([h, c]) => [h, c.running] as const)
        : ([[pool, pt.running]] as const)) {
        names.add(name);
        bySeries.set(name, (bySeries.get(name) ?? 0) + n);
      }
    }
    peakRunning = Math.max(
      peakRunning,
      [...bySeries.values()].reduce((a, b) => a + b, 0),
    );
    maxWaiting = Math.max(maxWaiting, waiting);
    return { atMs, gap: false, partial: pts.size < pools.length, waiting, bySeries };
  });
  const tableSeries = [...names].toSorted((a, b) => a.localeCompare(b));
  const otherNames = tableSeries.slice(CI_SERIES_PALETTE.length);
  const colorByName = new Map<string, string>();
  const chartSeries: Array<{ name: string | null; colorClass: string; isOther: boolean }> =
    tableSeries.slice(0, CI_SERIES_PALETTE.length).map((name, i) => {
      const colorClass = CI_SERIES_PALETTE[i]!;
      colorByName.set(name, colorClass);
      return { name, colorClass, isOther: false };
    });
  if (otherNames.length > 0) {
    for (const name of otherNames) colorByName.set(name, CI_OTHER_COLOR);
    chartSeries.push({ name: null, colorClass: CI_OTHER_COLOR, isOther: true });
  }
  return {
    chartSeries,
    tableSeries,
    otherNames,
    colorByName,
    slots,
    startMs: startMin * 60_000,
    lastPointAtMs: maxAt,
    maxRunning: Math.max(1, peakRunning),
    maxWaiting: Math.max(1, maxWaiting),
    peakRunning,
  };
}
export type CiHistoryChart = NonNullable<ReturnType<typeof buildCiHistoryChart>>;

export const ciJobBarColor = (machine: string | null, chart: CiHistoryChart | null) =>
  (machine !== null ? chart?.colorByName.get(machine) : undefined) ?? CI_NEUTRAL_BAR;
