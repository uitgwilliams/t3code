import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { blockersProjection } from "./blockersProjection.ts";
import { indexPullRequestEvidence, kanbanProjection } from "./kanbanProjection.ts";
import { pullRequestKey } from "./workItemBucketing.ts";
import { workersProjection } from "./workersProjection.ts";

type Input = Parameters<typeof kanbanProjection>[0];
type Thread = Input["threads"][number];
type Claim = NonNullable<Input["board"]>["claims"][number];
const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("member");
const owningProjectId = ProjectId.make("owner");
const updatedAt = "2026-12-19T00:00:00Z";
const now = Date.parse(updatedAt);
const cutoff = Date.parse("2026-12-18T00:00:00Z");

function thread(id: string, extra: Partial<Thread> = {}): Thread {
  return {
    environmentId,
    projectId,
    owningProjectId,
    threadId: ThreadId.make(id),
    provider: ProviderDriverKind.make("codex"),
    title: null,
    deletedAt: null,
    archivedAt: null,
    updatedAt,
    runs: [],
    ...extra,
  };
}

function claim(pickId: string, extra: Partial<Claim> = {}): Claim {
  return {
    environmentId,
    owningProjectId,
    taskId: "task",
    pickId,
    status: "done",
    repo: "Owner/Repo",
    pr: null,
    updatedAt,
    createdAt: updatedAt,
    workerThreadId: null,
    runId: null,
    ...extra,
  };
}

function link(
  id: string,
  number: number,
  state: "merged" | "open",
  checksState?: "passing" | "failing",
) {
  return {
    environmentId,
    threadId: ThreadId.make(id),
    link: {
      host: "github.com",
      repository: "owner/repo",
      number,
      url: `https://github.com/owner/repo/pull/${number}`,
      source: "manual" as const,
      snapshot: { title: `PR ${number}`, state, isDraft: false, syncedAt: updatedAt, checksState },
    },
  };
}

it("F1 F2 F10 rolls up member threads, preserves shared PR cards and ranks the failing base", () => {
  const completed = [
    { runId: RunId.make("done"), status: "completed", createdAt: updatedAt },
  ] as const;
  const board = kanbanProjection({
    threads: [
      thread("w1", { runs: completed }),
      thread("w2", { runs: completed }),
      thread("stack"),
      thread("empty"),
      thread("archive", { archivedAt: updatedAt }),
    ],
    linkedPrs: [
      {
        ...link("w1", 185, "open", "passing"),
        link: {
          ...link("w1", 185, "open", "passing").link,
          snapshot: {
            ...link("w1", 185, "open", "passing").link.snapshot,
            reviewDecision: "approved",
            syncedAt: "2026-12-19T00:00:01Z",
          },
        },
      },
      link("w2", 185, "open"),
      link("stack", 185, "open", "passing"),
      link("stack", 184, "open", "failing"),
      link("archive", 185, "open"),
    ],
    board: null,
    cutoff,
  });
  expect(board.page("pending").items).toMatchObject([
    {
      cardKey: "thread:env:owner:w1",
      pendingReason: "idle_open_pr_approved",
      prRef: { headVerification: "unknown", checksState: "passing" },
    },
    {
      cardKey: "thread:env:owner:w2",
      pendingReason: "idle_open_pr_approved",
      prRef: { checksState: "passing" },
    },
  ]);
  expect(board.page("blocked").items).toMatchObject([
    {
      cardKey: "thread:env:owner:stack",
      title: "PR 184",
      memberProjectId: "member",
      prRef: { number: 184 },
      additionalPrNumbers: [185],
      linkedPrCount: 2,
    },
  ]);
  expect(board.page("pending").totalCount).toBe(2);
  expect(board.page("reviewing").totalCount).toBe(0);
  expect(board.projects).toMatchObject([
    {
      projectId: "owner",
      progress: { pending: 2, blocked: 1, doneInWindow: 0, running: 0, reviewing: 0 },
    },
  ]);
  expect(blockersProjection(board)).toMatchObject([
    {
      id: "thread:env:owner:stack",
      reasonCode: "linked_pr_checks_failed",
      target: { kind: "pr", number: 184 },
    },
  ]);
});

it("selects PR evidence by snapshot presence, readable time, then thread ID in either order", () => {
  const open = link("b", 185, "open");
  const merged = link("a", 185, "merged");
  const unreadable = {
    ...open,
    link: { ...open.link, snapshot: { ...open.link.snapshot, syncedAt: "invalid" } },
  };
  const missing = { ...merged, link: { ...merged.link, snapshot: null } };
  const newest = {
    ...open,
    link: { ...open.link, snapshot: { ...open.link.snapshot, syncedAt: "2026-12-19T00:00:01Z" } },
  };
  for (const [winner, other] of [
    [unreadable, missing],
    [merged, unreadable],
    [newest, merged],
    [merged, open],
  ] as const) {
    for (const rows of [
      [winner, other],
      [other, winner],
    ]) {
      expect(indexPullRequestEvidence(rows)(environmentId, pullRequestKey(open.link))).toBe(winner);
      const projected = kanbanProjection({ threads: [], linkedPrs: rows, board: null, cutoff });
      expect(projected.pullRequestEvidence(environmentId, pullRequestKey(open.link))).toBe(winner);
    }
  }
});

it("F-2 resolves cross-thread claim PR URLs and bare numbers and counts past-window unknowns", () => {
  const board = kanbanProjection({
    threads: [thread("evidence")],
    linkedPrs: [link("evidence", 9, "merged")],
    cutoff,
    board: {
      claims: [
        claim("url", { pr: "https://GITHUB.COM/OWNER/REPO/pull/9/files" }),
        claim("number", { pr: 9 }),
        claim("unknown", { pr: "unparseable" }),
        claim("old", { pr: "10", updatedAt: "2026-12-17T00:00:00Z" }),
      ],
      stale: [],
    },
  });
  expect(board.page("completed").items).toMatchObject([
    { pickId: "number", title: "PR 9" },
    { pickId: "url", title: "PR 9" },
    { cardKey: "thread:env:owner:evidence" },
  ]);
  expect(board.page("pending").items).toMatchObject([
    { pickId: "unknown", pendingReason: "unknown_source_state" },
  ]);
  expect(board.droppedUnresolvedWorkItems).toBe(1);
});

it("F3 F4 F5 shares blocker reasons and projects active and runless workers", () => {
  const running = thread("worker", {
    parentThreadId: ThreadId.make("parent"),
    runs: [{ runId: RunId.make("running"), status: "running", createdAt: updatedAt }],
  });
  const native = thread("native", {
    parentThreadId: ThreadId.make("parent"),
    runlessStatus: "pending",
  });
  const failed = thread("failed", {
    runs: [{ runId: RunId.make("failed"), status: "failed", createdAt: updatedAt }],
  });
  const old = claim("p1", { status: "claimed", createdAt: "2026-12-18T00:00:00Z" });
  const active = claim("p2", {
    status: "running",
    workerThreadId: running.threadId,
    paths: ["path"],
  });
  const failedClaim = claim("failed", {
    taskId: "failed",
    status: "running",
    workerThreadId: failed.threadId,
  });
  const driftWorker = thread("drift-worker", { runs: running.runs });
  const drift = claim("p3", {
    taskId: "drift",
    status: "needs-input",
    workerThreadId: driftWorker.threadId,
  });
  const nativeClaim = claim("native", { taskId: "native", workerThreadId: native.threadId });
  const input = { threads: [running, native, failed, driftWorker], linkedPrs: [], cutoff };
  const board = kanbanProjection({
    ...input,
    board: { claims: [old, active, drift, nativeClaim, failedClaim], stale: [old] },
  });
  expect(board.page("running").items.map(({ pickId }) => pickId)).toEqual(["native", "p2"]);
  expect(board.page("blocked").items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ pickId: "failed", blockerCode: "failed_or_interrupted_run" }),
      expect.objectContaining({ pickId: "p3", blockerCode: "lead_sync_drift" }),
    ]),
  );
  const expected = [
    "stale_claim_parallel_unreleased",
    "failed_or_interrupted_run",
    "lead_sync_drift",
  ].sort();
  expect(
    board
      .page("blocked")
      .items.map((card) => (card.column === "blocked" ? card.blockerCode : undefined))
      .sort(),
  ).toEqual(expected);
  expect(
    blockersProjection(board)
      .map((row) => row.reasonCode)
      .sort(),
  ).toEqual(expected);
  expect(workersProjection(board, now)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        threadId: "drift-worker",
        activeRunId: "running",
        status: "running",
      }),
      expect.objectContaining({
        threadId: "worker",
        parentThreadId: "parent",
        activeRunId: "running",
        pathsCount: 1,
        isRunlessNative: false,
      }),
      expect.objectContaining({
        threadId: "native",
        activeRunId: null,
        pathsCount: null,
        status: "starting",
        isRunlessNative: true,
      }),
    ]),
  );
  for (const status of ["running", "done"]) {
    const settled = kanbanProjection({
      ...input,
      board: {
        claims: [{ ...old, status: "released" }, active, { ...drift, status }, failedClaim],
        stale: [],
      },
    });
    expect(settled.page("completed").totalCount).toBe(0);
    expect(settled.page("running").items.map(({ pickId }) => pickId)).toContain("p2");
    expect(blockersProjection(settled).map((row) => row.reasonCode)).toEqual([
      "failed_or_interrupted_run",
    ]);
  }
});

const earlier = "2026-12-17T00:00:00Z";
const r1 = RunId.make("r1");
const r2 = RunId.make("r2");
const r3 = RunId.make("r3");

function run(runId: typeof r1, status: Thread["runs"][number]["status"], createdAt = earlier) {
  return { runId, status, createdAt };
}

it.each([false, true])(
  "F-1 selects the executing run ahead of queued work (claimed %s)",
  (claimed) => {
    const worker = thread("worker", { runs: [run(r1, "running"), run(r2, "queued", updatedAt)] });
    const board = kanbanProjection({
      threads: [worker],
      linkedPrs: [link("worker", 10, "open", "failing")],
      cutoff,
      board: claimed
        ? {
            claims: [claim("pick", { status: "running", workerThreadId: worker.threadId })],
            stale: [],
          }
        : null,
    });
    expect(board.page("running").items).toMatchObject([{ activeRunId: r1 }]);
    expect(blockersProjection(board)).toEqual([]);
    expect(workersProjection(board, now + 2 * 60 * 60 * 1_000 + 1)).toMatchObject([
      { activeRunId: r1, status: "running" },
    ]);
  },
);

it("F-6 queues the only run without reporting it as active", () => {
  const board = kanbanProjection({
    threads: [thread("worker", { runs: [run(r1, "queued", updatedAt)] })],
    linkedPrs: [],
    board: null,
    cutoff,
  });
  expect(board.page("pending").items).toMatchObject([
    { pendingReason: "queued_run", activeRunId: null },
  ]);
  expect(workersProjection(board, now)).toMatchObject([{ activeRunId: null, status: "queued" }]);
});

it.each([
  ["running", updatedAt, "running", "running", "completed"],
  ["done", updatedAt, "running", "running", "completed"],
  ["done", earlier, "running", "running", "completed"],
  ["running", updatedAt, "failed", "blocked", "completed"],
  ["running", updatedAt, "running", "running", "failed"],
] as const)(
  "F-2 follows current run for %s claim at %s with run %s into %s (previous %s)",
  (status, claimUpdatedAt, runStatus, column, previousStatus) => {
    const worker = thread("worker", {
      runs: [run(r1, previousStatus), run(r2, runStatus, updatedAt)],
    });
    const board = kanbanProjection({
      threads: [worker],
      linkedPrs: [],
      cutoff,
      board: {
        claims: [
          claim("pick", {
            status,
            workerThreadId: worker.threadId,
            runId: r1,
            updatedAt: claimUpdatedAt,
          }),
        ],
        stale: [],
      },
    });
    expect(board.page(column).items).toMatchObject([{ pickId: "pick", column }]);
    expect(board.projects[0]?.progress).toEqual({
      pending: 0,
      running: Number(column === "running"),
      reviewing: 0,
      blocked: Number(column === "blocked"),
      doneInWindow: 0,
    });
    if (column === "blocked")
      expect(blockersProjection(board)).toMatchObject([
        { reasonCode: "failed_or_interrupted_run" },
      ]);
    else expect(workersProjection(board, now)).toMatchObject([{ pickId: "pick", activeRunId: r2 }]);
  },
);

it.each([r2, r3])("F-2 assigns a shared thread current run %s to a single pick", (current) => {
  const worker = thread("worker", {
    runs: [run(r1, "failed"), run(current, "running", updatedAt)],
  });
  const first = claim("first", {
    taskId: "first",
    status: "running",
    workerThreadId: worker.threadId,
    runId: r1,
    createdAt: earlier,
  });
  const second = claim("second", {
    taskId: "second",
    status: "running",
    workerThreadId: worker.threadId,
    runId: r2,
  });
  const board = kanbanProjection({
    threads: [worker],
    linkedPrs: [],
    cutoff,
    board: { claims: [second, first], stale: [] },
  });
  expect(board.page("running").items).toMatchObject([{ pickId: "second", activeRunId: current }]);
  expect(blockersProjection(board)).toMatchObject([
    { id: "claim:env:owner:first:first", reasonCode: "failed_or_interrupted_run" },
  ]);
  expect(workersProjection(board, now)).toMatchObject([{ pickId: "second", activeRunId: current }]);
});

it.each([
  [null, "running", "pending"],
  [r3, "running", "pending"],
  [r3, "done", "completed"],
] as const)("places a pick with no usable run %s and status %s in %s", (runId, status, column) => {
  const worker = thread("worker", { runs: [run(r2, "completed")] });
  const missing = claim("missing", { status, workerThreadId: worker.threadId, runId });
  const done = claim("done", { workerThreadId: worker.threadId, runId: r2 });
  const board = kanbanProjection({
    threads: [worker],
    linkedPrs: [],
    cutoff,
    board: { claims: [missing, done], stale: [] },
  });
  expect(board.page(column).items).toContainEqual(
    expect.objectContaining({
      pickId: "missing",
      ...(column === "pending" && { pendingReason: "unknown_source_state" }),
    }),
  );
  expect(board.page("running").totalCount).toBe(0);
});

it.each([
  ["done", "running", false, "running"],
  ["released", "waiting", false, "running"],
  ["done", "failed", true, "blocked"],
  ["released", "completed", true, "blocked"],
  ["done", "completed", false, null],
  ["released", "failed", false, null],
  ["done", null, false, "running"],
  ["done", "running", false, null, true],
] as const)(
  "retains a superseded %s pick with run %s and blocker %s only while needed",
  (status, runStatus, blocked, column, shared?: boolean) => {
    const worker = thread(
      "worker",
      runStatus === null ? { runlessStatus: "running" } : { runs: [run(r1, runStatus)] },
    );
    const old = claim("old", {
      status,
      workerThreadId: worker.threadId,
      runId: r1,
      createdAt: earlier,
    });
    const latest = claim("latest", { status: "claimed" });
    const board = kanbanProjection({
      threads: [worker],
      linkedPrs: [],
      cutoff,
      board: {
        claims: [
          old,
          latest,
          ...(shared
            ? [
                claim("current", {
                  taskId: "other",
                  workerThreadId: worker.threadId,
                  runId: r1,
                  status: "running",
                }),
              ]
            : []),
        ],
        stale: [],
      },
      decisions: new Map([
        [
          environmentId,
          {
            blockersByThread: new Map(
              blocked ? [[worker.threadId, "pending_decision_blocking" as const]] : [],
            ),
            relayCoverageComplete: true,
          },
        ],
      ]),
    });
    expect(
      board
        .page("running")
        .items.filter(({ pickId }) => pickId === "old")
        .map(({ pickId }) => pickId),
    ).toEqual(column === "running" ? ["old"] : []);
    expect(blockersProjection(board)).toMatchObject(
      column === "blocked"
        ? [{ id: "claim:env:owner:task:old", reasonCode: "pending_decision_blocking" }]
        : [],
    );
    expect(board.page("completed").totalCount).toBe(0);
  },
);

it.each([
  ["2026-12-16T00:00:00Z", updatedAt],
  [updatedAt, "2026-12-16T00:00:00Z"],
  ["2026-12-16T00:00:00Z", updatedAt, true],
] as const)(
  "ages a finished pick from the later of settlement %s and run update %s",
  (settledAt, runUpdatedAt, shared?: boolean) => {
    const worker = thread("worker", {
      runs: [{ ...run(r1, "completed"), updatedAt: runUpdatedAt }],
    });
    const board = kanbanProjection({
      threads: [worker],
      linkedPrs: [],
      cutoff,
      board: {
        claims: [
          claim("old", {
            workerThreadId: worker.threadId,
            updatedAt: settledAt,
            ...(shared && { runId: r1, createdAt: earlier }),
          }),
          ...(shared
            ? [
                claim("current", {
                  workerThreadId: worker.threadId,
                  taskId: "other",
                  runId: r1,
                  status: "running",
                }),
              ]
            : []),
        ],
        stale: [],
      },
    });
    expect(board.page("completed").items).toMatchObject(
      shared ? [] : [{ pickId: "old", updatedAt: settledAt }],
    );
  },
);

it("F-2 prefers a matching pick over a newer pick on the same thread", () => {
  const worker = thread("worker", { runs: [run(r1, "running"), run(r2, "queued", updatedAt)] });
  const first = claim("first", {
    status: "running",
    workerThreadId: worker.threadId,
    runId: r1,
    createdAt: earlier,
  });
  const second = claim("second", { status: "running", workerThreadId: worker.threadId, runId: r2 });
  const board = kanbanProjection({
    threads: [worker],
    linkedPrs: [],
    cutoff,
    board: { claims: [second, first], stale: [] },
  });
  expect(board.page("running").items).toMatchObject([{ pickId: "first", activeRunId: r1 }]);
  expect(board.page("pending").items).toMatchObject([
    { pickId: "second", pendingReason: "queued_run" },
  ]);
  expect(workersProjection(board, now)).toMatchObject([{ pickId: "first", activeRunId: r1 }]);
});

it.each(["running", "done"])(
  "F-3 keeps a failed running claim pending when its successor is %s",
  (status) => {
    const worker = thread("worker", { runs: [run(r1, "failed")] });
    const first = claim("first", {
      status: "running",
      workerThreadId: worker.threadId,
      runId: r1,
      createdAt: earlier,
    });
    const second = claim("second", { status });
    const board = kanbanProjection({
      threads: [worker],
      linkedPrs: [],
      cutoff,
      board: { claims: [second, first], stale: [] },
    });
    expect(board.page("pending").items).toMatchObject([
      { pickId: "first", pendingReason: "active_claim_awaiting_board_reconciliation" },
    ]);
    expect(board.page(status === "running" ? "running" : "completed").items).toMatchObject([
      { pickId: "second" },
    ]);
    expect(blockersProjection(board)).toEqual([]);
  },
);

it.each([
  [null],
  [
    [
      {
        ...link("worker", 10, "open"),
        link: { ...link("worker", 10, "open").link, snapshot: null },
      },
    ],
  ],
] as const)("F-5 counts aged finished work with incomplete PR evidence (%j)", (linkedPrs) => {
  for (const claimed of [true, false]) {
    const first = thread("worker", { updatedAt: earlier, runs: [run(r1, "completed")] });
    const input = {
      linkedPrs,
      cutoff,
      board: claimed
        ? {
            claims: [claim("done", { workerThreadId: first.threadId, updatedAt: earlier })],
            stale: [],
          }
        : null,
    };
    const old = kanbanProjection({ ...input, threads: [first] });
    expect(old.page("pending").totalCount).toBe(0);
    expect(old.droppedUnresolvedWorkItems).toBe(1);
    const recent = kanbanProjection({
      ...input,
      threads: [{ ...first, updatedAt }],
      board: input.board && {
        claims: input.board.claims.map((entry) => ({ ...entry, updatedAt })),
        stale: [],
      },
    });
    expect(recent.page("pending").items).toMatchObject([{ pendingReason: "unknown_source_state" }]);
    const active = kanbanProjection({
      ...input,
      threads: [{ ...first, runs: [run(r1, "running")] }],
    });
    expect(active.page("running").totalCount).toBe(1);
    const open = kanbanProjection({
      ...input,
      threads: [first],
      linkedPrs: [link("worker", 11, "open")],
    });
    expect(open.page("pending").totalCount).toBe(1);
  }
});

it("F-6 respects pick chronology even when claims arrive newest first", () => {
  const board = kanbanProjection({
    threads: [],
    linkedPrs: [],
    cutoff,
    board: {
      stale: [],
      claims: [
        claim("active", { status: "running", createdAt: "2026-12-18T00:00:00Z" }),
        claim("later"),
        claim("earlier", { createdAt: earlier }),
      ],
    },
  });
  expect(board.page("completed").items).toMatchObject([{ pickId: "later" }]);
});

it("F-6 excludes deleted claims, archived active work and dismissed links", () => {
  const deleted = thread("deleted", { deletedAt: updatedAt, runs: [run(r1, "running")] });
  const archive = thread("archive", { archivedAt: updatedAt, runs: [run(r1, "running")] });
  const dismissed = link("dismissed", 10, "open");
  const board = kanbanProjection({
    threads: [deleted, archive, thread("dismissed")],
    cutoff,
    linkedPrs: [{ ...dismissed, link: { ...dismissed.link, source: "stack-dismissed" } }],
    board: {
      claims: [claim("deleted", { workerThreadId: deleted.threadId, status: "running" })],
      stale: [],
    },
  });
  expect(board.projects).toEqual([]);
  expect(workersProjection(board, now)).toEqual([]);
});

it("F-6 scopes matching thread, project and PR identities to their environments", () => {
  const other = EnvironmentId.make("other");
  const worker = thread("worker", { runs: [run(r1, "running")] });
  const board = kanbanProjection({
    threads: [worker, { ...worker, environmentId: other, runs: [run(r2, "completed")] }],
    cutoff,
    linkedPrs: [{ ...link("worker", 10, "open", "failing"), environmentId: other }],
    board: {
      claims: [claim("pick", { workerThreadId: worker.threadId, status: "running", pr: 10 })],
      stale: [],
    },
  });
  expect(board.page("running").items).toMatchObject([
    { environmentId, pickId: "pick", linkedPrCount: null },
  ]);
  expect(blockersProjection(board)).toMatchObject([
    { environmentId: other, id: "thread:other:owner:worker" },
  ]);
  expect(board.projects).toMatchObject([
    { environmentId, projectId: owningProjectId },
    { environmentId: other, projectId: owningProjectId },
  ]);
});

it("F-6 carries all claimed pending blockers beyond the default Kanban page", () => {
  const threads = Array.from({ length: 26 }, (_, index) =>
    thread(`worker-${index}`, { runs: [run(r1, "running")] }),
  );
  const decisions = new Map([
    [
      environmentId,
      {
        relayCoverageComplete: true,
        blockersByThread: new Map(
          threads.map((worker) => [worker.threadId, "pending_decision_blocking"] as const),
        ),
      },
    ],
  ]);
  const board = kanbanProjection({
    threads,
    linkedPrs: [],
    cutoff,
    decisions,
    board: {
      claims: threads.map((worker) =>
        claim(worker.threadId, { status: "running", workerThreadId: worker.threadId }),
      ),
      stale: [],
    },
  });
  expect(board.page("blocked").totalCount).toBe(26);
  expect(blockersProjection(board)).toHaveLength(26);
  expect(
    blockersProjection(board).every((row) => row.reasonCode === "pending_decision_blocking"),
  ).toBe(true);
});

it.each(["failed", "interrupted", "rolled_back"] as const)(
  "ages an unclaimed settled thread with a %s run while preserving blockers",
  (status) => {
    const worker = thread("worker", { runs: [run(r1, status)] });
    const settled = { ...worker, settledAt: updatedAt };
    const project = (value: Thread, options: Partial<Input> = {}) =>
      kanbanProjection({ threads: [value], linkedPrs: [], board: null, cutoff, ...options });

    expect(project(settled).page("completed").items).toMatchObject([{ updatedAt }]);
    expect(project({ ...settled, settledAt: earlier }).page("completed").totalCount).toBe(0);
    expect(blockersProjection(project(worker))).toMatchObject([
      { reasonCode: "failed_or_interrupted_run" },
    ]);
    expect(
      blockersProjection(project(settled, { linkedPrs: [link("worker", 1, "open", "failing")] })),
    ).toMatchObject([{ reasonCode: "linked_pr_checks_failed" }]);
    expect(
      blockersProjection(
        project(settled, {
          board: {
            claims: [
              claim("active", { workerThreadId: worker.threadId, status: "running", runId: r1 }),
            ],
            stale: [],
          },
        }),
      ),
    ).toMatchObject([{ reasonCode: "failed_or_interrupted_run" }]);
    expect(
      blockersProjection(
        project(settled, {
          decisions: new Map([
            [
              environmentId,
              {
                blockersByThread: new Map([[worker.threadId, "pending_decision_blocking"]]),
                relayCoverageComplete: true,
              },
            ],
          ]),
        }),
      ),
    ).toMatchObject([{ reasonCode: "pending_decision_blocking" }]);
  },
);

it("keeps settled failures visible when a decision is pending or settlement has no time", () => {
  const worker = thread("worker", { runs: [run(r1, "failed")], settled: true });
  const build = (value: Thread, decisions?: Input["decisions"]) =>
    kanbanProjection({
      threads: [value],
      linkedPrs: [],
      board: null,
      cutoff,
      ...(decisions && { decisions }),
    });
  expect(build(worker).page("pending").items).toMatchObject([
    { pendingReason: "unknown_source_state", updatedAt },
  ]);
  const settled = { ...worker, settledAt: earlier };
  const pending = {
    environmentId,
    threadId: worker.threadId,
    projectId,
    requestId: "choice",
    kind: "user_input",
    status: "pending",
    runId: r1,
    createdAt: updatedAt,
    blocking: false,
    destination: { kind: "thread", environmentId, threadId: worker.threadId },
  } as const;
  const evidence = { relayCoverageComplete: true, blockersByThread: new Map() };
  expect(
    build(settled, new Map([[environmentId, { ...evidence, pending: [pending] }]])).page("blocked")
      .items,
  ).toMatchObject([{ blockerCode: "failed_or_interrupted_run", updatedAt }]);
  expect(
    build(
      settled,
      new Map([
        [
          environmentId,
          {
            ...evidence,
            blockersByThread: new Map([[worker.threadId, "pending_decision_blocking"]]),
          },
        ],
      ]),
    ).page("blocked").items,
  ).toMatchObject([{ blockerCode: "pending_decision_blocking", updatedAt }]);
});
