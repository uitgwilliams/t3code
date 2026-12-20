import type { OperationsSummary, OperationsSourceId } from "@t3tools/contracts";
import {
  operationsEasternTimeParts,
  operationsFreshness,
} from "@t3tools/client-runtime/operations-dashboard/presentation";
import { msg, T, useGT, useMessages } from "gt-react";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

const sourceNames = {
  t3_projections: msg("T3 activity"),
  t3_linked_prs: msg("Linked pull requests"),
  uit_lead_boards: msg("Project lead boards"),
  github_actions_ci: msg("GitHub Actions"),
  router_feed: msg("Router feed"),
  merge_gate: msg("Merge gate"),
  release_receipts: msg("Release receipts"),
  t3_provider_quota: msg("Provider quotas"),
} satisfies Record<OperationsSourceId, string>;

const states = {
  live: ["●", msg("Live")],
  fresh: ["●", msg("Fresh")],
  aging: ["◐", msg("Aging")],
  stale: ["◐", msg("Stale")],
  degraded: ["▲", msg("Degraded")],
  unavailable: ["○", msg("Unavailable")],
  disconnected: ["○", msg("Disconnected")],
} as const;

export function operationsTime(value: string | number | null) {
  const parts = operationsEasternTimeParts(value);
  if (!parts) return null;
  const two = (part: number) => String(part).padStart(2, "0");
  return `${parts.year}-${two(parts.month)}-${two(parts.day)} ${two(parts.hour)}:${two(parts.minute)} ${parts.offsetMinutes === -240 ? "EDT" : "EST"}`;
}

export function OperationsFreshness({
  sources,
  connected,
}: {
  sources: OperationsSummary["sources"];
  connected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const rows = sources.map((source) => operationsFreshness(source, connected));
  const covered = rows.filter(({ coverage }) => coverage !== "not_covered");
  const fresh = covered.filter(({ status }) => status === "live" || status === "fresh").length;
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="outline" size="sm-pill" />}>
        {covered.length === 0
          ? gt`○ Freshness unknown`
          : gt`${fresh === covered.length ? "●" : "◐"} Fresh sources ${fresh}/${covered.length}`}
      </PopoverTrigger>
      <PopoverPopup width="md">
        <PopoverTitle>
          <T>Source freshness</T>
        </PopoverTitle>
        {rows.length === 0 && (
          <p className="my-2 text-sm text-muted-foreground">
            <T>No source observations are available.</T>
          </p>
        )}
        <ul className="divide-y">
          {rows.map((row) => (
            <li
              key={JSON.stringify([row.sourceId, row.scopeKey])}
              className="grid gap-1 py-2 text-sm break-words"
            >
              <strong>
                {m(sourceNames[row.sourceId])}
                {row.scopeKey && ` · ${row.scopeKey}`}
              </strong>
              <span>
                {states[row.status][0]} {m(states[row.status][1])}
              </span>
              <span className="text-muted-foreground">{gt`Last success: ${operationsTime(row.lastSuccessAt) ?? gt`Unknown`}`}</span>
              <span className="text-muted-foreground">{gt`Last attempt: ${operationsTime(row.lastAttemptAt) ?? gt`Unknown`}`}</span>
            </li>
          ))}
        </ul>
        <PopoverClose render={<Button variant="outline" size="sm" />}>
          <T>Close</T>
        </PopoverClose>
      </PopoverPopup>
    </Popover>
  );
}
