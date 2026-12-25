import type {
  HostMonitorSample,
  MonitorAlertRule,
  MonitorAlertSettings,
  MonitorAlertsState,
  MonitorHistory,
  MonitorsCiState,
} from "@t3tools/contracts";

const MINUTE_MS = 60_000;
/** Three missed idle samples. The shortest "not reachable" limit is longer than this. */
const SAMPLE_FRESH_MS = 90_000;
const CLOCK_SKEW_MS = 60_000;
/** Checks run once a minute, so a longer gap means that this host slept or was stopped. */
const LATE_CHECK_MS = 150_000;
const CLEAR_MS = 10 * MINUTE_MS;

const WAITING_JOB_STATUSES = new Set(["queued", "waiting", "pending", "requested"]);

interface Problem {
  readonly rule: MonitorAlertRule;
  readonly machineId: string | null;
  readonly target: string | null;
}

/** What one rule read about one problem. `atMs` is when it was measured, not when it arrived. */
type Reading = Problem &
  (
    | { readonly state: "unknown" }
    | { readonly state: "clear"; readonly atMs: number }
    | {
        readonly state: "problem";
        readonly atMs: number;
        /** Null when the source does not say, so the time counts from the first reading. */
        readonly sinceMs: number | null;
        readonly alertAfterMs: number;
        readonly value: number | null;
      }
  );

/** The part of an entry that must survive a restart. */
export interface SavedMonitorAlert extends Problem {
  /** Kept through short clears, so a problem that comes and goes is announced once. */
  readonly announcedAtMs: number | null;
  /** The last known state, which a missing reading does not change. */
  readonly active: boolean;
  readonly snoozedUntilMs: number | null;
}

interface MonitorAlertEntry extends SavedMonitorAlert {
  readonly clearSinceMs: number | null;
  readonly failingSinceMs: number | null;
  readonly cantTell: boolean;
  readonly value: number | null;
}
export type MonitorAlertEntries = ReadonlyMap<string, MonitorAlertEntry>;

export interface MonitorAlertInputs {
  readonly machine: {
    readonly id: string;
    readonly latest: HostMonitorSample | null;
    readonly recent: MonitorHistory["recent"];
  };
  /** Null when no enabled rule reads it. */
  readonly ci: MonitorsCiState | null;
}

const problemId = ({ rule, machineId, target }: Problem) =>
  `${rule}:${machineId ?? ""}:${target ?? ""}`;

const isFresh = (sampledAtMs: number, nowMs: number) =>
  nowMs - sampledAtMs <= SAMPLE_FRESH_MS && sampledAtMs - nowMs <= CLOCK_SKEW_MS;

function hotSinceMs(recent: MonitorHistory["recent"], latestAtMs: number, celsius: number) {
  let sinceMs = latestAtMs;
  for (const point of recent.toReversed()) {
    if (point.sampledAtMs > sinceMs) continue;
    if (sinceMs - point.sampledAtMs > SAMPLE_FRESH_MS) break;
    if (point.cpuTempC === null || point.cpuTempC < celsius) break;
    sinceMs = point.sampledAtMs;
  }
  return sinceMs;
}

function machineReadings(
  { id: machineId, latest, recent }: MonitorAlertInputs["machine"],
  rules: MonitorAlertSettings,
  nowMs: number,
  lateCheck: boolean,
): ReadonlyArray<Reading> {
  const readings: Array<Reading> = [];
  const sample = latest !== null && isFresh(latest.sampledAtMs, nowMs) ? latest : null;

  const unreachable = { rule: "machineUnreachable", machineId, target: null } as const;
  if (latest === null || lateCheck || latest.sampledAtMs - nowMs > CLOCK_SKEW_MS) {
    readings.push({ ...unreachable, state: "unknown" });
  } else if (sample !== null) {
    readings.push({ ...unreachable, state: "clear", atMs: sample.sampledAtMs });
  } else {
    readings.push({
      ...unreachable,
      state: "problem",
      atMs: nowMs,
      sinceMs: latest.sampledAtMs,
      alertAfterMs: rules.machineUnreachable.minutes * MINUTE_MS,
      value: (nowMs - latest.sampledAtMs) / MINUTE_MS,
    });
  }

  const addLevel = (
    rule: MonitorAlertRule,
    target: string | null,
    value: number | null,
    isProblem: (value: number) => boolean,
    problem?: { readonly sinceMs: number; readonly alertAfterMs: number },
  ) => {
    const base = { rule, machineId, target };
    if (sample === null || value === null) readings.push({ ...base, state: "unknown" });
    else if (isProblem(value)) {
      readings.push({
        ...base,
        state: "problem",
        atMs: sample.sampledAtMs,
        value,
        ...(problem ?? { sinceMs: null, alertAfterMs: 0 }),
      });
    } else readings.push({ ...base, state: "clear", atMs: sample.sampledAtMs });
  };

  const { celsius, minutes } = rules.temperature;
  addLevel(
    "temperature",
    null,
    sample?.cpu.packageTempC ?? null,
    (value) => value >= celsius,
    sample === null
      ? undefined
      : {
          sinceMs: hotSinceMs(recent, sample.sampledAtMs, celsius),
          alertAfterMs: minutes * MINUTE_MS,
        },
  );
  addLevel(
    "memoryPressure",
    null,
    sample?.pressure.memory?.someAvg10 ?? null,
    (value) => value >= rules.memoryPressure.percent,
  );
  addLevel(
    "cpuPressure",
    null,
    sample?.pressure.cpu?.someAvg60 ?? null,
    (value) => value >= rules.cpuPressure.percent,
  );
  if (latest === null || latest.disks.length === 0) {
    addLevel("diskSpace", null, null, () => false);
  }
  for (const disk of latest?.disks ?? []) {
    addLevel(
      "diskSpace",
      disk.mount,
      disk.totalBytes > 0 ? (disk.freeBytes / disk.totalBytes) * 100 : null,
      (value) => value <= rules.diskSpace.freePercent,
    );
  }
  return readings;
}

function ciReadings(
  ci: MonitorsCiState | null,
  rules: MonitorAlertSettings,
): ReadonlyArray<Reading> {
  // A server without a CI snapshot has nothing to check, which differs from failing to check it.
  if (ci === null || ci.state === "unconfigured") return [];
  const waiting = { rule: "jobWaiting", machineId: null, target: null } as const;
  const controllers = { rule: "controllerFailure", machineId: null } as const;
  const snapshot = ci.state === "ok" ? ci.snapshot : null;
  if (snapshot === null) {
    return [
      { ...waiting, state: "unknown" },
      { ...controllers, target: null, state: "unknown" },
    ];
  }
  const atMs = snapshot.updatedAtMs;
  const readings: Array<Reading> = [];

  const alertAfterMs = rules.jobWaiting.minutes * MINUTE_MS;
  const waitingSince = (snapshot.jobs?.items ?? [])
    .filter(({ status }) => WAITING_JOB_STATUSES.has(status.toLowerCase()))
    .map(({ sinceMs }) => sinceMs);
  const oldestMs = Math.min(...waitingSince.filter((sinceMs) => sinceMs !== null));
  if (atMs - oldestMs >= alertAfterMs) {
    readings.push({
      ...waiting,
      state: "problem",
      atMs,
      sinceMs: oldestMs,
      alertAfterMs,
      value: (atMs - oldestMs) / MINUTE_MS,
    });
  } else if (
    snapshot.jobs === null ||
    snapshot.jobs.items.length < snapshot.jobs.total ||
    // A row that could not be read may have been a waiting job.
    (snapshot.droppedRows ?? 0) > 0 ||
    waitingSince.includes(null)
  ) {
    readings.push({ ...waiting, state: "unknown" });
  } else {
    readings.push({ ...waiting, state: "clear", atMs });
  }

  const hosts = snapshot.pools?.bair?.items;
  if (hosts === undefined) {
    readings.push({ ...controllers, target: null, state: "unknown" });
  }
  const statesByHost = Map.groupBy(hosts ?? [], ({ host }) => host);
  for (const [target, rows] of statesByHost) {
    const states = rows.map(({ state }) => state?.toLowerCase() ?? "unknown");
    if (states.includes("failed")) {
      readings.push({
        ...controllers,
        target,
        state: "problem",
        atMs,
        sinceMs: null,
        alertAfterMs: rules.controllerFailure.minutes * MINUTE_MS,
        value: null,
      });
    } else if (states.includes("unknown")) {
      readings.push({ ...controllers, target, state: "unknown" });
    } else {
      readings.push({ ...controllers, target, state: "clear", atMs });
    }
  }
  return readings;
}

function nextEntry(
  reading: Reading,
  previous: MonitorAlertEntry | undefined,
  nowMs: number,
  lateCheck: boolean,
): MonitorAlertEntry {
  const { rule, machineId, target } = reading;
  const kept: MonitorAlertEntry = {
    rule,
    machineId,
    target,
    announcedAtMs: previous?.announcedAtMs ?? null,
    active: previous?.active ?? false,
    snoozedUntilMs:
      previous?.snoozedUntilMs != null && previous.snoozedUntilMs > nowMs
        ? previous.snoozedUntilMs
        : null,
    clearSinceMs: null,
    failingSinceMs: null,
    cantTell: false,
    value: previous?.value ?? null,
  };
  if (reading.state === "unknown") return { ...kept, cantTell: true };
  const continuing = lateCheck ? undefined : previous;
  if (reading.state === "clear") {
    const clearSinceMs = continuing?.clearSinceMs ?? reading.atMs;
    return {
      ...kept,
      active: false,
      clearSinceMs,
      announcedAtMs: reading.atMs - clearSinceMs >= CLEAR_MS ? null : kept.announcedAtMs,
      value: null,
    };
  }
  const failingSinceMs = reading.sinceMs ?? continuing?.failingSinceMs ?? reading.atMs;
  const due = reading.atMs - failingSinceMs >= reading.alertAfterMs;
  return {
    ...kept,
    active: kept.active || due,
    announcedAtMs: kept.announcedAtMs ?? (due ? nowMs : null),
    failingSinceMs,
    value: reading.value,
  };
}

/** Turning a rule off forgets its problems. */
export function evaluateMonitorAlerts(
  inputs: MonitorAlertInputs,
  rules: MonitorAlertSettings,
  previous: MonitorAlertEntries,
  previousCheckAtMs: number | null,
  nowMs: number,
): MonitorAlertEntries {
  const lateCheck = previousCheckAtMs !== null && nowMs - previousCheckAtMs > LATE_CHECK_MS;
  const entries = new Map<string, MonitorAlertEntry>();
  const readings = [
    ...machineReadings(inputs.machine, rules, nowMs, lateCheck),
    ...ciReadings(inputs.ci, rules),
  ];
  for (const reading of readings) {
    if (!rules[reading.rule].enabled) continue;
    const id = problemId(reading);
    entries.set(id, nextEntry(reading, previous.get(id), nowMs, lateCheck));
  }
  // A disk or controller that disappears after its alert has not been seen to recover.
  for (const [id, entry] of previous) {
    if (entries.has(id) || !rules[entry.rule].enabled) continue;
    const { rule, machineId, target } = entry;
    const missing = nextEntry(
      { rule, machineId, target, state: "unknown" },
      entry,
      nowMs,
      lateCheck,
    );
    if (missing.announcedAtMs !== null || missing.snoozedUntilMs !== null) entries.set(id, missing);
  }
  return entries;
}

export function monitorAlertsState(entries: MonitorAlertEntries): MonitorAlertsState {
  const active: Array<MonitorAlertsState["active"][number]> = [];
  const cantTell: Array<MonitorAlertsState["cantTell"][number]> = [];
  for (const [id, entry] of entries) {
    const { rule, machineId, target, value, announcedAtMs, snoozedUntilMs } = entry;
    const problem = { id, rule, machineId, target };
    if (entry.active && announcedAtMs !== null) {
      active.push({ ...problem, value, announcedAtMs, cantTell: entry.cantTell, snoozedUntilMs });
    }
    if (entry.cantTell) cantTell.push(problem);
  }
  return { active, cantTell };
}

export const savedMonitorAlerts = (
  entries: MonitorAlertEntries,
): ReadonlyArray<SavedMonitorAlert> =>
  [...entries.values()].flatMap(
    ({ rule, machineId, target, announcedAtMs, active, snoozedUntilMs }) =>
      announcedAtMs === null && snoozedUntilMs === null
        ? []
        : [{ rule, machineId, target, announcedAtMs, active, snoozedUntilMs }],
  );

/** Clear and failing times restart, because nobody watched the problem while the server was down. */
export const restoreMonitorAlerts = (
  saved: ReadonlyArray<SavedMonitorAlert>,
): MonitorAlertEntries =>
  new Map(
    saved.map((alert) => [
      problemId(alert),
      { ...alert, clearSinceMs: null, failingSinceMs: null, cantTell: true, value: null },
    ]),
  );
