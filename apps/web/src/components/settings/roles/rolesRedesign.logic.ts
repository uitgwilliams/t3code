import type {
  RoleRoutingRole,
  RoleRoutingValidateDraftInput,
  RoleRoutingValidateDraftResult,
  RoleRoutingView,
} from "@t3tools/contracts";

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
