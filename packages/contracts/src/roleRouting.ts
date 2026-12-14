import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ForwardCompatibleArray, TrimmedNonEmptyString } from "./baseSchemas.ts";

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
export const ROUTING_ROLES = [...CORE_ROUTING_ROLES, ...OPENCODE_ROUTING_ROLES] as const;

export type RoleRoutingRole = (typeof ROUTING_ROLES)[number];

const STRATEGY_NAMES = [
  "role-table",
  "author-keyed",
  "legacy-builder-keyed",
  "ranked",
  "claude-then-neon",
  "codex-neon-claude-failover",
  "neon-then-claude",
  "neon-then-codex",
  "codex-coordinator-recovery",
] as const;
type StrategyName = (typeof STRATEGY_NAMES)[number];

export const RoleRoutingCapabilities = Schema.Struct({
  read: Schema.Boolean,
  snapshotRead: Schema.Boolean,
  historyRead: Schema.Boolean,
  boardDiscovery: Schema.Boolean,
  providerSwitches: Schema.Boolean,
  rankMetadata: Schema.Boolean,
  quotaTelemetry: Schema.Boolean,
  optionsRead: Schema.optionalKey(Schema.Boolean),
  draftValidation: Schema.optionalKey(Schema.Boolean),
  targetRead: Schema.optionalKey(Schema.Boolean),
  gapsRead: Schema.optionalKey(Schema.Boolean),
});
export type RoleRoutingCapabilities = typeof RoleRoutingCapabilities.Type;

const Effort = Schema.Literals(["low", "medium", "high", "xhigh"]);
const EffortRange = Schema.Struct({ default: Effort, min: Effort, max: Effort });
const Tier = Schema.Literals(["small", "mid", "main", "frontier", "neon"]);
const CatalogTier = Schema.Literals(["small", "mid", "main", "frontier", "neon", "orchestrator"]);
const OptionTier = Schema.Literals([
  "small",
  "mid",
  "main",
  "frontier",
  "neon",
  "orchestrator",
  "cu",
  "review",
]);
const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9@][a-zA-Z0-9_.@:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.@:-]*)?$/),
  Schema.isMaxLength(128),
);
export const RoleRoutingScopeId = Schema.String.check(
  Schema.isPattern(/^(?:general|project(?::[a-zA-Z0-9:%._-]{1,200})?)$/),
);
export type RoleRoutingScopeId = typeof RoleRoutingScopeId.Type;

export const RoleRoutingScopeWithDeskId = Schema.String.check(
  Schema.isPattern(/^(?:general|desk|project(?::[a-zA-Z0-9:%._-]{1,200})?)$/),
);
export type RoleRoutingScopeWithDeskId = typeof RoleRoutingScopeWithDeskId.Type;

const RoleRoutingGapComparisonId = Schema.String.check(
  Schema.isPattern(
    /^cmp:(?:general|desk|project(?::[a-zA-Z0-9:%._-]{1,200})?):[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,127}$/,
  ),
);

const Preset = Schema.Literals(["current", "neon-orch"]);
const Strategy = Schema.Literals(STRATEGY_NAMES);
const Target = Schema.Struct({
  provider: Schema.Literals(["codex", "claude", "gemini", "opencode", "opencode-go"]),
  model: Schema.optionalKey(Identifier),
  tier: Schema.optionalKey(Tier),
  effort: Schema.optionalKey(Schema.NullOr(EffortRange)),
  variant: Schema.optionalKey(Schema.NullOr(Identifier)),
});
const Rule = Schema.Union([
  Schema.Array(Target).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  Schema.Struct({
    strategy: Strategy,
    targets: Schema.optionalKey(
      Schema.Record(
        Schema.Literals(["codex", "claude", "gemini"]),
        Schema.Array(Target).check(Schema.isMaxLength(4)),
      ),
    ),
  }),
]);

export const RoleRoutingRules = Schema.Struct(
  Object.fromEntries(ROUTING_ROLES.map((role) => [role, Schema.optionalKey(Rule)])) as Record<
    RoleRoutingRole,
    Schema.optionalKey<typeof Rule>
  >,
);
const ScopeEntry = Schema.Struct({ preset: Preset, overrides: RoleRoutingRules });
const AuditId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/));

export const RoleRoutingScope = Schema.Struct({
  id: RoleRoutingScopeId,
  label: Schema.optionalKey(Schema.String),
  source: Schema.Literals([
    "general",
    "project-default",
    "explicit-board-snapshot",
    "inherited-project",
  ]),
  preset: Preset,
  hashPrefix: Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}$/)),
  inheritsCoordinator: Schema.Boolean,
  rules: RoleRoutingRules,
  lastAuditId: Schema.optionalKey(AuditId),
  explicitEntry: Schema.optionalKey(Schema.NullOr(ScopeEntry)),
});
export type RoleRoutingScope = typeof RoleRoutingScope.Type;

const CatalogProvider = Schema.Literals(["codex", "claude", "gemini"]);
const LadderProvider = Schema.Literals(["codex", "claude"]);
const AvailabilityStatus = Schema.Literals(["available", "unavailable", "unknown"]);
export type RoleRoutingAvailabilityStatus = typeof AvailabilityStatus.Type;

export const RoleRoutingCatalogEntry = Schema.Struct({
  provider: CatalogProvider,
  tier: CatalogTier,
  model: Identifier,
  source: Schema.Literals(["live", "builtin", "unavailable"]),
  efforts: Schema.optionalKey(Schema.NullOr(Schema.Array(Effort))),
});
export type RoleRoutingCatalogEntry = typeof RoleRoutingCatalogEntry.Type;

const isLegacyCatalogEntry = (entry: RoleRoutingCatalogEntry): boolean =>
  (entry.provider === "codex" || entry.provider === "claude") && entry.tier !== "orchestrator";
export const RoleRoutingProviderAvailability = Schema.Struct({
  provider: CatalogProvider,
  availability: AvailabilityStatus,
  availabilityNote: Schema.NullOr(Identifier),
});
export type RoleRoutingProviderAvailability = typeof RoleRoutingProviderAvailability.Type;

export const RoleRoutingOptionTarget = Schema.Struct({
  kind: Schema.Literals(["tier", "exact"]),
  provider: Schema.Literals(["codex", "claude", "gemini", "opencode"]),
  model: Identifier,
  resolvedModel: Identifier,
  tier: Schema.NullOr(OptionTier),
  label: Schema.String.check(Schema.isMaxLength(160)),
  offeredEfforts: Schema.NullOr(Schema.Array(Identifier)),
  defaultRange: Schema.NullOr(EffortRange),
  availability: AvailabilityStatus,
  availabilityNote: Schema.NullOr(Identifier),
});
export type RoleRoutingOptionTarget = typeof RoleRoutingOptionTarget.Type;

const StrategyRequirements = Schema.Struct(
  Object.fromEntries(
    STRATEGY_NAMES.map((name) => [
      name,
      Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
    ]),
  ) as Record<StrategyName, Schema.optionalKey<Schema.String>>,
);

export const RoleRoutingRoleOptions = Schema.Struct({
  strategies: Schema.Array(Strategy),
  targets: Schema.Array(RoleRoutingOptionTarget),
  strategyRequirements: Schema.optionalKey(StrategyRequirements),
});
export type RoleRoutingRoleOptions = typeof RoleRoutingRoleOptions.Type;

export const RoleRoutingScopeOptions = Schema.Struct({
  scope: RoleRoutingScopeId,
  roles: Schema.Struct(
    Object.fromEntries(
      ROUTING_ROLES.map((role) => [role, Schema.optionalKey(RoleRoutingRoleOptions)]),
    ) as Record<RoleRoutingRole, Schema.optionalKey<typeof RoleRoutingRoleOptions>>,
  ),
});
export type RoleRoutingScopeOptions = typeof RoleRoutingScopeOptions.Type;

export const RoleRoutingLadder = Schema.Struct({
  provider: LadderProvider,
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
      from: Preset,
      to: Preset,
    }),
  ),
  overrides: Schema.Struct({ added: Schema.Int, changed: Schema.Int, cleared: Schema.Int }),
  restore: Schema.optionalKey(
    Schema.Struct({
      before: Schema.NullOr(ScopeEntry),
      after: Schema.NullOr(ScopeEntry),
    }),
  ),
});

export const RoleRoutingViewInclude = Schema.Literals(["target", "gaps"]);
export type RoleRoutingViewInclude = typeof RoleRoutingViewInclude.Type;

export const RoleRoutingInput = Schema.Struct({
  scope: Schema.optionalKey(RoleRoutingScopeId),
  include: Schema.optionalKey(Schema.Array(RoleRoutingViewInclude)),
});
export type RoleRoutingInput = typeof RoleRoutingInput.Type;

const DraftEffortRange = Schema.Struct({
  default: Identifier,
  min: Identifier,
  max: Identifier,
});
export const RoleRoutingDraftTarget = Schema.Struct({
  provider: Identifier,
  model: Identifier,
  effort: Schema.optionalKey(Schema.NullOr(DraftEffortRange)),
  variant: Schema.optionalKey(Schema.NullOr(Identifier)),
});
export type RoleRoutingDraftTarget = typeof RoleRoutingDraftTarget.Type;

export const RoleRoutingDraftRule = Schema.Union([
  Schema.Array(RoleRoutingDraftTarget).check(Schema.isMaxLength(8)),
  Schema.Struct({
    strategy: Identifier,
  }),
]);
export type RoleRoutingDraftRule = typeof RoleRoutingDraftRule.Type;

export const RoleRoutingValidateDraftInput = Schema.Struct({
  scope: RoleRoutingScopeId,
  preset: Preset,
  overrides: Schema.Struct(
    Object.fromEntries(
      ROUTING_ROLES.map((role) => [role, Schema.optionalKey(RoleRoutingDraftRule)]),
    ) as Record<RoleRoutingRole, Schema.optionalKey<typeof RoleRoutingDraftRule>>,
  ),
});
export type RoleRoutingValidateDraftInput = typeof RoleRoutingValidateDraftInput.Type;

export const RoleRoutingValidationError = Schema.Struct({
  code: Identifier,
  detail: Schema.String.check(Schema.isMaxLength(512)),
});
export type RoleRoutingValidationError = typeof RoleRoutingValidationError.Type;

export const RoleRoutingValidateDraftResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("valid"),
    errors: Schema.Array(RoleRoutingValidationError).check(Schema.isMaxLength(0)),
  }),
  Schema.Struct({
    status: Schema.Literal("invalid"),
    errors: Schema.Array(RoleRoutingValidationError).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(16),
    ),
  }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.Literals(["router-gap-draft-validation", "invalid-response"]),
  }),
]);
export type RoleRoutingValidateDraftResult = typeof RoleRoutingValidateDraftResult.Type;

const Revision = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const WriteFields = {
  scope: RoleRoutingScopeId,
  expectRevision: Revision,
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
};
export const RoleRoutingSetRoleInput = Schema.Struct({
  ...WriteFields,
  role: Schema.Literals(ROUTING_ROLES),
  rule: RoleRoutingDraftRule,
});
export const RoleRoutingSetPresetInput = Schema.Struct({ ...WriteFields, preset: Preset });
export const RoleRoutingResetScopeInput = Schema.Struct(WriteFields);
export const RoleRoutingRollbackInput = Schema.Struct({ ...WriteFields, auditId: AuditId });

export type RoleRoutingSetRoleInput = typeof RoleRoutingSetRoleInput.Type;
export type RoleRoutingSetPresetInput = typeof RoleRoutingSetPresetInput.Type;
export type RoleRoutingResetScopeInput = typeof RoleRoutingResetScopeInput.Type;
export type RoleRoutingRollbackInput = typeof RoleRoutingRollbackInput.Type;

export const RoleRoutingWriteResult = Schema.Struct({ revision: Revision });
export type RoleRoutingWriteResult = typeof RoleRoutingWriteResult.Type;

export class RoleRoutingRevisionConflictError extends Schema.TaggedError<RoleRoutingRevisionConflictError>()(
  "RoleRoutingRevisionConflictError",
  { currentRevision: Schema.NullOr(Revision) },
) {}

export class RoleRoutingWriteError extends Schema.TaggedError<RoleRoutingWriteError>()(
  "RoleRoutingWriteError",
  { code: Identifier },
) {}

const HashPrefix = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}$/));
const TargetProvider = Schema.Literals(["codex", "claude", "gemini", "opencode", "opencode-go"]);

export const RoleRoutingGapKind = Schema.Literals(["change", "trial", "blocker"]);
export type RoleRoutingGapKind = typeof RoleRoutingGapKind.Type;

export const RoleRoutingGapStatus = Schema.Literals([
  "match",
  "gap",
  "staged",
  "trial",
  "blocked",
  "unknown",
]);
export type RoleRoutingGapStatus = typeof RoleRoutingGapStatus.Type;

export const RoleRoutingGapBlockerKind = Schema.Literals([
  "needs-graham-decision",
  "needs-activation",
  "engineering",
  "trial-pending",
  "quota",
]);
export type RoleRoutingGapBlockerKind = typeof RoleRoutingGapBlockerKind.Type;

export const RoleRoutingRef = Schema.Struct({
  repo: Identifier,
  kind: Schema.Literals(["pr", "issue"]),
  number: Schema.Int,
  label: Schema.String,
});
export type RoleRoutingRef = typeof RoleRoutingRef.Type;

export const RoleRoutingDecisionRule = Schema.Struct({
  ruleId: Identifier,
  summary: Schema.String,
  requiresGrahamDecision: Schema.Boolean,
  requiresReviewedPr: Schema.Boolean,
});
export type RoleRoutingDecisionRule = typeof RoleRoutingDecisionRule.Type;

export const RoleRoutingTargetDecision = Schema.Struct({
  id: Identifier,
  decidedAtEt: Schema.String,
  decidedBy: Identifier,
  channel: Identifier,
  summary: Schema.String,
  supersedes: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RoleRoutingTargetDecision = typeof RoleRoutingTargetDecision.Type;

export const RoleRoutingTargetFailover = Schema.Struct({
  triggerWeeklyPercent: Schema.Int,
  backupUntilExhausted: Schema.Boolean,
  autoReturn: Schema.Boolean,
  returnMarginPercent: Schema.Int,
  returnDwellSeconds: Schema.Int,
});
export type RoleRoutingTargetFailover = typeof RoleRoutingTargetFailover.Type;

export const RoleRoutingTargetCandidate = Schema.Struct({
  label: Schema.String,
  rule: Rule,
  note: Schema.optionalKey(Schema.String),
});
export type RoleRoutingTargetCandidate = typeof RoleRoutingTargetCandidate.Type;

export const RoleRoutingTargetRole = Schema.Struct({
  decisionStatus: Schema.Literals(["decided", "pending-graham"]),
  decisionId: Schema.optionalKey(Schema.NullOr(Identifier)),
  rule: Schema.NullOr(Rule),
  placeholder: Schema.optionalKey(Schema.NullOr(Schema.Literal("PENDING-GRAHAM"))),
  candidates: Schema.optionalKey(Schema.Array(RoleRoutingTargetCandidate)),
  failover: Schema.optionalKey(Schema.NullOr(RoleRoutingTargetFailover)),
  requiresGrant: Schema.optionalKey(Schema.NullOr(Identifier)),
  summary: Schema.String,
  blockerIds: Schema.Array(Identifier),
  trialIds: Schema.Array(Identifier),
  notes: Schema.Array(Schema.String),
});
export type RoleRoutingTargetRole = typeof RoleRoutingTargetRole.Type;

export const RoleRoutingTargetWorkClassTarget = Schema.Struct({
  provider: TargetProvider,
  model: Identifier,
  effort: Schema.NullOr(Effort),
});
export type RoleRoutingTargetWorkClassTarget = typeof RoleRoutingTargetWorkClassTarget.Type;

export const RoleRoutingTargetWorkClass = Schema.Struct({
  targets: Schema.Array(RoleRoutingTargetWorkClassTarget),
  selection: Schema.String,
});
export type RoleRoutingTargetWorkClass = typeof RoleRoutingTargetWorkClass.Type;

export const RoleRoutingTargetGateRow = Schema.Struct({
  authors: Schema.Array(CatalogProvider),
  primary: Schema.NullOr(RoleRoutingTargetWorkClassTarget),
  fallback: Schema.NullOr(RoleRoutingTargetWorkClassTarget),
  fallbackCondition: Schema.String,
  hold: Schema.Boolean,
});
export type RoleRoutingTargetGateRow = typeof RoleRoutingTargetGateRow.Type;

export const RoleRoutingTargetProtectedFallback = Schema.Struct({
  provider: TargetProvider,
  model: Identifier,
  variant: Schema.NullOr(Identifier),
  requiresOptIn: Identifier,
  respectsThreeAuthorHold: Schema.Boolean,
  backlogIds: Schema.Array(Identifier),
});
export type RoleRoutingTargetProtectedFallback = typeof RoleRoutingTargetProtectedFallback.Type;

export const RoleRoutingTargetScope = Schema.Struct({
  label: Schema.String,
  source: Identifier,
  inheritedFrom: Schema.optionalKey(Schema.NullOr(RoleRoutingScopeWithDeskId)),
  roles: Schema.Record(Identifier, RoleRoutingTargetRole),
  workClasses: Schema.optionalKey(Schema.Record(Identifier, RoleRoutingTargetWorkClass)),
  gateMatrix: Schema.optionalKey(Schema.Array(RoleRoutingTargetGateRow)),
  protectedFallback: Schema.optionalKey(Schema.NullOr(RoleRoutingTargetProtectedFallback)),
});
export type RoleRoutingTargetScope = typeof RoleRoutingTargetScope.Type;

export const RoleRoutingTargetTrial = Schema.Struct({
  id: Identifier,
  subject: Identifier,
  provider: Schema.optionalKey(TargetProvider),
  model: Identifier,
  effort: Schema.NullOr(Identifier),
  role: Identifier,
  scope: Schema.optionalKey(Schema.NullOr(RoleRoutingScopeWithDeskId)),
  trialKind: Identifier,
  safePathSteps: Schema.optionalKey(Schema.Array(Schema.String)),
  decisionRule: RoleRoutingDecisionRule,
  ownerRepo: Schema.optionalKey(Identifier),
  refs: Schema.optionalKey(Schema.Array(RoleRoutingRef)),
});
export type RoleRoutingTargetTrial = typeof RoleRoutingTargetTrial.Type;

export const RoleRoutingTargetBacklogItem = Schema.Struct({
  id: Identifier,
  kind: RoleRoutingGapKind,
  blockerKind: RoleRoutingGapBlockerKind,
  backlog: Schema.Boolean,
  ownerRepo: Identifier,
  role: Schema.NullOr(Identifier),
  text: Schema.String,
  refs: Schema.optionalKey(Schema.Array(RoleRoutingRef)),
});
export type RoleRoutingTargetBacklogItem = typeof RoleRoutingTargetBacklogItem.Type;

export const RoleRoutingTargetSection = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("available"),
    chartVersion: Schema.Int,
    chartSha256Prefix: HashPrefix,
    updatedAtEt: Schema.String,
    invariants: Schema.Array(Schema.String),
    decisions: Schema.Array(RoleRoutingTargetDecision),
    scopes: Schema.Record(RoleRoutingScopeWithDeskId, RoleRoutingTargetScope),
    trials: Schema.Array(RoleRoutingTargetTrial),
    backlogItems: Schema.Array(RoleRoutingTargetBacklogItem),
  }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "router-gap-target",
      "command-failed",
      "invalid-response",
      "roles-target-unavailable",
    ]),
    detail: Schema.optionalKey(Schema.String),
  }),
]);
export type RoleRoutingTargetSection = typeof RoleRoutingTargetSection.Type;

export const RoleRoutingGapsSummary = Schema.Struct({
  matches: Schema.Int,
  gaps: Schema.Int,
  staged: Schema.Int,
  trialRoles: Schema.Int,
  blocked: Schema.Int,
  unknown: Schema.Int,
  activeTrials: Schema.Int,
  openItems: Schema.Int,
  needsGrahamCount: Schema.Int,
});
export type RoleRoutingGapsSummary = typeof RoleRoutingGapsSummary.Type;

export const RoleRoutingGapRoleComparison = Schema.Struct({
  id: RoleRoutingGapComparisonId,
  scope: RoleRoutingScopeWithDeskId,
  role: Identifier,
  status: RoleRoutingGapStatus,
  liveSummary: Schema.String,
  targetSummary: Schema.String,
  decisionStatus: Schema.Literals(["decided", "pending-graham"]),
  decisionId: Schema.NullOr(Identifier),
  blockerIds: Schema.Array(Identifier),
  trialIds: Schema.Array(Identifier),
  error: Schema.NullOr(Schema.String),
});
export type RoleRoutingGapRoleComparison = typeof RoleRoutingGapRoleComparison.Type;

export const RoleRoutingGapDeskCard = Schema.Struct({
  state: Schema.Literals(["open", "none-open", "unavailable"]),
  itemId: Schema.NullOr(Identifier),
  deskThreadId: Schema.NullOr(Schema.String),
  label: Schema.String,
});
export type RoleRoutingGapDeskCard = typeof RoleRoutingGapDeskCard.Type;

export const RoleRoutingGapActivationCardEvidence = Schema.Struct({
  status: Schema.Literals(["verified", "absent", "mismatch", "unknown"]),
  auditId: Schema.NullOr(Identifier),
  actorKind: Schema.NullOr(Schema.Literals(["graham-message", "gui"])),
  transportClass: Schema.NullOr(Schema.Literals(["direct_local", "direct_tailscale"])),
  opSha256Prefix: Schema.NullOr(HashPrefix),
  configRevision: Schema.NullOr(Revision),
  approvedAtEt: Schema.NullOr(Schema.String),
});
export type RoleRoutingGapActivationCardEvidence = typeof RoleRoutingGapActivationCardEvidence.Type;

export const RoleRoutingGapCanaryReceipt = Schema.Struct({
  scope: RoleRoutingScopeWithDeskId,
  receiptId: Identifier,
  targetModel: Identifier,
  targetEffort: Schema.NullOr(Identifier),
  fallbackVerified: Schema.Boolean,
  verifiedAtEt: Schema.String,
});
export type RoleRoutingGapCanaryReceipt = typeof RoleRoutingGapCanaryReceipt.Type;

export const RoleRoutingGapCanaryEvidence = Schema.Struct({
  status: Schema.Literals(["verified", "absent", "incomplete", "stale", "mismatch", "unknown"]),
  trialId: Identifier,
  observed: Schema.Int,
  required: Schema.Int,
  verifiedReceipts: Schema.Array(RoleRoutingGapCanaryReceipt),
});
export type RoleRoutingGapCanaryEvidence = typeof RoleRoutingGapCanaryEvidence.Type;

export const RoleRoutingGapItemEvidence = Schema.Struct({
  status: Schema.Literals(["verified", "missing", "unverified", "mismatch", "unknown"]),
  routeMatchesTarget: Schema.Boolean,
  activationCard: Schema.NullOr(RoleRoutingGapActivationCardEvidence),
  canary: Schema.NullOr(RoleRoutingGapCanaryEvidence),
  reason: Schema.NullOr(Schema.String),
});
export type RoleRoutingGapItemEvidence = typeof RoleRoutingGapItemEvidence.Type;

export const RoleRoutingGapItem = Schema.Struct({
  id: Identifier,
  kind: RoleRoutingGapKind,
  status: RoleRoutingGapStatus,
  text: Schema.String,
  blockerKind: Schema.NullOr(RoleRoutingGapBlockerKind),
  backlog: Schema.Boolean,
  ownerRepo: Schema.NullOr(Identifier),
  scope: Schema.NullOr(RoleRoutingScopeWithDeskId),
  role: Schema.NullOr(Identifier),
  dependsOn: Schema.Array(Identifier),
  refs: Schema.Array(RoleRoutingRef),
  deskCard: Schema.NullOr(RoleRoutingGapDeskCard),
  trialId: Schema.NullOr(Identifier),
  evidence: Schema.NullOr(RoleRoutingGapItemEvidence),
});
export type RoleRoutingGapItem = typeof RoleRoutingGapItem.Type;

export const RoleRoutingGapTrialSampleSize = Schema.Struct({
  observed: Schema.Int,
  required: Schema.Int,
  unit: Identifier,
  breakdown: Schema.optionalKey(
    Schema.Record(
      Identifier,
      Schema.Struct({
        observed: Schema.Int,
        required: Schema.Int,
      }),
    ),
  ),
});
export type RoleRoutingGapTrialSampleSize = typeof RoleRoutingGapTrialSampleSize.Type;

export const RoleRoutingGapTrialEvidence = Schema.Struct({
  status: Schema.Literals(["ok", "unavailable", "truncated", "unknown"]),
  grantState: Schema.optionalKey(Schema.NullOr(Identifier)),
  grantFallbackTarget: Schema.optionalKey(Schema.NullOr(Schema.String)),
  verifiedRuns: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  catalogAdvertised: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  quotaState: Schema.optionalKey(Schema.NullOr(Identifier)),
  notes: Schema.Array(Schema.String),
});
export type RoleRoutingGapTrialEvidence = typeof RoleRoutingGapTrialEvidence.Type;

export const RoleRoutingGapTrial = Schema.Struct({
  id: Identifier,
  subject: Identifier,
  provider: TargetProvider,
  model: Identifier,
  effort: Schema.NullOr(Identifier),
  role: Identifier,
  scope: Schema.NullOr(RoleRoutingScopeWithDeskId),
  trialKind: Identifier,
  status: RoleRoutingGapStatus,
  summary: Schema.String,
  evidence: RoleRoutingGapTrialEvidence,
  sampleSize: Schema.NullOr(RoleRoutingGapTrialSampleSize),
  decisionRule: RoleRoutingDecisionRule,
  ownerRepo: Identifier,
  refs: Schema.Array(RoleRoutingRef),
});
export type RoleRoutingGapTrial = typeof RoleRoutingGapTrial.Type;

export const RoleRoutingGapSourceHealth = Schema.Struct({
  status: Schema.Literals(["ok", "absent", "unavailable", "truncated"]),
  note: Schema.NullOr(Schema.String),
});
export type RoleRoutingGapSourceHealth = typeof RoleRoutingGapSourceHealth.Type;

const roleRoutingGapsPayloadFields = {
  evaluatedAtEt: Schema.String,
  liveRevision: Schema.NullOr(Revision),
  liveConfigStatus: Identifier,
  chartVersion: Schema.Int,
  chartSha256Prefix: HashPrefix,
  summary: RoleRoutingGapsSummary,
  roleComparisons: Schema.Array(RoleRoutingGapRoleComparison),
  items: Schema.Array(RoleRoutingGapItem),
  trials: Schema.Array(RoleRoutingGapTrial),
  sources: Schema.Record(Identifier, RoleRoutingGapSourceHealth),
};

export const RoleRoutingGapsSection = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("available"),
    degraded: Schema.Literal(false),
    ...roleRoutingGapsPayloadFields,
  }),
  Schema.Struct({
    status: Schema.Literal("partial"),
    degraded: Schema.Literal(true),
    ...roleRoutingGapsPayloadFields,
  }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "router-gap-gaps",
      "command-failed",
      "invalid-response",
      "roles-target-unavailable",
      "roles-state-unreadable",
    ]),
    detail: Schema.optionalKey(Schema.String),
  }),
]);
export type RoleRoutingGapsSection = typeof RoleRoutingGapsSection.Type;

const roleRoutingViewBaseFields = {
  writeSupported: Schema.optionalKey(Schema.Literal(true)),
  activeBindings: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        scope: RoleRoutingScopeId,
        hashPrefix: RoleRoutingScope.fields.hashPrefix,
      }),
    ),
  ),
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
  target: Schema.optionalKey(RoleRoutingTargetSection),
  gaps: Schema.optionalKey(RoleRoutingGapsSection),
};

/**
 * Older servers omit `providerAvailability`, `options`, and `extendedCatalog`.
 * Older clients decode `catalog` with only Codex/Claude and non-orchestrator tiers,
 * so Gemini and `orchestrator`-tier entries travel in `extendedCatalog` on the wire.
 * Decoded, every catalog entry lives in `catalog`, and missing new fields default to `null`.
 */
const RoleRoutingViewWire = Schema.Struct({
  ...roleRoutingViewBaseFields,
  catalog: Schema.NullOr(ForwardCompatibleArray(RoleRoutingCatalogEntry)),
  extendedCatalog: Schema.optionalKey(ForwardCompatibleArray(RoleRoutingCatalogEntry)),
  providerAvailability: Schema.optionalKey(
    Schema.NullOr(ForwardCompatibleArray(RoleRoutingProviderAvailability)),
  ),
  options: Schema.optionalKey(Schema.NullOr(RoleRoutingScopeOptions)),
});

const RoleRoutingViewDecoded = Schema.Struct({
  ...roleRoutingViewBaseFields,
  catalog: Schema.NullOr(Schema.Array(RoleRoutingCatalogEntry)),
  providerAvailability: Schema.NullOr(Schema.Array(RoleRoutingProviderAvailability)),
  options: Schema.NullOr(RoleRoutingScopeOptions),
});

export const RoleRoutingView = RoleRoutingViewWire.pipe(
  Schema.decodeTo(
    Schema.toType(RoleRoutingViewDecoded),
    SchemaTransformation.transform<
      typeof RoleRoutingViewDecoded.Type,
      typeof RoleRoutingViewWire.Type
    >({
      decode: ({ extendedCatalog, providerAvailability, options, catalog, ...rest }) => ({
        ...rest,
        catalog:
          catalog === null && extendedCatalog === undefined
            ? null
            : [...(catalog ?? []), ...(extendedCatalog ?? [])],
        providerAvailability: providerAvailability ?? null,
        options: options ?? null,
      }),
      encode: ({ catalog, providerAvailability, options, ...rest }) => {
        if (catalog === null) {
          return {
            ...rest,
            catalog: null,
            providerAvailability,
            options,
          };
        }
        const legacyCatalog = catalog.filter(isLegacyCatalogEntry);
        const extendedCatalog = catalog.filter((entry) => !isLegacyCatalogEntry(entry));
        return {
          ...rest,
          catalog: legacyCatalog,
          ...(extendedCatalog.length > 0 ? { extendedCatalog } : {}),
          providerAvailability,
          options,
        };
      },
    }),
  ),
);
export type RoleRoutingView = typeof RoleRoutingView.Type;
