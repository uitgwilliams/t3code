import {
  CORE_ROUTING_ROLES,
  OPENCODE_ROUTING_ROLES,
  type RoleRoutingResetScopeInput,
  type RoleRoutingRole,
  type RoleRoutingRollbackInput,
  type RoleRoutingScope,
  type RoleRoutingSetPresetInput,
  type RoleRoutingSetRoleInput,
  type RoleRoutingView,
} from "@t3tools/contracts";
import type { rolesForScope } from "@t3tools/client-runtime/state/server";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { msg, type M } from "gt-react";

export type CoreRoleId = ReturnType<typeof rolesForScope>[number]["id"];
export type HistoryRow = NonNullable<RoleRoutingView["history"]>[number];
export type ScopeRule = NonNullable<RoleRoutingScope["rules"][RoleRoutingRole]>;
export type ScopeRuleTarget = Extract<ScopeRule, readonly unknown[]>[number];

export type WriteResult = "saved" | "conflict" | "failed";
export type WriteStatus = WriteResult | "idle" | "saving";

export interface RoleWrites {
  readonly setRole?: (input: RoleRoutingSetRoleInput) => Promise<WriteResult>;
  readonly setPreset?: (input: RoleRoutingSetPresetInput) => Promise<WriteResult>;
  readonly resetScope?: (input: RoleRoutingResetScopeInput) => Promise<WriteResult>;
  readonly rollback?: (input: RoleRoutingRollbackInput) => Promise<WriteResult>;
}

export function writeResult(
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
    error._tag === "RoleRoutingRevisionConflictError"
  ) {
    return "conflict";
  }
  return "failed";
}

export function isInheritedScope(scope: RoleRoutingScope): boolean {
  return scope.source === "inherited-project";
}

export function isExplicitBoardSnapshot(scope: RoleRoutingScope): boolean {
  return scope.source === "explicit-board-snapshot";
}

export function explicitOverrideRoleIds(scope: RoleRoutingScope): readonly RoleRoutingRole[] {
  const overrides = scope.explicitEntry?.overrides;
  if (!overrides) return [];
  const roles: RoleRoutingRole[] = [];
  for (const role of [...CORE_ROUTING_ROLES, ...OPENCODE_ROUTING_ROLES]) {
    if (overrides[role] !== undefined) {
      roles.push(role);
    }
  }
  return roles;
}

export function roleStrategyLabel(scope: RoleRoutingScope, roleId: RoleRoutingRole): string {
  const rule = scope.rules[roleId];
  if (rule && "strategy" in rule) {
    switch (rule.strategy) {
      case "role-table":
        return "role table";
      case "author-keyed":
        return "author-keyed";
      case "legacy-builder-keyed":
        return "legacy, builder-keyed";
      default:
        return rule.strategy;
    }
  }
  if (rule && !("strategy" in rule)) {
    return "ordered targets";
  }
  return "not set";
}

const openCodeRoleLabels: Readonly<Partial<Record<RoleRoutingRole, string>>> = {
  opencode_mechanical: msg("OpenCode mechanical"),
  opencode_routine: msg("OpenCode routine"),
  opencode_standard: msg("OpenCode standard"),
  opencode_hard: msg("OpenCode hard"),
  opencode_advisory: msg("OpenCode advisory"),
};

export function openCodeRoleLabel(roleId: RoleRoutingRole, resolve: M): string {
  const label = openCodeRoleLabels[roleId];
  return label !== undefined ? resolve(label) : roleId;
}

export function formatRoleLabel(
  roleId: RoleRoutingRole,
  coreLabelById: ReadonlyMap<RoleRoutingRole, string>,
  resolve: M,
): string {
  return coreLabelById.get(roleId) ?? openCodeRoleLabel(roleId, resolve);
}
