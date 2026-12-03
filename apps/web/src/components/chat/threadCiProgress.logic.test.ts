import type { PullRequestCheck } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceCiProgressClock,
  clampCiProgressPercent,
  estimateThreadCiProgress,
  isThreadCiProgressActive,
} from "./threadCiProgress.logic";

const now = Date.parse("2026-11-27T19:00:00Z");
const running: PullRequestCheck = {
  name: "Integration tests",
  status: "pending",
  description: null,
  url: null,
  startedAt: "2026-11-27T18:54:00Z",
  estimatedDurationMs: 600_000,
};

describe("estimateThreadCiProgress", () => {
  it("weighs parallel jobs together and takes the ETA from the longest one", () => {
    // Done: 360s of each job; total: 600 + 420.
    expect(
      estimateThreadCiProgress([running, { ...running, estimatedDurationMs: 420_000 }], now),
    ).toMatchObject({ state: "running", percent: 70, remainingMs: 240_000 });
  });

  it("keeps progress when the last queued job starts", () => {
    const finished = Array.from({ length: 12 }, (_, index) => ({
      ...running,
      name: `Job ${index}`,
      status: "success" as const,
    }));
    const { startedAt: _, ...last } = running;
    const queued = estimateThreadCiProgress([...finished, { ...last, queued: true }], now);
    const started = estimateThreadCiProgress(
      [...finished, { ...last, startedAt: "2026-11-27T19:00:00Z" }],
      now,
    );
    expect(queued).toMatchObject({ state: "queued", percent: 92 });
    expect(started).toMatchObject({ state: "running", percent: 92, remainingMs: 600_000 });
  });

  it("gives finished checks without history no weight", () => {
    const { startedAt: _, estimatedDurationMs: __, ...unstarted } = running;
    const quick = ["Size", "Budget", "Vouch"].map((name) => ({
      ...unstarted,
      name,
      status: "success" as const,
    }));
    const { startedAt: ___, ...queuedJob } = running;
    expect(estimateThreadCiProgress([...quick, { ...queuedJob, queued: true }], now)).toMatchObject(
      { state: "queued", percent: 0 },
    );
  });

  it("leaves skipped jobs and unexpanded workflows out of the count", () => {
    const { startedAt: _, ...unstarted } = running;
    const skipped = Array.from({ length: 12 }, (_, index) => ({
      ...unstarted,
      name: `Matrix ${index}`,
      status: "skipped" as const,
    }));
    const placeholder = { ...unstarted, name: "Release", queued: true, placeholder: true };
    expect(
      estimateThreadCiProgress([...skipped, { ...unstarted, queued: true }, placeholder], now),
    ).toMatchObject({ state: "queued", percent: 0, queuedCount: 1 });
  });

  it("withholds an ETA if another job is still queued", () => {
    expect(
      estimateThreadCiProgress(
        [running, { name: "Build", status: "pending", queued: true, description: null, url: null }],
        now,
      ),
    ).toMatchObject({ state: "running", percent: 30, remainingMs: null, queuedCount: 1 });
  });

  it("weighs queued and finished jobs by their history while runners are busy", () => {
    const queued: PullRequestCheck = {
      name: "Test Web",
      status: "pending",
      queued: true,
      description: null,
      url: null,
      estimatedDurationMs: 400_000,
    };
    const lint: PullRequestCheck = { ...queued, name: "Lint", status: "success", queued: false };
    // Done: lint 400s + 360s of the running job; total: 400 + 600 + 400.
    expect(estimateThreadCiProgress([lint, running, queued], now)).toMatchObject({
      state: "running",
      percent: 54,
      remainingMs: null,
      queuedCount: 1,
    });
    // Between jobs on a single runner, finished work still shows.
    expect(estimateThreadCiProgress([lint, queued], now)).toMatchObject({
      state: "queued",
      percent: 50,
      queuedCount: 1,
    });
  });

  it("has no percent when no job has history", () => {
    const { estimatedDurationMs: _, startedAt: __, ...unstarted } = running;
    expect(
      estimateThreadCiProgress(
        [
          { ...unstarted, startedAt: running.startedAt },
          { ...unstarted, queued: true },
        ],
        now,
      ),
    ).toMatchObject({ state: "running", percent: null, queuedCount: 1 });
  });

  it("holds below 100 percent when a job runs long", () => {
    expect(estimateThreadCiProgress([running], now + 360_000)).toMatchObject({
      state: "running",
      percent: 99,
      remainingMs: null,
      overrunMs: 120_000,
    });
  });

  it("clears the estimate on a new head and uses the rerun's start time", () => {
    expect(estimateThreadCiProgress([], now)).toMatchObject({ state: "waiting", percent: null });
    expect(
      estimateThreadCiProgress([{ ...running, startedAt: "2026-11-27T18:59:00Z" }], now),
    ).toMatchObject({ state: "running", percent: 10 });
  });

  it("reports skipped-only heads as skipped without a 100 percent pass", () => {
    const skipped: PullRequestCheck = {
      name: "Check",
      status: "skipped",
      description: null,
      url: null,
    };
    const neutral: PullRequestCheck = { ...skipped, name: "Optional", status: "neutral" };
    expect(estimateThreadCiProgress([skipped, skipped], now)).toMatchObject({
      state: "skipped",
      percent: null,
    });
    expect(estimateThreadCiProgress([neutral], now)).toMatchObject({
      state: "skipped",
      percent: null,
    });
    expect(
      estimateThreadCiProgress([{ ...skipped, name: "Build", status: "success" }, skipped], now),
    ).toMatchObject({
      state: "passed",
      percent: 100,
    });
  });

  it("reports draft pull requests and loaded no-run heads without waiting or passing", () => {
    const skipped: PullRequestCheck = {
      name: "Check",
      status: "skipped",
      description: null,
      url: null,
    };
    expect(estimateThreadCiProgress([], now, { loaded: true })).toMatchObject({
      state: "none",
      percent: null,
    });
    expect(
      estimateThreadCiProgress([], now, {
        loaded: true,
        headUpdatedAt: "2026-11-27T18:59:30Z",
      }),
    ).toMatchObject({
      state: "waiting",
      percent: null,
    });
    expect(
      estimateThreadCiProgress([], now, {
        loaded: true,
        headUpdatedAt: "2026-11-27T18:56:00Z",
      }),
    ).toMatchObject({
      state: "none",
      percent: null,
    });
    expect(estimateThreadCiProgress([], now, { isDraft: true, loaded: true })).toMatchObject({
      state: "draft",
      percent: null,
    });
    expect(
      estimateThreadCiProgress([skipped, skipped], now, { isDraft: true, loaded: true }),
    ).toMatchObject({
      state: "draft",
      percent: null,
    });
  });

  it("advances percent and remaining time between polls from the local 5s clock", () => {
    const scopeKey = "pr:owner/repo#7";
    const localStart = now + 120_000;
    const atPoll = advanceCiProgressClock(null, scopeKey, now, localStart);
    expect(estimateThreadCiProgress([running], atPoll.now)).toMatchObject({
      state: "running",
      percent: 60,
      remainingMs: 240_000,
    });

    // 10s later on the local clock without a new GitHub poll (observedAt unchanged).
    const after10s = advanceCiProgressClock(atPoll.anchor, scopeKey, now, localStart + 10_000);
    expect(after10s.anchor).toBe(atPoll.anchor);
    expect(estimateThreadCiProgress([running], after10s.now)).toMatchObject({
      state: "running",
      percent: 61,
      remainingMs: 230_000,
    });

    // 65s later crosses a minute boundary (~4 min left -> ~3 min left).
    const after65s = advanceCiProgressClock(after10s.anchor, scopeKey, now, localStart + 65_000);
    expect(estimateThreadCiProgress([running], after65s.now)).toMatchObject({
      state: "running",
      percent: 70,
      remainingMs: 175_000,
    });

    // Backward local clock jitter never moves the estimate before observedAt.
    const jitter = advanceCiProgressClock(atPoll.anchor, scopeKey, now, localStart - 5_000);
    expect(jitter.now).toBe(now);

    // Next poll re-anchors to the fresh observedAt.
    const nextPoll = advanceCiProgressClock(
      after10s.anchor,
      scopeKey,
      now + 45_000,
      localStart + 45_000,
    );
    expect(nextPoll.now).toBe(now + 45_000);
    expect(nextPoll.anchor).toEqual({
      scopeKey,
      observedAt: now + 45_000,
      localAt: localStart + 45_000,
    });

    // Stopping the ticker clears the anchor and falls back to observedAt.
    const stopped = advanceCiProgressClock(nextPoll.anchor, scopeKey, now + 45_000, 0);
    expect(stopped).toEqual({ anchor: null, now: now + 45_000 });
  });

  it("activates the local ticker only for running or queued checks", () => {
    expect(isThreadCiProgressActive([running])).toBe(true);
    expect(isThreadCiProgressActive([{ ...running, startedAt: undefined, queued: true }])).toBe(
      true,
    );
    expect(isThreadCiProgressActive([{ ...running, status: "success" }])).toBe(false);
    expect(isThreadCiProgressActive([{ ...running, status: "failure" }])).toBe(false);
    expect(isThreadCiProgressActive([{ ...running, status: "action-required" }])).toBe(false);
    expect(isThreadCiProgressActive([], { isDraft: true })).toBe(false);
  });

  it("clamps percent monotonically for the same PR head SHA and resets on a new head", () => {
    const head1 = "pr:owner/repo#7:sha-1";
    const head2 = "pr:owner/repo#7:sha-2";

    const initial = clampCiProgressPercent(null, head1, 60);
    expect(initial).toEqual({ headKey: head1, percent: 60 });

    // A newly added queued job lowers the raw estimate to 30%, but the bar holds at 60%.
    const addedJob = estimateThreadCiProgress(
      [running, { ...running, name: "Build", startedAt: undefined, queued: true }],
      now,
    );
    expect(addedJob.percent).toBe(30);
    const heldAfterNewJob = clampCiProgressPercent(initial, head1, addedJob.percent);
    expect(heldAfterNewJob).toBe(initial);
    expect(heldAfterNewJob.percent).toBe(60);

    // An unestimated job finishing early also lowers raw percent, but the bar holds.
    const { estimatedDurationMs: _, ...noHistory } = running;
    const beforeFinish = estimateThreadCiProgress(
      [
        { ...running, startedAt: "2026-11-27T18:58:20Z" },
        { ...noHistory, name: "Quick", startedAt: "2026-11-27T18:50:00Z" },
      ],
      now,
    );
    const afterFinish = estimateThreadCiProgress(
      [
        { ...running, startedAt: "2026-11-27T18:58:20Z" },
        { ...noHistory, name: "Quick", status: "success" },
      ],
      now,
    );
    expect(beforeFinish.percent).toBe(58);
    expect(afterFinish.percent).toBe(16);
    const heldAfterFinish = clampCiProgressPercent(
      clampCiProgressPercent(null, head1, beforeFinish.percent),
      head1,
      afterFinish.percent,
    );
    expect(heldAfterFinish.percent).toBe(58);

    // Progress above the high-water mark advances normally.
    const advanced = clampCiProgressPercent(heldAfterNewJob, head1, 68);
    expect(advanced).toEqual({ headKey: head1, percent: 68 });

    // A null estimate (e.g. failed or estimating) keeps the head's high-water unchanged.
    const onNull = clampCiProgressPercent(advanced, head1, null);
    expect(onNull).toBe(advanced);

    // Pushing a new head SHA resets the floor to the new head's estimate.
    const newHead = clampCiProgressPercent(advanced, head2, 10);
    expect(newHead).toEqual({ headKey: head2, percent: 10 });
  });
});
