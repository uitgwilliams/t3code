import { describe, expect, it } from "vite-plus/test";
import { showParentStatus } from "./sidebarThreadStatus.logic";

describe("showParentStatus", () => {
  it.each([
    [false, true, "working", true],
    [true, true, "working", false],
    [true, false, "working", true],
    [true, true, "failed", true],
    [true, true, "input", true],
    [true, true, "approval", true],
    [true, true, "request", true],
    [true, true, "woke", true],
    [true, true, "waiting", false],
    [false, false, "doneViewed", false],
    [false, false, null, false],
  ])("expanded %s, unsettled %s, icon %s", (expanded, hasUnsettledSubthreads, icon, expected) => {
    expect(showParentStatus({ expanded, hasUnsettledSubthreads, icon })).toBe(expected);
  });
});
