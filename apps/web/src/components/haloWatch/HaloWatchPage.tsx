import { useAtomValue } from "@effect/atom-react";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { haloWatchCopy, type HaloWatchSummaryView } from "@t3tools/client-runtime/state/halo-watch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages, msg } from "gt-react";

import { haloWatch } from "../../state/haloWatch";
import { SidebarInset } from "../ui/sidebar";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { MacHaloWatch } from "./MacHaloWatch";
import { OpenInHalo } from "./OpenInHalo";

const route = getRouteApi("/_chat/halo-watch");

function WatchSummary({ view }: { view: HaloWatchSummaryView }) {
  const m = useMessages();
  const count = view.urgentCount;
  return (
    <div className="grid justify-items-start gap-2">
      {view.statusMessage && <p role="status">{m(view.statusMessage)}</p>}
      {count !== null && (
        <p className="font-medium">
          {m(
            view.lastKnown ? haloWatchCopy.lastKnownCount(count) : haloWatchCopy.urgentCount(count),
          )}
        </p>
      )}
      {view.checkTime && view.checkedAt && (
        <time dateTime={view.checkedAt} className="text-sm text-muted-foreground">
          {m(haloWatchCopy.lastCheck(view.checkTime))}
        </time>
      )}
      {view.openUrl && <OpenInHalo url={view.openUrl} />}
    </div>
  );
}

export function HaloWatchPage() {
  const m = useMessages();
  const { env } = route.useSearch();
  const navigate = useNavigate();
  const environments = useAtomValue(haloWatch.environmentsAtom);
  const offered = environments.filter((entry) => entry.view.enabled);
  const selected = env
    ? environments.find((entry) => entry.environmentId === env)
    : (offered[0] ?? environments[0]);
  const choices = offered.map(({ environmentId, label }) => ({ value: environmentId, label }));
  return (
    <SidebarInset>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto">
        <div className="mx-auto grid w-full max-w-3xl content-start gap-6 p-5 pt-(--workspace-topbar-height) sm:p-8 sm:pt-(--workspace-topbar-height)">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-xl font-semibold">{m(haloWatchCopy.watch)}</h1>
            {choices.length > 1 || (choices.length === 1 && !selected?.view.enabled) ? (
              <Select
                items={choices}
                value={selected?.view.enabled ? selected.environmentId : null}
                onValueChange={(value: EnvironmentId | null) => {
                  if (value) void navigate({ to: "/halo-watch", search: { env: value } });
                }}
              >
                <SelectTrigger aria-label={m(msg("Environment"))} size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {choices.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
          </div>
          {selected ? (
            <>
              <WatchSummary view={selected.view} />
              {selected.view.openUrl && (
                <MacHaloWatch
                  key={selected.environmentId}
                  environmentId={selected.environmentId}
                  checkedAt={selected.view.checkedAt}
                />
              )}
            </>
          ) : (
            <p role="status">{m(haloWatchCopy.unavailable)}</p>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
