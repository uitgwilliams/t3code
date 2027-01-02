import { haloWatchCopy } from "@t3tools/client-runtime/state/halo-watch";
import type { HaloWatchRows } from "@t3tools/contracts/rpc";
import { msg, useMessages } from "gt-react";

import { Button } from "../ui/button";

const groups = {
  urgent: msg("Urgent"),
  long: msg("Long-waiting urgent tickets"),
  other: msg("Other tickets"),
};

type SavedRow = NonNullable<(typeof HaloWatchRows.Type)["tickets"]>[number];

const reasonLabels = {
  outage: msg("Outage"),
  security: msg("Security"),
  "fix-deadline": msg("Fix deadline approaching"),
  "client-chase": msg("Client asked again, no reply"),
  "client-reply": msg("Client is waiting for a reply"),
  unassigned: msg("Unassigned"),
  "fix-due-today": msg("Fix due today"),
  "our-work-idle": msg("Our work is idle"),
  "on-hold": msg("On hold"),
  vendor: msg("Waiting on a vendor, no update"),
  "client-it": msg("Waiting on client IT"),
  "client-silent": msg("Waiting for a client reply"),
  "appointment-passed": msg("Appointment passed"),
} satisfies Record<SavedRow["reason"], string>;

export function SavedWatchRows({
  data,
  canRead,
  onRead,
}: {
  data: typeof HaloWatchRows.Type;
  canRead: boolean;
  onRead: (ticketId: number) => void;
}) {
  const m = useMessages();
  if (data.tickets === null) return null;
  const grouped: Record<SavedRow["group"], SavedRow[]> = { urgent: [], long: [], other: [] };
  for (const row of data.tickets) grouped[row.group].push(row);
  return (
    <div className="grid gap-4">
      <h2 className="font-semibold">{m(msg("Saved Watch tickets"))}</h2>
      {data.state === "old" || data.state === "check-failed" ? (
        <p className="text-sm text-muted-foreground">
          {m(data.state === "old" ? haloWatchCopy.old : haloWatchCopy.checkFailed)}
        </p>
      ) : null}
      {data.truncated && (
        <p className="text-sm text-muted-foreground">
          {m(msg("The saved list shows only some tickets."))}
        </p>
      )}
      {(["urgent", "long", "other"] as const).map(
        (group) =>
          grouped[group].length > 0 && (
            <section key={group} className="grid gap-1">
              <h3 className="text-sm font-medium">{m(groups[group])}</h3>
              <ul className="divide-y">
                {grouped[group].map((row) => (
                  <li
                    key={row.ticket}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div className="grid gap-0.5 text-sm">
                      <div>{m(reasonLabels[row.reason])}</div>
                      <div className="text-xs text-muted-foreground">
                        {[row.wait_text, ...row.also.map((reason) => m(reasonLabels[reason]))].join(
                          " · ",
                        )}
                      </div>
                    </div>
                    {canRead && row.ticket <= 2_147_483_647 ? (
                      <Button size="sm" variant="outline" onClick={() => onRead(row.ticket)}>
                        {m(msg`Read ticket ${{ id: row.ticket }}`)}
                      </Button>
                    ) : (
                      <span className="text-sm tabular-nums">#{row.ticket}</span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
    </div>
  );
}
