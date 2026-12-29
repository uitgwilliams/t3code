import { describe, expect, it } from "@effect/vitest";

import { computeComposerFooterCap } from "./composerFooterCap.logic.ts";

describe("computeComposerFooterCap", () => {
  const input = { isAndroid: true, screenHeight: 375, childApprovalCount: 2 };

  it("keeps the composer below Android's keyboard lift cutoff with multiple child approvals", () => {
    for (const screenHeight of [375, 568, 844]) {
      const cap = computeComposerFooterCap({ ...input, screenHeight });
      expect(cap).toBeGreaterThan(0);
      expect(cap).toBeLessThan(screenHeight - 48);
    }
  });

  it("leaves iOS, unmeasured screens and composers without a scrolling list uncapped", () => {
    expect(computeComposerFooterCap({ ...input, isAndroid: false })).toBeUndefined();
    expect(computeComposerFooterCap({ ...input, screenHeight: 0 })).toBeUndefined();
    expect(computeComposerFooterCap({ ...input, childApprovalCount: 0 })).toBeUndefined();
    expect(computeComposerFooterCap({ ...input, childApprovalCount: 1 })).toBeUndefined();
  });
});
