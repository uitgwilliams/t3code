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
    (thread.delegatedFrom &&
      "role" in thread.delegatedFrom &&
      thread.delegatedFrom.role === "review") ||
    ("role" in thread.lineage && thread.lineage.role === "review")
  )
    return "reviewed";
  return "reported";
}

export function compareLeadMembers(
  a: LeadThread,
  b: LeadThread,
  hasSchedule: (thread: LeadThread) => boolean,
) {
  const rank = (thread: LeadThread) =>
    leadMemberBlocker(thread, hasSchedule(thread)) !== null
      ? 2
      : leadMemberNeedsInput(thread)
        ? 0
        : isThreadWorking(thread)
          ? 1
          : 3;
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
  if (input.configuredProjects.length === 0) return { byLead, memberKeys, staleProjects, warnings };
  const renderedKeys = new Set(input.renderedThreads.map(projectLeadThreadKey));
  const leads = input.configuredProjects.flatMap((project) => {
    const lead = resolveProjectLead(project, input.threads);
    if (lead) return [lead];
    staleProjects.add(`${project.environmentId}:${project.id}`);
    return [];
  });
  const leadKeys = new Set(leads.map(projectLeadThreadKey));
  const inbox = new Set(
    [...input.activeThreads, ...input.workingThreads].map(projectLeadThreadKey),
  );
  for (const lead of leads) {
    const key = projectLeadThreadKey(lead);
    if (!renderedKeys.has(key)) continue;
    const members = input.threads.filter((thread) => {
      const kind = leadMemberKind(lead, thread, input.now);
      const threadKey = projectLeadThreadKey(thread);
      return (
        kind !== null &&
        !leadKeys.has(threadKey) &&
        (kind === "worker" || thread.settledOverride === "settled" || inbox.has(threadKey))
      );
    });
    byLead.set(key, { lead, members });
    for (const member of members) memberKeys.add(projectLeadThreadKey(member));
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
