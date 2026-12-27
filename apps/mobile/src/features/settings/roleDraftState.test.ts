import type { RoleRoutingRoleOptions, RoleRoutingScope } from "@t3tools/contracts/roleRouting";
import { describe, expect, it } from "vite-plus/test";

import { roleValidationKey, syncRoleDraft } from "./roleDraftState";

function makeScope(overrides?: Partial<RoleRoutingScope>): RoleRoutingScope {
  return {
    id: "project",
    preset: "current",
    source: "project-default",
    hashPrefix: "aaaaaaaa",
    inheritsCoordinator: false,
    rules: {
      orchestrator: [
        { provider: "claude", model: "claude-opus-5-5", effort: null },
        { provider: "gemini", model: "@orchestrator", effort: null },
      ],
      worker: [{ provider: "claude", model: "claude-sonnet-5-5", effort: null }],
    },
    ...overrides,
  };
}

const ROLE_OPTIONS: RoleRoutingRoleOptions = {
  strategies: ["claude-then-neon", "neon-then-claude"],
  targets: [
    {
      kind: "exact",
      provider: "claude",
      model: "claude-opus-5-5",
      resolvedModel: "claude-opus-5-5",
      tier: null,
      label: "Claude Opus",
      offeredEfforts: null,
      defaultRange: null,
      availability: "available",
      availabilityNote: null,
    },
  ],
};

describe("roleDraftState", () => {
  it("keeps an untouched draft and its row ids stable when only the scope hash changes", () => {
    const scopeA = makeScope({ hashPrefix: "aaaaaaaa" });
    const initial = syncRoleDraft(null, scopeA, "orchestrator", ROLE_OPTIONS);
    expect(initial.draft.mode).toBe("targets");
    if (initial.draft.mode !== "targets") throw new Error("Expected target draft");
    const idsBefore = initial.draft.targets.map((target) => target.id);

    const scopeB = makeScope({ hashPrefix: "bbbbbbbb" });
    const afterHashChange = syncRoleDraft(initial, scopeB, "orchestrator", ROLE_OPTIONS);
    const secondRender = syncRoleDraft(afterHashChange, scopeB, "orchestrator", ROLE_OPTIONS);

    expect(afterHashChange).toBe(initial);
    expect(secondRender).toBe(initial);
    expect(afterHashChange.draft.mode).toBe("targets");
    if (afterHashChange.draft.mode !== "targets") throw new Error("Expected target draft");
    expect(afterHashChange.draft.targets.map((target) => target.id)).toEqual(idsBefore);
  });

  it("preserves an edited draft when the scope hash changes and resets on a new scope or role", () => {
    const scopeA = makeScope({ hashPrefix: "aaaaaaaa" });
    const initial = syncRoleDraft(null, scopeA, "orchestrator", ROLE_OPTIONS);
    const edited = {
      ...initial,
      draft: { mode: "strategy" as const, strategy: "claude-then-neon" },
      edited: true,
    };

    const sameScopeNewHash = syncRoleDraft(
      edited,
      makeScope({ hashPrefix: "bbbbbbbb" }),
      "orchestrator",
      ROLE_OPTIONS,
    );
    expect(sameScopeNewHash).toBe(edited);
    expect(sameScopeNewHash.draft).toEqual({ mode: "strategy", strategy: "claude-then-neon" });

    const differentScope = syncRoleDraft(
      sameScopeNewHash,
      makeScope({ id: "general", hashPrefix: "bbbbbbbb" }),
      "orchestrator",
      ROLE_OPTIONS,
    );
    expect(differentScope).not.toBe(edited);
    expect(differentScope.edited).toBe(false);
    expect(differentScope.draft.mode).toBe("targets");

    const differentRole = syncRoleDraft(
      sameScopeNewHash,
      makeScope({ hashPrefix: "bbbbbbbb" }),
      "worker",
      ROLE_OPTIONS,
    );
    expect(differentRole).not.toBe(edited);
    expect(differentRole.edited).toBe(false);
    expect(differentRole.draft.mode).toBe("targets");
    if (differentRole.draft.mode !== "targets") throw new Error("Expected target draft");
    expect(differentRole.draft.targets[0]?.model).toBe("claude-sonnet-5-5");
  });

  it("refreshes an untouched draft once when the source rule changes, then stays stable", () => {
    const initial = syncRoleDraft(null, makeScope({ hashPrefix: "aaaaaaaa" }), "orchestrator");
    const updatedScope = makeScope({
      hashPrefix: "bbbbbbbb",
      rules: {
        orchestrator: [{ provider: "claude", model: "claude-opus-next", effort: null }],
      },
    });
    const refreshed = syncRoleDraft(initial, updatedScope, "orchestrator");
    expect(refreshed).not.toBe(initial);
    expect(refreshed.draft.mode).toBe("targets");
    if (refreshed.draft.mode !== "targets") throw new Error("Expected target draft");
    expect(refreshed.draft.targets[0]?.model).toBe("claude-opus-next");

    expect(syncRoleDraft(refreshed, updatedScope, "orchestrator")).toBe(refreshed);
  });

  it("invalidates completed and late-arriving validation results after a scope hash change", () => {
    const scopeA = makeScope({ hashPrefix: "aaaaaaaa" });
    const scopeB = makeScope({ hashPrefix: "bbbbbbbb" });
    const keyA = roleValidationKey(scopeA, "orchestrator");
    const keyB = roleValidationKey(scopeB, "orchestrator");
    expect(keyA).not.toBe(keyB);

    const pendingA = { key: keyA, state: { status: "checking" as const } };
    let validation: { readonly key: string; readonly state: { readonly status: string } } =
      pendingA;

    const visibleFor = (scope: RoleRoutingScope) =>
      validation.key === roleValidationKey(scope, "orchestrator")
        ? validation.state
        : { status: "idle" };

    // Hash changes while validation for hash-a is still in flight.
    expect(visibleFor(scopeB)).toEqual({ status: "idle" });

    // Late response for hash-a arrives after hash-b is already active.
    const arrivedA = { key: pendingA.key, state: { status: "done" as const } };
    validation = validation === pendingA ? arrivedA : validation;
    expect(visibleFor(scopeB)).toEqual({ status: "idle" });

    // Starting a new validation on hash-b is not overwritten by an earlier hash-a response.
    const pendingB = { key: keyB, state: { status: "checking" as const } };
    validation = pendingB;
    validation = validation === pendingA ? arrivedA : validation;
    expect(visibleFor(scopeB)).toEqual({ status: "checking" });
  });
});
