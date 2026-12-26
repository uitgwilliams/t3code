import type { MonitorsCiBairHost, MonitorsCiSnapshot } from "@t3tools/contracts/monitorsCi";
import { part, plural, useGT, useMessages } from "gt-react";
import { memo } from "react";
import { useOpenLink } from "../../browser/useOpenLink";
import { formatElapsedSeconds } from "../../lib/formatElapsed";
import { cn } from "../../lib/utils";
import { InlineButton } from "../ui/button";
import {
  buildCiHistoryChart,
  ciHoldSentence,
  ciJobBarColor,
  ciJobUrl,
  ciSlotReportNote,
  ciSlotSegments,
  resolveCiHostSlots,
  summarizeCiSlots,
} from "./ciTab.logic";

const DIM = "text-muted-foreground";
const SEGMENT = "h-2 min-w-0 rounded-xs";
const SLOT_LOOK = {
  used: null,
  ready: "border border-foreground/70",
  held: "border border-muted-foreground",
  unreported: "border border-dashed border-muted-foreground/70",
} as const;
const HATCH = (share: number) =>
  `repeating-linear-gradient(135deg, color-mix(in srgb, var(--muted-foreground) ${share}%, transparent) 0 1.5px, transparent 1.5px 4px)`;
const SLOT_HATCH = { used: null, ready: null, held: HATCH(100), unreported: HATCH(35) } as const;

// Memoized, so the tab's one-second tick redraws neither these figures nor the runners.
export const CiFreeSlots = memo(function CiFreeSlots({
  pools,
  live,
}: {
  pools: MonitorsCiSnapshot["pools"];
  live: boolean;
}) {
  const gt = useGT();
  const slots = summarizeCiSlots(pools, live);
  const free = slots ? slots.ready + slots.held + slots.unreported : null;
  return (
    <>
      <div className="mt-1 text-xl font-semibold tabular-nums">
        {free === null ? (
          <span className={cn("text-sm font-normal", DIM)}>{gt`Not available`}</span>
        ) : slots?.capped ? (
          <span className="text-base">{gt`At least ${{ count: free }}`}</span>
        ) : (
          free
        )}
      </div>
      {slots && <CiSlotBreakdown slots={slots} />}
    </>
  );
});

export function CiSlotBreakdown({
  slots,
}: {
  slots: NonNullable<ReturnType<typeof summarizeCiSlots>>;
}) {
  const gt = useGT();
  return (
    <>
      <div className={cn("text-2xs tabular-nums", DIM)}>
        {slots.atLeast
          ? gt`${{ ready: slots.ready }} ready, at least ${{ held: slots.held }} not taking jobs, ${{ unreported: slots.unreported }} reason not reported`
          : gt`${{ ready: slots.ready }} ready, ${{ held: slots.held }} not taking jobs, ${{ unreported: slots.unreported }} reason not reported`}
      </div>
      {slots.uncounted > 0 && (
        <div className={cn("text-2xs tabular-nums", DIM)}>
          {gt`${plural({ count: slots.uncounted }, { one: part`${{ count: slots.uncounted }} machine not counted`, other: part`${{ count: slots.uncounted }} machines not counted` })}`}
        </div>
      )}
    </>
  );
}

export const MonitorCiRunners = memo(function MonitorCiRunners({
  snapshot,
  live,
}: {
  snapshot: MonitorsCiSnapshot;
  live: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { pools } = snapshot;
  const chart = buildCiHistoryChart(snapshot.history, snapshot.updatedAtMs);
  const fmtDur = (sec: number) => formatElapsedSeconds(sec, m);
  const openLink = useOpenLink(null);
  const na = gt`Not available`;
  const notReported = gt`Not reported`;
  const swatch = (kind: keyof typeof SLOT_LOOK, className: string) => (
    <span
      aria-hidden
      className={cn(
        SEGMENT,
        "inline-block w-4",
        SLOT_LOOK[kind] ?? "bg-muted-foreground",
        className,
      )}
      style={{ backgroundImage: SLOT_HATCH[kind] ?? undefined }}
    />
  );
  const line = (key: string, glyph: "●" | "○", text: React.ReactNode) => (
    <li key={key} className="flex gap-1.5">
      <span aria-hidden className={glyph === "●" ? "text-success-foreground" : DIM}>
        {glyph}
      </span>
      <span className="min-w-0 wrap-break-word">{text}</span>
    </li>
  );
  const holdLine = (hold: MonitorsCiBairHost["slotHolds"]["holds"]["items"][number], i: number) => {
    const sentence = ciHoldSentence(hold.code);
    const slots = hold.slots === null ? null : Math.floor(hold.slots);
    const url = ciJobUrl(hold.repo, hold.jobId);
    const job = hold.jobId === null ? null : gt`Job #${{ job: hold.jobId }}`;
    return line(
      `hold:${i}`,
      "○",
      <>
        <b className="font-medium">{sentence ? m(sentence) : gt`Reason not reported`}</b>
        <span className={DIM}>
          {!sentence && <> {hold.code}</>}
          {slots !== null && slots > 0 && (
            <>
              {" "}
              {gt`${plural({ count: slots }, { one: part`${{ count: slots }} slot.`, other: part`${{ count: slots }} slots.` })}`}
            </>
          )}
          {hold.retrySec !== null && <> {gt`Retry in ${{ duration: fmtDur(hold.retrySec) }}.`}</>}
          {hold.cooldownSec !== null && (
            <> {gt`Cooldown ${{ duration: fmtDur(hold.cooldownSec) }}.`}</>
          )}
          {hold.repo !== null && <> {gt`Repository: ${{ repo: hold.repo }}.`}</>}
          {job && (
            <>
              {" "}
              {url ? (
                <InlineButton
                  tone="muted"
                  render={<a href={url} target="_blank" rel="noopener noreferrer" />}
                  onClick={(e) => {
                    e.preventDefault();
                    void openLink(url, { event: e }).catch(console.error);
                  }}
                >
                  {job}
                </InlineButton>
              ) : (
                job
              )}
            </>
          )}
          {hold.detail !== null && <> {hold.detail}</>}
        </span>
      </>,
    );
  };
  const hostRow = (row: MonitorsCiBairHost, index: number) => {
    const host = resolveCiHostSlots(row, live);
    const segments = ciSlotSegments(host);
    const note = ciSlotReportNote(row.slotHolds);
    const report = row.slotHolds;
    const label =
      host.kind !== "known"
        ? undefined
        : host.atLeast
          ? gt`${{ host: row.host }}: ${{ used: host.inUse }} of ${{ slots: host.slots }} slots in use, ${{ ready: host.ready }} ready, at least ${{ held: host.held }} not taking jobs, ${{ unreported: host.unreported }} reason not reported`
          : gt`${{ host: row.host }}: ${{ used: host.inUse }} of ${{ slots: host.slots }} slots in use, ${{ ready: host.ready }} ready, ${{ held: host.held }} not taking jobs, ${{ unreported: host.unreported }} reason not reported`;
    const minimumHeld = host.kind === "known" && host.atLeast ? host.held : 0;
    const counts =
      host.kind === "closed"
        ? null
        : `${host.active ?? notReported} / ${host.slots ?? notReported}`;
    const ready = host.kind === "known" ? host.ready : 0;
    const unreported = host.kind === "known" ? host.unreported : 0;
    const scope = {
      stale: gt`The slot report is out of date.`,
      malformed: gt`The slot report could not be read.`,
      unsupported_version: gt`The slot report uses an unsupported version.`,
      partial:
        report.repo === null
          ? gt`The slot report covers only a separately switched repository.`
          : gt`The slot report covers only ${{ repo: report.repo }}.`,
      unknown_scope: gt`The slot report does not say what it covers.`,
    };
    return (
      <li key={`${row.host}:${row.unit ?? index}`} data-host={row.host} className="border-t py-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="max-w-full min-w-24 font-medium wrap-anywhere">{row.host}</span>
          {segments.length > 0 && (
            <span role="img" aria-label={label} className="flex min-w-16 flex-1 gap-0.5">
              {segments.map((segment) => (
                <span
                  key={segment.id}
                  data-slot-kind={segment.kind}
                  className={cn(
                    SEGMENT,
                    "basis-0",
                    SLOT_LOOK[segment.kind] ?? ciJobBarColor(row.host, chart),
                  )}
                  style={{
                    flexGrow: segment.weight,
                    backgroundImage: SLOT_HATCH[segment.kind] ?? undefined,
                  }}
                />
              ))}
            </span>
          )}
          {counts && <span className="tabular-nums">{counts}</span>}
          <span className={cn("ms-auto min-w-0 wrap-anywhere", DIM)}>
            {row.state ?? notReported}
          </span>
        </div>
        <ul className="mt-1 grid gap-1">
          {host.kind === "closed" &&
            line(
              "closed",
              "○",
              host.standby ? gt`Standby. No slots are open.` : gt`This machine reports 0 slots.`,
            )}
          {host.kind !== "closed" &&
            host.slots === null &&
            line("slots", "○", gt`Slots: not reported`)}
          {host.kind === "unknown" &&
            host.active === null &&
            line("active", "○", gt`Jobs in use: not reported`)}
          {ready > 0 &&
            line(
              "ready",
              "●",
              gt`${plural({ count: ready }, { one: part`${{ count: ready }} slot is ready.`, other: part`${{ count: ready }} slots are ready.` })}`,
            )}
          {minimumHeld > 0 &&
            line(
              "held",
              "○",
              gt`${plural({ count: minimumHeld }, { one: part`At least ${{ count: minimumHeld }} slot not taking jobs.`, other: part`At least ${{ count: minimumHeld }} slots not taking jobs.` })}`,
            )}
          {unreported > 0 &&
            line(
              "unreported",
              "○",
              gt`${plural({ count: unreported }, { one: part`${{ count: unreported }} free slot: reason not reported`, other: part`${{ count: unreported }} free slots: reason not reported` })}`,
            )}
          {note && line("note", "○", scope[note])}
          {report.status === "reported" && report.holds.items.map(holdLine)}
          {report.status === "reported" &&
            report.holds.total > report.holds.items.length &&
            line(
              "capped",
              "○",
              gt`Showing ${{ shown: report.holds.items.length }} of ${{ total: report.holds.total }}`,
            )}
          {row.holdReason !== null && line("reason", "○", row.holdReason)}
        </ul>
      </li>
    );
  };
  const bair = pools?.bair ?? null;
  const others = pools ? Object.entries(pools).filter(([name]) => name !== "bair") : [];
  const shortened = (shown: number, total: number) =>
    total > shown ? <p className={DIM}>{gt`Showing ${{ shown }} of ${{ total }}`}</p> : null;

  return (
    <section aria-label={gt`Runners`} className="min-w-0 rounded-xl border bg-card p-3 text-xs">
      <h3 className="mb-1 text-sm font-semibold">{gt`Runners`}</h3>
      {!live && (
        <p className={cn("mb-1", DIM)}>{gt`Last known figures. No slot is counted as ready.`}</p>
      )}
      {!pools ? (
        <p className={DIM}>{na}</p>
      ) : (
        <>
          {!bair ? (
            <p className={DIM}>{na}</p>
          ) : (
            <>
              {bair.total === 0 && <p className={DIM}>{gt`No runners.`}</p>}
              <ul className={cn(!live && DIM)}>{bair.items.map(hostRow)}</ul>
              {shortened(bair.items.length, bair.total)}
              <ul aria-label={gt`Slot legend`} className={cn("flex flex-wrap gap-3 py-2", DIM)}>
                {(
                  [
                    ["used", gt`In use`],
                    ["ready", gt`Free, ready`],
                    ["held", gt`Free, not taking jobs`],
                    ["unreported", gt`Free, reason not reported`],
                  ] as const
                ).map(([kind, text]) => (
                  <li key={kind} className="inline-flex items-center gap-1.5">
                    {swatch(kind, "")}
                    {text}
                  </li>
                ))}
              </ul>
            </>
          )}
          {others.map(([name, pool]) => (
            <div key={name} className="border-t py-2">
              <h4 className="font-medium">{name}</h4>
              {!pool ? (
                <p className={DIM}>{notReported}</p>
              ) : pool.items.length === 0 ? (
                <p className={DIM}>{gt`No runners.`}</p>
              ) : (
                <ul className={cn(!live && DIM)}>
                  {pool.items.map((runner) => (
                    <li key={runner.unit} className="flex flex-wrap justify-between gap-x-3">
                      <span className="min-w-0 wrap-anywhere">{runner.unit}</span>
                      <span className={cn("tabular-nums", DIM)}>
                        {runner.state ?? notReported}
                        {" · "}
                        {runner.vms === null
                          ? gt`VMs: not reported`
                          : gt`VMs: ${{ count: runner.vms }}`}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {pool && shortened(pool.items.length, pool.total)}
            </div>
          ))}
        </>
      )}
    </section>
  );
});
