import {
  OPENCODE_ROUTING_ROLES,
  type RoleRoutingRole,
  type RoleRoutingScope,
  type RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import {
  activeRouterGaps,
  openCodeJobs,
  rolesForScope,
  rolesTiming,
  scopeLabel,
} from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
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
import {
  inheritedBoardRoleChoices,
  partitionSnapshotCoreRoles,
  roleCardAction,
} from "./rolesRedesign.logic";
import { ScopeActionsPanel } from "./ScopeActionsPanel";
import { PhoneScopeList, ScopeRail } from "./ScopeRail";
import {
  explicitOverrideRoleIds,
  formatRoleLabel,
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
      <summary className="flex min-h-11 cursor-pointer list-none flex-col items-start justify-between gap-1.5 md:min-h-0 sm:flex-row sm:items-center sm:gap-3 focus-visible:outline-2 focus-visible:outline-ring">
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

function RankingSnapshotLines({ rank }: { readonly rank: RoleRoutingView["rank"] }) {
  const gt = useGT();
  return (
    <Lines
      values={
        rank.status === "verified"
          ? [gt`Accepted ${{ date: rank.acceptedEt }}`, gt`Expires ${{ date: rank.expiresEt }}`]
          : [
              rank.status === "absent"
                ? gt`No accepted ranking snapshot.`
                : gt`Unavailable (no read-only rank CLI).`,
            ]
      }
    />
  );
}

function SharedCatalogDisclosure({ data }: { readonly data: RoleRoutingView }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <section className="rounded-xl border border-border bg-card px-4 py-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 text-left text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring md:min-h-0"
      >
        <span>{gt`Model catalog, provider switches and escalation ranking`}</span>
        <span aria-hidden="true" className="text-xs text-muted-foreground">
          {open ? "▴" : "▾"}
        </span>
      </button>
      {open ? (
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
            <RankingSnapshotLines rank={data.rank} />
          </section>
        </div>
      ) : null}
    </section>
  );
}

function RouterGapsDisclosure({ data }: { readonly data: RoleRoutingView }) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <section className="rounded-xl border border-border px-4">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 py-3 text-left text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span>{gt`Router gaps`}</span>
        <span aria-hidden="true" className="text-xs text-muted-foreground">
          {open ? "▴" : "▾"}
        </span>
      </button>
      {open ? (
        <div className="pb-4">
          <Lines values={activeRouterGaps(data, m)} />
        </div>
      ) : null}
    </section>
  );
}

function ScopeHeader({
  scope,
  data,
  inheritedBoardNames,
  overrideRoleIds,
  coreLabelById,
  canOpenScopeActions,
  scopeActionsOpen,
  onToggleScopeActions,
}: {
  readonly scope: RoleRoutingScope;
  readonly data: RoleRoutingView;
  readonly inheritedBoardNames: readonly string[];
  readonly overrideRoleIds: readonly RoleRoutingRole[];
  readonly coreLabelById: ReadonlyMap<RoleRoutingRole, string>;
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

  const singleOverrideLabel =
    overrideRoleIds.length === 1
      ? formatRoleLabel(overrideRoleIds[0]!, coreLabelById, m)
      : undefined;

  const badgeText = inherited
    ? gt`inherits Projects`
    : explicitSnapshot
      ? singleOverrideLabel !== undefined
        ? gt`Board snapshot · overrides ${{ role: singleOverrideLabel }}`
        : overrideRoleIds.length > 1
          ? gt`Board snapshot · ${{ count: overrideRoleIds.length }} overrides`
          : gt`Board snapshot · no overrides`
      : scope.source === "general"
        ? singleOverrideLabel !== undefined
          ? gt`Host scope · overrides ${{ role: singleOverrideLabel }}`
          : overrideRoleIds.length > 1
            ? gt`Host scope · ${{ count: overrideRoleIds.length }} overrides`
            : gt`Host scope · no overrides`
        : singleOverrideLabel !== undefined
          ? gt`Projects default · overrides ${{ role: singleOverrideLabel }}`
          : overrideRoleIds.length > 1
            ? gt`Projects default · ${{ count: overrideRoleIds.length }} overrides`
            : gt`Projects default · no overrides`;

  const breadcrumbText = inherited
    ? gt`Preset ${{ preset: scope.preset }} → Projects → ${{ scope: label }}`
    : explicitSnapshot
      ? scope.inheritsCoordinator
        ? gt`Preset ${{ preset: scope.preset }} → ${{ scope: label }} (own snapshot; coordinator follows Projects)`
        : gt`Preset ${{ preset: scope.preset }} → ${{ scope: label }} (own snapshot, does not follow later Projects edits)`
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
          size="sm-touch-md"
          aria-expanded={scopeActionsOpen}
          onClick={onToggleScopeActions}
        >
          {gt`Scope actions ▾`}
        </Button>
      ) : null}
    </header>
  );
}

function CompactRoleList({
  roles,
  scope,
  data,
  isPhone,
  isQueryPending,
  targetedRoleId,
  expandedRoleId,
  onToggleExpand,
  renderRoleAction,
  sourceBadgeText,
}: {
  readonly roles: readonly ReturnType<typeof rolesForScope>[number][];
  readonly scope: RoleRoutingScope;
  readonly data: RoleRoutingView;
  readonly isPhone: boolean;
  readonly isQueryPending: boolean;
  readonly targetedRoleId?: RoleRoutingRole | undefined;
  readonly expandedRoleId: string | null;
  readonly onToggleExpand: (roleId: string) => void;
  readonly renderRoleAction: (roleId: RoleRoutingRole) => ReactNode;
  readonly sourceBadgeText?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="divide-y divide-border rounded-xl border border-border bg-card">
      {roles.map((role) => {
        const expanded = expandedRoleId === role.id;
        return (
          <div key={role.id} id={`role-${role.id}`} className="min-w-0">
            <div className="flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-foreground">{role.label}</span>
                <Badge variant="outline" size="sm">
                  {roleStrategyLabel(scope, role.id, m)}
                </Badge>
                {sourceBadgeText ? (
                  <Badge variant="outline" size="sm">
                    {sourceBadgeText}
                  </Badge>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                <Button variant="ghost" size="sm-touch-md" onClick={() => onToggleExpand(role.id)}>
                  {expanded ? gt`Hide` : gt`Show`}
                </Button>
                {renderRoleAction(role.id)}
              </div>
            </div>
            {expanded ? (
              <div className="border-t border-border/60 bg-muted/15 px-3.5 py-3">
                <RoleSummaryBody scope={scope} role={role} catalog={data.catalog} />
                <RoleCardDisclosure
                  data={data}
                  scopeId={scope.id}
                  role={role}
                  isQueryPending={isQueryPending}
                  defaultOpen={isPhone && targetedRoleId === role.id}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function RolesLiveTab({
  data,
  scopes,
  scope,
  writes,
  undo,
  canValidateDraft,
  isPhone = false,
  isQueryPending = false,
  targetedRoleId,
  onClearRoleAnchor,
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
  readonly isPhone?: boolean;
  readonly isQueryPending?: boolean;
  readonly targetedRoleId?: RoleRoutingRole | undefined;
  readonly onClearRoleAnchor?: (() => void) | undefined;
  readonly onSelectScope: (scopeId: string) => void;
  readonly onOpenRoleEditor: (roleId: RoleRoutingRole) => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const targetKey = targetedRoleId ? `${scope?.id ?? ""}:${targetedRoleId}` : null;
  const [seenTargetKey, setSeenTargetKey] = useState<string | null>(targetKey);
  const [scopeActionsOpenFor, setScopeActionsOpenFor] = useState<string | null>(null);
  const [expandedRoleId, setExpandedRoleId] = useState<string | null>(() => targetedRoleId ?? null);
  const [openCodeExpanded, setOpenCodeExpanded] = useState(false);
  const [phoneScreen, setPhoneScreen] = useState<"list" | "detail">(() =>
    targetedRoleId ? "detail" : "list",
  );
  const [bannerRoleId, setBannerRoleId] = useState<RoleRoutingRole>("orchestrator");

  if (seenTargetKey !== targetKey) {
    setSeenTargetKey(targetKey);
    if (targetedRoleId) {
      setPhoneScreen("detail");
      setExpandedRoleId(targetedRoleId);
    }
  }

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
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">{gt`Escalation ranking snapshot`}</h3>
          <RankingSnapshotLines rank={data.rank} />
        </section>
        <RouterGapsDisclosure data={data} />
      </div>
    );
  }

  const inheritedBoards = scopes.filter(isInheritedScope);
  const inheritedBoardNames = inheritedBoards.map((board) => scopeLabel(board, m));
  const assignments = scope ? rolesForScope(scope, data.catalog, m) : [];
  const coreLabelById = new Map<RoleRoutingRole, string>(
    assignments.map((role) => [role.id, role.label]),
  );
  const jobs = scope ? openCodeJobs(scope, m, data.options) : [];
  const inherited = scope ? isInheritedScope(scope) : false;
  const explicitSnapshot = scope ? isExplicitBoardSnapshot(scope) : false;
  const overrideRoleIds = scope ? explicitOverrideRoleIds(scope) : [];
  const overrideRoleSet = new Set<RoleRoutingRole>(overrideRoleIds);
  const showSnapshotOverrideSplit = explicitSnapshot && overrideRoleIds.length > 0;
  const visibleJobs = showSnapshotOverrideSplit
    ? jobs.filter((job) => !overrideRoleSet.has(job.id))
    : jobs;
  const openCodeIsOpen = openCodeExpanded || visibleJobs.some((job) => job.targets.length > 0);

  const canWriteRole = !isPhone && Boolean(writes?.setRole);
  const canInspectRole = !isPhone && canValidateDraft && data.options !== null;
  const canOpenScopeActions = Boolean(
    !isPhone &&
    !inherited &&
    scope &&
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

  const { inheritedCoordinatorRoles, presetRoles } = partitionSnapshotCoreRoles({
    assignments,
    overrideRoleSet,
    inheritsCoordinator: Boolean(scope?.inheritsCoordinator),
  });

  const bannerRoleChoices = scope
    ? inheritedBoardRoleChoices({
        coreRoles: orderedCoreRoles.map((role) => ({ id: role.id, label: role.label })),
        openCodeRoles: OPENCODE_ROUTING_ROLES.map((id) => ({
          id,
          label: openCodeRoleLabel(id, m),
        })),
        options: data.options,
        scopeId: scope.id,
      })
    : [];
  const bannerRole = bannerRoleChoices.some((choice) => choice.id === bannerRoleId)
    ? bannerRoleId
    : bannerRoleChoices[0]?.id;

  const renderRoleAction = (roleId: RoleRoutingRole) => {
    const action = roleCardAction({
      isPhone,
      inherited,
      canWrite: canWriteRole,
      canInspect: canInspectRole,
    });
    if (action === "edit") {
      return (
        <Button variant="outline" size="sm-touch-md" onClick={() => onOpenRoleEditor(roleId)}>
          {gt`Edit`}
        </Button>
      );
    }
    if (action === "inspect") {
      return (
        <Button variant="ghost" size="sm-touch-md" onClick={() => onOpenRoleEditor(roleId)}>
          {gt`Inspect`}
        </Button>
      );
    }
    return null;
  };

  if (isPhone && phoneScreen === "list") {
    return (
      <div className="space-y-4">
        <TimingNotice />
        <PhoneScopeList
          scopes={scopes}
          deskScopeId={data.snapshot.desk?.scope}
          onSelectScope={(scopeId) => {
            onSelectScope(scopeId);
            setPhoneScreen("detail");
          }}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5 md:flex-row md:items-start">
      {!isPhone ? (
        <ScopeRail
          scopes={scopes}
          selectedScopeId={scope?.id}
          deskScopeId={data.snapshot.desk?.scope}
          onSelectScope={onSelectScope}
        />
      ) : null}
      <div className="min-w-0 flex-1 space-y-4">
        {isPhone ? (
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <button
              type="button"
              onClick={() => {
                setPhoneScreen("list");
                if (targetedRoleId) onClearRoleAnchor?.();
              }}
              className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span aria-hidden="true">‹</span>
              <span>{gt`Roles`}</span>
            </button>
          </div>
        ) : (
          <TimingNotice />
        )}

        {scope ? (
          <>
            <ScopeHeader
              scope={scope}
              data={data}
              inheritedBoardNames={inheritedBoardNames}
              overrideRoleIds={overrideRoleIds}
              coreLabelById={coreLabelById}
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
              <div className="space-y-2.5 rounded-xl border border-primary/25 bg-primary/6 px-3.5 py-2.5 text-sm text-foreground">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>
                    {gt`${{ scope: scopeLabel(scope, m) }} has no rules of its own. These are Projects' rules, live.`}
                  </span>
                  {!isPhone ? (
                    <button
                      type="button"
                      onClick={() => onSelectScope("project")}
                      className="font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {canWriteRole ? gt`Edit in Projects` : gt`View in Projects`}
                    </button>
                  ) : null}
                </div>
                {!isPhone && (canWriteRole || canInspectRole) && bannerRole ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={gt`Role to override or validate`}
                      value={bannerRole}
                      onChange={(event) => setBannerRoleId(event.target.value as RoleRoutingRole)}
                      className="min-h-8 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                    >
                      {bannerRoleChoices.map((choice) => (
                        <option key={choice.id} value={choice.id}>
                          {choice.label}
                        </option>
                      ))}
                    </select>
                    <Button
                      variant="outline"
                      size="sm-touch-md"
                      onClick={() => onOpenRoleEditor(bannerRole)}
                    >
                      {canWriteRole
                        ? gt`Add override for ${{ scope: scopeLabel(scope, m) }}`
                        : gt`Validate draft`}
                    </Button>
                  </div>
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
                              <RoleCardDisclosure
                                data={data}
                                scopeId={scope.id}
                                role={coreRole}
                                isQueryPending={isQueryPending}
                                defaultOpen={isPhone && targetedRoleId === coreRole.id}
                              />
                            </>
                          ) : rule && !("strategy" in rule) ? (
                            <ModelChain items={rule.map(targetChipProps)} />
                          ) : null}
                        </section>
                      );
                    })}
                  </div>
                </div>

                {inheritedCoordinatorRoles.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                      {gt`Inherited from Projects (${{ count: inheritedCoordinatorRoles.length }})`}
                    </p>
                    <CompactRoleList
                      roles={inheritedCoordinatorRoles}
                      scope={scope}
                      data={data}
                      isPhone={isPhone}
                      isQueryPending={isQueryPending}
                      targetedRoleId={targetedRoleId}
                      expandedRoleId={expandedRoleId}
                      onToggleExpand={(roleId) =>
                        setExpandedRoleId((current) => (current === roleId ? null : roleId))
                      }
                      renderRoleAction={renderRoleAction}
                      sourceBadgeText={gt`from Projects`}
                    />
                  </div>
                ) : null}

                {presetRoles.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                      {gt`Same as preset ${{ preset: scope.preset }} (${{
                        count: presetRoles.length,
                      }})`}
                    </p>
                    <CompactRoleList
                      roles={presetRoles}
                      scope={scope}
                      data={data}
                      isPhone={isPhone}
                      isQueryPending={isQueryPending}
                      targetedRoleId={targetedRoleId}
                      expandedRoleId={expandedRoleId}
                      onToggleExpand={(roleId) =>
                        setExpandedRoleId((current) => (current === roleId ? null : roleId))
                      }
                      renderRoleAction={renderRoleAction}
                    />
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="grid gap-3 xl:grid-cols-2">
                {orderedCoreRoles.map((role) => {
                  const fullWidth = role.id === "worker" || role.id === "escalation";
                  const inheritsFromProjects =
                    role.id === "orchestrator" && scope.inheritsCoordinator;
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
                          {roleStrategyLabel(scope, role.id, m)}
                        </Badge>
                        {inheritsFromProjects ? (
                          <Badge variant="outline" size="sm">
                            {gt`from Projects`}
                          </Badge>
                        ) : null}
                        <div className="flex-1" />
                        {renderRoleAction(role.id)}
                      </header>
                      <RoleSummaryBody scope={scope} role={role} catalog={data.catalog} />
                      <RoleCardDisclosure
                        data={data}
                        scopeId={scope.id}
                        role={role}
                        isQueryPending={isQueryPending}
                        defaultOpen={isPhone && targetedRoleId === role.id}
                      />
                    </section>
                  );
                })}
              </div>
            )}

            {visibleJobs.length > 0 ? (
              <section className="rounded-xl border border-border bg-card px-4 py-3">
                <button
                  type="button"
                  aria-expanded={openCodeIsOpen}
                  onClick={() => setOpenCodeExpanded((current) => !current)}
                  className="flex min-h-11 w-full cursor-pointer items-center justify-between text-left text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring md:min-h-0"
                >
                  <span>{gt`OpenCode job roles`}</span>
                  <span aria-hidden="true" className="text-xs text-muted-foreground">
                    {openCodeIsOpen ? "▴" : "▾"}
                  </span>
                </button>
                {openCodeIsOpen ? (
                  <div className="mt-3 space-y-4">
                    {scope.source === "inherited-project" &&
                    visibleJobs.some((job) => job.targets.length > 0) ? (
                      <p className="text-xs text-muted-foreground">{gt`Inherited from Projects`}</p>
                    ) : null}
                    {visibleJobs.map((job) => {
                      const rule = scope.rules[job.id];
                      return (
                        <div
                          key={job.id}
                          id={`role-${job.id}`}
                          className="space-y-2 border-t border-border/60 pt-3 first:border-t-0 first:pt-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <h4 className="text-sm font-medium text-foreground">
                                {openCodeRoleLabel(job.id, m)}
                              </h4>
                              {overrideRoleSet.has(job.id) ? (
                                <Badge variant="info" size="sm">
                                  {gt`override`}
                                </Badge>
                              ) : null}
                            </div>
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
                              isQueryPending={isQueryPending}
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

        <SharedCatalogDisclosure data={data} />
        <RouterGapsDisclosure data={data} />
      </div>
    </div>
  );
}
