import { useGT } from "gt-react";
import { Table2Icon } from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { ciTimestampIso, type CiHistoryChart } from "./ciTab.logic";

const AXIS = "absolute end-0 text-3xs text-muted-foreground tabular-nums";
const SLOT = "flex h-full min-w-0 flex-1 px-px";
const GAP_HATCH =
  "repeating-linear-gradient(-45deg, color-mix(in srgb, var(--muted-foreground) 24%, transparent) 0 2px, transparent 2px 5px)";
const PARTIAL = "border-t border-dashed border-muted-foreground/50 bg-muted/60 opacity-70";
const PARTIAL_SWATCH = "border border-dashed border-muted-foreground/70 bg-muted/60";
const BAR = "block w-full min-h-0.5";
const TH = "py-1.5 ps-2 text-end font-medium";
const TD = "py-1 ps-2 text-end";

export function MonitorCiChart({
  chart,
  muted,
  live,
  nowMs,
}: {
  chart: CiHistoryChart | null;
  muted: boolean;
  live: boolean;
  nowMs: number;
}) {
  const gt = useGT();
  const fmt = useClientSettings((s) => s.timestampFormat);
  const [table, setTable] = useState(false);
  const waiting = gt({ context: "CI job state" })`Waiting`;
  const otherLabel = gt({ context: "grouped CI machines" })`Other`;
  const noReading = gt`No reading`;
  const atTime = (ms: number) =>
    formatShortTimestamp(ciTimestampIso(ms) ?? "", fmt) || gt`Not available`;
  const rightIsNow =
    chart !== null &&
    live &&
    nowMs - chart.lastPointAtMs <= 120_000 &&
    ciTimestampIso(chart.lastPointAtMs) !== null;
  const endsEarly =
    chart !== null &&
    !rightIsNow &&
    Math.floor(chart.lastPointAtMs / 60_000) < Math.floor(chart.endMs / 60_000);
  const pct = (n: number, max: number) => `${(n / max) * 100}%`;
  const legendItem = (key: string, swatch: string, label: string, style?: CSSProperties) => (
    <li key={key} className="inline-flex items-center gap-1.5">
      <span aria-hidden className={cn("inline-block size-2 rounded-xs", swatch)} style={style} />
      <span>{label}</span>
    </li>
  );
  const bars = (
    max: number,
    h: string,
    slotCls: string,
    label: string,
    cell: (s: CiHistoryChart["slots"][number]) => ReactNode,
  ) => (
    <div className="relative pe-7">
      <div
        role="img"
        aria-label={label}
        className={cn("relative flex items-end border-b border-input", h)}
      >
        {chart?.slots.map((s) => (
          <div
            key={s.atMs}
            data-gap={s.gap ? "true" : undefined}
            data-partial={s.partial ? "true" : undefined}
            className={cn(SLOT, slotCls, s.partial && PARTIAL)}
            style={s.gap ? { backgroundImage: GAP_HATCH } : undefined}
          >
            {!s.gap && cell(s)}
          </div>
        ))}
      </div>
      <span aria-hidden className={cn(AXIS, "top-0")}>
        {max}
      </span>
      <span aria-hidden className={cn(AXIS, "bottom-0")}>
        0
      </span>
    </div>
  );

  return (
    <section className="min-w-0 rounded-xl border bg-card p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{gt`Running jobs`}</h3>
        {chart && (
          <Button
            variant="ghost"
            size="xs"
            aria-pressed={table}
            onClick={() => setTable((v) => !v)}
          >
            <Table2Icon aria-hidden />
            {table ? gt`Show chart` : gt`Show table`}
          </Button>
        )}
      </div>
      {chart === null ? (
        <p className="text-xs text-muted-foreground">{gt`Not available`}</p>
      ) : table ? (
        <div className="max-h-64 overflow-auto">
          <table
            aria-label={gt`CI jobs over the last 60 minutes`}
            className="w-full text-xs tabular-nums"
          >
            <thead>
              <tr className="border-b text-muted-foreground">
                <th scope="col" className="py-1.5 pe-2 text-start font-medium">{gt`Time`}</th>
                {chart.tableSeries.map((name) => (
                  <th key={name} scope="col" className={TH}>
                    {name}
                  </th>
                ))}
                <th scope="col" className={TH}>
                  {waiting}
                </th>
              </tr>
            </thead>
            <tbody>
              {chart.slots.map((s) => (
                <tr
                  key={s.atMs}
                  data-gap={s.gap ? "true" : undefined}
                  data-partial={s.partial ? "true" : undefined}
                  className={cn("border-t", s.gap && "text-muted-foreground")}
                >
                  <td className="py-1 pe-2 whitespace-nowrap">
                    {s.partial ? gt`${{ time: atTime(s.atMs) }} (partial)` : atTime(s.atMs)}
                  </td>
                  {s.gap ? (
                    <td colSpan={chart.tableSeries.length + 1} className={TD}>
                      {noReading}
                    </td>
                  ) : (
                    <>
                      {chart.tableSeries.map((name) => (
                        <td key={name} className={TD}>
                          {s.bySeries.get(name) ?? "-"}
                        </td>
                      ))}
                      <td className={TD}>
                        {s.partial && s.waiting !== null
                          ? gt`At least ${{ count: s.waiting }}`
                          : s.waiting}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={cn(muted && "opacity-50")}>
          {bars(
            chart.maxRunning,
            "h-20",
            "flex-col-reverse gap-px",
            gt`Running jobs over the last 60 minutes, peak ${{ peak: chart.peakRunning }}`,
            (s) =>
              chart.chartSeries.map(({ name, colorClass, isOther }) => {
                const n = isOther
                  ? chart.otherNames.reduce((sum, k) => sum + (s.bySeries.get(k) ?? 0), 0)
                  : (s.bySeries.get(name!) ?? 0);
                return n > 0 ? (
                  <span
                    key={isOther ? "other" : `s:${name}`}
                    className={cn(BAR, "last:rounded-t-xs", colorClass)}
                    style={{ height: pct(n, chart.maxRunning) }}
                  />
                ) : null;
              }),
          )}
          <div className="mt-1 flex justify-between pe-7 text-3xs text-muted-foreground tabular-nums">
            <span>{rightIsNow ? gt`60 min ago` : atTime(chart.startMs)}</span>
            {rightIsNow ? <span>{gt`30 min`}</span> : null}
            <span>{rightIsNow ? gt`Now` : atTime(chart.endMs)}</span>
          </div>
          {endsEarly && (
            <p className="mt-1 pe-7 text-end text-2xs text-muted-foreground tabular-nums">
              {gt`Last reading ${{ time: atTime(chart.lastPointAtMs) }}`}
            </p>
          )}
          <p className="mt-3 mb-1 text-2xs text-muted-foreground">{waiting}</p>
          {bars(
            chart.maxWaiting,
            "h-10",
            "items-end",
            gt`Waiting jobs over the last 60 minutes`,
            (s) =>
              s.waiting && s.waiting > 0 ? (
                <span
                  className={cn(BAR, "rounded-t-xs bg-muted-foreground/70")}
                  style={{ height: pct(s.waiting, chart.maxWaiting) }}
                />
              ) : null,
          )}
          <ul
            aria-label={gt`Chart legend`}
            className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted-foreground"
          >
            {chart.chartSeries.map(({ name, colorClass, isOther }) =>
              legendItem(isOther ? "other" : `s:${name}`, colorClass, isOther ? otherLabel : name!),
            )}
            {chart.slots.some((s) => s.partial) &&
              legendItem("partial", PARTIAL_SWATCH, gt`Partial minute`)}
            {chart.slots.some((s) => s.gap) &&
              legendItem("gap", "border border-muted-foreground/40", noReading, {
                backgroundImage: GAP_HATCH,
              })}
          </ul>
        </div>
      )}
    </section>
  );
}
