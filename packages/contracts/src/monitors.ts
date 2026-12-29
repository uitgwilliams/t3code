import * as Schema from "effect/Schema";
import { ForwardCompatibleUnionArray } from "./baseSchemas.ts";
import { MonitorsCiState } from "./monitorsCi.ts";

const number = Schema.Finite;
const unknownNumber = Schema.NullOr(number);
const unknownString = Schema.NullOr(Schema.String);
const utilization = Schema.NullOr(number.check(Schema.isBetween({ minimum: 0, maximum: 1 })));

export const HostMonitorSample = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("sample"),
  sampledAtMs: number,
  intervalMs: number,
  os: Schema.Literals(["linux", "darwin", "other"]),
  arch: Schema.Literals(["x64", "arm64", "other"]),
  cpuModel: unknownString,
  uptimeSec: unknownNumber,
  loadAvg: Schema.NullOr(Schema.Tuple([number, number, number])),
  cpu: Schema.Struct({
    utilization,
    packageTempC: unknownNumber,
    clockMhz: unknownNumber,
    throttled: Schema.NullOr(Schema.Boolean),
    cores: Schema.Array(
      Schema.Struct({
        id: number,
        utilization,
        tempC: unknownNumber,
        clockMhz: unknownNumber,
      }),
    ),
  }),
  memory: Schema.Struct({
    totalBytes: number,
    usedBytes: number,
    availableBytes: number,
    cachedBytes: unknownNumber,
    freeBytes: unknownNumber,
    swapTotalBytes: unknownNumber,
    swapUsedBytes: unknownNumber,
  }),
  pressure: Schema.Struct({
    cpu: Schema.NullOr(Schema.Struct({ someAvg10: number, someAvg60: number })),
    memory: Schema.NullOr(Schema.Struct({ someAvg10: number, fullAvg10: number })),
    io: Schema.NullOr(Schema.Struct({ someAvg10: number, fullAvg10: number })),
    darwinMemoryLevel: unknownNumber,
  }),
  disks: Schema.Array(
    Schema.Struct({
      mount: Schema.String,
      device: unknownString,
      totalBytes: number,
      usedBytes: number,
      freeBytes: number,
      readBytesPerSec: unknownNumber,
      writeBytesPerSec: unknownNumber,
    }),
  ),
  network: Schema.NullOr(
    Schema.Struct({
      interface: Schema.String,
      rxBytesPerSec: unknownNumber,
      txBytesPerSec: unknownNumber,
      rxTotalBytes: number,
      txTotalBytes: number,
    }),
  ),
  processes: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        pid: number,
        name: Schema.String,
        user: unknownString,
        threads: unknownNumber,
        cpuPercent: unknownNumber,
        rssBytes: unknownNumber,
      }),
    ),
  ),
});
export type HostMonitorSample = typeof HostMonitorSample.Type;

const historyPoint = Schema.Struct({
  sampledAtMs: number,
  cpuUtilization: utilization,
  cpuTempC: unknownNumber,
  cpuClockMhz: unknownNumber,
  memoryUsedBytes: number,
  memoryTotalBytes: number,
  swapUsedBytes: unknownNumber,
  networkRxBytesPerSec: unknownNumber,
  networkTxBytesPerSec: unknownNumber,
  diskReadBytesPerSec: unknownNumber,
  diskWriteBytesPerSec: unknownNumber,
});
const monitorHistory = Schema.Struct({
  recent: Schema.Array(historyPoint),
  minute: Schema.Array(historyPoint),
});
export type MonitorHistory = typeof monitorHistory.Type;

function totalDiskRate(sample: HostMonitorSample, key: "readBytesPerSec" | "writeBytesPerSec") {
  if (sample.disks.length === 0) return null;
  let total = 0;
  for (const disk of sample.disks) {
    const rate = disk[key];
    if (rate === null) return null;
    total += rate;
  }
  return Number.isFinite(total) ? total : null;
}

export type MonitorHistoryPoint = MonitorHistory["recent"][number];

const minuteMs = 60_000;

export function monitorHistoryPoint(sample: HostMonitorSample): MonitorHistoryPoint {
  return {
    sampledAtMs: sample.sampledAtMs,
    cpuUtilization: sample.cpu.utilization,
    cpuTempC: sample.cpu.packageTempC,
    cpuClockMhz: sample.cpu.clockMhz,
    memoryUsedBytes: sample.memory.usedBytes,
    memoryTotalBytes: sample.memory.totalBytes,
    swapUsedBytes: sample.memory.swapUsedBytes,
    networkRxBytesPerSec: sample.network?.rxBytesPerSec ?? null,
    networkTxBytesPerSec: sample.network?.txBytesPerSec ?? null,
    diskReadBytesPerSec: totalDiskRate(sample, "readBytesPerSec"),
    diskWriteBytesPerSec: totalDiskRate(sample, "writeBytesPerSec"),
  };
}

export function appendMonitorRecentPoint(
  recent: MonitorHistory["recent"],
  point: MonitorHistoryPoint,
): MonitorHistory["recent"] {
  const time = point.sampledAtMs;
  if (recent.at(-1)?.sampledAtMs === time) return recent;
  return [
    ...recent
      .filter(({ sampledAtMs }) => sampledAtMs > time - 15 * minuteMs && sampledAtMs < time)
      .slice(-449),
    point,
  ];
}

export function appendMonitorHistoryPoint(
  history: MonitorHistory,
  point: MonitorHistoryPoint,
): MonitorHistory {
  const time = point.sampledAtMs;
  if (history.recent.at(-1)?.sampledAtMs === time) return history;
  const bucket = Math.floor(time / minuteMs);
  return {
    recent: appendMonitorRecentPoint(history.recent, point),
    minute: [
      ...history.minute.filter(({ sampledAtMs }) => {
        const previousBucket = Math.floor(sampledAtMs / minuteMs);
        return previousBucket > bucket - 60 && previousBucket < bucket;
      }),
      point,
    ],
  };
}

export function appendMonitorHistory(
  history: MonitorHistory,
  sample: HostMonitorSample,
): MonitorHistory {
  if (history.recent.at(-1)?.sampledAtMs === sample.sampledAtMs) return history;
  return appendMonitorHistoryPoint(history, monitorHistoryPoint(sample));
}

const monitorMachine = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  status: Schema.Literals(["starting", "live", "stale", "unavailable"]),
  reason: Schema.NullOr(
    Schema.Literals([
      "binary-unavailable",
      "spawn-failed",
      "collector-exited",
      "invalid-sample",
      "unsupported-version",
      "sample-timeout",
    ]),
  ),
  ageMs: unknownNumber,
  latest: Schema.NullOr(HostMonitorSample),
});
export type MonitorMachine = typeof monitorMachine.Type;

const monitorsSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  machines: Schema.Array(Schema.Struct({ ...monitorMachine.fields, history: monitorHistory })),
});
export type MonitorsSnapshot = typeof monitorsSnapshot.Type;

export interface MonitorsFeedState {
  readonly type: "snapshot";
  readonly machines: MonitorsSnapshot["machines"];
  readonly ci: MonitorsCiState | null;
}

export const MonitorsFeedEvent = Schema.Union([
  monitorsSnapshot,
  Schema.Struct({ type: Schema.Literal("update"), machines: Schema.Array(monitorMachine) }),
  Schema.Struct({ type: Schema.Literal("ci"), ci: MonitorsCiState }),
]);
export type MonitorsFeedEvent = typeof MonitorsFeedEvent.Type;

export const MonitorAlertRule = Schema.Literals([
  "jobWaiting",
  "machineUnreachable",
  "controllerFailure",
  "diskSpace",
  "temperature",
  "memoryPressure",
  "cpuPressure",
]);
export type MonitorAlertRule = typeof MonitorAlertRule.Type;

const monitorAlertProblem = {
  /** The same problem keeps its id across checks. */
  id: Schema.String,
  rule: MonitorAlertRule,
  /** Null for CI problems, which belong to no monitored machine. */
  machineId: unknownString,
  /** The disk's mount point or the CI controller's name. */
  target: unknownString,
};
const activeMonitorAlert = Schema.Struct({
  ...monitorAlertProblem,
  /** In the rule's own unit: minutes, percent or degrees Celsius. */
  value: unknownNumber,
  /** Notify once per id and time; a problem that comes and goes keeps its time. */
  announcedAtMs: number,
  /** The latest reading is missing, so this is the last known state. */
  cantTell: Schema.Boolean,
  snoozedUntilMs: unknownNumber,
});
export const MonitorAlertsState = Schema.Struct({
  active: ForwardCompatibleUnionArray([activeMonitorAlert], "rule"),
  /** Problems an enabled rule cannot check now. */
  cantTell: ForwardCompatibleUnionArray([Schema.Struct(monitorAlertProblem)], "rule"),
});
export type MonitorAlertsState = typeof MonitorAlertsState.Type;

export const MonitorAlertInput = Schema.Struct({ id: Schema.String });
export type MonitorAlertInput = typeof MonitorAlertInput.Type;
