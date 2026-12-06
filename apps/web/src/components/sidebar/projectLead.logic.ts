import { isListedThreadLineage } from "@t3tools/contracts";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  isProjectLeadSchedulesHolder,
  isProjectLeadWorker,
  projectLeadThreadKey,
  resolveProjectLead,
  workerDelegationParentRef,
} from "@t3tools/client-runtime/state/threads";
import { resolveSidebarThreadStatus } from "../Sidebar.logic";

export type LeadThread = EnvironmentThreadShell;

export { projectLeadThreadKey, resolveProjectLead };

export const LEAD_IN_PROCESS_RETENTION_MS = 5 * 60 * 1000;
export const LEAD_HUB_PREVIEW_COUNT = 3;
export const LEAD_SUBAGENT_MAX_VISUAL_DEPTH = 3;

export type LeadSubagentKind = "worker" | "in_process";

export interface LeadSubagentNode {
  readonly thread: LeadThread;
  readonly kind: LeadSubagentKind;
  readonly depth: number;
  readonly finished: boolean;
  readonly awaitingSettle: boolean;
  readonly children: readonly LeadSubagentNode[];
}

export interface LeadProjectThreadItem {
  readonly thread: LeadThread;
  readonly isScheduleHolder: boolean;
  readonly subagents: readonly LeadSubagentNode[];
}

export interface LeadGroupPlan {
  readonly lead: LeadThread;
  readonly subagents: readonly LeadSubagentNode[];
  readonly projectThreads: readonly LeadProjectThreadItem[];
}

export interface LeadHubCounts {
  readonly needsInput: number;
  readonly working: number;
  readonly waiting: number;
  readonly finished: number;
  readonly live: number;
}

export interface LeadHubHiddenLiveCounts {
  readonly needsInput: number;
  readonly working: number;
  readonly waiting: number;
}

type LeadHubRow =
  | (LeadSubagentNode & { readonly type: "subagent" })
  | (LeadProjectThreadItem & { readonly type: "project_thread" });

export interface VisibleLeadHub {
  readonly counts: LeadHubCounts;
  readonly hiddenLiveCounts: LeadHubHiddenLiveCounts;
  readonly hasUnsettledSubthreads: boolean;
  readonly visibleRows: readonly LeadHubRow[];
  readonly hiddenCount: number;
  readonly canShowLess: boolean;
  readonly visibleThreads: readonly LeadThread[];
}

export function isInProcessSubagent(thread: Pick<LeadThread, "lineage" | "source">): boolean {
  return (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.source.creationSource === "provider"
  );
}

function isLeadMemberFinished(
  thread: Pick<
    LeadThread,
    | "settledOverride"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "blockedOnThreadWait"
    | "connectionPhase"
    | "pendingBackgroundTasks"
  >,
): boolean {
  if (thread.settledOverride === "settled") return true;
  switch (resolveSidebarThreadStatus(thread)) {
    case "preparing":
    case "working":
    case "waiting":
    case "approval":
    case "input":
    case "request":
    case "connecting":
    case "reconnecting":
    case "offline":
      return false;
    case "ready":
    case "failed":
    case "limited":
      return true;
  }
}

function subagentFinishedAt(thread: LeadThread): string {
  return thread.latestRun?.completedAt ?? thread.updatedAt;
}

export function shouldRetainSubagent(
  thread: LeadThread,
  nowMs: number,
  retentionMs = LEAD_IN_PROCESS_RETENTION_MS,
): boolean {
  if (!isLeadMemberFinished(thread)) return true;
  if (isInProcessSubagent(thread)) {
    if (!Number.isFinite(nowMs)) return true;
    const finishedAtMs = Date.parse(subagentFinishedAt(thread));
    return Number.isFinite(finishedAtMs) && nowMs - finishedAtMs <= retentionMs;
  }
  return thread.settledOverride !== "settled";
}

export function leadMemberKind(lead: LeadThread, thread: LeadThread, now: string): "worker" | null {
  if (thread.pinnedAt != null || effectiveSnoozed(thread, { now })) {
    return null;
  }
  return isProjectLeadWorker(lead, thread) ? "worker" : null;
}

export function leadWorkersWithOwnSection(
  projects: readonly Pick<EnvironmentProject, "id" | "environmentId" | "leadThreadId">[],
  threads: readonly LeadThread[],
  now: string,
): ReadonlySet<string> {
  const leads = projects.flatMap((project) => resolveProjectLead(project, threads) ?? []);
  const ownSection = new Set<string>();
  if (leads.length === 0) return ownSection;
  for (const thread of threads) {
    if (
      (thread.pinnedAt != null || effectiveSnoozed(thread, { now })) &&
      leads.some((lead) => isProjectLeadWorker(lead, thread))
    ) {
      ownSection.add(projectLeadThreadKey(thread));
    }
  }
  return ownSection;
}

type LeadMemberLiveState = "working" | "needs_input" | "waiting" | null;

function leadMemberLiveState(thread: LeadThread): LeadMemberLiveState {
  if (thread.settledOverride === "settled") return null;
  switch (resolveSidebarThreadStatus(thread)) {
    case "preparing":
    case "working":
      return "working";
    case "approval":
    case "input":
    case "request":
      return "needs_input";
    case "waiting":
      return "waiting";
    default:
      return null;
  }
}

function leadMemberSortRank(thread: LeadThread): number {
  if (thread.settledOverride === "settled") return 4;
  const liveState = leadMemberLiveState(thread);
  if (liveState === "needs_input") return 0;
  if (liveState === "working") return 1;
  if (liveState === "waiting") return 2;
  return 3;
}

function leadHubRowSortRank(row: LeadHubRow): number {
  if (row.thread.settledOverride === "settled") return 5;
  const liveState = leadMemberLiveState(row.thread);
  if (liveState === "needs_input") return 0;
  if (liveState === "working") return 1;
  if (liveState === "waiting") return 2;
  return row.type === "project_thread" ? 3 : 4;
}

function leadMemberSortTimestamp(thread: LeadThread): string {
  return thread.settledOverride === "settled"
    ? (thread.settledAt ?? thread.updatedAt)
    : (thread.latestRun?.completedAt ?? thread.updatedAt);
}

export function compareLeadMembers(a: LeadThread, b: LeadThread): number {
  return (
    leadMemberSortRank(a) - leadMemberSortRank(b) ||
    leadMemberSortTimestamp(b).localeCompare(leadMemberSortTimestamp(a))
  );
}

function leadHubActivity(thread: LeadThread): number {
  const timestamp =
    thread.settledOverride === "settled"
      ? resolveSettledThreadTimestamp(thread)
      : resolveThreadActivityTimestamp(thread);
  return toSortableTimestamp(timestamp ?? undefined) ?? Number.NEGATIVE_INFINITY;
}

export function displayProjectLeadTitle(
  leadTitle: string,
  projectDisplayName?: string | null,
): string {
  const trimmed = leadTitle.trim();
  const stripped = /^(.+?)\s+PM$/i.exec(trimmed)?.[1]?.trim();
  if (stripped) return stripped;
  if (/^PM$/i.test(trimmed) && projectDisplayName?.trim()) {
    return projectDisplayName.trim();
  }
  return leadTitle;
}

export function displayWorkerTitle(leadTitle: string, workerTitle: string): string {
  const short = /^(.+?)\s+PM$/i.exec(leadTitle.trim())?.[1];
  if (!short) return workerTitle;
  const prefix = `${short} · `;
  return workerTitle.startsWith(prefix) && workerTitle.slice(prefix.length).trim()
    ? workerTitle.slice(prefix.length)
    : workerTitle;
}

function buildSubagentNodes(
  parentKey: string,
  depth: number,
  childrenByParentKey: ReadonlyMap<string, readonly LeadThread[]>,
  visited: Set<string>,
  claimKey: (key: string) => void,
): LeadSubagentNode[] {
  const rawChildren = childrenByParentKey.get(parentKey);
  if (!rawChildren || rawChildren.length === 0) return [];
  const sorted = rawChildren.toSorted(compareLeadMembers);
  const nodes: LeadSubagentNode[] = [];
  for (const child of sorted) {
    const key = projectLeadThreadKey(child);
    if (visited.has(key)) continue;
    visited.add(key);
    claimKey(key);
    const kind: LeadSubagentKind = isInProcessSubagent(child) ? "in_process" : "worker";
    const finished = isLeadMemberFinished(child);
    const children = buildSubagentNodes(key, depth + 1, childrenByParentKey, visited, claimKey);
    nodes.push({
      thread: child,
      kind,
      depth,
      finished,
      awaitingSettle: kind === "worker" && finished && child.settledOverride !== "settled",
      children,
    });
  }
  return nodes;
}

function filterSubagentTree(
  nodes: readonly LeadSubagentNode[],
  currentThreadKey: string | null,
  nowMs: number,
  retentionMs: number,
): LeadSubagentNode[] {
  const result: LeadSubagentNode[] = [];
  for (const node of nodes) {
    const key = projectLeadThreadKey(node.thread);
    const children = filterSubagentTree(node.children, currentThreadKey, nowMs, retentionMs);
    if (
      shouldRetainSubagent(node.thread, nowMs, retentionMs) ||
      key === currentThreadKey ||
      children.length > 0
    ) {
      result.push(children === node.children ? node : { ...node, children });
    }
  }
  return result;
}

function retainSubagentRouteBranch(
  nodes: readonly LeadSubagentNode[],
  currentThreadKey: string | null,
): LeadSubagentNode[] {
  if (currentThreadKey === null) return [];
  const result: LeadSubagentNode[] = [];
  for (const node of nodes) {
    const key = projectLeadThreadKey(node.thread);
    const children = retainSubagentRouteBranch(node.children, currentThreadKey);
    if (key === currentThreadKey || children.length > 0) {
      result.push({ ...node, children });
    }
  }
  return result;
}

function subagentTreeContainsKey(
  nodes: readonly LeadSubagentNode[],
  targetKey: string | null,
): boolean {
  if (targetKey === null) return false;
  for (const node of nodes) {
    if (projectLeadThreadKey(node.thread) === targetKey) return true;
    if (subagentTreeContainsKey(node.children, targetKey)) return true;
  }
  return false;
}

function isRouteLeadRow(
  thread: LeadThread,
  children: readonly LeadSubagentNode[],
  currentThreadKey: string | null,
): boolean {
  return (
    currentThreadKey !== null &&
    (projectLeadThreadKey(thread) === currentThreadKey ||
      subagentTreeContainsKey(children, currentThreadKey))
  );
}

function flattenSubagentNodes(nodes: readonly LeadSubagentNode[], out: LeadThread[]) {
  for (const node of nodes) {
    out.push(node.thread);
    flattenSubagentNodes(node.children, out);
  }
}

function isCountedSameHostFinishedSubagent(node: LeadSubagentNode): boolean {
  return (
    node.depth === 1 &&
    node.kind === "worker" &&
    node.thread.delegatedFrom == null &&
    node.thread.lineage.relationshipToParent === "subagent" &&
    node.thread.settledOverride !== "settled"
  );
}

export function countLeadHubStates(
  subagents: readonly LeadSubagentNode[],
  projectThreads: readonly LeadProjectThreadItem[] = [],
  serverUnsettledFinishedSubagentCount?: number,
  shouldCountSubagent: (thread: LeadThread) => boolean = () => true,
): LeadHubCounts {
  let needsInput = 0;
  let working = 0;
  let waiting = 0;
  let sameHostUnsettledFinished = 0;
  let otherFinished = 0;

  const visitSubagents = (nodes: readonly LeadSubagentNode[]) => {
    for (const node of nodes) {
      visitSubagents(node.children);
      // Settled rows retained for active route navigation or nested children never count as done.
      if (node.thread.settledOverride === "settled" || !shouldCountSubagent(node.thread)) {
        continue;
      }
      if (node.finished) {
        if (isCountedSameHostFinishedSubagent(node)) sameHostUnsettledFinished += 1;
        else otherFinished += 1;
        continue;
      }
      switch (leadMemberLiveState(node.thread)) {
        case "working":
          working += 1;
          break;
        case "needs_input":
          needsInput += 1;
          break;
        case "waiting":
          waiting += 1;
          break;
        default:
          if (isCountedSameHostFinishedSubagent(node)) sameHostUnsettledFinished += 1;
          else otherFinished += 1;
          break;
      }
    }
  };

  visitSubagents(subagents);
  for (const item of projectThreads) {
    visitSubagents(item.subagents);
    if (item.thread.settledOverride === "settled") continue;
    switch (leadMemberLiveState(item.thread)) {
      case "working":
        working += 1;
        break;
      case "needs_input":
        needsInput += 1;
        break;
      case "waiting":
        waiting += 1;
        break;
      default:
        break;
    }
  }
  const serverCount =
    serverUnsettledFinishedSubagentCount !== undefined &&
    Number.isFinite(serverUnsettledFinishedSubagentCount)
      ? Math.max(0, Math.floor(serverUnsettledFinishedSubagentCount))
      : 0;
  const finished = Math.max(sameHostUnsettledFinished, serverCount) + otherFinished;
  return {
    needsInput,
    working,
    waiting,
    finished,
    live: needsInput + working + waiting,
  };
}

function countHiddenLiveRows(rows: readonly LeadHubRow[]): LeadHubHiddenLiveCounts {
  let needsInput = 0;
  let working = 0;
  let waiting = 0;
  const recordThread = (thread: LeadThread) => {
    switch (leadMemberLiveState(thread)) {
      case "needs_input":
        needsInput += 1;
        break;
      case "working":
        working += 1;
        break;
      case "waiting":
        waiting += 1;
        break;
      default:
        break;
    }
  };
  const visitChildren = (nodes: readonly LeadSubagentNode[]) => {
    for (const node of nodes) {
      recordThread(node.thread);
      visitChildren(node.children);
    }
  };
  for (const row of rows) {
    recordThread(row.thread);
    visitChildren(row.type === "subagent" ? row.children : row.subagents);
  }
  return { needsInput, working, waiting };
}

export function visibleLeadHub(
  group: Pick<LeadGroupPlan, "subagents" | "projectThreads"> & {
    readonly lead?: Pick<LeadThread, "unsettledFinishedSubagentCount">;
  },
  input: {
    readonly currentThreadKey: string | null;
    readonly expanded: boolean;
    readonly showAll: boolean;
    readonly now: string;
    readonly retentionMs?: number;
    readonly previewCount?: number;
  },
): VisibleLeadHub {
  const nowMs = Date.parse(input.now);
  const retentionMs = input.retentionMs ?? LEAD_IN_PROCESS_RETENTION_MS;
  const previewCount = input.previewCount ?? LEAD_HUB_PREVIEW_COUNT;

  const retainedSubagents = filterSubagentTree(
    group.subagents,
    input.currentThreadKey,
    nowMs,
    retentionMs,
  );
  const retainedProjectThreads = group.projectThreads.map((item) => ({
    ...item,
    subagents: filterSubagentTree(item.subagents, input.currentThreadKey, nowMs, retentionMs),
  }));
  const counts = countLeadHubStates(
    retainedSubagents,
    retainedProjectThreads,
    group.lead?.unsettledFinishedSubagentCount,
    (thread) => shouldRetainSubagent(thread, nowMs, retentionMs),
  );
  const hasUnsettledSubthreads =
    counts.needsInput + counts.working + counts.waiting + counts.finished > 0;
  const projectItemRetained = (item: LeadProjectThreadItem) =>
    projectLeadThreadKey(item.thread) === input.currentThreadKey ||
    subagentTreeContainsKey(item.subagents, input.currentThreadKey);

  let visibleRows: LeadHubRow[];
  let hiddenCount = 0;
  let hiddenLiveCounts: LeadHubHiddenLiveCounts = { needsInput: 0, working: 0, waiting: 0 };
  let canShowLess = false;

  if (input.expanded) {
    const rows: LeadHubRow[] = [
      ...retainedSubagents.map((node) => ({ ...node, type: "subagent" as const })),
      ...retainedProjectThreads.map((item) => ({ ...item, type: "project_thread" as const })),
    ];
    const sorted = rows
      .map((row) => ({ row, rank: leadHubRowSortRank(row), activity: leadHubActivity(row.thread) }))
      .sort((a, b) => a.rank - b.rank || b.activity - a.activity)
      .map(({ row }) => row);

    if (sorted.length <= previewCount) {
      visibleRows = sorted;
    } else {
      const routeIndex = sorted.findIndex((row) =>
        isRouteLeadRow(
          row.thread,
          row.type === "subagent" ? row.children : row.subagents,
          input.currentThreadKey,
        ),
      );
      let cappedVisible: LeadHubRow[];
      let omitted: LeadHubRow[];
      if (routeIndex >= previewCount) {
        if (previewCount > 0) {
          cappedVisible = [...sorted.slice(0, previewCount - 1), sorted[routeIndex]!];
          omitted = [
            ...sorted.slice(previewCount - 1, routeIndex),
            ...sorted.slice(routeIndex + 1),
          ];
        } else {
          cappedVisible = [sorted[routeIndex]!];
          omitted = [...sorted.slice(0, routeIndex), ...sorted.slice(routeIndex + 1)];
        }
      } else {
        cappedVisible = sorted.slice(0, previewCount);
        omitted = sorted.slice(previewCount);
      }
      const omittedCount = omitted.length;
      visibleRows = input.showAll || omittedCount === 0 ? sorted : cappedVisible;
      hiddenCount = input.showAll ? 0 : omittedCount;
      hiddenLiveCounts =
        input.showAll || omittedCount === 0
          ? { needsInput: 0, working: 0, waiting: 0 }
          : countHiddenLiveRows(omitted);
      canShowLess = input.showAll && omittedCount > 0;
    }
  } else {
    visibleRows = [
      ...retainSubagentRouteBranch(retainedSubagents, input.currentThreadKey).map((node) => ({
        ...node,
        type: "subagent" as const,
      })),
      ...retainedProjectThreads.filter(projectItemRetained).map((item) => ({
        ...item,
        type: "project_thread" as const,
        subagents: retainSubagentRouteBranch(item.subagents, input.currentThreadKey),
      })),
    ];
  }

  const visibleThreads: LeadThread[] = [];
  for (const row of visibleRows) {
    visibleThreads.push(row.thread);
    flattenSubagentNodes(row.type === "subagent" ? row.children : row.subagents, visibleThreads);
  }

  return {
    counts,
    hiddenLiveCounts,
    hasUnsettledSubthreads,
    visibleRows,
    hiddenCount,
    canShowLess,
    visibleThreads,
  };
}

export function planSidebarLeadGroups(input: {
  configuredProjects: readonly EnvironmentProject[];
  threads: readonly LeadThread[];
  renderedThreads: readonly LeadThread[];
  now: string;
  folderMode: boolean;
}) {
  const byLead = new Map<string, LeadGroupPlan>();
  const memberKeys = new Set<string>();
  const staleProjects = new Set<string>();
  const warnings = new Set<string>();
  if (input.configuredProjects.length === 0) {
    return { byLead, memberKeys, staleProjects, warnings };
  }
  const renderedKeys = new Set(input.renderedThreads.map(projectLeadThreadKey));
  const threadsByKey = new Map(
    input.threads.map((thread) => [projectLeadThreadKey(thread), thread]),
  );
  const leadKeys = new Set<string>();
  const leadsByProjectKey = new Map<string, LeadThread>();
  const renderedLeads: LeadThread[] = [];

  for (const project of input.configuredProjects) {
    const projectKey = `${project.environmentId}:${project.id}`;
    const key = `${project.environmentId}:${project.leadThreadId}`;
    const thread = threadsByKey.get(key);
    const lead = resolveProjectLead(project, thread ? [thread] : []);
    if (!lead) {
      staleProjects.add(projectKey);
      continue;
    }
    leadKeys.add(key);
    if (renderedKeys.has(key)) {
      leadsByProjectKey.set(projectKey, lead);
      renderedLeads.push(lead);
    }
  }

  if (renderedLeads.length > 0) {
    const childrenByParentKey = new Map<string, LeadThread[]>();
    const projectThreadsByLeadKey = new Map<string, LeadThread[]>();

    for (const thread of input.threads) {
      const key = projectLeadThreadKey(thread);
      if (leadKeys.has(key)) continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
      if (thread.pinnedAt != null || effectiveSnoozed(thread, { now: input.now })) continue;

      const projectKey = `${thread.environmentId}:${thread.projectId}`;
      const projectLead = leadsByProjectKey.get(projectKey);
      const isScheduleHolderForProjectLead =
        projectLead !== undefined && isProjectLeadSchedulesHolder(projectLead.title, thread.title);

      const parentRef = workerDelegationParentRef(thread);
      if (parentRef !== null && !isScheduleHolderForProjectLead) {
        const parentKey = `${parentRef.environmentId}:${parentRef.threadId}`;
        const existing = childrenByParentKey.get(parentKey);
        if (existing) existing.push(thread);
        else childrenByParentKey.set(parentKey, [thread]);
        continue;
      }

      if (
        projectLead !== undefined &&
        thread.settledOverride !== "settled" &&
        (isListedThreadLineage(thread.lineage) || isScheduleHolderForProjectLead)
      ) {
        const leadKey = projectLeadThreadKey(projectLead);
        const existing = projectThreadsByLeadKey.get(leadKey);
        if (existing) existing.push(thread);
        else projectThreadsByLeadKey.set(leadKey, [thread]);
      }
    }

    const claimKey = (key: string) => {
      memberKeys.add(key);
    };

    for (const lead of renderedLeads) {
      const leadKey = projectLeadThreadKey(lead);
      const visited = new Set<string>([leadKey]);
      const subagents = buildSubagentNodes(leadKey, 1, childrenByParentKey, visited, claimKey);

      const rawProjectThreads = projectThreadsByLeadKey.get(leadKey) ?? [];
      const projectThreads: LeadProjectThreadItem[] = [];
      for (const thread of rawProjectThreads) {
        const threadKey = projectLeadThreadKey(thread);
        if (visited.has(threadKey)) continue;
        visited.add(threadKey);
        claimKey(threadKey);
        const childSubagents = buildSubagentNodes(
          threadKey,
          2,
          childrenByParentKey,
          visited,
          claimKey,
        );
        projectThreads.push({
          thread,
          isScheduleHolder: isProjectLeadSchedulesHolder(lead.title, thread.title),
          subagents: childSubagents,
        });
      }

      byLead.set(leadKey, {
        lead,
        subagents,
        projectThreads,
      });
    }
  }

  if (!input.folderMode) {
    const remaining = new Set(staleProjects);
    for (const thread of input.renderedThreads) {
      if (remaining.delete(`${thread.environmentId}:${thread.projectId}`)) {
        warnings.add(projectLeadThreadKey(thread));
      }
    }
  }

  return { byLead, memberKeys, staleProjects, warnings };
}
