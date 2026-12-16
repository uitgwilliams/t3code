import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import {
  RoleRoutingCapabilities,
  RoleRoutingGapsSection,
  RoleRoutingHistoryEntry,
  RoleRoutingInput,
  RoleRoutingLadder,
  RoleRoutingScope,
  RoleRoutingScopeId,
  RoleRoutingTargetSection,
  RoleRoutingView,
} from "./roleRouting.ts";

// Pre-G1-read wire schema from main: omits providerAvailability/options and rejects Gemini or orchestrator-tier catalog entries.
const LegacyRoleRoutingCatalogEntry = Schema.Struct({
  provider: Schema.Literals(["codex", "claude"]),
  tier: Schema.Literals(["small", "mid", "main", "frontier", "neon"]),
  model: Schema.String,
  source: Schema.Literals(["live", "builtin", "unavailable"]),
});

const LegacyRoleRoutingView = Schema.Struct({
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
  catalog: Schema.NullOr(Schema.Array(LegacyRoleRoutingCatalogEntry)),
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

const LegacyRoleRoutingInput = Schema.Struct({});

const encodeView = Schema.encodeSync(RoleRoutingView);
const decodeView = Schema.decodeUnknownSync(RoleRoutingView);
const decodeLegacyView = Schema.decodeUnknownSync(LegacyRoleRoutingView);
const decodeCapabilities = Schema.decodeSync(RoleRoutingCapabilities);
const decodeInput = Schema.decodeSync(RoleRoutingInput);
const decodeLegacyInput = Schema.decodeSync(LegacyRoleRoutingInput);
const decodeTargetSection = Schema.decodeUnknownSync(RoleRoutingTargetSection);
const decodeGapsSection = Schema.decodeUnknownSync(RoleRoutingGapsSection);
const viewExitJson = Schema.toCodecJson(Schema.Exit(RoleRoutingView, Schema.Never, Schema.Never));
const legacyExitJson = Schema.toCodecJson(
  Schema.Exit(LegacyRoleRoutingView, Schema.Never, Schema.Never),
);
const encodeViewExit = Schema.encodeSync(viewExitJson);
const decodeViewExit = Schema.decodeSync(viewExitJson);
const decodeLegacyViewExit = Schema.decodeSync(legacyExitJson);

const sampleScope: RoleRoutingScope = {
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
    escalation: { strategy: "legacy-builder-keyed" },
    cu: [{ provider: "codex", model: "@cu", effort: null }],
  },
};

const fullView: RoleRoutingView = {
  snapshot: {
    status: "available",
    revision: 6,
    handEdited: false,
    invalid: false,
    scopes: [sampleScope],
    desk: { scope: "project", hashPrefix: "12345678" },
  },
  history: [],
  catalog: [
    {
      provider: "codex",
      tier: "main",
      model: "gpt-6.1-sol",
      source: "live",
      efforts: ["low", "medium", "high", "xhigh"],
    },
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
        ],
      },
    },
  },
  ladders: [],
  providerSwitches: ["claude"],
  rank: { status: "absent" },
};

describe("RoleRoutingView mixed-version compatibility", () => {
  it("decodes responses from an older server that omits providerAvailability and options", () => {
    const olderServerWire = {
      snapshot: fullView.snapshot,
      history: [],
      catalog: [
        { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
        { provider: "claude", tier: "mid", model: "claude-sonnet-5-5", source: "builtin" },
      ],
      ladders: [],
      providerSwitches: [],
      rank: { status: "absent" as const },
    };

    const decoded = decodeView(olderServerWire);
    expect(decoded.providerAvailability).toBeNull();
    expect(decoded.options).toBeNull();
    expect(decoded.catalog).toEqual(olderServerWire.catalog);

    const exitDecoded = decodeViewExit({
      _tag: "Success",
      value: { ...olderServerWire, catalog: null },
    });
    expect(exitDecoded).toEqual(
      Exit.succeed({
        ...olderServerWire,
        catalog: null,
        providerAvailability: null,
        options: null,
      }),
    );

    expect(
      decodeCapabilities({
        read: true,
        snapshotRead: true,
        historyRead: true,
        boardDiscovery: true,
        providerSwitches: true,
        rankMetadata: false,
        quotaTelemetry: false,
      }),
    ).toMatchObject({ read: true, quotaTelemetry: false });
    expect(decodeInput({})).toEqual({});
    expect(() => decodeLegacyInput({ scope: "project" })).not.toThrow();
  });

  it("encodes Gemini catalog entries so an older client decodes cleanly and a newer client round-trips", () => {
    const wire = encodeView(fullView);
    const olderClientDecoded = decodeLegacyView(wire);
    expect(olderClientDecoded.catalog).toEqual([
      { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
      { provider: "claude", tier: "mid", model: "claude-sonnet-5-5", source: "live" },
    ]);
    expect(decodeView(wire)).toEqual(fullView);

    const exitWire = encodeViewExit(Exit.succeed(fullView));
    const olderExitDecoded = decodeLegacyViewExit(exitWire);
    expect(Exit.isSuccess(olderExitDecoded)).toBe(true);
    expect(decodeViewExit(exitWire)).toEqual(Exit.succeed(fullView));

    const geminiOnly: RoleRoutingView = {
      ...fullView,
      catalog: fullView.catalog!.filter((entry) => entry.provider === "gemini"),
    };
    const geminiOnlyWire = encodeView(geminiOnly);
    expect(decodeLegacyView(geminiOnlyWire).catalog).toEqual([]);
    expect(decodeView(geminiOnlyWire).catalog).toEqual(geminiOnly.catalog);

    const nullCatalog: RoleRoutingView = { ...fullView, catalog: null };
    const nullCatalogWire = encodeView(nullCatalog);
    expect(decodeLegacyView(nullCatalogWire).catalog).toBeNull();
    expect(decodeView(nullCatalogWire).catalog).toBeNull();
  });

  it("tolerantly decodes unknown future catalog providers and tiers without rejecting the view", () => {
    const futureWire = {
      snapshot: fullView.snapshot,
      history: [],
      catalog: [
        { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
        {
          provider: "gemini",
          tier: "orchestrator",
          model: "gemini-pro-orchestrator-neon",
          source: "live",
          efforts: null,
        },
        { provider: "future-provider", tier: "ultra", model: "future-1", source: "live" },
      ],
      extendedCatalog: [
        {
          provider: "gemini",
          tier: "neon",
          model: "gemini-5-neon",
          source: "live",
          efforts: ["low", "high"],
        },
        { provider: "gemini", tier: "future-tier", model: "gemini-6", source: "live" },
      ],
      providerAvailability: [
        { provider: "codex", availability: "available", availabilityNote: null },
        { provider: "future-provider", availability: "available", availabilityNote: null },
      ],
      ladders: [],
      providerSwitches: [],
      rank: { status: "absent" as const },
    };

    const decoded = decodeView(futureWire);
    const expectedCatalog = [
      { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
      {
        provider: "gemini",
        tier: "orchestrator",
        model: "gemini-pro-orchestrator-neon",
        source: "live",
        efforts: null,
      },
      {
        provider: "gemini",
        tier: "neon",
        model: "gemini-5-neon",
        source: "live",
        efforts: ["low", "high"],
      },
    ];
    expect(decoded.catalog).toEqual(expectedCatalog);
    expect(decoded.providerAvailability).toEqual([
      { provider: "codex", availability: "available", availabilityNote: null },
    ]);
    expect(decoded.options).toBeNull();

    const exitDecoded = decodeViewExit({
      _tag: "Success",
      value: futureWire,
    });
    expect(exitDecoded).toEqual(Exit.succeed(decoded));
  });

  it("round-trips Target and Remaining sections while rejecting invalid known field types", () => {
    const targetSection: RoleRoutingTargetSection = {
      status: "available",
      chartVersion: 1,
      chartSha256Prefix: "abcdef01",
      updatedAtEt: "Dec 14, 2026, 11:13:00 AM EST",
      invariants: ["Independent PR review excludes every authoring provider."],
      decisions: [
        {
          id: "d-2026-12-14-astra-neon-orch",
          decidedAtEt: "Dec 14, 2026, 11:13:00 AM EST",
          decidedBy: "graham",
          channel: "desk-card",
          summary: "Astra primary, Neon backup across Desk, project PMs, and schedule holders.",
          supersedes: ["Staged Sol fallbacks"],
        },
      ],
      scopes: {
        desk: {
          label: "Desk",
          source: "target-desk",
          roles: {
            orchestrator: {
              decisionStatus: "decided",
              decisionId: "d-2026-12-14-astra-neon-orch",
              rule: [
                {
                  provider: "codex",
                  model: "gpt-6.3-astra",
                  effort: { min: "medium", default: "medium", max: "medium" },
                },
                {
                  provider: "gemini",
                  model: "@neon",
                  effort: { min: "high", default: "high", max: "high" },
                },
              ],
              failover: {
                triggerWeeklyPercent: 95,
                backupUntilExhausted: true,
                autoReturn: true,
                returnMarginPercent: 10,
                returnDwellSeconds: 300,
              },
              requiresGrant: "desk-astra-grant",
              summary: "Astra primary, Neon backup.",
              blockerIds: [
                "orch-routing-change",
                "orch-codex-guard-exception",
                "orch-desk-grant-neon-fallback",
                "orch-live-canary",
                "orch-graham-activation-card",
              ],
              trialIds: ["trial-astra-orchestrator-canary"],
              notes: [],
            },
          },
        },
      },
      trials: [
        {
          id: "trial-astra-orchestrator-canary",
          subject: "astra",
          provider: "codex",
          model: "gpt-6.3-astra",
          effort: "medium",
          role: "orchestrator",
          scope: "desk",
          trialKind: "canary",
          decisionRule: {
            ruleId: "astra-orchestrator-canary-v1",
            summary: "Verified Desk, PM, and schedule-holder canaries plus bound approval.",
            requiresGrahamDecision: true,
            requiresReviewedPr: true,
          },
          ownerRepo: "tehss1/uit-router",
          refs: [{ repo: "tehss1/uit-router", kind: "pr", number: 349, label: "uit-router#349" }],
        },
      ],
      backlogItems: [
        {
          id: "backlog-kimi-three-author-hold",
          kind: "change",
          blockerKind: "engineering",
          backlog: true,
          ownerRepo: "tehss1/uit-router",
          role: "reviewer",
          text: "Harden all-3-authored PR gate hold before offering Kimi fallback.",
        },
      ],
    };

    const gapsSection: RoleRoutingGapsSection = {
      status: "partial",
      degraded: true,
      evaluatedAtEt: "Dec 14, 2026, 11:15:00 AM EST",
      liveRevision: 7,
      liveConfigStatus: "ok",
      chartVersion: 1,
      chartSha256Prefix: "abcdef01",
      summary: {
        matches: 0,
        gaps: 0,
        staged: 0,
        trialRoles: 0,
        blocked: 1,
        unknown: 0,
        activeTrials: 1,
        openItems: 5,
        needsGrahamCount: 1,
      },
      roleComparisons: [
        {
          id: "cmp:desk:orchestrator",
          scope: "desk",
          role: "orchestrator",
          status: "blocked",
          liveSummary: "role-table (current preset; Desk grant absent)",
          targetSummary: "Astra primary, Neon backup.",
          decisionStatus: "decided",
          decisionId: "d-2026-12-14-astra-neon-orch",
          blockerIds: [
            "orch-routing-change",
            "orch-codex-guard-exception",
            "orch-desk-grant-neon-fallback",
            "orch-live-canary",
            "orch-graham-activation-card",
          ],
          trialIds: ["trial-astra-orchestrator-canary"],
          error: null,
        },
      ],
      items: [
        {
          id: "orch-routing-change",
          kind: "blocker",
          status: "blocked",
          text: "Reviewed Astra -> Neon orchestrator routing change.",
          blockerKind: "engineering",
          backlog: false,
          ownerRepo: "tehss1/uit-router",
          scope: "project",
          role: "orchestrator",
          dependsOn: [],
          refs: [],
          deskCard: null,
          trialId: null,
          evidence: null,
        },
        {
          id: "orch-codex-guard-exception",
          kind: "blocker",
          status: "blocked",
          text: "Scoped codex-not-orchestrator exception for Astra @medium.",
          blockerKind: "engineering",
          backlog: false,
          ownerRepo: "tehss1/uit-router",
          scope: "project",
          role: "orchestrator",
          dependsOn: [],
          refs: [],
          deskCard: null,
          trialId: null,
          evidence: null,
        },
        {
          id: "orch-desk-grant-neon-fallback",
          kind: "blocker",
          status: "blocked",
          text: "Update Desk Astra grant to bind Neon backup.",
          blockerKind: "engineering",
          backlog: false,
          ownerRepo: "tehss1/uit-router",
          scope: "desk",
          role: "orchestrator",
          dependsOn: [],
          refs: [{ repo: "tehss1/uit-router", kind: "pr", number: 349, label: "uit-router#349" }],
          deskCard: null,
          trialId: null,
          evidence: null,
        },
        {
          id: "orch-live-canary",
          kind: "trial",
          status: "blocked",
          text: "Verified live canary across Desk, PM, and schedule holder.",
          blockerKind: "trial-pending",
          backlog: false,
          ownerRepo: "tehss1/uit-router",
          scope: "project",
          role: "orchestrator",
          dependsOn: [
            "orch-routing-change",
            "orch-codex-guard-exception",
            "orch-desk-grant-neon-fallback",
          ],
          refs: [],
          deskCard: null,
          trialId: "trial-astra-orchestrator-canary",
          evidence: {
            status: "missing",
            routeMatchesTarget: false,
            activationCard: null,
            canary: {
              status: "absent",
              trialId: "trial-astra-orchestrator-canary",
              observed: 0,
              required: 3,
              verifiedReceipts: [],
            },
            reason: "no-bound-activation-card-or-canary",
          },
        },
        {
          id: "orch-graham-activation-card",
          kind: "blocker",
          status: "blocked",
          text: "Graham bound activation approval and verified canary evidence required.",
          blockerKind: "needs-graham-decision",
          backlog: false,
          ownerRepo: "tehss1/uit-gwserver-setup",
          scope: "project",
          role: "orchestrator",
          dependsOn: [
            "orch-routing-change",
            "orch-codex-guard-exception",
            "orch-desk-grant-neon-fallback",
            "orch-live-canary",
          ],
          refs: [],
          deskCard: {
            state: "none-open",
            itemId: null,
            deskThreadId: null,
            label: "Awaiting Desk card",
          },
          trialId: "trial-astra-orchestrator-canary",
          evidence: {
            status: "missing",
            routeMatchesTarget: false,
            activationCard: {
              status: "absent",
              auditId: null,
              actorKind: null,
              transportClass: null,
              opSha256Prefix: null,
              configRevision: null,
              approvedAtEt: null,
            },
            canary: {
              status: "absent",
              trialId: "trial-astra-orchestrator-canary",
              observed: 0,
              required: 3,
              verifiedReceipts: [],
            },
            reason: "no-bound-activation-card-or-canary",
          },
        },
      ],
      trials: [
        {
          id: "trial-astra-orchestrator-canary",
          subject: "astra",
          provider: "codex",
          model: "gpt-6.3-astra",
          effort: "medium",
          role: "orchestrator",
          scope: "desk",
          trialKind: "canary",
          status: "blocked",
          summary: "0/3 verified canaries.",
          evidence: {
            status: "ok",
            grantState: "absent",
            grantFallbackTarget: null,
            verifiedRuns: 0,
            catalogAdvertised: true,
            quotaState: "available",
            notes: [],
          },
          sampleSize: {
            observed: 0,
            required: 3,
            unit: "verified-canaries",
            breakdown: {
              desk: { observed: 0, required: 1 },
              projectPm: { observed: 0, required: 1 },
              scheduleHolder: { observed: 0, required: 1 },
            },
          },
          decisionRule: {
            ruleId: "astra-orchestrator-canary-v1",
            summary: "Verified canaries plus bound Graham activation card.",
            requiresGrahamDecision: true,
            requiresReviewedPr: true,
          },
          ownerRepo: "tehss1/uit-router",
          refs: [{ repo: "tehss1/uit-router", kind: "pr", number: 349, label: "uit-router#349" }],
        },
      ],
      sources: {
        "roles-config": { status: "ok", note: null },
        "cached-quota": { status: "unavailable", note: "stale" },
      },
    };

    const viewWithSections: RoleRoutingView = {
      ...fullView,
      target: targetSection,
      gaps: gapsSection,
    };
    const wire = encodeView(viewWithSections);
    expect(decodeView(wire)).toEqual(viewWithSections);
    expect(decodeLegacyView(wire).snapshot).toEqual(fullView.snapshot);
    expect(decodeView(encodeView(fullView)).target).toBeUndefined();
    expect(decodeView(encodeView(fullView)).gaps).toBeUndefined();

    expect(decodeInput({ scope: "project", include: ["target"] })).toEqual({
      scope: "project",
      include: ["target"],
    });
    expect(decodeInput({ include: ["gaps"] })).toEqual({ include: ["gaps"] });
    expect(() => decodeInput({ include: ["unknown" as never] })).toThrow();
    expect(
      decodeCapabilities({
        read: true,
        snapshotRead: true,
        historyRead: true,
        boardDiscovery: true,
        providerSwitches: true,
        rankMetadata: false,
        quotaTelemetry: false,
        targetRead: true,
        gapsRead: true,
      }),
    ).toMatchObject({ targetRead: true, gapsRead: true });

    // Unknown fields are ignored, but invalid known field types (available + degraded: true) fail.
    expect(
      decodeTargetSection({
        ...targetSection,
        futureField: "ignored",
      }),
    ).toEqual(targetSection);
    expect(() =>
      decodeGapsSection({
        ...gapsSection,
        status: "available",
        degraded: true,
      }),
    ).toThrow();

    // 200-character board scopes decode in scoped and global Remaining sections, while 201 fails.
    const longBoardScope = `project:${"a".repeat(200)}`;
    const tooLongBoardScope = `project:${"a".repeat(201)}`;
    const longComparisonId = `cmp:${longBoardScope}:alternate_reviewer`;
    expect(decodeInput({ scope: longBoardScope, include: ["gaps"] })).toEqual({
      scope: longBoardScope,
      include: ["gaps"],
    });
    expect(() => decodeInput({ scope: tooLongBoardScope, include: ["gaps"] })).toThrow();

    const scopedLongGaps: RoleRoutingGapsSection = {
      ...gapsSection,
      roleComparisons: [
        {
          ...gapsSection.roleComparisons[0]!,
          id: longComparisonId,
          scope: longBoardScope,
          role: "alternate_reviewer",
        },
      ],
      items: [
        {
          ...gapsSection.items[3]!,
          scope: longBoardScope,
          evidence: {
            ...gapsSection.items[3]!.evidence!,
            canary: {
              ...gapsSection.items[3]!.evidence!.canary!,
              observed: 1,
              verifiedReceipts: [
                {
                  scope: longBoardScope,
                  receiptId: "rcpt-200-char-board",
                  targetModel: "gpt-6.3-astra",
                  targetEffort: "medium",
                  fallbackVerified: true,
                  verifiedAtEt: "Dec 14, 2026, 11:15:00 AM EST",
                },
              ],
            },
          },
        },
      ],
      trials: [{ ...gapsSection.trials[0]!, scope: longBoardScope }],
    };
    expect(decodeGapsSection(scopedLongGaps)).toEqual(scopedLongGaps);

    const globalWithLongBoardGaps: RoleRoutingGapsSection = {
      ...gapsSection,
      roleComparisons: [
        gapsSection.roleComparisons[0]!,
        {
          ...gapsSection.roleComparisons[0]!,
          id: longComparisonId,
          scope: longBoardScope,
          role: "alternate_reviewer",
        },
      ],
    };
    expect(decodeGapsSection(globalWithLongBoardGaps)).toEqual(globalWithLongBoardGaps);

    expect(() =>
      decodeGapsSection({
        ...scopedLongGaps,
        roleComparisons: [
          {
            ...scopedLongGaps.roleComparisons[0]!,
            id: `cmp:${tooLongBoardScope}:alternate_reviewer`,
            scope: tooLongBoardScope,
          },
        ],
      }),
    ).toThrow();
  });
});
