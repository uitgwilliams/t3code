import type { MonitorsCiSnapshot, MonitorsCiState } from "@t3tools/contracts/monitorsCi";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { memo } from "react";
import { formatElapsedSeconds } from "../../lib/formatElapsed";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { classifyCiJobs, resolveCiFeedView, summarizeCiSlots } from "./ciTab.logic";
import { CiSlotBreakdown } from "./MonitorCiRunners";
import { CI_STATUS, CI_TONE } from "./MonitorCiTab";
import { useMonitorNowSecond } from "./monitors.logic";

const DIM = "text-muted-foreground";

// Memoized, so machine frames do not recount an unchanged CI snapshot.
const CiCardFigures = memo(function CiCardFigures({
  snapshot,
  live,
}: {
  snapshot: MonitorsCiSnapshot;
  live: boolean;
}) {
  const gt = useGT();
  const slots = summarizeCiSlots(snapshot.pools, live);
  const jobs = classifyCiJobs(snapshot.jobs);
  const figure = (value: number | null, atLeast: boolean | undefined) =>
    value === null ? (
      <span className={cn("text-sm font-normal", DIM)}>{gt`Not available`}</span>
    ) : atLeast ? (
      <span className="text-base">{gt`At least ${{ count: value }}`}</span>
    ) : (
      value
    );
  return (
    <dl className={cn("mt-2 grid grid-cols-2 gap-x-3", !live && DIM)}>
      <div className="min-w-0">
        <dt className={cn("text-xs", DIM)}>{gt`Slots ready`}</dt>
        <dd className="mt-1 text-xl font-semibold tabular-nums">
          {figure(slots?.ready ?? null, slots?.capped)}
        </dd>
        {slots && (
          <dd>
            <CiSlotBreakdown slots={slots} />
          </dd>
        )}
      </div>
      <div className="min-w-0 border-s ps-3">
        <dt className={cn("text-xs", DIM)}>{gt({ context: "CI job state" })`Waiting`}</dt>
        <dd className="mt-1 text-xl font-semibold tabular-nums">
          {figure(jobs?.waiting.length ?? null, jobs?.capped)}
        </dd>
      </div>
    </dl>
  );
});

type Feed = { ci: MonitorsCiState | null; connected: boolean; failed: boolean };

function CiCardAge({ ci, connected, failed }: Feed) {
  const gt = useGT();
  const m = useMessages();
  const view = resolveCiFeedView(ci, connected, failed, useMonitorNowSecond());
  // A snapshot dated ahead of this clock has no age to state.
  if (view.ageSec === null || view.staleCause === "future") return null;
  const age = formatElapsedSeconds(view.ageSec, m);
  return (
    <span className="tabular-nums">
      {view.live ? gt`Updated ${{ age }} ago` : gt`Showing last snapshot from ${{ age }} ago.`}
    </span>
  );
}

export function MonitorCiOverviewCard({ onOpen, ...feed }: Feed & { onOpen: () => void }) {
  const gt = useGT();
  const m = useMessages();
  // Nothing read from this view here depends on the time; only CiCardAge ticks.
  const view = resolveCiFeedView(feed.ci, feed.connected, feed.failed, 0);
  const [variant, label, detail] = CI_STATUS[view.kind];
  return (
    <section aria-label={gt`CI health`} className="min-w-0 rounded-xl border bg-card p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{gt`CI health`}</h2>
        <Button variant="ghost" size="xs" onClick={onOpen}>
          {gt`Open CI`}
          <ChevronRightIcon aria-hidden />
        </Button>
      </div>
      {view.snapshot && <CiCardFigures snapshot={view.snapshot} live={view.live} />}
      <div className={cn("mt-2 flex flex-wrap items-center gap-2", DIM)}>
        <Badge variant={variant}>
          <span aria-hidden>{CI_TONE[variant][0]}</span>
          <span>{m(label)}</span>
        </Badge>
        {detail && <span className="min-w-0">{m(detail)}</span>}
        {view.snapshot && <CiCardAge {...feed} />}
      </div>
      {view.snapshot && !view.live && (
        <p className={cn("mt-1", DIM)}>{gt`Last known figures. No slot is counted as ready.`}</p>
      )}
    </section>
  );
}
