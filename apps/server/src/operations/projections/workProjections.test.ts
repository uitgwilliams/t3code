import { EnvironmentId, ProjectId, ProviderDriverKind, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { blockersProjection } from "./blockersProjection.ts";
import { kanbanProjection } from "./kanbanProjection.ts";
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
  const board = kanbanProjection({
    threads: [
      thread("w1"),
      thread("w2"),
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
      pendingReason: "idle_open_pr_unreviewed",
      prRef: { checksState: null },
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
  expect(board.droppedUnresolvedClaims).toBe(1);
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
  const drift = claim("p3", { taskId: "drift", status: "needs-input" });
  const input = { threads: [running, native, failed], linkedPrs: [], cutoff };
  const board = kanbanProjection({
    ...input,
    board: { claims: [old, active, drift], stale: [old] },
  });
  expect(board.page("running").totalCount).toBe(2);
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
  const settled = kanbanProjection({
    ...input,
    board: { claims: [{ ...old, status: "released" }, active], stale: [] },
  });
  expect(settled.page("completed").totalCount).toBe(0);
  expect(blockersProjection(settled).map((row) => row.reasonCode)).toEqual([
    "failed_or_interrupted_run",
  ]);
});
