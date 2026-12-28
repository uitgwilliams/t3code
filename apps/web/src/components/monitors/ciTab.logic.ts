import type {
  MonitorsCiBairHost,
  MonitorsCiHistoryPoint,
  MonitorsCiJob,
  MonitorsCiSnapshot,
  MonitorsCiState,
} from "@t3tools/contracts/monitorsCi";
import { msg } from "gt-react";

export function ciTimestampIso(ms: number | null) {
  const date = new Date(ms ?? NaN);
  return Math.abs(date.getTime() - date.getTimezoneOffset() * 60_000) <= 8.64e15
    ? date.toISOString()
    : null;
}

const VALID_REPO = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9._-]{1,100})$/;
const VALID_DIGITS = /^[1-9]\d{0,24}$/;
const RUNNING = new Set(["in_progress", "running"]);
const WAITING = new Set(["queued", "waiting", "pending", "requested"]);
export const CI_SERIES_PALETTE = ["bg-warning", "bg-primary", "bg-success", "bg-guest"] as const;
export const CI_OTHER_COLOR = "bg-foreground";
export const CI_NEUTRAL_BAR = "bg-muted-foreground";
const CONCLUSION_MAP = {
  success: "passed",
  failure: "failed",
  startup_failure: "failed",
  timed_out: "timed_out",
  cancelled: "cancelled",
  canceled: "cancelled",
  skipped: "skipped",
  neutral: "neutral",
  action_required: "action_required",
} as const;
export type CiConclusionKind = (typeof CONCLUSION_MAP)[keyof typeof CONCLUSION_MAP] | "unknown";
const CONCLUSIONS = new Map<string, CiConclusionKind>(Object.entries(CONCLUSION_MAP));

// Any reported list, even an empty one, is a reading.
function hasCiReadings({ jobs, recent, pools, history }: MonitorsCiSnapshot) {
  return (
    jobs !== null ||
    recent !== null ||
    Object.values(pools ?? {}).some((pool) => pool !== null) ||
    Object.values(history ?? {}).some((series) => series.points.length > 0)
  );
}

export function resolveCiFeedView(
  ci: MonitorsCiState | null,
  connected: boolean,
  failed: boolean,
  nowMs: number,
) {
  const kind = !connected
    ? ("disconnected" as const)
    : failed
      ? ("unavailable" as const)
      : ci === null
        ? ("loading" as const)
        : ci.state;
  const snapshot = kind === "loading" || kind === "unconfigured" ? null : (ci?.snapshot ?? null);
  const refMs = snapshot?.updatedAtMs ?? ci?.lastGoodAtMs ?? null;
  const delta = refMs === null ? null : nowMs - refMs;
  const ahead = delta !== null && delta <= -1000;
  const staleCause = kind === "stale" ? (ci?.staleCause ?? "age") : null;
  const live = kind === "ok" && !snapshot?.pollFailed;
  return {
    kind:
      kind === "ok" && snapshot !== null && !hasCiReadings(snapshot)
        ? ("no_readings" as const)
        : kind,
    staleCause,
    snapshot,
    live,
    muted: kind !== "ok" && snapshot !== null,
    clockMs: live ? nowMs : (refMs ?? nowMs),
    // A kept snapshot dated ahead of this clock has no age to state after a failed read.
    ageSec:
      delta === null || (ahead && kind !== "ok" && kind !== "stale")
        ? null
        : Math.max(0, Math.floor(delta / 1000)),
    aheadSec: staleCause === "future" && ahead ? Math.ceil(-delta / 1000) : null,
    receivedVersion: ci?.receivedVersion ?? null,
    expectedVersion: ci?.expectedVersion ?? null,
  };
}

export function ciJobEstimate(elapsed: number | null, est: number | null) {
  if (elapsed === null || est === null || !(est > 0)) return { kind: "none" } as const;
  return elapsed > est
    ? ({ kind: "over", overSec: Math.max(1, Math.floor(elapsed - est)) } as const)
    : ({ kind: "percent", percent: Math.min(100, Math.round((elapsed / est) * 100)) } as const);
}

export function classifyCiJobs(jobs: MonitorsCiSnapshot["jobs"]) {
  if (jobs === null) return null;
  const running: MonitorsCiJob[] = [],
    waiting: MonitorsCiJob[] = [],
    other: MonitorsCiJob[] = [];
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
  waiting.reduce<number | null>(
    (max, { sinceMs }) =>
      sinceMs === null ? max : Math.max(max ?? 0, ciElapsedSec(sinceMs, atMs)!),
    null,
  );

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
  const endMs =
    updatedAtMs >= maxAt && Math.floor(updatedAtMs / 60_000) - Math.floor(maxAt / 60_000) < 60
      ? updatedAtMs
      : maxAt;
  const startMin = Math.floor(endMs / 60_000) - 59;
  const buckets = Array.from({ length: 60 }, (_, i) => ({
    atMs: (startMin + i) * 60_000,
    pts: new Map<string, MonitorsCiHistoryPoint>(),
  }));
  const activePools = new Set<string>();
  for (const [pool, { points }] of pools) {
    for (const pt of points) {
      const idx = Math.floor(pt.atMs / 60_000) - startMin;
      if (idx >= 0 && idx < 60 && (buckets[idx]!.pts.get(pool)?.atMs ?? -1) <= pt.atMs) {
        buckets[idx]!.pts.set(pool, pt);
        activePools.add(pool);
      }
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
    return { atMs, gap: false, partial: pts.size < activePools.size, waiting, bySeries };
  });
  const tableSeries = [...names].toSorted((a, b) => a.localeCompare(b));
  const otherNames = tableSeries.slice(CI_SERIES_PALETTE.length);
  const colorByName = new Map<string, string>(
    tableSeries.map((name, i) => [name, CI_SERIES_PALETTE[i] ?? CI_OTHER_COLOR]),
  );
  const chartSeries: Array<{ name: string | null; colorClass: string; isOther: boolean }> = [
    ...tableSeries.slice(0, CI_SERIES_PALETTE.length).map((name, i) => ({
      name,
      colorClass: CI_SERIES_PALETTE[i]!,
      isOther: false,
    })),
    ...(otherNames.length > 0 ? [{ name: null, colorClass: CI_OTHER_COLOR, isOther: true }] : []),
  ];
  return {
    chartSeries,
    tableSeries,
    otherNames,
    colorByName,
    slots,
    startMs: startMin * 60_000,
    endMs: (startMin + 59) * 60_000,
    lastPointAtMs: maxAt,
    maxRunning: Math.max(1, peakRunning),
    maxWaiting: Math.max(1, maxWaiting),
    peakRunning,
  };
}
export type CiHistoryChart = NonNullable<ReturnType<typeof buildCiHistoryChart>>;

export const ciJobBarColor = (machine: string | null, chart: CiHistoryChart | null) =>
  (machine !== null ? chart?.colorByName.get(machine) : undefined) ?? CI_NEUTRAL_BAR;

const HOLD_SENTENCES = new Map([
  ["disk_space", msg("Disk space is too low.")],
  ["memory_pressure", msg("Memory is under pressure.")],
  ["swap_write", msg("Swap writing is too high.")],
  ["host_swap", msg("The machine is using too much swap.")],
  ["host_memory", msg("The machine does not have enough free memory.")],
  ["host_memory_worst_case", msg("Free memory would not cover the worst case.")],
  ["cpu_pressure", msg("The CPU is under pressure.")],
  ["timing_cpu_reserved", msg("CPU is reserved for timing-sensitive work.")],
  ["budget", msg("The resource budget is used up.")],
  ["guest_exceeds_budget", msg("The next VM would exceed the resource budget.")],
  ["repo_cap", msg("A repository has reached its limit.")],
  ["timing_exclusive", msg("A timing-sensitive job needs the machine to itself.")],
  ["overflow_cap", msg("The overflow limit is reached.")],
  ["overflow_base_unready", msg("The overflow base image is not ready.")],
  ["overflow_delay", msg("Overflow is waiting for its delay to pass.")],
  ["overflow_timing_guard", msg("The overflow timing guard is holding jobs back.")],
  ["job_held", msg("A job is being held.")],
  ["runner_credit", msg("No runner credit is available.")],
  ["poll_error", msg("The last status check failed.")],
  ["poll_throttled", msg("Status checks are being rate limited.")],
  ["dev_token_unavailable", msg("A required access token is not available.")],
  ["no_eligible_job", msg("No waiting job can run here.")],
  ["draining", msg("The machine is draining and takes no new jobs.")],
]);
export const CI_HOLD_CODES = [...HOLD_SENTENCES.keys()];
export const ciHoldSentence = (code: string) => HOLD_SENTENCES.get(code) ?? null;

const CI_SLOT_SEGMENT_LIMIT = 24;
const wholeCount = (n: number | null) => (n !== null && n >= 0 ? Math.floor(n) : null);

export function resolveCiHostSlots(row: MonitorsCiBairHost, live: boolean) {
  const slots = wholeCount(row.slots);
  const active = wholeCount(row.activeJobs);
  const standby = row.state?.toLowerCase() === "standby";
  if (standby || slots === 0) return { kind: "closed", standby, slots, active } as const;
  if (slots === null || active === null) return { kind: "unknown", slots, active } as const;
  const inUse = Math.min(active, slots);
  const free = slots - inUse;
  const { status, coverage, holds } = row.slotHolds;
  const wholeHost = coverage === "host";
  const ready = live && wholeHost && status === "no_reason" ? free : 0;
  const counts =
    wholeHost && status === "reported"
      ? holds.items.map((hold) => wholeCount(hold.slots) ?? 0).filter((count) => count > 0)
      : [];
  // Two holds may cover the same slot, so only the largest is certain.
  const held = Math.min(free, Math.max(0, ...counts));
  const atLeast = free > 0 && counts.length > 1;
  return {
    kind: "known",
    slots,
    active,
    inUse,
    ready,
    held,
    atLeast,
    unreported: free - ready - held,
  } as const;
}
export type CiHostSlots = ReturnType<typeof resolveCiHostSlots>;

export function ciSlotSegments(host: CiHostSlots) {
  if (host.kind !== "known") return [];
  const groups = [
    ["used", host.inUse],
    ["ready", host.ready],
    ["held", host.held],
    ["unreported", host.unreported],
  ] as const;
  return groups.flatMap(([kind, count]) =>
    host.slots <= CI_SLOT_SEGMENT_LIMIT
      ? Array.from({ length: count }, (_, n) => ({ id: `${kind}:${n}`, kind, weight: 1 }))
      : count > 0
        ? [{ id: kind, kind, weight: count }]
        : [],
  );
}

export function ciSlotReportNote({ status, coverage }: MonitorsCiBairHost["slotHolds"]) {
  if (status === "stale" || status === "malformed" || status === "unsupported_version")
    return status;
  if (status === "not_reported" || coverage === "host") return null;
  return coverage === "partial" ? ("partial" as const) : ("unknown_scope" as const);
}

export function summarizeCiSlots(
  pools: MonitorsCiSnapshot["pools"],
  live: boolean,
): {
  ready: number;
  held: number;
  unreported: number;
  uncounted: number;
  capped: boolean;
  atLeast: boolean;
} | null {
  const bair = pools?.bair;
  if (!bair) return null;
  const sum = { ready: 0, held: 0, unreported: 0, uncounted: 0 };
  let known = 0;
  let atLeast = false;
  for (const row of bair.items) {
    const host = resolveCiHostSlots(row, live);
    if (host.kind === "unknown") sum.uncounted += 1;
    if (host.kind !== "known") continue;
    known += 1;
    sum.ready += host.ready;
    sum.held += host.held;
    atLeast ||= host.atLeast;
    sum.unreported += host.unreported;
  }
  const capped = bair.total > bair.items.length;
  return known === 0 && sum.uncounted > 0 ? null : { ...sum, capped, atLeast };
}

const OVERFLOW_REASONS = new Map([
  ["ready", msg("Ready to take overflow jobs.")],
  ["overflow_disabled", msg("Overflow is turned off.")],
  ["overflow_base_unready", HOLD_SENTENCES.get("overflow_base_unready")!],
  ["overflow_image_unknown", msg("The overflow image could not be checked.")],
  ["overflow_image_mismatch", msg("The overflow image does not match.")],
]);
export const ciOverflowReason = (code: string) => OVERFLOW_REASONS.get(code) ?? null;

export const ciReportsOverflow = (row: MonitorsCiBairHost) =>
  [
    row.overflowMode,
    row.overflowActiveJobs,
    row.effectiveLimits.overflowAfterSec,
    row.effectiveLimits.overflowMaxParallel,
    row.g3OverflowConfigured,
    row.g3OverflowEligible,
    row.g3OverflowReason,
  ].some((value) => value !== null);

/** The server-adjusted tick can trail the actual server clock by less than a second. */
export function ciAge(atMs: number | null, clockMs: number) {
  if (atMs === null) return { kind: "missing" } as const;
  if (atMs - clockMs >= 1000) return { kind: "ahead" } as const;
  return { kind: "age", sec: ciElapsedSec(atMs, clockMs)! } as const;
}
