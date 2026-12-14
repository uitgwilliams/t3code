import type { RoleRoutingScope, RoleRoutingView } from "@t3tools/contracts";
import type { M } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import {
  draftValidationSignature,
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
    expect(strategyLabel("neon-then-codex", identityResolve)).toBe("neon-then-codex");
  });
});
