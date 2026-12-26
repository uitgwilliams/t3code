import type { HostMonitorSample, MonitorHistory } from "@t3tools/contracts/monitors";
import { msg, useGT } from "gt-react";
import { formatBytes } from "../../lib/formatBytes";

export const historyMinutes = { recent: 15, minute: 60 } as const;
export type HistoryRange = keyof typeof historyMinutes;
type HistoryPoint = MonitorHistory[HistoryRange][number];

export function joinsHistory(range: HistoryRange, elapsedMs: number) {
  return elapsedMs > 0 && elapsedMs <= (range === "recent" ? 45_000 : 100_000);
}

export function historyWindow(history: MonitorHistory, range: HistoryRange, now: number) {
  const start = now - historyMinutes[range] * 60_000;
  return { start, points: history[range].filter((point) => point.sampledAtMs >= start) };
}

export function historyPath(
  points: readonly HistoryPoint[],
  range: HistoryRange,
  start: number,
  read: (point: HistoryPoint) => number | null,
  min: number,
  max: number,
) {
  let previous: number | null = null;
  let path = "";
  for (const point of points) {
    const value = read(point);
    if (value === null) {
      previous = null;
      continue;
    }
    const x = (1000 * (point.sampledAtMs - start)) / (historyMinutes[range] * 60_000);
    const y = 48 - (44 * (value - min)) / (max - min);
    const coordinate = `${x.toFixed(1)} ${y.toFixed(1)}`;
    path +=
      previous !== null && joinsHistory(range, point.sampledAtMs - previous)
        ? `L${coordinate}`
        : `M${coordinate}L${coordinate}`;
    previous = point.sampledAtMs;
  }
  return path;
}

type Process = NonNullable<HostMonitorSample["processes"]>[number];
export type ProcessSort = { key: keyof Process; descending: boolean };
export const defaultProcessSort: ProcessSort = { key: "cpuPercent", descending: true };

export function changeProcessSort(sort: ProcessSort, key: ProcessSort["key"]): ProcessSort {
  return {
    key,
    descending: sort.key === key ? !sort.descending : key === "cpuPercent" || key === "rssBytes",
  };
}

export function sortProcesses(
  rows: readonly Process[],
  { key, descending }: ProcessSort,
  collator: Intl.Collator,
) {
  return rows.toSorted((left, right) => {
    const a = left[key];
    const b = right[key];
    if (a == null || b == null)
      return Number(a == null) - Number(b == null) || left.pid - right.pid;
    const order =
      typeof a === "number" && typeof b === "number"
        ? a - b
        : collator.compare(String(a), String(b));
    return (descending ? -order : order) || left.pid - right.pid;
  });
}

export function formatReading<T>(value: T | null | undefined, format: (value: T) => string) {
  return value == null ? null : format(value);
}

export function useMonitorUptime(seconds: number | null | undefined) {
  const gt = useGT();
  return seconds == null
    ? null
    : gt`${{ hours: Math.floor(seconds / 3600) }} h ${{ minutes: Math.floor(seconds / 60) % 60 }} min`;
}

export function monitorMemoryExtras(
  memory: Pick<HostMonitorSample["memory"], "cachedBytes" | "swapUsedBytes" | "swapTotalBytes">,
) {
  const { cachedBytes, swapUsedBytes, swapTotalBytes } = memory;
  return {
    cached: formatReading(cachedBytes, formatBytes),
    swap:
      swapUsedBytes === null || swapTotalBytes === null
        ? null
        : { used: formatBytes(swapUsedBytes), total: formatBytes(swapTotalBytes) },
  };
}

export function darwinMemoryPressure(os: HostMonitorSample["os"], level: number | null) {
  if (os !== "darwin") return undefined;
  switch (level) {
    case 1:
      return msg("Normal");
    case 2:
      return msg("Warning");
    case 4:
      return msg("Critical");
    default:
      return null;
  }
}
