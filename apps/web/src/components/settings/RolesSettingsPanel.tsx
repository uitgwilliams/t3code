import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  RoleRoutingScopeId,
  type EnvironmentId,
  type RoleRoutingRole,
  type RoleRoutingSetRoleInput,
  type RoleRoutingSetPresetInput,
  type RoleRoutingResetScopeInput,
  type RoleRoutingRollbackInput,
  type RoleRoutingScope,
  type RoleRoutingValidateDraftInput,
  type RoleRoutingValidateDraftResult,
  type RoleRoutingView,
} from "@t3tools/contracts";
import {
  activeRouterGaps,
  buildValidateDraftInput,
  draftTargetFromOption,
  formatStrategyRequirement,
  formatValidationError,
  initialRoleDraft,
  isOpenCodeRoutingRole,
  ladderNote,
  openCodeJobs,
  providerAvailabilityBadges,
  providersOffNote,
  resolveRoleRoutingCache,
  roleEligibleOptions,
  roleLadders,
  roleOptionKey,
  rolesCatalog,
  rolesForScope,
  rolesHistory,
  rolesSelection,
  rolesTiming,
  scopeLabel,
  scopeSources,
  type CachedRoleRoutingView,
  type RoleAvailabilityBadge,
  type RoleDraftState,
  type RoleOptionPresentation,
} from "@t3tools/client-runtime/state/server";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScopeDenied } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

const isValidScopeId = Schema.is(RoleRoutingScopeId);

function RoleButton({
  children,
  onClick,
  selected,
  expanded,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  selected?: boolean | undefined;
  expanded?: boolean | undefined;
  disabled?: boolean | undefined;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
      aria-expanded={expanded}
      className={cn(
        "min-h-11 min-w-11 max-w-full rounded-md border px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
        selected
          ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
          : "border-border hover:bg-accent",
      )}
    >
      {children}
    </button>
  );
}

function AvailabilityBadge({ badge }: { readonly badge: RoleAvailabilityBadge }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
        badge.status === "available"
          ? "border-success/35 bg-success/10 text-success-foreground"
          : badge.status === "unavailable"
            ? "border-destructive/35 bg-destructive/10 text-destructive"
            : "border-border bg-muted text-muted-foreground",
      )}
    >
      {badge.summary}
    </span>
  );
}

function Lines({ values }: { readonly values: readonly string[] }) {
  return (
    <ul className="space-y-1 text-sm text-muted-foreground">
      {[...new Set(values)].map((value) => (
        <li className="break-words" key={value}>
          {value}
        </li>
      ))}
    </ul>
  );
}

function RoleCard({
  title,
  children,
  id,
  action,
  headerRef,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
  headerRef?: ((element: HTMLElement | null) => void) | undefined;
  id?: string | undefined;
}) {
  return (
    <section id={id} className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4">
      <header
        ref={headerRef}
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2"
      >
        <h3 className="text-sm font-semibold">{title}</h3>
        {action}
      </header>
      {children}
    </section>
  );
}

type RoleId = ReturnType<typeof rolesForScope>[number]["id"];

function ReferenceLadders({ data, role }: { data: RoleRoutingView; role?: RoleId }) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Lines
      values={[
        m(ladderNote),
        ...(data.ladders === null
          ? [gt`Generic class ladders unavailable.`]
          : roleLadders(data, role)),
      ]}
    />
  );
}

function CatalogDetails({ data, role }: { data: RoleRoutingView; role?: RoleId }) {
  const gt = useGT();
  const m = useMessages();
  const availability = providerAvailabilityBadges(data, m);
  return (
    <div className="space-y-2">
      {availability ? (
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            {gt`Cached availability (read-only)`}
          </p>
          <ul className="flex flex-wrap gap-2">
            {availability.map((item) => (
              <li key={item.provider} className="flex items-center gap-1.5 text-xs">
                <span className="font-medium text-foreground">{item.providerLabel}</span>
                <AvailabilityBadge badge={item.badge} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <Lines
        values={[
          ...(availability === null
            ? [gt`Availability: Unknown (no non-mutating quota or eligibility read).`]
            : []),
          ...(data.catalog === null ? [gt`Model catalog unavailable.`] : []),
          ...rolesCatalog(data, m, role),
          data.providerSwitches === null
            ? gt`Configured provider switches unavailable.`
            : data.providerSwitches.length === 0
              ? gt`No providers configured off.`
              : gt`Configured off: ${{ providers: data.providerSwitches.join(", ") }}`,
          m(providersOffNote),
        ]}
      />
    </div>
  );
}

function OptionGroup({
  title,
  items,
  emptyText,
}: {
  readonly title: string;
  readonly items: readonly RoleOptionPresentation[];
  readonly emptyText: string;
}) {
  return (
    <div className="space-y-1.5">
      <h5 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h5>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <ul className="space-y-1.5">
          {items.map((item) => (
            <li
              key={item.key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-1.5 text-sm"
            >
              <div className="min-w-0">
                <p className="break-words font-medium text-foreground">{item.primary}</p>
                <p className="break-words text-xs text-muted-foreground">{item.detail}</p>
              </div>
              <AvailabilityBadge badge={item.availability} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EligibleOptionsDetails({
  data,
  scopeId,
  roleId,
}: {
  readonly data: RoleRoutingView;
  readonly scopeId: string;
  readonly roleId: RoleRoutingRole;
}) {
  const gt = useGT();
  const m = useMessages();
  if (data.options === null) {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`Eligible options unavailable on this router version.`}
      </p>
    );
  }
  if (data.options.scope !== scopeId) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {gt`Updating eligible options for this scope…`}
      </p>
    );
  }
  const eligible = roleEligibleOptions(data.options, roleId, m);
  if (!eligible) {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`No eligible options reported for this role.`}
      </p>
    );
  }
  return (
    <div className="space-y-3">
      {eligible.strategies.length > 0 ? (
        <div className="space-y-1">
          <h5 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`Strategies`}
          </h5>
          <ul className="space-y-1 text-sm text-muted-foreground">
            {eligible.strategies.map((strategy) => (
              <li key={strategy.id} className="break-words">
                <span className="font-medium text-foreground">{strategy.id}</span>
                {strategy.requirement ? `: ${strategy.requirement}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!isOpenCodeRoutingRole(roleId) ? (
        <OptionGroup
          title={gt`Auto-adopt (@tier)`}
          items={eligible.tierTargets}
          emptyText={gt`No symbolic tier targets available in the current catalog.`}
        />
      ) : null}
      <OptionGroup
        title={gt`Pinned models`}
        items={eligible.pinnedTargets}
        emptyText={gt`No pinned model targets available in the current catalog.`}
      />
    </div>
  );
}

type WriteResult = "saved" | "conflict" | "failed";
type WriteStatus = WriteResult | "idle" | "saving";
interface RoleWrites {
  readonly setRole?: (input: RoleRoutingSetRoleInput) => Promise<WriteResult>;
  readonly setPreset?: (input: RoleRoutingSetPresetInput) => Promise<WriteResult>;
  readonly resetScope?: (input: RoleRoutingResetScopeInput) => Promise<WriteResult>;
  readonly rollback?: (input: RoleRoutingRollbackInput) => Promise<WriteResult>;
}

function writeResult(
  result:
    | { readonly _tag: "Success" }
    | {
        readonly _tag: "Failure";
        readonly cause: Cause.Cause<unknown>;
      },
): WriteResult {
  if (result._tag === "Success") return "saved";
  const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    (error._tag === "RoleRoutingRevisionConflictError" ||
      error._tag === "RoleRoutingRankConflictError")
  )
    return "conflict";
  return "failed";
}

function SaveStatus({ status, onRefresh }: { status: WriteStatus; onRefresh: () => void }) {
  const gt = useGT();
  if (status === "saved") return <p role="status" className="text-sm">{gt`Roles updated.`}</p>;
  if (status === "failed" || status === "conflict") {
    return (
      <div role="alert" className="space-y-2 text-sm text-destructive">
        <p>
          {status === "conflict"
            ? gt`Roles changed elsewhere. Review the reloaded configuration before trying again.`
            : gt`Could not confirm the change. Reload Roles to check the current configuration.`}
        </p>
        <RoleButton onClick={onRefresh}>{gt`Reload Roles`}</RoleButton>
      </div>
    );
  }
  return null;
}

function ChangeReason({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const gt = useGT();
  return (
    <label className="block text-xs font-medium text-muted-foreground">
      {gt`Reason`}
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        maxLength={4096}
        className="mt-1 block w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm text-foreground"
      />
    </label>
  );
}

type DraftValidationView =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | { readonly status: "failed" }
  | { readonly status: "done"; readonly result: RoleRoutingValidateDraftResult };

function RoleDraftEditor({
  canValidate,
  onValidateDraft,
  scope,
  data,
  roleId,
  onSave,
  onRefresh,
}: {
  readonly canValidate: boolean;
  readonly onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>;
  readonly scope: RoleRoutingScope;
  readonly data: RoleRoutingView;
  readonly roleId: RoleRoutingRole;
  readonly onSave?: RoleWrites["setRole"];
  readonly onRefresh?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const roleOptions = data.options?.scope === scope.id ? data.options.roles[roleId] : undefined;
  const openCode = isOpenCodeRoutingRole(roleId);
  const draftKey = onSave ? `${scope.id}:${roleId}` : `${scope.id}:${scope.hashPrefix}:${roleId}`;
  const [reason, setReason] = useState("");
  const [saveStatus, setSaveStatus] = useState<WriteStatus>("idle");
  const initialDraft = initialRoleDraft(scope, roleId, roleOptions);
  const [draftState, setDraftState] = useState<{
    readonly key: string;
    readonly draft: RoleDraftState;
  } | null>(null);
  const [validation, setValidation] = useState<{
    readonly key: string;
    readonly state: DraftValidationView;
  }>({ key: draftKey, state: { status: "idle" } });

  const draft = draftState?.key === draftKey ? draftState.draft : initialDraft;
  const validationState: DraftValidationView =
    validation.key === draftKey ? validation.state : { status: "idle" };

  if (data.options === null || data.options.scope !== scope.id || !roleOptions) {
    return null;
  }

  const eligible = roleEligibleOptions(data.options, roleId, m);
  if (!eligible) return null;

  const optionByKey = new Map(roleOptions.targets.map((target) => [roleOptionKey(target), target]));

  const updateDraft = (next: RoleDraftState) => {
    setDraftState({ key: draftKey, draft: next });
    setValidation({ key: draftKey, state: { status: "idle" } });
    if (saveStatus === "saved") setSaveStatus("idle");
  };

  const runValidate = async () => {
    const pending = { key: draftKey, state: { status: "checking" } } as const;
    setValidation(pending);
    const input = buildValidateDraftInput(scope, roleId, draft);
    const result = await onValidateDraft(input);
    const next: DraftValidationView =
      result !== null ? { status: "done", result } : { status: "failed" };
    setValidation((previous) => (previous === pending ? { key: draftKey, state: next } : previous));
  };

  const runSave = async () => {
    if (!onSave || data.snapshot.status !== "available" || !reason.trim()) return;
    const input = buildValidateDraftInput(scope, roleId, draft);
    const rule = input.overrides[roleId];
    if (!rule) return;
    setSaveStatus("saving");
    const result = await onValidateDraft(input);
    setValidation({
      key: draftKey,
      state: result === null ? { status: "failed" } : { status: "done", result },
    });
    if (result?.status !== "valid") {
      setSaveStatus("idle");
      return;
    }
    const outcome = await onSave({
      scope: scope.id,
      role: roleId,
      rule,
      reason: reason.trim(),
      expectRevision: data.snapshot.revision,
    });
    setSaveStatus(outcome);
    if (outcome === "saved") {
      setDraftState(null);
      setReason("");
    }
  };

  const strategyChoices = roleOptions.strategies;
  const currentStrategyMissing =
    draft.mode === "strategy" && !strategyChoices.includes(draft.strategy as never);
  const selectedStrategyRequirement =
    draft.mode === "strategy"
      ? formatStrategyRequirement(
          draft.strategy,
          roleOptions.strategyRequirements?.[
            draft.strategy as keyof typeof roleOptions.strategyRequirements
          ],
          m,
        )
      : undefined;

  return (
    <fieldset
      disabled={saveStatus === "saving"}
      className="min-w-0 space-y-3 rounded-lg border border-border/80 bg-muted/20 p-3"
    >
      <div className="space-y-1">
        <h4 className="text-sm font-medium">
          {onSave ? gt`Edit role` : gt`Draft validation (read-only)`}
        </h4>
        <p className="text-xs text-muted-foreground">
          {onSave
            ? gt`Applies to new unbound work only.`
            : gt`Check a candidate rule against the live router without saving changes.`}
        </p>
      </div>
      {strategyChoices.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          <RoleButton
            selected={draft.mode === "strategy"}
            onClick={() =>
              updateDraft({
                mode: "strategy",
                strategy: draft.mode === "strategy" ? draft.strategy : strategyChoices[0]!,
              })
            }
          >
            {gt`Strategy`}
          </RoleButton>
          <RoleButton
            selected={draft.mode === "targets"}
            onClick={() =>
              updateDraft({
                mode: "targets",
                targets:
                  draft.mode === "targets"
                    ? draft.targets
                    : roleOptions.targets[0]
                      ? [draftTargetFromOption(roleOptions.targets[0], openCode)]
                      : [],
              })
            }
          >
            {gt`Ordered targets (1–4)`}
          </RoleButton>
        </div>
      ) : null}

      {draft.mode === "strategy" ? (
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-muted-foreground">
            {gt`Strategy`}
            <select
              aria-label={gt`Draft strategy`}
              value={draft.strategy}
              onChange={(event) => updateDraft({ mode: "strategy", strategy: event.target.value })}
              className="mt-1 block w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm text-foreground"
            >
              {currentStrategyMissing ? (
                <option value={draft.strategy}>{draft.strategy}</option>
              ) : null}
              {strategyChoices.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {selectedStrategyRequirement ? (
            <p className="text-xs text-muted-foreground">{selectedStrategyRequirement}</p>
          ) : null}
        </div>
      ) : (
        <div className="space-y-2">
          {draft.targets.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {gt`No targets selected. Add a target or validate to see the router error.`}
            </p>
          ) : null}
          {draft.targets.map((target, index) => {
            const key = roleOptionKey(target);
            const matchedOption = optionByKey.get(key);
            const offered = matchedOption?.offeredEfforts ?? null;
            return (
              <div
                key={target.id}
                className="space-y-2 rounded-md border border-border/70 bg-background p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {gt`Target #${{ number: index + 1 }}`}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    <RoleButton
                      disabled={index === 0}
                      onClick={() => {
                        const next = [...draft.targets];
                        const [moved] = next.splice(index, 1);
                        if (moved) next.splice(index - 1, 0, moved);
                        updateDraft({ mode: "targets", targets: next });
                      }}
                    >
                      {gt`Up`}
                    </RoleButton>
                    <RoleButton
                      disabled={index === draft.targets.length - 1}
                      onClick={() => {
                        const next = [...draft.targets];
                        const [moved] = next.splice(index, 1);
                        if (moved) next.splice(index + 1, 0, moved);
                        updateDraft({ mode: "targets", targets: next });
                      }}
                    >
                      {gt`Down`}
                    </RoleButton>
                    <RoleButton
                      onClick={() => {
                        updateDraft({
                          mode: "targets",
                          targets: draft.targets.filter((_, itemIndex) => itemIndex !== index),
                        });
                      }}
                    >
                      {gt`Remove`}
                    </RoleButton>
                  </div>
                </div>
                <select
                  aria-label={gt`Target #${{ number: index + 1 }} model`}
                  value={key}
                  onChange={(event) => {
                    const selected = optionByKey.get(event.target.value);
                    if (!selected) return;
                    const next = draft.targets.map((item, itemIndex) =>
                      itemIndex === index ? draftTargetFromOption(selected, openCode) : item,
                    );
                    updateDraft({ mode: "targets", targets: next });
                  }}
                  className="block w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm text-foreground"
                >
                  {!matchedOption ? (
                    <option value={key}>{`${target.provider} · ${target.model}`}</option>
                  ) : null}
                  {eligible.tierTargets.length > 0 ? (
                    <optgroup label={gt`Auto-adopt (@tier)`}>
                      {eligible.tierTargets.map((item) => (
                        <option key={item.key} value={item.key}>
                          {`${item.primary} (${item.availability.label})`}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  {eligible.pinnedTargets.length > 0 ? (
                    <optgroup label={gt`Pinned models`}>
                      {eligible.pinnedTargets.map((item) => (
                        <option key={item.key} value={item.key}>
                          {`${item.primary} (${item.availability.label})`}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                </select>
                {offered === null ? (
                  <p className="text-xs text-muted-foreground">{gt`Effort: null`}</p>
                ) : openCode ? (
                  <label className="block text-xs text-muted-foreground">
                    {gt`Variant`}
                    <select
                      aria-label={gt`Target #${{ number: index + 1 }} variant`}
                      value={target.variant ?? ""}
                      onChange={(event) => {
                        const next = draft.targets.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, variant: event.target.value || null }
                            : item,
                        );
                        updateDraft({ mode: "targets", targets: next });
                      }}
                      className="mt-1 block w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                    >
                      {offered.map((variant) => (
                        <option key={variant} value={variant}>
                          {variant}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : offered.length > 0 && target.effort !== null ? (
                  <div className="grid grid-cols-3 gap-2">
                    {(["min", "default", "max"] as const).map((bound) => (
                      <label key={bound} className="block text-xs text-muted-foreground">
                        {bound === "min"
                          ? gt`Min effort`
                          : bound === "default"
                            ? gt`Default effort`
                            : gt`Max effort`}
                        <select
                          aria-label={
                            bound === "min"
                              ? gt`Target #${{ number: index + 1 }} min effort`
                              : bound === "default"
                                ? gt`Target #${{ number: index + 1 }} default effort`
                                : gt`Target #${{ number: index + 1 }} max effort`
                          }
                          value={target.effort![bound]}
                          onChange={(event) => {
                            const next = draft.targets.map((item, itemIndex) =>
                              itemIndex === index && item.effort !== null
                                ? {
                                    ...item,
                                    effort: { ...item.effort, [bound]: event.target.value },
                                  }
                                : item,
                            );
                            updateDraft({ mode: "targets", targets: next });
                          }}
                          className="mt-1 block w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                        >
                          {offered.map((level) => (
                            <option key={level} value={level}>
                              {level}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
          <RoleButton
            disabled={draft.targets.length >= 4 || roleOptions.targets.length === 0}
            onClick={() => {
              const first = roleOptions.targets[0];
              if (!first) return;
              updateDraft({
                mode: "targets",
                targets: [...draft.targets, draftTargetFromOption(first, openCode)],
              });
            }}
          >
            {gt`Add fallback target`}
          </RoleButton>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <RoleButton
          disabled={!canValidate || validationState.status === "checking"}
          onClick={() => void runValidate()}
        >
          {validationState.status === "checking" ? gt`Validating…` : gt`Validate draft`}
        </RoleButton>
        <RoleButton
          onClick={() => {
            setDraftState(null);
            setValidation({ key: draftKey, state: { status: "idle" } });
          }}
        >
          {gt`Reset draft`}
        </RoleButton>
      </div>

      {onSave ? (
        <>
          <ChangeReason value={reason} onChange={setReason} />
          <RoleButton
            disabled={!canValidate || !reason.trim() || validationState.status === "checking"}
            onClick={() => void runSave()}
          >
            {saveStatus === "saving" ? gt`Saving…` : gt`Save role`}
          </RoleButton>
        </>
      ) : null}
      {onRefresh ? <SaveStatus status={saveStatus} onRefresh={onRefresh} /> : null}
      {validationState.status === "failed" ? (
        <p role="alert" className="text-sm text-destructive">
          {gt`Could not validate draft on this environment.`}
        </p>
      ) : validationState.status === "done" ? (
        validationState.result.status === "valid" ? (
          <p role="status" className="text-sm text-success-foreground">
            {gt`Draft is valid for this scope.`}
          </p>
        ) : validationState.result.status === "invalid" ? (
          <ul role="alert" className="space-y-1 text-sm text-destructive">
            {validationState.result.errors.map((error) => (
              <li key={`${error.code}:${error.detail}`} className="break-words">
                {formatValidationError(error, m)}
              </li>
            ))}
          </ul>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {validationState.result.reason === "router-gap-draft-validation"
              ? gt`Draft validation is unavailable on this router version.`
              : gt`The router did not return a valid draft validation response.`}
          </p>
        )
      ) : null}
    </fieldset>
  );
}

function revealInspection(header: HTMLElement | null) {
  header?.scrollIntoView({ block: "nearest" });
}

function RoleAssignmentCard({
  canValidateDraft,
  onValidateDraft,
  scope,
  data,
  role,
  open,
  selectAnchor,
  onSave,
  onRefresh,
}: {
  canValidateDraft: boolean;
  onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>;
  scope: RoleRoutingScope;
  data: RoleRoutingView;
  role: ReturnType<typeof rolesForScope>[number];
  open: boolean;
  selectAnchor: (hash: string) => void;
  onSave?: RoleWrites["setRole"];
  onRefresh: () => void;
}) {
  const gt = useGT();
  const anchor = `role-${role.id}`;
  return (
    <div className={cn("min-w-0", open && "xl:col-span-2")}>
      <RoleCard
        id={anchor}
        title={open ? gt`${{ role: role.label }} inspection` : role.label}
        headerRef={open ? revealInspection : undefined}
        action={
          <RoleButton expanded={open} onClick={() => selectAnchor(open ? "" : anchor)}>
            {open ? gt`Close inspection` : gt`Inspect role`}
          </RoleButton>
        }
      >
        {open ? (
          <div className="grid gap-4 border-t border-border pt-3 xl:grid-cols-2">
            <div className="min-w-0 space-y-4">
              <section className="space-y-1">
                <h4 className="text-sm font-medium">{gt`Configured targets`}</h4>
                <Lines
                  values={[
                    ...role.configured,
                    gt`Effort resolution is context-dependent at pick time.`,
                  ]}
                />
              </section>
              <section className="space-y-2">
                <h4 className="text-sm font-medium">{gt`Eligible options`}</h4>
                <EligibleOptionsDetails data={data} scopeId={scope.id} roleId={role.id} />
              </section>
              <RoleDraftEditor
                key={`${scope.id}:${role.id}`}
                onSave={onSave}
                onRefresh={onRefresh}
                canValidate={canValidateDraft}
                onValidateDraft={onValidateDraft}
                scope={scope}
                data={data}
                roleId={role.id}
              />
              <section className="space-y-1">
                <h4 className="text-sm font-medium">{gt`Generic class ladders`}</h4>
                <ReferenceLadders data={data} role={role.id} />
              </section>
            </div>
            <div className="min-w-0 space-y-4">
              <section className="space-y-1">
                <h4 className="text-sm font-medium">{gt`Conditional runtime routes`}</h4>
                <Lines values={role.conditional} />
              </section>
              <section className="space-y-2">
                <h4 className="text-sm font-medium">{gt`Model catalog and provider switches`}</h4>
                <CatalogDetails data={data} role={role.id} />
                <h5 className="text-sm font-medium">{gt`Static routing rules`}</h5>
                <Lines values={role.staticRules} />
              </section>
            </div>
          </div>
        ) : (
          <Lines values={role.summary} />
        )}
      </RoleCard>
    </div>
  );
}

type HistoryRow = NonNullable<RoleRoutingView["history"]>[number];

function RestoreScope({
  row,
  scope,
  revision,
  label,
  onRestore,
  onRefresh,
}: {
  row: HistoryRow;
  scope: RoleRoutingScope;
  revision: number;
  label: string;
  onRestore: NonNullable<RoleWrites["rollback"]>;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const [reason, setReason] = useState("");
  const [status, setStatus] = useState<WriteStatus>("idle");
  if (!row.restore) return null;
  const { before } = row.restore;
  const inheritedFrom = scope.id.startsWith("project:") ? gt`Projects` : gt`Router defaults`;
  const restore = async () => {
    setStatus("saving");
    const outcome = await onRestore({
      scope: scope.id,
      expectRevision: revision,
      auditId: row.auditId,
      reason: reason.trim(),
    });
    setStatus(outcome);
    if (outcome === "saved") setReason("");
  };
  return (
    <details className="space-y-2 rounded-md border border-border px-3 py-2">
      <summary className="cursor-pointer text-sm font-medium">{label}</summary>
      {before === null ? (
        <p className="text-sm">{gt`Reverts to inheriting ${{ parent: inheritedFrom }}.`}</p>
      ) : null}
      <div className="grid gap-2 md:grid-cols-2">
        <div className="min-w-0">
          <h5 className="text-xs font-medium">{gt`Current scope`}</h5>
          <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs">
            {JSON.stringify(scope.explicitEntry ?? null, null, 2)}
          </pre>
        </div>
        <div className="min-w-0">
          <h5 className="text-xs font-medium">{gt`Scope after restore`}</h5>
          <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs">
            {JSON.stringify(before, null, 2)}
          </pre>
        </div>
      </div>
      <fieldset disabled={status === "saving"} className="min-w-0 space-y-2">
        <ChangeReason value={reason} onChange={setReason} />
        <RoleButton disabled={!reason.trim()} onClick={() => void restore()}>
          {status === "saving" ? gt`Saving…` : gt`Restore scope`}
        </RoleButton>
      </fieldset>
      <SaveStatus status={status} onRefresh={onRefresh} />
    </details>
  );
}

function ScopeWriteControls({
  scope,
  revision,
  writes,
  undo,
  onRefresh,
}: {
  scope: RoleRoutingScope;
  revision: number;
  writes: RoleWrites;
  undo: HistoryRow | undefined;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const [reason, setReason] = useState("");
  const [preset, setPreset] = useState(scope.preset);
  const [status, setStatus] = useState<WriteStatus>("idle");
  const apply = async (action: "preset" | "reset") => {
    const input = { scope: scope.id, expectRevision: revision, reason: reason.trim() };
    setStatus("saving");
    const outcome =
      action === "preset"
        ? await writes.setPreset?.({ ...input, preset })
        : await writes.resetScope?.(input);
    setStatus(outcome ?? "failed");
    if (outcome === "saved") setReason("");
  };
  return (
    <div className="space-y-3 border-t border-border pt-3">
      {writes.setPreset || writes.resetScope ? (
        <fieldset disabled={status === "saving"} className="min-w-0 space-y-2">
          {writes.setPreset ? (
            <label className="block text-xs font-medium text-muted-foreground">
              {gt`Preset`}
              <select
                value={preset}
                onChange={(event) =>
                  setPreset(event.target.value === "neon-orch" ? "neon-orch" : "current")
                }
                className="mt-1 block w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm text-foreground"
              >
                <option value="current">current</option>
                <option value="neon-orch">neon-orch</option>
              </select>
            </label>
          ) : null}
          <ChangeReason value={reason} onChange={setReason} />
          <div className="flex flex-wrap gap-2">
            {writes.setPreset ? (
              <RoleButton disabled={!reason.trim()} onClick={() => void apply("preset")}>
                {gt`Apply preset`}
              </RoleButton>
            ) : null}
            {writes.resetScope ? (
              <RoleButton disabled={!reason.trim()} onClick={() => void apply("reset")}>
                {gt`Reset scope`}
              </RoleButton>
            ) : null}
          </div>
        </fieldset>
      ) : null}
      <SaveStatus status={status} onRefresh={onRefresh} />
      {undo && writes.rollback ? (
        <RestoreScope
          key={undo.auditId}
          row={undo}
          scope={scope}
          revision={revision}
          label={gt`Undo last change`}
          onRestore={writes.rollback}
          onRefresh={onRefresh}
        />
      ) : null}
    </div>
  );
}

export function RolesSettingsContent(props: {
  environmentLabel: string;
  requestedScope: string | undefined;
  hash: string;
  data: RoleRoutingView | null;
  error: string | null;
  denied: boolean;
  canValidateDraft: boolean;
  onRefresh: () => void;
  writes?: RoleWrites;
  onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>;
  selectScope: (scope: string) => void;
  selectAnchor: (hash: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const data = props.denied ? null : props.data;
  const hash = props.hash.replace(/^#/, "");
  const requestedRole = hash.startsWith("role-") ? hash.slice(5) : undefined;
  const selection = data && rolesSelection(data, props.requestedScope, requestedRole);
  const scope = selection && selection.scope;
  const snapshot = data?.snapshot.status === "available" ? data.snapshot : undefined;
  const writes =
    data?.writeSupported && snapshot && !snapshot.invalid && !snapshot.handEdited
      ? props.writes
      : undefined;
  const historyById = new Map(data?.history?.map((row) => [row.auditId, row]) ?? []);
  const undo = scope?.lastAuditId ? historyById.get(scope.lastAuditId) : undefined;
  const assignments = scope ? rolesForScope(scope, data?.catalog ?? null, m) : [];
  const jobs = scope ? openCodeJobs(scope, m, data?.options ?? null) : [];
  return (
    <SettingsPageContainer>
      <SettingsSection
        id="roles"
        variant="plain"
        title={gt`Roles`}
        description={gt`Inspect model routing on ${{ environment: props.environmentLabel }}.`}
      >
        <div className="space-y-4 px-3 sm:px-4">
          {!data ? (
            <p role="status" className="text-sm text-muted-foreground">
              {props.error || props.denied
                ? gt`Could not read Roles from this environment.`
                : gt`Loading Roles…`}
            </p>
          ) : (
            <>
              <nav className="flex flex-wrap gap-2" aria-label={gt`Roles view`}>
                <RoleButton
                  selected={hash !== "history"}
                  onClick={() => props.selectAnchor("")}
                >{gt`Overview`}</RoleButton>
                <RoleButton
                  selected={hash === "history"}
                  onClick={() => props.selectAnchor("history")}
                >{gt`Config History`}</RoleButton>
                <RoleButton onClick={props.onRefresh}>{gt`Refresh`}</RoleButton>
              </nav>
              {selection?.scopeFallback ? (
                <p
                  role="status"
                  className="text-sm text-muted-foreground"
                >{gt`This scope is unavailable. Showing General.`}</p>
              ) : null}
              {selection?.roleFallback ? (
                <p
                  role="status"
                  className="text-sm text-muted-foreground"
                >{gt`This role is unavailable. Showing the Roles overview.`}</p>
              ) : null}
              {hash === "history" ? (
                <RoleCard id="history" title={gt`Config History`}>
                  {data.history === null || data.history.length === 0 ? (
                    <Lines
                      values={[
                        data.history === null
                          ? gt`Config history unavailable.`
                          : gt`No config history yet.`,
                      ]}
                    />
                  ) : (
                    <ol className="divide-y divide-border">
                      {rolesHistory(data.history, m).map((entry) => {
                        const row = historyById.get(entry.id);
                        const target = snapshot?.scopes.find(({ id }) => id === row?.scope);
                        return (
                          <li key={entry.id} className="space-y-1 py-3 break-words">
                            <h4 className="text-sm font-medium">{entry.operation}</h4>
                            <Lines values={[entry.metadata, entry.detail]} />
                            {row && target && snapshot && writes?.rollback ? (
                              <RestoreScope
                                row={row}
                                scope={target}
                                revision={snapshot.revision}
                                label={gt`Restore`}
                                onRestore={writes.rollback}
                                onRefresh={props.onRefresh}
                              />
                            ) : null}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </RoleCard>
              ) : (
                <>
                  <aside className="space-y-2 rounded-xl border border-primary/25 bg-primary/6 px-4 py-3">
                    <h3 className="text-sm font-semibold">{gt`When routing rules take effect`}</h3>
                    <Lines values={rolesTiming.map((text) => m(text))} />
                  </aside>
                  {data.snapshot.status === "unavailable" ? (
                    <>
                      <RoleCard title={gt`Roles snapshot unavailable`}>
                        <Lines
                          values={[
                            data.snapshot.reason === "router-gap-pure-read-only-show"
                              ? gt`Router Gap #1: pure read-only show required.`
                              : gt`The router did not return a valid read-only snapshot.`,
                          ]}
                        />
                      </RoleCard>
                      <RoleCard title={gt`Model catalog and provider switches`}>
                        <CatalogDetails data={data} />
                      </RoleCard>
                      <RoleCard title={gt`Generic class ladders`}>
                        <ReferenceLadders data={data} />
                      </RoleCard>
                    </>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-2" aria-label={gt`Routing scope`}>
                        {selection?.scopes.map((item) => (
                          <RoleButton
                            key={item.id}
                            selected={item.id === scope?.id}
                            onClick={() => props.selectScope(item.id)}
                          >
                            <span className="block truncate">{scopeLabel(item, m)}</span>
                          </RoleButton>
                        ))}
                      </div>
                      {scope ? (
                        <RoleCard title={scopeLabel(scope, m)}>
                          <Lines
                            values={[
                              m(scopeSources[scope.source]),
                              scope.preset,
                              gt`Revision ${{ revision: data.snapshot.revision }} · Live scope hash ${{ hash: scope.hashPrefix }}`,
                              data.snapshot.desk
                                ? gt`Desk resolves from ${{ scope: data.snapshot.desk.scope }} · Live scope hash ${{ hash: data.snapshot.desk.hashPrefix }}`
                                : gt`Desk resolution unavailable.`,
                              ...(data.activeBindings
                                ? [
                                    gt`Active work bindings: ${{ count: data.activeBindings.filter((binding) => binding.scope === scope.id).length }}`,
                                  ]
                                : []),
                              ...(scope.inheritsCoordinator
                                ? [gt`Inherits the Projects coordinator cutover.`]
                                : []),
                              ...(data.snapshot.invalid
                                ? [
                                    gt`Invalid roles config. Defaults are active and the Neon reserve remains armed.`,
                                  ]
                                : data.snapshot.handEdited
                                  ? [
                                      gt`Roles config differs from its audit history. With current and a Claude-first orchestrator, the Neon reserve is released.`,
                                    ]
                                  : []),
                            ]}
                          />
                          {writes &&
                          (writes.setPreset || writes.resetScope || (undo && writes.rollback)) ? (
                            <ScopeWriteControls
                              key={scope.id}
                              scope={scope}
                              revision={data.snapshot.revision}
                              writes={writes}
                              undo={undo?.scope === scope.id ? undo : undefined}
                              onRefresh={props.onRefresh}
                            />
                          ) : null}
                        </RoleCard>
                      ) : null}
                      {scope ? (
                        <div className="grid gap-3 xl:grid-cols-2">
                          {assignments.map((role) => (
                            <RoleAssignmentCard
                              key={role.id}
                              canValidateDraft={props.canValidateDraft}
                              onValidateDraft={props.onValidateDraft}
                              scope={scope}
                              data={data}
                              role={role}
                              open={selection?.role === role.id}
                              selectAnchor={props.selectAnchor}
                              onSave={writes?.setRole}
                              onRefresh={props.onRefresh}
                            />
                          ))}
                        </div>
                      ) : null}
                      {jobs.length > 0 && scope ? (
                        <RoleCard title={gt`OpenCode job roles`}>
                          {scope.source === "inherited-project" &&
                          jobs.some((job) => job.targets.length > 0) ? (
                            <Lines values={[gt`Inherited from Projects`]} />
                          ) : null}
                          {jobs.map((job) => (
                            <div key={job.id} className="space-y-2">
                              <h4 className="text-sm font-medium">{job.id}</h4>
                              {job.targets.length > 0 ? <Lines values={job.targets} /> : null}
                              {data.options ? (
                                <EligibleOptionsDetails
                                  data={data}
                                  scopeId={scope.id}
                                  roleId={job.id}
                                />
                              ) : null}
                              {writes?.setRole ? (
                                <RoleDraftEditor
                                  key={`${scope.id}:${job.id}`}
                                  canValidate={props.canValidateDraft}
                                  onValidateDraft={props.onValidateDraft}
                                  onSave={writes.setRole}
                                  onRefresh={props.onRefresh}
                                  scope={scope}
                                  data={data}
                                  roleId={job.id}
                                />
                              ) : null}
                            </div>
                          ))}
                        </RoleCard>
                      ) : null}
                      <RoleCard title={gt`Model catalog and provider switches`}>
                        <CatalogDetails data={data} />
                      </RoleCard>
                    </>
                  )}
                  <RoleCard title={gt`Escalation ranking snapshot`}>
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
                  </RoleCard>
                  <details className="rounded-xl border border-border px-4">
                    <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{gt`Router gaps`}</summary>
                    <div className="pb-4">
                      <Lines values={activeRouterGaps(data, m)} />
                    </div>
                  </details>
                </>
              )}
            </>
          )}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export function RolesSettingsPanel(props: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  requestedScope: string | undefined;
  hash: string;
  selectScope: (scope: string) => void;
  selectAnchor: (hash: string) => void;
}) {
  const m = useMessages();
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthOrchestrationReadScope);
  const canValidateDraft = useAtomValue(
    serverEnvironment.validateRolesDraft.permissionAtom(props.environmentId),
  );
  const validateDraft = useAtomCommand(serverEnvironment.validateRolesDraft, {
    reportFailure: false,
  });
  const setRole = useAtomCommand(serverEnvironment.setRoleRoutingRole, { reportFailure: false });
  const setPreset = useAtomCommand(serverEnvironment.setRoleRoutingPreset, {
    reportFailure: false,
  });
  const resetScope = useAtomCommand(serverEnvironment.resetRoleRoutingScope, {
    reportFailure: false,
  });
  const rollback = useAtomCommand(serverEnvironment.rollbackRoleRouting, { reportFailure: false });
  const canSetRole = useAtomValue(
    serverEnvironment.setRoleRoutingRole.permissionAtom(props.environmentId),
  );
  const canSetPreset = useAtomValue(
    serverEnvironment.setRoleRoutingPreset.permissionAtom(props.environmentId),
  );
  const canReset = useAtomValue(
    serverEnvironment.resetRoleRoutingScope.permissionAtom(props.environmentId),
  );
  const canRollback = useAtomValue(
    serverEnvironment.rollbackRoleRouting.permissionAtom(props.environmentId),
  );
  const queryScope =
    props.requestedScope && isValidScopeId(props.requestedScope) ? props.requestedScope : undefined;
  const query = useEnvironmentQuery(
    denied
      ? null
      : serverEnvironment.roles({
          environmentId: props.environmentId,
          input: queryScope ? { scope: queryScope } : {},
        }),
    m,
  );
  const [cached, setCached] = useState<CachedRoleRoutingView<EnvironmentId> | null>(null);
  const { nextCache, visibleData: data } = resolveRoleRoutingCache(cached, {
    environmentId: props.environmentId,
    denied,
    data: query.data,
    error: query.error,
  });
  if (nextCache !== cached) {
    setCached(nextCache);
  }
  const finishWrite = (response: Parameters<typeof writeResult>[0]) => {
    const result = writeResult(response);
    if (result === "saved" || result === "conflict") query.refresh();
    return result;
  };
  const environmentId = props.environmentId;
  const writes: RoleWrites | undefined =
    canSetRole || canSetPreset || canReset || canRollback
      ? {
          ...(canSetRole
            ? { setRole: async (input) => finishWrite(await setRole({ environmentId, input })) }
            : {}),
          ...(canSetPreset
            ? { setPreset: async (input) => finishWrite(await setPreset({ environmentId, input })) }
            : {}),
          ...(canReset
            ? {
                resetScope: async (input) =>
                  finishWrite(await resetScope({ environmentId, input })),
              }
            : {}),
          ...(canRollback
            ? { rollback: async (input) => finishWrite(await rollback({ environmentId, input })) }
            : {}),
        }
      : undefined;
  return (
    <RolesSettingsContent
      environmentLabel={props.environmentLabel}
      requestedScope={props.requestedScope}
      hash={props.hash}
      data={data}
      error={query.error}
      denied={denied}
      canValidateDraft={canValidateDraft}
      onRefresh={query.refresh}
      {...(writes ? { writes } : {})}
      onValidateDraft={async (input) => {
        const response = await validateDraft({ environmentId: props.environmentId, input });
        return response._tag === "Success" ? response.value : null;
      }}
      selectScope={props.selectScope}
      selectAnchor={props.selectAnchor}
    />
  );
}
