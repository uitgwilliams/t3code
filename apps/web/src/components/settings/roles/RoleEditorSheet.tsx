import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type {
  RoleRoutingRole,
  RoleRoutingScope,
  RoleRoutingValidateDraftInput,
  RoleRoutingValidateDraftResult,
  RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import {
  buildValidateDraftInput,
  draftTargetFromOption,
  formatStrategyRequirement,
  formatValidationError,
  initialRoleDraft,
  isOpenCodeRoutingRole,
  roleEligibleOptions,
  roleOptionKey,
  scopeLabel,
  type RoleDraftState,
} from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { CatalogDetails, EligibleOptionsDetails } from "./RoleDetails";
import {
  draftValidationKey,
  draftValidationSignature,
  formatDraftRuleSummary,
  formatLiveRuleSummary,
  getReviewedPlanStatus,
  leaveDraftReview,
  resolveOptionsStatus,
  settleDraftValidation,
  supersedeDraftValidation,
  type DraftValidationEntry,
  type DraftValidationView,
} from "./rolesRedesign.logic";
import { ChangeReason, SaveStatus } from "./ScopeActionsPanel";
import { strategyLabel, type CoreRoleId, type RoleWrites, type WriteStatus } from "./types";

function RoleDraftEditor({
  canValidate,
  onValidateDraft,
  scope,
  data,
  roleId,
  inheritedBoardNames,
  isQueryPending,
  onSave,
  onRefresh,
  onClose,
}: {
  readonly canValidate: boolean;
  readonly onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>;
  readonly scope: RoleRoutingScope;
  readonly data: RoleRoutingView;
  readonly roleId: RoleRoutingRole;
  readonly inheritedBoardNames: readonly string[];
  readonly isQueryPending: boolean;
  readonly onSave?: RoleWrites["setRole"];
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const roleOptions = data.options?.scope === scope.id ? data.options.roles[roleId] : undefined;
  const openCode = isOpenCodeRoutingRole(roleId);
  const currentRevision = data.snapshot.status === "available" ? data.snapshot.revision : null;
  const draftKey = `${scope.id}:${roleId}`;
  const validationKey = onSave
    ? draftValidationKey(scope, currentRevision, roleId)
    : `${scope.id}:${scope.hashPrefix}:${roleId}`;
  const [reason, setReason] = useState("");
  const [saveState, setSaveState] = useState<{
    readonly status: WriteStatus;
    readonly appliedFromRevision: number | null;
  }>({ status: "idle", appliedFromRevision: null });
  const saveStatus = saveState.status;
  const fallback = roleOptions?.targets[0];
  const fallbackEffort = openCode ? fallback?.offeredEfforts?.[0] : fallback?.defaultRange;
  const fallbackSource = fallback && [fallback.provider, fallback.model, fallbackEffort];
  const rule = scope.rules[roleId] ?? roleOptions?.strategies[0] ?? fallbackSource;
  const sourceRule = JSON.stringify(rule);
  const makeInitialDraft = () => ({
    sourceRule,
    draft: initialRoleDraft(scope, roleId, roleOptions),
  });
  const [initialDraft, setInitialDraft] = useState(makeInitialDraft);
  const [draftState, setDraftState] = useState<{
    readonly key: string;
    readonly draft: RoleDraftState;
  } | null>(null);
  const [validation, setValidation] = useState<DraftValidationEntry>({
    key: validationKey,
    state: { status: "idle" },
    reviewOpen: false,
  });

  const sourceChanged = initialDraft.sourceRule !== sourceRule;
  const untouchedDraft = draftState?.key !== draftKey;
  const preserveReviewedDraft =
    sourceChanged && untouchedDraft && Boolean(onSave) && validation.reviewOpen;
  if (sourceChanged) {
    setInitialDraft(makeInitialDraft());
  }
  if (preserveReviewedDraft) {
    setDraftState({ key: draftKey, draft: initialDraft.draft });
  }
  const nextValidation = preserveReviewedDraft
    ? { key: validationKey, state: { status: "stale" as const }, reviewOpen: true }
    : sourceChanged && untouchedDraft
      ? { key: validationKey, state: { status: "idle" as const }, reviewOpen: false }
      : supersedeDraftValidation(validation, validationKey, Boolean(onSave));
  if (nextValidation !== validation) {
    setValidation(nextValidation);
  }

  const draft = draftState?.key === draftKey ? draftState.draft : initialDraft.draft;
  const validationState: DraftValidationView = nextValidation.state;
  const reviewOpen = nextValidation.reviewOpen;
  const activeStep: 1 | 2 | 3 = saveStatus === "saved" ? 3 : onSave && reviewOpen ? 2 : 1;
  const currentInput = buildValidateDraftInput(scope, roleId, draft);
  const currentSignature = draftValidationSignature(currentInput);
  const planStatus = getReviewedPlanStatus({
    validation: validationState,
    currentSignature,
    currentRevision,
    currentHashPrefix: scope.hashPrefix,
  });
  const hasReviewedPlan = planStatus === "current";
  const hasReason = reason.trim().length > 0;
  const liveNowLabelId = useId();
  const appliedHeadingId = useId();

  const draftFieldsetRef = useRef<HTMLFieldSetElement>(null);
  const reviewSummaryRef = useRef<HTMLElement>(null);
  const reasonInputRef = useRef<HTMLInputElement>(null);
  const appliedStatusRef = useRef<HTMLElement>(null);
  const previousFocusContextRef = useRef<{
    readonly activeStep: 1 | 2 | 3;
    readonly hasReviewedPlan: boolean;
  }>({ activeStep, hasReviewedPlan });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs DOM focus synchronously when a step or recheck unmounts its focused trigger, before Base UI's focusout microtask schedules a next-frame popup.focus()
  useLayoutEffect(() => {
    const previous = previousFocusContextRef.current;
    previousFocusContextRef.current = { activeStep, hasReviewedPlan };

    const enteredReview = activeStep === 2 && previous.activeStep !== 2;
    const recheckedReview =
      activeStep === 2 && previous.activeStep === 2 && hasReviewedPlan && !previous.hasReviewedPlan;
    const enteredApplied = activeStep === 3 && previous.activeStep !== 3;
    const returnedToDraft = activeStep === 1 && previous.activeStep !== 1;
    if (!enteredReview && !recheckedReview && !enteredApplied && !returnedToDraft) return;

    const nextTarget = enteredApplied
      ? appliedStatusRef.current
      : returnedToDraft
        ? draftFieldsetRef.current
        : enteredReview && !hasReason
          ? reasonInputRef.current
          : reviewSummaryRef.current;
    if (!nextTarget) return;
    const active = nextTarget.ownerDocument.activeElement;
    if (active && active !== nextTarget.ownerDocument.body) return;
    nextTarget.focus();
  }, [activeStep, hasReviewedPlan, hasReason]);

  const optionsStatus = resolveOptionsStatus({
    options: data.options,
    scopeId: scope.id,
    roleId,
    isQueryPending,
  });

  if (optionsStatus === "unavailable") {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`Eligible options unavailable on this router version.`}
      </p>
    );
  }
  if (optionsStatus === "loading") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {gt`Updating eligible options for this scope…`}
      </p>
    );
  }
  if (optionsStatus === "scope-unavailable") {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`Eligible options are unavailable for this scope.`}
      </p>
    );
  }
  if (optionsStatus === "missing-role" || !data.options || !roleOptions) {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`No eligible options reported for this role.`}
      </p>
    );
  }

  const eligible = roleEligibleOptions(data.options, roleId, m);
  if (!eligible) return null;

  const optionByKey = new Map(roleOptions.targets.map((target) => [roleOptionKey(target), target]));

  const updateDraft = (next: RoleDraftState) => {
    setDraftState({ key: draftKey, draft: next });
    setValidation({ key: validationKey, state: { status: "idle" }, reviewOpen: false });
    if (saveState.status === "saved") {
      setSaveState({ status: "idle", appliedFromRevision: null });
    }
  };

  const runValidate = async () => {
    // A recheck from the review step stays there, whatever its result.
    const pending: DraftValidationEntry = {
      key: validationKey,
      state: { status: "checking" },
      reviewOpen,
    };
    setValidation(pending);
    const input = buildValidateDraftInput(scope, roleId, draft);
    const reviewedSignature = draftValidationSignature(input);
    const result = await onValidateDraft(input);
    const next: DraftValidationView =
      result !== null
        ? {
            status: "done",
            result,
            reviewedSignature,
            reviewedRevision: currentRevision,
            reviewedHashPrefix: scope.hashPrefix,
          }
        : { status: "failed" };
    setValidation((current) => settleDraftValidation(current, pending, next, Boolean(onSave)));
  };

  const runApply = async () => {
    if (!onSave || !hasReviewedPlan || currentRevision === null || !reason.trim()) return;
    const rule = currentInput.overrides[roleId];
    if (!rule) return;
    const expectRevision = currentRevision;
    setSaveState({ status: "saving", appliedFromRevision: null });
    const outcome = await onSave({
      scope: scope.id,
      role: roleId,
      rule,
      reason: reason.trim(),
      expectRevision,
    });
    if (outcome === "saved") {
      setSaveState({ status: "saved", appliedFromRevision: expectRevision });
      setDraftState(null);
      setValidation((current) => ({
        key: current.key,
        state: { status: "idle" },
        reviewOpen: false,
      }));
      setReason("");
    } else {
      setSaveState({ status: outcome, appliedFromRevision: null });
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

  const confirmedRevision =
    saveState.appliedFromRevision !== null &&
    currentRevision !== null &&
    currentRevision > saveState.appliedFromRevision
      ? currentRevision
      : null;

  const liveNowSummary = formatLiveRuleSummary(scope, roleId, m);
  const afterApplySummary = formatDraftRuleSummary(draft, m);
  // Shown on the draft step and on the review step, so a failed recheck from
  // review reports its error where the user is.
  const validationFeedback =
    validationState.status === "failed" ? (
      <p role="alert" className="text-sm text-destructive">
        {gt`Could not validate draft on this environment.`}
      </p>
    ) : validationState.status === "done" ? (
      validationState.result.status === "valid" ? (
        !onSave ? (
          <p role="status" className="text-sm font-medium text-success-foreground">
            {gt`Draft is valid for this scope.`}
          </p>
        ) : null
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
    ) : null;

  return (
    <div className="space-y-4">
      {onSave ? (
        <div className="flex flex-wrap gap-1.5 text-xs">
          <Badge variant={activeStep === 1 ? "info" : "outline"}>{gt`1 Draft`}</Badge>
          <Badge variant={activeStep === 2 ? "info" : "outline"}>{gt`2 Review plan`}</Badge>
          <Badge variant={activeStep === 3 ? "success" : "outline"}>{gt`3 Applied`}</Badge>
        </div>
      ) : null}

      <SaveStatus status={saveStatus} onRefresh={onRefresh} />

      {activeStep === 3 ? (
        <section
          ref={appliedStatusRef}
          tabIndex={-1}
          aria-labelledby={appliedHeadingId}
          className="space-y-3 outline-none"
        >
          <Badge id={appliedHeadingId} variant="success">{gt`Roles updated`}</Badge>
          <p className="text-sm text-foreground">
            {confirmedRevision !== null
              ? gt`Revision ${{ revision: confirmedRevision }} is live for new work.`
              : gt`New rules are live for new work.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm-touch-md" onClick={onClose}>
              {gt`Done`}
            </Button>
          </div>
        </section>
      ) : activeStep === 2 && onSave ? (
        <fieldset disabled={saveStatus === "saving"} className="min-w-0 space-y-3">
          <legend className="sr-only">{gt`Review plan`}</legend>
          {hasReviewedPlan ? (
            <Badge variant="success">{gt`Draft is valid for this scope`}</Badge>
          ) : planStatus === "stale-revision" ? (
            <p role="status" className="text-xs text-warning-foreground">
              {gt`Configuration revision changed. Review the plan again before applying.`}
            </p>
          ) : null}

          <div className="grid gap-2 sm:grid-cols-2">
            <section
              ref={reviewSummaryRef}
              tabIndex={-1}
              aria-labelledby={liveNowLabelId}
              className="rounded-md border border-border bg-background p-2.5 text-xs outline-none"
            >
              <p
                id={liveNowLabelId}
                className="mb-0.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {gt`Live now`}
              </p>
              <p className="break-words text-foreground">{liveNowSummary}</p>
            </section>
            <div className="rounded-md border border-border bg-background p-2.5 text-xs">
              <p className="mb-0.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                {gt`After apply`}
              </p>
              <p className="break-words text-foreground">{afterApplySummary}</p>
            </div>
          </div>

          <div className="space-y-1 text-xs text-muted-foreground">
            {scope.id === "project" && inheritedBoardNames.length > 0 ? (
              <p>
                {gt`Also changes what ${{ boards: inheritedBoardNames.join(", ") }} resolve to.`}
              </p>
            ) : null}
            {currentRevision !== null ? (
              <p>{gt`Expected revision ${{ revision: currentRevision }}.`}</p>
            ) : null}
          </div>

          <ChangeReason
            value={reason}
            onChange={setReason}
            placeholder={gt`Why this change (required)`}
            inputRef={reasonInputRef}
          />

          <div className="flex flex-wrap gap-2">
            <Button
              variant="default"
              size="sm-touch-md"
              disabled={!hasReviewedPlan || !hasReason || validationState.status === "checking"}
              onClick={() => void runApply()}
            >
              {saveStatus === "saving" ? gt`Applying…` : gt`Apply`}
            </Button>
            {!hasReviewedPlan ? (
              <Button
                variant="outline"
                size="sm-touch-md"
                disabled={!canValidate || validationState.status === "checking"}
                onClick={() => void runValidate()}
              >
                {validationState.status === "checking" ? gt`Validating…` : gt`Re-check plan`}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm-touch-md"
              onClick={() => setValidation(leaveDraftReview)}
            >
              {gt`Back`}
            </Button>
          </div>
          {validationFeedback}
        </fieldset>
      ) : (
        <fieldset
          ref={draftFieldsetRef}
          tabIndex={-1}
          disabled={saveStatus === "saving"}
          className="min-w-0 space-y-3 outline-none"
        >
          <legend className="sr-only">
            {onSave ? gt`Edit role` : gt`Draft validation (read-only)`}
          </legend>

          {strategyChoices.length > 0 ? (
            <div className="inline-flex rounded-lg border border-border p-0.5">
              <button
                type="button"
                aria-pressed={draft.mode === "strategy"}
                onClick={() =>
                  updateDraft({
                    mode: "strategy",
                    strategy: draft.mode === "strategy" ? draft.strategy : strategyChoices[0]!,
                  })
                }
                className={cn(
                  "min-h-11 rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring md:min-h-8",
                  draft.mode === "strategy"
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {gt`Strategy`}
              </button>
              <button
                type="button"
                aria-pressed={draft.mode === "targets"}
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
                className={cn(
                  "min-h-11 rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring md:min-h-8",
                  draft.mode === "targets"
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {gt`Ordered targets (1–4)`}
              </button>
            </div>
          ) : null}

          {draft.mode === "strategy" ? (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-muted-foreground">
                {gt`Strategy`}
                <select
                  aria-label={gt`Draft strategy`}
                  value={draft.strategy}
                  onChange={(event) =>
                    updateDraft({ mode: "strategy", strategy: event.target.value })
                  }
                  className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground md:min-h-9"
                >
                  {currentStrategyMissing ? (
                    <option value={draft.strategy}>{strategyLabel(draft.strategy, m)}</option>
                  ) : null}
                  {strategyChoices.map((name) => (
                    <option key={name} value={name}>
                      {strategyLabel(name, m)}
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
                    className="space-y-2 rounded-lg border border-border/80 bg-background p-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        {gt`Target #${{ number: index + 1 }}`}
                      </span>
                      <div className="flex flex-wrap gap-1">
                        <Button
                          variant="outline"
                          size="sm-touch-md"
                          disabled={index === 0}
                          onClick={() => {
                            const next = [...draft.targets];
                            const [moved] = next.splice(index, 1);
                            if (moved) next.splice(index - 1, 0, moved);
                            updateDraft({ mode: "targets", targets: next });
                          }}
                        >
                          {gt`Up`}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm-touch-md"
                          disabled={index === draft.targets.length - 1}
                          onClick={() => {
                            const next = [...draft.targets];
                            const [moved] = next.splice(index, 1);
                            if (moved) next.splice(index + 1, 0, moved);
                            updateDraft({ mode: "targets", targets: next });
                          }}
                        >
                          {gt`Down`}
                        </Button>
                        <Button
                          variant="ghost-muted"
                          size="sm-touch-md"
                          onClick={() => {
                            updateDraft({
                              mode: "targets",
                              targets: draft.targets.filter((_, itemIndex) => itemIndex !== index),
                            });
                          }}
                        >
                          {gt`Remove`}
                        </Button>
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
                      className="block min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground md:min-h-9"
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
                          className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground md:min-h-9"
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
                              className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground md:min-h-9"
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
              <Button
                variant="outline"
                size="sm-touch-md"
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
              </Button>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              variant={onSave ? "default" : "outline"}
              size="sm-touch-md"
              disabled={!canValidate || validationState.status === "checking"}
              onClick={() => void runValidate()}
            >
              {validationState.status === "checking"
                ? gt`Validating…`
                : onSave
                  ? gt`Check draft and review plan`
                  : gt`Validate draft`}
            </Button>
            {onSave ? (
              <Button variant="ghost" size="sm-touch-md" onClick={onClose}>
                {gt`Discard`}
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="sm-touch-md"
                onClick={() => {
                  setDraftState(null);
                  setValidation({
                    key: validationKey,
                    state: { status: "idle" },
                    reviewOpen: false,
                  });
                }}
              >
                {gt`Reset draft`}
              </Button>
            )}
          </div>

          {validationFeedback}
        </fieldset>
      )}
    </div>
  );
}

export function RoleEditorSheet({
  open,
  roleId,
  roleLabel,
  scope,
  data,
  inheritedBoardNames,
  canValidateDraft,
  isQueryPending = false,
  onValidateDraft,
  onSave,
  onRefresh,
  onClose,
}: {
  readonly open: boolean;
  readonly roleId: RoleRoutingRole | null;
  readonly roleLabel: string;
  readonly scope: RoleRoutingScope | undefined;
  readonly data: RoleRoutingView;
  readonly inheritedBoardNames: readonly string[];
  readonly canValidateDraft: boolean;
  readonly isQueryPending?: boolean;
  readonly onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>;
  readonly onSave?: RoleWrites["setRole"];
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();

  if (!open || !roleId || !scope) return null;

  const isCoreRole = !isOpenCodeRoutingRole(roleId);

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-background/60 backdrop-blur-xs transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <DialogPrimitive.Viewport className="fixed inset-0 z-50 flex justify-end [-webkit-app-region:no-drag]">
          <DialogPrimitive.Popup
            data-slot="role-editor-sheet"
            className="relative flex max-h-full min-h-0 w-full max-w-[470px] flex-col border-s border-border bg-popover text-popover-foreground shadow-xl transition-[opacity,translate] duration-200 ease-in-out data-ending-style:translate-x-8 data-ending-style:opacity-0 data-starting-style:translate-x-8 data-starting-style:opacity-0"
          >
            <div className="flex items-start justify-between gap-3 p-6 pb-4">
              <div className="min-w-0 space-y-1">
                <DialogPrimitive.Title className="text-lg font-semibold leading-snug text-foreground">
                  {onSave
                    ? gt`Edit ${{ role: roleLabel }} · ${{ scope: scopeLabel(scope, m) }}`
                    : gt`${{ role: roleLabel }} · ${{ scope: scopeLabel(scope, m) }}`}
                </DialogPrimitive.Title>
                <DialogPrimitive.Description className="text-sm text-muted-foreground">
                  {onSave
                    ? gt`Applies to new unbound work only.`
                    : gt`Check a candidate rule against the live router without saving changes.`}
                </DialogPrimitive.Description>
              </div>
              <DialogPrimitive.Close
                aria-label={gt({ context: "button, closes the panel" })`Close`}
                render={<Button size="icon" variant="ghost" />}
              >
                <XIcon />
              </DialogPrimitive.Close>
            </div>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 pb-6">
              <RoleDraftEditor
                key={`${scope.id}:${roleId}`}
                canValidate={canValidateDraft}
                onValidateDraft={onValidateDraft}
                scope={scope}
                data={data}
                roleId={roleId}
                inheritedBoardNames={inheritedBoardNames}
                isQueryPending={isQueryPending}
                onSave={onSave}
                onRefresh={onRefresh}
                onClose={onClose}
              />
              <section className="space-y-2 border-t border-border pt-4">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {gt`Eligible options`}
                </h4>
                <EligibleOptionsDetails
                  data={data}
                  scopeId={scope.id}
                  roleId={roleId}
                  isQueryPending={isQueryPending}
                />
              </section>
              {isCoreRole ? (
                <section className="space-y-2 border-t border-border pt-4">
                  <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {gt`Model catalog and provider switches`}
                  </h4>
                  <CatalogDetails data={data} role={roleId as CoreRoleId} />
                </section>
              ) : null}
            </div>
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
