import { describe, expect, it } from "vite-plus/test";
import type { SourceFreshnessEntry } from "@t3tools/contracts/operations/common";

import {
  operationsCoveredCount,
  operationsEasternTimeParts,
  operationsFreshness,
} from "./operationsPresentation.ts";

describe("operations presentation", () => {
  it("keeps unknown observations distinct from observed zero", () => {
    expect(operationsCoveredCount(null, "covered")).toBeNull();
    expect(operationsCoveredCount(0, "not_covered")).toBeNull();
    expect(operationsCoveredCount(0, "covered")).toBe(0);
    expect(operationsEasternTimeParts(null)).toBeNull();
  });

  it("reports Eastern civil time and the winter and summer offsets", () => {
    expect(operationsEasternTimeParts("2026-01-01T04:30:00Z")).toEqual({
      year: 2025,
      month: 12,
      day: 31,
      hour: 23,
      minute: 30,
      second: 0,
      offsetMinutes: -300,
    });
    expect(operationsEasternTimeParts("2026-07-01T04:30:00Z")).toMatchObject({
      year: 2026,
      month: 7,
      day: 1,
      hour: 0,
      minute: 30,
      offsetMinutes: -240,
    });
  });

  it("keeps last success and last attempt distinct when disconnected", () => {
    const source = {
      sourceId: "t3_projections",
      availability: "available",
      state: "live",
      coverage: "covered",
      lastSuccessAt: null,
      lastAttemptAt: "2026-01-01T04:30:00Z",
      consecutiveFailures: 0,
    } satisfies SourceFreshnessEntry;
    expect(operationsFreshness(source, false)).toMatchObject({
      status: "disconnected",
      lastSuccessAt: null,
      lastAttemptAt: source.lastAttemptAt,
    });
  });
});
