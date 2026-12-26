import {
  CORE_ROUTING_ROLES,
  OPENCODE_ROUTING_ROLES,
  type RoleRoutingAvailabilityStatus,
  type RoleRoutingCapabilities,
  type RoleRoutingDraftRule,
  type RoleRoutingGapsSection,
  type RoleRoutingOptionTarget,
  type RoleRoutingRole,
  type RoleRoutingRoleOptions,
  type RoleRoutingScope,
  type RoleRoutingValidateDraftInput,
  type RoleRoutingValidationError,
  type RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import { msg, type M } from "gt-i18n";

type CoreRole = (typeof CORE_ROUTING_ROLES)[number];
type Rule = NonNullable<RoleRoutingScope["rules"][CoreRole]>;
type Target = Extract<Rule, readonly unknown[]>[number];
const openCodeRoleSet = new Set<string>(OPENCODE_ROUTING_ROLES);

export function isOpenCodeRoutingRole(role: RoleRoutingRole): boolean {
  return openCodeRoleSet.has(role);
}

const roleNames = {
  orchestrator: msg("Orchestrator"),
  worker: msg("Worker"),
  reviewer: msg("Reviewer"),
  alternate_reviewer: msg("Alternate reviewer"),
  escalation: msg("Escalation"),
  cu: msg("Computer use"),
} satisfies Record<CoreRole, string>;

export const scopeSources = {
  general: msg("Host general scope"),
  "project-default": msg("Projects default"),
  "explicit-board-snapshot": msg("Explicit project snapshot"),
  "inherited-project": msg("Inherits live from Projects"),
};

export const rolesTiming = [
  msg(
    "New, unbound work uses the saved rules at its first routed pick in this scope. Already selected or running work keeps its model. Linked work, including queued fixes and reviews, keeps its task or PR binding unless explicitly rebound. Fixed schedules and open threads do not switch on save.",
  ),
  msg(
    "Hashes shown here belong to live scopes. Fixed-model schedules bypass routing. Routed schedules resolve when they fire.",
  ),
  msg(
    "A binding preserves rules. Availability and coordinator policy can still change before the next pick.",
  ),
];

const routerGapItems = [
  { id: 1, text: msg("1. Pure read-only show is required for active snapshots.") },
  { id: 2, text: msg("2. Read-only quota and pacing telemetry is unavailable.") },
  { id: 3, text: msg("3. The router has no read-only rank command.") },
  { id: 4, text: msg("4. Evaluated model eligibility and effort rungs are unavailable.") },
  { id: 5, text: msg("5. Per-PR review gate qualification is unavailable.") },
  { id: 6, text: msg("6. Complete evaluated escalation ladders are unavailable.") },
  { id: 7, text: msg("7. Inherited boards require readable host board metadata.") },
  { id: 8, text: msg("8. Config history exposes only structural changes.") },
  { id: 9, text: msg("9. Bound task and PR hashes are unavailable.") },
] as const;

export function activeRouterGaps(data: RoleRoutingView, t: M) {
  return routerGapItems
    .filter((gap) => {
      if (gap.id === 2 && data.providerAvailability !== null) return false;
      if (gap.id === 4 && data.options !== null) return false;
      if (gap.id === 8 && data.history?.some((row) => row.restore !== undefined)) return false;
      return true;
    })
    .map((gap) => t(gap.text));
}

const availabilityStatusLabels = {
  available: msg("Available"),
  unavailable: msg("Unavailable"),
  unknown: msg("Unknown"),
} satisfies Record<RoleRoutingAvailabilityStatus, string>;

const availabilityNoteLabels: Readonly<Partial<Record<string, string>>> = {
  "cached-quota-unavailable": msg("Cached quota unavailable"),
  "off-in-routing": msg("Switched off in routing"),
  "quota-hold": msg("Quota hold active"),
  "catalog-unavailable": msg("Catalog unavailable"),
  "catalog-not-ready": msg("Catalog not ready"),
  "quota-exhausted": msg("Quota exhausted"),
  "provider-capped": msg("Provider capped"),
  "disabled-in-t3": msg("Disabled in T3"),
  "model-pool-full": msg("Model pool full"),
};

const providerLabels: Readonly<Partial<Record<string, string>>> = {
  codex: "Codex",
  claude: "Claude",
  gemini: "Gemini",
  opencode: "OpenCode",
};

const validationErrorLabels: Readonly<Partial<Record<string, string>>> = {
  "roles-codex-orchestrator": msg("Codex cannot be assigned as an explicit Orchestrator target."),
  "roles-orchestrator-only": msg(
    "This Gemini orchestrator model is restricted to the Orchestrator role.",
  ),
  "roles-tier-unavailable": msg("This symbolic tier is unavailable in the current catalog."),
  "roles-target-unavailable": msg("This model is unavailable in the current catalog."),
  "roles-orchestrator-tier": msg(
    "Orchestrator targets must use main, frontier, neon, or orchestrator tier.",
  ),
  "roles-escalation-provider": msg("Gemini targets are not eligible for Escalation."),
  "roles-target-requires-grant": msg("This target requires a separate Desk authorization grant."),
  "roles-effort-unavailable": msg("The selected effort or variant is not offered by this model."),
  "roles-effort-invalid": msg("Effort bounds must satisfy min ≤ default ≤ max with valid levels."),
  "roles-strategy-scope": msg("Coordinator cutover strategies require the server Projects scope."),
  "roles-target-invalid": msg("Target provider or model is invalid for this role."),
  "roles-request-invalid": msg("Draft validation request is invalid."),
  "roles-state-invalid": msg("Draft violates routing configuration rules."),
};

export interface RoleAvailabilityBadge {
  readonly status: RoleRoutingAvailabilityStatus;
  readonly label: string;
  readonly note: string | null;
  readonly summary: string;
}

export function formatRoleAvailability(
  status: RoleRoutingAvailabilityStatus,
  note: string | null,
  t: M,
): RoleAvailabilityBadge {
  const label = t(availabilityStatusLabels[status]);
  const noteKey = note ? availabilityNoteLabels[note] : undefined;
  const formattedNote = note ? (noteKey ? t(noteKey) : note) : null;
  return {
    status,
    label,
    note: formattedNote,
    summary: formattedNote ? `${label} · ${formattedNote}` : label,
  };
}

export function providerAvailabilityBadges(data: RoleRoutingView, t: M) {
  if (data.providerAvailability === null) return null;
  return data.providerAvailability.map((entry) => ({
    provider: entry.provider,
    providerLabel: providerLabels[entry.provider] ?? entry.provider,
    badge: formatRoleAvailability(entry.availability, entry.availabilityNote, t),
  }));
}

export const ladderNote = msg(
  "Reference only. Generic ladders omit quota, custom evaluated rungs, standard Worker role-table Claude Sonnet, Codex authority main@xhigh fallback, and ranked escalation bounds.",
);

function roleTableAssignments(catalog: RoleRoutingView["catalog"], t: M) {
  const claude = (tier: "mid" | "main" | "frontier") =>
    catalog?.find((entry) => entry.provider === "claude" && entry.tier === tier)?.model ??
    `Claude ${tier}`;
  const codex = (tier: "mid" | "main") =>
    catalog?.find((entry) => entry.provider === "codex" && entry.tier === tier)?.model ??
    `Codex ${tier}`;

  return {
    orchestrator: [
      t(
        msg`Desk order: ${{ frontier: claude("frontier") }} (medium) → ${{ main: claude("main") }} (medium) → Gemini 4 Neon (high).`,
      ),
      t(msg`Project lead order: ${{ main: claude("main") }} (medium) → Gemini 4 Neon (medium).`),
    ],
    worker: [
      t(
        msg`Standard: ${{ claude: claude("mid") }} and ${{ codex: codex("main") }} at medium, Gemini 4 Neon at high. The router compares weekly room.`,
      ),
      t(
        msg`Routine: ${{ claude: claude("mid") }}, ${{ codex: codex("mid") }}, and Gemini 4 Neon at medium.`,
      ),
      t(
        msg`Hard: ${{ claude: claude("main") }} at medium, ${{ codex: codex("main") }} at high, and Gemini 4 Neon at xhigh.`,
      ),
    ],
  };
}

const coordinatorAssignments: Readonly<Partial<Record<string, string>>> = {
  "claude-then-neon": msg("Claude first, with Gemini 4 Neon fallback."),
  "neon-then-claude": msg("Gemini 4 Neon first, with Claude fallback."),
  "neon-then-codex": msg("Gemini 4 Neon first, with Codex fallback on qualifying skips."),
  "codex-coordinator-recovery": msg("Codex coordinator recovery."),
};

const COORDINATOR_POLICY_REQUIREMENT_TEXT =
  "Requires the existing server coordinator policy and failover authorization.";
const coordinatorPolicyRequirement = msg(
  "Requires the existing server coordinator policy and failover authorization.",
);
const strategyRequirementLabels: Readonly<Partial<Record<string, string>>> = {
  "neon-then-codex": coordinatorPolicyRequirement,
  "codex-coordinator-recovery": coordinatorPolicyRequirement,
};

export function formatStrategyRequirement(
  strategyId: string,
  rawRequirement: string | undefined,
  t: M,
): string | undefined {
  if (rawRequirement === undefined) return undefined;
  const known =
    strategyRequirementLabels[strategyId] ??
    (rawRequirement === COORDINATOR_POLICY_REQUIREMENT_TEXT
      ? coordinatorPolicyRequirement
      : undefined);
  return known !== undefined ? t(known) : rawRequirement;
}

export interface CachedRoleRoutingView<EnvId extends string = string> {
  readonly environmentId: EnvId;
  readonly data: RoleRoutingView;
}

export function resolveRoleRoutingCache<EnvId extends string>(
  previous: CachedRoleRoutingView<EnvId> | null,
  state: {
    readonly environmentId: EnvId | null;
    readonly denied: boolean;
    readonly data: RoleRoutingView | null;
    readonly error: string | null;
  },
): {
  readonly nextCache: CachedRoleRoutingView<EnvId> | null;
  readonly visibleData: RoleRoutingView | null;
} {
  if (state.environmentId === null || state.denied || state.error !== null) {
    return { nextCache: null, visibleData: null };
  }
  if (state.data !== null) {
    const nextCache =
      previous !== null &&
      previous.environmentId === state.environmentId &&
      previous.data === state.data
        ? previous
        : { environmentId: state.environmentId, data: state.data };
    return { nextCache, visibleData: state.data };
  }
  const sameEnv =
    previous !== null && previous.environmentId === state.environmentId ? previous : null;
  return { nextCache: sameEnv, visibleData: sameEnv?.data ?? null };
}

const reviewRoutes = [
  msg(
    "An opted-in, ready OpenCode provider may supply the independent PR gate when both review roles use author-keyed routing.",
  ),
  msg(
    "Code and standard PR gates require live catalog verification at main tier or higher. Mid tier meets only the docs-only floor. Small tier fails every gate floor. Every authoring provider is excluded across rounds.",
  ),
];

const reserve = msg(
  "On current with a Claude-first orchestrator, the router releases the 85% Neon reserve for a valid config, including a valid audit mismatch. An invalid config keeps the reserve armed.",
);

const conditional = {
  orchestrator: [
    msg(
      "General role-table routing compares weekly room across Claude, Gemini, and Codex. Coordinator recovery can select Codex directly. Neon-first recovery and the Claude-held latch can also route to Codex.",
    ),
    msg("General and coordinator orchestrator routes honor all-off provider exclusions."),
  ],
  worker: [reserve],
  reviewer: reviewRoutes,
  alternate_reviewer: reviewRoutes,
  escalation: [msg("Complete evaluated escalation ladders are unavailable (Router Gap #6).")],
  cu: [reserve],
};

const staticRules = [
  msg(
    "Codex is prohibited in explicit Orchestrator target lists. Conditional runtime routes can still select it.",
  ),
  msg(
    "Gemini Pro Orchestrator Neon is restricted to the Orchestrator role and has no effort setting. Carbon and Hydrogen are excluded by the transport.",
  ),
  msg(
    "OpenCode Go targets are restricted to OpenCode job assignments. The independent PR gate has its own OpenCode fallback.",
  ),
];

export const providersOffNote = msg(
  "Worker and review routes ignore configured exclusions when they would leave neither Codex nor Claude enabled. General and coordinator orchestrator routes honor all-off exclusions.",
);

const historyLabels = {
  preset: msg("Preset switched"),
  created: msg("Scope snapshot created"),
  cleared: msg("Scope snapshot cleared"),
  updated: msg("Scope updated"),
};

export function rolesSelection(
  data: RoleRoutingView,
  scopeId: string | undefined,
  roleId: string | undefined,
) {
  const scopes = data.snapshot.status === "available" ? data.snapshot.scopes : [];
  const scope = scopes.find((item) => item.id === (scopeId ?? "general"));
  const role = CORE_ROUTING_ROLES.find((item) => item === roleId);
  return {
    scopes,
    scope: scope ?? scopes.find((item) => item.id === "general"),
    role,
    scopeFallback: !scope && scopeId !== undefined && scopeId !== "general",
    roleFallback: !role && roleId !== undefined,
  };
}

export function scopeLabel(scope: RoleRoutingScope, t: M) {
  return (
    scope.label ??
    (scope.id === "general"
      ? t(msg("General"))
      : scope.id === "project"
        ? t(msg("Projects"))
        : scope.id)
  );
}

function targetLabel(target: Target, t: M) {
  const { model, provider, tier, effort, variant } = target;
  const name = model ?? tier ?? "";
  const detail =
    variant != null
      ? t(msg`Variant: ${{ variant }}`)
      : effort === null
        ? t(msg("Effort: null"))
        : effort
          ? t(
              msg`Configured bounds: ${{ defaultEffort: effort.default }} [${{ min: effort.min }}–${{ max: effort.max }}]`,
            )
          : "";
  return [provider, name, detail].filter(Boolean).join(" · ");
}

export function rolesForScope(scope: RoleRoutingScope, catalog: RoleRoutingView["catalog"], t: M) {
  const roleTable = roleTableAssignments(catalog, t);
  return CORE_ROUTING_ROLES.map((id) => {
    const rule = scope.rules[id];
    const strategy = rule && "strategy" in rule ? rule.strategy : undefined;
    const targets =
      rule && !("strategy" in rule) ? rule.map((target) => targetLabel(target, t)) : [];
    const strategyTargets =
      rule && "strategy" in rule && rule.targets
        ? Object.entries(rule.targets).flatMap(([author, targets]) =>
            targets.map((target) => `${author} → ${targetLabel(target, t)}`),
          )
        : [];
    const summary = [...targets, ...strategyTargets];
    const coordinatorAssignment = strategy ? coordinatorAssignments[strategy] : undefined;
    if (strategy === "role-table" && (id === "orchestrator" || id === "worker")) {
      summary.push(...roleTable[id]);
    } else if (strategy === "author-keyed") {
      summary.push(
        t(
          id === "alternate_reviewer"
            ? msg("Independent fallback based on who authored the change.")
            : msg("Strongest independent reviewer based on who authored the change."),
        ),
      );
    } else if (strategy === "codex-neon-claude-failover") {
      summary.push(t(msg("Codex → Gemini 4 Neon → Claude.")));
    } else if (coordinatorAssignment) {
      summary.push(t(coordinatorAssignment));
    }
    const configured = [...(strategy ? [strategy] : []), ...summary];
    if (strategy === "role-table" && id === "worker") {
      configured.push(
        t(
          msg(
            "Mechanical uses the legacy ladder. Small fixes, area reviews, reports, and result checks use their own role-table routes.",
          ),
        ),
      );
    }
    if (id === "escalation") {
      configured.push(t(msg("Pre-cap canary: Codex frontier@high → main@xhigh for all builders.")));
      configured.push(
        strategy === "ranked"
          ? t(
              msg(
                "At cap: Claude builds use Claude, Codex builds use Codex, and Neon builds use Codex main@high → frontier@high.",
              ),
            )
          : t(msg("At cap: Codex frontier@high → main@xhigh for all builders.")),
      );
      if (targets.length)
        configured.push(t(msg("The escalation runtime ignores the stored target list.")));
    }
    return {
      id,
      label: t(roleNames[id]),
      configured,
      summary: id === "escalation" ? configured : summary.length > 0 ? summary : configured,
      conditional: conditional[id].map((text) => t(text)),
      staticRules: staticRules.map((text) => t(text)),
    };
  });
}

export function openCodeJobs(
  scope: RoleRoutingScope,
  t: M,
  options: RoleRoutingView["options"] = null,
) {
  const scopeOptions = options !== null && options.scope === scope.id ? options.roles : null;
  return OPENCODE_ROUTING_ROLES.flatMap((id) => {
    const rule = scope.rules[id];
    const targets =
      rule && !("strategy" in rule) ? rule.map((target) => targetLabel(target, t)) : [];
    const hasEligibleTargets = (scopeOptions?.[id]?.targets.length ?? 0) > 0;
    return targets.length > 0 || hasEligibleTargets ? [{ id, targets }] : [];
  });
}

export function rolesHistory(history: NonNullable<RoleRoutingView["history"]>, t: M) {
  return [...history].reverse().map((row) => {
    const { added, changed, cleared } = row.overrides;
    return {
      id: row.auditId,
      operation: t(historyLabels[row.operationSummary]),
      metadata: `#${row.revision} · ${row.scope} · ${row.timestampEt} · ${row.actorKind}`,
      detail: [
        ...(row.presetChange ? [`${row.presetChange.from} → ${row.presetChange.to}`] : []),
        t(msg`Overrides: ${{ added }} added, ${{ changed }} changed, ${{ cleared }} cleared`),
      ].join(" · "),
    };
  });
}

export function rolesCatalog(data: RoleRoutingView, t: M, role?: CoreRole) {
  const availabilityByProvider = new Map(
    (data.providerAvailability ?? []).map((entry) => [
      entry.provider,
      formatRoleAvailability(entry.availability, entry.availabilityNote, t).summary,
    ]),
  );
  const entries = (data.catalog ?? []).map(({ provider, model, tier, source, efforts }) => {
    const origin = t(msg`Catalog: ${{ source }}`);
    const effortNote = efforts === null ? t(msg("Effort: null")) : "";
    const floor =
      role === "reviewer" || role === "alternate_reviewer"
        ? tier === "small"
          ? t(msg("Fails all review gate floors"))
          : tier === "mid"
            ? t(msg("Docs-only floor only (mid). Code and standard gates require main."))
            : ""
        : "";
    const availability = availabilityByProvider.get(provider) ?? "";
    return [
      providerLabels[provider] ?? provider,
      model,
      tier,
      origin,
      effortNote,
      availability,
      floor,
    ]
      .filter(Boolean)
      .join(" · ");
  });
  const hasGemini = (data.catalog ?? []).some((entry) => entry.provider === "gemini");
  if (hasGemini) return entries;
  const geminiAvailability = availabilityByProvider.get("gemini");
  if (geminiAvailability) {
    return [
      ...entries,
      `Gemini · ${t(msg("Catalog status: unavailable."))} · ${geminiAvailability}`,
    ];
  }
  return [
    ...entries,
    ...["gemini-4-neon", "gemini-pro-orchestrator-neon"].map(
      (model) =>
        `${model} · ${t(msg("Static transport definition. Catalog status: unavailable."))}`,
    ),
  ];
}

export interface RoleOptionPresentation {
  readonly key: string;
  readonly target: RoleRoutingOptionTarget;
  readonly primary: string;
  readonly detail: string;
  readonly availability: RoleAvailabilityBadge;
}

export interface RoleEligibleOptionsPresentation {
  readonly scope: string;
  readonly strategies: readonly { readonly id: string; readonly requirement?: string }[];
  readonly tierTargets: readonly RoleOptionPresentation[];
  readonly pinnedTargets: readonly RoleOptionPresentation[];
}

export function roleOptionKey(target: {
  readonly provider: string;
  readonly model: string;
}): string {
  return `${target.provider}:${target.model}`;
}

export function roleEligibleOptions(
  options: RoleRoutingView["options"],
  role: RoleRoutingRole,
  t: M,
): RoleEligibleOptionsPresentation | null {
  if (options === null) return null;
  const roleOptions = options.roles[role];
  if (!roleOptions) return null;
  const openCode = isOpenCodeRoutingRole(role);
  const formatOption = (target: RoleRoutingOptionTarget): RoleOptionPresentation => {
    const provider = providerLabels[target.provider] ?? target.provider;
    const primary =
      target.kind === "tier"
        ? `${provider} · ${target.model} → ${target.resolvedModel}`
        : target.label !== target.model
          ? `${provider} · ${target.label} (${target.model})`
          : `${provider} · ${target.model}`;
    const detail =
      target.offeredEfforts === null
        ? t(msg("Effort: null"))
        : target.offeredEfforts.length === 0
          ? t(msg("No offered efforts"))
          : openCode
            ? t(msg`Variants: ${{ variants: target.offeredEfforts.join(", ") }}`)
            : t(msg`Efforts: ${{ efforts: target.offeredEfforts.join(", ") }}`);
    return {
      key: roleOptionKey(target),
      target,
      primary,
      detail,
      availability: formatRoleAvailability(target.availability, target.availabilityNote, t),
    };
  };
  const requirements = roleOptions.strategyRequirements;
  return {
    scope: options.scope,
    strategies: roleOptions.strategies.map((id) => {
      const requirement = formatStrategyRequirement(id, requirements?.[id], t);
      return requirement !== undefined ? { id, requirement } : { id };
    }),
    tierTargets: roleOptions.targets.filter((target) => target.kind === "tier").map(formatOption),
    pinnedTargets: roleOptions.targets
      .filter((target) => target.kind === "exact")
      .map(formatOption),
  };
}

export interface RoleDraftEffortRange {
  readonly min: string;
  readonly default: string;
  readonly max: string;
}

let nextDraftTargetCounter = 0;
function nextDraftTargetId(): string {
  nextDraftTargetCounter += 1;
  return `draft-target-${nextDraftTargetCounter}`;
}

export interface RoleDraftTargetItem {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly effort: RoleDraftEffortRange | null;
  readonly variant: string | null;
}

export type RoleDraftState =
  | { readonly mode: "strategy"; readonly strategy: string }
  | { readonly mode: "targets"; readonly targets: readonly RoleDraftTargetItem[] };

export function draftTargetFromOption(
  option: RoleRoutingOptionTarget,
  openCode: boolean,
): RoleDraftTargetItem {
  if (openCode) {
    return {
      id: nextDraftTargetId(),
      provider: option.provider,
      model: option.model,
      effort: null,
      variant: option.offeredEfforts?.[0] ?? null,
    };
  }
  return {
    id: nextDraftTargetId(),
    provider: option.provider,
    model: option.model,
    effort: option.defaultRange ? { ...option.defaultRange } : null,
    variant: null,
  };
}

export function initialRoleDraft(
  scope: RoleRoutingScope,
  role: RoleRoutingRole,
  roleOptions?: RoleRoutingRoleOptions,
): RoleDraftState {
  const rule = scope.rules[role];
  const openCode = isOpenCodeRoutingRole(role);
  if (rule && "strategy" in rule) {
    return { mode: "strategy", strategy: rule.strategy };
  }
  if (rule && !("strategy" in rule)) {
    return {
      mode: "targets",
      targets: rule.map((target) => ({
        id: nextDraftTargetId(),
        provider: target.provider,
        model: target.model ?? (target.tier ? `@${target.tier}` : ""),
        effort: openCode ? null : target.effort ? { ...target.effort } : null,
        variant: openCode ? (target.variant ?? null) : null,
      })),
    };
  }
  if (roleOptions?.strategies[0]) {
    return { mode: "strategy", strategy: roleOptions.strategies[0] };
  }
  if (roleOptions?.targets[0]) {
    return {
      mode: "targets",
      targets: [draftTargetFromOption(roleOptions.targets[0], openCode)],
    };
  }
  return { mode: "targets", targets: [] };
}

export function buildValidateDraftInput(
  scope: Pick<RoleRoutingScope, "id" | "preset">,
  role: RoleRoutingRole,
  draft: RoleDraftState,
): RoleRoutingValidateDraftInput {
  const openCode = isOpenCodeRoutingRole(role);
  const rule: RoleRoutingDraftRule =
    draft.mode === "strategy"
      ? { strategy: draft.strategy }
      : draft.targets.map((target) =>
          openCode
            ? {
                provider: target.provider,
                model: target.model,
                ...(target.variant !== null ? { variant: target.variant } : { variant: null }),
              }
            : {
                provider: target.provider,
                model: target.model,
                effort: target.effort,
              },
        );
  return {
    scope: scope.id,
    preset: scope.preset,
    overrides: { [role]: rule },
  };
}

export function formatValidationError(error: RoleRoutingValidationError, t: M): string {
  const messageKey = validationErrorLabels[error.code];
  const base = messageKey ? t(messageKey) : error.code;
  const suffix = error.detail ? `${error.code}: ${error.detail}` : error.code;
  return base === error.code ? suffix : `${base} (${suffix})`;
}

export function roleLadders(data: RoleRoutingView, role?: CoreRole) {
  return (data.ladders ?? [])
    .filter(
      (item) =>
        role === undefined ||
        role === "worker" ||
        role === "cu" ||
        (role === "reviewer" || role === "alternate_reviewer"
          ? item.class.startsWith("review")
          : item.class === "hard"),
    )
    .map((item) => `${item.provider} · ${item.class} · ${item.rungs.join(" → ")}`);
}

export function shouldShowStaticRouterGaps(
  capabilities: RoleRoutingCapabilities | undefined,
): boolean {
  return capabilities?.gapsRead !== true;
}

export function roleRoutingUnhealthySources(gaps: RoleRoutingGapsSection | undefined): readonly {
  readonly name: string;
  readonly status: "unavailable" | "truncated";
  readonly note: string | null;
}[] {
  if (gaps === undefined || gaps.status === "unavailable") return [];
  return Object.entries(gaps.sources).flatMap(([name, source]) =>
    source.status === "unavailable" || source.status === "truncated"
      ? [{ name, status: source.status, note: source.note }]
      : [],
  );
}

export function isRoleRoutingGapsCompleteMatch(gaps: RoleRoutingGapsSection | undefined): boolean {
  if (
    gaps === undefined ||
    gaps.status !== "available" ||
    gaps.degraded !== false ||
    gaps.liveConfigStatus !== "ok"
  ) {
    return false;
  }
  const { summary, roleComparisons, items, trials } = gaps;
  if (
    summary.openItems !== 0 ||
    summary.gaps !== 0 ||
    summary.staged !== 0 ||
    summary.trialRoles !== 0 ||
    summary.blocked !== 0 ||
    summary.unknown !== 0 ||
    summary.activeTrials !== 0 ||
    summary.matches !== roleComparisons.length
  ) {
    return false;
  }
  if (
    !roleComparisons.every(
      (comparison) => comparison.status === "match" && comparison.error === null,
    )
  ) {
    return false;
  }
  if (!items.every((item) => item.status === "match")) {
    return false;
  }
  if (!trials.every((trial) => trial.status === "match")) {
    return false;
  }
  return roleRoutingUnhealthySources(gaps).length === 0;
}

export function isRoleRoutingGapsStale(
  snapshot: RoleRoutingView["snapshot"],
  gaps: RoleRoutingGapsSection | undefined,
): {
  readonly stale: boolean;
  readonly gapsRevision: number | null;
  readonly liveRevision: number | null;
} {
  const liveRevision = snapshot.status === "available" ? snapshot.revision : null;
  const gapsRevision =
    gaps !== undefined && gaps.status !== "unavailable" ? gaps.liveRevision : null;
  return {
    stale: liveRevision !== null && gapsRevision !== null && liveRevision > gapsRevision,
    gapsRevision,
    liveRevision,
  };
}
