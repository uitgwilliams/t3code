import type { PullRequestCheck, PullRequestChecksState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  advanceCiProgressClock,
  buildThreadCiQueue,
  CI_PROGRESS_TICK_INTERVAL_MS,
  CI_RECENT_WINDOW_MS,
  clampCiProgressPercent,
  collectWorkingPullRequestKeys,
  createCiProgressTicker,
  estimateThreadCiProgress,
  isOpenThreadCiPullRequest,
  isThreadCiProgressActive,
  lastCiResultAtMs,
  partitionThreadCiHistory,
  selectHeaderFailedCiEntries,
  selectThreadCiLead,
  threadCiChecksRefreshSchedule,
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

const pr = (number: number, linkedAt: string): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "tehss1/uit-router",
  number,
  url: `https://github.com/tehss1/uit-router/pull/${number}`,
  linkedAt,
  source: "manual",
  snapshot: null,
  stack: null,
});

it("leads with running, queued, then failed CI before using the latest link", () => {
  const latest = { link: pr(252, "2026-11-27T18:58:00Z"), state: "passed" } as const;
  const failed = { link: pr(218, "2026-11-27T18:57:00Z"), state: "failed" } as const;
  const queued = { link: pr(248, "2026-11-27T18:56:00Z"), state: "queued" } as const;
  const running = { link: pr(249, "2026-11-27T18:55:00Z"), state: "running" } as const;
  expect(selectThreadCiLead([latest, failed, queued, running])).toBe(running);
  expect(selectThreadCiLead([latest, failed, queued])).toBe(queued);
  expect(selectThreadCiLead([latest, failed])).toBe(failed);
  expect(selectThreadCiLead([{ ...failed, state: "passed" }, latest])).toBe(latest);
});

it("orders active workflows and keeps finished linked PRs out of the runner queue", () => {
  const failed = { link: pr(218, "2026-11-27T18:50:00Z"), state: "failed", checks: [] } as const;
  const queued = { link: pr(252, "2026-11-27T18:55:00Z"), state: "queued", checks: [] } as const;
  const run = (id: number, status: "running" | "queued", minutesAgo: number, number?: number) => ({
    id,
    status,
    name: "Check",
    title: "Check",
    branch: "main",
    event: number === undefined ? "push" : "pull_request",
    headSha: "sha",
    queuedAt: now - minutesAgo * 60_000,
    startedAt: status === "running" ? now - 60_000 : null,
    pullRequestNumbers: number === undefined ? [] : [number],
  });
  const model = buildThreadCiQueue(
    [failed, queued],
    [
      run(4, "queued", 3, 252),
      run(3, "queued", 4, 240),
      run(2, "queued", 5),
      run(1, "running", 1, 249),
    ],
  );
  expect(model.rows.map(({ run, linked }) => [run.id, linked?.link.number ?? null])).toEqual([
    [1, null],
    [2, null],
    [3, null],
    [4, 252],
  ]);
  expect(model.finished).toEqual([failed]);
  expect(model.waiting(queued)).toEqual({ position: 3, behind: ["#249", "main", "#240"] });

  const withClosed = buildThreadCiQueue(
    [failed, queued],
    [
      run(4, "queued", 3, 252),
      run(5, "running", 2, 599),
      {
        ...run(6, "running", 2),
        event: "pull_request",
        headSha: "closed-sha",
      },
      run(2, "queued", 5),
      run(1, "running", 1, 249),
    ],
    {
      excludedPullRequests: [{ number: 599 }, { number: 600, headSha: "closed-sha" }],
    },
  );
  expect(withClosed.rows.map(({ run }) => run.id)).toEqual([1, 2, 4]);
  expect(withClosed.running).toBe(1);
  expect(withClosed.queued).toBe(2);
  expect(withClosed.waiting(queued)).toEqual({ position: 2, behind: ["#249", "main"] });

  const openSharedSha = {
    link: pr(253, "2026-11-27T18:56:00Z"),
    state: "passed" as const,
    headSha: "shared-sha",
    checks: [],
  };
  const sharedShaQueue = buildThreadCiQueue(
    [openSharedSha],
    [
      {
        ...run(77, "running", 1),
        event: "pull_request",
        headSha: "shared-sha",
      },
    ],
    {
      excludedPullRequests: [
        {
          number: 601,
          headSha: "shared-sha",
          checks: [
            {
              name: "CI",
              status: "pending",
              description: null,
              url: "https://github.com/tehss1/uit-router/actions/runs/77/job/1",
            },
          ],
        },
      ],
    },
  );
  expect(sharedShaQueue.rows).toEqual([]);
  expect(sharedShaQueue.linkedStates.size).toBe(0);
});

it("drops merged and closed PRs across snapshot, summary, and check states", () => {
  const openLink = pr(10, "2026-11-27T18:00:00Z");
  expect(isOpenThreadCiPullRequest({ link: openLink })).toBe(true);
  expect(
    isOpenThreadCiPullRequest({ link: openLink, resultState: "open", summaryState: "merged" }),
  ).toBe(false);
  expect(
    isOpenThreadCiPullRequest({ link: openLink, resultState: "closed", summaryState: "open" }),
  ).toBe(false);
  expect(
    isOpenThreadCiPullRequest({
      link: {
        ...openLink,
        snapshot: {
          state: "merged",
          title: "Merged",
          headBranch: "a",
          baseBranch: "main",
          isDraft: false,
          updatedAt: "2026-11-27T18:00:00Z",
          syncedAt: "2026-11-27T18:00:00Z",
        },
      },
    }),
  ).toBe(false);
});

it("merges finished, idle, and other-repo PRs into a 24h window newest-first and folds older items", () => {
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const makeEntry = (
    number: number,
    state: "running" | "queued" | "passed" | "failed",
    hoursOld: number,
    repository = "tehss1/uit-router",
  ) => {
    const link: ThreadPullRequestLink = {
      ...pr(number, hoursAgo(hoursOld + 1)),
      repository,
      url: `https://github.com/${repository}/pull/${number}`,
    };
    const checks: ReadonlyArray<PullRequestCheck> = [
      {
        name: "CI",
        status: state === "passed" ? "success" : state === "failed" ? "failure" : "pending",
        description: null,
        url: null,
        ...(state === "running" || state === "queued"
          ? { startedAt: hoursAgo(hoursOld) }
          : { completedAt: hoursAgo(hoursOld) }),
      },
    ];
    return {
      link,
      state,
      lastResultAt: lastCiResultAtMs({ checks, link }),
    };
  };

  const inQueueRunning = makeEntry(720, "running", 0.1);
  const otherRepoRunning = makeEntry(70, "running", 0.2, "tehss1/gwgaming");
  const recentFailed = makeEntry(616, "failed", 3);
  const recentOtherPassed = makeEntry(60, "passed", 5, "tehss1/gwgaming");
  const edge24hPassed = {
    link: pr(600, hoursAgo(24)),
    state: "passed" as const,
    lastResultAt: now - CI_RECENT_WINDOW_MS,
  };
  const olderFailed = makeEntry(534, "failed", 48);
  const olderPassed1 = makeEntry(561, "passed", 93);
  const olderPassed2 = makeEntry(553, "passed", 100);

  const partitioned = partitionThreadCiHistory(
    [
      olderPassed2,
      recentOtherPassed,
      inQueueRunning,
      olderFailed,
      recentFailed,
      otherRepoRunning,
      olderPassed1,
      edge24hPassed,
    ],
    { inQueue: new Set([inQueueRunning]), now },
  );

  expect(partitioned.active.map((entry) => entry.link.number)).toEqual([70]);
  expect(partitioned.recent.map((entry) => entry.link.number)).toEqual([616, 60, 600]);
  expect(partitioned.older.map((entry) => entry.link.number)).toEqual([534, 561, 553]);
  expect(partitioned.olderSummary).toEqual({ total: 3, passed: 2, failed: 1 });

  // A recent passing PR beats an older (>24h) failure as the header lead.
  expect(
    selectThreadCiLead([
      { ...olderFailed, recent: false },
      { ...recentOtherPassed, recent: true },
    ]),
  ).toMatchObject({ link: { number: 60 } });
});

it("counts only recent failed PRs and hides them while any linked thread is working", () => {
  const keyOf = (link: ThreadPullRequestLink) =>
    `${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`;
  const lead = {
    link: pr(720, "2026-11-27T18:55:00Z"),
    state: "running" as const,
    lastResultAt: now - 60_000,
  };
  const recentFailedA = {
    link: pr(616, "2026-11-27T16:00:00Z"),
    state: "failed" as const,
    lastResultAt: now - 3 * 3_600_000,
  };
  const recentFailedB = {
    link: pr(617, "2026-11-27T15:00:00Z"),
    state: "failed" as const,
    lastResultAt: now - 4 * 3_600_000,
  };
  const olderFailed = {
    link: pr(534, "2026-11-25T18:00:00Z"),
    state: "failed" as const,
    lastResultAt: now - 48 * 3_600_000,
  };

  const baseThread = {
    deletedAt: null,
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
  };
  const workingKeys = collectWorkingPullRequestKeys(
    [
      {
        ...baseThread,
        runtime: {
          status: "running",
          activeRunId: null,
          providerInstanceId: "claude" as never,
          providerName: null,
          lastError: null,
          lastErrorClass: null,
          lastErrorCode: null,
          usageLimitResetAt: null,
          updatedAt: "2026-11-27T19:00:00Z",
        },
        pullRequests: [recentFailedA.link],
      },
      {
        ...baseThread,
        hasPendingUserInput: true,
        runtime: {
          status: "running",
          activeRunId: null,
          providerInstanceId: "claude" as never,
          providerName: null,
          lastError: null,
          lastErrorClass: null,
          lastErrorCode: null,
          usageLimitResetAt: null,
          updatedAt: "2026-11-27T19:00:00Z",
        },
        pullRequests: [recentFailedB.link],
      },
      {
        ...baseThread,
        runtime: {
          status: "running",
          activeRunId: null,
          providerInstanceId: "claude" as never,
          providerName: null,
          lastError: null,
          lastErrorClass: null,
          lastErrorCode: null,
          usageLimitResetAt: null,
          updatedAt: "2026-11-27T19:00:00Z",
        },
        pullRequests: [{ ...recentFailedB.link, source: "stack-dismissed" }],
      },
    ],
    keyOf,
  );

  expect(
    selectHeaderFailedCiEntries([lead, recentFailedA, recentFailedB, olderFailed], {
      lead,
      now,
      workingPullRequestKeys: workingKeys,
      keyOf,
    }).map((entry) => entry.link.number),
  ).toEqual([617]);

  expect(
    selectHeaderFailedCiEntries([lead, recentFailedA, recentFailedB, olderFailed], {
      lead,
      now,
      workingPullRequestKeys: new Set(),
      keyOf,
    }).map((entry) => entry.link.number),
  ).toEqual([616, 617]);
});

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

  it("keeps running or queued state when another check on the same PR already failed", () => {
    const failedCheck: PullRequestCheck = {
      name: "Lint",
      status: "failure",
      description: null,
      url: null,
      estimatedDurationMs: 200_000,
    };
    const queuedCheck: PullRequestCheck = {
      ...running,
      name: "Build",
      startedAt: undefined,
      queued: true,
    };
    expect(estimateThreadCiProgress([failedCheck, running], now)).toMatchObject({
      state: "running",
      percent: 70,
    });
    expect(estimateThreadCiProgress([failedCheck, queuedCheck], now)).toMatchObject({
      state: "queued",
      percent: 25,
    });
    expect(isThreadCiProgressActive([failedCheck, running])).toBe(true);
    expect(
      estimateThreadCiProgress([failedCheck, { ...queuedCheck, placeholder: true }], now),
    ).toMatchObject({ state: "failed", percent: null });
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

  it("activates the local ticker only for running or queued checks that render a bar", () => {
    const { estimatedDurationMs: _, ...withoutHistory } = running;
    expect(isThreadCiProgressActive([running])).toBe(true);
    expect(isThreadCiProgressActive([{ ...running, startedAt: undefined, queued: true }])).toBe(
      true,
    );
    expect(isThreadCiProgressActive([withoutHistory])).toBe(false);
    expect(
      isThreadCiProgressActive([{ ...withoutHistory, startedAt: undefined, queued: true }]),
    ).toBe(false);
    expect(
      isThreadCiProgressActive([withoutHistory, { ...running, name: "Skip", status: "skipped" }]),
    ).toBe(false);
    expect(
      isThreadCiProgressActive([withoutHistory, { ...running, name: "Lint", status: "success" }]),
    ).toBe(true);
    expect(isThreadCiProgressActive([{ ...running, status: "success" }])).toBe(false);
    expect(isThreadCiProgressActive([{ ...running, status: "failure" }])).toBe(false);
    expect(isThreadCiProgressActive([{ ...running, status: "action-required" }])).toBe(false);
    expect(isThreadCiProgressActive([], { isDraft: true })).toBe(false);
  });

  it("clamps percent monotonically within a run attempt and resets on reruns or new heads", () => {
    const head1 = "pr:owner/repo#7:sha-1";
    const head2 = "pr:owner/repo#7:sha-2";
    const job1: PullRequestCheck = {
      ...running,
      url: "https://github.com/owner/repo/actions/runs/42/job/43",
    };

    const initial = clampCiProgressPercent(null, head1, [job1], 60, true);
    expect(initial?.percent).toBe(60);

    // Identical check content with a fresh array instance preserves reference stability.
    expect(clampCiProgressPercent(initial, head1, [{ ...job1 }], 60, true)).toBe(initial);

    // A newly added queued job lowers the raw estimate to 30%, but the bar holds at 60%.
    const withQueued: ReadonlyArray<PullRequestCheck> = [
      job1,
      {
        ...running,
        name: "Build",
        url: "https://github.com/owner/repo/actions/runs/42/job/44",
        startedAt: undefined,
        queued: true,
      },
    ];
    const addedJob = estimateThreadCiProgress(withQueued, now);
    expect(addedJob.percent).toBe(30);
    const heldAfterNewJob = clampCiProgressPercent(
      initial,
      head1,
      withQueued,
      addedJob.percent,
      true,
    );
    expect(heldAfterNewJob?.percent).toBe(60);

    // A queued job starting within the same run does not reset the high-water mark.
    const startedQueued: ReadonlyArray<PullRequestCheck> = [
      job1,
      {
        ...running,
        name: "Build",
        url: "https://github.com/owner/repo/actions/runs/42/job/44",
        startedAt: "2026-11-27T19:00:00Z",
        queued: false,
      },
    ];
    const heldAfterStart = clampCiProgressPercent(heldAfterNewJob, head1, startedQueued, 30, true);
    expect(heldAfterStart?.percent).toBe(60);

    // An unestimated job finishing early also lowers raw percent, but the bar holds.
    const { estimatedDurationMs: _, ...noHistory } = running;
    const beforeChecks: ReadonlyArray<PullRequestCheck> = [
      { ...running, startedAt: "2026-11-27T18:58:20Z" },
      { ...noHistory, name: "Quick", startedAt: "2026-11-27T18:50:00Z" },
    ];
    const afterChecks: ReadonlyArray<PullRequestCheck> = [
      { ...running, startedAt: "2026-11-27T18:58:20Z" },
      { ...noHistory, name: "Quick", status: "success" },
    ];
    const beforeFinish = estimateThreadCiProgress(beforeChecks, now);
    const afterFinish = estimateThreadCiProgress(afterChecks, now);
    expect(beforeFinish.percent).toBe(58);
    expect(afterFinish.percent).toBe(16);
    const heldAfterFinish = clampCiProgressPercent(
      clampCiProgressPercent(null, head1, beforeChecks, beforeFinish.percent, true),
      head1,
      afterChecks,
      afterFinish.percent,
      true,
    );
    expect(heldAfterFinish?.percent).toBe(58);

    // Progress above the high-water mark advances normally.
    const advanced = clampCiProgressPercent(heldAfterStart, head1, startedQueued, 99, true);
    expect(advanced?.percent).toBe(99);

    // Same-SHA rerun after the previous pass finishes resets to the fresh estimate.
    const afterPass = clampCiProgressPercent(
      advanced,
      head1,
      [{ ...job1, status: "success" }],
      null,
      false,
    );
    expect(afterPass?.percent).toBeNull();
    const rerunAfterPass = clampCiProgressPercent(
      afterPass,
      head1,
      [
        {
          ...job1,
          url: "https://github.com/owner/repo/actions/runs/42/job/99",
          startedAt: "2026-11-27T19:07:00Z",
        },
      ],
      2,
      true,
    );
    expect(rerunAfterPass?.percent).toBe(2);

    // A new job can start on the same attempt while another job disappears from the rollup.
    const nearDone = clampCiProgressPercent(null, head1, [job1], 99, true);
    const sameRunNewJob = clampCiProgressPercent(
      nearDone,
      head1,
      [
        {
          ...job1,
          url: "https://github.com/owner/repo/actions/runs/42/job/105",
          startedAt: "2026-11-27T19:07:00Z",
        },
      ],
      2,
      true,
    );
    expect(sameRunNewJob?.percent).toBe(99);

    const newRunId = clampCiProgressPercent(
      nearDone,
      head1,
      [
        {
          ...job1,
          url: "https://github.com/owner/repo/actions/runs/43/job/105",
          startedAt: "2026-11-27T19:07:00Z",
        },
      ],
      2,
      true,
    );
    expect(newRunId?.percent).toBe(2);

    // Transient poll without duration estimates keeps the floor while the same run is pending.
    const noEstimatesSameRun = clampCiProgressPercent(
      nearDone,
      head1,
      [{ ...job1, estimatedDurationMs: undefined }],
      null,
      true,
    );
    expect(noEstimatesSameRun).toBe(nearDone);
    const estimatesReturnLower = clampCiProgressPercent(
      noEstimatesSameRun,
      head1,
      [job1],
      25,
      true,
    );
    expect(estimatesReturnLower?.percent).toBe(99);

    // Pushing a new head SHA resets the floor to the new head's estimate.
    const newHead = clampCiProgressPercent(nearDone, head2, [job1], 10, true);
    expect(newHead?.headKey).toBe(head2);
    expect(newHead?.percent).toBe(10);
  });

  it("resets a missed-completion rerun on the same head and run ID", () => {
    const url = "https://github.com/owner/repo/actions/runs/47201099469";
    const first = { ...running, url: `${url}/job/101` };
    const floor = clampCiProgressPercent(null, "head", [first], 99, true);

    const rerun = { ...running, url: `${url}/job/102`, runAttempt: 2 };
    const reset = clampCiProgressPercent(floor, "head", [rerun], 2, true);
    expect(reset?.percent).toBe(2);

    const nextJob = { ...rerun, name: "Build", url: `${url}/job/103` };
    expect(clampCiProgressPercent(reset, "head", [nextJob], 0, true)?.percent).toBe(2);
  });

  it("remembers a run omitted from the poll that reset the floor", () => {
    const run42 = { ...running, url: "https://github.com/owner/repo/actions/runs/42/job/101" };
    const run43 = { ...running, url: "https://github.com/owner/repo/actions/runs/43/job/102" };
    const first = clampCiProgressPercent(null, "head", [run42], 99, true);
    const second = clampCiProgressPercent(first, "head", [run43], 50, true);
    expect(second?.percent).toBe(50);
    expect(clampCiProgressPercent(second, "head", [run42, run43], 30, true)?.percent).toBe(50);
  });

  it("holds high-water progress when a queued workflow row turns into its first job of the same name", () => {
    const head1 = "pr:owner/repo#7:sha-1";
    const poll1Checks: ReadonlyArray<PullRequestCheck> = [
      {
        ...running,
        name: "Lint",
        url: "https://github.com/owner/repo/actions/runs/41/job/10",
      },
      {
        name: "CI",
        status: "pending",
        queued: true,
        description: null,
        url: "https://github.com/owner/repo/actions/runs/42",
      },
    ];
    const poll1Estimate = estimateThreadCiProgress(poll1Checks, now);
    expect(poll1Estimate.percent).toBe(30);
    const poll1 = clampCiProgressPercent(null, head1, poll1Checks, poll1Estimate.percent, true);
    expect(poll1?.percent).toBe(30);

    const poll2Checks: ReadonlyArray<PullRequestCheck> = [
      {
        ...running,
        name: "Lint",
        url: "https://github.com/owner/repo/actions/runs/41/job/10",
      },
      {
        name: "CI",
        status: "pending",
        description: null,
        url: "https://github.com/owner/repo/actions/runs/42/job/44",
        startedAt: "2026-11-27T19:00:00Z",
        estimatedDurationMs: 600_000,
      },
      {
        name: "Build",
        status: "pending",
        queued: true,
        description: null,
        url: "https://github.com/owner/repo/actions/runs/42/job/45",
        estimatedDurationMs: 400_000,
      },
    ];
    const poll2Estimate = estimateThreadCiProgress(poll2Checks, now);
    expect(poll2Estimate.percent).toBe(22);
    const poll2 = clampCiProgressPercent(poll1, head1, poll2Checks, poll2Estimate.percent, true);
    expect(poll2?.percent).toBe(30);
  });

  it("resets high-water progress on a queued same-SHA rerun under its workflow name after a missed completion", () => {
    const head1 = "pr:owner/repo#7:sha-1";
    const poll1Checks: ReadonlyArray<PullRequestCheck> = [
      {
        ...running,
        name: "Lint",
        url: "https://github.com/owner/repo/actions/runs/41/job/10",
        startedAt: "2026-11-27T18:50:00Z",
      },
      {
        ...running,
        name: "Integration tests",
        url: "https://github.com/owner/repo/actions/runs/42/job/43",
        startedAt: "2026-11-27T18:50:00Z",
      },
    ];
    const poll1Estimate = estimateThreadCiProgress(poll1Checks, now);
    expect(poll1Estimate.percent).toBe(99);
    const poll1 = clampCiProgressPercent(null, head1, poll1Checks, poll1Estimate.percent, true);
    expect(poll1?.percent).toBe(99);

    const queuedNewRunChecks: ReadonlyArray<PullRequestCheck> = [
      {
        ...running,
        name: "Lint",
        url: "https://github.com/owner/repo/actions/runs/41/job/10",
        startedAt: "2026-11-27T18:50:00Z",
      },
      {
        name: "Typecheck",
        status: "success",
        description: null,
        url: "https://github.com/owner/repo/actions/runs/41/job/11",
        estimatedDurationMs: 600_000,
      },
      {
        name: "CI",
        status: "pending",
        queued: true,
        description: null,
        url: "https://github.com/owner/repo/actions/runs/99",
      },
    ];
    const newRunEstimate = estimateThreadCiProgress(queuedNewRunChecks, now);
    expect(newRunEstimate.percent).toBe(66);
    const afterNewRun = clampCiProgressPercent(
      poll1,
      head1,
      queuedNewRunChecks,
      newRunEstimate.percent,
      true,
    );
    expect(afterNewRun?.percent).toBe(66);

    const queuedHigherAttemptChecks: ReadonlyArray<PullRequestCheck> = [
      queuedNewRunChecks[0]!,
      queuedNewRunChecks[1]!,
      {
        name: "CI",
        status: "pending",
        queued: true,
        description: null,
        url: "https://github.com/owner/repo/actions/runs/42",
        runAttempt: 2,
      },
    ];
    const higherAttemptEstimate = estimateThreadCiProgress(queuedHigherAttemptChecks, now);
    expect(higherAttemptEstimate.percent).toBe(66);
    const afterHigherAttempt = clampCiProgressPercent(
      poll1,
      head1,
      queuedHigherAttemptChecks,
      higherAttemptEstimate.percent,
      true,
    );
    expect(afterHigherAttempt?.percent).toBe(66);
    const rerunJob = {
      ...running,
      url: "https://github.com/owner/repo/actions/runs/42/job/106",
      runAttempt: 2,
    };
    expect(clampCiProgressPercent(afterHigherAttempt, head1, [rerunJob], 5, true)?.percent).toBe(
      66,
    );
  });

  it("computes one shared timestamp per tick across subscribers and pauses while hidden", () => {
    vi.useFakeTimers();
    try {
      let visible = true;
      let calls = 0;
      const base = Date.parse("2026-11-27T19:00:00Z");
      const visibilityListeners = new Set<() => void>();
      const ticker = createCiProgressTicker({
        // Advances on every call to catch any per-subscriber Date.now() reads within one tick.
        now: () => base + calls++ * 1_000,
        isVisible: () => visible,
        onVisibilityChange: (listener) => {
          visibilityListeners.add(listener);
          return () => visibilityListeners.delete(listener);
        },
      });
      const emitVisibility = () => {
        for (const listener of visibilityListeners) listener();
      };

      const first: Array<number> = [];
      const second: Array<number> = [];
      const unsub1 = ticker.subscribe(() => first.push(ticker.getSnapshot()));
      const unsub2 = ticker.subscribe(() => second.push(ticker.getSnapshot()));
      expect(ticker.getSnapshot()).toBe(base);
      expect(calls).toBe(1);

      vi.advanceTimersByTime(CI_PROGRESS_TICK_INTERVAL_MS);
      expect(first).toEqual([base + 1_000]);
      expect(second).toEqual([base + 1_000]);
      expect(ticker.getSnapshot()).toBe(base + 1_000);
      expect(calls).toBe(2);

      // Pauses while hidden and fires one shared catch-up snapshot on becoming visible.
      visible = false;
      emitVisibility();
      vi.advanceTimersByTime(CI_PROGRESS_TICK_INTERVAL_MS * 4);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);

      visible = true;
      emitVisibility();
      expect(first).toEqual([base + 1_000, base + 2_000]);
      expect(second).toEqual([base + 1_000, base + 2_000]);

      // Cleans up timer and visibility listener once the last subscriber leaves.
      unsub1();
      expect(visibilityListeners.size).toBe(1);
      unsub2();
      expect(visibilityListeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(ticker.getSnapshot()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("threadCiChecksRefreshSchedule", () => {
  const passed: PullRequestCheck = { ...running, status: "success" };
  const failed: PullRequestCheck = { ...running, status: "failure" };
  const timing = { loaded: true, observedAt: now, headUpdatedAt: now - 60 * 60_000 };
  const schedule = (
    checks: ReadonlyArray<PullRequestCheck>,
    options: {
      headline?: boolean;
      isDraft?: boolean;
      state?: "running" | "queued";
      reportedStates?: ReadonlyArray<PullRequestChecksState | null | undefined>;
    } = {},
  ) => {
    const checkTiming = { ...timing, isDraft: options.isDraft ?? false };
    return threadCiChecksRefreshSchedule({
      checks,
      timing: checkTiming,
      state: options.state ?? estimateThreadCiProgress(checks, now, checkTiming).state,
      headline: options.headline ?? false,
      ...(options.reportedStates ? { reportedStates: options.reportedStates } : {}),
    });
  };
  const interval = (...args: Parameters<typeof schedule>) => schedule(...args).intervalMs;

  it("slows settled pull requests outside the headline until they are pending again", () => {
    expect(interval([passed])).toBe(300_000);
    expect(interval([failed])).toBe(300_000);
    expect(interval([{ ...running, status: "skipped" }])).toBe(300_000);
    expect(interval([passed], { headline: true })).toBe(60_000);
    expect(interval([running])).toBe(45_000);
    // Back to pending: in the checks, beside a failure, or only in the repository queue.
    expect(interval([failed, running])).toBe(45_000);
    expect(interval([passed], { state: "queued" })).toBe(60_000);
    expect(interval([passed], { state: "running" })).toBe(60_000);
  });

  it("coalesces every rate except the slow one, so a tick there is never skipped", () => {
    expect(schedule([passed])).toEqual({ intervalMs: 300_000, coalesceInterval: false });
    expect(schedule([passed], { headline: true })).toEqual({
      intervalMs: 60_000,
      coalesceInterval: true,
    });
    expect(schedule([running])).toEqual({ intervalMs: 45_000, coalesceInterval: true });
  });

  it("keeps today's rate while a snapshot or summary reports pending checks", () => {
    const today = { intervalMs: 60_000, coalesceInterval: true };
    expect(schedule([passed], { reportedStates: ["pending", undefined] })).toEqual(today);
    expect(schedule([failed], { reportedStates: ["passing", "pending"] })).toEqual(today);
    for (const reported of ["passing", "failing", null, undefined] as const) {
      expect(interval([passed], { reportedStates: [reported, reported] })).toBe(300_000);
    }
  });

  it("keeps the cadence for empty and draft heads", () => {
    expect(interval([])).toBe(120_000);
    expect(interval([passed], { isDraft: true })).toBe(60_000);
    expect(
      threadCiChecksRefreshSchedule({
        checks: [],
        timing: { ...timing, headUpdatedAt: now - 1_000 },
        state: "waiting",
        headline: false,
      }).intervalMs,
    ).toBe(45_000);
  });

  // Arithmetic on the chosen intervals, not observed timer calls.
  it("chooses intervals that add up to fewer reads for 20 pull requests with one pending", () => {
    const intervals = [interval([running], { headline: true })].concat(
      Array.from({ length: 19 }, () => interval([passed])),
    );
    const readsIn5Minutes = intervals.reduce((sum, ms) => sum + Math.floor(300_000 / ms), 0);
    expect(readsIn5Minutes).toBe(25);
  });
});
