import { initialRoleDraft, type RoleDraftState } from "@t3tools/client-runtime/state/server";
import type { RoleRoutingRole, RoleRoutingScope } from "@t3tools/contracts/roleRouting";

export type RoleDraft = { key: string; sourceRule: string; draft: RoleDraftState; edited: boolean };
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
