import { resolveLeadThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  projectLeadThreadKey,
  workerDelegationParentRef,
} from "@t3tools/client-runtime/state/threads";
import {
  buildSubagentNodes,
  shouldHideExpandedParentStatus,
  type LeadSubagentNode,
  type LeadThread,
  visibleLeadHub,
} from "./projectLead.logic";

export function subagentExpansionKey(threadKey: string): string {
  return `subagents:${threadKey}`;
}

export function subagentOwnSection(thread: LeadThread, now: string): boolean {
  return (
    workerDelegationParentRef(thread) !== null &&
    (thread.pinnedAt != null || effectiveSnoozed(thread, { now }))
  );
}

export function planThreadSubagents(input: {
  readonly roots: readonly LeadThread[];
  readonly threads: readonly LeadThread[];
  readonly excludedKeys: ReadonlySet<string>;
  readonly now: string;
  readonly currentThreadKey: string | null;
  readonly expandedById: Readonly<Record<string, boolean>>;
  readonly showAllKeys: ReadonlySet<string>;
}) {
  const { roots, threads, excludedKeys, now, currentThreadKey } = input;
  const rootsByKey = new Set(
    roots.map(projectLeadThreadKey).filter((key) => !excludedKeys.has(key)),
  );
  const parentByChild = new Map<string, string>();
  const childrenByParent = new Map<string, LeadThread[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    if (excludedKeys.has(projectLeadThreadKey(thread)) || subagentOwnSection(thread, now)) continue;
    const parent = workerDelegationParentRef(thread);
    if (parent === null) continue;
    const key = `${parent.environmentId}:${parent.threadId}`;
    parentByChild.set(projectLeadThreadKey(thread), key);
    const children = childrenByParent.get(key);
    if (children) children.push(thread);
    else childrenByParent.set(key, [thread]);
  }

  const displayByParent = new Map<string, VisibleThreadSubagents>();
  const memberKeys = new Set<string>();
  const visited = new Set<string>();
  let routeParentKey: string | null = null;
  const claim = (key: string) => memberKeys.add(key);
  const hasListedParent = (key: string) => {
    const seen = new Set([key]);
    let parent = parentByChild.get(key);
    while (parent !== undefined && !seen.has(parent)) {
      if (rootsByKey.has(parent)) return true;
      seen.add(parent);
      parent = parentByChild.get(parent);
    }
    return false;
  };
  for (const parent of roots) {
    const key = projectLeadThreadKey(parent);
    if (visited.has(key) || excludedKeys.has(key) || hasListedParent(key)) continue;
    if (!childrenByParent.has(key) && !hasUnloadedSubagents(parent)) continue;
    visited.add(key);
    const subagents = buildSubagentNodes(key, 1, childrenByParent, visited, claim);
    const expanded = input.expandedById[subagentExpansionKey(key)] ?? true;
    const display = visibleLeadHub(
      { lead: parent, subagents, projectThreads: [] },
      { currentThreadKey, expanded, showAll: input.showAllKeys.has(key), now },
    );
    if (!display.canExpand) continue;
    displayByParent.set(key, { ...display, expanded });
    if (
      currentThreadKey !== null &&
      display.visibleThreads.some((thread) => projectLeadThreadKey(thread) === currentThreadKey)
    ) {
      routeParentKey = key;
    }
  }
  return { displayByParent, memberKeys, routeParentKey };
}

export type VisibleThreadSubagents = ReturnType<typeof visibleLeadHub> & {
  readonly expanded: boolean;
};

function hasUnloadedSubagents(thread: LeadThread): boolean {
  return (
    (thread.unsettledFinishedSubagentCount ?? 0) > 0 ||
    (thread.unsettledSubagentOutcomes?.done ?? 0) > 0 ||
    (thread.unsettledSubagentOutcomes?.failed ?? 0) > 0
  );
}

export function needsSubagentFamily(parent: LeadThread, display: VisibleThreadSubagents): boolean {
  return display.expanded && (display.hasUnsettledSubthreads || hasUnloadedSubagents(parent));
}

export function sidebarSubagentOptions(node: LeadSubagentNode, parentDepth: number) {
  return {
    kind: "subagent" as const,
    depth: parentDepth + node.depth,
    isInProcessSubagent: node.kind === "in_process",
    finished: node.finished,
    awaitingSettle: node.awaitingSettle,
  };
}

export function hideParentWorkingStatus(
  display: Pick<VisibleThreadSubagents, "expanded" | "visibleThreads">,
): boolean {
  return shouldHideExpandedParentStatus(
    display.expanded,
    display.visibleThreads.some((thread) => {
      const status = resolveLeadThreadListStatus(thread);
      return status === "working" || status === "preparing";
    }),
    false,
  );
}
