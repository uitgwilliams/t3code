import { describe, expect, it } from "vite-plus/test";

import { shouldShowFolderHeaderRule } from "./sidebarFolderHeader.logic";

describe("shouldShowFolderHeaderRule", () => {
  it("hides the rule when no folder groups are listed", () => {
    expect(shouldShowFolderHeaderRule([])).toBe(false);
  });

  it("hides the rule when General is the only folder group", () => {
    expect(shouldShowFolderHeaderRule([{ displayName: "General" }])).toBe(false);
    expect(shouldShowFolderHeaderRule([{ displayName: "Général", isScratch: true }])).toBe(false);
    expect(
      shouldShowFolderHeaderRule([
        { displayName: "General" },
        { displayName: "General", isScratch: true },
      ]),
    ).toBe(false);
  });

  it("shows the rule when General is listed alongside at least one other project group", () => {
    expect(
      shouldShowFolderHeaderRule([{ displayName: "General" }, { displayName: "Website" }]),
    ).toBe(true);
    expect(
      shouldShowFolderHeaderRule([
        { displayName: "Général", isScratch: true },
        { displayName: "API" },
        { displayName: "Website" },
      ]),
    ).toBe(true);
  });

  it("keeps the rule when only non-General project groups are listed", () => {
    expect(shouldShowFolderHeaderRule([{ displayName: "Website" }])).toBe(true);
    expect(shouldShowFolderHeaderRule([{ displayName: "Website" }, { displayName: "API" }])).toBe(
      true,
    );
  });
});
