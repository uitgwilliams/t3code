import type { MonitorsCiSnapshot, MonitorsCiSourcedNumber } from "@t3tools/contracts/monitorsCi";
import { useGT, useMessages } from "gt-react";
import { memo, type ReactNode } from "react";
import { formatElapsedSeconds, formatExactSeconds } from "../../lib/formatElapsed";
import { cn } from "../../lib/utils";
import { ciAge, ciOverflowReason, ciReportsOverflow } from "./ciTab.logic";
import { useMonitorNowSecond } from "./monitors.logic";

const CARD = "min-w-0 rounded-xl border bg-card p-3 text-xs";
const DIM = "text-muted-foreground";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className={CARD}>
      <h3 className="mb-1 text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Value({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3">
      <dt className={DIM}>{label}</dt>
      <dd className="ms-auto min-w-0 text-end tabular-nums wrap-anywhere">{children}</dd>
    </div>
  );
}

export const CiOverflow = memo(function CiOverflow({
  pools,
}: {
  pools: MonitorsCiSnapshot["pools"];
}) {
  const gt = useGT();
  const m = useMessages();
  const bair = pools?.bair ?? null;
  const rows = bair?.items.filter(ciReportsOverflow) ?? [];
  const notReported = <span className={DIM}>{gt`Not reported`}</span>;
  const sourced = (limit: MonitorsCiSourcedNumber | null, format: (value: number) => string) =>
    limit === null ? (
      notReported
    ) : (
      <>
        {format(limit.value)}
        {limit.source === "installed_config" && <span className={DIM}> {gt`(configured)`}</span>}
      </>
    );
  const separate = (row: (typeof rows)[number]) => {
    if (row.g3OverflowReason !== null) {
      const words = ciOverflowReason(row.g3OverflowReason);
      return words ? m(words) : row.g3OverflowReason;
    }
    if (row.g3OverflowEligible !== null)
      return row.g3OverflowEligible ? gt`Eligible` : gt`Not eligible`;
    if (row.g3OverflowConfigured !== null)
      return row.g3OverflowConfigured ? gt`Switched on` : gt`Switched off`;
    return notReported;
  };
  return (
    <Section title={gt`Overflow`}>
      {!bair ? (
        <p className={DIM}>{gt`Not available`}</p>
      ) : rows.length === 0 ? (
        <p className={DIM}>{gt`Not reported`}</p>
      ) : (
        <ul>
          {rows.map((row, index) => (
            <li key={`${row.host}:${row.unit ?? index}`} className="border-t py-2">
              <h4 className="font-medium wrap-anywhere">{row.host}</h4>
              <dl className="mt-1 grid gap-0.5">
                <Value label={gt`Mode`}>{row.overflowMode ?? notReported}</Value>
                <Value label={gt`Starts after a wait of`}>
                  {sourced(row.effectiveLimits.overflowAfterSec, (s) => formatExactSeconds(s, m))}
                </Value>
                <Value label={gt`Overflow job limit`}>
                  {sourced(row.effectiveLimits.overflowMaxParallel, String)}
                </Value>
                <Value label={gt`Overflow jobs running`}>
                  {row.overflowActiveJobs ?? notReported}
                </Value>
                <Value label={gt`Separately switched repository`}>{separate(row)}</Value>
              </dl>
            </li>
          ))}
        </ul>
      )}
      {bair && bair.total > bair.items.length && (
        <p
          className={DIM}
        >{gt`Showing ${{ shown: bair.items.length }} of ${{ total: bair.total }}`}</p>
      )}
    </Section>
  );
});

export const CiVmMemory = memo(function CiVmMemory() {
  const gt = useGT();
  return (
    <Section title={gt`VM memory`}>
      <p className={DIM}>{gt`Not available`}</p>
    </Section>
  );
});

// The only part of a controller row that redraws with the clock.
function CiAgeText({ atMs, asOfMs }: { atMs: number | null; asOfMs: number | null }) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useMonitorNowSecond();
  const age = ciAge(atMs, asOfMs ?? nowMs);
  if (age.kind === "missing") return <span className={DIM}>{gt`Not reported`}</span>;
  if (age.kind === "ahead") return <span className={DIM}>{gt`Time is ahead of the clock`}</span>;
  return gt`${{ age: formatElapsedSeconds(age.sec, m) }} ago`;
}

export const CiControllers = memo(function CiControllers({
  pools,
  asOfMs,
}: {
  pools: MonitorsCiSnapshot["pools"];
  /** Null while the feed is live; otherwise the time ages stop at. */
  asOfMs: number | null;
}) {
  const gt = useGT();
  const bair = pools?.bair ?? null;
  return (
    <Section title={gt`Controllers`}>
      {asOfMs !== null && <p className={DIM}>{gt`Ages are as of the last snapshot.`}</p>}
      {!bair ? (
        <p className={DIM}>{gt`Not available`}</p>
      ) : bair.total === 0 ? (
        <p className={DIM}>{gt`No controllers.`}</p>
      ) : (
        <ul>
          {bair.items.map((row, index) => (
            <li
              key={`${row.host}:${row.unit ?? index}`}
              data-controller={row.host}
              className="border-t py-2"
            >
              <div className="flex flex-wrap justify-between gap-x-3">
                <h4 className="min-w-0 font-medium wrap-anywhere">{row.host}</h4>
                <span className={cn("ms-auto min-w-0 wrap-anywhere", DIM)}>
                  {row.state === null
                    ? gt`Not reported`
                    : row.lastSuccessfulPollAtMs === null
                      ? gt`Unconfirmed report: ${{ state: row.state }}`
                      : row.state}
                </span>
              </div>
              <dl className="mt-1 grid gap-0.5">
                <Value label={gt`Last successful poll`}>
                  <CiAgeText atMs={row.lastSuccessfulPollAtMs} asOfMs={asOfMs} />
                </Value>
                <Value label={gt`Measured`}>
                  <CiAgeText atMs={row.measuredAtMs} asOfMs={asOfMs} />
                </Value>
              </dl>
            </li>
          ))}
        </ul>
      )}
      {bair && bair.total > bair.items.length && (
        <p
          className={DIM}
        >{gt`Showing ${{ shown: bair.items.length }} of ${{ total: bair.total }}`}</p>
      )}
    </Section>
  );
});
