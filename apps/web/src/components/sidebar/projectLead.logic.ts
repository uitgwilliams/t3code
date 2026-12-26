import {
  PM_URGENCY,
  applySidebarOrder,
  type SidebarOrderRow,
  isPmThreadBusy,
  pmThreadActivity,
  pmThreadUrgency,
} from "@t3tools/client-runtime/state/pm-sort";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  isDeskProject,
  isProjectLeadSchedulesHolder,
  isProjectLeadWorker,
  projectLeadThreadKey,
  resolveProjectLead,
  workerDelegationParentRef,
} from "@t3tools/client-runtime/state/threads";
import { sidebarInputSignatures } from "./sidebarInputFlash.logic";
import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
import {
  aggregateMemberState,
  type AggregateRingMemberState,
  type AggregateRingMemberStates,
} from "./sidebarAggregateRings.logic";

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
  readonly failed: number;
  readonly finished: number;
  readonly live: number;
}

export interface LeadHubHiddenLiveCounts {
  readonly needsInput: number;
  readonly working: number;
  readonly waiting: number;
  readonly failed: number;
  readonly done: number;
}

type LeadHubRow =
  | (LeadSubagentNode & { readonly type: "subagent" })
  | (LeadProjectThreadItem & { readonly type: "project_thread" });

export interface VisibleLeadHub {
  readonly counts: LeadHubCounts;
  readonly memberStates: AggregateRingMemberStates;
  readonly hiddenLiveCounts: LeadHubHiddenLiveCounts;
  readonly hasUnsettledSubthreads: boolean;
  readonly canExpand: boolean;
  readonly inputSignatures: readonly string[];
  readonly viewedChildSignatures: readonly string[];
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
    case "action":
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
    case "action":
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

export function sidebarPmActivity(group: LeadGroupPlan) {
  let urgency = pmThreadUrgency(group.lead);
  let activity = pmThreadActivity(group.lead);
  let hasWorkingOrWaitingChild = false;
  function visit(thread: LeadThread, children: readonly LeadSubagentNode[]) {
    if (thread === group.lead || thread.settledOverride !== "settled") {
      activity = Math.max(activity, pmThreadActivity(thread));
      if (
        thread !== group.lead &&
        (isPmThreadBusy(thread) ||
          (thread.unsettledSubagentOutcomes?.failed ?? 0) > 0 ||
          hasUnseenRunFailure(thread))
      )
        hasWorkingOrWaitingChild = true;
      const memberUrgency = pmThreadUrgency(thread);
      if (memberUrgency < urgency) urgency = memberUrgency;
      if ((thread.unsettledSubagentOutcomes?.failed ?? 0) > 0 && urgency > PM_URGENCY.failed) {
        urgency = PM_URGENCY.failed;
      }
    }
    for (const child of children) visit(child.thread, child.children);
  }
  visit(group.lead, group.subagents);
  for (const item of group.projectThreads) visit(item.thread, item.subagents);
  return { urgency, activity, hasWorkingOrWaitingChild };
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

export function buildSubagentNodes(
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

type LeadHubOrder = (parentKey: string) => readonly SidebarOrderRow[] | undefined;

function sortLeadHubRows(group: Pick<LeadGroupPlan, "subagents" | "projectThreads">): LeadHubRow[] {
  const rows: LeadHubRow[] = [
    ...group.subagents.map((node) => ({ ...node, type: "subagent" as const })),
    ...group.projectThreads.map((item) => ({ ...item, type: "project_thread" as const })),
  ];
  return rows
    .map((row) => ({ row, rank: leadHubRowSortRank(row), activity: leadHubActivity(row.thread) }))
    .sort((a, b) => a.rank - b.rank || b.activity - a.activity)
    .map(({ row }) => row);
}

export function addLeadHubOrderGroups(
  group: LeadGroupPlan,
  orders: Map<string, readonly SidebarOrderRow[]>,
) {
  function add(parent: LeadThread, rows: readonly (LeadHubRow | LeadSubagentNode)[]) {
    if (rows.length === 0) return;
    orders.set(
      projectLeadThreadKey(parent),
      rows.map(({ thread }) => ({
        key: projectLeadThreadKey(thread),
        urgent: pmThreadUrgency(thread) === PM_URGENCY.needsInput,
      })),
    );
    for (const row of rows) {
      add(row.thread, "children" in row ? row.children : row.subagents);
    }
  }
  add(group.lead, sortLeadHubRows(group));
}

function filterSubagentTree(
  nodes: readonly LeadSubagentNode[],
  currentThreadKey: string | null,
  nowMs: number,
  retentionMs: number,
  order?: LeadHubOrder,
): LeadSubagentNode[] {
  const result: LeadSubagentNode[] = [];
  for (const node of nodes) {
    const key = projectLeadThreadKey(node.thread);
    const ordered = applySidebarOrder(
      node.children,
      (child) => projectLeadThreadKey(child.thread),
      order?.(key),
    );
    const children = filterSubagentTree(ordered, currentThreadKey, nowMs, retentionMs, order);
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

export function hasUnsettledSubagentNodes(nodes: readonly LeadSubagentNode[]): boolean {
  for (const node of nodes) {
    if (node.thread.settledOverride !== "settled") {
      if (node.awaitingSettle) return true;
      const state = aggregateMemberState(node.thread);
      if (
        state === "working" ||
        state === "waiting" ||
        state === "needsInput" ||
        state === "disconnected"
      ) {
        return true;
      }
    }
    if (hasUnsettledSubagentNodes(node.children)) return true;
  }
  return false;
}

function summarizeLeadHubStates(
  subagents: readonly LeadSubagentNode[],
  projectThreads: readonly LeadProjectThreadItem[],
  leadOutcomes: LeadThread["unsettledSubagentOutcomes"],
  shouldCountSubagent: (thread: LeadThread) => boolean,
  currentThreadKey: string | null,
) {
  const counts = { needsInput: 0, working: 0, waiting: 0, failed: 0, finished: 0, live: 0 };
  const memberStates: Record<string, AggregateRingMemberState> = {};
  const inputSignatures: string[] = [];
  let viewedChildSignatures: string[] = [];
  function visit(thread: LeadThread, countTerminal: boolean, projectThread = false) {
    if (thread.settledOverride === "settled") return;
    const key = projectLeadThreadKey(thread);
    const signatures = sidebarInputSignatures(thread);
    inputSignatures.push(...signatures);
    if (key === currentThreadKey) viewedChildSignatures = signatures;
    const state = aggregateMemberState(thread);
    memberStates[key] = state;
    switch (state) {
      case "working":
      case "waiting":
      case "needsInput":
        counts[state] += 1;
        counts.live += 1;
        break;
      case "completed":
        if (countTerminal && !projectThread) counts.finished += 1;
        break;
      case "failed":
        if (countTerminal) counts.failed += 1;
        break;
    }
  }
  function visitChildren(
    nodes: readonly LeadSubagentNode[],
    outcomes: LeadThread["unsettledSubagentOutcomes"],
  ) {
    if (outcomes) {
      counts.finished += outcomes.done;
      counts.failed += outcomes.failed;
    }
    for (const node of nodes) {
      visitChildren(node.children, node.thread.unsettledSubagentOutcomes);
      if (!shouldCountSubagent(node.thread)) continue;
      // A typed parent total already covers direct, same-host MCP children, even when trimmed.
      const covered =
        outcomes !== undefined &&
        node.kind === "worker" &&
        node.thread.lineage.relationshipToParent === "subagent" &&
        node.thread.delegatedFrom == null;
      visit(node.thread, node.kind === "worker" && !covered);
    }
  }
  visitChildren(subagents, leadOutcomes);
  for (const item of projectThreads) {
    visitChildren(item.subagents, item.thread.unsettledSubagentOutcomes);
    visit(item.thread, true, true);
  }
  return { counts, memberStates, inputSignatures, viewedChildSignatures };
}

function summarizeHiddenLiveRows(
  rows: readonly LeadHubRow[],
  localLastVisitedAtById?: Readonly<Record<string, string | undefined>>,
): LeadHubHiddenLiveCounts {
  let needsInput = 0;
  let working = 0;
  let waiting = 0;
  let failed = 0;
  let done = 0;

  const recordThread = (
    thread: LeadThread,
    options: { readonly countTerminal: boolean; readonly projectThread: boolean },
  ) => {
    if (thread.settledOverride === "settled") return;
    const state = aggregateMemberState(thread);
    switch (state) {
      case "needsInput":
        needsInput += 1;
        break;
      case "working":
        working += 1;
        break;
      case "waiting":
        waiting += 1;
        break;
      case "failed":
        if (!options.countTerminal) break;
        if (options.projectThread) {
          const visited = {
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              localLastVisitedAtById?.[projectLeadThreadKey(thread)],
            ),
          };
          if (thread.latestRun?.status !== "failed" || hasUnseenRunFailure(visited)) {
            failed += 1;
          }
        } else {
          failed += 1;
        }
        break;
      case "completed": {
        if (!options.countTerminal) break;
        const lastVisitedAt = resolveThreadLastVisitedAt(
          thread.lastVisitedAt,
          localLastVisitedAtById?.[projectLeadThreadKey(thread)],
        );
        if (options.projectThread) {
          if (hasUnseenCompletion({ ...thread, lastVisitedAt })) done += 1;
        } else if (
          lastVisitedAt === undefined ||
          hasUnseenCompletion({ ...thread, lastVisitedAt })
        ) {
          done += 1;
        }
        break;
      }
    }
  };
  const visitChildren = (nodes: readonly LeadSubagentNode[]) => {
    for (const node of nodes) {
      recordThread(node.thread, { countTerminal: node.kind === "worker", projectThread: false });
      visitChildren(node.children);
    }
  };
  for (const row of rows) {
    if (row.type === "subagent") {
      recordThread(row.thread, { countTerminal: row.kind === "worker", projectThread: false });
      visitChildren(row.children);
    } else {
      recordThread(row.thread, { countTerminal: true, projectThread: true });
      visitChildren(row.subagents);
    }
  }
  return { needsInput, working, waiting, failed, done };
}

export function visibleLeadHub(
  group: Pick<LeadGroupPlan, "subagents" | "projectThreads"> & {
    readonly lead?: Pick<
      LeadThread,
      "unsettledSubagentOutcomes" | "unsettledFinishedSubagentCount"
    >;
  },
  input: {
    readonly currentThreadKey: string | null;
    readonly expanded: boolean;
    readonly showAll: boolean;
    readonly now: string;
    readonly retentionMs?: number;
    readonly order?: LeadHubOrder;
    readonly leadKey?: string;
    readonly previewCount?: number;
    readonly localLastVisitedAtById?: Readonly<Record<string, string | undefined>>;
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
    input.order,
  );
  const retainedProjectThreads = group.projectThreads.map((item) => ({
    ...item,
    subagents: filterSubagentTree(
      applySidebarOrder(
        item.subagents,
        (child) => projectLeadThreadKey(child.thread),
        input.order?.(projectLeadThreadKey(item.thread)),
      ),
      input.currentThreadKey,
      nowMs,
      retentionMs,
      input.order,
    ),
  }));
  const { counts, memberStates, inputSignatures, viewedChildSignatures } = summarizeLeadHubStates(
    group.subagents,
    group.projectThreads,
    group.lead?.unsettledSubagentOutcomes,
    (thread) => shouldRetainSubagent(thread, nowMs, retentionMs),
    input.currentThreadKey,
  );
  const hasUnsettledSubthreads =
    counts.live + counts.failed + counts.finished > 0 ||
    Object.values(memberStates).includes("disconnected");
  const projectItemRetained = (item: LeadProjectThreadItem) =>
    projectLeadThreadKey(item.thread) === input.currentThreadKey ||
    subagentTreeContainsKey(item.subagents, input.currentThreadKey);

  let visibleRows: readonly LeadHubRow[];
  let hiddenCount = 0;
  let hiddenLiveCounts: LeadHubHiddenLiveCounts = {
    needsInput: 0,
    working: 0,
    waiting: 0,
    failed: 0,
    done: 0,
  };
  let canShowLess = false;

  if (input.expanded) {
    const sorted = applySidebarOrder(
      sortLeadHubRows({ subagents: retainedSubagents, projectThreads: retainedProjectThreads }),
      (row) => projectLeadThreadKey(row.thread),
      input.leadKey === undefined ? undefined : input.order?.(input.leadKey),
    );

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
      let cappedVisible: readonly LeadHubRow[];
      let omitted: readonly LeadHubRow[];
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
      if (!input.showAll && omittedCount > 0) {
        hiddenLiveCounts = summarizeHiddenLiveRows(omitted, input.localLastVisitedAtById);
      }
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
    memberStates,
    hiddenLiveCounts,
    hasUnsettledSubthreads,
    canExpand:
      retainedSubagents.length > 0 ||
      retainedProjectThreads.length > 0 ||
      hasUnsettledSubthreads ||
      (group.lead?.unsettledFinishedSubagentCount ?? 0) > 0,
    inputSignatures,
    viewedChildSignatures,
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
  const deskLeadKeys = new Set<string>();
  const leadsByProjectKey = new Map<string, LeadThread>();
  const renderedLeads = new Map<string, LeadThread>();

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
      if (project.id === lead.projectId && isDeskProject(project)) {
        deskLeadKeys.add(key);
      }
      leadsByProjectKey.set(projectKey, lead);
      renderedLeads.set(key, lead);
    }
  }

  if (renderedLeads.size > 0) {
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

    for (const [leadKey, lead] of renderedLeads) {
      const visited = new Set<string>([leadKey]);
      const subagents = buildSubagentNodes(leadKey, 1, childrenByParentKey, visited, claimKey);

      const rawProjectThreads = projectThreadsByLeadKey.get(leadKey) ?? [];
      const projectThreads: LeadProjectThreadItem[] = [];
      for (const thread of rawProjectThreads) {
        if (deskLeadKeys.has(leadKey) && thread.projectId !== lead.projectId) continue;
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
          subagents: childSubagents,
        });
      }

      byLead.set(
        leadKey,
        deskLeadKeys.has(leadKey)
          ? { lead, subagents: [], projectThreads: [] }
          : { lead, subagents, projectThreads },
      );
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
