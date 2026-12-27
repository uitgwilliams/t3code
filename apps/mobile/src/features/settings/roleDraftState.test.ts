import type {
  RoleRoutingRoleOptions,
  RoleRoutingScope,
  RoleRoutingValidateDraftResult,
} from "@t3tools/contracts/roleRouting";
import { describe, expect, it } from "vite-plus/test";

import {
  finishRoleValidation,
  roleValidationKey,
  syncRoleDraft,
  syncRoleValidation,
  type RoleValidation,
} from "./roleDraftState";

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

  it("completes a normal validation and clears when the draft changes", () => {
    const keyA = roleValidationKey(makeScope({ hashPrefix: "aaaaaaaa" }), "orchestrator");
    const validResult: RoleRoutingValidateDraftResult = { status: "valid", errors: [] };

    const pending: RoleValidation = { key: keyA, state: { status: "checking" } };
    expect(syncRoleValidation(pending, keyA)).toBe(pending);

    const done = finishRoleValidation(pending, pending, { status: "done", result: validResult });
    expect(done).toEqual({ key: keyA, state: { status: "done", result: validResult } });
    expect(syncRoleValidation(done, keyA)).toBe(done);

    const cleared = syncRoleValidation(done, keyA, true);
    expect(cleared).toEqual({ key: keyA, state: { status: "idle" } });
    expect(syncRoleValidation(cleared, keyA)).toBe(cleared);

    const pendingBeforeEdit: RoleValidation = { key: keyA, state: { status: "checking" } };
    const resetOnEdit = syncRoleValidation(pendingBeforeEdit, keyA, true);
    expect(
      finishRoleValidation(resetOnEdit, pendingBeforeEdit, { status: "done", result: validResult }),
    ).toBe(resetOnEdit);
  });

  it("clears a completed validation across hash A, B, A so the old result does not return", () => {
    const keyA = roleValidationKey(makeScope({ hashPrefix: "aaaaaaaa" }), "orchestrator");
    const keyB = roleValidationKey(makeScope({ hashPrefix: "bbbbbbbb" }), "orchestrator");
    const validResult: RoleRoutingValidateDraftResult = { status: "valid", errors: [] };

    const pendingA: RoleValidation = { key: keyA, state: { status: "checking" } };
    const doneA = finishRoleValidation(pendingA, pendingA, { status: "done", result: validResult });
    const onB = syncRoleValidation(doneA, keyB);
    const backOnA = syncRoleValidation(onB, keyA);

    expect(backOnA.state).toEqual({ status: "idle" });
    expect(onB).toEqual({ key: keyB, state: { status: "idle" } });
    expect(backOnA).toEqual({ key: keyA, state: { status: "idle" } });
    expect(syncRoleValidation(backOnA, keyA)).toBe(backOnA);
  });

  it("discards an in-flight validation across hash A, B, A", () => {
    const keyA = roleValidationKey(makeScope({ hashPrefix: "aaaaaaaa" }), "orchestrator");
    const keyB = roleValidationKey(makeScope({ hashPrefix: "bbbbbbbb" }), "orchestrator");
    const validResult: RoleRoutingValidateDraftResult = { status: "valid", errors: [] };

    const pendingA: RoleValidation = { key: keyA, state: { status: "checking" } };
    const onB = syncRoleValidation(pendingA, keyB);
    const backOnA = syncRoleValidation(onB, keyA);
    const afterLateResponse = finishRoleValidation(backOnA, pendingA, {
      status: "done",
      result: validResult,
    });

    expect(afterLateResponse.state).toEqual({ status: "idle" });
    expect(afterLateResponse).toBe(backOnA);

    const arrivedOnB = finishRoleValidation(onB, pendingA, {
      status: "done",
      result: validResult,
    });
    expect(syncRoleValidation(arrivedOnB, keyA)).toEqual({ key: keyA, state: { status: "idle" } });
  });
});
