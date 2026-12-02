import {
  directMessageForSubmission,
  getProjectLeadUnlockToken,
  prefixDirectMessage,
  setProjectLeadUnlocked,
} from "@t3tools/client-runtime/state/threads";
import { applyClaudePromptEffortPrefix } from "@t3tools/shared/model";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeThreadFixture } from "../../test-fixtures";
import {
  LEAD_MEMBER_PREVIEW_COUNT,
  compareLeadMembers,
  countLeadMemberStates,
  displayWorkerTitle,
  leadMemberKind,
  leadWorkersWithOwnSection,
  planSidebarLeadGroups,
  projectLeadThreadKey,
  resolveProjectLead,
  visibleLeadMembers,
} from "./projectLead.logic";

const now = "2026-11-30T18:00:00.000Z";
const lead = makeThreadFixture({ id: ThreadId.make("lead"), title: "Server PM" });
const worker = makeThreadFixture({
  id: ThreadId.make("worker"),
  delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
});
const localSubagentWorker = makeThreadFixture({
  id: ThreadId.make("local-subagent-worker"),
  createdBy: "agent",
  lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
});
const schedulesHolder = makeThreadFixture({
  id: ThreadId.make("schedules-holder"),
  title: "Server schedules",
  createdBy: "agent",
});
const unrelatedAgentThread = makeThreadFixture({
  id: ThreadId.make("agent-other"),
  title: "Standalone agent thread",
  createdBy: "agent",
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

  it("nests only the lead's delegated workers while keeping non-workers as peers", () => {
    expect(leadMemberKind(lead, worker, now)).toBe("worker");
    expect(leadMemberKind(lead, localSubagentWorker, now)).toBe("worker");
    expect(leadMemberKind(lead, unmanaged, now)).toBeNull();
    expect(leadMemberKind(lead, schedulesHolder, now)).toBeNull();
    expect(leadMemberKind(lead, unrelatedAgentThread, now)).toBeNull();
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
  });

  it("counts working, waiting, and done states across members", () => {
    const working = {
      ...worker,
      id: ThreadId.make("m-working"),
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: unmanaged.modelSelection.instanceId,
        providerName: "Claude",
        lastError: null,
        updatedAt: now,
      },
    };
    const preparing = {
      ...worker,
      id: ThreadId.make("m-preparing"),
      runtime: { ...working.runtime, status: "preparing" as const },
    };
    const waitingInput = {
      ...worker,
      id: ThreadId.make("m-input"),
      hasPendingUserInput: true,
    };
    const waitingIdle = {
      ...worker,
      id: ThreadId.make("m-idle"),
      runtime: { ...working.runtime, status: "idle" as const },
    };
    const settled = {
      ...worker,
      id: ThreadId.make("m-settled"),
      settledOverride: "settled" as const,
      settledAt: now,
    };
    expect(
      countLeadMemberStates([working, preparing, waitingInput, waitingIdle, settled, completed]),
    ).toEqual({
      working: 2,
      waiting: 2,
      done: 2,
    });
  });

  it("sorts working before waiting before active before settled, then latest first", () => {
    const working = {
      ...worker,
      id: ThreadId.make("sort-working"),
      updatedAt: "2026-11-30T10:00:00.000Z",
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: unmanaged.modelSelection.instanceId,
        providerName: "Claude",
        lastError: null,
        updatedAt: "2026-11-30T10:00:00.000Z",
      },
    };
    const waiting = {
      ...unmanaged,
      id: ThreadId.make("sort-waiting"),
      hasPendingUserInput: true,
      updatedAt: "2026-11-30T19:00:00.000Z",
    };
    const readyNewer = {
      ...completed,
      id: ThreadId.make("sort-ready-new"),
      updatedAt: "2026-11-30T20:00:00.000Z",
    };
    const readyOlder = {
      ...completed,
      id: ThreadId.make("sort-ready-old"),
      updatedAt: "2026-11-30T18:00:00.000Z",
    };
    const settled = {
      ...completed,
      id: ThreadId.make("sort-settled"),
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T21:00:00.000Z",
    };
    expect(
      [readyOlder, settled, waiting, readyNewer, working]
        .toSorted(compareLeadMembers)
        .map((thread) => thread.id),
    ).toEqual([working.id, waiting.id, readyNewer.id, readyOlder.id, settled.id]);
  });

  it("retains the active thread when collapsed or capped and reveals hidden members on showAll", () => {
    const members = Array.from({ length: LEAD_MEMBER_PREVIEW_COUNT + 2 }, (_, index) =>
      makeThreadFixture({
        id: ThreadId.make(`member-${index}`),
        updatedAt: `2026-11-30T1${9 - index}:00:00.000Z`,
      }),
    );
    const tailKey = projectLeadThreadKey(members[LEAD_MEMBER_PREVIEW_COUNT + 1]!);

    const collapsed = visibleLeadMembers({ members, workers: members }, tailKey, false, false);
    expect(collapsed.visibleMembers.map((thread) => thread.id)).toEqual([
      members[LEAD_MEMBER_PREVIEW_COUNT + 1]!.id,
    ]);
    expect(collapsed.hiddenCount).toBe(0);
    expect(collapsed.canShowLess).toBe(false);

    const expanded = visibleLeadMembers({ members, workers: members }, tailKey, true, false);
    expect(expanded.visibleMembers).toHaveLength(LEAD_MEMBER_PREVIEW_COUNT + 1);
    expect(expanded.visibleMembers.at(-1)?.id).toBe(members[LEAD_MEMBER_PREVIEW_COUNT + 1]!.id);
    expect(expanded.hiddenCount).toBe(1);
    expect(expanded.canShowLess).toBe(false);

    const expandedAll = visibleLeadMembers({ members, workers: members }, tailKey, true, true);
    expect(expandedAll.visibleMembers).toHaveLength(members.length);
    expect(expandedAll.hiddenCount).toBe(0);
    expect(expandedAll.canShowLess).toBe(true);
  });

  it("keeps non-workers out of PM groups and counts only delegated workers", () => {
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: unmanaged.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: now,
    };
    const runningUnmanaged = { ...unmanaged, id: ThreadId.make("running-unmanaged"), runtime };
    const runningHolder = { ...schedulesHolder, id: ThreadId.make("running-holder"), runtime };
    const runningAgentOther = {
      ...unrelatedAgentThread,
      id: ThreadId.make("running-agent-other"),
      runtime,
    };
    const runningWorker = { ...worker, id: ThreadId.make("running-worker"), runtime };
    const project = {
      id: lead.projectId,
      environmentId: lead.environmentId,
      title: "t3code",
      workspaceRoot: "/tmp/t3code",
      defaultModelSelection: lead.modelSelection,
      scripts: [],
      createdAt: now,
      updatedAt: now,
      leadThreadId: lead.id,
    };
    const plan = (threads: readonly (typeof lead)[]) =>
      planSidebarLeadGroups({
        configuredProjects: [project],
        threads: [lead, ...threads],
        renderedThreads: [lead],
        now,
        folderMode: true,
      }).byLead.get(projectLeadThreadKey(lead))!;
    const nonWorkersOnly = plan([runningUnmanaged, runningHolder, runningAgentOther]);
    expect(nonWorkersOnly.members).toEqual([]);
    expect(visibleLeadMembers(nonWorkersOnly, null, false, false).counts).toEqual({
      working: 0,
      waiting: 0,
      done: 0,
    });
    const mixed = plan([runningUnmanaged, runningHolder, runningAgentOther, runningWorker]);
    expect(mixed.members.map((thread) => thread.id)).toEqual([runningWorker.id]);
    expect(visibleLeadMembers(mixed, null, true, false).counts.working).toBe(1);
  });

  it("does not sort members of a collapsed group", () => {
    const members = Array.from({ length: 3 }, (_, index) =>
      makeThreadFixture({ id: ThreadId.make(`collapsed-${index}`) }),
    );
    const toSorted = vi.spyOn(members, "toSorted");
    const collapsed = visibleLeadMembers(
      { members, workers: members },
      projectLeadThreadKey(members[2]!),
      false,
      false,
    );
    expect(toSorted).not.toHaveBeenCalled();
    expect(collapsed.visibleMembers).toEqual([members[2]]);
  });

  it("plans PM groups with only non-pinned non-snoozed workers and reports missing leads", () => {
    const project = {
      id: lead.projectId,
      environmentId: lead.environmentId,
      title: "t3code",
      workspaceRoot: "/tmp/t3code",
      defaultModelSelection: lead.modelSelection,
      scripts: [],
      createdAt: now,
      updatedAt: now,
      leadThreadId: lead.id,
    };
    const pinnedWorker = { ...worker, id: ThreadId.make("pinned-worker"), pinnedAt: now };
    const snoozedWorker = {
      ...worker,
      id: ThreadId.make("snoozed-worker"),
      snoozedAt: now,
      snoozedUntil: "2026-12-01T18:00:00.000Z",
    };
    const settledWorker = {
      ...worker,
      id: ThreadId.make("settled-worker"),
      settledOverride: "settled" as const,
      settledAt: now,
    };
    const planned = planSidebarLeadGroups({
      configuredProjects: [project],
      threads: [
        lead,
        worker,
        localSubagentWorker,
        unmanaged,
        schedulesHolder,
        unrelatedAgentThread,
        pinnedWorker,
        snoozedWorker,
        settledWorker,
      ],
      renderedThreads: [lead],
      now,
      folderMode: true,
    });
    const group = planned.byLead.get(projectLeadThreadKey(lead));
    expect(group?.members.map((thread) => thread.id)).toEqual([
      worker.id,
      localSubagentWorker.id,
      settledWorker.id,
    ]);
    expect(planned.memberKeys).toEqual(
      new Set([
        projectLeadThreadKey(worker),
        projectLeadThreadKey(localSubagentWorker),
        projectLeadThreadKey(settledWorker),
      ]),
    );
    const stale = planSidebarLeadGroups({
      configuredProjects: [project],
      threads: [unmanaged],
      renderedThreads: [unmanaged],
      now,
      folderMode: false,
    });
    expect(stale.staleProjects.has(`${project.environmentId}:${project.id}`)).toBe(true);
    expect(stale.warnings.has(projectLeadThreadKey(unmanaged))).toBe(true);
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
  const unlocked = getProjectLeadUnlockToken(key);
  try {
    if (state !== "valid" && state !== "other thread") {
      setProjectLeadUnlocked(key, false);
    }
    if (state === "captured before re-unlock") setProjectLeadUnlocked(key, true);
    expect(
      directMessageForSubmission(
        text,
        state === "other thread" ? "other-worker" : key,
        state === "missing" ? getProjectLeadUnlockToken(key) : unlocked,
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
