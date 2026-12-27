import type { RoleDraftState } from "@t3tools/client-runtime/state/server";
import type {
  RoleRoutingRole,
  RoleRoutingScope,
  RoleRoutingValidateDraftInput,
  RoleRoutingValidateDraftResult,
  RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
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
  | { readonly status: "stale" }
  | { readonly status: "failed" }
  | {
      readonly status: "done";
      readonly result: RoleRoutingValidateDraftResult;
      readonly reviewedSignature: string;
      readonly reviewedRevision: number | null;
      readonly reviewedHashPrefix: string;
    };

export function draftValidationSignature(input: RoleRoutingValidateDraftInput): string {
  return JSON.stringify(input);
}

export function draftValidationKey(
  scope: Pick<RoleRoutingScope, "id" | "preset" | "hashPrefix">,
  revision: number | null,
  roleId: RoleRoutingRole,
): string {
  return JSON.stringify([scope.id, scope.preset, scope.hashPrefix, revision, roleId]);
}

/**
 * One draft check's state, with whether the review step is open. Kept in one
 * value so a response that a newer draft has superseded cannot change either.
 */
export interface DraftValidationEntry {
  readonly key: string;
  readonly state: DraftValidationView;
  readonly reviewOpen: boolean;
}

/**
 * Settle a draft check. A response is ignored once `current` is no longer the
 * entry the check started from. A valid result opens review when the role can be
 * saved; any other result keeps the step the check started on, so a failed
 * recheck stays on the review screen with its error.
 */
export function settleDraftValidation(
  current: DraftValidationEntry,
  pending: DraftValidationEntry,
  next: DraftValidationView,
  canSave: boolean,
): DraftValidationEntry {
  if (current !== pending) return current;
  const valid = next.status === "done" && next.result.status === "valid";
  return { key: pending.key, state: next, reviewOpen: pending.reviewOpen || (canSave && valid) };
}

/** Supersede checks when live rules change; keep an open review step stale so draft and reason survive. */
export function supersedeDraftValidation(
  current: DraftValidationEntry,
  nextKey: string,
  canSave: boolean,
): DraftValidationEntry {
  if (current.key === nextKey) return current;
  if (!canSave || !current.reviewOpen) {
    return { key: nextKey, state: { status: "idle" }, reviewOpen: false };
  }
  const state: DraftValidationView =
    current.state.status === "done" && current.state.result.status === "valid"
      ? current.state
      : { status: "stale" };
  return { key: nextKey, state, reviewOpen: true };
}

/** Leave review; cancels an in-flight recheck or stale marker so returning to the draft starts fresh. */
export function leaveDraftReview(current: DraftValidationEntry): DraftValidationEntry {
  if (current.state.status === "checking" || current.state.status === "stale") {
    return { key: current.key, state: { status: "idle" }, reviewOpen: false };
  }
  return { ...current, reviewOpen: false };
}

export type RoleCardAction = "edit" | "inspect" | null;

/**
 * The action on a role card. An inherited board has no rules of its own, so its
 * cards offer none; the board's banner picker adds an override instead.
 */
export function roleCardAction(params: {
  readonly isPhone: boolean;
  readonly inherited: boolean;
  readonly canWrite: boolean;
  readonly canInspect: boolean;
}): RoleCardAction {
  if (params.isPhone || params.inherited) return null;
  if (params.canWrite) return "edit";
  if (params.canInspect) return "inspect";
  return null;
}

/**
 * Roles an inherited board can override: every core and OpenCode role, limited
 * to the roles the router reports for this scope once it has reported any.
 */
export interface RoleChoice {
  readonly id: RoleRoutingRole;
  readonly label: string;
}

export function inheritedBoardRoleChoices(params: {
  readonly coreRoles: readonly RoleChoice[];
  readonly openCodeRoles: readonly RoleChoice[];
  readonly options: RoleRoutingView["options"];
  readonly scopeId: string;
}): RoleChoice[] {
  const all = [...params.coreRoles, ...params.openCodeRoles];
  const options = params.options;
  if (!options || options.scope !== params.scopeId) return all;
  return all.filter((role) => options.roles[role.id] !== undefined);
}

export type ReviewedPlanStatus = "none" | "current" | "stale-revision" | "stale-draft";

export function getReviewedPlanStatus(params: {
  readonly validation: DraftValidationView;
  readonly currentSignature: string;
  readonly currentRevision: number | null;
  readonly currentHashPrefix: string;
}): ReviewedPlanStatus {
  const { validation, currentSignature, currentRevision, currentHashPrefix } = params;
  if (validation.status === "stale") return "stale-revision";
  if (validation.status !== "done" || validation.result.status !== "valid") {
    return "none";
  }
  if (
    validation.reviewedRevision !== currentRevision ||
    validation.reviewedHashPrefix !== currentHashPrefix
  ) {
    return "stale-revision";
  }
  if (validation.reviewedSignature !== currentSignature) {
    return "stale-draft";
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

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  opencode: "OpenCode",
  "opencode-go": "OpenCode",
};

const KNOWN_MODEL_TOKENS: Readonly<Record<string, string>> = {
  deepseek: "DeepSeek",
  kimi: "Kimi",
  qwen: "Qwen",
  glm: "GLM",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
  fable: "Fable",
  sol: "Sol",
  terra: "Terra",
  astra: "Astra",
  neon: "Neon",
  flash: "Flash",
  pro: "Pro",
  mini: "Mini",
  nano: "Nano",
  turbo: "Turbo",
  max: "Max",
  lite: "Lite",
};

function formatModelToken(token: string): string {
  const known = KNOWN_MODEL_TOKENS[token.toLowerCase()];
  if (known) return known;
  if (/^[a-z]\d/i.test(token)) {
    return `${token[0]!.toUpperCase()}${token.slice(1)}`;
  }
  if (/^\d/.test(token)) return token;
  return token.length > 0 ? `${token[0]!.toUpperCase()}${token.slice(1)}` : token;
}

export function formatModelDisplayName(
  provider: string,
  model?: string | null,
  tier?: string | null,
): string {
  const providerLabel = PROVIDER_DISPLAY_NAMES[provider] ?? provider;
  const raw = model?.trim();
  if (!raw) {
    return tier ? `${providerLabel} @${tier}` : providerLabel;
  }
  if (raw.startsWith("@")) {
    return `${providerLabel} ${raw}`;
  }

  const slashIndex = raw.lastIndexOf("/");
  const base = slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;

  const claudeMatch = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-(.+))?$/i.exec(base);
  if (claudeMatch) {
    const [, family, major, minor, rest] = claudeMatch;
    const version = minor ? `${major}.${minor}` : major;
    const suffix = rest ? ` ${rest.split("-").map(formatModelToken).join(" ")}` : "";
    return `${formatModelToken(family!)} ${version}${suffix}`;
  }

  const gptCodenameMatch = /^gpt-(\d+(?:\.\d+)?)-([a-z][a-z0-9]*)(?:-(.+))?$/i.exec(base);
  if (gptCodenameMatch) {
    const [, version, codename, rest] = gptCodenameMatch;
    const suffix = rest ? ` ${rest.split("-").map(formatModelToken).join(" ")}` : "";
    return `${formatModelToken(codename!)} ${version}${suffix}`;
  }

  const geminiMatch = /^gemini-(.+)$/i.exec(base);
  if (geminiMatch) {
    const parts = geminiMatch[1]!.split("-").map(formatModelToken);
    return ["Gemini", ...parts].join(" ");
  }

  if (base.includes("-")) {
    return base.split("-").map(formatModelToken).join(" ");
  }

  return raw;
}
