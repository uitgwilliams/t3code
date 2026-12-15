import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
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
});

describe("summarizeShowMoreStatus", () => {
  it("maps live counts to combined working/waiting ring segments, separate needsInput, and tooltip items", () => {
    expect(summarizeShowMoreStatus({})).toEqual({
      hasNeedsInput: false,
      ringSegments: [],
      tooltipItems: [],
    });

    // Failed and done alone produce no icon on Show more rows.
    expect(summarizeShowMoreStatus({ failed: 2, done: 3 })).toEqual({
      hasNeedsInput: false,
      ringSegments: [],
      tooltipItems: [],
    });

    // Single state: one solid-color dashed ring.
    expect(summarizeShowMoreStatus({ working: 2 })).toEqual({
      hasNeedsInput: false,
      ringSegments: ["working"],
      tooltipItems: [{ kind: "working", count: 2 }],
    });
    expect(summarizeShowMoreStatus({ waiting: 2 })).toEqual({
      hasNeedsInput: false,
      ringSegments: ["waiting"],
      tooltipItems: [{ kind: "waiting", count: 2 }],
    });

    // Both working and waiting merge into one half-blue, half-grey ring.
    expect(summarizeShowMoreStatus({ working: 1, waiting: 1 })).toEqual({
      hasNeedsInput: false,
      ringSegments: ["working", "waiting"],
      tooltipItems: [
        { kind: "working", count: 1 },
        { kind: "waiting", count: 1 },
      ],
    });

    // Needs-input stays a separate amber icon; all counts appear in tooltip items.
    expect(summarizeShowMoreStatus({ working: 2, waiting: 1, needsInput: 1 })).toEqual({
      hasNeedsInput: true,
      ringSegments: ["working", "waiting"],
      tooltipItems: [
        { kind: "working", count: 2 },
        { kind: "waiting", count: 1 },
        { kind: "needsInput", count: 1 },
      ],
    });

    // Needs-input only produces no dashed ring.
    expect(summarizeShowMoreStatus({ needsInput: 1 })).toEqual({
      hasNeedsInput: true,
      ringSegments: [],
      tooltipItems: [{ kind: "needsInput", count: 1 }],
    });
  });
});
