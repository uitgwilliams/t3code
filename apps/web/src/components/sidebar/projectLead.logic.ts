import {
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isListedThreadLineage } from "@t3tools/contracts";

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

export function leadMemberRelationship(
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

export function leadMemberNeedsInput(thread: LeadThread): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null
  );
}

export function leadMemberBlocker(thread: LeadThread, hasSchedule: boolean) {
  if (
    thread.settledOverride === "settled" ||
    thread.latestRun?.status !== "completed" ||
    threadRuntimeIsActive(thread.runtime) ||
    isThreadWorking(thread)
  )
    return null;
  if (leadMemberNeedsInput(thread)) return "question";
  if (thread.pullRequests.some((link) => link.snapshot?.state === "open")) return "pull-request";
  return hasSchedule ? "schedule" : null;
}

export function leadMemberOutcome(thread: LeadThread) {
  if (thread.pullRequests.some((link) => link.snapshot?.state === "merged")) return "merged";
  const status: string | undefined = thread.latestRun?.status;
  if (status === "failed" || status === "errored" || status === "interrupted") return "failed";
  if (
    thread.pullRequests.some(
      (link) =>
        link.snapshot?.reviewDecision === "approved" ||
        link.snapshot?.reviewDecision === "changes-requested",
    )
  )
    return "reviewed";
  return "reported";
}

export function compareLeadMembers(a: LeadThread, b: LeadThread) {
  const rank = (thread: LeadThread) =>
    leadMemberNeedsInput(thread) ? 0 : isThreadWorking(thread) ? 1 : 2;
  return rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt);
}

export function splitLeadMembers(threads: readonly LeadThread[]) {
  return {
    active: threads.filter((thread) => thread.settledOverride !== "settled"),
    done: threads
      .filter((thread) => thread.settledOverride === "settled")
      .toSorted((a, b) => (b.settledAt ?? b.updatedAt).localeCompare(a.settledAt ?? a.updatedAt)),
  };
}

export const LEAD_DONE_PAGE_SIZE = 20;

export function visibleLeadMembers(
  members: readonly LeadThread[],
  currentThreadKey: string | null,
  expanded: boolean,
  doneExpanded: boolean,
  doneLimit: number,
) {
  const { active, done } = splitLeadMembers(members);
  const current = (thread: LeadThread) => projectLeadThreadKey(thread) === currentThreadKey;
  return {
    active,
    done,
    visibleActive: active
      .filter((thread) => expanded || current(thread))
      .toSorted(compareLeadMembers),
    visibleDone: done.filter(
      (thread, index) => (expanded && doneExpanded && index < doneLimit) || current(thread),
    ),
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
  activeThreads: readonly LeadThread[];
  workingThreads: readonly LeadThread[];
  now: string;
  folderMode: boolean;
}) {
  const byLead = new Map<string, { lead: LeadThread; members: LeadThread[] }>();
  const memberKeys = new Set<string>();
  const staleProjects = new Set<string>();
  const warnings = new Set<string>();
  const unmanagedKeys = new Set<string>();
  if (input.configuredProjects.length === 0)
    return { byLead, memberKeys, staleProjects, warnings, unmanagedKeys };
  const renderedKeys = new Set(input.renderedThreads.map(projectLeadThreadKey));
  const threadsByKey = new Map(
    input.threads.map((thread) => [projectLeadThreadKey(thread), thread]),
  );
  const leadKeys = new Set<string>();
  const groupsByProject = new Map<string, { lead: LeadThread; members: LeadThread[] }>();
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
      const group = { lead, members: [] };
      byLead.set(key, group);
      groupsByProject.set(projectKey, group);
    }
  }
  if (byLead.size > 0) {
    const inbox = new Set(
      [...input.activeThreads, ...input.workingThreads].map(projectLeadThreadKey),
    );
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
      if (kind === "unmanaged" && input.folderMode) {
        unmanagedKeys.add(key);
        continue;
      }
      if (
        kind === "worker" ||
        (kind === "unmanaged" && (thread.settledOverride === "settled" || inbox.has(key)))
      ) {
        group.members.push(thread);
        memberKeys.add(key);
      }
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
  return { byLead, memberKeys, staleProjects, warnings, unmanagedKeys };
}
