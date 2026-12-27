import { initialRoleDraft, type RoleDraftState } from "@t3tools/client-runtime/state/server";
import type {
  RoleRoutingRole,
  RoleRoutingScope,
  RoleRoutingValidateDraftResult,
} from "@t3tools/contracts/roleRouting";

export type RoleDraft = { key: string; sourceRule: string; draft: RoleDraftState; edited: boolean };
export type DraftValidationView =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | { readonly status: "failed" }
  | { readonly status: "done"; readonly result: RoleRoutingValidateDraftResult };
export type RoleValidation = { readonly key: string; readonly state: DraftValidationView };
export const roleValidationKey = (scope: RoleRoutingScope, roleId: RoleRoutingRole) =>
  `${scope.id}:${scope.hashPrefix}:${roleId}`;

export function syncRoleDraft(
  current: RoleDraft | null,
  scope: RoleRoutingScope,
  roleId: RoleRoutingRole,
  roleOptions?: Parameters<typeof initialRoleDraft>[2],
): RoleDraft {
  const key = `${scope.id}:${roleId}`;
  const sourceRule = JSON.stringify(
    scope.rules[roleId] ?? roleOptions?.strategies[0] ?? roleOptions?.targets[0],
  );
  if (current?.key === key && (current.edited || current.sourceRule === sourceRule)) return current;
  return { key, sourceRule, draft: initialRoleDraft(scope, roleId, roleOptions), edited: false };
}

export const syncRoleValidation = (
  current: RoleValidation | null,
  key: string,
  reset = false,
): RoleValidation =>
  current?.key === key && (!reset || current.state.status === "idle")
    ? current
    : { key, state: { status: "idle" } };

export const finishRoleValidation = (
  current: RoleValidation,
  pending: RoleValidation,
  state: DraftValidationView,
): RoleValidation => (current === pending ? { key: pending.key, state } : current);
