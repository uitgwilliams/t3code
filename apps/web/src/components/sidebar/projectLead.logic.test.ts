import { applyClaudePromptEffortPrefix } from "@t3tools/shared/model";
import { ProjectId, RunId, ThreadId, type ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  directMessageForSubmission,
  prefixDirectMessage,
  setProjectLeadUnlocked,
  useProjectLeadUnlocks,
} from "../../projectLeadStore";
import { makeThreadFixture } from "../../test-fixtures";
import {
  compareLeadMembers,
  displayWorkerTitle,
  leadMemberBlocker,
  leadMemberKind,
  leadMemberOutcome,
  leadWorkersWithOwnSection,
  resolveProjectLead,
  splitLeadMembers,
} from "./projectLead.logic";

const now = "2026-11-30T18:00:00.000Z";
const lead = makeThreadFixture({ id: ThreadId.make("lead") });
const worker = makeThreadFixture({
  id: ThreadId.make("worker"),
  delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
});
const unmanaged = makeThreadFixture();
const completed = {
  ...unmanaged,
  latestRun: {
    runId: RunId.make("completed"),
    status: "completed" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    assistantMessageId: null,
  },
};
const pullRequest = (state: "open" | "merged") =>
  ({ snapshot: { state } }) as ThreadPullRequestLink;

describe("project lead groups", () => {
  it("resolves only a live lead in its project and environment", () => {
    const project = {
      id: lead.projectId,
      environmentId: lead.environmentId,
      leadThreadId: lead.id,
    };
    expect(resolveProjectLead(project, [lead])).toBe(lead);
    expect(resolveProjectLead(project, [])).toBeUndefined();
    expect(resolveProjectLead(project, [{ ...lead, archivedAt: now }])).toBeUndefined();
    expect(resolveProjectLead(project, [{ ...lead, deletedAt: now }])).toBeUndefined();
    expect(
      resolveProjectLead(project, [{ ...lead, projectId: ProjectId.make("other") }]),
    ).toBeUndefined();
  });

  it("nests the lead's workers and listed peers while honoring triage", () => {
    expect(leadMemberKind(lead, worker, now)).toBe("worker");
    expect(leadMemberKind(lead, unmanaged, now)).toBe("unmanaged");
    expect(leadMemberKind(lead, { ...worker, pinnedAt: now }, now)).toBeNull();
    const pinned = { ...worker, pinnedAt: now };
    const project = {
      id: lead.projectId,
      environmentId: lead.environmentId,
      leadThreadId: lead.id,
    };
    expect([...leadWorkersWithOwnSection([project], [lead, pinned], now)]).toEqual([
      `${pinned.environmentId}:${pinned.id}`,
    ]);
    expect(leadWorkersWithOwnSection([], [lead, pinned], now).size).toBe(0);
    expect(
      leadMemberKind(
        lead,
        { ...worker, snoozedAt: now, snoozedUntil: "2026-12-01T18:00:00.000Z" },
        now,
      ),
    ).toBeNull();
    expect(
      leadMemberKind(
        lead,
        {
          ...worker,
          delegatedFrom: {
            environmentId: lead.environmentId,
            threadId: worker.id,
            title: worker.title,
          },
        },
        now,
      ),
    ).toBeNull();
    const settled = { ...worker, settledOverride: "settled" as const, settledAt: now };
    expect(leadMemberKind(lead, settled, now)).toBe("worker");
    expect(splitLeadMembers([unmanaged, settled])).toEqual({
      active: [unmanaged],
      done: [settled],
    });
  });

  it("derives done outcomes and blockers from existing thread state", () => {
    expect(leadMemberOutcome({ ...completed, pullRequests: [pullRequest("merged")] })).toBe(
      "merged",
    );
    expect(
      leadMemberOutcome({ ...completed, latestRun: { ...completed.latestRun, status: "failed" } }),
    ).toBe("failed");
    expect(leadMemberOutcome({ ...worker, latestRun: completed.latestRun })).toBe("reported");
    expect(leadMemberBlocker({ ...completed, hasPendingApprovals: true }, false)).toBe("question");
    expect(leadMemberBlocker({ ...completed, pullRequests: [pullRequest("open")] }, false)).toBe(
      "pull-request",
    );
    expect(leadMemberBlocker(completed, true)).toBe("schedule");
    expect(leadMemberBlocker(completed, false)).toBeNull();
    expect(leadMemberBlocker({ ...completed, settledOverride: "settled" }, true)).toBeNull();
    const question = { ...unmanaged, hasPendingUserInput: true };
    expect(compareLeadMembers(question, completed)).toBeLessThan(0);
  });
});

it.each([
  ["hello", "!direct hello"],
  ["!directive", "!direct !directive"],
  ["!direct", "!direct"],
  ["!direct hello", "!direct hello"],
])("prefixes %s only when it lacks the direct token", (text, expected) => {
  expect(prefixDirectMessage(text)).toBe(expected);
});

it.each([
  ["valid", "hello", "!direct hello"],
  ["captured before lock", "hello", "hello"],
  ["captured before re-unlock", "hello", "hello"],
  ["missing", "hello", "hello"],
  ["other thread", "hello", "hello"],
  ["valid", "!directive", "!direct !directive"],
  ["valid", "!direct hello", "!direct hello"],
  ["valid", "/cost", "/cost"],
  ["valid", "/model sonnet", "/model sonnet"],
  ["valid", applyClaudePromptEffortPrefix("/cost", "ultrathink"), "/cost"],
  ["valid", "!direct /cost", "!direct /cost"],
  ["valid", applyClaudePromptEffortPrefix("!direct /cost", "ultrathink"), "!direct /cost"],
  [
    "valid",
    applyClaudePromptEffortPrefix("!direct hello", "ultrathink"),
    "!direct Ultrathink:\nhello",
  ],
  ["valid", applyClaudePromptEffortPrefix("hello", "ultrathink"), "!direct Ultrathink:\nhello"],
] as const)("handles a %s submission for %s", (state, text, expected) => {
  const key = "test-worker";
  setProjectLeadUnlocked(key, true);
  const unlocked = useProjectLeadUnlocks.getState().get(key);
  try {
    if (state !== "valid" && state !== "other thread") {
      setProjectLeadUnlocked(key, false);
    }
    if (state === "captured before re-unlock") setProjectLeadUnlocked(key, true);
    expect(
      directMessageForSubmission(
        text,
        state === "other thread" ? "other-worker" : key,
        state === "missing" ? useProjectLeadUnlocks.getState().get(key) : unlocked,
      ),
    ).toBe(expected);
  } finally {
    setProjectLeadUnlocked(key, false);
  }
});

it("shortens only the exact worker prefix for the current lead", () => {
  expect(displayWorkerTitle("  Router PM  ", "Router · Update docs")).toBe("Update docs");
  expect(displayWorkerTitle("Router lead", "Router · Update docs")).toBe("Router · Update docs");
  expect(displayWorkerTitle("Console PM", "Router · Update docs")).toBe("Router · Update docs");
  expect(displayWorkerTitle("Router PM", "Router · ")).toBe("Router · ");
  expect(displayWorkerTitle("Router PM", "Router· Update docs")).toBe("Router· Update docs");
});
