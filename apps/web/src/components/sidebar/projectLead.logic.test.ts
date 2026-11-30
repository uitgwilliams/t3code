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
    expect(leadMemberOutcome(completed)).toBe("reported");
    expect(leadMemberBlocker({ ...completed, hasPendingApprovals: true }, false)).toBe("question");
    expect(leadMemberBlocker({ ...completed, pullRequests: [pullRequest("open")] }, false)).toBe(
      "pull-request",
    );
    expect(leadMemberBlocker(completed, true)).toBe("schedule");
    expect(leadMemberBlocker(completed, false)).toBeNull();
    expect(leadMemberBlocker({ ...completed, settledOverride: "settled" }, true)).toBeNull();
    const question = { ...unmanaged, hasPendingUserInput: true };
    expect(compareLeadMembers(question, completed, () => true)).toBeLessThan(0);
  });
});

it("prefixes only a submission holding the current explicit unlock", () => {
  const key = "test-worker";
  setProjectLeadUnlocked(key, true);
  const unlocked = useProjectLeadUnlocks.getState().get(key);
  expect(directMessageForSubmission("hello", key, undefined)).toBe("hello");
  expect(directMessageForSubmission("hello", key, unlocked)).toBe("!direct hello");
  expect(prefixDirectMessage("!direct hello")).toBe("!direct hello");
  setProjectLeadUnlocked(key, false);
  expect(directMessageForSubmission("hello", key, unlocked)).toBe("hello");
  setProjectLeadUnlocked(key, true);
  expect(directMessageForSubmission("hello", key, unlocked)).toBe("hello");
  setProjectLeadUnlocked(key, false);
});

it("shortens only the exact worker prefix for the current lead", () => {
  expect(displayWorkerTitle("  Router PM  ", "Router · Update docs")).toBe("Update docs");
  expect(displayWorkerTitle("Router lead", "Router · Update docs")).toBe("Router · Update docs");
  expect(displayWorkerTitle("Console PM", "Router · Update docs")).toBe("Router · Update docs");
  expect(displayWorkerTitle("Router PM", "Router · ")).toBe("Router · ");
  expect(displayWorkerTitle("Router PM", "Router· Update docs")).toBe("Router· Update docs");
});
