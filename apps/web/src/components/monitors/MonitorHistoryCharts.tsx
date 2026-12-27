import type { MonitorHistory } from "@t3tools/contracts/monitors";
import { useGT } from "gt-react";
import { useState } from "react";
import { formatBytes, formatFixed } from "../../lib/formatBytes";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  historyMinutes,
  historyPath,
  historyWindow,
  type HistoryRange,
} from "./machineDetail.logic";
import { useMonitorNowSecond } from "./monitors.logic";

const percent = (value: number) => `${formatFixed(value * 100, 0)}%`;
const degrees = (value: number) => `${formatFixed(value, 0)} °C`;
const bytesPerSecond = (value: number) => `${formatBytes(value)}/s`;
const ranges = ["recent", "minute"] as const;
type Point = MonitorHistory["recent"][number];

export function MonitorHistoryCharts({
  history,
  latestAt,
}: {
  history: MonitorHistory;
  latestAt: number;
}) {
  const gt = useGT();
  const [range, setRange] = useState<HistoryRange>("recent");
  const now = Math.max(useMonitorNowSecond(), latestAt);
  const { start, points } = historyWindow(history, range, now);
  const series = [
    { label: gt`CPU`, read: (p: Point) => p.cpuUtilization, format: percent, ceiling: 1 },
    {
      label: gt`Memory`,
      read: (p: Point) => p.memoryUsedBytes,
      format: formatBytes,
      ceiling: Math.max(1, ...points.map((p) => p.memoryTotalBytes)),
    },
    { label: gt`Temperature`, read: (p: Point) => p.cpuTempC, format: degrees, ceiling: 1 },
    {
      label: gt`Disk reads`,
      read: (p: Point) => p.diskReadBytesPerSec,
      format: bytesPerSecond,
      ceiling: 1,
    },
    {
      label: gt`Disk writes`,
      read: (p: Point) => p.diskWriteBytesPerSec,
      format: bytesPerSecond,
      ceiling: 1,
    },
    {
      label: gt`Download`,
      read: (p: Point) => p.networkRxBytesPerSec,
      format: bytesPerSecond,
      ceiling: 1,
    },
    {
      label: gt`Upload`,
      read: (p: Point) => p.networkTxBytesPerSec,
      format: bytesPerSecond,
      ceiling: 1,
    },
  ];

  return (
    <section className="min-w-0 rounded-xl border bg-card p-3">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{gt`History`}</h3>
        <ToggleGroup
          value={[range]}
          onValueChange={([next]) => {
            if (next === "recent" || next === "minute") setRange(next);
          }}
          aria-label={gt`History range`}
        >
          {ranges.map((key) => (
            <ToggleGroupItem
              key={key}
              value={key}
            >{gt`${{ minutes: historyMinutes[key] }} min`}</ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 @[820px]:grid-cols-3">
        {series.map(({ label, read, format, ceiling }) => {
          const values = points.map(read).filter((value) => value !== null);
          const min = Math.min(0, ...values);
          const max = Math.max(ceiling, ...values);
          const path = historyPath(points, range, start, read, min, max);
          return (
            <figure key={label} className="min-w-0 rounded-md border p-2 text-xs">
              <figcaption className="font-medium">{label}</figcaption>
              <div className="relative mt-1 flex h-12 items-center justify-center">
                {path ? (
                  <svg
                    role="img"
                    aria-label={gt`${{ label }} over the last ${{ minutes: historyMinutes[range] }} minutes`}
                    className="size-full text-primary"
                    viewBox="0 0 1000 52"
                    preserveAspectRatio="none"
                  >
                    <path
                      d="M0 4H1000M0 26H1000M0 48H1000"
                      fill="none"
                      className="stroke-border"
                      vectorEffect="non-scaling-stroke"
                    />
                    <path
                      d={path}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.5}
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  </svg>
                ) : (
                  <span className="text-muted-foreground">{gt`Not available`}</span>
                )}
              </div>
              <div className="flex min-h-4 justify-between gap-1 text-2xs text-muted-foreground tabular-nums">
                {path && (
                  <>
                    <span>{format(min)}</span>
                    <span>{format(max)}</span>
                  </>
                )}
              </div>
            </figure>
          );
        })}
      </div>
    </section>
  );
}
