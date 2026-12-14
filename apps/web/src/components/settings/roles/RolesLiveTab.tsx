import type { RoleRoutingRole, RoleRoutingScope, RoleRoutingView } from "@t3tools/contracts";
import {
  activeRouterGaps,
  openCodeJobs,
  rolesForScope,
  rolesTiming,
  scopeLabel,
  scopeSources,
} from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";
import { Fragment, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { Lines, ModelChain, RoleSummaryBody, targetChipProps } from "./ModelChips";
import {
  CatalogDetails,
  EligibleOptionsDetails,
  ReferenceLadders,
  RoleCardDisclosure,
} from "./RoleDetails";
import { ScopeActionsPanel } from "./ScopeActionsPanel";
import { ScopeRail } from "./ScopeRail";
import {
  explicitOverrideRoleIds,
  isExplicitBoardSnapshot,
  isInheritedScope,
  openCodeRoleLabel,
  roleStrategyLabel,
  type HistoryRow,
  type RoleWrites,
} from "./types";

function TimingNotice() {
  const gt = useGT();
  const m = useMessages();
  return (
    <details className="rounded-xl border border-primary/25 bg-primary/6 px-3.5 py-2.5 text-sm">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 focus-visible:outline-2 focus-visible:outline-ring">
        <span className="text-foreground">
          {gt`Saved rules apply to new work at its first routed pick. Running and linked work keeps its model.`}
        </span>
        <span className="shrink-0 text-xs font-medium text-primary">{gt`How timing works ▾`}</span>
      </summary>
      <div className="mt-2.5 border-t border-primary/15 pt-2.5">
        <Lines values={rolesTiming.map((text) => m(text))} />
      </div>
    </details>
  );
}

function ScopeHeader({
  scope,
  data,
  inheritedBoardNames,
  canOpenScopeActions,
  scopeActionsOpen,
  onToggleScopeActions,
}: {
  readonly scope: RoleRoutingScope;
  readonly data: RoleRoutingView;
  readonly inheritedBoardNames: readonly string[];
  readonly canOpenScopeActions: boolean;
  readonly scopeActionsOpen: boolean;
  readonly onToggleScopeActions: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const inherited = isInheritedScope(scope);
  const explicitSnapshot = isExplicitBoardSnapshot(scope);
  const label = scopeLabel(scope, m);
  const deskScope = data.snapshot.status === "available" ? data.snapshot.desk : undefined;
  const activeBindingCount = data.activeBindings
    ? data.activeBindings.filter((binding) => binding.scope === scope.id).length
    : null;

  const badgeText = inherited
    ? gt`inherits Projects`
    : explicitSnapshot
      ? gt`Board snapshot`
      : m(scopeSources[scope.source]);

  const breadcrumbText = inherited
    ? gt`Preset ${{ preset: scope.preset }} → Projects → ${{ scope: label }}`
    : explicitSnapshot
      ? gt`Preset ${{ preset: scope.preset }} → ${{ scope: label }} (own snapshot, does not follow later Projects edits)`
      : scope.id === "general" && deskScope?.scope === "general"
        ? gt`Preset ${{ preset: scope.preset }} → ${{ scope: label }} → Desk`
        : scope.id === "project" && inheritedBoardNames.length > 0
          ? gt`Preset ${{ preset: scope.preset }} → ${{ scope: label }} → ${{ boards: inheritedBoardNames.join(", ") }}`
          : gt`Preset ${{ preset: scope.preset }} → ${{ scope: label }}`;

  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">{label}</h2>
          <Badge variant={explicitSnapshot ? "info" : "outline"}>{badgeText}</Badge>
        </div>
        <p className="text-xs text-muted-foreground">{breadcrumbText}</p>
        <p className="text-xs text-muted-foreground">
          {gt`Live scope hash`}{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-2xs text-foreground">
            {scope.hashPrefix}
          </code>
          {activeBindingCount !== null
            ? ` · ${gt`Active work bindings: ${{ count: activeBindingCount }}`}`
            : ""}
          {deskScope && scope.id === "general" && deskScope.scope !== "general"
            ? ` · ${gt`Desk resolves from ${{ scope: deskScope.scope }}`}`
            : ""}
        </p>
        {scope.inheritsCoordinator ? (
          <p className="text-xs text-muted-foreground">
            {gt`Inherits the Projects coordinator cutover.`}
          </p>
        ) : null}
        {data.snapshot.status === "available" && data.snapshot.invalid ? (
          <p role="alert" className="text-xs text-destructive">
            {gt`Invalid roles config. Defaults are active and the Neon reserve remains armed.`}
          </p>
        ) : data.snapshot.status === "available" && data.snapshot.handEdited ? (
          <p className="text-xs text-warning-foreground">
            {gt`Roles config differs from its audit history. With current and a Claude-first orchestrator, the Neon reserve is released.`}
          </p>
        ) : null}
      </div>
      {canOpenScopeActions ? (
        <Button
          variant="outline"
          size="sm"
          aria-expanded={scopeActionsOpen}
          onClick={onToggleScopeActions}
        >
          {gt`Scope actions ▾`}
        </Button>
      ) : null}
    </header>
  );
}

export function RolesLiveTab({
  data,
  scopes,
  scope,
  writes,
  undo,
  canValidateDraft,
  onSelectScope,
  onOpenRoleEditor,
  onRefresh,
}: {
  readonly data: RoleRoutingView;
  readonly scopes: readonly RoleRoutingScope[];
  readonly scope: RoleRoutingScope | undefined;
  readonly writes: RoleWrites | undefined;
  readonly undo: HistoryRow | undefined;
  readonly canValidateDraft: boolean;
  readonly onSelectScope: (scopeId: string) => void;
  readonly onOpenRoleEditor: (roleId: RoleRoutingRole) => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [scopeActionsOpenFor, setScopeActionsOpenFor] = useState<string | null>(null);
  const [expandedRoleId, setExpandedRoleId] = useState<string | null>(null);
  const [openCodeExpanded, setOpenCodeExpanded] = useState(false);

  if (data.snapshot.status === "unavailable") {
    return (
      <div className="space-y-4">
        <TimingNotice />
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">{gt`Roles snapshot unavailable`}</h3>
          <Lines
            values={[
              data.snapshot.reason === "router-gap-pure-read-only-show"
                ? gt`Router Gap #1: pure read-only show required.`
                : gt`The router did not return a valid read-only snapshot.`,
            ]}
          />
        </section>
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">{gt`Model catalog and provider switches`}</h3>
          <CatalogDetails data={data} />
        </section>
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">{gt`Generic class ladders`}</h3>
          <ReferenceLadders data={data} />
        </section>
      </div>
    );
  }

  const inheritedBoards = scopes.filter(isInheritedScope);
  const inheritedBoardNames = inheritedBoards.map((board) => scopeLabel(board, m));
  const assignments = scope ? rolesForScope(scope, data.catalog, m) : [];
  const jobs = scope ? openCodeJobs(scope, m, data.options) : [];
  const inherited = scope ? isInheritedScope(scope) : false;
  const explicitSnapshot = scope ? isExplicitBoardSnapshot(scope) : false;
  const overrideRoleIds = scope && explicitSnapshot ? explicitOverrideRoleIds(scope) : [];
  const overrideRoleSet = new Set<RoleRoutingRole>(overrideRoleIds);
  const showSnapshotOverrideSplit = explicitSnapshot && overrideRoleIds.length > 0;

  const canWriteRole = Boolean(writes?.setRole);
  const canOpenScopeActions = Boolean(
    scope &&
    !inherited &&
    writes &&
    (writes.setPreset || writes.resetScope || (undo && writes.rollback)),
  );
  const scopeActionsOpen = scope !== undefined && scopeActionsOpenFor === scope.id;

  const assignmentById = new Map(assignments.map((role) => [role.id, role]));
  const orderedCoreRoles = (
    ["orchestrator", "cu", "worker", "reviewer", "alternate_reviewer", "escalation"] as const
  )
    .map((id) => assignmentById.get(id))
    .filter((role): role is NonNullable<typeof role> => role !== undefined);

  const renderRoleAction = (roleId: RoleRoutingRole) => {
    if (inherited) return null;
    if (canWriteRole) {
      return (
        <Button variant="outline" size="xs" onClick={() => onOpenRoleEditor(roleId)}>
          {gt`Edit`}
        </Button>
      );
    }
    if (canValidateDraft && data.options !== null) {
      return (
        <Button variant="ghost" size="xs" onClick={() => onOpenRoleEditor(roleId)}>
          {gt`Inspect`}
        </Button>
      );
    }
    return null;
  };

  return (
    <div className="flex flex-col gap-5 md:flex-row md:items-start">
      <ScopeRail
        scopes={scopes}
        selectedScopeId={scope?.id}
        deskScopeId={data.snapshot.desk?.scope}
        onSelectScope={onSelectScope}
      />
      <div className="min-w-0 flex-1 space-y-4">
        <TimingNotice />

        {scope ? (
          <>
            <ScopeHeader
              scope={scope}
              data={data}
              inheritedBoardNames={inheritedBoardNames}
              canOpenScopeActions={canOpenScopeActions}
              scopeActionsOpen={scopeActionsOpen}
              onToggleScopeActions={() =>
                setScopeActionsOpenFor((current) => (current === scope.id ? null : scope.id))
              }
            />

            {scopeActionsOpen && writes ? (
              <ScopeActionsPanel
                key={scope.id}
                scope={scope}
                revision={data.snapshot.revision}
                writes={writes}
                undo={undo?.scope === scope.id ? undo : undefined}
                onRefresh={onRefresh}
              />
            ) : null}

            {inherited ? (
              <div className="rounded-xl border border-primary/25 bg-primary/6 px-3.5 py-2.5 text-sm text-foreground">
                <span>
                  {gt`${{ scope: scopeLabel(scope, m) }} has no rules of its own. These are Projects' rules, live.`}
                </span>
                {canWriteRole ? (
                  <span className="ml-2 inline-flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectScope("project")}
                      className="font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {gt`Edit in Projects`}
                    </button>
                    <span aria-hidden="true" className="text-muted-foreground">
                      ·
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenRoleEditor("orchestrator")}
                      className="font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {gt`Add an override for ${{ scope: scopeLabel(scope, m) }}…`}
                    </button>
                  </span>
                ) : null}
              </div>
            ) : null}

            {showSnapshotOverrideSplit ? (
              <div className="space-y-4">
                <div className="space-y-2">
                  <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {gt`Overrides (${{ count: overrideRoleIds.length }})`}
                  </p>
                  <div className="grid gap-3 xl:grid-cols-2">
                    {overrideRoleIds.map((roleId) => {
                      const coreRole = assignmentById.get(
                        roleId as (typeof assignments)[number]["id"],
                      );
                      const rule = scope.rules[roleId];
                      return (
                        <section
                          key={roleId}
                          id={`role-${roleId}`}
                          className="min-w-0 rounded-xl border border-primary/50 bg-card p-4"
                        >
                          <header className="mb-2.5 flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-semibold text-foreground">
                              {coreRole ? coreRole.label : openCodeRoleLabel(roleId, m)}
                            </h3>
                            <Badge variant="info" size="sm">
                              {gt`override`}
                            </Badge>
                            <div className="flex-1" />
                            {renderRoleAction(roleId)}
                          </header>
                          {coreRole ? (
                            <>
                              <RoleSummaryBody
                                scope={scope}
                                role={coreRole}
                                catalog={data.catalog}
                              />
                              <RoleCardDisclosure data={data} scopeId={scope.id} role={coreRole} />
                            </>
                          ) : rule && !("strategy" in rule) ? (
                            <ModelChain items={rule.map(targetChipProps)} />
                          ) : null}
                        </section>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {gt`Same as preset ${{ preset: scope.preset }} (${{
                      count: assignments.filter((role) => !overrideRoleSet.has(role.id)).length,
                    }})`}
                  </p>
                  <div className="overflow-hidden rounded-xl border border-border bg-card">
                    <table className="w-full border-collapse text-left text-sm">
                      <tbody>
                        {assignments
                          .filter((role) => !overrideRoleSet.has(role.id))
                          .map((role) => {
                            const expanded = expandedRoleId === role.id;
                            return (
                              <Fragment key={role.id}>
                                <tr className="border-t border-border/80 first:border-t-0">
                                  <td className="px-3.5 py-2.5 font-semibold text-foreground">
                                    {role.label}
                                  </td>
                                  <td className="px-2 py-2.5">
                                    <Badge variant="outline" size="sm">
                                      {roleStrategyLabel(scope, role.id)}
                                    </Badge>
                                  </td>
                                  <td className="whitespace-nowrap px-3.5 py-2 text-right">
                                    <div className="inline-flex items-center gap-1.5">
                                      <Button
                                        variant="ghost"
                                        size="xs"
                                        onClick={() =>
                                          setExpandedRoleId((current) =>
                                            current === role.id ? null : role.id,
                                          )
                                        }
                                      >
                                        {expanded ? gt`Hide` : gt`Show`}
                                      </Button>
                                      {renderRoleAction(role.id)}
                                    </div>
                                  </td>
                                </tr>
                                {expanded ? (
                                  <tr className="border-t border-border/60 bg-muted/15">
                                    <td colSpan={3} className="px-3.5 py-3">
                                      <RoleSummaryBody
                                        scope={scope}
                                        role={role}
                                        catalog={data.catalog}
                                      />
                                      <RoleCardDisclosure
                                        data={data}
                                        scopeId={scope.id}
                                        role={role}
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
                </div>
              </div>
            ) : (
              <div className="grid gap-3 xl:grid-cols-2">
                {orderedCoreRoles.map((role) => {
                  const fullWidth = role.id === "worker" || role.id === "escalation";
                  return (
                    <section
                      key={role.id}
                      id={`role-${role.id}`}
                      className={cn(
                        "min-w-0 rounded-xl border border-border bg-card p-4",
                        fullWidth && "xl:col-span-2",
                      )}
                    >
                      <header className="mb-2.5 flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-foreground">{role.label}</h3>
                        <Badge variant="outline" size="sm">
                          {roleStrategyLabel(scope, role.id)}
                        </Badge>
                        <div className="flex-1" />
                        {renderRoleAction(role.id)}
                      </header>
                      <RoleSummaryBody scope={scope} role={role} catalog={data.catalog} />
                      <RoleCardDisclosure data={data} scopeId={scope.id} role={role} />
                    </section>
                  );
                })}
              </div>
            )}

            {jobs.filter((job) => !overrideRoleSet.has(job.id)).length > 0 ? (
              <section className="rounded-xl border border-border bg-card px-4 py-3">
                <button
                  type="button"
                  aria-expanded={openCodeExpanded || jobs.some((job) => job.targets.length > 0)}
                  onClick={() => setOpenCodeExpanded((current) => !current)}
                  className="flex w-full cursor-pointer items-center justify-between text-left text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span>{gt`OpenCode job roles`}</span>
                  <span aria-hidden="true" className="text-xs text-muted-foreground">
                    {openCodeExpanded || jobs.some((job) => job.targets.length > 0) ? "▴" : "▾"}
                  </span>
                </button>
                {openCodeExpanded || jobs.some((job) => job.targets.length > 0) ? (
                  <div className="mt-3 space-y-4">
                    {scope.source === "inherited-project" &&
                    jobs.some((job) => job.targets.length > 0) ? (
                      <p className="text-xs text-muted-foreground">{gt`Inherited from Projects`}</p>
                    ) : null}
                    {jobs
                      .filter((job) => !overrideRoleSet.has(job.id))
                      .map((job) => {
                        const rule = scope.rules[job.id];
                        return (
                          <div
                            key={job.id}
                            className="space-y-2 border-t border-border/60 pt-3 first:border-t-0 first:pt-0"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <h4 className="text-sm font-medium text-foreground">
                                {openCodeRoleLabel(job.id, m)}
                              </h4>
                              {renderRoleAction(job.id)}
                            </div>
                            {rule && !("strategy" in rule) ? (
                              <ModelChain items={rule.map(targetChipProps)} />
                            ) : null}
                            {data.options ? (
                              <EligibleOptionsDetails
                                data={data}
                                scopeId={scope.id}
                                roleId={job.id}
                              />
                            ) : null}
                          </div>
                        );
                      })}
                  </div>
                ) : null}
              </section>
            ) : null}
          </>
        ) : null}

        <details className="rounded-xl border border-border bg-card px-4 py-3">
          <summary className="cursor-pointer text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            {gt`Model catalog, provider switches and escalation ranking`}
          </summary>
          <div className="mt-3 space-y-4">
            <section className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {gt`Model catalog and provider switches`}
              </h4>
              <CatalogDetails data={data} />
            </section>
            <section className="space-y-1 border-t border-border/60 pt-3">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {gt`Escalation ranking snapshot`}
              </h4>
              <Lines
                values={
                  data.rank.status === "verified"
                    ? [
                        gt`Accepted ${{ date: data.rank.acceptedEt }}`,
                        gt`Expires ${{ date: data.rank.expiresEt }}`,
                      ]
                    : [
                        data.rank.status === "absent"
                          ? gt`No accepted ranking snapshot.`
                          : gt`Unavailable (no read-only rank CLI).`,
                      ]
                }
              />
            </section>
          </div>
        </details>

        <details className="rounded-xl border border-border px-4">
          <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            {gt`Router gaps`}
          </summary>
          <div className="pb-4">
            <Lines values={activeRouterGaps(data, m)} />
          </div>
        </details>
      </div>
    </div>
  );
}
