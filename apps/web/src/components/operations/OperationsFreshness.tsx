import type { OperationsSummary } from "@t3tools/contracts/operations/m1";
import type { OperationsSourceId } from "@t3tools/contracts/operations/common";
import {
  operationsEasternTimeParts,
  operationsFreshness,
} from "@t3tools/client-runtime/operations-dashboard/presentation";
import { msg, T, useGT, useMessages } from "gt-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { freshnessOverride } from "./overview.logic";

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
  live: ["●", msg("Live"), "success"],
  fresh: ["●", msg("Fresh"), "success"],
  aging: ["◐", msg("Aging"), "warning"],
  stale: ["◐", msg("Stale"), "warning"],
  degraded: ["▲", msg("Degraded"), "warning"],
  unavailable: ["○", msg("Unavailable"), "error"],
  disconnected: ["○", msg("Disconnected"), "secondary"],
  partial: ["◐", msg("Partial"), "warning"],
} as const;

export function operationsTime(value: string | number | null) {
  const parts = operationsEasternTimeParts(value);
  if (!parts) return null;
  const two = (part: number) => String(part).padStart(2, "0");
  return `${parts.year}-${two(parts.month)}-${two(parts.day)} ${two(parts.hour)}:${two(parts.minute)} ${parts.offsetMinutes === -240 ? "EDT" : "EST"}`;
}

export function OperationsFreshness({
  sources,
  queryStatus,
}: {
  sources: OperationsSummary["sources"];
  queryStatus: Parameters<typeof freshnessOverride>[0];
}) {
  const gt = useGT();
  const m = useMessages();
  const override = freshnessOverride(queryStatus, sources.length > 0);
  if (override === "hidden") return null;
  const rows = sources.map((source) => operationsFreshness(source, override !== "disconnected"));
  const offered = rows.filter(
    ({ availability }) =>
      availability !== "not_configured_on_environment" &&
      availability !== "disabled_pending_contract",
  );
  const deferred = rows.filter((row) => !offered.includes(row));
  const fresh = offered.filter(({ status }) => status === "live" || status === "fresh").length;
  const total = offered.length;
  const aggregate =
    override ??
    (offered.some(({ status }) => status === "stale" || status === "aging" || status === "degraded")
      ? "stale"
      : offered.every(({ status }) => status === "unavailable")
        ? "unavailable"
        : fresh === total && offered.every(({ coverage }) => coverage !== "partial")
          ? "live"
          : "partial");
  const [symbol, label, variant] = states[aggregate];
  const status = m(label);
  return (
    <Popover>
      <PopoverTrigger
        render={<Badge variant={variant} size="control" render={<button type="button" />} />}
      >
        <span aria-hidden="true">{symbol}</span>
        {total === 0 || override === "stale" ? status : gt`${{ status }} ${{ fresh }}/${{ total }}`}
      </PopoverTrigger>
      <PopoverPopup width="md">
        <PopoverTitle>{m(msg("Source freshness"))}</PopoverTitle>
        <ul className="divide-y">
          {offered.map((row) => (
            <li
              key={JSON.stringify([row.sourceId, row.scopeKey])}
              className="grid gap-1 py-2 text-sm wrap-anywhere"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <strong>{m(sourceNames[row.sourceId])}</strong>
                <Badge variant={states[row.status][2]}>
                  {states[row.status][0]} {m(states[row.status][1])}
                </Badge>
              </div>
              <span className="text-muted-foreground">{gt`Last success: ${{ time: operationsTime(row.lastSuccessAt) ?? gt`Unknown` }}`}</span>
              <span className="text-muted-foreground">{gt`Last attempt: ${{ time: operationsTime(row.lastAttemptAt) ?? gt`Unknown` }}`}</span>
            </li>
          ))}
        </ul>
        {deferred.length > 0 && (
          <p className="border-t py-2 text-xs text-muted-foreground">
            <strong>
              <T>Not available yet</T>
            </strong>
            {" · "}
            {deferred.map(({ sourceId }) => m(sourceNames[sourceId])).join(" · ")}
          </p>
        )}
        <PopoverClose render={<Button variant="outline" size="sm" />}>
          {m(msg("Close"))}
        </PopoverClose>
      </PopoverPopup>
    </Popover>
  );
}
