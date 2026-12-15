import type { RoleRoutingScope, RoleRoutingView } from "@t3tools/contracts";
import type { M } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import { m } from "~/i18n/messages";
import {
  draftValidationSignature,
  formatDraftRuleSummary,
  formatLiveRuleSummary,
  formatModelDisplayName,
  getReviewedPlanStatus,
  partitionSnapshotCoreRoles,
  resolveOptionsStatus,
} from "./rolesRedesign.logic";
import { roleStrategyLabel, strategyLabel } from "./types";

const identityResolve = ((message: string) => message) as unknown as M;

describe("resolveOptionsStatus", () => {
  const optionsForGeneral: NonNullable<RoleRoutingView["options"]> = {
    scope: "general",
    roles: {
      orchestrator: { strategies: ["role-table"], targets: [] },
    },
  };

  it("returns unavailable when options are null", () => {
    expect(
      resolveOptionsStatus({
        options: null,
        scopeId: "project",
        roleId: "orchestrator",
        isQueryPending: true,
      }),
    ).toBe("unavailable");
  });

  it("returns loading only while the query is pending on scope mismatch", () => {
    expect(
      resolveOptionsStatus({
        options: optionsForGeneral,
        scopeId: "project:router",
        roleId: "orchestrator",
        isQueryPending: true,
      }),
    ).toBe("loading");
    expect(
      resolveOptionsStatus({
        options: optionsForGeneral,
        scopeId: "project:router",
        roleId: "orchestrator",
        isQueryPending: false,
      }),
    ).toBe("scope-unavailable");
  });

  it("returns missing-role when completed options omit the selected role", () => {
    expect(
      resolveOptionsStatus({
        options: optionsForGeneral,
        scopeId: "general",
        roleId: "worker",
        isQueryPending: false,
      }),
    ).toBe("missing-role");
    expect(
      resolveOptionsStatus({
        options: optionsForGeneral,
        scopeId: "general",
        roleId: "worker",
        isQueryPending: true,
      }),
    ).toBe("loading");
  });

  it("returns ready when options match the scope and role", () => {
    expect(
      resolveOptionsStatus({
        options: optionsForGeneral,
        scopeId: "general",
        roleId: "orchestrator",
        isQueryPending: false,
      }),
    ).toBe("ready");
  });
});

describe("getReviewedPlanStatus", () => {
  const baseSig = draftValidationSignature({
    scope: "project",
    preset: "current",
    overrides: { orchestrator: { strategy: "neon-then-codex" } },
  });
  const otherSig = draftValidationSignature({
    scope: "project",
    preset: "current",
    overrides: { orchestrator: { strategy: "role-table" } },
  });

  it("requires a valid done result matching both draft signature and revision", () => {
    expect(
      getReviewedPlanStatus({
        validation: { status: "idle" },
        currentSignature: baseSig,
        currentRevision: 6,
      }),
    ).toBe("none");

    expect(
      getReviewedPlanStatus({
        validation: {
          status: "done",
          result: { status: "valid", errors: [] },
          reviewedSignature: baseSig,
          reviewedRevision: 6,
        },
        currentSignature: baseSig,
        currentRevision: 6,
      }),
    ).toBe("current");

    expect(
      getReviewedPlanStatus({
        validation: {
          status: "done",
          result: { status: "valid", errors: [] },
          reviewedSignature: baseSig,
          reviewedRevision: 6,
        },
        currentSignature: otherSig,
        currentRevision: 6,
      }),
    ).toBe("stale-draft");

    expect(
      getReviewedPlanStatus({
        validation: {
          status: "done",
          result: { status: "valid", errors: [] },
          reviewedSignature: baseSig,
          reviewedRevision: 6,
        },
        currentSignature: baseSig,
        currentRevision: 7,
      }),
    ).toBe("stale-revision");
  });
});

describe("partitionSnapshotCoreRoles", () => {
  const roles = [
    { id: "orchestrator" as const },
    { id: "worker" as const },
    { id: "reviewer" as const },
  ];

  it("moves non-overridden orchestrator into inheritedCoordinatorRoles when inheritsCoordinator is true", () => {
    const result = partitionSnapshotCoreRoles({
      assignments: roles,
      overrideRoleSet: new Set(["worker"]),
      inheritsCoordinator: true,
    });
    expect(result.inheritedCoordinatorRoles.map((r) => r.id)).toEqual(["orchestrator"]);
    expect(result.presetRoles.map((r) => r.id)).toEqual(["reviewer"]);
  });

  it("keeps orchestrator in presetRoles when inheritsCoordinator is false", () => {
    const result = partitionSnapshotCoreRoles({
      assignments: roles,
      overrideRoleSet: new Set(["worker"]),
      inheritsCoordinator: false,
    });
    expect(result.inheritedCoordinatorRoles).toEqual([]);
    expect(result.presetRoles.map((r) => r.id)).toEqual(["orchestrator", "reviewer"]);
  });
});

describe("roleStrategyLabel", () => {
  const scope: RoleRoutingScope = {
    id: "general",
    source: "general",
    preset: "current",
    hashPrefix: "12345678",
    inheritsCoordinator: false,
    rules: {
      orchestrator: { strategy: "role-table" },
      reviewer: { strategy: "author-keyed" },
      escalation: { strategy: "legacy-builder-keyed" },
      cu: [{ provider: "codex", model: "@cu", effort: null }],
    },
  };

  it("resolves strategy display labels through the message resolver and preserves unknown identifiers", () => {
    const prefixedResolve = ((message: string) => `[i18n:${message}]`) as unknown as M;
    expect(roleStrategyLabel(scope, "orchestrator", prefixedResolve)).toBe("[i18n:role table]");
    expect(roleStrategyLabel(scope, "reviewer", prefixedResolve)).toBe("[i18n:author-keyed]");
    expect(roleStrategyLabel(scope, "escalation", prefixedResolve)).toBe(
      "[i18n:legacy, builder-keyed]",
    );
    expect(roleStrategyLabel(scope, "cu", prefixedResolve)).toBe("[i18n:ordered targets]");
    expect(roleStrategyLabel(scope, "worker", prefixedResolve)).toBe("[i18n:not set]");
    expect(strategyLabel("ranked", prefixedResolve)).toBe("[i18n:ranked]");
    expect(strategyLabel("claude-then-neon", prefixedResolve)).toBe("[i18n:Claude then Neon]");
    expect(strategyLabel("codex-neon-claude-failover", prefixedResolve)).toBe(
      "[i18n:Codex, Neon, Claude failover]",
    );
    expect(strategyLabel("neon-then-claude", prefixedResolve)).toBe("[i18n:Neon then Claude]");
    expect(strategyLabel("neon-then-codex", prefixedResolve)).toBe("[i18n:Neon then Codex]");
    expect(strategyLabel("codex-coordinator-recovery", prefixedResolve)).toBe(
      "[i18n:Codex coordinator recovery]",
    );
    expect(strategyLabel("custom-future-strategy", identityResolve)).toBe("custom-future-strategy");
  });
});

describe("pre-apply comparison summaries", () => {
  const scope: RoleRoutingScope = {
    id: "project",
    source: "project-default",
    preset: "current",
    hashPrefix: "abcdef01",
    inheritsCoordinator: false,
    rules: {
      orchestrator: [
        {
          provider: "claude",
          model: "claude-opus-5-5",
          effort: { min: "low", default: "medium", max: "high" },
        },
        {
          provider: "gemini",
          model: "@orchestrator",
          effort: null,
        },
      ],
      opencode_mechanical: [
        {
          provider: "opencode",
          model: "opencode-go/kimi-k3.1-pro",
          variant: "low",
        },
      ],
      escalation: { strategy: "ranked" },
    },
  };

  it("formats live target chains with min, default, and max effort bounds", () => {
    expect(formatLiveRuleSummary(scope, "orchestrator", m)).toBe(
      "claude · claude-opus-5-5 (min low, default medium, max high) → gemini · @orchestrator (Effort: null)",
    );
    expect(formatLiveRuleSummary(scope, "opencode_mechanical", m)).toBe(
      "opencode · opencode-go/kimi-k3.1-pro (low)",
    );
    expect(formatLiveRuleSummary(scope, "escalation", m)).toBe("ranked");
    expect(formatLiveRuleSummary(scope, "worker", m)).toBe("not set");
  });

  it("formats proposed draft target chains with min, default, and max effort bounds", () => {
    expect(
      formatDraftRuleSummary(
        {
          mode: "targets",
          targets: [
            {
              id: "t1",
              provider: "claude",
              model: "claude-opus-5-5",
              effort: { min: "medium", default: "high", max: "high" },
              variant: null,
            },
            {
              id: "t2",
              provider: "gemini",
              model: "@orchestrator",
              effort: null,
              variant: null,
            },
          ],
        },
        m,
      ),
    ).toBe(
      "claude · claude-opus-5-5 (min medium, default high, max high) → gemini · @orchestrator (Effort: null)",
    );
    expect(formatDraftRuleSummary({ mode: "strategy", strategy: "neon-then-codex" }, m)).toBe(
      "Neon then Codex",
    );
  });
});

describe("formatModelDisplayName", () => {
  it("formats raw model IDs and symbolic tiers into human display names", () => {
    expect(formatModelDisplayName("claude", "claude-opus-5-5")).toBe("Opus 5.5");
    expect(formatModelDisplayName("claude", "claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(formatModelDisplayName("claude", "claude-fable-5-2")).toBe("Fable 5.2");
    expect(formatModelDisplayName("codex", "gpt-6.2-sol")).toBe("Sol 6.2");
    expect(formatModelDisplayName("codex", "gpt-6.1-terra")).toBe("Terra 6.1");
    expect(formatModelDisplayName("codex", "gpt-6.3-astra")).toBe("Astra 6.3");
    expect(formatModelDisplayName("gemini", "gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(formatModelDisplayName("codex", "@cu")).toBe("Codex @cu");
    expect(formatModelDisplayName("codex", undefined, "cu")).toBe("Codex @cu");
    expect(formatModelDisplayName("opencode", "opencode-go/deepseek-v4.1-flash")).toBe(
      "DeepSeek V4.1 Flash",
    );
    expect(formatModelDisplayName("opencode", "opencode-go/kimi-k3.1-pro")).toBe("Kimi K3.1 Pro");
  });
});
