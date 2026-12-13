import * as Schema from "effect/Schema";

export const CORE_ROUTING_ROLES = [
  "orchestrator",
  "worker",
  "reviewer",
  "alternate_reviewer",
  "escalation",
  "cu",
] as const;
export const OPENCODE_ROUTING_ROLES = [
  "opencode_mechanical",
  "opencode_routine",
  "opencode_standard",
  "opencode_hard",
  "opencode_advisory",
] as const;

type Role = (typeof CORE_ROUTING_ROLES)[number] | (typeof OPENCODE_ROUTING_ROLES)[number];

export const RoleRoutingCapabilities = Schema.Struct({
  read: Schema.Boolean,
  snapshotRead: Schema.Boolean,
  historyRead: Schema.Boolean,
  boardDiscovery: Schema.Boolean,
  providerSwitches: Schema.Boolean,
  rankMetadata: Schema.Boolean,
  quotaTelemetry: Schema.Boolean,
});

const Effort = Schema.Literals(["low", "medium", "high", "xhigh"]);
const Tier = Schema.Literals(["small", "mid", "main", "frontier", "neon"]);
const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9@][a-zA-Z0-9_.@:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.@:-]*)?$/),
  Schema.isMaxLength(128),
);
export const RoleRoutingScopeId = Schema.String.check(
  Schema.isPattern(/^(?:general|project(?::[a-zA-Z0-9:%._-]{1,200})?)$/),
);
const Target = Schema.Struct({
  provider: Schema.Literals(["codex", "claude", "gemini", "opencode", "opencode-go"]),
  model: Schema.optionalKey(Identifier),
  tier: Schema.optionalKey(Tier),
  effort: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ default: Effort, min: Effort, max: Effort })),
  ),
  variant: Schema.optionalKey(Schema.NullOr(Identifier)),
});
const Rule = Schema.Union([
  Schema.Array(Target).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  Schema.Struct({
    strategy: Schema.Literals([
      "role-table",
      "author-keyed",
      "legacy-builder-keyed",
      "ranked",
      "claude-then-neon",
      "codex-neon-claude-failover",
      "neon-then-claude",
      "neon-then-codex",
      "codex-coordinator-recovery",
    ]),
    targets: Schema.optionalKey(
      Schema.Record(
        Schema.Literals(["codex", "claude", "gemini"]),
        Schema.Array(Target).check(Schema.isMaxLength(4)),
      ),
    ),
  }),
]);

export const RoleRoutingRules = Schema.Struct(
  Object.fromEntries(
    [...CORE_ROUTING_ROLES, ...OPENCODE_ROUTING_ROLES].map((role) => [
      role,
      Schema.optionalKey(Rule),
    ]),
  ) as Record<Role, Schema.optionalKey<typeof Rule>>,
);
export const RoleRoutingScope = Schema.Struct({
  id: RoleRoutingScopeId,
  label: Schema.optionalKey(Schema.String),
  source: Schema.Literals([
    "general",
    "project-default",
    "explicit-board-snapshot",
    "inherited-project",
  ]),
  preset: Schema.Literals(["current", "neon-orch"]),
  hashPrefix: Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}$/)),
  inheritsCoordinator: Schema.Boolean,
  rules: RoleRoutingRules,
});
export type RoleRoutingScope = typeof RoleRoutingScope.Type;

const CatalogProvider = Schema.Literals(["codex", "claude"]);
export const RoleRoutingCatalogEntry = Schema.Struct({
  provider: CatalogProvider,
  tier: Tier,
  model: Identifier,
  source: Schema.Literals(["live", "builtin", "unavailable"]),
});
export const RoleRoutingLadder = Schema.Struct({
  provider: CatalogProvider,
  class: Schema.Literals([
    "mechanical",
    "routine",
    "standard",
    "hard",
    "review",
    "review --recheck",
    "review --recheck (on credits)",
    "review --docs-only",
  ]),
  rungs: Schema.Array(Identifier),
});

export const RoleRoutingHistoryEntry = Schema.Struct({
  auditId: Identifier,
  revision: Schema.Int,
  timestampEt: Schema.String,
  scope: RoleRoutingScopeId,
  actorKind: Schema.Literals(["gui", "graham-message", "system"]),
  operationSummary: Schema.Literals(["preset", "created", "cleared", "updated"]),
  presetChange: Schema.optionalKey(
    Schema.Struct({
      from: Schema.Literals(["current", "neon-orch"]),
      to: Schema.Literals(["current", "neon-orch"]),
    }),
  ),
  overrides: Schema.Struct({ added: Schema.Int, changed: Schema.Int, cleared: Schema.Int }),
});

export const RoleRoutingInput = Schema.Struct({});
export const RoleRoutingView = Schema.Struct({
  snapshot: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: Schema.Literals(["router-gap-pure-read-only-show", "invalid-response"]),
    }),
    Schema.Struct({
      status: Schema.Literal("available"),
      revision: Schema.Int,
      handEdited: Schema.Boolean,
      invalid: Schema.Boolean,
      scopes: Schema.Array(RoleRoutingScope),
      desk: Schema.optionalKey(
        Schema.Struct({
          scope: RoleRoutingScopeId,
          hashPrefix: RoleRoutingScope.fields.hashPrefix,
        }),
      ),
    }),
  ]),
  history: Schema.NullOr(Schema.Array(RoleRoutingHistoryEntry)),
  catalog: Schema.NullOr(Schema.Array(RoleRoutingCatalogEntry)),
  ladders: Schema.NullOr(Schema.Array(RoleRoutingLadder)),
  providerSwitches: Schema.NullOr(Schema.Array(Schema.Literals(["codex", "claude"]))),
  rank: Schema.Union([
    Schema.Struct({ status: Schema.Literals(["unavailable", "absent"]) }),
    Schema.Struct({
      status: Schema.Literal("verified"),
      acceptedEt: Schema.String,
      expiresEt: Schema.String,
    }),
  ]),
});
export type RoleRoutingView = typeof RoleRoutingView.Type;
