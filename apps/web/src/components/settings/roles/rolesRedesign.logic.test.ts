import type { RoleRoutingScope, RoleRoutingView } from "@t3tools/contracts/roleRouting";
import { mSource as m, type M } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import {
  draftValidationKey,
  draftValidationSignature,
  formatDraftRuleSummary,
  formatLiveRuleSummary,
  formatModelDisplayName,
  getReviewedPlanStatus,
  inheritedBoardRoleChoices,
  leaveDraftReview,
  partitionSnapshotCoreRoles,
  resolveOptionsStatus,
  roleCardAction,
  settleDraftValidation,
  supersedeDraftValidation,
  type DraftValidationEntry,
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

describe("draftValidationKey", () => {
  const baseScope = { id: "project:router", preset: "current" as const, hashPrefix: "abcdef01" };

  it("changes whenever scope id, preset, hashPrefix, revision, or role changes", () => {
    const base = draftValidationKey(baseScope, 6, "orchestrator");
    expect(draftValidationKey(baseScope, 6, "orchestrator")).toBe(base);
    expect(draftValidationKey({ ...baseScope, id: "project" }, 6, "orchestrator")).not.toBe(base);
    expect(draftValidationKey({ ...baseScope, preset: "neon-orch" }, 6, "orchestrator")).not.toBe(
      base,
    );
    expect(
      draftValidationKey({ ...baseScope, hashPrefix: "fedcba98" }, 6, "orchestrator"),
    ).not.toBe(base);
    expect(draftValidationKey(baseScope, 7, "orchestrator")).not.toBe(base);
    expect(draftValidationKey(baseScope, null, "orchestrator")).not.toBe(base);
    expect(draftValidationKey(baseScope, 6, "worker")).not.toBe(base);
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

  it("requires a valid done result matching draft signature, revision, and hashPrefix", () => {
    expect(
      getReviewedPlanStatus({
        validation: { status: "idle" },
        currentSignature: baseSig,
        currentRevision: 6,
        currentHashPrefix: "abcdef01",
      }),
    ).toBe("none");

    expect(
      getReviewedPlanStatus({
        validation: { status: "stale" },
        currentSignature: baseSig,
        currentRevision: 6,
        currentHashPrefix: "abcdef01",
      }),
    ).toBe("stale-revision");

    expect(
      getReviewedPlanStatus({
        validation: {
          status: "done",
          result: { status: "valid", errors: [] },
          reviewedSignature: baseSig,
          reviewedRevision: 6,
          reviewedHashPrefix: "abcdef01",
        },
        currentSignature: baseSig,
        currentRevision: 6,
        currentHashPrefix: "abcdef01",
      }),
    ).toBe("current");

    expect(
      getReviewedPlanStatus({
        validation: {
          status: "done",
          result: { status: "valid", errors: [] },
          reviewedSignature: baseSig,
          reviewedRevision: 6,
          reviewedHashPrefix: "abcdef01",
        },
        currentSignature: otherSig,
        currentRevision: 6,
        currentHashPrefix: "abcdef01",
      }),
    ).toBe("stale-draft");

    expect(
      getReviewedPlanStatus({
        validation: {
          status: "done",
          result: { status: "valid", errors: [] },
          reviewedSignature: baseSig,
          reviewedRevision: 6,
          reviewedHashPrefix: "abcdef01",
        },
        currentSignature: baseSig,
        currentRevision: 7,
        currentHashPrefix: "abcdef01",
      }),
    ).toBe("stale-revision");

    expect(
      getReviewedPlanStatus({
        validation: {
          status: "done",
          result: { status: "valid", errors: [] },
          reviewedSignature: baseSig,
          reviewedRevision: 6,
          reviewedHashPrefix: "abcdef01",
        },
        currentSignature: baseSig,
        currentRevision: 6,
        currentHashPrefix: "fedcba98",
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

describe("settleDraftValidation", () => {
  const valid = {
    status: "done",
    result: { status: "valid", errors: [] },
    reviewedSignature: "sig",
    reviewedRevision: 7,
    reviewedHashPrefix: "abcdef01",
  } as const;

  it("ignores a response that a newer draft has superseded", () => {
    const pending: DraftValidationEntry = {
      key: "project:worker",
      state: { status: "checking" },
      reviewOpen: false,
    };
    const newer: DraftValidationEntry = {
      key: "project:worker",
      state: { status: "idle" },
      reviewOpen: false,
    };
    expect(settleDraftValidation(newer, pending, valid, true)).toBe(newer);
  });

  it("opens review when the current check succeeds and the role can be saved", () => {
    const pending: DraftValidationEntry = {
      key: "k",
      state: { status: "checking" },
      reviewOpen: false,
    };
    expect(settleDraftValidation(pending, pending, valid, true)).toEqual({
      key: "k",
      state: valid,
      reviewOpen: true,
    });
    expect(settleDraftValidation(pending, pending, valid, false).reviewOpen).toBe(false);
  });

  it("keeps review open with the failure when a recheck from review fails", () => {
    const pending: DraftValidationEntry = {
      key: "k",
      state: { status: "checking" },
      reviewOpen: true,
    };
    expect(settleDraftValidation(pending, pending, { status: "failed" }, true)).toEqual({
      key: "k",
      state: { status: "failed" },
      reviewOpen: true,
    });
  });

  it("stays on the draft step when the first check is invalid", () => {
    const pending: DraftValidationEntry = {
      key: "k",
      state: { status: "checking" },
      reviewOpen: false,
    };
    const invalid = {
      status: "done",
      result: { status: "invalid", errors: [{ code: "x", detail: "y" }] },
      reviewedSignature: "sig",
      reviewedRevision: 7,
      reviewedHashPrefix: "abcdef01",
    } as never;
    expect(settleDraftValidation(pending, pending, invalid, true).reviewOpen).toBe(false);
  });

  it("ignores late valid and invalid results after live rules supersede an in-flight check", () => {
    const pendingDraft: DraftValidationEntry = {
      key: "old-rules",
      state: { status: "checking" },
      reviewOpen: false,
    };
    const supersededDraft = supersedeDraftValidation(pendingDraft, "new-rules", true);
    expect(supersededDraft).toEqual({
      key: "new-rules",
      state: { status: "idle" },
      reviewOpen: false,
    });
    expect(settleDraftValidation(supersededDraft, pendingDraft, valid, true)).toBe(supersededDraft);
    const invalid = {
      status: "done",
      result: { status: "invalid", errors: [{ code: "x", detail: "y" }] },
      reviewedSignature: "sig",
      reviewedRevision: 7,
      reviewedHashPrefix: "abcdef01",
    } as const;
    expect(settleDraftValidation(supersededDraft, pendingDraft, invalid, true)).toBe(
      supersededDraft,
    );

    const pendingReview: DraftValidationEntry = {
      key: "old-rules",
      state: { status: "checking" },
      reviewOpen: true,
    };
    const supersededReview = supersedeDraftValidation(pendingReview, "new-rules", true);
    expect(supersededReview).toEqual({
      key: "new-rules",
      state: { status: "stale" },
      reviewOpen: true,
    });
    expect(settleDraftValidation(supersededReview, pendingReview, valid, true)).toBe(
      supersededReview,
    );
  });
});

describe("supersedeDraftValidation and leaveDraftReview", () => {
  const valid = {
    status: "done",
    result: { status: "valid", errors: [] },
    reviewedSignature: "sig",
    reviewedRevision: 6,
    reviewedHashPrefix: "abcdef01",
  } as const;

  it("keeps the same entry when the validation key has not changed", () => {
    const current: DraftValidationEntry = { key: "k1", state: valid, reviewOpen: true };
    expect(supersedeDraftValidation(current, "k1", true)).toBe(current);
  });

  it("resets read-only and draft-step results to idle on a rules change", () => {
    const readOnlyValid: DraftValidationEntry = { key: "k1", state: valid, reviewOpen: false };
    expect(supersedeDraftValidation(readOnlyValid, "k2", false)).toEqual({
      key: "k2",
      state: { status: "idle" },
      reviewOpen: false,
    });
    const draftInvalid: DraftValidationEntry = {
      key: "k1",
      state: {
        status: "done",
        result: { status: "invalid", errors: [{ code: "x", detail: "y" }] },
        reviewedSignature: "sig",
        reviewedRevision: 6,
        reviewedHashPrefix: "abcdef01",
      },
      reviewOpen: false,
    };
    expect(supersedeDraftValidation(draftInvalid, "k2", true)).toEqual({
      key: "k2",
      state: { status: "idle" },
      reviewOpen: false,
    });
  });

  it("marks an open editable review step stale on a key change and stays stale if the key changes back", () => {
    const reviewed: DraftValidationEntry = { key: "k1", state: valid, reviewOpen: true };
    const superseded = supersedeDraftValidation(reviewed, "k2", true);
    expect(superseded).toEqual({
      key: "k2",
      state: { status: "stale" },
      reviewOpen: true,
    });
    expect(supersedeDraftValidation(superseded, "k1", true)).toEqual({
      key: "k1",
      state: { status: "stale" },
      reviewOpen: true,
    });
    const failedRecheck: DraftValidationEntry = {
      key: "k1",
      state: { status: "failed" },
      reviewOpen: true,
    };
    expect(supersedeDraftValidation(failedRecheck, "k2", true)).toEqual({
      key: "k2",
      state: { status: "stale" },
      reviewOpen: true,
    });
  });

  it("clears checking and stale states when leaving review", () => {
    expect(
      leaveDraftReview({ key: "k2", state: { status: "checking" }, reviewOpen: true }),
    ).toEqual({
      key: "k2",
      state: { status: "idle" },
      reviewOpen: false,
    });
    expect(leaveDraftReview({ key: "k2", state: { status: "stale" }, reviewOpen: true })).toEqual({
      key: "k2",
      state: { status: "idle" },
      reviewOpen: false,
    });
    expect(leaveDraftReview({ key: "k2", state: valid, reviewOpen: true })).toEqual({
      key: "k2",
      state: valid,
      reviewOpen: false,
    });
  });
});

describe("roleCardAction", () => {
  it("hides Edit and Inspect on an inherited board", () => {
    expect(
      roleCardAction({ isPhone: false, inherited: true, canWrite: true, canInspect: true }),
    ).toBeNull();
  });

  it("offers Edit, then Inspect, on a board with rules of its own", () => {
    expect(
      roleCardAction({ isPhone: false, inherited: false, canWrite: true, canInspect: true }),
    ).toBe("edit");
    expect(
      roleCardAction({ isPhone: false, inherited: false, canWrite: false, canInspect: true }),
    ).toBe("inspect");
  });

  it("offers nothing on a phone", () => {
    expect(
      roleCardAction({ isPhone: true, inherited: false, canWrite: true, canInspect: true }),
    ).toBeNull();
  });
});

describe("inheritedBoardRoleChoices", () => {
  const core = [
    { id: "orchestrator", label: "Orchestrator" },
    { id: "worker", label: "Worker" },
    { id: "reviewer", label: "Reviewer" },
  ] as const;
  const openCode = [
    { id: "opencode_mechanical", label: "OpenCode mechanical" },
    { id: "opencode_hard", label: "OpenCode hard" },
  ] as const;

  it("offers every core and OpenCode role when the scope reports no options yet", () => {
    expect(
      inheritedBoardRoleChoices({
        coreRoles: core,
        openCodeRoles: openCode,
        options: null,
        scopeId: "g3",
      }).map((choice) => choice.id),
    ).toEqual(["orchestrator", "worker", "reviewer", "opencode_mechanical", "opencode_hard"]);
  });

  it("offers only the roles the router reports as eligible for this scope", () => {
    expect(
      inheritedBoardRoleChoices({
        coreRoles: core,
        openCodeRoles: openCode,
        options: {
          scope: "g3",
          roles: {
            worker: { strategies: [], targets: [] },
            opencode_hard: { strategies: [], targets: [] },
          },
        },
        scopeId: "g3",
      }).map((choice) => choice.id),
    ).toEqual(["worker", "opencode_hard"]);
  });
});
