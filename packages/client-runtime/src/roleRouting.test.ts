import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  RoleRoutingGapsSection,
  RoleRoutingScope,
  RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "./connection/model.ts";
import { EnvironmentRegistry } from "./connection/registry.ts";
import { EnvironmentSupervisor } from "./connection/supervisor.ts";
import * as Persistence from "./platform/persistence.ts";
import * as RpcHttp from "./rpc/http.ts";
import type { RpcSession } from "./rpc/session.ts";
import type { ConnectionCatalogEntry } from "./connection/catalog.ts";
import * as EnvironmentServers from "./state/environmentServers.ts";
import { createServerEnvironmentAtoms } from "./state/server.ts";
import { createEnvironmentSessionAtoms } from "./state/session.ts";
import {
  activeRouterGaps,
  buildValidateDraftInput,
  draftTargetFromOption,
  formatRoleAvailability,
  formatStrategyRequirement,
  formatValidationError,
  initialRoleDraft,
  isRoleRoutingGapsCompleteMatch,
  isRoleRoutingGapsStale,
  openCodeJobs,
  providerAvailabilityBadges,
  resolveRoleRoutingCache,
  roleEligibleOptions,
  roleRoutingUnhealthySources,
  rolesCatalog,
  shouldShowStaticRouterGaps,
} from "./roleRouting.ts";

const t = mSource;

const baseScope: RoleRoutingScope = {
  id: "project",
  source: "project-default",
  preset: "current",
  hashPrefix: "12345678",
  inheritsCoordinator: false,
  rules: {
    orchestrator: { strategy: "role-table" },
    worker: { strategy: "role-table" },
    reviewer: { strategy: "author-keyed" },
    alternate_reviewer: { strategy: "author-keyed" },
    escalation: {
      strategy: "ranked",
      targets: {
        codex: [
          {
            provider: "codex",
            tier: "main",
            effort: { min: "high", default: "high", max: "xhigh" },
          },
        ],
        claude: [],
        gemini: [],
      },
    },
    cu: [{ provider: "codex", model: "@cu", effort: null }],
    opencode_mechanical: [
      { provider: "opencode", model: "opencode-go/kimi-k3.1-pro", variant: "high" },
    ],
  },
};

const r1View: RoleRoutingView = {
  snapshot: {
    status: "available",
    revision: 6,
    handEdited: false,
    invalid: false,
    scopes: [baseScope],
    desk: { scope: "project", hashPrefix: "12345678" },
  },
  history: [],
  catalog: [
    { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
    { provider: "claude", tier: "mid", model: "claude-sonnet-5-5", source: "live" },
    {
      provider: "gemini",
      tier: "neon",
      model: "gemini-5-neon",
      source: "live",
      efforts: ["low", "medium", "high", "xhigh"],
    },
    {
      provider: "gemini",
      tier: "orchestrator",
      model: "gemini-pro-orchestrator-neon",
      source: "live",
      efforts: null,
    },
  ],
  providerAvailability: [
    { provider: "codex", availability: "available", availabilityNote: null },
    { provider: "claude", availability: "unavailable", availabilityNote: "off-in-routing" },
    { provider: "gemini", availability: "unknown", availabilityNote: "cached-quota-unavailable" },
  ],
  options: {
    scope: "project",
    roles: {
      orchestrator: {
        strategies: ["role-table", "neon-then-codex"],
        strategyRequirements: {
          "neon-then-codex":
            "Requires the existing server coordinator policy and failover authorization.",
        },
        targets: [
          {
            kind: "tier",
            provider: "gemini",
            model: "@orchestrator",
            resolvedModel: "gemini-pro-orchestrator-neon",
            tier: "orchestrator",
            label: "@orchestrator",
            offeredEfforts: null,
            defaultRange: null,
            availability: "unknown",
            availabilityNote: "cached-quota-unavailable",
          },
          {
            kind: "exact",
            provider: "claude",
            model: "claude-opus-5-5",
            resolvedModel: "claude-opus-5-5",
            tier: "main",
            label: "claude-opus-5-5",
            offeredEfforts: ["low", "medium", "high"],
            defaultRange: { min: "low", default: "medium", max: "high" },
            availability: "unavailable",
            availabilityNote: "off-in-routing",
          },
        ],
      },
      opencode_mechanical: {
        strategies: [],
        targets: [
          {
            kind: "exact",
            provider: "opencode",
            model: "opencode-go/kimi-k3.1-pro",
            resolvedModel: "opencode-go/kimi-k3.1-pro",
            tier: null,
            label: "opencode-go/kimi-k3.1-pro",
            offeredEfforts: ["low", "high", "max"],
            defaultRange: null,
            availability: "unknown",
            availabilityNote: "cached-quota-unavailable",
          },
        ],
      },
    },
  },
  ladders: [],
  providerSwitches: ["claude"],
  rank: { status: "absent" },
};

describe("roleRouting presentation and draft helpers", () => {
  it("renders live Gemini catalog tiers with cached availability and drops static fallback text", () => {
    const lines = rolesCatalog(r1View, t, "reviewer");
    expect(lines.some((line) => line.includes("gemini-5-neon") && line.includes("neon"))).toBe(
      true,
    );
    expect(
      lines.some(
        (line) =>
          line.includes("gemini-pro-orchestrator-neon") &&
          line.includes("orchestrator") &&
          line.includes("Effort: null"),
      ),
    ).toBe(true);
    expect(lines.some((line) => line.includes("Static transport definition"))).toBe(false);

    const badges = providerAvailabilityBadges(r1View, t);
    expect(badges?.map((item) => [item.providerLabel, item.badge.summary])).toEqual([
      ["Codex", "Available"],
      ["Claude", "Unavailable · Switched off in routing"],
      ["Gemini", "Unknown · Cached quota unavailable"],
    ]);
    expect(formatRoleAvailability("unavailable", "model-pool-full", t).summary).toBe(
      "Unavailable · Model pool full",
    );
  });

  it("falls back cleanly when Gemini catalog is absent or router is pre-R1", () => {
    const missingGeminiCache: RoleRoutingView = {
      ...r1View,
      catalog: r1View.catalog!.filter((entry) => entry.provider !== "gemini"),
      providerAvailability: [
        { provider: "codex", availability: "available", availabilityNote: null },
        { provider: "gemini", availability: "unknown", availabilityNote: "catalog-unavailable" },
      ],
    };
    const missingLines = rolesCatalog(missingGeminiCache, t);
    expect(missingLines.at(-1)).toBe(
      "Gemini · Catalog status: unavailable. · Unknown · Catalog unavailable",
    );

    const preR1: RoleRoutingView = {
      ...missingGeminiCache,
      providerAvailability: null,
      options: null,
    };
    expect(
      rolesCatalog(preR1, t).some((line) => line.includes("Static transport definition")),
    ).toBe(true);
    expect(activeRouterGaps(preR1, t)).toHaveLength(9);
    expect(activeRouterGaps(r1View, t)).toHaveLength(7);
  });

  it("groups eligible options into auto-adopt @tier and pinned models with availability and requirements", () => {
    const orchestrator = roleEligibleOptions(r1View.options, "orchestrator", t);
    expect(orchestrator).not.toBeNull();
    expect(orchestrator?.strategies).toEqual([
      { id: "role-table" },
      {
        id: "neon-then-codex",
        requirement: "Requires the existing server coordinator policy and failover authorization.",
      },
    ]);
    expect(orchestrator?.tierTargets).toHaveLength(1);
    expect(orchestrator?.tierTargets[0]?.primary).toBe(
      "Gemini · @orchestrator → gemini-pro-orchestrator-neon",
    );
    expect(orchestrator?.tierTargets[0]?.detail).toBe("Effort: null");
    expect(orchestrator?.pinnedTargets).toHaveLength(1);
    expect(orchestrator?.pinnedTargets[0]?.availability.summary).toBe(
      "Unavailable · Switched off in routing",
    );

    const openCode = roleEligibleOptions(r1View.options, "opencode_mechanical", t);
    expect(openCode?.pinnedTargets[0]?.detail).toContain("low, high, max");

    const localizedT = ((key: string) => `[localized] ${key}`) as typeof t;
    const localizedOrchestrator = roleEligibleOptions(r1View.options, "orchestrator", localizedT);
    expect(localizedOrchestrator?.strategies).toEqual([
      { id: "role-table" },
      {
        id: "neon-then-codex",
        requirement:
          "[localized] Requires the existing server coordinator policy and failover authorization.",
      },
    ]);
    expect(
      formatStrategyRequirement(
        "codex-coordinator-recovery",
        "Requires the existing server coordinator policy and failover authorization.",
        localizedT,
      ),
    ).toBe(
      "[localized] Requires the existing server coordinator policy and failover authorization.",
    );
  });

  it("clears and hides cached Roles data when read permission is revoked or a read fails", () => {
    const loaded = resolveRoleRoutingCache(null, {
      environmentId: "env-a",
      denied: false,
      data: r1View,
      error: null,
    });
    expect(loaded.visibleData).toBe(r1View);
    expect(loaded.nextCache).toEqual({ environmentId: "env-a", data: r1View });

    const duringScopeSwitch = resolveRoleRoutingCache(loaded.nextCache, {
      environmentId: "env-a",
      denied: false,
      data: null,
      error: null,
    });
    expect(duringScopeSwitch.visibleData).toBe(r1View);
    expect(duringScopeSwitch.nextCache).toBe(loaded.nextCache);

    const revoked = resolveRoleRoutingCache(loaded.nextCache, {
      environmentId: "env-a",
      denied: true,
      data: null,
      error: null,
    });
    expect(revoked.visibleData).toBeNull();
    expect(revoked.nextCache).toBeNull();

    const regrantedLoading = resolveRoleRoutingCache(revoked.nextCache, {
      environmentId: "env-a",
      denied: false,
      data: null,
      error: null,
    });
    expect(regrantedLoading.visibleData).toBeNull();

    const errored = resolveRoleRoutingCache(loaded.nextCache, {
      environmentId: "env-a",
      denied: false,
      data: r1View,
      error: "Permission denied.",
    });
    expect(errored.visibleData).toBeNull();
    expect(errored.nextCache).toBeNull();

    const switchedEnv = resolveRoleRoutingCache(loaded.nextCache, {
      environmentId: "env-b",
      denied: false,
      data: null,
      error: null,
    });
    expect(switchedEnv.visibleData).toBeNull();
    expect(switchedEnv.nextCache).toBeNull();
  });

  it("builds read-only validateDraft inputs and formats router validation errors", () => {
    const escalationDraft = initialRoleDraft(baseScope, "escalation");
    expect(escalationDraft).toEqual({ mode: "strategy", strategy: "ranked" });
    expect(buildValidateDraftInput(baseScope, "escalation", escalationDraft)).toEqual({
      scope: "project",
      preset: "current",
      overrides: { escalation: { strategy: "ranked" } },
    });

    const openCodeOption = r1View.options!.roles.opencode_mechanical!.targets[0]!;
    const openCodeDraft = {
      mode: "targets" as const,
      targets: [draftTargetFromOption(openCodeOption, true)],
    };
    expect(buildValidateDraftInput(baseScope, "opencode_mechanical", openCodeDraft)).toEqual({
      scope: "project",
      preset: "current",
      overrides: {
        opencode_mechanical: [
          { provider: "opencode", model: "opencode-go/kimi-k3.1-pro", variant: "low" },
        ],
      },
    });

    expect(formatValidationError({ code: "roles-codex-orchestrator", detail: "@main" }, t)).toBe(
      "Codex cannot be assigned as an explicit Orchestrator target. (roles-codex-orchestrator: @main)",
    );
  });

  it("includes OpenCode roles with eligible targets even on a default scope without a rule", () => {
    const { opencode_mechanical: _omitted, ...defaultRules } = baseScope.rules;
    const generalScope: RoleRoutingScope = {
      ...baseScope,
      id: "general",
      source: "general",
      rules: defaultRules,
    };
    const openCodeTarget = r1View.options!.roles.opencode_mechanical!.targets[0]!;
    const generalOptions: NonNullable<RoleRoutingView["options"]> = {
      scope: "general",
      roles: {
        opencode_mechanical: { strategies: [], targets: [openCodeTarget] },
        opencode_routine: { strategies: [], targets: [] },
      },
    };

    expect(openCodeJobs(generalScope, t, generalOptions)).toEqual([
      { id: "opencode_mechanical", targets: [] },
    ]);
    expect(openCodeJobs(generalScope, t, r1View.options)).toEqual([]);
    expect(openCodeJobs(generalScope, t, null)).toEqual([]);
    expect(openCodeJobs(baseScope, t, null)).toEqual([
      {
        id: "opencode_mechanical",
        targets: ["opencode · opencode-go/kimi-k3.1-pro · Variant: high"],
      },
    ]);
    expect(
      openCodeJobs(baseScope, t, {
        scope: "project",
        roles: {
          opencode_mechanical: { strategies: [], targets: [openCodeTarget] },
          opencode_standard: { strategies: [], targets: [openCodeTarget] },
        },
      }),
    ).toEqual([
      {
        id: "opencode_mechanical",
        targets: ["opencode · opencode-go/kimi-k3.1-pro · Variant: high"],
      },
      { id: "opencode_standard", targets: [] },
    ]);
  });

  it("enforces strict complete-match gating, stale-after-write detection, and static disclosure replacement", () => {
    const completeMatchGaps: Extract<RoleRoutingGapsSection, { status: "available" }> = {
      status: "available",
      degraded: false,
      evaluatedAtEt: "Dec 14, 2026, 11:15:00 AM EST",
      liveRevision: 6,
      liveConfigStatus: "ok",
      chartVersion: 1,
      chartSha256Prefix: "abcdef01",
      summary: {
        matches: 1,
        gaps: 0,
        staged: 0,
        trialRoles: 0,
        blocked: 0,
        unknown: 0,
        activeTrials: 0,
        openItems: 0,
        needsGrahamCount: 0,
      },
      roleComparisons: [
        {
          id: "cmp:general:orchestrator",
          scope: "general",
          role: "orchestrator",
          status: "match",
          liveSummary: "role-table",
          targetSummary: "role-table",
          decisionStatus: "decided",
          decisionId: "d-2026-12-14-general-most-room",
          blockerIds: [],
          trialIds: [],
          error: null,
        },
      ],
      items: [],
      trials: [],
      sources: {
        "roles-config": { status: "ok", note: null },
        "desk-astra-grant": { status: "absent", note: "not-issued" },
      },
    };

    expect(isRoleRoutingGapsCompleteMatch(completeMatchGaps)).toBe(true);
    expect(isRoleRoutingGapsCompleteMatch(undefined)).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        status: "partial",
        degraded: true,
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        summary: { ...completeMatchGaps.summary, unknown: 1 },
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        summary: { ...completeMatchGaps.summary, activeTrials: 1 },
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        summary: { ...completeMatchGaps.summary, gaps: 1 },
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        sources: {
          ...completeMatchGaps.sources,
          "cached-quota": { status: "unavailable", note: "stale" },
        },
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        sources: {
          ...completeMatchGaps.sources,
          "pick-ledger": { status: "truncated", note: "tail-capped" },
        },
      }),
    ).toBe(false);
    // Counters saying zero open/unknown/gaps must not override row-level status or comparison errors.
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        items: [
          {
            id: "unknown-item-contradicting-summary",
            kind: "blocker",
            status: "unknown",
            text: "Unknown blocker despite zero counters.",
            blockerKind: null,
            backlog: false,
            ownerRepo: null,
            scope: "general",
            role: "orchestrator",
            dependsOn: [],
            refs: [],
            deskCard: null,
            trialId: null,
            evidence: null,
          },
        ],
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        trials: [
          {
            id: "trial-contradicting-summary",
            subject: "astra",
            provider: "codex",
            model: "gpt-6.3-astra",
            effort: "medium",
            role: "orchestrator",
            scope: "general",
            trialKind: "canary",
            status: "trial",
            summary: "Active trial despite zero counters.",
            evidence: { status: "ok", notes: [] },
            sampleSize: null,
            decisionRule: {
              ruleId: "rule-1",
              summary: "Needs canary.",
              requiresGrahamDecision: false,
              requiresReviewedPr: false,
            },
            ownerRepo: "tehss1/uit-router",
            refs: [],
          },
        ],
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        roleComparisons: [{ ...completeMatchGaps.roleComparisons[0]!, status: "unknown" }],
      }),
    ).toBe(false);
    expect(
      isRoleRoutingGapsCompleteMatch({
        ...completeMatchGaps,
        roleComparisons: [
          { ...completeMatchGaps.roleComparisons[0]!, status: "match", error: "eval-error" },
        ],
      }),
    ).toBe(false);

    expect(
      roleRoutingUnhealthySources({
        ...completeMatchGaps,
        status: "partial",
        degraded: true,
        sources: {
          "roles-config": { status: "ok", note: null },
          "cached-quota": { status: "unavailable", note: "stale" },
          "pick-ledger": { status: "truncated", note: "tail-capped" },
        },
      }),
    ).toEqual([
      { name: "cached-quota", status: "unavailable", note: "stale" },
      { name: "pick-ledger", status: "truncated", note: "tail-capped" },
    ]);

    expect(isRoleRoutingGapsStale(r1View.snapshot, completeMatchGaps)).toEqual({
      stale: false,
      gapsRevision: 6,
      liveRevision: 6,
    });
    expect(
      isRoleRoutingGapsStale(r1View.snapshot, { ...completeMatchGaps, liveRevision: 5 }),
    ).toEqual({
      stale: true,
      gapsRevision: 5,
      liveRevision: 6,
    });

    expect(shouldShowStaticRouterGaps(undefined)).toBe(true);
    expect(
      shouldShowStaticRouterGaps({
        read: true,
        snapshotRead: true,
        historyRead: true,
        boardDiscovery: true,
        providerSwitches: true,
        rankMetadata: false,
        quotaTelemetry: false,
        gapsRead: false,
      }),
    ).toBe(true);
    expect(
      shouldShowStaticRouterGaps({
        read: true,
        snapshotRead: true,
        historyRead: true,
        boardDiscovery: true,
        providerSwitches: true,
        rankMetadata: false,
        quotaTelemetry: false,
        gapsRead: true,
      }),
    ).toBe(false);
  });

  it.effect(
    "refreshes mounted Remaining queries only for the written environment while keeping inactive queries lazy",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("roles-env-a");
        const envB = EnvironmentId.make("roles-env-b");
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const grantWrite: AuthSessionState = {
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "test",
          },
          scopes: [AuthOrchestrationReadScope, AuthProvidersManageScope],
          permissions: [AuthOrchestrationReadScope, AuthProvidersManageScope],
          roleRoutingWrite: true,
        };

        const revisions = new Map<EnvironmentId, number>([
          [envA, 6],
          [envB, 10],
        ]);
        const gapsCalls: Array<{ readonly environmentId: EnvironmentId; readonly scope?: string }> =
          [];

        const makeSupervisor = (environmentId: EnvironmentId) =>
          Effect.gen(function* () {
            const target = new PrimaryConnectionTarget({
              environmentId,
              label: environmentId,
              httpBaseUrl: `https://${environmentId}.example.test`,
              wsBaseUrl: `wss://${environmentId}.example.test`,
            });
            const prepared: PreparedConnection = {
              environmentId,
              label: environmentId,
              httpBaseUrl: `https://${environmentId}.example.test`,
              socketUrl: `wss://${environmentId}.example.test/ws`,
              httpAuthorization: { _tag: "Bearer", token: "test-token" },
              target,
            };
            const client = {
              [WS_METHODS.roleRoutingGetView]: (input: {
                readonly scope?: string;
                readonly include?: ReadonlyArray<string>;
              }) =>
                Effect.sync(() => {
                  if (input.include?.includes("gaps")) {
                    gapsCalls.push({
                      environmentId,
                      ...(input.scope === undefined ? {} : { scope: input.scope }),
                    });
                  }
                  const liveRevision = revisions.get(environmentId) ?? 0;
                  return {
                    ...r1View,
                    gaps: {
                      status: "available" as const,
                      degraded: false as const,
                      evaluatedAtEt: "Dec 14, 2026, 11:15:00 AM EST",
                      liveRevision,
                      liveConfigStatus: "ok",
                      chartVersion: 1,
                      chartSha256Prefix: "abcdef01",
                      summary: {
                        matches: 1,
                        gaps: 0,
                        staged: 0,
                        trialRoles: 0,
                        blocked: 0,
                        unknown: 0,
                        activeTrials: 0,
                        openItems: 0,
                        needsGrahamCount: 0,
                      },
                      roleComparisons: [
                        {
                          id: "cmp:general:orchestrator",
                          scope: "general",
                          role: "orchestrator",
                          status: "match" as const,
                          liveSummary: "role-table",
                          targetSummary: "role-table",
                          decisionStatus: "decided" as const,
                          decisionId: "d-1",
                          blockerIds: [],
                          trialIds: [],
                          error: null,
                        },
                      ],
                      items: [],
                      trials: [],
                      sources: { "roles-config": { status: "ok" as const, note: null } },
                    },
                  };
                }),
              [WS_METHODS.roleRoutingSetPreset]: () =>
                Effect.sync(() => {
                  const next = (revisions.get(environmentId) ?? 0) + 1;
                  revisions.set(environmentId, next);
                  return { revision: next };
                }),
            };
            return {
              target,
              prepared: yield* SubscriptionRef.make(Option.some(prepared)),
              session: yield* SubscriptionRef.make(
                Option.some({ client } as unknown as RpcSession),
              ),
              state: yield* SubscriptionRef.make({
                ...AVAILABLE_CONNECTION_STATE,
                phase: "connected" as const,
              }),
            } as EnvironmentSupervisor["Service"];
          });

        const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>([
          [envA, yield* makeSupervisor(envA)],
          [envB, yield* makeSupervisor(envB)],
        ]);
        const envRuntime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry, {
              entries: yield* SubscriptionRef.make<
                ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
              >(new Map()),
              run: (id, effect) =>
                Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(id)!),
              followStream: (id, stream) =>
                Stream.provideService(stream, EnvironmentSupervisor, supervisors.get(id)!),
            } as EnvironmentRegistry["Service"]),
            RpcHttp.layerRemoteHttpClient(async () => Response.json(grantWrite)),
            Layer.succeed(
              Persistence.EnvironmentCacheStore,
              {} as unknown as Persistence.EnvironmentCacheStore["Service"],
            ),
          ).pipe((base) => Layer.provideMerge(EnvironmentServers.layer(), base)),
        );

        const sessionAtoms = createEnvironmentSessionAtoms(envRuntime);
        for (const id of [envA, envB]) {
          const sessionAtom = sessionAtoms.sessionStateAtom(id);
          registry.mount(sessionAtom);
          yield* AtomRegistry.getResult(registry, sessionAtom, { suspendOnWaiting: true });
        }

        const serverAtoms = createServerEnvironmentAtoms(envRuntime, {
          initialConfigValueAtom: () => Atom.make(null),
        });
        const mountedEnvAGaps = serverAtoms.rolesGaps({ environmentId: envA, input: {} });
        const mountedEnvBGaps = serverAtoms.rolesGaps({ environmentId: envB, input: {} });
        const inactiveEnvAScopedGaps = serverAtoms.rolesGaps({
          environmentId: envA,
          input: { scope: "project" },
        });

        registry.mount(mountedEnvAGaps);
        registry.mount(mountedEnvBGaps);
        const initialA = yield* AtomRegistry.getResult(registry, mountedEnvAGaps, {
          suspendOnWaiting: true,
        });
        const initialB = yield* AtomRegistry.getResult(registry, mountedEnvBGaps, {
          suspendOnWaiting: true,
        });
        expect(initialA.gaps?.status === "available" ? initialA.gaps.liveRevision : null).toBe(6);
        expect(initialB.gaps?.status === "available" ? initialB.gaps.liveRevision : null).toBe(10);
        expect(gapsCalls).toEqual([{ environmentId: envA }, { environmentId: envB }]);

        // A successful Roles write in envA refreshes mounted envA Remaining only, leaving envB untouched and inactive queries lazy.
        const writeResult = yield* serverAtoms.setRoleRoutingPreset.run(registry, {
          environmentId: envA,
          input: { scope: "general", preset: "current", expectRevision: 6, reason: "Refresh test" },
        });
        expect(writeResult).toEqual({ revision: 7 });

        const refreshedA = yield* AtomRegistry.getResult(registry, mountedEnvAGaps, {
          suspendOnWaiting: true,
        });
        const untouchedB = yield* AtomRegistry.getResult(registry, mountedEnvBGaps, {
          suspendOnWaiting: true,
        });
        expect(refreshedA.gaps?.status === "available" ? refreshedA.gaps.liveRevision : null).toBe(
          7,
        );
        expect(untouchedB.gaps?.status === "available" ? untouchedB.gaps.liveRevision : null).toBe(
          10,
        );
        expect(gapsCalls).toEqual([
          { environmentId: envA },
          { environmentId: envB },
          { environmentId: envA },
        ]);

        // Inactive query stayed lazy until mounted.
        registry.mount(inactiveEnvAScopedGaps);
        const lazyScoped = yield* AtomRegistry.getResult(registry, inactiveEnvAScopedGaps, {
          suspendOnWaiting: true,
        });
        expect(lazyScoped.gaps?.status === "available" ? lazyScoped.gaps.liveRevision : null).toBe(
          7,
        );
        expect(gapsCalls).toEqual([
          { environmentId: envA },
          { environmentId: envB },
          { environmentId: envA },
          { environmentId: envA, scope: "project" },
        ]);
      }).pipe(Effect.scoped),
  );
});
