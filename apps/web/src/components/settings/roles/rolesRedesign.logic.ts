import type { RoleDraftState } from "@t3tools/client-runtime/state/server";
import type {
  RoleRoutingRole,
  RoleRoutingScope,
  RoleRoutingValidateDraftInput,
  RoleRoutingValidateDraftResult,
  RoleRoutingView,
} from "@t3tools/contracts";
import { msg, type M } from "gt-react";
import { strategyLabel } from "./types";

export type RoleOptionsStatus =
  | "unavailable"
  | "loading"
  | "scope-unavailable"
  | "missing-role"
  | "ready";

export function resolveOptionsStatus(params: {
  readonly options: RoleRoutingView["options"];
  readonly scopeId: string;
  readonly roleId: RoleRoutingRole;
  readonly isQueryPending: boolean;
}): RoleOptionsStatus {
  const { options, scopeId, roleId, isQueryPending } = params;
  if (options === null) return "unavailable";
  if (options.scope !== scopeId) {
    return isQueryPending ? "loading" : "scope-unavailable";
  }
  if (!options.roles[roleId]) {
    return isQueryPending ? "loading" : "missing-role";
  }
  return "ready";
}

export type DraftValidationView =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | { readonly status: "failed" }
  | {
      readonly status: "done";
      readonly result: RoleRoutingValidateDraftResult;
      readonly reviewedSignature: string;
      readonly reviewedRevision: number | null;
    };

export function draftValidationSignature(input: RoleRoutingValidateDraftInput): string {
  return JSON.stringify(input);
}

export type ReviewedPlanStatus = "none" | "current" | "stale-revision" | "stale-draft";

export function getReviewedPlanStatus(params: {
  readonly validation: DraftValidationView;
  readonly currentSignature: string;
  readonly currentRevision: number | null;
}): ReviewedPlanStatus {
  const { validation, currentSignature, currentRevision } = params;
  if (validation.status !== "done" || validation.result.status !== "valid") {
    return "none";
  }
  if (validation.reviewedSignature !== currentSignature) {
    return "stale-draft";
  }
  if (validation.reviewedRevision !== currentRevision) {
    return "stale-revision";
  }
  return "current";
}

export function partitionSnapshotCoreRoles<T extends { readonly id: RoleRoutingRole }>(params: {
  readonly assignments: readonly T[];
  readonly overrideRoleSet: ReadonlySet<RoleRoutingRole>;
  readonly inheritsCoordinator: boolean;
}): {
  readonly inheritedCoordinatorRoles: readonly T[];
  readonly presetRoles: readonly T[];
} {
  const { assignments, overrideRoleSet, inheritsCoordinator } = params;
  const inheritedCoordinatorRoles: T[] = [];
  const presetRoles: T[] = [];
  for (const role of assignments) {
    if (overrideRoleSet.has(role.id)) continue;
    if (inheritsCoordinator && role.id === "orchestrator") {
      inheritedCoordinatorRoles.push(role);
    } else {
      presetRoles.push(role);
    }
  }
  return { inheritedCoordinatorRoles, presetRoles };
}

interface ComparisonTarget {
  readonly provider: string;
  readonly model?: string | undefined;
  readonly tier?: string | undefined;
  readonly effort?:
    | {
        readonly min: string;
        readonly default: string;
        readonly max: string;
      }
    | null
    | undefined;
  readonly variant?: string | null | undefined;
}

const noTargetsLabel = msg("No targets");
const notSetLabel = msg("not set");
const effortNullLabel = msg("Effort: null");

function formatComparisonTarget(target: ComparisonTarget, resolve: M): string {
  const modelName = target.model || (target.tier ? `@${target.tier}` : null);
  const base = modelName ? `${target.provider} · ${modelName}` : target.provider;
  if (target.variant != null) {
    return `${base} (${target.variant})`;
  }
  if (target.effort != null) {
    const bounds = resolve(
      msg`min ${{ min: target.effort.min }}, default ${{ defaultEffort: target.effort.default }}, max ${{ max: target.effort.max }}`,
    );
    return `${base} (${bounds})`;
  }
  if (target.effort === null) {
    return `${base} (${resolve(effortNullLabel)})`;
  }
  return base;
}

function formatComparisonChain(targets: readonly ComparisonTarget[], resolve: M): string {
  if (targets.length === 0) return resolve(noTargetsLabel);
  return targets.map((target) => formatComparisonTarget(target, resolve)).join(" → ");
}

export function formatLiveRuleSummary(
  scope: RoleRoutingScope,
  roleId: RoleRoutingRole,
  resolve: M,
): string {
  const rule = scope.rules[roleId];
  if (!rule) return resolve(notSetLabel);
  if ("strategy" in rule) {
    const label = strategyLabel(rule.strategy, resolve);
    const authorChains = rule.targets
      ? Object.entries(rule.targets)
          .filter(([, targets]) => targets && targets.length > 0)
          .map(([author, targets]) => `${author}: ${formatComparisonChain(targets, resolve)}`)
      : [];
    return authorChains.length > 0 ? `${label} (${authorChains.join("; ")})` : label;
  }
  return formatComparisonChain(rule, resolve);
}

export function formatDraftRuleSummary(draft: RoleDraftState, resolve: M): string {
  if (draft.mode === "strategy") {
    return strategyLabel(draft.strategy, resolve);
  }
  return formatComparisonChain(draft.targets, resolve);
}
