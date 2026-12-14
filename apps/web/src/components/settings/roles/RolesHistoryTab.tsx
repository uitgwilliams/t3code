import type { RoleRoutingScope, RoleRoutingView } from "@t3tools/contracts";
import { rolesHistory, scopeLabel } from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";
import { Fragment, useState } from "react";
import { Button } from "~/components/ui/button";
import { Lines } from "./ModelChips";
import { RestoreScopePanel } from "./ScopeActionsPanel";
import type { HistoryRow, RoleWrites } from "./types";

export function RolesHistoryTab({
  data,
  snapshotRevision,
  scopes,
  writes,
  onRefresh,
}: {
  readonly data: RoleRoutingView;
  readonly snapshotRevision: number | undefined;
  readonly scopes: readonly RoleRoutingScope[];
  readonly writes: RoleWrites | undefined;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null);

  if (data.history === null || data.history.length === 0) {
    return (
      <section id="history" className="rounded-xl border border-border bg-card p-4">
        <Lines
          values={[
            data.history === null ? gt`Config history unavailable.` : gt`No config history yet.`,
          ]}
        />
      </section>
    );
  }

  const historyById = new Map<string, HistoryRow>(data.history.map((row) => [row.auditId, row]));
  const scopeById = new Map(scopes.map((scope) => [scope.id, scope]));
  const entries = rolesHistory(data.history, m);
  const latestAuditId = entries[0]?.id;

  return (
    <section id="history" className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-border text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              <th scope="col" className="px-4 py-2.5">{gt`Rev`}</th>
              <th scope="col" className="px-3 py-2.5">{gt`When (Eastern)`}</th>
              <th scope="col" className="px-3 py-2.5">{gt`Actor`}</th>
              <th scope="col" className="px-3 py-2.5">{gt`Scope`}</th>
              <th scope="col" className="px-3 py-2.5">{gt`Change`}</th>
              <th scope="col" className="px-3 py-2.5">{gt`Detail`}</th>
              <th scope="col" className="px-4 py-2.5 text-right">
                <span className="sr-only">{gt`Actions`}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => {
              const row = historyById.get(entry.id);
              const target = row ? scopeById.get(row.scope) : undefined;
              const canRestore = Boolean(
                row?.restore && target && snapshotRevision !== undefined && writes?.rollback,
              );
              const isExpanded = expandedAuditId === entry.id;
              const isLatest = entry.id === latestAuditId;
              return (
                <Fragment key={entry.id}>
                  <tr className="border-t border-border/80 align-top">
                    <td className="whitespace-nowrap px-4 py-3 font-medium text-foreground">
                      {row ? `#${row.revision}` : "-"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-muted-foreground">
                      {row?.timestampEt ?? "-"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-muted-foreground">
                      {row?.actorKind ?? "-"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-foreground">
                      {target ? scopeLabel(target, m) : (row?.scope ?? "-")}
                    </td>
                    <td className="px-3 py-3 font-medium text-foreground">{entry.operation}</td>
                    <td className="px-3 py-3 text-muted-foreground">{entry.detail}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      {canRestore ? (
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() =>
                            setExpandedAuditId((current) =>
                              current === entry.id ? null : entry.id,
                            )
                          }
                        >
                          {isExpanded ? gt`Hide` : isLatest ? gt`Undo` : gt`Restore…`}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                  {isExpanded &&
                  row &&
                  target &&
                  snapshotRevision !== undefined &&
                  writes?.rollback ? (
                    <tr className="border-t border-border/60 bg-muted/10">
                      <td colSpan={7} className="px-4 py-3">
                        <RestoreScopePanel
                          row={row}
                          scope={target}
                          revision={snapshotRevision}
                          onRestore={writes.rollback}
                          onRefresh={onRefresh}
                        />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <ol className="divide-y divide-border md:hidden">
        {entries.map((entry) => {
          const row = historyById.get(entry.id);
          const target = row ? scopeById.get(row.scope) : undefined;
          const canRestore = Boolean(
            row?.restore && target && snapshotRevision !== undefined && writes?.rollback,
          );
          const isExpanded = expandedAuditId === entry.id;
          const isLatest = entry.id === latestAuditId;
          return (
            <li key={entry.id} className="space-y-2 p-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    {entry.operation}
                    {target ? ` · ${scopeLabel(target, m)}` : row ? ` · ${row.scope}` : ""}
                  </p>
                  <p className="text-xs text-muted-foreground">{entry.metadata}</p>
                </div>
                {canRestore ? (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() =>
                      setExpandedAuditId((current) => (current === entry.id ? null : entry.id))
                    }
                  >
                    {isExpanded ? gt`Hide` : isLatest ? gt`Undo` : gt`Restore…`}
                  </Button>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">{entry.detail}</p>
              {isExpanded && row && target && snapshotRevision !== undefined && writes?.rollback ? (
                <RestoreScopePanel
                  row={row}
                  scope={target}
                  revision={snapshotRevision}
                  onRestore={writes.rollback}
                  onRefresh={onRefresh}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
