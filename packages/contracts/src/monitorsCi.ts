import * as Schema from "effect/Schema";

export const MONITORS_CI_EXPECTED_VERSION = 3 as const;

const n = Schema.Finite;
const optN = Schema.NullOr(n);
const optS = Schema.NullOr(Schema.String);
const optB = Schema.NullOr(Schema.Boolean);
const optRepos = Schema.NullOr(Schema.Array(Schema.String));
const capped = <S extends Schema.Top>(item: S) =>
  Schema.Struct({ items: Schema.Array(item), total: n });

const ciStatus = Schema.Literals([
  "unconfigured",
  "missing",
  "read_error",
  "parse_error",
  "unsupported_version",
  "stale",
  "ok",
]);
const ciStaleCause = Schema.Literals(["age", "poll_failed", "future"]);
const ciSlotHoldsStatus = Schema.Literals([
  "not_reported",
  "reported",
  "no_reason",
  "unsupported_version",
  "malformed",
  "stale",
]);
const ciSlotHoldsCoverage = Schema.Literals(["host", "partial", "unknown"]);
const ciLimitsSource = Schema.Literals(["limits", "installed_config"]);
const ciSourcedNum = Schema.Struct({ value: n, source: ciLimitsSource });
const optSourced = Schema.NullOr(ciSourcedNum);

const ciPoolLimit = Schema.Struct({ slots: optN, timeoutSec: optN });
const ciHistoryPoint = Schema.Struct({
  atMs: n,
  running: n,
  queued: n,
  hosts: Schema.NullOr(Schema.Record(Schema.String, Schema.Struct({ running: n, queued: n }))),
});
const ciHistorySeries = Schema.Struct({ points: Schema.Array(ciHistoryPoint), total: n });
const ciRunnerRow = Schema.Struct({ unit: Schema.String, state: optS, vms: optN });
const ciInstalledConfig = Schema.Struct({
  repos: optRepos,
  overflowRepos: optRepos,
  maxParallel: optN,
  overflowAfterSec: optN,
  overflowMaxParallel: optN,
});
const ciHostLimits = Schema.Struct({
  maxParallel: optN,
  maxJobMinutes: optN,
  overflowAfterSec: optN,
  overflowMaxParallel: optN,
});
const ciEffectiveLimits = Schema.Struct({
  maxParallel: optSourced,
  maxJobMinutes: optSourced,
  overflowAfterSec: optSourced,
  overflowMaxParallel: optSourced,
});
const ciSlotHold = Schema.Struct({
  code: Schema.String,
  slots: optN,
  repo: optS,
  /** GitHub Actions job ID (digits only, not a workflow run ID). */
  jobId: optS,
  detail: optS,
  cooldownSec: optN,
  retrySec: optN,
});
const ciSlotHolds = Schema.Struct({
  status: ciSlotHoldsStatus,
  /** Only "host" speaks for the whole machine; "partial"/"unknown" leave other work unreported. */
  coverage: Schema.NullOr(ciSlotHoldsCoverage),
  scope: optS,
  repo: optS,
  updatedAtMs: optN,
  activeSlots: optN,
  maxSlots: optN,
  receivedVersion: optN,
  expectedVersion: Schema.NullOr(Schema.Literal(1)),
  holds: capped(ciSlotHold),
});
const ciBairHost = Schema.Struct({
  unit: optS,
  host: Schema.String,
  state: optS,
  slots: optN,
  activeJobs: optN,
  vms: optN,
  queueDepth: optN,
  measuredAtMs: optN,
  lastSuccessfulPollAtMs: optN,
  holdReason: optS,
  repos: optRepos,
  overflowRepos: optRepos,
  overflowMode: optS,
  overflowActiveJobs: optN,
  installedConfig: Schema.NullOr(ciInstalledConfig),
  limits: Schema.NullOr(ciHostLimits),
  effectiveLimits: ciEffectiveLimits,
  g3OverflowConfigured: optB,
  g3OverflowEligible: optB,
  g3OverflowReason: optS,
  slotHolds: ciSlotHolds,
});
const ciJob = Schema.Struct({
  /** GitHub Actions job ID (digits only, not a workflow run ID). */
  jobId: optS,
  repo: optS,
  workflow: optS,
  name: optS,
  pool: optS,
  pr: optN,
  branch: optS,
  runner: optS,
  status: Schema.String,
  sinceMs: optN,
  estimateSec: optN,
  bairHost: optS,
});
const ciRecentJob = Schema.Struct({
  /** GitHub Actions job ID (digits only, not a workflow run ID). */
  jobId: optS,
  repo: optS,
  workflow: optS,
  name: optS,
  conclusion: Schema.String,
  pr: optN,
  branch: optS,
  finishedAtMs: optN,
  durationSec: optN,
});
const ciPools = Schema.Struct({
  linux: Schema.NullOr(capped(ciRunnerRow)),
  win: Schema.NullOr(capped(ciRunnerRow)),
  g3: Schema.NullOr(capped(ciRunnerRow)),
  bair: Schema.NullOr(capped(ciBairHost)),
});
const ciSnapshot = Schema.Struct({
  version: Schema.Literal(MONITORS_CI_EXPECTED_VERSION),
  updatedAtMs: n,
  pollFailed: optB,
  errorCount: optN,
  apiRequestsTotal: optN,
  limits: Schema.NullOr(Schema.Record(Schema.String, ciPoolLimit)),
  history: Schema.NullOr(Schema.Record(Schema.String, ciHistorySeries)),
  pools: Schema.NullOr(ciPools),
  jobs: Schema.NullOr(capped(ciJob)),
  recent: Schema.NullOr(capped(ciRecentJob)),
  droppedRows: optN,
});

export const MonitorsCiState = Schema.Struct({
  state: ciStatus,
  staleCause: Schema.NullOr(ciStaleCause),
  receivedVersion: optN,
  expectedVersion: Schema.NullOr(Schema.Literal(MONITORS_CI_EXPECTED_VERSION)),
  snapshot: Schema.NullOr(ciSnapshot),
  lastGoodAtMs: optN,
});

export type MonitorsCiStatus = typeof ciStatus.Type;
export type MonitorsCiStaleCause = typeof ciStaleCause.Type;
export type MonitorsCiSlotHoldsStatus = typeof ciSlotHoldsStatus.Type;
export type MonitorsCiSlotHoldsCoverage = typeof ciSlotHoldsCoverage.Type;
export type MonitorsCiLimitsSource = typeof ciLimitsSource.Type;
export type MonitorsCiPoolLimit = typeof ciPoolLimit.Type;
export type MonitorsCiHistoryPoint = typeof ciHistoryPoint.Type;
export type MonitorsCiHistorySeries = typeof ciHistorySeries.Type;
export type MonitorsCiRunnerRow = typeof ciRunnerRow.Type;
export type MonitorsCiInstalledConfig = typeof ciInstalledConfig.Type;
export type MonitorsCiHostLimits = typeof ciHostLimits.Type;
export type MonitorsCiSourcedNumber = typeof ciSourcedNum.Type;
export type MonitorsCiEffectiveLimits = typeof ciEffectiveLimits.Type;
export type MonitorsCiSlotHold = typeof ciSlotHold.Type;
export type MonitorsCiSlotHolds = typeof ciSlotHolds.Type;
export type MonitorsCiBairHost = typeof ciBairHost.Type;
export type MonitorsCiJob = typeof ciJob.Type;
export type MonitorsCiRecentJob = typeof ciRecentJob.Type;
export type MonitorsCiPools = typeof ciPools.Type;
export type MonitorsCiSnapshot = typeof ciSnapshot.Type;
export type MonitorsCiState = typeof MonitorsCiState.Type;
