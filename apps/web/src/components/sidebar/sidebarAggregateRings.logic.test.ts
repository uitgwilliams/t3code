import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
  SHOW_MORE_RING_ARC_GAP,
  SHOW_MORE_RING_CIRCUMFERENCE,
  SHOW_MORE_RING_MIN_DASH,
  computeShowMoreSplitRing,
  estimateAggregateGroupWidthPx,
  fitAggregateRingGroups,
  normalizeAggregateRingCounts,
  planAggregateRingTransition,
  summarizeShowMoreStatus,
  summarizeThreadStatusesForAggregate,
} from "./sidebarAggregateRings.logic";

describe("fitAggregateRingGroups", () => {
  it("shows up to 3 rings per status and +N overflow when unconstrained", () => {
    const fitted = fitAggregateRingGroups(
      normalizeAggregateRingCounts({ needsInput: 1, working: 5, waiting: 2, done: 3 }),
      null,
    );
    expect(fitted.groups).toEqual([
      { kind: "needsInput", count: 1, shownRings: 1, overflowLabel: null },
      { kind: "working", count: 5, shownRings: 3, overflowLabel: "+2" },
      { kind: "waiting", count: 2, shownRings: 2, overflowLabel: null },
      { kind: "done", count: 3, shownRings: 3, overflowLabel: null },
    ]);
    expect(fitted.overflowCount).toBe(0);
    expect(fitted.overflowGroups).toEqual([]);
  });

  it("shrinks largest group first and folds excess groups into +N so total width never exceeds budget", () => {
    const counts = normalizeAggregateRingCounts({
      needsInput: 1,
      working: 5,
      waiting: 1,
      done: 2,
    });
    const fullWidth = fitAggregateRingGroups(counts, null).totalWidthPx;
    expect(fitAggregateRingGroups(counts, fullWidth).groups).toEqual([
      { kind: "needsInput", count: 1, shownRings: 1, overflowLabel: null },
      { kind: "working", count: 5, shownRings: 3, overflowLabel: "+2" },
      { kind: "waiting", count: 1, shownRings: 1, overflowLabel: null },
      { kind: "done", count: 2, shownRings: 2, overflowLabel: null },
    ]);

    // Slightly tighter: working (largest) shrinks first from 3+2 to 2+3.
    const oneShrinkWidth =
      estimateAggregateGroupWidthPx(1, 1) +
      estimateAggregateGroupWidthPx(5, 2) +
      estimateAggregateGroupWidthPx(1, 1) +
      estimateAggregateGroupWidthPx(2, 2) +
      18;
    const oneShrink = fitAggregateRingGroups(counts, oneShrinkWidth);
    expect(oneShrink.groups).toEqual([
      { kind: "needsInput", count: 1, shownRings: 1, overflowLabel: null },
      { kind: "working", count: 5, shownRings: 2, overflowLabel: "+3" },
      { kind: "waiting", count: 1, shownRings: 1, overflowLabel: null },
      { kind: "done", count: 2, shownRings: 2, overflowLabel: null },
    ]);
    expect(oneShrink.overflowCount).toBe(0);
    expect(oneShrink.totalWidthPx).toBeLessThanOrEqual(oneShrinkWidth);

    // Narrower than all 4 minimum-sized groups (~75px): folds lowest-priority groups into "+3" so budget holds.
    const narrow = fitAggregateRingGroups(counts, 75);
    expect(narrow.totalWidthPx).toBeLessThanOrEqual(75);
    expect(narrow.groups).toEqual([
      { kind: "needsInput", count: 1, shownRings: 1, overflowLabel: null },
      { kind: "working", count: 5, shownRings: 1, overflowLabel: "5" },
    ]);
    expect(narrow.overflowCount).toBe(3);
    expect(narrow.overflowGroups).toEqual([
      { kind: "waiting", count: 1 },
      { kind: "done", count: 2 },
    ]);

    // Invariant across every tight budget from 0 to fullWidth: totalWidthPx never exceeds budget.
    for (let budget = 0; budget <= fullWidth; budget += 5) {
      expect(fitAggregateRingGroups(counts, budget).totalWidthPx).toBeLessThanOrEqual(budget);
    }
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

    // 2 -> 1 working (visible ring finished): turns into exiting green check when that worker completed.
    const visibleFinish = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 2 }),
      nextCounts: normalizeAggregateRingCounts({ working: 1, done: 1 }),
      prevShownByKind: { ...zeroShown, working: 2 },
      nextShownByKind: { ...zeroShown, working: 1, done: 1 },
      prevMembers: { a: "working", b: "working" },
      nextMembers: { a: "done", b: "working" },
    });
    expect(visibleFinish.working.exitingFinishedCount).toBe(1);

    // 0 -> 1 needsInput wiggles; 1 -> 0 removes silently.
    const ask = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({}),
      nextCounts: normalizeAggregateRingCounts({ needsInput: 1 }),
      prevShownByKind: zeroShown,
      nextShownByKind: { ...zeroShown, needsInput: 1 },
      prevMembers: { a: "idle" },
      nextMembers: { a: "needsInput" },
    });
    expect(ask.needsInput.wiggle).toBe(true);

    const answered = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ needsInput: 1 }),
      nextCounts: normalizeAggregateRingCounts({}),
      prevShownByKind: { ...zeroShown, needsInput: 1 },
      nextShownByKind: zeroShown,
      prevMembers: { a: "needsInput" },
      nextMembers: { a: "idle" },
    });
    expect(answered.needsInput).toEqual({
      enteringFromIndex: null,
      popOverflow: false,
      wiggle: false,
      exitingFinishedCount: 0,
    });

    // Worker pausing to ask for input must NOT emit a green completion check.
    const pausedForInput = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 1 }),
      nextCounts: normalizeAggregateRingCounts({ needsInput: 1 }),
      prevShownByKind: { ...zeroShown, working: 1 },
      nextShownByKind: { ...zeroShown, needsInput: 1 },
      prevMembers: { a: "working" },
      nextMembers: { a: "needsInput" },
    });
    expect(pausedForInput.working.exitingFinishedCount).toBe(0);
    expect(pausedForInput.needsInput.wiggle).toBe(true);

    // Simultaneous swap: worker A pauses for input in the same render worker B's request clears.
    // Net needsInput stays flat (1 -> 1), yet worker A must NOT flash a green completion check.
    const simultaneousSwap = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ needsInput: 1, working: 1 }),
      nextCounts: normalizeAggregateRingCounts({ needsInput: 1, working: 0, done: 1 }),
      prevShownByKind: { ...zeroShown, needsInput: 1, working: 1 },
      nextShownByKind: { ...zeroShown, needsInput: 1, done: 1 },
      prevMembers: { a: "working", b: "needsInput" },
      nextMembers: { a: "needsInput", b: "done" },
    });
    expect(simultaneousSwap.working.exitingFinishedCount).toBe(0);
    expect(simultaneousSwap.needsInput.wiggle).toBe(true);

    // Partial completion: A completes while B pauses for input and C clears -> only 1 green check (for A).
    const partialCompletion = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ needsInput: 1, working: 2 }),
      nextCounts: normalizeAggregateRingCounts({ needsInput: 1, working: 0, done: 1 }),
      prevShownByKind: { ...zeroShown, needsInput: 1, working: 2 },
      nextShownByKind: { ...zeroShown, needsInput: 1, done: 1 },
      prevMembers: { a: "working", b: "working", c: "needsInput" },
      nextMembers: { a: "done", b: "needsInput", c: "idle" },
    });
    expect(partialCompletion.working.exitingFinishedCount).toBe(1);

    // Worker switching to waiting, failing, or disappearing without completing never flashes green.
    const pausedWaiting = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 2 }),
      nextCounts: normalizeAggregateRingCounts({ working: 1, waiting: 1 }),
      prevShownByKind: { ...zeroShown, working: 2 },
      nextShownByKind: { ...zeroShown, working: 1, waiting: 1 },
      prevMembers: { a: "working", b: "working" },
      nextMembers: { a: "waiting", b: "working" },
    });
    expect(pausedWaiting.working.exitingFinishedCount).toBe(0);

    const failed = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 1 }),
      nextCounts: normalizeAggregateRingCounts({ failed: 1 }),
      prevShownByKind: { ...zeroShown, working: 1 },
      nextShownByKind: { ...zeroShown, failed: 1 },
      prevMembers: { a: "working" },
      nextMembers: { a: "failed" },
    });
    expect(failed.working.exitingFinishedCount).toBe(0);

    // Without per-member state transitions, net count drops never guess a green completion check.
    const withoutMembers = planAggregateRingTransition({
      prevCounts: normalizeAggregateRingCounts({ working: 2 }),
      nextCounts: normalizeAggregateRingCounts({ working: 1 }),
      prevShownByKind: { ...zeroShown, working: 2 },
      nextShownByKind: { ...zeroShown, working: 1 },
    });
    expect(withoutMembers.working.exitingFinishedCount).toBe(0);
  });
});

describe("summarizeThreadStatusesForAggregate", () => {
  it("counts live-only hidden threads separately from done/failed statuses and records per-thread states", () => {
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
    const failed = makeThreadFixture({
      id: ThreadId.make("agg-fail"),
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: "claudeAgent" as never,
        providerName: "Claude",
        lastError: "boom",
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

    const full = summarizeThreadStatusesForAggregate([working, input, waiting, failed, done]);
    expect(full.counts).toEqual({
      needsInput: 1,
      working: 1,
      waiting: 1,
      failed: 1,
      done: 1,
    });
    expect(Object.values(full.memberStates).toSorted()).toEqual([
      "completed",
      "failed",
      "needsInput",
      "waiting",
      "working",
    ]);

    const liveOnly = summarizeThreadStatusesForAggregate([working, input, waiting, failed, done], {
      liveOnly: true,
    });
    expect(liveOnly.counts).toEqual({
      needsInput: 1,
      working: 1,
      waiting: 1,
      failed: 0,
      done: 0,
    });
    expect(Object.values(liveOnly.memberStates).toSorted()).toEqual([
      "completed",
      "failed",
      "needsInput",
      "waiting",
      "working",
    ]);
  });

  it("ignores never-visited or legacy-untracked completions and excludes settled threads", () => {
    const completedRun = {
      runId: "run-completed" as never,
      status: "completed" as const,
      requestedAt: "2026-12-06T11:30:00.000Z",
      startedAt: "2026-12-06T11:30:00.000Z",
      completedAt: "2026-12-06T11:45:00.000Z",
      assistantMessageId: null,
    };
    const historicalRun = {
      runId: "run-historical" as never,
      status: "completed" as const,
      requestedAt: "2025-01-01T10:00:00.000Z",
      startedAt: "2025-01-01T10:00:00.000Z",
      completedAt: "2025-01-01T10:15:00.000Z",
      assistantMessageId: null,
    };
    const historicalNeverVisited = makeThreadFixture({
      id: ThreadId.make("agg-historical-never-visited"),
      runtime: null,
      lastVisitedAt: null,
      latestRun: historicalRun,
    });
    const legacyUntrackedDone = makeThreadFixture({
      id: ThreadId.make("agg-legacy-untracked-done"),
      runtime: null,
      latestRun: completedRun,
    });
    const visitedDone = makeThreadFixture({
      id: ThreadId.make("agg-visited-done"),
      runtime: null,
      lastVisitedAt: "2026-12-06T12:00:00.000Z",
      latestRun: completedRun,
    });
    const unseenAfterVisit = makeThreadFixture({
      id: ThreadId.make("agg-unseen-after-visit"),
      runtime: null,
      lastVisitedAt: "2026-12-06T11:00:00.000Z",
      latestRun: completedRun,
    });
    const settledDone = makeThreadFixture({
      id: ThreadId.make("agg-settled-done"),
      runtime: null,
      lastVisitedAt: "2026-12-06T11:00:00.000Z",
      latestRun: completedRun,
      settledOverride: "settled",
      settledAt: "2026-12-06T11:50:00.000Z",
    });

    const untrackedSummary = summarizeThreadStatusesForAggregate([
      historicalNeverVisited,
      legacyUntrackedDone,
      visitedDone,
    ]);
    expect(untrackedSummary.counts).toEqual({
      needsInput: 0,
      working: 0,
      waiting: 0,
      failed: 0,
      done: 0,
    });
    expect(summarizeShowMoreStatus(untrackedSummary.counts).hasDone).toBe(false);

    const unseenSummary = summarizeThreadStatusesForAggregate([
      historicalNeverVisited,
      legacyUntrackedDone,
      unseenAfterVisit,
    ]);
    expect(unseenSummary.counts).toEqual({
      needsInput: 0,
      working: 0,
      waiting: 0,
      failed: 0,
      done: 1,
    });

    const settledSummary = summarizeThreadStatusesForAggregate([settledDone]);
    expect(settledSummary.counts).toEqual({
      needsInput: 0,
      working: 0,
      waiting: 0,
      failed: 0,
      done: 0,
    });
    expect(settledSummary.memberStates).toEqual({});
  });
});

function sumDashArray(dashArray: string): number {
  return dashArray
    .split(/\s+/)
    .map(Number)
    .reduce((sum, value) => sum + value, 0);
}

describe("computeShowMoreSplitRing", () => {
  it("computes proportional split arcs with gap for 3/2, full rings for 5/0 and 0/4, and none for 0/0", () => {
    const empty = computeShowMoreSplitRing({ working: 0, waiting: 0 });
    expect(empty).toEqual({
      mode: "none",
      working: 0,
      waiting: 0,
      total: 0,
      circumference: SHOW_MORE_RING_CIRCUMFERENCE,
      gap: 0,
      workingArc: null,
      waitingArc: null,
    });

    const allWorking = computeShowMoreSplitRing({ working: 5, waiting: 0 });
    expect(allWorking.mode).toBe("working");
    expect(allWorking.gap).toBe(0);
    expect(allWorking.workingArc?.fraction).toBe(1);
    expect(allWorking.workingArc?.arcLength).toBeCloseTo(SHOW_MORE_RING_CIRCUMFERENCE, 5);
    expect(allWorking.waitingArc).toBeNull();

    const allWaiting = computeShowMoreSplitRing({ working: 0, waiting: 4 });
    expect(allWaiting.mode).toBe("waiting");
    expect(allWaiting.gap).toBe(0);
    expect(allWaiting.workingArc).toBeNull();
    expect(allWaiting.waitingArc?.fraction).toBe(1);
    expect(allWaiting.waitingArc?.arcLength).toBeCloseTo(SHOW_MORE_RING_CIRCUMFERENCE, 5);

    const split32 = computeShowMoreSplitRing({ working: 3, waiting: 2 });
    expect(split32.mode).toBe("split");
    expect(split32.total).toBe(5);
    expect(split32.gap).toBe(SHOW_MORE_RING_ARC_GAP);
    expect(split32.workingArc?.fraction).toBeCloseTo(3 / 5, 5);
    expect(split32.waitingArc?.fraction).toBeCloseTo(2 / 5, 5);
    expect(split32.workingArc?.arcLength).toBeCloseTo(
      SHOW_MORE_RING_CIRCUMFERENCE * (3 / 5) - SHOW_MORE_RING_ARC_GAP,
      5,
    );
    expect(split32.waitingArc?.arcLength).toBeCloseTo(
      SHOW_MORE_RING_CIRCUMFERENCE * (2 / 5) - SHOW_MORE_RING_ARC_GAP,
      5,
    );
    expect(
      split32.workingArc!.arcLength + split32.waitingArc!.arcLength + split32.gap * 2,
    ).toBeCloseTo(SHOW_MORE_RING_CIRCUMFERENCE, 5);
    expect(sumDashArray(split32.workingArc!.dashArray)).toBeCloseTo(
      SHOW_MORE_RING_CIRCUMFERENCE,
      1,
    );
    expect(sumDashArray(split32.waitingArc!.dashArray)).toBeCloseTo(
      SHOW_MORE_RING_CIRCUMFERENCE,
      1,
    );
    expect(split32.workingArc!.dashOffset).toBeCloseTo(-SHOW_MORE_RING_ARC_GAP / 2, 1);
    expect(split32.waitingArc!.dashOffset).toBeCloseTo(
      -(SHOW_MORE_RING_CIRCUMFERENCE * (3 / 5) + SHOW_MORE_RING_ARC_GAP / 2),
      1,
    );

    // Extreme skew keeps both arcs visible as at least one short dash without collapsing or overlapping.
    const skewed = computeShowMoreSplitRing({ working: 1, waiting: 50 });
    expect(skewed.mode).toBe("split");
    expect(skewed.workingArc!.arcLength).toBeCloseTo(SHOW_MORE_RING_MIN_DASH, 5);
    expect(skewed.waitingArc!.arcLength).toBeGreaterThan(skewed.workingArc!.arcLength);
    expect(
      skewed.workingArc!.arcLength + skewed.waitingArc!.arcLength + skewed.gap * 2,
    ).toBeCloseTo(SHOW_MORE_RING_CIRCUMFERENCE, 5);
    expect(sumDashArray(skewed.workingArc!.dashArray)).toBeCloseTo(SHOW_MORE_RING_CIRCUMFERENCE, 1);
    expect(sumDashArray(skewed.waitingArc!.dashArray)).toBeCloseTo(SHOW_MORE_RING_CIRCUMFERENCE, 1);
    expect(Number(skewed.workingArc!.dashArray.split(/\s+/)[0])).toBeGreaterThanOrEqual(
      SHOW_MORE_RING_MIN_DASH,
    );
    expect(Number(skewed.waitingArc!.dashArray.split(/\s+/)[0])).toBeGreaterThanOrEqual(
      SHOW_MORE_RING_MIN_DASH,
    );
  });
});

describe("summarizeShowMoreStatus", () => {
  it("maps hidden counts to needsInput, split working/waiting ring, failed, done, and tooltip items in aggregate order", () => {
    expect(summarizeShowMoreStatus({})).toMatchObject({
      hasNeedsInput: false,
      hasFailed: false,
      hasDone: false,
      ringSegments: [],
      slots: [],
      ring: { mode: "none", working: 0, waiting: 0, total: 0 },
      tooltipItems: [],
    });

    // Only done.
    expect(summarizeShowMoreStatus({ done: 2 })).toMatchObject({
      hasNeedsInput: false,
      hasFailed: false,
      hasDone: true,
      ringSegments: [],
      slots: ["done"],
      ring: { mode: "none", working: 0, waiting: 0, total: 0 },
      tooltipItems: [{ kind: "done", count: 2 }],
    });

    // Only failed.
    expect(summarizeShowMoreStatus({ failed: 2 })).toMatchObject({
      hasNeedsInput: false,
      hasFailed: true,
      hasDone: false,
      ringSegments: [],
      slots: ["failed"],
      ring: { mode: "none", working: 0, waiting: 0, total: 0 },
      tooltipItems: [{ kind: "failed", count: 2 }],
    });

    // Failed and done follow aggregate order (failed before done).
    expect(summarizeShowMoreStatus({ failed: 2, done: 3 })).toMatchObject({
      hasNeedsInput: false,
      hasFailed: true,
      hasDone: true,
      ringSegments: [],
      slots: ["failed", "done"],
      ring: { mode: "none", working: 0, waiting: 0, total: 0 },
      tooltipItems: [
        { kind: "failed", count: 2 },
        { kind: "done", count: 3 },
      ],
    });

    // Mixed working + done: ring first, then done check.
    expect(summarizeShowMoreStatus({ working: 1, done: 2 })).toMatchObject({
      hasNeedsInput: false,
      hasFailed: false,
      hasDone: true,
      ringSegments: ["working"],
      slots: ["ring", "done"],
      ring: { mode: "working", working: 1, waiting: 0, total: 1 },
      tooltipItems: [
        { kind: "working", count: 1 },
        { kind: "done", count: 2 },
      ],
    });

    // Full mix follows AGGREGATE_RING_ORDER: needsInput, working/waiting ring, failed, done.
    expect(
      summarizeShowMoreStatus({ needsInput: 1, working: 1, waiting: 1, failed: 1, done: 2 }),
    ).toMatchObject({
      hasNeedsInput: true,
      hasFailed: true,
      hasDone: true,
      ringSegments: ["working", "waiting"],
      slots: ["needsInput", "ring", "failed", "done"],
      ring: { mode: "split", working: 1, waiting: 1, total: 2 },
      tooltipItems: [
        { kind: "working", count: 1 },
        { kind: "waiting", count: 1 },
        { kind: "needsInput", count: 1 },
        { kind: "failed", count: 1 },
        { kind: "done", count: 2 },
      ],
    });

    // No done/failed cases stay unchanged.
    expect(summarizeShowMoreStatus({ working: 2 })).toMatchObject({
      hasNeedsInput: false,
      hasFailed: false,
      hasDone: false,
      ringSegments: ["working"],
      slots: ["ring"],
      ring: { mode: "working", working: 2, waiting: 0, total: 2 },
      tooltipItems: [{ kind: "working", count: 2 }],
    });
    expect(summarizeShowMoreStatus({ waiting: 2 })).toMatchObject({
      hasNeedsInput: false,
      hasFailed: false,
      hasDone: false,
      ringSegments: ["waiting"],
      slots: ["ring"],
      ring: { mode: "waiting", working: 0, waiting: 2, total: 2 },
      tooltipItems: [{ kind: "waiting", count: 2 }],
    });

    // Both working and waiting merge into one proportional split ring.
    expect(summarizeShowMoreStatus({ working: 3, waiting: 2 })).toMatchObject({
      hasNeedsInput: false,
      hasFailed: false,
      hasDone: false,
      ringSegments: ["working", "waiting"],
      slots: ["ring"],
      ring: { mode: "split", working: 3, waiting: 2, total: 5 },
      tooltipItems: [
        { kind: "working", count: 3 },
        { kind: "waiting", count: 2 },
      ],
    });

    // Needs-input stays a separate amber icon; all counts appear in tooltip items.
    expect(summarizeShowMoreStatus({ working: 2, waiting: 1, needsInput: 1 })).toMatchObject({
      hasNeedsInput: true,
      hasFailed: false,
      hasDone: false,
      ringSegments: ["working", "waiting"],
      slots: ["needsInput", "ring"],
      ring: { mode: "split", working: 2, waiting: 1, total: 3 },
      tooltipItems: [
        { kind: "working", count: 2 },
        { kind: "waiting", count: 1 },
        { kind: "needsInput", count: 1 },
      ],
    });

    // Needs-input only produces no dashed ring.
    expect(summarizeShowMoreStatus({ needsInput: 1 })).toMatchObject({
      hasNeedsInput: true,
      hasFailed: false,
      hasDone: false,
      ringSegments: [],
      slots: ["needsInput"],
      ring: { mode: "none", working: 0, waiting: 0, total: 0 },
      tooltipItems: [{ kind: "needsInput", count: 1 }],
    });
  });
});
