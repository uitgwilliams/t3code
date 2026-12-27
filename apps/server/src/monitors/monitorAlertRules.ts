import type {
  HostMonitorSample,
  MonitorAlertRule,
  MonitorAlertsState,
  MonitorHistory,
} from "@t3tools/contracts/monitors";
import type { MonitorsCiBairHost } from "@t3tools/contracts/monitorsCi";
import type { MonitorAlertSettings } from "@t3tools/contracts/settings";
import { type CiCurrentState, snapshotStaleCause } from "./CiSnapshotSource.ts";
import type { CiControllerRowValidity } from "./ciSnapshotParser.ts";

const MINUTE_MS = 60_000;
/** Three missed idle samples. The shortest "not reachable" limit is longer than this. */
const SAMPLE_FRESH_MS = 90_000;
const CLOCK_SKEW_MS = 60_000;
/** Checks run once a minute, so a longer gap means that this host slept or was stopped. */
const LATE_CHECK_MS = 150_000;
const CLEAR_MS = 10 * MINUTE_MS;
const REPO_CHECK_FRESH_MS = 5 * MINUTE_MS;
/** Mirrors the CI snapshot publisher's row occupancy and heartbeat validity windows when omitted. */
const CONTROLLER_ROW_FRESH_MS = 5 * MINUTE_MS;
const CONTROLLER_HEARTBEAT_FRESH_MS = 10 * MINUTE_MS;

const WAITING_JOB_STATUSES = new Set(["queued", "waiting", "pending", "requested"]);
/** Every other controller state, known or new, says neither. */
const DOWN_CONTROLLER_STATES = new Set(["stopped", "failed"]);
const ACTIVE_CONTROLLER_STATES = new Set(["idle", "busy"]);
const CLEAR_CONTROLLER_STATES = new Set([
  ...ACTIVE_CONTROLLER_STATES,
  "draining",
  "standby",
  "maintenance",
]);
const LEVEL_RULES = new Set<MonitorAlertRule>([
  "temperature",
  "memoryPressure",
  "cpuPressure",
  "diskSpace",
]);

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

interface MonitorAlertEntry extends Problem {
  readonly restored?: boolean;
  /** Kept through short clears, so a problem that comes and goes is announced once. */
  readonly announcedAtMs: number | null;
  /** The last known state, which a missing reading does not change. */
  readonly active: boolean;
  readonly snoozedUntilMs: number | null;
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
    /** The collector's last result was not a valid sample, so `latest` is older than it. */
    readonly failed: boolean;
    /** Only samples since the collector last failed. Nobody saw what happened before that. */
    readonly recent: MonitorHistory["recent"];
  };
  /** Null when no enabled rule reads it. */
  readonly ci: CiCurrentState | null;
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

function reachableReading(
  { id: machineId, latest }: MonitorAlertInputs["machine"],
  rules: MonitorAlertSettings,
  nowMs: number,
  lateCheck: boolean,
): Reading {
  const unreachable = { rule: "machineUnreachable", machineId, target: null } as const;
  if (latest === null || lateCheck || latest.sampledAtMs - nowMs > CLOCK_SKEW_MS) {
    return { ...unreachable, state: "unknown" };
  }
  if (isFresh(latest.sampledAtMs, nowMs)) {
    return { ...unreachable, state: "clear", atMs: latest.sampledAtMs };
  }
  return {
    ...unreachable,
    state: "problem",
    atMs: nowMs,
    sinceMs: latest.sampledAtMs,
    alertAfterMs: rules.machineUnreachable.minutes * MINUTE_MS,
    value: (nowMs - latest.sampledAtMs) / MINUTE_MS,
  };
}

function levelReadings(
  { id: machineId, latest, failed, recent }: MonitorAlertInputs["machine"],
  rules: MonitorAlertSettings,
  nowMs: number,
): ReadonlyArray<Reading> {
  const readings: Array<Reading> = [];
  const sample = !failed && latest !== null && isFresh(latest.sampledAtMs, nowMs) ? latest : null;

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
  const disks = sample?.disks ?? [];
  if (disks.length === 0) addLevel("diskSpace", null, null, () => false);
  for (const disk of disks) {
    addLevel(
      "diskSpace",
      disk.mount,
      disk.totalBytes > 0 ? (disk.freeBytes / disk.totalBytes) * 100 : null,
      (value) => value <= rules.diskSpace.freePercent,
    );
  }
  return readings;
}

const isWithinWindow = (atMs: number, maxAgeMs: number, nowMs: number) =>
  atMs > 0 && atMs <= nowMs && nowMs - atMs <= maxAgeMs;

const isDeadlineLive = (untilMs: number, nowMs: number) => untilMs > 0 && nowMs <= untilMs;

function controllerRowState(
  row: MonitorsCiBairHost,
  validity: CiControllerRowValidity | undefined,
  nowMs: number,
): "problem" | "clear" | "unknown" {
  const state = row.state?.toLowerCase() ?? "";
  const isDown = DOWN_CONTROLLER_STATES.has(state);
  if (!isDown && !CLEAR_CONTROLLER_STATES.has(state)) return "unknown";

  const occupancyValidUntilMs = validity?.occupancyValidUntilMs ?? null;
  const validUntilMs = validity?.validUntilMs ?? null;
  const measuredAtMs = validity?.measuredAtMs ?? row.measuredAtMs;
  const pollAtMs = row.lastSuccessfulPollAtMs;
  if (
    (measuredAtMs !== null && (measuredAtMs <= 0 || measuredAtMs > nowMs)) ||
    (pollAtMs !== null && pollAtMs > nowMs) ||
    (validUntilMs !== null && validUntilMs < 0)
  ) {
    return "unknown";
  }

  const rowDeadlineMs = occupancyValidUntilMs ?? validUntilMs;
  if (rowDeadlineMs !== null) {
    if (!isDeadlineLive(rowDeadlineMs, nowMs)) return "unknown";
  } else if (
    measuredAtMs === null ||
    !isWithinWindow(measuredAtMs, CONTROLLER_ROW_FRESH_MS, nowMs)
  ) {
    return "unknown";
  }

  if (ACTIVE_CONTROLLER_STATES.has(state)) {
    if (pollAtMs === null || pollAtMs <= 0) {
      return "unknown";
    }
    if (validUntilMs !== null) {
      if (!isDeadlineLive(validUntilMs, nowMs)) return "unknown";
    } else if (!isWithinWindow(pollAtMs, CONTROLLER_HEARTBEAT_FRESH_MS, nowMs)) {
      return "unknown";
    }
  }

  return isDown ? "problem" : "clear";
}

function ciReadings(
  ci: CiCurrentState | null,
  rules: MonitorAlertSettings,
  nowMs: number,
): ReadonlyArray<Reading> {
  // A server without a CI snapshot has nothing to check, which differs from failing to check it.
  if (ci === null || ci.state === "unconfigured") return [];
  const waiting = { rule: "jobWaiting", machineId: null, target: null } as const;
  const controllers = { rule: "controllerFailure", machineId: null } as const;
  const snapshot = ci.state === "ok" ? ci.snapshot : null;
  // Judged again here, because it can expire after it was read.
  if (snapshot === null || snapshotStaleCause(snapshot, nowMs) !== null) {
    return [
      { ...waiting, state: "unknown" },
      { ...controllers, target: null, state: "unknown" },
    ];
  }
  const readings: Array<Reading> = [];

  const alertAfterMs = rules.jobWaiting.minutes * MINUTE_MS;
  const checks = ci.repoChecks;
  const waits = (snapshot.jobs?.items ?? [])
    .filter(({ status }) => WAITING_JOB_STATUSES.has(status.toLowerCase()))
    .map(({ repo, sinceMs }) => {
      const atMs = (repo === null ? null : checks?.atMs.get(repo)) ?? null;
      return atMs === null || sinceMs === null ? null : { atMs, sinceMs, waitedMs: atMs - sinceMs };
    });
  const longest = waits
    .filter((wait) => wait !== null)
    .toSorted((left, right) => right.waitedMs - left.waitedMs)
    .at(0);
  const checkTimes = [...(checks?.atMs.values() ?? [])];
  if (longest !== undefined && longest.waitedMs >= alertAfterMs) {
    readings.push({
      ...waiting,
      state: "problem",
      atMs: longest.atMs,
      sinceMs: longest.sinceMs,
      alertAfterMs,
      value: longest.waitedMs / MINUTE_MS,
    });
  } else if (
    checks?.complete !== true ||
    checkTimes.some((atMs) => nowMs - atMs > REPO_CHECK_FRESH_MS) ||
    snapshot.jobs === null ||
    snapshot.jobs.items.length < snapshot.jobs.total ||
    // A job row that could not be read may have been a waiting job.
    ci.droppedJobRows !== 0 ||
    waits.includes(null)
  ) {
    readings.push({ ...waiting, state: "unknown" });
  } else {
    const oldestCheckMs = Math.min(snapshot.updatedAtMs, ...checkTimes);
    readings.push({ ...waiting, state: "clear", atMs: oldestCheckMs });
  }

  const bair = snapshot.pools?.bair;
  if (bair == null) {
    readings.push({ ...controllers, target: null, state: "unknown" });
  } else {
    // A controller row lost over the cap or unreadable may belong to a failed controller.
    const incomplete = bair.items.length < bair.total || ci.droppedControllerRows !== 0;
    if (bair.items.length === 0 && incomplete) {
      readings.push({ ...controllers, target: null, state: "unknown" });
    }
    const rowsByHost = new Map<
      string,
      Array<{ readonly state: "problem" | "clear" | "unknown"; readonly atMs: number }>
    >();
    for (const [index, row] of bair.items.entries()) {
      const state = controllerRowState(row, ci.controllerValidity?.[index], nowMs);
      const atMs =
        row.measuredAtMs !== null && row.measuredAtMs > 0 ? row.measuredAtMs : snapshot.updatedAtMs;
      const group = rowsByHost.get(row.host);
      if (group === undefined) rowsByHost.set(row.host, [{ state, atMs }]);
      else group.push({ state, atMs });
    }
    for (const [target, rows] of rowsByHost) {
      const problems = rows.filter(({ state }) => state === "problem");
      if (problems.length > 0) {
        readings.push({
          ...controllers,
          target,
          state: "problem",
          atMs: Math.max(...problems.map(({ atMs }) => atMs)),
          sinceMs: null,
          alertAfterMs: rules.controllerFailure.minutes * MINUTE_MS,
          value: null,
        });
      } else if (!incomplete && rows.every(({ state }) => state === "clear")) {
        readings.push({
          ...controllers,
          target,
          state: "clear",
          atMs: Math.min(...rows.map(({ atMs }) => atMs)),
        });
      } else {
        readings.push({ ...controllers, target, state: "unknown" });
      }
    }
  }
  return readings;
}

const liveSnooze = (entry: MonitorAlertEntry | undefined, nowMs: number) =>
  entry?.snoozedUntilMs != null && entry.snoozedUntilMs > nowMs ? entry.snoozedUntilMs : null;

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
    restored: previous?.restored ?? false,
    announcedAtMs: previous?.announcedAtMs ?? null,
    active: previous?.active ?? false,
    snoozedUntilMs: liveSnooze(previous, nowMs),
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
      restored: false,
      // The save may predate a recovery. Rearm on the first confirmed clear after restore.
      announcedAtMs:
        kept.restored || reading.atMs - clearSinceMs >= CLEAR_MS ? null : kept.announcedAtMs,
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

/** Turning a rule off forgets its problems. Rules that were not checked keep what they had. */
function nextEntries(
  readings: ReadonlyArray<Reading>,
  isChecked: (rule: MonitorAlertRule) => boolean,
  rules: MonitorAlertSettings,
  previous: MonitorAlertEntries,
  nowMs: number,
  lateCheck: boolean,
): MonitorAlertEntries {
  const entries = new Map<string, MonitorAlertEntry>();
  const rulesWithTargets = new Set(
    [...previous.values()].filter(({ target }) => target !== null).map(({ rule }) => rule),
  );
  for (const reading of readings) {
    if (!rules[reading.rule].enabled) continue;
    // The known disks or controllers below already say that they cannot be told.
    if (reading.target === null && rulesWithTargets.has(reading.rule)) continue;
    const id = problemId(reading);
    entries.set(id, nextEntry(reading, previous.get(id), nowMs, lateCheck));
  }
  for (const [id, entry] of previous) {
    if (entries.has(id) || !rules[entry.rule].enabled) continue;
    const { rule, machineId, target } = entry;
    const snoozedUntilMs = liveSnooze(entry, nowMs);
    if (!isChecked(rule)) entries.set(id, { ...entry, snoozedUntilMs });
    // A disk or controller that disappears has not been seen to recover.
    else if (target !== null || entry.announcedAtMs !== null || snoozedUntilMs !== null) {
      const missing: Reading = { rule, machineId, target, state: "unknown" };
      entries.set(id, nextEntry(missing, entry, nowMs, lateCheck));
    }
  }
  return entries;
}

/** Checks the rules about levels, on every result of the collector. */
export function evaluateMachineLevels(
  machine: MonitorAlertInputs["machine"],
  rules: MonitorAlertSettings,
  previous: MonitorAlertEntries,
  nowMs: number,
): MonitorAlertEntries {
  const latestAtMs = machine.latest?.sampledAtMs ?? nowMs;
  const before = machine.recent.findLast(({ sampledAtMs }) => sampledAtMs < latestAtMs);
  const afterGap = before === undefined || latestAtMs - before.sampledAtMs > SAMPLE_FRESH_MS;
  return nextEntries(
    levelReadings(machine, rules, nowMs),
    (rule) => LEVEL_RULES.has(rule),
    rules,
    previous,
    nowMs,
    afterGap,
  );
}

/** Checks the other rules, once a minute. */
export function evaluateMonitorAlerts(
  { machine, ci }: MonitorAlertInputs,
  rules: MonitorAlertSettings,
  previous: MonitorAlertEntries,
  previousCheckAtMs: number | null,
  nowMs: number,
): MonitorAlertEntries {
  const lateCheck = previousCheckAtMs !== null && nowMs - previousCheckAtMs > LATE_CHECK_MS;
  // A collector that went silent gives no result to check, so its levels are given up here.
  const silent = machine.latest === null || !isFresh(machine.latest.sampledAtMs, nowMs);
  const controllers =
    ci?.state === "ok" && ci.snapshot && snapshotStaleCause(ci.snapshot, nowMs) === null
      ? ci.snapshot.pools?.bair
      : null;
  const present =
    controllers && ci?.droppedControllerRows === 0 && controllers.items.length === controllers.total
      ? new Set(controllers.items.map(({ host }) => host))
      : null;
  const kept = [...previous].filter(
    ([, entry]) =>
      !entry.restored ||
      ((entry.machineId !== null || ci?.state !== "unconfigured") &&
        (entry.rule !== "controllerFailure" ||
          present === null ||
          (entry.target !== null && present.has(entry.target)))),
  );
  return nextEntries(
    [
      reachableReading(machine, rules, nowMs, lateCheck),
      ...ciReadings(ci, rules, nowMs),
      ...(silent ? levelReadings(machine, rules, nowMs) : []),
    ],
    (rule) => silent || !LEVEL_RULES.has(rule),
    rules,
    kept.length === previous.size ? previous : new Map(kept),
    nowMs,
    lateCheck,
  );
}

/** One fixed order, so that a different order alone does not change what clients see. */
const inOrder = (entries: MonitorAlertEntries) =>
  [...entries].toSorted(([left], [right]) => (left < right ? -1 : 1));

export function monitorAlertsState(
  entries: MonitorAlertEntries,
  checkedCi = true,
): MonitorAlertsState {
  const active: Array<MonitorAlertsState["active"][number]> = [];
  const cantTell: Array<MonitorAlertsState["cantTell"][number]> = [];
  for (const [id, entry] of inOrder(entries)) {
    if (!checkedCi && entry.restored && entry.machineId === null) continue;
    const { rule, machineId, target, value, announcedAtMs, snoozedUntilMs } = entry;
    const problem = { id, rule, machineId, target };
    if (entry.active && announcedAtMs !== null) {
      active.push({ ...problem, value, announcedAtMs, cantTell: entry.cantTell, snoozedUntilMs });
    }
    if (entry.cantTell) cantTell.push(problem);
  }
  return { active, cantTell };
}

export const savedMonitorAlerts = (entries: MonitorAlertEntries) =>
  inOrder(entries).flatMap(
    ([, { rule, machineId, target, announcedAtMs, active, snoozedUntilMs }]) =>
      announcedAtMs === null && snoozedUntilMs === null
        ? []
        : [{ rule, machineId, target, announcedAtMs, active, snoozedUntilMs }],
  );

export function restoreMonitorAlerts(
  saved: Readonly<ReturnType<typeof savedMonitorAlerts>>,
  localId: string,
  nowMs: number,
): MonitorAlertEntries {
  const entries = new Map<string, MonitorAlertEntry>();
  for (const alert of saved) {
    if (alert.machineId !== null && alert.machineId !== localId) continue;
    const announcedAtMs = alert.active ? alert.announcedAtMs : null;
    const snoozedUntilMs =
      alert.snoozedUntilMs !== null && alert.snoozedUntilMs > nowMs ? alert.snoozedUntilMs : null;
    if (announcedAtMs === null && snoozedUntilMs === null) continue;
    entries.set(problemId(alert), {
      ...alert,
      active: announcedAtMs !== null,
      announcedAtMs,
      snoozedUntilMs,
      restored: true,
      clearSinceMs: null,
      failingSinceMs: null,
      cantTell: true,
      value: null,
    });
  }
  return entries;
}
