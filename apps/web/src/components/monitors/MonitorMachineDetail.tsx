import type { HostMonitorSample, MonitorsSnapshot } from "@t3tools/contracts/monitors";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { formatBytes, formatFixed } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  darwinMemoryPressure,
  formatReading,
  monitorMemoryExtras,
  useMonitorUptime,
} from "./machineDetail.logic";
import { MonitorHistoryCharts } from "./MonitorHistoryCharts";
import { MonitorProcesses } from "./MonitorProcesses";

const percent = (value: number) => `${formatFixed(value, 0)}%`;
const utilization = (value: number) => percent(value * 100);
const temperature = (value: number) => `${formatFixed(value, 0)} °C`;
const clock = (value: number) => `${formatFixed(value / 1000, 2)} GHz`;
const rate = (value: number) => `${formatBytes(value)}/s`;

function Readings({ rows }: { rows: readonly (readonly [string, string | null])[] }) {
  const gt = useGT();
  return (
    <dl className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-1.5 text-xs tabular-nums">
      {rows.map(([label, value]) => (
        <div key={label} className="col-span-2 grid grid-cols-subgrid">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className={cn("text-end", value === null && "text-muted-foreground")}>
            {value ?? gt`Not available`}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ReadingSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-xl border bg-card p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function CoreReadings({ cores }: { cores: HostMonitorSample["cpu"]["cores"] }) {
  const gt = useGT();
  const [metric, setMetric] = useState("use");
  const columns = [
    {
      key: "use",
      label: gt`Utilization`,
      read: (core: (typeof cores)[number]) => formatReading(core.utilization, utilization),
    },
    {
      key: "temp",
      label: gt`Temperature`,
      read: (core: (typeof cores)[number]) => formatReading(core.tempC, temperature),
    },
    {
      key: "clock",
      label: gt`Clock speed`,
      read: (core: (typeof cores)[number]) => formatReading(core.clockMhz, clock),
    },
  ];
  return (
    <ReadingSection
      title={gt`Logical cores`}
      action={
        cores.length > 0 && (
          <div className="@[820px]:hidden">
            <ToggleGroup
              value={[metric]}
              onValueChange={([next]) => {
                if (next) setMetric(next);
              }}
              aria-label={gt`Core reading`}
            >
              {columns.map(({ key, label }) => (
                <ToggleGroupItem key={key} value={key}>
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        )
      }
    >
      {cores.length === 0 ? (
        <p className="text-xs text-muted-foreground">{gt`Not available`}</p>
      ) : (
        <dl className="grid grid-cols-2 gap-1.5 @[380px]:grid-cols-3 @[820px]:grid-cols-4">
          {cores.map((core) => (
            <div
              key={core.id}
              className="min-w-0 rounded-md border bg-muted/30 px-2 py-1.5 text-xs"
            >
              <dt className="font-medium">{gt`Core ${{ id: core.id }}`}</dt>
              {columns.map(({ key, label, read }) => {
                const value = read(core);
                return (
                  <dd
                    key={key}
                    className={cn(
                      "truncate tabular-nums",
                      key !== metric && "hidden @[820px]:block",
                      value === null && "text-muted-foreground",
                    )}
                  >
                    <span className="sr-only">{label} </span>
                    {value ?? gt`Not available`}
                  </dd>
                );
              })}
            </div>
          ))}
        </dl>
      )}
    </ReadingSection>
  );
}

export function MonitorMachineDetail({
  machine,
  header,
  stale,
}: {
  machine: MonitorsSnapshot["machines"][number];
  header: ReactNode;
  stale: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const sample = machine.latest;
  const uptime = useMonitorUptime(sample?.uptimeSec);
  const memory = sample === null ? null : monitorMemoryExtras(sample.memory);
  const pressure =
    sample === null
      ? undefined
      : darwinMemoryPressure(sample.os, sample.pressure.darwinMemoryLevel);
  const network = sample?.network;
  return (
    <article className="grid gap-3">
      <header className="rounded-xl border bg-card p-3">{header}</header>
      {sample && (
        <div
          className={cn(
            "grid min-w-0 gap-3 @[820px]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]",
            stale && "text-muted-foreground",
          )}
        >
          <div className="grid min-w-0 content-start gap-3">
            <MonitorHistoryCharts history={machine.history} latestAt={sample.sampledAtMs} />
            <CoreReadings cores={sample.cpu.cores} />
          </div>
          <div className="grid min-w-0 content-start gap-3">
            <ReadingSection title={gt`Memory`}>
              <Readings
                rows={[
                  [gt`Used`, formatBytes(sample.memory.usedBytes)],
                  [gt`Available`, formatBytes(sample.memory.availableBytes)],
                  [gt`Total`, formatBytes(sample.memory.totalBytes)],
                  [gt`Cached`, memory?.cached ?? null],
                  [
                    gt`Swap used`,
                    memory?.swap
                      ? gt`${{ used: memory.swap.used }} of ${{ total: memory.swap.total }}`
                      : null,
                  ],
                ]}
              />
            </ReadingSection>
            <ReadingSection title={gt`Disks`}>
              {sample.disks.length === 0 && (
                <p className="text-xs text-muted-foreground">{gt`Not available`}</p>
              )}
              <div className="grid gap-2 divide-y">
                {sample.disks.map((disk) => (
                  <div key={disk.mount} className="pb-2 last:pb-0">
                    <h4 className="mb-1 wrap-anywhere text-xs font-medium">{disk.mount}</h4>
                    <Readings
                      rows={[
                        [gt`Used`, formatBytes(disk.usedBytes)],
                        [gt`Free`, formatBytes(disk.freeBytes)],
                        [gt`Total`, formatBytes(disk.totalBytes)],
                        [gt`Read rate`, formatReading(disk.readBytesPerSec, rate)],
                        [gt`Write rate`, formatReading(disk.writeBytesPerSec, rate)],
                      ]}
                    />
                  </div>
                ))}
              </div>
            </ReadingSection>
            <ReadingSection title={gt`Network`}>
              {network ? (
                <Readings
                  rows={[
                    [gt`Network interface`, network.interface],
                    [gt`Download`, formatReading(network.rxBytesPerSec, rate)],
                    [gt`Upload`, formatReading(network.txBytesPerSec, rate)],
                    [gt`Received`, formatBytes(network.rxTotalBytes)],
                    [gt`Sent`, formatBytes(network.txTotalBytes)],
                  ]}
                />
              ) : (
                <p className="text-xs text-muted-foreground">{gt`Not available`}</p>
              )}
            </ReadingSection>
            <ReadingSection title={gt`Health`}>
              <Readings
                rows={[
                  [gt`CPU`, formatReading(sample.cpu.utilization, utilization)],
                  [gt`Uptime`, uptime],
                  [gt`Clock speed`, formatReading(sample.cpu.clockMhz, clock)],
                  [gt`Temperature`, formatReading(sample.cpu.packageTempC, temperature)],
                  [
                    gt`Load (1 / 5 / 15 min)`,
                    sample.loadAvg?.map((value) => formatFixed(value, 2)).join(" / ") ?? null,
                  ],
                  [gt`CPU pressure`, formatReading(sample.pressure.cpu?.someAvg10, percent)],
                  [gt`Memory pressure`, formatReading(sample.pressure.memory?.someAvg10, percent)],
                  [gt`Disk pressure`, formatReading(sample.pressure.io?.someAvg10, percent)],
                  ...(pressure === undefined
                    ? []
                    : [
                        [
                          gt`Memory pressure level`,
                          pressure === null ? null : m(pressure),
                        ] as const,
                      ]),
                  [
                    gt`Thermal throttling`,
                    formatReading(sample.cpu.throttled, (value) => (value ? gt`Yes` : gt`No`)),
                  ],
                ]}
              />
            </ReadingSection>
          </div>
          <div className="min-w-0 @[820px]:col-span-2">
            <MonitorProcesses processes={sample.processes} />
          </div>
        </div>
      )}
    </article>
  );
}
