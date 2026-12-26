import {
  CORE_ROUTING_ROLES,
  OPENCODE_ROUTING_ROLES,
  ROUTING_ROLES,
  RoleRoutingCatalogEntry,
  RoleRoutingGapsSection,
  RoleRoutingHistoryEntry,
  RoleRoutingLadder,
  RoleRoutingProviderAvailability,
  RoleRoutingRules,
  RoleRoutingScope,
  RoleRoutingScopeOptions,
  RoleRoutingTargetSection,
  RoleRoutingValidationError,
  type RoleRoutingValidateDraftInput,
  type RoleRoutingValidateDraftResult,
  type RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";

export const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const hash = /^[a-f0-9]{64}$/;
const readScope = Schema.decodeUnknownOption(RoleRoutingScope);
const readRules = Schema.decodeUnknownOption(RoleRoutingRules);
const readHistoryEntry = Schema.decodeUnknownOption(RoleRoutingHistoryEntry);
const readCatalogEntry = Schema.decodeUnknownOption(RoleRoutingCatalogEntry);
const readProviderAvailability = Schema.decodeUnknownOption(RoleRoutingProviderAvailability);
const readScopeOptions = Schema.decodeUnknownOption(RoleRoutingScopeOptions);
const readValidationError = Schema.decodeUnknownOption(RoleRoutingValidationError);
const readLadder = Schema.decodeUnknownOption(RoleRoutingLadder);
const readTargetSection = Schema.decodeUnknownOption(RoleRoutingTargetSection);
const readGapsSection = Schema.decodeUnknownOption(RoleRoutingGapsSection);
const openCodeRoles = new Set<string>(OPENCODE_ROUTING_ROLES);
const catalogProviders = ["codex", "claude", "gemini"] as const;

export const formatEastern = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  dateStyle: "medium",
  timeStyle: "long",
});

function roleRuleValues(value: unknown) {
  const rules = { ...record(value) };
  for (const role of OPENCODE_ROUTING_ROLES) {
    const targets = rules[role];
    if (Array.isArray(targets)) {
      rules[role] = targets.map((input: unknown) => {
        const { provider, model, effort } = record(input);
        return { provider, model, variant: effort };
      });
    }
  }
  return rules;
}

function scopeEntry(value: unknown) {
  if (value === null) return null;
  const { preset, overrides } = record(value);
  if ((preset !== "current" && preset !== "neon-orch") || overrides === undefined) return undefined;
  const rules = readRules(roleRuleValues(overrides));
  return rules._tag === "Some" ? { preset, overrides: rules.value } : undefined;
}

export function projectBindings(value: unknown): RoleRoutingView["activeBindings"] {
  const input = record(value);
  if (input.schema !== 1 || input.readOnly !== true || !Array.isArray(input.bindings))
    return undefined;
  const validScope = Schema.is(RoleRoutingScope.fields.id);
  const bindings: Array<NonNullable<RoleRoutingView["activeBindings"]>[number]> = [];
  for (const raw of input.bindings as ReadonlyArray<unknown>) {
    const { roles_scope: scope, roles_sha256: digest } = record(raw);
    if (!validScope(scope) || typeof digest !== "string" || !hash.test(digest)) return undefined;
    bindings.push({ scope, hashPrefix: digest.slice(0, 8) });
  }
  return bindings;
}

export function projectSnapshot(
  value: unknown,
  boards: ReadonlyMap<string, string> | null,
): RoleRoutingView["snapshot"] {
  const invalidResponse = { status: "unavailable", reason: "invalid-response" } as const;
  const data = record(value);
  if (
    data.schema !== 1 ||
    data.readOnly !== true ||
    typeof data.revision !== "number" ||
    !Number.isSafeInteger(data.revision) ||
    data.revision < 0
  )
    return invalidResponse;
  const rawScopes = record(data.scopes);
  const scopes: RoleRoutingScope[] = [];
  const projectOrchestrator = record(record(rawScopes.project).resolved).orchestrator;
  const strategy = record(projectOrchestrator).strategy;
  const cutover = strategy === "codex-coordinator-recovery" || strategy === "neon-then-codex";
  for (const [id, raw] of Object.entries(rawScopes)) {
    const entry = record(raw);
    const rules = readRules(roleRuleValues(entry.resolved));
    if (
      rules._tag === "None" ||
      CORE_ROUTING_ROLES.some((role) => rules.value[role] === undefined) ||
      typeof entry.roles_sha256 !== "string" ||
      !hash.test(entry.roles_sha256)
    )
      return invalidResponse;
    const label = boards?.get(id);
    const explicitEntry = entry.source === "inherited" ? null : scopeEntry(entry);
    const scope = readScope({
      id,
      ...(label ? { label } : {}),
      source: entry.source === "inherited" ? "inherited-project" : entry.source,
      preset: entry.preset,
      hashPrefix: entry.roles_sha256.slice(0, 8),
      inheritsCoordinator:
        entry.source === "explicit-board-snapshot" &&
        cutover &&
        !Object.hasOwn(record(entry.overrides), "orchestrator"),
      rules: rules.value,
      ...(explicitEntry === undefined ? {} : { explicitEntry }),
    });
    if (scope._tag === "None") return invalidResponse;
    scopes.push(scope.value);
  }
  if (!scopes.some((scope) => scope.id === "general")) return invalidResponse;
  const projects = scopes.find((scope) => scope.id === "project");
  if (projects && boards) {
    for (const [id, label] of boards) {
      if (!Object.hasOwn(rawScopes, id)) {
        scopes.push({ ...projects, id, label, source: "inherited-project", explicitEntry: null });
      }
    }
  }

  const rawDesk = record(data.desk);
  const deskScope = scopes.find(
    (scope) =>
      scope.id === rawDesk.scope &&
      record(rawScopes[scope.id]).roles_sha256 === rawDesk.roles_sha256,
  );
  const general = scopes.find((scope) => scope.id === "general");
  const derivedDesk =
    data.desk === undefined && data.host === "server"
      ? cutover && !Object.hasOwn(record(record(rawScopes.general).overrides), "orchestrator")
        ? projects
        : general
      : undefined;
  const deskSource = deskScope ?? derivedDesk;
  const desk = deskSource && { scope: deskSource.id, hashPrefix: deskSource.hashPrefix };
  return {
    status: "available",
    revision: data.revision,
    handEdited: data.handEdited === true,
    invalid: Array.isArray(data.reasons) && data.reasons.includes("roles-invalid"),
    scopes,
    ...(desk ? { desk } : {}),
  };
}

export function projectHistory(value: unknown): RoleRoutingView["history"] {
  const rows = record(value).history;
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((entry: unknown) => {
    const row = record(entry);
    if (
      row.event !== "prepare" ||
      row.file !== "config" ||
      row.scope === "rank" ||
      typeof row.at !== "number" ||
      DateTime.make(row.at * 1000)._tag === "None"
    )
      return [];
    const diff = record(row.diff);
    const from = record(diff.from);
    const to = record(diff.to);
    const previous = record(from.overrides);
    const next = record(to.overrides);
    const overrides = { added: 0, changed: 0, cleared: 0 };
    for (const role of [...CORE_ROUTING_ROLES, ...OPENCODE_ROUTING_ROLES]) {
      if (!Object.hasOwn(previous, role) && Object.hasOwn(next, role)) overrides.added++;
      else if (Object.hasOwn(previous, role) && !Object.hasOwn(next, role)) overrides.cleared++;
      else if (!NodeUtil.isDeepStrictEqual(previous[role], next[role])) overrides.changed++;
    }
    const isPreset = (preset: unknown) => preset === "current" || preset === "neon-orch";
    const presetChange =
      isPreset(from.preset) && isPreset(to.preset) && from.preset !== to.preset
        ? { from: from.preset, to: to.preset }
        : undefined;
    const beforeEntry = scopeEntry(
      Object.hasOwn(row, "before_scope_entry") ? row.before_scope_entry : diff.from,
    );
    const afterEntry = scopeEntry(
      Object.hasOwn(row, "after_scope_entry") ? row.after_scope_entry : diff.to,
    );
    const restore =
      typeof row.id === "string" &&
      /^[a-f0-9]{32}$/.test(row.id) &&
      beforeEntry !== undefined &&
      afterEntry !== undefined
        ? { before: beforeEntry, after: afterEntry }
        : undefined;
    const actor =
      typeof row.actor === "string" && row.actor.startsWith("g3-gui:") ? "gui" : row.actor;
    const decoded = readHistoryEntry({
      auditId: row.id,
      scope: row.scope,
      revision: row.revision,
      actorKind: actor,
      ...(restore === undefined ? {} : { restore }),
      timestampEt: formatEastern.format(row.at * 1000),
      operationSummary:
        diff.from === null
          ? "created"
          : diff.to === null
            ? "cleared"
            : presetChange
              ? "preset"
              : "updated",
      ...(presetChange ? { presetChange } : {}),
      overrides,
    });
    return decoded._tag === "Some" ? [decoded.value] : [];
  });
}

export function projectCatalog(value: unknown): RoleRoutingView["catalog"] {
  const { tiers, sources, tier_efforts: tierEfforts } = record(value);
  const tierMap = record(tiers);
  if (!catalogProviders.some((provider) => Object.hasOwn(tierMap, provider))) return null;
  return catalogProviders.flatMap((provider) => {
    const reportedSource = record(sources)[provider];
    const source =
      provider !== "gemini" && reportedSource === "builtin"
        ? "builtin"
        : typeof reportedSource === "string" && reportedSource.startsWith("/")
          ? "live"
          : "unavailable";
    const providerEfforts = record(record(tierEfforts)[provider]);
    return Object.entries(record(tierMap[provider])).flatMap(([tier, model]) => {
      const hasEfforts = Object.hasOwn(providerEfforts, tier);
      const decoded = readCatalogEntry({
        provider,
        tier,
        model,
        source,
        ...(hasEfforts ? { efforts: providerEfforts[tier] } : {}),
      });
      return decoded._tag === "Some" ? [decoded.value] : [];
    });
  });
}

export function projectProviderAvailability(
  value: unknown,
): RoleRoutingView["providerAvailability"] {
  const raw = record(value).availability;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = catalogProviders.flatMap((provider) => {
    if (!Object.hasOwn(raw, provider)) return [];
    const item = record((raw as Record<string, unknown>)[provider]);
    const decoded = readProviderAvailability({
      provider,
      availability: item.availability,
      availabilityNote: item.availabilityNote ?? null,
    });
    return decoded._tag === "Some" ? [decoded.value] : [];
  });
  return entries.length > 0 ? entries : null;
}

export function projectOptions(value: unknown, expectedScope: string): RoleRoutingView["options"] {
  const data = record(value);
  if (data.schema !== 1 || data.scope !== expectedScope) return null;
  const rawRoles = data.roles;
  if (rawRoles === null || typeof rawRoles !== "object" || Array.isArray(rawRoles)) return null;
  const projectedRoles: Record<string, unknown> = {};
  for (const role of ROUTING_ROLES) {
    if (Object.hasOwn(rawRoles, role)) {
      projectedRoles[role] = (rawRoles as Record<string, unknown>)[role];
    }
  }
  const decoded = readScopeOptions({ scope: data.scope, roles: projectedRoles });
  return decoded._tag === "Some" ? decoded.value : null;
}

export function routerRule(
  role: (typeof ROUTING_ROLES)[number],
  rule: NonNullable<RoleRoutingValidateDraftInput["overrides"][(typeof ROUTING_ROLES)[number]]>,
) {
  if ("strategy" in rule) return { strategy: rule.strategy };
  return rule.map((target) => ({
    provider: target.provider,
    model: target.model,
    effort: openCodeRoles.has(role) ? (target.variant ?? null) : (target.effort ?? null),
  }));
}

export function serializeDraftConfig(input: RoleRoutingValidateDraftInput): string {
  const overrides: Record<string, unknown> = {};
  for (const role of ROUTING_ROLES) {
    const rule = input.overrides[role];
    if (rule !== undefined) overrides[role] = routerRule(role, rule);
  }
  return JSON.stringify({
    schema: 1,
    revision: 0,
    scopes: {
      [input.scope]: {
        preset: input.preset,
        overrides,
      },
    },
  });
}

export function projectValidateDraft(
  result: { readonly exitCode: number; readonly stdout: unknown } | null,
): RoleRoutingValidateDraftResult {
  if (result === null) return { status: "unavailable", reason: "invalid-response" };
  const data = record(result.stdout);
  if (result.exitCode === 0 && data.valid === true) {
    return { status: "valid", errors: [] };
  }
  if (result.exitCode !== 0) {
    if (
      data.error === "roles-request-invalid" &&
      typeof data.detail === "string" &&
      /(?:unrecognized|unknown)\s+(?:arguments?|options?):?.*--draft/i.test(data.detail)
    ) {
      return { status: "unavailable", reason: "router-gap-draft-validation" };
    }
    const decoded = readValidationError({
      code: data.error,
      detail: typeof data.detail === "string" ? data.detail.slice(0, 512) : "",
    });
    if (decoded._tag === "Some") {
      return { status: "invalid", errors: [decoded.value] };
    }
  }
  return { status: "unavailable", reason: "invalid-response" };
}

export function projectLadders(value: unknown): RoleRoutingView["ladders"] {
  const ladders = record(value).ladders;
  if (!Object.hasOwn(record(ladders), "codex") && !Object.hasOwn(record(ladders), "claude"))
    return null;
  return (["codex", "claude"] as const).flatMap((provider) =>
    Object.entries(record(record(ladders)[provider])).flatMap(([kind, rungs]) => {
      const decoded = readLadder({ provider, class: kind, rungs });
      return decoded._tag === "Some" ? [decoded.value] : [];
    }),
  );
}

const ISO_TIMESTAMP_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maxDay = month === 2 && isLeapYear ? 29 : (DAYS_IN_MONTH[month] ?? 0);
  return day <= maxDay;
}

function formatEasternIso(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = ISO_TIMESTAMP_WITH_OFFSET.exec(raw);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const parsed = DateTime.make(raw);
  if (parsed._tag === "None") return null;
  return formatEastern.format(DateTime.toEpochMillis(parsed.value));
}

function sanitizeDetail(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 ? raw.slice(0, 512) : undefined;
}

function normalizeTargetRule(role: string, raw: unknown): unknown {
  if (!openCodeRoles.has(role) || !Array.isArray(raw)) return raw;
  return raw.map((item: unknown) => {
    const entry = record(item);
    return {
      provider: entry.provider,
      model: entry.model,
      variant: Object.hasOwn(entry, "variant") ? entry.variant : entry.effort,
    };
  });
}

export function projectTarget(
  output: { readonly exitCode: number; readonly stdout: unknown } | null,
): RoleRoutingTargetSection {
  if (output === null) {
    return { status: "unavailable", reason: "command-failed" };
  }
  const data = record(output.stdout);
  if (output.exitCode !== 0) {
    const detail = sanitizeDetail(data.detail);
    return {
      status: "unavailable",
      reason: "command-failed",
      ...(detail === undefined ? {} : { detail }),
    };
  }
  if (data.schema !== 1 || data.readOnly !== true) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  if (data.status === "unavailable") {
    const detail = sanitizeDetail(data.detail);
    return {
      status: "unavailable",
      reason:
        data.error === "roles-target-unavailable" ? "roles-target-unavailable" : "invalid-response",
      ...(detail === undefined ? {} : { detail }),
    };
  }
  if (data.status !== "available") {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const chartSha256 = data.chartSha256;
  const updatedAtEt = formatEasternIso(data.updatedAt);
  if (typeof chartSha256 !== "string" || !hash.test(chartSha256) || updatedAtEt === null) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  if (!Array.isArray(data.decisions)) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const decisions: unknown[] = [];
  for (const rawDecision of data.decisions as ReadonlyArray<unknown>) {
    const decision = record(rawDecision);
    const decidedAtEt = formatEasternIso(decision.decidedAt);
    if (decidedAtEt === null) return { status: "unavailable", reason: "invalid-response" };
    decisions.push({
      id: decision.id,
      decidedAtEt,
      decidedBy: decision.decidedBy,
      channel: decision.channel,
      summary: decision.summary,
      ...(decision.supersedes === undefined ? {} : { supersedes: decision.supersedes }),
    });
  }
  const rawScopes = data.scopes;
  if (rawScopes === null || typeof rawScopes !== "object" || Array.isArray(rawScopes)) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const scopes: Record<string, unknown> = {};
  for (const [scopeKey, rawScope] of Object.entries(rawScopes as Record<string, unknown>)) {
    const scope = record(rawScope);
    const rawRoles = scope.roles;
    if (rawRoles === null || typeof rawRoles !== "object" || Array.isArray(rawRoles)) {
      return { status: "unavailable", reason: "invalid-response" };
    }
    const roles: Record<string, unknown> = {};
    for (const [roleKey, rawRole] of Object.entries(rawRoles as Record<string, unknown>)) {
      const role = record(rawRole);
      const candidates = Array.isArray(role.candidates)
        ? (role.candidates as ReadonlyArray<unknown>).map((rawCandidate) => {
            const candidate = record(rawCandidate);
            return {
              label: candidate.label,
              rule: normalizeTargetRule(roleKey, candidate.rule),
              ...(candidate.note === undefined ? {} : { note: candidate.note }),
            };
          })
        : role.candidates;
      roles[roleKey] = {
        decisionStatus: role.decisionStatus,
        ...(role.decisionId === undefined ? {} : { decisionId: role.decisionId }),
        rule: normalizeTargetRule(roleKey, role.rule),
        ...(role.placeholder === undefined ? {} : { placeholder: role.placeholder }),
        ...(candidates === undefined ? {} : { candidates }),
        ...(role.failover === undefined ? {} : { failover: role.failover }),
        ...(role.requiresGrant === undefined ? {} : { requiresGrant: role.requiresGrant }),
        summary: role.summary,
        blockerIds: role.blockerIds,
        trialIds: role.trialIds,
        notes: role.notes,
      };
    }
    scopes[scopeKey] = {
      label: scope.label,
      source: scope.source,
      ...(scope.inheritedFrom === undefined ? {} : { inheritedFrom: scope.inheritedFrom }),
      roles,
      ...(scope.workClasses === undefined ? {} : { workClasses: scope.workClasses }),
      ...(scope.gateMatrix === undefined ? {} : { gateMatrix: scope.gateMatrix }),
      ...(scope.protectedFallback === undefined
        ? {}
        : { protectedFallback: scope.protectedFallback }),
    };
  }
  const decoded = readTargetSection({
    status: "available",
    chartVersion: data.chartVersion,
    chartSha256Prefix: chartSha256.slice(0, 8),
    updatedAtEt,
    invariants: data.invariants,
    decisions,
    scopes,
    trials: data.trials,
    backlogItems: data.backlogItems,
  });
  return decoded._tag === "Some"
    ? decoded.value
    : { status: "unavailable", reason: "invalid-response" };
}

function projectGapItemEvidence(raw: unknown): unknown {
  if (raw === null) return null;
  const ev = record(raw);
  let activationCard: unknown = null;
  if (ev.activationCard !== null && ev.activationCard !== undefined) {
    const card = record(ev.activationCard);
    const approvedAtEt = card.approvedAt === null ? null : formatEasternIso(card.approvedAt);
    if (card.approvedAt !== null && approvedAtEt === null) return undefined;
    activationCard = {
      status: card.status,
      auditId: card.auditId,
      actorKind: card.actorKind,
      transportClass: card.transportClass,
      opSha256Prefix: card.opSha256Prefix,
      configRevision: card.configRevision,
      approvedAtEt,
    };
  }
  let canary: unknown = null;
  if (ev.canary !== null && ev.canary !== undefined) {
    const can = record(ev.canary);
    if (!Array.isArray(can.verifiedReceipts)) return undefined;
    const verifiedReceipts: unknown[] = [];
    for (const rawReceipt of can.verifiedReceipts as ReadonlyArray<unknown>) {
      const receipt = record(rawReceipt);
      const verifiedAtEt = formatEasternIso(receipt.verifiedAt);
      if (verifiedAtEt === null) return undefined;
      verifiedReceipts.push({
        scope: receipt.scope,
        receiptId: receipt.receiptId,
        targetModel: receipt.targetModel,
        targetEffort: receipt.targetEffort,
        fallbackVerified: receipt.fallbackVerified,
        verifiedAtEt,
      });
    }
    canary = {
      status: can.status,
      trialId: can.trialId,
      observed: can.observed,
      required: can.required,
      verifiedReceipts,
    };
  }
  return {
    status: ev.status,
    routeMatchesTarget: ev.routeMatchesTarget,
    activationCard,
    canary,
    reason: ev.reason,
  };
}

export function projectGaps(
  output: { readonly exitCode: number; readonly stdout: unknown } | null,
): RoleRoutingGapsSection {
  if (output === null) {
    return { status: "unavailable", reason: "command-failed" };
  }
  const data = record(output.stdout);
  if (output.exitCode !== 0) {
    const detail = sanitizeDetail(data.detail);
    return {
      status: "unavailable",
      reason: "command-failed",
      ...(detail === undefined ? {} : { detail }),
    };
  }
  if (data.schema !== 1 || data.readOnly !== true) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  if (data.status === "unavailable") {
    const detail = sanitizeDetail(data.detail);
    const reason =
      data.error === "roles-target-unavailable" || data.error === "roles-state-unreadable"
        ? data.error
        : "invalid-response";
    return {
      status: "unavailable",
      reason,
      ...(detail === undefined ? {} : { detail }),
    };
  }
  if (data.status !== "available" && data.status !== "partial") {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const chartSha256 = data.chartSha256;
  const evaluatedAtEt = formatEasternIso(data.evaluatedAt);
  if (typeof chartSha256 !== "string" || !hash.test(chartSha256) || evaluatedAtEt === null) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  if (!Array.isArray(data.items)) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const items: unknown[] = [];
  for (const rawItem of data.items as ReadonlyArray<unknown>) {
    const item = record(rawItem);
    const evidence = projectGapItemEvidence(item.evidence);
    if (evidence === undefined) return { status: "unavailable", reason: "invalid-response" };
    items.push({
      id: item.id,
      kind: item.kind,
      status: item.status,
      text: item.text,
      blockerKind: item.blockerKind,
      backlog: item.backlog,
      ownerRepo: item.ownerRepo,
      scope: item.scope,
      role: item.role,
      dependsOn: item.dependsOn,
      refs: item.refs,
      deskCard: item.deskCard,
      trialId: item.trialId,
      evidence,
    });
  }
  const hasLiveRevision =
    Object.hasOwn(data, "liveRevision") || Object.hasOwn(data, "live_revision");
  if (!hasLiveRevision) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const liveRevision = Object.hasOwn(data, "liveRevision") ? data.liveRevision : data.live_revision;
  const decoded = readGapsSection({
    status: data.status,
    degraded: data.degraded,
    evaluatedAtEt,
    liveRevision,
    liveConfigStatus: data.liveConfigStatus,
    chartVersion: data.chartVersion,
    chartSha256Prefix: chartSha256.slice(0, 8),
    summary: data.summary,
    roleComparisons: data.roleComparisons,
    items,
    trials: data.trials,
    sources: data.sources,
  });
  return decoded._tag === "Some"
    ? decoded.value
    : { status: "unavailable", reason: "invalid-response" };
}
