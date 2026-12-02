import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isListedThreadLineage } from "@t3tools/contracts";
import { resolveSidebarThreadStatus } from "../Sidebar.logic";

export type LeadThread = EnvironmentThreadShell;

export function projectLeadThreadKey(thread: LeadThread): string {
  return `${thread.environmentId}:${thread.id}`;
}

export function resolveProjectLead(
  project: Pick<EnvironmentProject, "id" | "environmentId" | "leadThreadId">,
  threads: readonly LeadThread[],
): LeadThread | undefined {
  if (project.leadThreadId == null) return undefined;
  return threads.find(
    (thread) =>
      thread.id === project.leadThreadId &&
      thread.environmentId === project.environmentId &&
      thread.projectId === project.id &&
      thread.archivedAt === null &&
      thread.deletedAt === null,
  );
}

function leadMemberRelationship(
  lead: LeadThread,
  thread: LeadThread,
): "worker" | "unmanaged" | null {
  if (
    projectLeadThreadKey(lead) === projectLeadThreadKey(thread) ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null
  ) {
    return null;
  }
  if (thread.delegatedFrom != null) {
    return thread.delegatedFrom.threadId === lead.id &&
      thread.delegatedFrom.environmentId === lead.environmentId
      ? "worker"
      : null;
  }
  if (thread.environmentId !== lead.environmentId || thread.projectId !== lead.projectId) {
    return null;
  }
  if (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.parentThreadId === lead.id
  )
    return "worker";
  return isListedThreadLineage(thread.lineage) ? "unmanaged" : null;
}

export function leadMemberKind(lead: LeadThread, thread: LeadThread, now: string) {
  return thread.pinnedAt != null || effectiveSnoozed(thread, { now })
    ? null
    : leadMemberRelationship(lead, thread);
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
      leads.some((lead) => leadMemberRelationship(lead, thread) === "worker")
    )
      ownSection.add(projectLeadThreadKey(thread));
  }
  return ownSection;
}

export const LEAD_MEMBER_PREVIEW_COUNT = 6;

export function countLeadMemberStates(members: readonly LeadThread[]): {
  readonly working: number;
  readonly waiting: number;
  readonly done: number;
} {
  let working = 0;
  let waiting = 0;
  let done = 0;
  for (const thread of members) {
    if (thread.settledOverride === "settled") {
      done += 1;
      continue;
    }
    switch (resolveSidebarThreadStatus(thread)) {
      case "preparing":
      case "working":
        working += 1;
        break;
      case "waiting":
      case "approval":
      case "input":
      case "request":
        waiting += 1;
        break;
      case "ready":
        done += 1;
        break;
    }
  }
  return { working, waiting, done };
}

function leadMemberSortRank(thread: LeadThread): number {
  if (thread.settledOverride === "settled") return 3;
  switch (resolveSidebarThreadStatus(thread)) {
    case "preparing":
    case "working":
      return 0;
    case "waiting":
    case "approval":
    case "input":
    case "request":
      return 1;
    default:
      return 2;
  }
}

function leadMemberSortTimestamp(thread: LeadThread): string {
  return thread.settledOverride === "settled"
    ? (thread.settledAt ?? thread.updatedAt)
    : thread.updatedAt;
}

export function compareLeadMembers(a: LeadThread, b: LeadThread): number {
  return (
    leadMemberSortRank(a) - leadMemberSortRank(b) ||
    leadMemberSortTimestamp(b).localeCompare(leadMemberSortTimestamp(a))
  );
}

export function visibleLeadMembers(
  group: { readonly members: readonly LeadThread[]; readonly workers: readonly LeadThread[] },
  currentThreadKey: string | null,
  expanded: boolean,
  showAll: boolean,
  previewCount = LEAD_MEMBER_PREVIEW_COUNT,
) {
  const retained = (thread: LeadThread) => projectLeadThreadKey(thread) === currentThreadKey;
  const counts = countLeadMemberStates(group.workers);
  if (!expanded) {
    return {
      counts,
      visibleMembers: group.members.filter(retained),
      hiddenCount: 0,
      canShowLess: false,
    };
  }
  const sorted = group.members.toSorted(compareLeadMembers);
  const tail = sorted.slice(previewCount);
  const hidden = tail.filter((thread) => !retained(thread));
  const listsAll = showAll || hidden.length === 0;
  return {
    counts,
    visibleMembers: listsAll
      ? sorted
      : [...sorted.slice(0, previewCount), ...tail.filter(retained)],
    hiddenCount: listsAll ? 0 : hidden.length,
    canShowLess: showAll && hidden.length > 0,
  };
}

export function displayWorkerTitle(leadTitle: string, workerTitle: string): string {
  const short = /^(.+?)\s+PM$/.exec(leadTitle.trim())?.[1];
  if (!short) return workerTitle;
  const prefix = `${short} · `;
  return workerTitle.startsWith(prefix) && workerTitle.slice(prefix.length).trim()
    ? workerTitle.slice(prefix.length)
    : workerTitle;
}

export function planSidebarLeadGroups(input: {
  configuredProjects: readonly EnvironmentProject[];
  threads: readonly LeadThread[];
  renderedThreads: readonly LeadThread[];
  now: string;
  folderMode: boolean;
}) {
  const byLead = new Map<
    string,
    { lead: LeadThread; members: LeadThread[]; workers: LeadThread[] }
  >();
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
  const groupsByProject = new Map<
    string,
    { lead: LeadThread; members: LeadThread[]; workers: LeadThread[] }
  >();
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
      const group = { lead, members: [], workers: [] };
      byLead.set(key, group);
      groupsByProject.set(projectKey, group);
    }
  }
  if (byLead.size > 0) {
    for (const thread of input.threads) {
      const key = projectLeadThreadKey(thread);
      if (leadKeys.has(key)) continue;
      const projectGroup = groupsByProject.get(`${thread.environmentId}:${thread.projectId}`);
      const group =
        thread.delegatedFrom != null
          ? byLead.get(`${thread.delegatedFrom.environmentId}:${thread.delegatedFrom.threadId}`)
          : projectGroup;
      if (!group) continue;
      const kind = leadMemberKind(group.lead, thread, input.now);
      if (kind === null) continue;
      group.members.push(thread);
      memberKeys.add(key);
      if (kind === "worker") group.workers.push(thread);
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
