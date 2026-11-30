import { expect, it } from "vite-plus/test";
import { cpuColor, progress } from "./presentation";
it("includes the warning and destructive boundaries", () => {
  expect([69, 70, 89, 90].map(cpuColor)).toEqual([
    "var(--muted-foreground)",
    "var(--warning)",
    "var(--warning)",
    "var(--destructive)",
  ]);
});
it("shows elapsed percentage or excess duration", () => {
  expect(progress(10, null)).toBeNull();
  expect(progress(50, 100)).toEqual({ percent: 50, over: false, label: "50%" });
  expect(progress(100, 100)?.over).toBe(false);
  expect(progress(187, 100)).toEqual({ percent: 100, over: true, label: "+1m27s" });
});
