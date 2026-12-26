import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { bucketWorkItems } from "./workItemBucketing.ts";

type WorkItem = Parameters<typeof bucketWorkItems>[0][number];
type Pr = NonNullable<WorkItem["linkedPrs"]>[number];

const cutoff = Date.parse("2026-12-18T00:00:00.000Z");
const updatedAt = "2026-12-19T00:00:00.000Z";

function item(cardKey: string, evidence: Partial<Omit<WorkItem, "card">> = {}): WorkItem {
  return {
    card: {
      cardKey,
      environmentId: EnvironmentId.make("env"),
      projectId: ProjectId.make("project"),
      title: cardKey,
      source: "t3_projections",
      updatedAt,
    },
    runStatus: null,
    claimStatus: null,
    linkedPrs: [],
    ...evidence,
  };
}

function pr(number: number, evidence: Partial<Pr> = {}): Pr {
  return {
    host: "github.com",
    repository: "owner/repo",
    number,
    url: `https://github.com/owner/repo/pull/${number}`,
    lastObservedHeadSha: null,
    headObservedAt: null,
    headVerification: "unknown",
    state: "open",
    isDraft: false,
    reviewDecision: null,
    checksState: null,
    syncedAt: null,
    ...evidence,
  };
}

describe("bucketWorkItems", () => {
  it.each(["completed", "cancelled"] as const)(
    "keeps a running claim Pending after its run is %s until board settlement",
    (runStatus) => {
      const awaiting = item("claim", { claimStatus: "running", runStatus });
      const active = bucketWorkItems([awaiting], cutoff);
      expect(active.page("pending").items).toMatchObject([
        { cardKey: "claim", pendingReason: "active_claim_awaiting_board_reconciliation" },
      ]);
      expect(active.page("completed").totalCount).toBe(0);

      for (const claimStatus of ["done", "released"]) {
        const settled = bucketWorkItems([{ ...awaiting, claimStatus }], cutoff);
        expect(settled.page("pending").totalCount).toBe(0);
        expect(settled.page("completed").items).toMatchObject([{ cardKey: "claim" }]);
      }
    },
  );

  it("partitions every eligible key once across pages and matches project progress", () => {
    const columns = ["pending", "running", "reviewing", "blocked", "completed"] as const;
    const eligible = [
      item("queued-a", { runStatus: "queued" }),
      item("queued-b", { runStatus: "queued" }),
      item("queued-c", { runStatus: "queued" }),
      item("running", { runStatus: "running" }),
      item("review", {
        claimStatus: "done",
        runStatus: "failed",
        linkedPrs: [pr(1, { reviewDecision: "review-required" })],
      }),
      item("blocked", { claimStatus: "claimed", staleClaim: "stale_claim" }),
      item("completed", { runStatus: "completed" }),
    ];
    const olderDuplicate = item("queued-a", { runStatus: "completed" });
    const otherProject = ProjectId.make("other");
    const board = bucketWorkItems(
      [
        ...eligible.map((entry) =>
          entry.card.cardKey === "running"
            ? { ...entry, card: { ...entry.card, projectId: otherProject } }
            : entry,
        ),
        eligible[1]!,
        {
          ...olderDuplicate,
          card: { ...olderDuplicate.card, updatedAt: "2026-12-18T01:00:00.000Z" },
        },
        item("deleted", { deleted: true, runStatus: "running" }),
        item("archived", { archived: true, linkedPrs: [pr(3)] }),
        item("old", {
          claimStatus: "done",
          runStatus: "failed",
          settledAt: "2026-12-17T00:00:00.000Z",
        }),
        item("released", { claimStatus: "released", superseded: true }),
      ],
      cutoff,
    );
    const keys: string[] = [];
    let total = 0;
    for (const column of columns) {
      const first = board.page(column, 0, 2);
      const second = board.page(column, 2, 2);
      expect(first.nextOffset).toBe(column === "pending" ? 2 : null);
      expect(second.nextOffset).toBeNull();
      expect(second.totalCount).toBe(first.totalCount);
      keys.push(...[...first.items, ...second.items].map((card) => card.cardKey));
      total += first.totalCount;
      const progressKey = column === "completed" ? "doneInWindow" : column;
      expect(board.projects.reduce((sum, project) => sum + project.progress[progressKey], 0)).toBe(
        first.totalCount,
      );
    }
    expect(keys.toSorted()).toEqual(eligible.map((entry) => entry.card.cardKey).toSorted());
    expect(total).toBe(eligible.length);

    const empty = bucketWorkItems([], cutoff);
    expect(empty.projects).toEqual([]);
    for (const column of columns) {
      expect(empty.page(column)).toEqual({ items: [], totalCount: 0, nextOffset: null });
    }
  });

  it("keeps missing and unrecognized status evidence explicitly Pending", () => {
    const board = bucketWorkItems(
      [
        item("missing-run", { runStatus: undefined, claimStatus: "running" }),
        item("unknown-run", { runStatus: "future-status", claimStatus: "done" }),
        item("unknown-claim", { claimStatus: "future-status", runStatus: "completed" }),
        item("missing-prs", { linkedPrs: null, runStatus: "completed" }),
        item("unobserved-pr", { claimPrKey: null, claimStatus: "done" }),
        item("unknown-pr", { linkedPrs: [pr(1, { state: null })], runStatus: "completed" }),
      ],
      cutoff,
    );
    expect(board.page("pending").items).toEqual(
      Array.from({ length: 6 }, () =>
        expect.objectContaining({ pendingReason: "unknown_source_state" }),
      ),
    );
    expect(
      board.page("pending").items.find((card) => card.cardKey === "unobserved-pr"),
    ).toMatchObject({ linkedPrCount: null });
  });

  it("uses all open PRs as evidence and keeps distinct work items that share a PR", () => {
    const base = pr(184, { checksState: "failing" });
    const tip = pr(185, { checksState: "passing", reviewDecision: "approved" });
    const board = bucketWorkItems(
      [
        item("stack", { claimStatus: "done", runStatus: "failed", linkedPrs: [tip, base, tip] }),
        item("worker", { linkedPrs: [tip] }),
        item("draft", { linkedPrs: [pr(186, { isDraft: true, checksState: "failing" })] }),
        item("unknown-review", { claimStatus: "done", runStatus: "failed", linkedPrs: [pr(187)] }),
        item("fix", { runStatus: "starting", linkedPrs: [base] }),
      ],
      cutoff,
    );
    expect(board.page("blocked").items).toMatchObject([
      {
        cardKey: "stack",
        blockerCode: "linked_pr_checks_failed",
        prRef: base,
        linkedPrCount: 2,
        additionalPrNumbers: [185],
      },
    ]);
    expect(board.page("pending").items).toMatchObject([
      { cardKey: "draft", pendingReason: "draft_pr_idle" },
      { cardKey: "unknown-review", pendingReason: "idle_open_pr_unreviewed" },
      { cardKey: "worker", pendingReason: "idle_open_pr_approved" },
    ]);
    expect(board.page("running").items).toMatchObject([{ cardKey: "fix" }]);
  });

  it.each([
    ["preparing", null, "running"],
    ["starting", null, "running"],
    ["running", null, "running"],
    ["waiting", null, "running"],
    ["queued", null, "pending"],
    ["failed", null, "blocked"],
    ["failed", "running", "blocked"],
    ["failed", "done", "completed"],
    ["failed", "released", "completed"],
    ["interrupted", null, "blocked"],
    ["interrupted", "running", "blocked"],
    ["interrupted", "done", "completed"],
    ["interrupted", "released", "completed"],
    ["rolled_back", null, "blocked"],
    ["rolled_back", "running", "blocked"],
    ["rolled_back", "done", "completed"],
    ["rolled_back", "released", "completed"],
    ["cancelled", null, "completed"],
    ["completed", null, "completed"],
  ] as const)("classifies a %s run with claim %s in %s", (runStatus, claimStatus, column) => {
    const board = bucketWorkItems([item("run", { runStatus, claimStatus })], cutoff);
    expect(board.page(column).totalCount).toBe(1);
  });

  it.each([
    ["F-1 queued claim", "queued", "running", [], {}, "pending", { pendingReason: "queued_run" }],
    [
      "changes requested",
      null,
      null,
      [pr(1, { reviewDecision: "changes-requested" })],
      {},
      "blocked",
      { blockerCode: "linked_pr_checks_failed" },
    ],
    [
      "review requested during execution",
      "running",
      null,
      [pr(1, { reviewDecision: "review-required" })],
      {},
      "running",
      {},
    ],
    [
      "draft in review",
      null,
      null,
      [pr(1, { isDraft: true, reviewDecision: "review-required" })],
      {},
      "pending",
      { pendingReason: "draft_pr_idle" },
    ],
    ["running unbound claim", null, "running", [], {}, "running", {}],
    ["claimed work", null, "claimed", [], {}, "pending", { pendingReason: "claimed_not_started" }],
    [
      "all PRs merged",
      null,
      null,
      [pr(1, { state: "merged" }), pr(2, { state: "merged" })],
      {},
      "completed",
      {},
    ],
    [
      "unreadable settle time",
      "completed",
      null,
      [],
      { settledAt: "unreadable" },
      "pending",
      { pendingReason: "unknown_source_state" },
    ],
    [
      "unknown run with failing PR",
      undefined,
      "running",
      [pr(1, { checksState: "failing" })],
      {},
      "blocked",
      { blockerCode: "linked_pr_checks_failed" },
    ],
    [
      "unknown run with required review",
      undefined,
      "running",
      [pr(1, { reviewDecision: "review-required" })],
      {},
      "reviewing",
      {},
    ],
    [
      "unknown run without PR evidence",
      undefined,
      "running",
      [],
      {},
      "pending",
      { pendingReason: "unknown_source_state" },
    ],
    ["obsolete stale marker", null, "done", [], { staleClaim: "stale_claim" }, "completed", {}],
  ] as const)("%s", (_, runStatus, claimStatus, linkedPrs, evidence, column, placement) => {
    const board = bucketWorkItems(
      [item("evidence", { runStatus, claimStatus, linkedPrs, ...evidence })],
      cutoff,
    );
    expect(board.page(column).items).toMatchObject([{ cardKey: "evidence", column, ...placement }]);
  });

  it("counts terminal claims with unresolved PRs that age out", () => {
    const evidence = { claimPrKey: null, claimStatus: "done" };
    const old = { ...evidence, settledAt: "2026-12-17T00:00:00.000Z" };
    const board = bucketWorkItems(
      [
        item("old", old),
        item("old-active", { ...old, claimStatus: "running", runStatus: "completed" }),
        item("old-known-open", { ...old, linkedPrs: [pr(12, { state: "open", isDraft: null })] }),
        item("old-failed", { ...old, runStatus: "failed" }),
        item("recent", { ...evidence, claimStatus: "released" }),
      ],
      cutoff,
    );
    expect(board.page("pending").items).toMatchObject([
      { cardKey: "old-active", pendingReason: "unknown_source_state" },
      { cardKey: "old-known-open", pendingReason: "unknown_source_state" },
      { cardKey: "recent", pendingReason: "unknown_source_state" },
    ]);
    expect(board.droppedUnresolvedWorkItems).toBe(2);
  });

  it("applies blocking evidence before run activity and allows settled archived work at the cutoff", () => {
    const board = bucketWorkItems(
      [
        item("waiting", { runStatus: "waiting", pendingBlocker: "pending_decision_blocking" }),
        item("drift", { runStatus: "running", claimStatus: "needs-input" }),
        item("live-card", {
          runStatus: "failed",
          claimStatus: "done",
          pendingBlocker: "pending_decision_blocking",
        }),
        item("archive", {
          runStatus: "completed",
          archived: true,
          settledAt: "2026-12-18T00:00:00.000Z",
        }),
      ],
      cutoff,
    );
    expect(board.page("blocked").items).toMatchObject([
      { cardKey: "drift", blockerCode: "lead_sync_drift" },
      { cardKey: "live-card", blockerCode: "pending_decision_blocking" },
      { cardKey: "waiting", blockerCode: "pending_decision_blocking" },
    ]);
    expect(board.page("completed").items).toMatchObject([{ cardKey: "archive" }]);
  });

  it("keeps a stale parallel pick visible until it is retired", () => {
    const stale = item("old-pick", {
      claimStatus: "claimed",
      staleClaim: "stale_claim_parallel_unreleased",
    });
    const successor = item("new-pick", { claimStatus: "running", runStatus: "running" });
    const before = bucketWorkItems([stale, successor], cutoff);
    expect(before.page("blocked").items).toMatchObject([
      { cardKey: "old-pick", blockerCode: "stale_claim_parallel_unreleased" },
    ]);
    const after = bucketWorkItems(
      [{ ...stale, claimStatus: "released", superseded: true }, successor],
      cutoff,
    );
    expect(after.page("blocked").totalCount).toBe(0);
    expect(after.page("completed").totalCount).toBe(0);
    expect(after.page("running").items).toMatchObject([{ cardKey: "new-pick" }]);
  });
});
