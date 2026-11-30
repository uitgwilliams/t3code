import type { PullRequestCheck } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { estimateThreadCiProgress } from "./threadCiProgress.logic";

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
  it("uses the longest remaining parallel job", () => {
    expect(
      estimateThreadCiProgress([running, { ...running, estimatedDurationMs: 420_000 }], now),
    ).toMatchObject({ state: "running", percent: 60, remainingMs: 240_000 });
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
});
