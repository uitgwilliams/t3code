import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
  countThreadStatusesForAggregate,
  estimateAggregateGroupWidthPx,
  fitAggregateRingGroups,
  normalizeAggregateRingCounts,
  planAggregateRingTransition,
} from "./sidebarAggregateRings.logic";

describe("fitAggregateRingGroups", () => {
  it("shows up to 3 rings per status and +N overflow when unconstrained", () => {
    const fitted = fitAggregateRingGroups(
      normalizeAggregateRingCounts({ needsInput: 1, working: 5, waiting: 2, done: 3 }),
      null,
    );
    expect(fitted).toEqual([
      { kind: "needsInput", count: 1, shownRings: 1, overflowLabel: null },
      { kind: "working", count: 5, shownRings: 3, overflowLabel: "+2" },
      { kind: "waiting", count: 2, shownRings: 2, overflowLabel: null },
      { kind: "done", count: 3, shownRings: 3, overflowLabel: null },
    ]);
  });

  it("shrinks largest group first down to 1 ring + N when space is tight", () => {
    const counts = normalizeAggregateRingCounts({ working: 5, done: 3 });
    const fullWidth = estimateAggregateGroupWidthPx(5, 3) + estimateAggregateGroupWidthPx(3, 3) + 6;
    expect(fitAggregateRingGroups(counts, fullWidth)).toEqual([
      { kind: "working", count: 5, shownRings: 3, overflowLabel: "+2" },
      { kind: "done", count: 3, shownRings: 3, overflowLabel: null },
    ]);

    // Slightly tighter: working (largest) shrinks first from 3+2 to 2+3.
    const oneShrinkWidth =
      estimateAggregateGroupWidthPx(5, 2) + estimateAggregateGroupWidthPx(3, 3) + 6;
    expect(fitAggregateRingGroups(counts, oneShrinkWidth)).toEqual([
      { kind: "working", count: 5, shownRings: 2, overflowLabel: "+3" },
      { kind: "done", count: 3, shownRings: 3, overflowLabel: null },
    ]);

    // Tightest: both shrink to 1 ring + N (never making 3 rings wider with 2 + "+1").
    expect(fitAggregateRingGroups(counts, 20)).toEqual([
      { kind: "working", count: 5, shownRings: 1, overflowLabel: "5" },
      { kind: "done", count: 3, shownRings: 1, overflowLabel: "3" },
    ]);
  });
});

describe("planAggregateRingTransition", () => {
  const zeroShown = { needsInput: 0, working: 0, waiting: 0, failed: 0, done: 0 };

  it("emits no animations when counts are unchanged (resize re-fitting)", () => {
    const counts = normalizeAggregateRingCounts({ working: 5, needsInput: 1 });
    const plan = planAggregateRingTransition({
      prevCounts: counts,
      nextCounts: counts,
      prevShownByKind: { ...zeroShown, working: 3, needsInput: 1 },
      nextShownByKind: { ...zeroShown, working: 1, needsInput: 1 },
    });
    expect(plan.working).toEqual({
      enteringFromIndex: null,
      popOverflow: false,
      wiggle: false,
      exitingFinishedCount: 0,
    });
    expect(plan.needsInput.wiggle).toBe(false);
  });

  it("spins in new rings, pops only overflow when landing in overflow, drops finished ring to green check, and removes needsInput silently", () => {
    // 0 -> 1 working: first ring scales/spins in from nothing.
    const first = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({}),
      nextCounts: normalizeAggregateRingCounts({ working: 1 }),
      prevShownByKind: zeroShown,
      nextShownByKind: { ...zeroShown, working: 1 },
    });
    expect(first.working).toEqual({
      enteringFromIndex: 0,
      popOverflow: false,
      wiggle: false,
      exitingFinishedCount: 0,
    });

    // 4 -> 5 working (3 rings shown before and after): only "+N" pops.
    const overflowAdd = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 4 }),
      nextCounts: normalizeAggregateRingCounts({ working: 5 }),
      prevShownByKind: { ...zeroShown, working: 3 },
      nextShownByKind: { ...zeroShown, working: 3 },
    });
    expect(overflowAdd.working).toEqual({
      enteringFromIndex: null,
      popOverflow: true,
      wiggle: false,
      exitingFinishedCount: 0,
    });

    // 5 -> 4 working (finished in overflow): only "+N" counts down with a pop.
    const overflowFinish = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 5 }),
      nextCounts: normalizeAggregateRingCounts({ working: 4 }),
      prevShownByKind: { ...zeroShown, working: 3 },
      nextShownByKind: { ...zeroShown, working: 3 },
    });
    expect(overflowFinish.working).toEqual({
      enteringFromIndex: null,
      popOverflow: true,
      wiggle: false,
      exitingFinishedCount: 0,
    });

    // 2 -> 1 working (visible ring finished): turns into exiting green check.
    const visibleFinish = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 2 }),
      nextCounts: normalizeAggregateRingCounts({ working: 1 }),
      prevShownByKind: { ...zeroShown, working: 2 },
      nextShownByKind: { ...zeroShown, working: 1 },
    });
    expect(visibleFinish.working.exitingFinishedCount).toBe(1);

    // 0 -> 1 needsInput wiggles; 1 -> 0 removes silently.
    const ask = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({}),
      nextCounts: normalizeAggregateRingCounts({ needsInput: 1 }),
      prevShownByKind: zeroShown,
      nextShownByKind: { ...zeroShown, needsInput: 1 },
    });
    expect(ask.needsInput.wiggle).toBe(true);

    const answered = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ needsInput: 1 }),
      nextCounts: normalizeAggregateRingCounts({}),
      prevShownByKind: { ...zeroShown, needsInput: 1 },
      nextShownByKind: zeroShown,
    });
    expect(answered.needsInput).toEqual({
      enteringFromIndex: null,
      popOverflow: false,
      wiggle: false,
      exitingFinishedCount: 0,
    });
  });
});

describe("countThreadStatusesForAggregate", () => {
  it("counts live-only hidden threads separately from done/failed statuses", () => {
    const working = makeThreadFixture({
      id: ThreadId.make("agg-work"),
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "claudeAgent" as never,
        providerName: "Claude",
        lastError: null,
        updatedAt: "2026-12-06T12:00:00.000Z",
      },
    });
    const input = makeThreadFixture({
      id: ThreadId.make("agg-input"),
      hasPendingUserInput: true,
    });
    const waiting = makeThreadFixture({
      id: ThreadId.make("agg-wait"),
      blockedOnThreadWait: true,
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "claudeAgent" as never,
        providerName: "Claude",
        lastError: null,
        updatedAt: "2026-12-06T12:00:00.000Z",
      },
    });
    const done = makeThreadFixture({
      id: ThreadId.make("agg-done"),
      runtime: null,
      lastVisitedAt: "2026-12-06T11:00:00.000Z",
      latestRun: {
        runId: "run-done" as never,
        status: "completed",
        requestedAt: "2026-12-06T11:30:00.000Z",
        startedAt: "2026-12-06T11:30:00.000Z",
        completedAt: "2026-12-06T11:45:00.000Z",
        assistantMessageId: null,
      },
    });

    expect(countThreadStatusesForAggregate([working, input, waiting, done])).toEqual({
      needsInput: 1,
      working: 1,
      waiting: 1,
      failed: 0,
      done: 1,
    });
    expect(
      countThreadStatusesForAggregate([working, input, waiting, done], { liveOnly: true }),
    ).toEqual({
      needsInput: 1,
      working: 1,
      waiting: 1,
      failed: 0,
      done: 0,
    });
  });
});
