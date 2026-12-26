import type { MonitorHistory } from "@t3tools/contracts/monitors";
import { describe, expect, it } from "vite-plus/test";
import {
  changeProcessSort,
  darwinMemoryPressure,
  defaultProcessSort,
  formatReading,
  historyPath,
  historyWindow,
  joinsHistory,
  monitorMemoryExtras,
  sortProcesses,
} from "./machineDetail.logic";

const point = (
  sampledAtMs: number,
  cpuUtilization: number | null,
): MonitorHistory["recent"][number] => ({
  sampledAtMs,
  cpuUtilization,
  cpuTempC: null,
  cpuClockMhz: null,
  memoryUsedBytes: 0,
  memoryTotalBytes: 1,
  swapUsedBytes: null,
  networkRxBytesPerSec: null,
  networkTxBytesPerSec: null,
  diskReadBytesPerSec: null,
  diskWriteBytesPerSec: null,
});

describe("machine detail history", () => {
  it.each([
    ["recent", 45_000],
    ["minute", 100_000],
  ] as const)("limits joins for the %s range", (range, limit) => {
    expect(joinsHistory(range, limit - 1)).toBe(true);
    expect(joinsHistory(range, limit)).toBe(true);
    expect(joinsHistory(range, limit + 1)).toBe(false);
  });

  it("selects the matching history tier and clips by wall clock", () => {
    const recent = point(3_500_000, 0.5);
    const minute = point(100, 0.4);
    const history = { recent: [point(500, 0.2), recent], minute: [minute, recent] };
    expect(historyWindow(history, "recent", 3_600_000)).toEqual({
      start: 2_700_000,
      points: [recent],
    });
    expect(historyWindow(history, "minute", 3_600_000)).toEqual({
      start: 0,
      points: [minute, recent],
    });
  });

  it("breaks the path at time and null gaps, retains measured zero, and leaves the right edge empty", () => {
    const points = [
      point(1000, 0),
      point(2000, 0.5),
      point(3000, null),
      point(4000, 0.6),
      point(50_000, 0.7),
    ];
    const path = historyPath(points, "recent", 0, (p) => p.cpuUtilization, 0, 1);
    expect(path).toBe("M1.1 48.0L1.1 48.0L2.2 26.0M4.4 21.6L4.4 21.6M55.6 17.2L55.6 17.2");
    expect(historyPath([point(1000, null)], "minute", 0, (p) => p.cpuUtilization, 0, 1)).toBe("");
  });
});

describe("current machine readings", () => {
  it("keeps zeros and false separate from absent values", () => {
    expect(formatReading(0, String)).toBe("0");
    expect(formatReading(false, String)).toBe("false");
    expect(formatReading(null, String)).toBeNull();
  });

  it("retains the chosen sort across samples regardless of feed order and keeps unknowns last", () => {
    const byUser = changeProcessSort(defaultProcessSort, "user");
    const collator = new Intl.Collator("en");
    const a = { pid: 1, name: "example", user: "operator", cpuPercent: 4, rssBytes: 0, threads: 2 };
    const b = { ...a, pid: 2, cpuPercent: null };
    const c = { ...a, pid: 3, user: null };
    const d = { ...a, pid: 4, user: "worker" };
    expect(sortProcesses([c, b, d, a], byUser, collator).map((p) => p.pid)).toEqual([1, 2, 4, 3]);
    expect(sortProcesses([b, a, d, c], byUser, collator).map((p) => p.pid)).toEqual([1, 2, 4, 3]);
    expect(
      sortProcesses([a, b, c, d], changeProcessSort(byUser, "user"), collator).map((p) => p.pid),
    ).toEqual([4, 1, 2, 3]);
  });
});

describe("additional machine readings", () => {
  it.each([
    [1, "Normal"],
    [2, "Warning"],
    [4, "Critical"],
    [3, null],
    [null, null],
  ] as const)(
    "maps macOS pressure level %s to %s and hides it on other systems",
    (level, label) => {
      expect(darwinMemoryPressure("darwin", level)).toBe(label);
      expect(darwinMemoryPressure("linux", level)).toBeUndefined();
      expect(darwinMemoryPressure("other", level)).toBeUndefined();
    },
  );

  it.each([
    [
      { cachedBytes: null, swapUsedBytes: 0, swapTotalBytes: 1024 },
      { cached: null, swap: { used: "0 B", total: "1.00 KB" } },
    ],
    [
      { cachedBytes: 0, swapUsedBytes: null, swapTotalBytes: 1024 },
      { cached: "0 B", swap: null },
    ],
    [
      { cachedBytes: 1024, swapUsedBytes: 42, swapTotalBytes: null },
      { cached: "1.00 KB", swap: null },
    ],
  ] as const)(
    "keeps unknown cache or partial swap distinct from measured zero",
    (memory, expected) => {
      expect(monitorMemoryExtras(memory)).toEqual(expected);
    },
  );
});
