import type { RoleRoutingScope } from "@t3tools/contracts/roleRouting";
import { scopeLabel } from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { explicitOverrideRoleIds, isExplicitBoardSnapshot, isInheritedScope } from "./types";

export function ScopeRail({
  scopes,
  selectedScopeId,
  deskScopeId,
  onSelectScope,
}: {
  readonly scopes: readonly RoleRoutingScope[];
  readonly selectedScopeId: string | undefined;
  readonly deskScopeId: string | undefined;
  readonly onSelectScope: (scopeId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownScopes = scopes.filter((scope) => !isInheritedScope(scope));
  const inheritedScopes = scopes.filter(isInheritedScope);
  const selectedIsInherited = inheritedScopes.some((scope) => scope.id === selectedScopeId);
  const [inheritedExpanded, setInheritedExpanded] = useState(selectedIsInherited);
  const [seenSelectedScopeId, setSeenSelectedScopeId] = useState(selectedScopeId);
  if (seenSelectedScopeId !== selectedScopeId) {
    setSeenSelectedScopeId(selectedScopeId);
    if (selectedIsInherited) {
      setInheritedExpanded(true);
    }
  }

  return (
    <nav aria-label={gt`Routing scope`} className="w-full shrink-0 md:w-52">
      <p className="mb-1.5 px-2.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
        {gt`Scopes with own rules`}
      </p>
      <div className="space-y-0.5">
        {ownScopes.map((item) => {
          const isChild = isExplicitBoardSnapshot(item);
          const selected = item.id === selectedScopeId;
          const overrideCount = isChild ? explicitOverrideRoleIds(item).length : 0;
          const subtitle =
            item.id === "general"
              ? deskScopeId === "general"
                ? gt`Desk resolves here`
                : gt`Host scope`
              : item.id === "project"
                ? inheritedScopes.length > 0
                  ? inheritedScopes.length === 1
                    ? gt`Default for 1 board`
                    : gt`Default for ${{ count: inheritedScopes.length }} boards`
                  : gt`Default for boards`
                : gt`Board snapshot`;

          return (
            <button
              key={item.id}
              type="button"
              aria-current={selected ? "page" : undefined}
              onClick={() => onSelectScope(item.id)}
              className={cn(
                "block min-h-11 w-full rounded-lg border-l-2 px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring md:min-h-0 md:py-1.5",
                isChild && "ml-3.5 w-[calc(100%-0.875rem)]",
                selected
                  ? "border-primary bg-accent text-foreground"
                  : "border-transparent text-foreground/90 hover:bg-accent/60",
              )}
            >
              <span className="flex items-center justify-between gap-2 text-sm font-medium">
                <span className="truncate">{scopeLabel(item, m)}</span>
                {overrideCount > 0 ? (
                  <Badge variant="info" size="sm">
                    {overrideCount === 1
                      ? gt`1 override`
                      : gt`${{ count: overrideCount }} overrides`}
                  </Badge>
                ) : null}
              </span>
              <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>
            </button>
          );
        })}
      </div>

      {inheritedScopes.length > 0 ? (
        <div className="mt-2.5 rounded-lg border border-dashed border-border px-2.5 py-2 text-xs md:ml-3.5">
          <button
            type="button"
            aria-expanded={inheritedExpanded}
            onClick={() => setInheritedExpanded((current) => !current)}
            className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 text-left font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring md:min-h-0"
          >
            <span>
              {inheritedScopes.length === 1
                ? gt`1 board inherits Projects`
                : gt`${{ count: inheritedScopes.length }} boards inherit Projects`}
            </span>
            <span aria-hidden="true" className="text-muted-foreground">
              {inheritedExpanded ? "▴" : "▾"}
            </span>
          </button>
          {inheritedExpanded ? (
            <>
              <p className="mt-1 text-muted-foreground">
                {gt`No rules of their own. Pick one to see what it resolves to.`}
              </p>
              <ul className="mt-1.5 space-y-0.5">
                {inheritedScopes.map((board) => {
                  const selected = board.id === selectedScopeId;
                  return (
                    <li key={board.id}>
                      <button
                        type="button"
                        aria-current={selected ? "page" : undefined}
                        onClick={() => onSelectScope(board.id)}
                        className={cn(
                          "flex min-h-11 w-full items-center justify-between rounded px-1.5 py-1 text-left text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring md:min-h-0",
                          selected && "bg-accent/70 text-foreground no-underline",
                        )}
                      >
                        <span className="truncate">{scopeLabel(board, m)}</span>
                        {selected ? (
                          <span aria-hidden="true" className="shrink-0 text-primary">
                            ◂
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </nav>
  );
}

export function PhoneScopeList({
  scopes,
  deskScopeId,
  onSelectScope,
}: {
  readonly scopes: readonly RoleRoutingScope[];
  readonly deskScopeId: string | undefined;
  readonly onSelectScope: (scopeId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [inheritedExpanded, setInheritedExpanded] = useState(false);

  const ownScopes = scopes.filter((scope) => !isInheritedScope(scope));
  const inheritedScopes = scopes.filter(isInheritedScope);

  return (
    <nav aria-label={gt`Routing scope`} className="space-y-3">
      <div className="space-y-2">
        <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {gt`Scopes with own rules`}
        </p>
        {ownScopes.map((item) => {
          const isChild = isExplicitBoardSnapshot(item);
          const overrideCount = isChild ? explicitOverrideRoleIds(item).length : 0;
          const subtitle =
            item.id === "general"
              ? deskScopeId === "general"
                ? gt`Desk resolves here`
                : gt`Host scope`
              : item.id === "project"
                ? inheritedScopes.length > 0
                  ? inheritedScopes.length === 1
                    ? gt`Default for 1 board`
                    : gt`Default for ${{ count: inheritedScopes.length }} boards`
                  : gt`Default for boards`
                : gt`Board snapshot`;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectScope(item.id)}
              className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold text-foreground">
                  {scopeLabel(item, m)}
                </span>
                <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>
              </span>
              <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                {overrideCount > 0 ? (
                  <Badge variant="info" size="sm">
                    {overrideCount === 1
                      ? gt`1 override`
                      : gt`${{ count: overrideCount }} overrides`}
                  </Badge>
                ) : null}
                <span aria-hidden="true">›</span>
              </span>
            </button>
          );
        })}
      </div>

      {inheritedScopes.length > 0 ? (
        <div className="rounded-xl border border-dashed border-border p-3">
          <button
            type="button"
            aria-expanded={inheritedExpanded}
            onClick={() => setInheritedExpanded((current) => !current)}
            className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 text-left text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span>
              {inheritedScopes.length === 1
                ? gt`1 board inherits Projects`
                : gt`${{ count: inheritedScopes.length }} boards inherit Projects`}
            </span>
            <span aria-hidden="true" className="text-muted-foreground">
              {inheritedExpanded ? "▴" : "▾"}
            </span>
          </button>
          {inheritedExpanded ? (
            <div className="mt-2 space-y-2">
              {inheritedScopes.map((board) => (
                <button
                  key={board.id}
                  type="button"
                  onClick={() => onSelectScope(board.id)}
                  className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold text-foreground">
                      {scopeLabel(board, m)}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {gt`Resolves to Projects · ${{ hash: board.hashPrefix }}`}
                    </span>
                  </span>
                  <span aria-hidden="true" className="shrink-0 text-muted-foreground">
                    ›
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </nav>
  );
}
