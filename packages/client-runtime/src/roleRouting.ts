import {
  CORE_ROUTING_ROLES,
  OPENCODE_ROUTING_ROLES,
  type RoleRoutingScope,
  type RoleRoutingView,
} from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";

type CoreRole = (typeof CORE_ROUTING_ROLES)[number];
type Rule = NonNullable<RoleRoutingScope["rules"][CoreRole]>;
type Target = Extract<Rule, readonly unknown[]>[number];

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

export const routerGaps = [
  msg("1. Pure read-only show is required for active snapshots."),
  msg("2. Read-only quota and pacing telemetry is unavailable."),
  msg("3. The router has no read-only rank command."),
  msg("4. Evaluated model eligibility and effort rungs are unavailable."),
  msg("5. Per-PR review gate qualification is unavailable."),
  msg("6. Complete evaluated escalation ladders are unavailable."),
  msg("7. Inherited boards require readable host board metadata."),
  msg("8. Config history exposes only structural changes."),
  msg("9. Bound task and PR hashes are unavailable."),
];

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

export function openCodeJobs(scope: RoleRoutingScope, t: M) {
  return OPENCODE_ROUTING_ROLES.flatMap((id) => {
    const targets = scope.rules[id];
    return targets && !("strategy" in targets)
      ? [{ id, targets: targets.map((target) => targetLabel(target, t)) }]
      : [];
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
  const entries = (data.catalog ?? []).map(({ model, tier, source }) => {
    const origin = t(msg`Catalog: ${{ source }}`);
    const floor =
      role === "reviewer" || role === "alternate_reviewer"
        ? tier === "small"
          ? t(msg("Fails all review gate floors"))
          : tier === "mid"
            ? t(msg("Docs-only floor only (mid). Code and standard gates require main."))
            : ""
        : "";
    return [model, tier, origin, floor].filter(Boolean).join(" · ");
  });
  return [
    ...entries,
    ...["gemini-4-neon", "gemini-pro-orchestrator-neon"].map(
      (model) =>
        `${model} · ${t(msg("Static transport definition. Catalog status: unavailable."))}`,
    ),
  ];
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
