import type {
  MonitorsCiBairHost,
  MonitorsCiJob,
  MonitorsCiSlotHolds,
  MonitorsCiSnapshot,
  MonitorsCiState,
} from "@t3tools/contracts/monitorsCi";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import { formatElapsedSeconds } from "../../lib/formatElapsed";
import {
  buildCiHistoryChart,
  CI_HOLD_CODES,
  CI_NEUTRAL_BAR,
  CI_OTHER_COLOR,
  CI_SERIES_PALETTE,
  ciAge,
  ciElapsedSec,
  ciHoldSentence,
  ciJobBarColor,
  ciJobConclusion,
  ciJobEstimate,
  ciJobUrl,
  ciOldestWaitSec,
  ciOverflowReason,
  ciReportsOverflow,
  ciPrUrl,
  ciSlotReportNote,
  ciSlotSegments,
  classifyCiJobs,
  resolveCiFeedView,
  resolveCiHostSlots,
  summarizeCiSlots,
} from "./ciTab.logic";

const NOW = 1_700_000_000_000;

function makeSnapshot(overrides: Partial<MonitorsCiSnapshot> = {}): MonitorsCiSnapshot {
  return {
    version: 3,
    updatedAtMs: NOW - 8_000,
    pollFailed: false,
    errorCount: 0,
    apiRequestsTotal: 155,
    limits: null,
    history: null,
    pools: null,
    jobs: { items: [], total: 0 },
    recent: null,
    droppedRows: 0,
    ...overrides,
  };
}

function makeCiState(overrides: Partial<MonitorsCiState> = {}): MonitorsCiState {
  return {
    state: "ok",
    staleCause: null,
    receivedVersion: null,
    expectedVersion: 3,
    snapshot: makeSnapshot(),
    lastGoodAtMs: NOW - 2_000,
    ...overrides,
  };
}

function makeJob(overrides: Partial<MonitorsCiJob> = {}): MonitorsCiJob {
  return {
    jobId: "123456",
    repo: "example/app",
    workflow: "Checks",
    name: "unit tests",
    pool: "pool-a",
    pr: 12,
    branch: "main",
    runner: "runner-1",
    status: "in_progress",
    sinceMs: NOW - 60_000,
    estimateSec: 120,
    bairHost: "host-a",
    ...overrides,
  };
}

describe("resolveCiFeedView", () => {
  it("F-6: gives no age for a kept snapshot dated ahead of the clock when the feed is not ok", () => {
    const ci = makeCiState({
      state: "read_error",
      snapshot: makeSnapshot({ updatedAtMs: NOW + 300_000 }),
    });
    expect(resolveCiFeedView(ci, true, false, NOW).ageSec).toBeNull();
    expect(resolveCiFeedView(makeCiState(), false, false, NOW).ageSec).toBe(8);
  });

  it("resolves loading, unavailable, and disconnected states with and without last-good snapshot", () => {
    expect(resolveCiFeedView(null, true, false, NOW)).toMatchObject({
      kind: "loading",
      snapshot: null,
      muted: false,
      ageSec: null,
    });
    expect(resolveCiFeedView(null, true, true, NOW)).toMatchObject({
      kind: "unavailable",
      snapshot: null,
      muted: false,
    });
    expect(resolveCiFeedView(null, false, false, NOW)).toMatchObject({
      kind: "disconnected",
      snapshot: null,
      muted: false,
      ageSec: null,
    });
    const lastGood = makeSnapshot({ updatedAtMs: NOW - 90_000 });
    expect(
      resolveCiFeedView(
        makeCiState({ state: "ok", snapshot: lastGood, lastGoodAtMs: NOW - 4_000 }),
        false,
        false,
        NOW,
      ),
    ).toMatchObject({
      kind: "disconnected",
      snapshot: lastGood,
      muted: true,
      ageSec: 90,
    });
  });

  // What the server parser returns for `"pools": {}`.
  const unreportedPools = { linux: null, win: null, g3: null, bair: null };
  const emptyList = { items: [], total: 0 };
  const unread = { history: null, pools: null, jobs: null, recent: null };
  const liveKind = (readings: Partial<MonitorsCiSnapshot>) => {
    const state = makeCiState({ snapshot: makeSnapshot({ ...unread, ...readings }) });
    return resolveCiFeedView(state, true, false, NOW);
  };

  it.each<[string, Partial<MonitorsCiSnapshot>]>([
    ["nothing", {}],
    ["all-null pools", { pools: unreportedPools }],
    ["an empty history", { history: {} }],
    ["only empty series", { history: { "pool-a": { points: [], total: 0 } } }],
  ])("names a current snapshot with %s as having no readings", (_name, readings) => {
    expect(liveKind(readings)).toMatchObject({
      kind: "no_readings",
      live: true,
      muted: false,
      ageSec: 8,
    });
  });

  const point = { atMs: NOW - 60_000, running: 0, queued: 0, hosts: null };
  it.each<[string, Partial<MonitorsCiSnapshot>]>([
    ["recent jobs only", { recent: emptyList }],
    ["one empty reported pool", { pools: { ...unreportedPools, linux: emptyList } }],
    ["an empty jobs list", { jobs: emptyList }],
    ["a history point", { history: { "pool-a": { points: [point], total: 1 } } }],
  ])("keeps a snapshot reporting %s ok", (_name, readings) => {
    expect(liveKind(readings).kind).toBe("ok");
  });

  it("resolves ok and all three stale causes without negative age", () => {
    expect(resolveCiFeedView(makeCiState(), true, false, NOW)).toMatchObject({
      kind: "ok",
      muted: false,
      ageSec: 8,
      aheadSec: null,
    });
    expect(
      resolveCiFeedView(
        makeCiState({
          state: "stale",
          staleCause: "age",
          lastGoodAtMs: NOW - 3_000,
          snapshot: makeSnapshot({ updatedAtMs: NOW - 240_000 }),
        }),
        true,
        false,
        NOW,
      ),
    ).toMatchObject({ kind: "stale", staleCause: "age", muted: true, ageSec: 240, aheadSec: null });
    expect(
      resolveCiFeedView(
        makeCiState({
          state: "stale",
          staleCause: "poll_failed",
          snapshot: makeSnapshot({ updatedAtMs: NOW - 45_000, pollFailed: true }),
          lastGoodAtMs: NOW - 3_000,
        }),
        true,
        false,
        NOW,
      ),
    ).toMatchObject({ kind: "stale", staleCause: "poll_failed", muted: true, ageSec: 45 });
    expect(
      resolveCiFeedView(
        makeCiState({
          state: "stale",
          staleCause: "future",
          lastGoodAtMs: NOW - 3_000,
          snapshot: makeSnapshot({ updatedAtMs: NOW + 95_000 }),
        }),
        true,
        false,
        NOW,
      ),
    ).toMatchObject({
      kind: "stale",
      staleCause: "future",
      muted: true,
      ageSec: 0,
      aheadSec: 95,
    });
  });

  it.each(["missing", "read_error", "parse_error", "unsupported_version"] as const)(
    "handles %s with and without a last-good snapshot",
    (state) => {
      const withoutSnap = resolveCiFeedView(
        makeCiState({
          state,
          snapshot: null,
          lastGoodAtMs: null,
          receivedVersion: state === "unsupported_version" ? 4 : null,
        }),
        true,
        false,
        NOW,
      );
      expect(withoutSnap).toMatchObject({ kind: state, snapshot: null, muted: false });
      if (state === "unsupported_version") {
        expect(withoutSnap.receivedVersion).toBe(4);
        expect(withoutSnap.expectedVersion).toBe(3);
      }

      const snap = makeSnapshot({ updatedAtMs: NOW - 300_000 });
      const withSnap = resolveCiFeedView(
        makeCiState({ state, snapshot: snap, lastGoodAtMs: NOW - 5_000 }),
        true,
        false,
        NOW,
      );
      expect(withSnap).toMatchObject({ kind: state, snapshot: snap, muted: true, ageSec: 300 });
    },
  );

  it("uses snapshot.updatedAtMs over lastGoodAtMs for stale, future, live, and falls back without a snapshot", () => {
    const twoHoursAgo = NOW - 7_200_000;
    const readThreeSecAgo = NOW - 3_000;
    const staleOld = resolveCiFeedView(
      makeCiState({
        state: "stale",
        staleCause: "age",
        snapshot: makeSnapshot({ updatedAtMs: twoHoursAgo }),
        lastGoodAtMs: readThreeSecAgo,
      }),
      true,
      false,
      NOW,
    );
    expect(staleOld).toMatchObject({
      kind: "stale",
      staleCause: "age",
      ageSec: 7200,
      clockMs: twoHoursAgo,
      live: false,
      muted: true,
    });

    const fiveMinAhead = NOW + 300_000;
    const futureSnap = resolveCiFeedView(
      makeCiState({
        state: "stale",
        staleCause: "future",
        snapshot: makeSnapshot({ updatedAtMs: fiveMinAhead }),
        lastGoodAtMs: readThreeSecAgo,
      }),
      true,
      false,
      NOW,
    );
    expect(futureSnap).toMatchObject({
      kind: "stale",
      staleCause: "future",
      aheadSec: 300,
      ageSec: 0,
      clockMs: fiveMinAhead,
      live: false,
      muted: true,
    });

    const liveWrittenOlder = resolveCiFeedView(
      makeCiState({
        state: "ok",
        snapshot: makeSnapshot({ updatedAtMs: NOW - 45_000 }),
        lastGoodAtMs: readThreeSecAgo,
      }),
      true,
      false,
      NOW,
    );
    expect(liveWrittenOlder).toMatchObject({
      kind: "ok",
      ageSec: 45,
      clockMs: NOW,
      live: true,
      muted: false,
    });

    // Near-miss control: fresh snapshot with slightly newer read time
    const freshSnap = resolveCiFeedView(
      makeCiState({
        state: "ok",
        snapshot: makeSnapshot({ updatedAtMs: NOW - 8_000 }),
        lastGoodAtMs: NOW - 2_000,
      }),
      true,
      false,
      NOW,
    );
    expect(freshSnap).toMatchObject({ kind: "ok", ageSec: 8, clockMs: NOW, live: true });

    // Fallback when no snapshot is present
    const noSnap = resolveCiFeedView(
      makeCiState({ state: "missing", snapshot: null, lastGoodAtMs: NOW - 90_000 }),
      true,
      false,
      NOW,
    );
    expect(noSnap).toMatchObject({ kind: "missing", snapshot: null, ageSec: 90, muted: false });
  });

  it("marks feed unavailable and freezes clock when failed arrives with an existing snapshot", () => {
    const snap = makeSnapshot({ updatedAtMs: NOW - 120_000 });
    const res = resolveCiFeedView(
      makeCiState({ state: "ok", snapshot: snap, lastGoodAtMs: NOW - 3_000 }),
      true,
      true,
      NOW,
    );
    expect(res).toMatchObject({
      kind: "unavailable",
      snapshot: snap,
      live: false,
      muted: true,
      ageSec: 120,
      clockMs: NOW - 120_000,
    });
  });

  it("drops any snapshot for unconfigured", () => {
    expect(
      resolveCiFeedView(makeCiState({ state: "unconfigured" }), true, false, NOW),
    ).toMatchObject({ kind: "unconfigured", snapshot: null, muted: false });
  });

  it("ticks clockMs when live and freezes it at refMs when stale, poll_failed, or disconnected", () => {
    const snapAt = NOW - 840_000;
    const later = NOW + 60_000;
    const liveEarly = resolveCiFeedView(
      makeCiState({ lastGoodAtMs: NOW - 8_000 }),
      true,
      false,
      NOW,
    );
    const liveLater = resolveCiFeedView(
      makeCiState({ lastGoodAtMs: NOW - 8_000 }),
      true,
      false,
      later,
    );
    expect(liveEarly).toMatchObject({ clockMs: NOW, ageSec: 8 });
    expect(liveLater).toMatchObject({ clockMs: later, ageSec: 68 });

    const cases = [
      {
        label: "stale age",
        ci: makeCiState({
          state: "stale",
          staleCause: "age",
          snapshot: makeSnapshot({ updatedAtMs: snapAt }),
          lastGoodAtMs: snapAt,
        }),
        connected: true,
      },
      {
        label: "stale poll_failed",
        ci: makeCiState({
          state: "stale",
          staleCause: "poll_failed",
          snapshot: makeSnapshot({ updatedAtMs: snapAt, pollFailed: true }),
          lastGoodAtMs: snapAt,
        }),
        connected: true,
      },
      {
        label: "disconnected",
        ci: makeCiState({
          state: "ok",
          snapshot: makeSnapshot({ updatedAtMs: snapAt }),
          lastGoodAtMs: snapAt,
        }),
        connected: false,
      },
    ];
    for (const { ci, connected } of cases) {
      const first = resolveCiFeedView(ci, connected, false, NOW);
      const second = resolveCiFeedView(ci, connected, false, later);
      expect(first).toMatchObject({ clockMs: snapAt, ageSec: 840, live: false });
      expect(second).toMatchObject({ clockMs: snapAt, ageSec: 900, live: false });
      expect(ciElapsedSec(snapAt - 71_000, second.clockMs)).toBe(71);
      expect(ciJobEstimate(ciElapsedSec(snapAt - 71_000, second.clockMs), 100)).toEqual({
        kind: "percent",
        percent: 71,
      });
      expect(ciElapsedSec(snapAt + 5_000, second.clockMs)).toBe(0);
    }
    expect(ciElapsedSec(null, NOW)).toBeNull();
    expect(ciOldestWaitSec([makeJob({ sinceMs: NOW + 10_000 })], NOW)).toBe(0);
  });
});

describe("durations, estimates, jobs, conclusions, and links", () => {
  it("formats durations cleanly via the shared translated helper", () => {
    expect(formatElapsedSeconds(0, mSource)).toBe("0s");
    expect(formatElapsedSeconds(45, mSource)).toBe("45s");
    expect(formatElapsedSeconds(96, mSource)).toBe("1m 36s");
    expect(formatElapsedSeconds(364, mSource)).toBe("6m 04s");
    expect(formatElapsedSeconds(3660, mSource)).toBe("1h 01m");
  });

  it("computes percent, over, and none estimates", () => {
    expect(ciJobEstimate(null, 100)).toEqual({ kind: "none" });
    expect(ciJobEstimate(50, null)).toEqual({ kind: "none" });
    expect(ciJobEstimate(50, 0)).toEqual({ kind: "none" });
    expect(ciJobEstimate(71, 100)).toEqual({ kind: "percent", percent: 71 });
    expect(ciJobEstimate(100, 100)).toEqual({ kind: "percent", percent: 100 });
    expect(ciJobEstimate(196, 100)).toEqual({ kind: "over", overSec: 96 });
  });

  it("classifies running, waiting, and unknown job statuses and tracks capping", () => {
    expect(classifyCiJobs(null)).toBeNull();
    const res = classifyCiJobs({
      items: [
        makeJob({ jobId: "1", status: "in_progress" }),
        makeJob({ jobId: "2", status: "queued" }),
        makeJob({ jobId: "3", status: "custom_status" }),
      ],
      total: 250,
    });
    expect(res).toMatchObject({ shown: 3, total: 250, capped: true });
    expect(res?.running).toHaveLength(1);
    expect(res?.waiting).toHaveLength(1);
    expect(res?.other.map((j) => j.status)).toEqual(["custom_status"]);
  });

  it("computes oldest wait and returns null when all sinceMs are null", () => {
    expect(ciOldestWaitSec([], NOW)).toBeNull();
    expect(ciOldestWaitSec([makeJob({ sinceMs: null })], NOW)).toBeNull();
    expect(
      ciOldestWaitSec(
        [makeJob({ sinceMs: NOW - 60_000 }), makeJob({ sinceMs: NOW - 250_000 })],
        NOW,
      ),
    ).toBe(250);
  });

  it("maps known conclusions and preserves unknown conclusion text verbatim", () => {
    expect(ciJobConclusion("success")).toEqual({ kind: "passed", raw: "success" });
    expect(ciJobConclusion("failure")).toEqual({ kind: "failed", raw: "failure" });
    expect(ciJobConclusion("timed_out")).toEqual({ kind: "timed_out", raw: "timed_out" });
    expect(ciJobConclusion("cancelled")).toEqual({ kind: "cancelled", raw: "cancelled" });
    expect(ciJobConclusion("skipped")).toEqual({ kind: "skipped", raw: "skipped" });
    expect(ciJobConclusion("stale_custom")).toEqual({ kind: "unknown", raw: "stale_custom" });
  });

  it("builds strict PR and job links only when repo and number are valid", () => {
    expect(ciPrUrl("example/app", 12)).toBe("https://github.com/example/app/pull/12");
    expect(ciPrUrl(null, 12)).toBeNull();
    expect(ciPrUrl("example/app", null)).toBeNull();
    expect(ciPrUrl("example/..", 12)).toBeNull();
    expect(ciPrUrl("example/app", 0)).toBeNull();
    expect(ciJobUrl("example/app", "712345678901")).toBe(
      "https://github.com/example/app/runs/712345678901",
    );
    expect(ciJobUrl(null, "712345678901")).toBeNull();
    expect(ciJobUrl("example/app", null)).toBeNull();
    expect(ciJobUrl("example/app", "abc")).toBeNull();
    expect(ciJobUrl("example/..", "712345678901")).toBeNull();
    expect(ciJobUrl("bad repo", "712345678901")).toBeNull();
  });
});

describe("buildCiHistoryChart and ciJobBarColor", () => {
  it("returns null for null or empty history", () => {
    expect(buildCiHistoryChart(null, NOW)).toBeNull();
    expect(buildCiHistoryChart({ "pool-a": { points: [], total: 0 } }, NOW)).toBeNull();
  });

  it("preserves gaps, marks partial multi-pool minutes, uses host breakdown or pool name, and groups overflow into Other", () => {
    const baseMin = Math.floor(NOW / 60_000) * 60_000;
    const chart = buildCiHistoryChart(
      {
        "pool-bair": {
          total: 2,
          points: [
            {
              atMs: baseMin - 2 * 60_000,
              running: 5,
              queued: 2,
              hosts: {
                "host-a": { running: 1, queued: 0 },
                "host-b": { running: 1, queued: 1 },
                "host-c": { running: 1, queued: 0 },
                "host-d": { running: 1, queued: 0 },
                "host-e": { running: 1, queued: 1 },
              },
            },
            {
              atMs: baseMin,
              running: 2,
              queued: 1,
              hosts: { "host-a": { running: 2, queued: 1 } },
            },
          ],
        },
        "pool-extra": {
          total: 1,
          points: [{ atMs: baseMin, running: 1, queued: 1, hosts: null }],
        },
      },
      baseMin,
    );
    expect(chart).not.toBeNull();
    // 6 distinct series total: first 4 named + Other in chart, all 6 named in table
    expect(chart!.tableSeries).toEqual([
      "host-a",
      "host-b",
      "host-c",
      "host-d",
      "host-e",
      "pool-extra",
    ]);
    expect(chart!.chartSeries.map((s) => (s.isOther ? "OTHER" : s.name))).toEqual([
      "host-a",
      "host-b",
      "host-c",
      "host-d",
      "OTHER",
    ]);
    // Every legend color is unique and never reuses the neutral/waiting color
    const legendColors = chart!.chartSeries.map((s) => s.colorClass);
    expect(new Set(legendColors).size).toBe(legendColors.length);
    expect(legendColors).not.toContain(CI_NEUTRAL_BAR);
    expect(chart!.otherNames).toEqual(["host-e", "pool-extra"]);

    // Minute -2 only had pool-bair (partial); minute -1 is a gap; minute 0 had both pools (complete)
    const slotMinus2 = chart!.slots[57]!;
    const slotMinus1 = chart!.slots[58]!;
    const slotNow = chart!.slots[59]!;
    expect(slotMinus2).toMatchObject({ gap: false, partial: true, waiting: 2 });
    expect(slotMinus1).toMatchObject({ gap: true, partial: false, waiting: null });
    expect(slotNow).toMatchObject({ gap: false, partial: false, waiting: 2 });
    expect(slotNow.bySeries.get("pool-extra")).toBe(1);
    expect(slotNow.bySeries.get("host-a")).toBe(2);
    expect(chart!.lastPointAtMs).toBe(baseMin);

    // C5: running job bar color matches legend, matches Other for grouped machine, and falls back to neutral for jobs-only machine
    expect(ciJobBarColor("host-a", chart)).toBe(CI_SERIES_PALETTE[0]);
    expect(ciJobBarColor("host-e", chart)).toBe(CI_OTHER_COLOR);
    expect(ciJobBarColor("host-only-in-jobs", chart)).toBe(CI_NEUTRAL_BAR);
    expect(ciJobBarColor(null, chart)).toBe(CI_NEUTRAL_BAR);
    expect(ciJobBarColor("host-a", null)).toBe(CI_NEUTRAL_BAR);
  });

  it("handles Object.prototype property names in conclusions, pools, and machines", () => {
    expect(ciJobConclusion("constructor")).toEqual({ kind: "unknown", raw: "constructor" });
    expect(ciJobConclusion("__proto__")).toEqual({ kind: "unknown", raw: "__proto__" });
    expect(ciJobConclusion("toString")).toEqual({ kind: "unknown", raw: "toString" });

    const baseMin = Math.floor(NOW / 60_000) * 60_000;
    const normalChart = buildCiHistoryChart(
      {
        "pool-a": {
          total: 1,
          points: [
            {
              atMs: baseMin,
              running: 1,
              queued: 0,
              hosts: { "host-a": { running: 1, queued: 0 } },
            },
          ],
        },
      },
      baseMin,
    );
    expect(ciJobBarColor("constructor", normalChart)).toBe(CI_NEUTRAL_BAR);
    expect(ciJobBarColor("__proto__", normalChart)).toBe(CI_NEUTRAL_BAR);
    expect(ciJobBarColor("toString", normalChart)).toBe(CI_NEUTRAL_BAR);

    const hosts = Object.fromEntries([
      ["constructor", { running: 3, queued: 0 }],
      ["__proto__", { running: 1, queued: 0 }],
    ]);
    const history = Object.fromEntries([
      ["constructor", { total: 1, points: [{ atMs: baseMin, running: 4, queued: 0, hosts }] }],
      ["__proto__", { total: 1, points: [{ atMs: baseMin, running: 2, queued: 1, hosts: null }] }],
    ]);
    const protoChart = buildCiHistoryChart(history, baseMin);
    expect(protoChart).not.toBeNull();
    expect(protoChart!.peakRunning).toBe(6);
    expect(protoChart!.tableSeries).toEqual(["__proto__", "constructor"]);
    expect(protoChart!.slots[59]!.bySeries.get("constructor")).toBe(3);
    expect(protoChart!.slots[59]!.bySeries.get("__proto__")).toBe(3);
    expect(ciJobBarColor("__proto__", protoChart)).toBe(CI_SERIES_PALETTE[0]);
    expect(ciJobBarColor("constructor", protoChart)).toBe(CI_SERIES_PALETTE[1]);
  });

  it("does not mark minutes partial when another pool only has points outside the 60-minute window", () => {
    const baseMin = Math.floor(NOW / 60_000) * 60_000;
    const chart = buildCiHistoryChart(
      {
        "pool-active": {
          total: 2,
          points: [
            { atMs: baseMin - 60_000, running: 0, queued: 0, hosts: null },
            { atMs: baseMin, running: 2, queued: 0, hosts: null },
          ],
        },
        "pool-stale-old": {
          total: 1,
          points: [{ atMs: baseMin - 180 * 60_000, running: 1, queued: 0, hosts: null }],
        },
      },
      baseMin,
    );
    expect(chart).not.toBeNull();
    // Both active minutes (including real zero) are complete, not partial
    expect(chart!.slots[58]).toMatchObject({ gap: false, partial: false, waiting: 0 });
    expect(chart!.slots[59]).toMatchObject({ gap: false, partial: false, waiting: 0 });
    expect(chart!.slots[57]).toMatchObject({ gap: true, partial: false, waiting: null });
    // N-4: Other color is distinct from bg-info / blue bg-primary
    expect(CI_OTHER_COLOR).not.toBe("bg-info");
    expect(CI_OTHER_COLOR).not.toBe("bg-primary");
  });

  it("records axis endMs separately from lastPointAtMs when history ends early", () => {
    const baseMin = Math.floor(NOW / 60_000) * 60_000;
    const fourMinEarlier = baseMin - 4 * 60_000;
    const chart = buildCiHistoryChart(
      {
        "pool-a": {
          total: 1,
          points: [{ atMs: fourMinEarlier, running: 1, queued: 0, hosts: null }],
        },
      },
      baseMin,
    );
    expect(chart).toMatchObject({
      lastPointAtMs: fourMinEarlier,
      endMs: baseMin,
    });
  });
});

it("F-8: the Other series colour is a theme token, not a palette class", () => {
  expect(CI_OTHER_COLOR).not.toMatch(/-\d{2,3}$/);
  expect([...CI_SERIES_PALETTE, CI_NEUTRAL_BAR]).not.toContain(CI_OTHER_COLOR);
});

function makeReport(overrides: Partial<MonitorsCiSlotHolds> = {}): MonitorsCiSlotHolds {
  return {
    status: "no_reason",
    coverage: "host",
    scope: null,
    repo: null,
    updatedAtMs: NOW,
    activeSlots: null,
    maxSlots: null,
    receivedVersion: 1,
    expectedVersion: 1,
    holds: { items: [], total: 0 },
    ...overrides,
  };
}

function makeHold(slots: number | null) {
  return {
    code: "budget",
    slots,
    repo: null,
    jobId: null,
    detail: null,
    cooldownSec: null,
    retrySec: null,
  };
}

function makeHost(overrides: Partial<MonitorsCiBairHost> = {}) {
  return {
    host: "host-a",
    state: "active",
    slots: 4,
    activeJobs: 1,
    slotHolds: makeReport(),
    ...overrides,
  } as MonitorsCiBairHost;
}

const poolsWith = (items: MonitorsCiBairHost[], total = items.length) =>
  ({ linux: null, win: null, g3: null, bair: { items, total } }) as MonitorsCiSnapshot["pools"];

describe("CI hold codes", () => {
  it("has one distinct sentence for every known code", () => {
    const codes = [
      "disk_space",
      "memory_pressure",
      "swap_write",
      "host_swap",
      "host_memory",
      "host_memory_worst_case",
      "cpu_pressure",
      "timing_cpu_reserved",
      "budget",
      "guest_exceeds_budget",
      "repo_cap",
      "timing_exclusive",
      "overflow_cap",
      "overflow_base_unready",
      "overflow_delay",
      "overflow_timing_guard",
      "job_held",
      "runner_credit",
      "poll_error",
      "poll_throttled",
      "dev_token_unavailable",
      "no_eligible_job",
      "draining",
    ];
    expect(CI_HOLD_CODES).toEqual(codes);
    const sentences = codes.map((code) => mSource(ciHoldSentence(code)!));
    expect(new Set(sentences).size).toBe(codes.length);
  });

  it.each(["something_new", "constructor", "__proto__", "toString", ""])(
    "has no sentence for the unknown code %j",
    (code) => {
      expect(ciHoldSentence(code)).toBeNull();
    },
  );
});

describe("CI slot counting", () => {
  it.each([
    ["no_reason", "host", { ready: 3, held: 0, unreported: 0 }],
    ["no_reason", "partial", { ready: 0, held: 0, unreported: 3 }],
    ["no_reason", "unknown", { ready: 0, held: 0, unreported: 3 }],
    ["no_reason", null, { ready: 0, held: 0, unreported: 3 }],
    ["reported", "host", { ready: 0, held: 2, unreported: 1 }],
    ["reported", "partial", { ready: 0, held: 0, unreported: 3 }],
    ["reported", "unknown", { ready: 0, held: 0, unreported: 3 }],
    ["not_reported", "host", { ready: 0, held: 0, unreported: 3 }],
    ["stale", "host", { ready: 0, held: 0, unreported: 3 }],
    ["malformed", "host", { ready: 0, held: 0, unreported: 3 }],
    ["unsupported_version", "host", { ready: 0, held: 0, unreported: 3 }],
  ] as const)("counts a %s report with %s coverage", (status, coverage, expected) => {
    const slotHolds = makeReport({
      status,
      coverage,
      holds: { items: [makeHold(2)], total: 1 },
    });
    expect(resolveCiHostSlots(makeHost({ slotHolds }), true)).toMatchObject(expected);
  });

  it("counts no slot as ready on a feed that is not ok", () => {
    expect(resolveCiHostSlots(makeHost(), false)).toMatchObject({ ready: 0, unreported: 3 });
  });

  it("never holds more than the free slots, nor assigns the remainder to a reason", () => {
    const report = (slots: number | null) =>
      makeReport({ status: "reported", holds: { items: [makeHold(slots)], total: 1 } });
    expect(resolveCiHostSlots(makeHost({ slotHolds: report(9) }), true)).toMatchObject({
      held: 3,
      unreported: 0,
    });
    expect(resolveCiHostSlots(makeHost({ slotHolds: report(1) }), true)).toMatchObject({
      held: 1,
      unreported: 2,
    });
    expect(resolveCiHostSlots(makeHost({ slotHolds: report(null) }), true)).toMatchObject({
      held: 0,
      unreported: 3,
    });
    expect(resolveCiHostSlots(makeHost({ slotHolds: report(-2) }), true)).toMatchObject({
      held: 0,
      unreported: 3,
    });
    expect(resolveCiHostSlots(makeHost({ activeJobs: 7 }), true)).toMatchObject({
      active: 7,
      inUse: 4,
      ready: 0,
      held: 0,
      unreported: 0,
    });
  });

  it.each([
    ["one hold", [2], { held: 2, unreported: 1, atLeast: false }],
    ["two holds that may cover one slot", [1, 1], { held: 1, unreported: 2, atLeast: true }],
    ["holds of 1 and 2", [1, 2], { held: 2, unreported: 1, atLeast: true }],
    ["one counted and one uncounted hold", [1, null], { held: 1, unreported: 2, atLeast: false }],
    ["a hold larger than the free slots", [9], { held: 3, unreported: 0, atLeast: false }],
  ] as const)("F-9: takes the largest hold from %s", (_name, counts, expected) => {
    const items = counts.map((slots) => makeHold(slots));
    const slotHolds = makeReport({ status: "reported", holds: { items, total: items.length } });
    expect(resolveCiHostSlots(makeHost({ slotHolds }), true)).toMatchObject(expected);
  });

  it("F-9: has no minimum to announce when no slot is free", () => {
    const items = [makeHold(1), makeHold(1)];
    const slotHolds = makeReport({ status: "reported", holds: { items, total: 2 } });
    expect(resolveCiHostSlots(makeHost({ slotHolds, activeJobs: 4 }), true)).toMatchObject({
      held: 0,
      atLeast: false,
    });
  });

  it("F-9: carries one host's minimum into the total", () => {
    const report = (items: ReturnType<typeof makeHold>[]) =>
      makeReport({ status: "reported", holds: { items, total: items.length } });
    const single = makeHost({ slotHolds: report([makeHold(1)]) });
    const double = makeHost({ slotHolds: report([makeHold(1), makeHold(1)]) });
    expect(summarizeCiSlots(poolsWith([single, single]), true)).toMatchObject({
      held: 2,
      atLeast: false,
    });
    expect(summarizeCiSlots(poolsWith([single, double]), true)).toMatchObject({
      held: 2,
      atLeast: true,
    });
  });

  it.each([
    [{ slots: null }, "unknown"],
    [{ activeJobs: null }, "unknown"],
    [{ slots: -1 }, "unknown"],
    [{ activeJobs: -1 }, "unknown"],
    [{ slots: 0, activeJobs: null }, "closed"],
    [{ state: "standby", slots: null }, "closed"],
  ] as const)("treats %j as %s", (overrides, kind) => {
    expect(resolveCiHostSlots(makeHost(overrides), true).kind).toBe(kind);
  });

  it("draws one segment per slot, then one per kind for huge counts", () => {
    const kinds = (overrides: Partial<MonitorsCiBairHost>) =>
      ciSlotSegments(resolveCiHostSlots(makeHost(overrides), true)).map((s) => s.kind);
    expect(kinds({})).toEqual(["used", "ready", "ready", "ready"]);
    expect(kinds({ slots: 100_000, activeJobs: 2 })).toEqual(["used", "ready"]);
    // F-10: unknown occupancy must not look like free slots.
    expect(kinds({ slots: 3, activeJobs: null })).toEqual([]);
    expect(kinds({ slots: 100_000, activeJobs: null })).toEqual([]);
    expect(kinds({ slots: null })).toEqual([]);
    expect(kinds({ slots: 0 })).toEqual([]);
    expect(kinds({ state: "standby" })).toEqual([]);
  });

  it.each([
    ["no_reason", "host", null],
    ["reported", "partial", "partial"],
    ["reported", "unknown", "unknown_scope"],
    ["no_reason", null, "unknown_scope"],
    ["not_reported", null, null],
    ["stale", "host", "stale"],
    ["malformed", null, "malformed"],
    ["unsupported_version", null, "unsupported_version"],
  ] as const)("words a %s report with %s coverage", (status, coverage, note) => {
    expect(ciSlotReportNote(makeReport({ status, coverage }))).toBe(note);
  });

  it("sums the machines, leaving out those it cannot count", () => {
    expect(summarizeCiSlots(null, true)).toBeNull();
    expect(summarizeCiSlots({ linux: null, win: null, g3: null, bair: null }, true)).toBeNull();
    expect(summarizeCiSlots(poolsWith([makeHost({ slots: null })]), true)).toBeNull();
    expect(
      summarizeCiSlots(
        poolsWith([makeHost(), makeHost({ activeJobs: null }), makeHost({ slots: 0 })], 5),
        true,
      ),
    ).toEqual({ ready: 3, held: 0, unreported: 0, uncounted: 1, capped: true, atLeast: false });
  });
});

describe("CI controller ages", () => {
  it("treats a fresh reading as age zero when the server clock tick trails across a second boundary", () => {
    const clockMs = NOW - 500;
    expect(ciAge(NOW, clockMs)).toEqual({ kind: "age", sec: 0 });
    const ci = makeCiState({ snapshot: makeSnapshot({ updatedAtMs: NOW }) });
    expect(resolveCiFeedView(ci, false, false, clockMs).ageSec).toBe(0);
  });

  it("reports a missing time as missing, never as an age", () => {
    expect(ciAge(null, NOW)).toEqual({ kind: "missing" });
  });

  it("does not read a future time as zero seconds ago", () => {
    expect(ciAge(NOW + 5_000, NOW)).toEqual({ kind: "ahead" });
    expect(ciAge(NOW + 1_000, NOW)).toEqual({ kind: "ahead" });
  });

  it("counts whole seconds up to the clock it is given", () => {
    expect(ciAge(NOW - 90_500, NOW)).toEqual({ kind: "age", sec: 90 });
    // The clock ticks in whole seconds, so a reading inside the current second is not ahead.
    expect(ciAge(NOW + 400, NOW)).toEqual({ kind: "age", sec: 0 });
  });
});

describe("CI overflow", () => {
  it.each([
    "ready",
    "overflow_disabled",
    "overflow_base_unready",
    "overflow_image_unknown",
    "overflow_image_mismatch",
  ])("has words for %s", (code) => {
    expect(ciOverflowReason(code)).not.toBeNull();
  });

  it.each(["something_new", "constructor", "__proto__", "toString", ""])(
    "has no words for the unknown code %j",
    (code) => {
      expect(ciOverflowReason(code)).toBeNull();
    },
  );

  it("counts a machine as reporting when any overflow value is present, zero and false too", () => {
    const none = makeHost({
      overflowMode: null,
      overflowActiveJobs: null,
      g3OverflowConfigured: null,
      g3OverflowEligible: null,
      g3OverflowReason: null,
      effectiveLimits: {
        maxParallel: null,
        maxJobMinutes: null,
        overflowAfterSec: null,
        overflowMaxParallel: null,
      },
    });
    expect(ciReportsOverflow(none)).toBe(false);
    const sourced = { value: 0, source: "installed_config" as const };
    for (const overrides of [
      { overflowMode: "auto" },
      { overflowActiveJobs: 0 },
      { g3OverflowConfigured: false },
      { g3OverflowEligible: false },
      { g3OverflowReason: "ready" },
      { effectiveLimits: { ...none.effectiveLimits, overflowAfterSec: sourced } },
      { effectiveLimits: { ...none.effectiveLimits, overflowMaxParallel: sourced } },
    ]) {
      expect(ciReportsOverflow({ ...none, ...overrides })).toBe(true);
    }
  });
});
