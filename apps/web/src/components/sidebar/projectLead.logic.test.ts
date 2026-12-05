import {
  directMessageForSubmission,
  getProjectLeadUnlockToken,
  prefixDirectMessage,
  setProjectLeadUnlocked,
} from "@t3tools/client-runtime/state/threads";
import { applyClaudePromptEffortPrefix } from "@t3tools/shared/model";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadFixture } from "../../test-fixtures";
import {
  LEAD_IN_PROCESS_RETENTION_MS,
  LEAD_HUB_PREVIEW_COUNT,
  compareLeadMembers,
  countLeadHubStates,
  displayProjectLeadTitle,
  displayWorkerTitle,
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
    const holderItem = group.projectThreads.find((item) => item.thread.id === schedulesHolder.id);
    expect(humanItem?.isScheduleHolder).toBe(false);
    expect(humanItem?.subagents.map((node) => [node.thread.id, node.depth])).toEqual([
      [humanSubagent.id, 2],
    ]);
    expect(holderItem?.isScheduleHolder).toBe(true);

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: false,
      now,
    });
    expect(visible.counts).toEqual({
      working: 1,
      waiting: 0,
      finished: 1,
      live: 1,
      projectThreads: 2,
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
    expect(expanded.visibleRows).toHaveLength(LEAD_HUB_PREVIEW_COUNT + 1);
    expect(expanded.visibleThreads.slice(-2).map((thread) => thread.id)).toEqual([
      tailParent.id,
      tailChild.id,
    ]);
    expect(expanded.hiddenCount).toBe(2);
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

  it("keeps old live workers beyond the preview in newest-first order", () => {
    const working = {
      ...worker,
      id: ThreadId.make("old-working"),
      latestRun: {
        ...completed.latestRun,
        status: "running" as const,
        requestedAt: "2026-11-30T10:00:00.000Z",
        startedAt: "2026-11-30T10:00:00.000Z",
        completedAt: null,
      },
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: worker.modelSelection.instanceId,
        providerName: "Claude",
        lastError: null,
        updatedAt: now,
      },
    };
    const waiting = {
      ...worker,
      id: ThreadId.make("old-waiting"),
      updatedAt: "2026-11-30T11:00:00.000Z",
      hasPendingUserInput: true,
    };
    const projectThreads = Array.from({ length: LEAD_HUB_PREVIEW_COUNT }, (_, index) =>
      makeThreadFixture({
        id: ThreadId.make(`recent-project-${index}`),
        updatedAt: `2026-11-30T17:0${4 - index}:00.000Z`,
      }),
    );
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [lead, working, waiting, ...projectThreads],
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
    expect(visible.visibleThreads.map((thread) => thread.id)).toEqual([
      ...projectThreads.map((thread) => thread.id),
      waiting.id,
      working.id,
    ]);
    expect(visible.hiddenCount).toBe(0);
    expect(
      countLeadHubStates(
        visible.visibleRows.filter((row) => row.type === "subagent"),
        projectThreads.length,
      ),
    ).toEqual(visible.counts);
    expect(visible.counts).toMatchObject({ working: 1, waiting: 1, live: 2 });
  });

  it.each(["subagent", "project thread"])("keeps a live descendant under an older %s", (kind) => {
    const parent = {
      ...(kind === "subagent" ? worker : unmanaged),
      id: ThreadId.make("old-parent"),
      updatedAt: "2026-11-30T10:00:00.000Z",
    };
    const delegatedFrom = {
      environmentId: parent.environmentId,
      threadId: parent.id,
      title: parent.title,
    };
    const child = {
      ...worker,
      id: ThreadId.make("live-child"),
      delegatedFrom,
      hasPendingApprovals: true,
    };
    const sibling = {
      ...worker,
      id: ThreadId.make("finished-sibling"),
      delegatedFrom,
    };
    const newest = makeThreadFixture({ id: ThreadId.make("newest"), updatedAt: now });
    const group = planSidebarLeadGroups({
      configuredProjects: [makeProject()],
      threads: [lead, parent, child, sibling, newest],
      renderedThreads: [lead],
      now,
      folderMode: true,
    }).byLead.get(projectLeadThreadKey(lead))!;

    const visible = visibleLeadHub(group, {
      currentThreadKey: null,
      expanded: true,
      showAll: false,
      now,
      previewCount: 1,
    });
    expect(visible.visibleRows.map((row) => row.thread.id)).toEqual([newest.id, parent.id]);
    expect(visible.visibleThreads.map((thread) => thread.id)).toEqual([
      newest.id,
      parent.id,
      child.id,
      sibling.id,
    ]);
    expect(visible.hiddenCount).toBe(0);
  });

  it("keeps a subagent before a project thread with the same activity timestamp", () => {
    const tiedWorker = { ...worker, updatedAt: now };
    const projectThread = makeThreadFixture({ id: ThreadId.make("tied-project"), updatedAt: now });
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
      tiedWorker.id,
      projectThread.id,
    ]);
  });

  it("sorts working before waiting before finished before settled, then latest first", () => {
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
      latestRun: { ...completed.latestRun, completedAt: "2026-11-30T20:00:00.000Z" },
      updatedAt: "2026-11-30T20:00:00.000Z",
    };
    const readyOlder = {
      ...completed,
      id: ThreadId.make("sort-ready-old"),
      latestRun: { ...completed.latestRun, completedAt: "2026-11-30T18:00:00.000Z" },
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

  it("combines server unsettledFinishedSubagentCount with in-memory workers without double-counting", () => {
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
    expect(planWith({ ...lead, unsettledFinishedSubagentCount: 2 }, [], false).finished).toBe(2);

    // Partial overlap (1 same-host worker in memory + 1 omitted, server says 2): no double-counting.
    expect(
      planWith({ ...lead, unsettledFinishedSubagentCount: 2 }, [sameHostFinishedA], false).finished,
    ).toBe(2);

    // Full overlap (expanded, both same-host workers loaded, server says 2): still 2.
    expect(
      planWith(
        { ...lead, unsettledFinishedSubagentCount: 2 },
        [sameHostFinishedA, sameHostFinishedB],
        true,
      ).finished,
    ).toBe(2);

    // Cross-host delegated workers and recent in-process subagents add cleanly on top of server count.
    expect(
      planWith(
        { ...lead, unsettledFinishedSubagentCount: 2 },
        [sameHostFinishedA, crossHostFinished, inProcessSubagent],
        true,
      ).finished,
    ).toBe(4);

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

    expect(
      countLeadHubStates(
        group.subagents.filter((node) => node.thread.settledOverride === "settled"),
        0,
        0,
      ).finished,
    ).toBe(0);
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
