import {
  needsSubagentFamily,
  planThreadSubagents,
  sidebarSubagentOptions,
  subagentExpansionKey,
} from "./threadSubagents.logic";
import {
  directMessageForSubmission,
  getProjectLeadUnlockToken,
  prefixDirectMessage,
  setProjectLeadUnlocked,
} from "@t3tools/client-runtime/state/threads";
import { applyClaudePromptEffortPrefix } from "@t3tools/shared/model";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadFixture } from "../../test-fixtures";
import {
  LEAD_IN_PROCESS_RETENTION_MS,
  LEAD_HUB_PREVIEW_COUNT,
  compareLeadMembers,
  displayProjectLeadTitle,
  displayWorkerTitle,
  hasUnsettledSubagentNodes,
  isInProcessSubagent,
  leadMemberKind,
  leadWorkersWithOwnSection,
  planSidebarLeadGroups,
  projectLeadThreadKey,
  resolveProjectLead,
  shouldRetainSubagent,
  visibleLeadHub,
} from "./projectLead.logic";

const now = "2026-11-30T18:00:00.000Z";
const nowMs = Date.parse(now);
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
const inProcessSubagent = (() => {
  const base = makeThreadFixture({
    id: ThreadId.make("in-process-subagent"),
    title: "Explore: find LeadIcon usages",
    createdBy: "agent",
    lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
    updatedAt: "2026-11-30T17:57:00.000Z",
    runtime: null,
    latestRun: {
      runId: RunId.make("in-process-run"),
      status: "completed" as const,
      requestedAt: "2026-11-30T17:56:00.000Z",
      startedAt: "2026-11-30T17:56:00.000Z",
      completedAt: "2026-11-30T17:57:00.000Z",
      assistantMessageId: null,
    },
  });
  return {
    ...base,
    runtime: null,
    source: { ...base.source, creationSource: "provider" as const },
  };
})();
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

const makeProject = () => ({
  id: lead.projectId,
  environmentId: lead.environmentId,
  title: "t3code",
  workspaceRoot: "/tmp/t3code",
  defaultModelSelection: lead.modelSelection,
  scripts: [],
  createdAt: now,
  updatedAt: now,
  leadThreadId: lead.id,
});

describe("project lead hub groups", () => {
  it("claims Desk workers and project threads without listing them under Desk", () => {
    const nestedWorker = makeThreadFixture({
      id: ThreadId.make("nested-desk-worker"),
      delegatedFrom: {
        environmentId: worker.environmentId,
        threadId: worker.id,
        title: worker.title,
      },
    });
    const projectThread = makeThreadFixture({ id: ThreadId.make("desk-project-thread") });
    const threads = [lead, worker, nestedWorker, projectThread];
    const plan = planSidebarLeadGroups({
      configuredProjects: [{ ...makeProject(), workspaceRoot: "/work/uit-desk" }],
      threads,
      renderedThreads: threads,
      now,
      folderMode: true,
    });

    expect(plan.memberKeys).toEqual(
      new Set([worker, nestedWorker, projectThread].map(projectLeadThreadKey)),
    );
    const member = { ...makeProject(), id: ProjectId.make("member") };
    const memberThread = makeThreadFixture({
      id: ThreadId.make("member-thread"),
      projectId: member.id,
    });
    const legacy = planSidebarLeadGroups({
      configuredProjects: [member, { ...makeProject(), workspaceRoot: "/work/uit-desk" }],
      threads: [...threads, memberThread],
      renderedThreads: [...threads, memberThread],
      now,
      folderMode: true,
    });
    expect(legacy.memberKeys.has(projectLeadThreadKey(memberThread))).toBe(false);
    expect(plan.byLead.get(projectLeadThreadKey(lead))).toEqual({
      lead,
      subagents: [],
      projectThreads: [],
    });
  });

  it.each([
    { name: "live", threads: [lead], grouped: true },
    { name: "missing", threads: [], grouped: false },
    { name: "archived", threads: [{ ...lead, archivedAt: now }], grouped: false },
    { name: "deleted", threads: [{ ...lead, deletedAt: now }], grouped: false },
    {
      name: "in another environment",
      threads: [{ ...lead, environmentId: EnvironmentId.make("remote") }],
      grouped: false,
    },
  ])("groups member projects when the lead is $name", ({ threads, grouped }) => {
    const project = makeProject();
    const member = { ...project, id: ProjectId.make("member") };
    const projectThread = makeThreadFixture({ id: ThreadId.make("own-thread") });
    const memberThread = makeThreadFixture({
      id: ThreadId.make("member-thread"),
      projectId: member.id,
    });
    const allThreads = [...threads, projectThread, memberThread];
    const plan = planSidebarLeadGroups({
      configuredProjects: [member, project],
      threads: allThreads,
      renderedThreads: allThreads,
      now,
      folderMode: true,
    });

    expect(resolveProjectLead(member, threads)).toBe(grouped ? lead : undefined);
    expect([...plan.byLead.keys()]).toEqual(grouped ? [projectLeadThreadKey(lead)] : []);
    expect(
      plan.byLead.get(projectLeadThreadKey(lead))?.projectThreads.map(({ thread }) => thread),
    ).toEqual(grouped ? [projectThread, memberThread] : undefined);
    expect(plan.memberKeys).toEqual(
      new Set(grouped ? [projectThread, memberThread].map(projectLeadThreadKey) : []),
    );
  });

  it("strips trailing PM from lead display titles", () => {
    expect(displayProjectLeadTitle("G3 PM", "T3 Code fork")).toBe("G3");
    expect(displayProjectLeadTitle("Router pm", "uit-router")).toBe("Router");
    expect(displayProjectLeadTitle("Server Setup PM", "uit-gwserver-setup")).toBe("Server Setup");
    expect(displayProjectLeadTitle("PM", "T3 Code fork")).toBe("T3 Code fork");
    expect(displayProjectLeadTitle("Custom Lead", "T3 Code fork")).toBe("Custom Lead");
  });

  it("distinguishes delegated workers from in-process subagents and applies retention", () => {
    expect(isInProcessSubagent(inProcessSubagent)).toBe(true);
    expect(isInProcessSubagent(worker)).toBe(false);
    expect(isInProcessSubagent(localSubagentWorker)).toBe(false);

    // Finished in-process subagent stays within 5 minutes and drops after 5 minutes.
    expect(shouldRetainSubagent(inProcessSubagent, nowMs, LEAD_IN_PROCESS_RETENTION_MS)).toBe(true);
    const sixMinutesLater = Date.parse("2026-11-30T18:03:00.000Z");
    expect(
      shouldRetainSubagent(inProcessSubagent, sixMinutesLater, LEAD_IN_PROCESS_RETENTION_MS),
    ).toBe(false);

    // Finished delegated worker stays indefinitely until settled by the PM.
    const oldFinishedWorker = {
      ...worker,
      updatedAt: "2026-11-30T10:00:00.000Z",
      latestRun: {
        runId: RunId.make("old-worker-run"),
        status: "completed" as const,
        requestedAt: "2026-11-30T09:50:00.000Z",
        startedAt: "2026-11-30T09:50:00.000Z",
        completedAt: "2026-11-30T10:00:00.000Z",
        assistantMessageId: null,
      },
    };
    expect(shouldRetainSubagent(oldFinishedWorker, nowMs)).toBe(true);
    expect(
      shouldRetainSubagent(
        { ...oldFinishedWorker, settledOverride: "settled", settledAt: now },
        nowMs,
      ),
    ).toBe(false);
  });

  it("identifies lead workers and keeps pinned/snoozed workers in their own sections", () => {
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
  });

  it("groups PM subagents (with nested sub-subagents) separately from Project threads (with their own subagents)", () => {
    const project = makeProject();
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: unmanaged.modelSelection.instanceId,
      providerName: "Codex",
      lastError: null,
      updatedAt: now,
    };
    const l1 = { ...worker, id: ThreadId.make("sub-l1"), title: "Level 1", runtime };
    const l2 = {
      ...makeThreadFixture({
        id: ThreadId.make("sub-l2"),
        title: "Level 2",
        delegatedFrom: { environmentId: l1.environmentId, threadId: l1.id, title: l1.title },
      }),
      runtime,
    };
    const l3 = {
      ...makeThreadFixture({
        id: ThreadId.make("sub-l3"),
        title: "Level 3",
        delegatedFrom: { environmentId: l2.environmentId, threadId: l2.id, title: l2.title },
      }),
      runtime,
    };
    const l4 = {
      ...makeThreadFixture({
        id: ThreadId.make("sub-l4"),
        title: "Level 4",
        delegatedFrom: { environmentId: l3.environmentId, threadId: l3.id, title: l3.title },
      }),
      runtime,
    };
    const humanThread = makeThreadFixture({
      id: ThreadId.make("human-thread"),
      title: "Try mobile build on Pixel",
      updatedAt: "2026-11-30T17:50:00.000Z",
    });
    const humanSubagent = {
      ...makeThreadFixture({
        id: ThreadId.make("human-subagent"),
        title: "Gradle cache warmup",
        delegatedFrom: {
          environmentId: humanThread.environmentId,
          threadId: humanThread.id,
          title: humanThread.title,
        },
      }),
      runtime,
    };

    const planned = planSidebarLeadGroups({
      configuredProjects: [project],
      threads: [
        lead,
        l1,
        l2,
        l3,
        l4,
        inProcessSubagent,
        humanThread,
        humanSubagent,
        schedulesHolder,
      ],
      renderedThreads: [lead],
      now,
      folderMode: true,
    });
    const group = planned.byLead.get(projectLeadThreadKey(lead))!;

    // PM subagents contain l1 -> l2 -> l3 -> l4 and inProcessSubagent, NOT humanSubagent.
    expect(group.subagents.map((node) => node.thread.id)).toEqual([l1.id, inProcessSubagent.id]);
    expect(group.subagents[0]?.depth).toBe(1);
    expect(group.subagents[0]?.children[0]?.thread.id).toBe(l2.id);
    expect(group.subagents[0]?.children[0]?.depth).toBe(2);
    expect(group.subagents[0]?.children[0]?.children[0]?.thread.id).toBe(l3.id);
    expect(group.subagents[0]?.children[0]?.children[0]?.depth).toBe(3);
    expect(group.subagents[0]?.children[0]?.children[0]?.children[0]?.thread.id).toBe(l4.id);
    expect(group.subagents[0]?.children[0]?.children[0]?.children[0]?.depth).toBe(4);

    // Project threads hold humanThread (with humanSubagent nested at depth 2) and schedulesHolder.
    const humanItem = group.projectThreads.find((item) => item.thread.id === humanThread.id);
    expect(humanItem?.subagents.map((node) => [node.thread.id, node.depth])).toEqual([
      [humanSubagent.id, 2],
    ]);

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: false,
      now,
    });
    expect(visible.counts).toEqual({
      needsInput: 0,
      working: 5,
      waiting: 0,
      failed: 0,
      finished: 0,
      live: 5,
    });
  });

  it("retains the open branch beyond the combined preview limit", () => {
    const project = makeProject();
    const projectThreads = Array.from({ length: LEAD_HUB_PREVIEW_COUNT + 2 }, (_, index) =>
      makeThreadFixture({
        id: ThreadId.make(`proj-thread-${index}`),
        updatedAt: `2026-11-30T1${9 - index}:00:00.000Z`,
      }),
    );
    const tailParent = {
      ...worker,
      updatedAt: "2026-11-30T12:00:00.000Z",
    };
    const tailChild = {
      ...worker,
      id: ThreadId.make("routed-nested-worker"),
      delegatedFrom: {
        environmentId: tailParent.environmentId,
        threadId: tailParent.id,
        title: tailParent.title,
      },
    };
    const planned = planSidebarLeadGroups({
      configuredProjects: [project],
      threads: [lead, ...projectThreads, tailParent, tailChild],
      renderedThreads: [lead],
      now,
      folderMode: true,
    });
    const group = planned.byLead.get(projectLeadThreadKey(lead))!;
    const tailKey = projectLeadThreadKey(tailChild);

    const collapsed = visibleLeadHub(group, {
      currentThreadKey: tailKey,
      expanded: false,
      showAll: false,
      now,
    });
    expect(collapsed.visibleThreads.map((thread) => thread.id)).toEqual([
      tailParent.id,
      tailChild.id,
    ]);
    expect(collapsed.hiddenCount).toBe(0);

    const expanded = visibleLeadHub(group, {
      currentThreadKey: tailKey,
      expanded: true,
      showAll: false,
      now,
    });
    expect(expanded.visibleRows).toHaveLength(LEAD_HUB_PREVIEW_COUNT);
    expect(expanded.visibleThreads.slice(-2).map((thread) => thread.id)).toEqual([
      tailParent.id,
      tailChild.id,
    ]);
    expect(expanded.hiddenCount).toBe(3);
    expect(expanded.canShowLess).toBe(false);

    const expandedAll = visibleLeadHub(group, {
      currentThreadKey: tailKey,
      expanded: true,
      showAll: true,
      now,
    });
    expect(expandedAll.visibleRows).toHaveLength(projectThreads.length + 1);
    expect(expandedAll.hiddenCount).toBe(0);
    expect(expandedAll.canShowLess).toBe(true);
  });

  it("sorts expanded rows rank-first (needs-input → working → waiting → project thread → to-settle → settled) and keeps the viewed row within the 3-row cap", () => {
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: worker.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: now,
    };
    const workingOld = {
      ...worker,
      id: ThreadId.make("old-working"),
      updatedAt: "2026-11-30T10:00:00.000Z",
      latestRun: {
        ...completed.latestRun,
        status: "running" as const,
        requestedAt: "2026-11-30T10:00:00.000Z",
        startedAt: "2026-11-30T10:00:00.000Z",
        completedAt: null,
      },
      runtime: runningRuntime,
    };
    const workingProject = makeThreadFixture({
      id: ThreadId.make("working-project-thread"),
      updatedAt: "2026-11-30T10:30:00.000Z",
      runtime: runningRuntime,
    });
    const workingThird = {
      ...worker,
      id: ThreadId.make("third-working"),
      updatedAt: "2026-11-30T10:45:00.000Z",
      runtime: runningRuntime,
    };
    const needsInput = {
      ...worker,
      id: ThreadId.make("needs-input"),
      updatedAt: "2026-11-30T11:00:00.000Z",
      hasPendingUserInput: true,
    };
    const waiting = {
      ...worker,
      id: ThreadId.make("passive-waiting"),
      updatedAt: "2026-11-30T12:00:00.000Z",
      runtime: {
        status: "idle" as const,
        activeRunId: null,
        providerInstanceId: worker.modelSelection.instanceId,
        providerName: "Claude",
        lastError: null,
        updatedAt: "2026-11-30T12:00:00.000Z",
      },
    };
    const idleProject = makeThreadFixture({
      id: ThreadId.make("idle-project-thread"),
      updatedAt: "2026-11-30T17:00:00.000Z",
      runtime: null,
    });
    const toSettleNewest = {
      ...worker,
      id: ThreadId.make("newest-to-settle"),
      latestRun: completed.latestRun,
      updatedAt: "2026-11-30T17:59:00.000Z",
      runtime: null,
    };
    const settledViewed = {
      ...worker,
      id: ThreadId.make("settled-viewed"),
      updatedAt: "2026-11-30T18:00:00.000Z",
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T18:00:00.000Z",
      runtime: null,
    };
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [
        lead,
        toSettleNewest,
        idleProject,
        waiting,
        needsInput,
        workingOld,
        workingProject,
        workingThird,
        settledViewed,
      ],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    expect(LEAD_HUB_PREVIEW_COUNT).toBe(3);

    // With 3 working threads + 1 needs-input thread, needs-input stays first inside the 3-row cap.
    const withoutViewed = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: false,
      now,
    });
    expect(withoutViewed.visibleRows.map((row) => row.thread.id)).toEqual([
      needsInput.id,
      workingThird.id,
      workingProject.id,
    ]);
    expect(withoutViewed.hiddenCount).toBe(4);
    expect(withoutViewed.hiddenLiveCounts).toEqual({
      needsInput: 0,
      working: 1,
      waiting: 1,
      failed: 0,
      done: 1,
    });

    // Viewing a 4th+ row replaces the last slot within the 3-row cap (still 3 rows, displaced row counted in hiddenLiveCounts).
    const capped = visibleLeadHub(group, {
      currentThreadKey: projectLeadThreadKey(settledViewed),
      expanded: true,
      showAll: false,
      now,
    });
    expect(capped.visibleRows.map((row) => row.thread.id)).toEqual([
      needsInput.id,
      workingThird.id,
      settledViewed.id,
    ]);
    expect(capped.hiddenCount).toBe(5);
    expect(capped.hiddenLiveCounts).toEqual({
      needsInput: 0,
      working: 2,
      waiting: 1,
      failed: 0,
      done: 1,
    });
    expect(capped.counts).toEqual({
      needsInput: 1,
      working: 3,
      waiting: 1,
      failed: 0,
      finished: 1,
      live: 5,
    });

    // Show all reveals full rank-first order: needs-input -> working -> waiting -> project thread -> to-settle -> settled.
    const all = visibleLeadHub(group, {
      currentThreadKey: projectLeadThreadKey(settledViewed),
      expanded: true,
      showAll: true,
      now,
    });
    expect(all.visibleRows.map((row) => row.thread.id)).toEqual([
      needsInput.id,
      workingThird.id,
      workingProject.id,
      workingOld.id,
      waiting.id,
      idleProject.id,
      toSettleNewest.id,
      settledViewed.id,
    ]);
    expect(all.hiddenCount).toBe(0);
    expect(all.hiddenLiveCounts).toEqual({
      needsInput: 0,
      working: 0,
      waiting: 0,
      failed: 0,
      done: 0,
    });
    expect(all.canShowLess).toBe(true);
  });

  it("counts hidden failed and done rows in hiddenLiveCounts while excluding settled workers and visited project completions", () => {
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: worker.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: now,
    };
    const visibleWorkers = Array.from({ length: 3 }, (_, index) => ({
      ...worker,
      id: ThreadId.make(`hidden-status-live-${index}`),
      updatedAt: `2026-11-30T17:5${9 - index}:00.000Z`,
      runtime: runningRuntime,
    }));
    const failedWorker = {
      ...worker,
      id: ThreadId.make("hidden-failed-worker"),
      updatedAt: "2026-11-30T17:40:00.000Z",
      runtime: {
        status: "failed" as const,
        activeRunId: null,
        providerInstanceId: worker.modelSelection.instanceId,
        providerName: "Claude",
        lastError: "boom",
        updatedAt: "2026-11-30T17:40:00.000Z",
      },
    };
    const doneWorker = {
      ...worker,
      id: ThreadId.make("hidden-done-worker"),
      latestRun: completed.latestRun,
      runtime: null,
      updatedAt: "2026-11-30T17:39:00.000Z",
    };
    const settledDoneWorker = {
      ...worker,
      id: ThreadId.make("hidden-settled-worker"),
      latestRun: completed.latestRun,
      runtime: null,
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T17:38:00.000Z",
      updatedAt: "2026-11-30T17:38:00.000Z",
    };
    const unseenDoneProject = makeThreadFixture({
      id: ThreadId.make("hidden-unseen-done-project"),
      runtime: null,
      lastVisitedAt: "2026-11-30T17:00:00.000Z",
      latestRun: completed.latestRun,
      updatedAt: "2026-11-30T17:37:00.000Z",
    });
    const neverVisitedDoneProject = makeThreadFixture({
      id: ThreadId.make("hidden-never-visited-done-project"),
      runtime: null,
      lastVisitedAt: null,
      latestRun: {
        ...completed.latestRun,
        runId: RunId.make("hidden-historical-run"),
        requestedAt: "2025-01-01T10:00:00.000Z",
        startedAt: "2025-01-01T10:00:00.000Z",
        completedAt: "2025-01-01T10:15:00.000Z",
      },
      updatedAt: "2026-11-30T17:36:30.000Z",
    });
    const legacyUntrackedDoneProject = makeThreadFixture({
      id: ThreadId.make("hidden-legacy-untracked-done-project"),
      runtime: null,
      latestRun: completed.latestRun,
      updatedAt: "2026-11-30T17:36:15.000Z",
    });
    const locallyVisitedDoneProject = makeThreadFixture({
      id: ThreadId.make("hidden-local-visited-done-project"),
      runtime: null,
      latestRun: completed.latestRun,
      updatedAt: "2026-11-30T17:36:00.000Z",
    });
    const locallyUnseenDoneProject = makeThreadFixture({
      id: ThreadId.make("hidden-local-unseen-done-project"),
      runtime: null,
      latestRun: completed.latestRun,
      updatedAt: "2026-11-30T17:35:30.000Z",
    });
    const visitedDoneProject = makeThreadFixture({
      id: ThreadId.make("hidden-visited-done-project"),
      runtime: null,
      lastVisitedAt: "2026-11-30T18:00:00.000Z",
      latestRun: completed.latestRun,
      updatedAt: "2026-11-30T17:35:00.000Z",
    });
    const unseenFailedProject = makeThreadFixture({
      id: ThreadId.make("hidden-unseen-failed-project"),
      runtime: null,
      lastVisitedAt: "2026-11-30T17:00:00.000Z",
      latestRun: {
        ...completed.latestRun,
        runId: RunId.make("hidden-failed-run"),
        status: "failed" as const,
      },
      updatedAt: "2026-11-30T17:34:00.000Z",
    });
    const visitedFailedProject = makeThreadFixture({
      id: ThreadId.make("hidden-visited-failed-project"),
      runtime: null,
      lastVisitedAt: "2026-11-30T18:00:00.000Z",
      latestRun: {
        ...completed.latestRun,
        runId: RunId.make("hidden-visited-failed-run"),
        status: "failed" as const,
      },
      updatedAt: "2026-11-30T17:33:00.000Z",
    });
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [
        lead,
        ...visibleWorkers,
        failedWorker,
        doneWorker,
        settledDoneWorker,
        inProcessSubagent,
        unseenDoneProject,
        neverVisitedDoneProject,
        legacyUntrackedDoneProject,
        locallyVisitedDoneProject,
        locallyUnseenDoneProject,
        visitedDoneProject,
        unseenFailedProject,
        visitedFailedProject,
      ],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: false,
      now,
      localLastVisitedAtById: {
        [projectLeadThreadKey(locallyVisitedDoneProject)]: "2026-11-30T18:00:00.000Z",
        [projectLeadThreadKey(locallyUnseenDoneProject)]: "2026-11-30T17:00:00.000Z",
      },
    });
    expect(visible.hiddenLiveCounts).toEqual({
      needsInput: 0,
      working: 0,
      waiting: 0,
      failed: 2,
      done: 3,
    });
  });

  it("honors worker visit watermarks in hiddenLiveCounts without clearing awaitingSettle", () => {
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: worker.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: now,
    };
    const visibleWorkers = Array.from({ length: 3 }, (_, index) => ({
      ...worker,
      id: ThreadId.make(`visit-worker-live-${index}`),
      updatedAt: `2026-11-30T17:5${9 - index}:00.000Z`,
      runtime: runningRuntime,
    }));
    const visitedDoneWorker = {
      ...worker,
      id: ThreadId.make("hidden-visited-done-worker"),
      latestRun: completed.latestRun,
      lastVisitedAt: "2026-11-30T18:00:00.000Z",
      runtime: null,
      updatedAt: "2026-11-30T17:40:00.000Z",
    };
    const locallyVisitedDoneWorker = {
      ...worker,
      id: ThreadId.make("hidden-local-visited-done-worker"),
      latestRun: completed.latestRun,
      runtime: null,
      updatedAt: "2026-11-30T17:39:00.000Z",
    };
    const neverVisitedDoneWorker = {
      ...worker,
      id: ThreadId.make("hidden-never-visited-done-worker"),
      latestRun: completed.latestRun,
      lastVisitedAt: null,
      runtime: null,
      updatedAt: "2026-11-30T17:38:00.000Z",
    };
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [
        lead,
        ...visibleWorkers,
        visitedDoneWorker,
        locallyVisitedDoneWorker,
        neverVisitedDoneWorker,
      ],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: false,
      now,
      localLastVisitedAtById: {
        [projectLeadThreadKey(locallyVisitedDoneWorker)]: "2026-11-30T18:00:00.000Z",
      },
    });
    expect(visible.hiddenLiveCounts).toEqual({
      needsInput: 0,
      working: 0,
      waiting: 0,
      failed: 0,
      done: 1,
    });
    // Visiting a worker clears the Show-more done dot but preserves its awaiting-settle state.
    expect(visible.counts.finished).toBe(3);
    const visitedNode = group.subagents.find((node) => node.thread.id === visitedDoneWorker.id);
    const localVisitedNode = group.subagents.find(
      (node) => node.thread.id === locallyVisitedDoneWorker.id,
    );
    expect(visitedNode?.awaitingSettle).toBe(true);
    expect(localVisitedNode?.awaitingSettle).toBe(true);
  });

  it("tracks hidden requests by identity and drops settled children from PM attention", () => {
    const question = { ...worker, hasPendingUserInput: true, pendingUserInputAt: now };
    const guest = { ...unmanaged, pendingGuestMessageCount: 1 };
    const settled = {
      ...localSubagentWorker,
      settledOverride: "settled" as const,
      hasPendingApprovals: true,
    };
    const summarize = (
      questionAt: string,
      expanded: boolean,
      currentThreadKey: string | null = null,
    ) => {
      const group = planSidebarLeadGroups({
        configuredProjects: [makeProject()],
        threads: [lead, { ...question, pendingUserInputAt: questionAt }, guest, settled],
        renderedThreads: [lead],
        now,
        folderMode: true,
      }).byLead.get(projectLeadThreadKey(lead))!;
      return visibleLeadHub(group, { currentThreadKey, expanded, showAll: false, now });
    };
    const collapsed = summarize(now, false);
    expect(collapsed.visibleThreads).toEqual([]);
    expect(collapsed.inputSignatures).toHaveLength(2);
    expect(summarize(now, true).inputSignatures).toEqual(collapsed.inputSignatures);
    const viewingChild = summarize(now, true, projectLeadThreadKey(question));
    expect(viewingChild.viewedChildSignatures).toHaveLength(1);
    expect(viewingChild.inputSignatures).toContain(viewingChild.viewedChildSignatures[0]);
    const nextQuestion = summarize("2026-11-30T18:01:00.000Z", false);
    expect(
      nextQuestion.inputSignatures.filter(
        (signature) => !collapsed.inputSignatures.includes(signature),
      ),
    ).toHaveLength(1);
  });

  it("counts live descendants under idle project threads in PM counts and hiddenLiveCounts", () => {
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: worker.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: now,
    };
    const idleProjects = Array.from({ length: 4 }, (_, index) =>
      makeThreadFixture({
        id: ThreadId.make(`idle-proj-${index}`),
        updatedAt: `2026-11-30T17:0${4 - index}:00.000Z`,
        runtime: null,
      }),
    );
    const workingChildOfHiddenProject = {
      ...worker,
      id: ThreadId.make("working-child-under-hidden-project"),
      delegatedFrom: {
        environmentId: idleProjects[3]!.environmentId,
        threadId: idleProjects[3]!.id,
        title: idleProjects[3]!.title,
      },
      runtime: runningRuntime,
    };
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [lead, ...idleProjects, workingChildOfHiddenProject],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: false,
      now,
    });
    expect(visible.counts).toEqual({
      needsInput: 0,
      working: 1,
      waiting: 0,
      failed: 0,
      finished: 0,
      live: 1,
    });
    expect(visible.hasUnsettledSubthreads).toBe(true);
    expect(visible.hiddenCount).toBe(1);
    expect(visible.hiddenLiveCounts).toEqual({
      needsInput: 0,
      working: 1,
      waiting: 0,
      failed: 0,
      done: 0,
    });
  });

  it("counts live project threads in working/waiting like subagents and ignores idle project threads", () => {
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: worker.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: now,
    };
    const sub1 = { ...worker, id: ThreadId.make("sub-w-1"), runtime: runningRuntime };
    const sub2 = { ...worker, id: ThreadId.make("sub-w-2"), runtime: runningRuntime };
    const workingProjectThread = makeThreadFixture({
      id: ThreadId.make("proj-w-1"),
      runtime: runningRuntime,
    });
    const idleProjectThread = makeThreadFixture({
      id: ThreadId.make("proj-idle-1"),
      runtime: null,
    });
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [lead, sub1, sub2, workingProjectThread, idleProjectThread],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: false,
      showAll: false,
      now,
    });
    expect(visible.counts).toEqual({
      needsInput: 0,
      working: 3,
      waiting: 0,
      failed: 0,
      finished: 0,
      live: 3,
    });
    expect(visible.hasUnsettledSubthreads).toBe(true);
  });

  it("keeps a collapsed PM expandable when its only project thread is idle", () => {
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [lead, { ...schedulesHolder, runtime: null }],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: false,
      showAll: false,
      now,
    });
    expect(visible.counts).toEqual({
      needsInput: 0,
      working: 0,
      waiting: 0,
      failed: 0,
      finished: 0,
      live: 0,
    });
    expect(visible.hasUnsettledSubthreads).toBe(false);
    expect(visible.visibleRows).toEqual([]);
    expect(visible.canExpand).toBe(true);
  });

  it("caps live rows at previewCount while still retaining the viewed row", () => {
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: worker.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: now,
    };
    const workers = Array.from({ length: 5 }, (_, index) => ({
      ...worker,
      id: ThreadId.make(`live-worker-${index}`),
      updatedAt: `2026-11-30T17:0${5 - index}:00.000Z`,
      runtime: runningRuntime,
    }));
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [lead, ...workers],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: projectLeadThreadKey(workers[4]!),
      expanded: true,
      showAll: false,
      now,
    });
    expect(visible.visibleRows.map((row) => row.thread.id)).toEqual([
      workers[0]!.id,
      workers[1]!.id,
      workers[4]!.id,
    ]);
    expect(visible.hiddenCount).toBe(2);
    expect(visible.hiddenLiveCounts).toEqual({
      needsInput: 0,
      working: 2,
      waiting: 0,
      failed: 0,
      done: 0,
    });
  });

  it("places an idle project thread ahead of a finished to-settle subagent with the same activity timestamp", () => {
    const tiedWorker = { ...worker, updatedAt: now, runtime: null };
    const projectThread = makeThreadFixture({
      id: ThreadId.make("tied-project"),
      updatedAt: now,
      runtime: null,
    });
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [lead, projectThread, tiedWorker],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: true,
      now,
    });
    expect(visible.visibleThreads.map((thread) => thread.id)).toEqual([
      projectThread.id,
      tiedWorker.id,
    ]);
  });

  it("sorts needs-input before working before waiting before finished before settled, then latest first", () => {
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
    const needsInput = {
      ...unmanaged,
      id: ThreadId.make("sort-needs-input"),
      hasPendingUserInput: true,
      updatedAt: "2026-11-30T09:00:00.000Z",
    };
    const waiting = {
      ...unmanaged,
      id: ThreadId.make("sort-waiting"),
      runtime: {
        status: "idle" as const,
        activeRunId: null,
        providerInstanceId: unmanaged.modelSelection.instanceId,
        providerName: "Claude",
        lastError: null,
        updatedAt: "2026-11-30T19:00:00.000Z",
      },
      updatedAt: "2026-11-30T19:00:00.000Z",
    };
    const readyNewer = {
      ...completed,
      id: ThreadId.make("sort-ready-new"),
      latestRun: { ...completed.latestRun, completedAt: "2026-11-30T20:00:00.000Z" },
      updatedAt: "2026-11-30T20:00:00.000Z",
      runtime: null,
    };
    const readyOlder = {
      ...completed,
      id: ThreadId.make("sort-ready-old"),
      latestRun: { ...completed.latestRun, completedAt: "2026-11-30T18:00:00.000Z" },
      updatedAt: "2026-11-30T18:00:00.000Z",
      runtime: null,
    };
    const settled = {
      ...completed,
      id: ThreadId.make("sort-settled"),
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T21:00:00.000Z",
      runtime: null,
    };
    expect(
      [readyOlder, settled, waiting, readyNewer, working, needsInput]
        .toSorted(compareLeadMembers)
        .map((thread) => thread.id),
    ).toEqual([needsInput.id, working.id, waiting.id, readyNewer.id, readyOlder.id, settled.id]);
  });

  it("reports stale projects when configured lead thread is missing", () => {
    const project = makeProject();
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

  it("counts typed same-host outcomes and distinct linked workers once", () => {
    const project = makeProject();
    const sameHostFinishedA = makeThreadFixture({
      id: ThreadId.make("same-host-done-a"),
      createdBy: "agent",
      lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
      runtime: null,
    });
    const sameHostFinishedB = makeThreadFixture({
      id: ThreadId.make("same-host-done-b"),
      createdBy: "agent",
      lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
      runtime: null,
    });
    const crossHostFinished = makeThreadFixture({
      id: ThreadId.make("cross-host-done"),
      latestRun: completed.latestRun,
      delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
      runtime: null,
    });

    const planWith = (
      leadShell: typeof lead,
      members: ReadonlyArray<typeof lead>,
      expanded: boolean,
    ) => {
      const group = planSidebarLeadGroups({
        configuredProjects: [project],
        threads: [leadShell, ...members],
        renderedThreads: [leadShell],
        now,
        folderMode: true,
      }).byLead.get(projectLeadThreadKey(leadShell))!;
      return visibleLeadHub(group, {
        currentThreadKey: null,
        expanded,
        showAll: false,
        now,
      }).counts;
    };

    // Collapsed with omitted same-host workers: server count drives finished count.
    expect(
      planWith({ ...lead, unsettledSubagentOutcomes: { done: 2, failed: 0 } }, [], false).finished,
    ).toBe(2);

    // Partial overlap (1 same-host worker in memory + 1 omitted, server says 2): no double-counting.
    expect(
      planWith(
        { ...lead, unsettledSubagentOutcomes: { done: 2, failed: 0 } },
        [sameHostFinishedA],
        false,
      ).finished,
    ).toBe(2);

    // Full overlap (expanded, both same-host workers loaded, server says 2): still 2.
    expect(
      planWith(
        { ...lead, unsettledSubagentOutcomes: { done: 2, failed: 0 } },
        [sameHostFinishedA, sameHostFinishedB],
        true,
      ).finished,
    ).toBe(2);

    // Linked workers add to the count. In-process subagents have no worker to settle.
    expect(
      planWith(
        { ...lead, unsettledSubagentOutcomes: { done: 2, failed: 0 } },
        [sameHostFinishedA, crossHostFinished, inProcessSubagent],
        true,
      ).finished,
    ).toBe(3);

    // Older server or 0 same-host count (field omitted): falls back to in-memory workers only.
    expect(planWith(lead, [crossHostFinished], false).finished).toBe(1);
    expect(planWith(lead, [], false).finished).toBe(0);
  });

  it("does not count a settled worker or expired in-process subagent retained only for navigation", () => {
    const project = makeProject();
    const settledSameHost = {
      ...localSubagentWorker,
      id: ThreadId.make("nav-settled-same-host"),
      settledOverride: "settled" as const,
      settledAt: now,
    };
    const settledCrossHost = {
      ...worker,
      id: ThreadId.make("nav-settled-cross-host"),
      settledOverride: "settled" as const,
      settledAt: now,
    };
    const expiredInProcess = {
      ...inProcessSubagent,
      id: ThreadId.make("nav-expired-in-process"),
      updatedAt: "2026-11-30T17:00:00.000Z",
      latestRun: {
        runId: RunId.make("expired-in-process-run"),
        status: "completed" as const,
        requestedAt: "2026-11-30T16:59:00.000Z",
        startedAt: "2026-11-30T16:59:00.000Z",
        completedAt: "2026-11-30T17:00:00.000Z",
        assistantMessageId: null,
      },
    };
    const planned = planSidebarLeadGroups({
      configuredProjects: [project],
      threads: [lead, settledSameHost, settledCrossHost, expiredInProcess],
      renderedThreads: [lead],
      now,
      folderMode: true,
    });
    const group = planned.byLead.get(projectLeadThreadKey(lead))!;

    for (const viewed of [settledSameHost, settledCrossHost, expiredInProcess]) {
      const visible = visibleLeadHub(group, {
        currentThreadKey: projectLeadThreadKey(viewed),
        expanded: false,
        showAll: false,
        now,
      });
      expect(visible.visibleRows.map((node) => node.thread.id)).toEqual([viewed.id]);
      expect(visible.counts.finished).toBe(0);
    }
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

describe("ordinary thread subagent groups", () => {
  it("reuses PM retention, keeps own-section workers separate and reveals a collapsed active branch", () => {
    const key = projectLeadThreadKey(lead);
    const recentKey = projectLeadThreadKey(inProcessSubagent);
    const stale = {
      ...inProcessSubagent,
      id: ThreadId.make("stale-process-subagent"),
      latestRun: { ...inProcessSubagent.latestRun!, completedAt: "2026-11-30T17:54:59.999Z" },
    };
    const pinned = { ...worker, id: ThreadId.make("pinned-worker"), pinnedAt: now };
    const snoozed = {
      ...worker,
      id: ThreadId.make("snoozed-worker"),
      snoozedAt: now,
      snoozedUntil: "2026-11-30T19:00:00.000Z",
    };
    const pmWorker = { ...worker, id: ThreadId.make("claimed-by-pm") };
    const grandchild = {
      ...worker,
      id: ThreadId.make("grandchild"),
      latestRun: completed.latestRun,
      delegatedFrom: {
        environmentId: worker.environmentId,
        threadId: worker.id,
        title: worker.title,
      },
    };
    const input = {
      roots: [worker, lead],
      threads: [lead, worker, inProcessSubagent, stale, pinned, snoozed, pmWorker, grandchild],
      excludedKeys: new Set([projectLeadThreadKey(pmWorker)]),
      now,
      showAllKeys: new Set<string>(),
    };
    const expanded = planThreadSubagents({ ...input, expandedById: {}, currentThreadKey: null });
    const display = expanded.displayByParent.get(key)!;
    expect(display.expanded).toBe(true);
    expect(display.visibleThreads.map(projectLeadThreadKey)).toEqual([
      recentKey,
      projectLeadThreadKey(worker),
      projectLeadThreadKey(grandchild),
    ]);
    expect(expanded.displayByParent.size).toBe(1);
    const node = display.visibleRows.find(
      (row) => row.type === "subagent" && row.thread === worker,
    );
    if (node?.type !== "subagent") throw new Error("Expected a worker node");
    expect(sidebarSubagentOptions(node, 1)).toMatchObject({ depth: 2, awaitingSettle: true });
    expect(sidebarSubagentOptions(node.children[0]!, 2).depth).toBe(4);
    expect(hasUnsettledSubagentNodes([node])).toBe(true);

    const interruptedWorker = {
      ...worker,
      id: ThreadId.make("interrupted-worker"),
      runtime: null,
      latestRun: {
        runId: RunId.make("interrupted-run"),
        status: "interrupted" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: null,
      },
    };
    const interruptedPlan = planThreadSubagents({
      roots: [lead],
      threads: [lead, interruptedWorker],
      excludedKeys: new Set(),
      now,
      currentThreadKey: null,
      expandedById: {},
      showAllKeys: new Set(),
    });
    const interruptedRow = interruptedPlan.displayByParent
      .get(key)!
      .visibleRows.find((row) => row.type === "subagent" && row.thread === interruptedWorker);
    if (interruptedRow?.type !== "subagent") throw new Error("Expected interrupted worker node");
    expect(interruptedRow.awaitingSettle).toBe(true);
    expect(hasUnsettledSubagentNodes([interruptedRow])).toBe(true);
    expect(
      hasUnsettledSubagentNodes([
        {
          ...interruptedRow,
          awaitingSettle: false,
          thread: { ...interruptedWorker, settledOverride: "settled" as const },
        },
      ]),
    ).toBe(false);

    const collapsed = planThreadSubagents({
      ...input,
      expandedById: { [subagentExpansionKey(key)]: false },
      currentThreadKey: projectLeadThreadKey(grandchild),
    });
    expect(collapsed.routeParentKey).toBe(key);
    expect(collapsed.displayByParent.get(key)).toMatchObject({
      expanded: false,
      hasUnsettledSubthreads: true,
      visibleThreads: [worker, grandchild],
    });
  });

  it("keeps a parent expandable when the shell only carries trimmed worker totals", () => {
    const parent = {
      ...lead,
      unsettledFinishedSubagentCount: 2,
      unsettledSubagentOutcomes: { done: 1, failed: 1 },
    };
    const plan = planThreadSubagents({
      roots: [parent],
      threads: [parent],
      excludedKeys: new Set(),
      now,
      currentThreadKey: null,
      expandedById: {},
      showAllKeys: new Set(),
    });
    const display = plan.displayByParent.get(projectLeadThreadKey(parent))!;
    expect(display.counts).toMatchObject({ finished: 1, failed: 1 });
    expect(display.visibleThreads).toEqual([]);
    expect(needsSubagentFamily(parent, display)).toBe(true);
  });
});
