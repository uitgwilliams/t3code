import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  getThreadSortTimestamp,
  resolveThreadActivityTimestamp,
  sortThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import type { SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type { EnvironmentId, EnvironmentMachineKind, ScopedProjectRef } from "@t3tools/contracts";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import { leaderlessMemberProjects } from "../Sidebar.logic";

const GENERAL_HOST_PREVIEW_COUNT = 10;
const GENERAL_PROJECT_TITLE = "General";

export function generalThreadAgeTimestamp(
  thread: EnvironmentThreadShell,
  sortOrder: SidebarThreadSortOrder,
): string | null {
  const timestamp = getThreadSortTimestamp(thread, sortOrder);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

export function isGeneralProject(project: Pick<Project, "title" | "isScratch">): boolean {
  return project.isScratch === true || project.title === GENERAL_PROJECT_TITLE;
}

export function resolveGeneralNewThreadTarget<
  T extends Pick<Project, "environmentId" | "id" | "title" | "isScratch" | "archivedAt">,
>(input: {
  readonly candidates: readonly T[];
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId?: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly ledProjectKeys?: ReadonlySet<string>;
}): T | null {
  const activeConnected = input.candidates.filter(
    (project) =>
      project.archivedAt == null &&
      isGeneralProject(project) &&
      input.connectedEnvironmentIds.has(project.environmentId) &&
      (input.ledProjectKeys === undefined ||
        !input.ledProjectKeys.has(`${project.environmentId}:${project.id}`)),
  );
  if (activeConnected.length === 0) return null;
  if (input.defaultEnvironmentId !== null) {
    const onDefault = activeConnected.find(
      (project) => project.environmentId === input.defaultEnvironmentId,
    );
    if (onDefault !== undefined) return onDefault;
  }
  if (input.primaryEnvironmentId != null) {
    const onPrimary = activeConnected.find(
      (project) => project.environmentId === input.primaryEnvironmentId,
    );
    if (onPrimary !== undefined) return onPrimary;
  }
  return activeConnected[0] ?? null;
}

export type GeneralNewThreadPlan<T> =
  | { readonly kind: "project"; readonly project: T }
  | { readonly kind: "open-scratch"; readonly environmentId: EnvironmentId };

type GeneralLeadThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "archivedAt" | "deletedAt"
>;

// Matches resolveProjectLead without pulling the heavy @t3tools/client-runtime/state/threads barrel into pure logic.
function hasActiveProjectLead(
  project: Pick<Project, "environmentId" | "id" | "leadThreadId">,
  threads: readonly GeneralLeadThread[],
): boolean {
  if (project.leadThreadId == null) return false;
  return threads.some(
    (thread) =>
      thread.id === project.leadThreadId &&
      thread.environmentId === project.environmentId &&
      thread.projectId === project.id &&
      thread.archivedAt === null &&
      thread.deletedAt === null,
  );
}

function resolveLedProjectKeys(
  projects: readonly Pick<Project, "environmentId" | "id" | "leadThreadId">[],
  threads: readonly GeneralLeadThread[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const project of projects) {
    if (hasActiveProjectLead(project, threads)) {
      keys.add(`${project.environmentId}:${project.id}`);
    }
  }
  return keys;
}

/**
 * Picks where a new General thread should open: prefer the default host (creating scratch there
 * before falling back), then an existing reachable General project, then a reachable fallback host
 * that can create scratch.
 */
export function planGeneralNewThread<
  T extends Pick<
    Project,
    "environmentId" | "id" | "title" | "isScratch" | "archivedAt" | "leadThreadId"
  >,
>(input: {
  readonly candidates: readonly T[];
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId?: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly canCreateScratchOn?: (environmentId: EnvironmentId) => boolean;
  readonly threads: readonly GeneralLeadThread[];
}): GeneralNewThreadPlan<T> | null {
  const ledProjectKeys = resolveLedProjectKeys(input.candidates, input.threads);
  const hasActiveGeneralOn = (environmentId: EnvironmentId) =>
    input.candidates.some(
      (project) =>
        project.environmentId === environmentId &&
        project.archivedAt == null &&
        isGeneralProject(project),
    );
  const canOpenScratchOn = (environmentId: EnvironmentId) =>
    input.connectedEnvironmentIds.has(environmentId) &&
    !hasActiveGeneralOn(environmentId) &&
    input.canCreateScratchOn?.(environmentId) === true;

  if (
    input.defaultEnvironmentId !== null &&
    input.connectedEnvironmentIds.has(input.defaultEnvironmentId)
  ) {
    const onDefault = resolveGeneralNewThreadTarget({
      candidates: input.candidates.filter(
        (candidate) => candidate.environmentId === input.defaultEnvironmentId,
      ),
      defaultEnvironmentId: input.defaultEnvironmentId,
      connectedEnvironmentIds: input.connectedEnvironmentIds,
      ledProjectKeys,
    });
    if (onDefault !== null) {
      return { kind: "project", project: onDefault };
    }
    if (canOpenScratchOn(input.defaultEnvironmentId)) {
      return { kind: "open-scratch", environmentId: input.defaultEnvironmentId };
    }
  }

  const existingFallback = resolveGeneralNewThreadTarget({
    candidates: input.candidates,
    defaultEnvironmentId: input.defaultEnvironmentId,
    ...(input.primaryEnvironmentId !== undefined
      ? { primaryEnvironmentId: input.primaryEnvironmentId }
      : {}),
    connectedEnvironmentIds: input.connectedEnvironmentIds,
    ledProjectKeys,
  });
  if (existingFallback !== null) {
    return { kind: "project", project: existingFallback };
  }

  if (input.canCreateScratchOn) {
    const fallbackHosts: EnvironmentId[] = [];
    if (input.primaryEnvironmentId != null) {
      fallbackHosts.push(input.primaryEnvironmentId);
    }
    for (const environmentId of input.connectedEnvironmentIds) {
      if (!fallbackHosts.includes(environmentId)) {
        fallbackHosts.push(environmentId);
      }
    }
    for (const environmentId of fallbackHosts) {
      if (canOpenScratchOn(environmentId)) {
        return { kind: "open-scratch", environmentId };
      }
    }
  }

  return null;
}

export interface GeneralHostSection {
  readonly environmentId: EnvironmentId;
  readonly project: SidebarProjectGroupMember;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly online: boolean;
  readonly lastSeenAt: string | null;
  readonly collapsed: boolean;
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly hiddenThreads: readonly EnvironmentThreadShell[];
  readonly canShowLess: boolean;
}

export function isGeneralFolderGroup(
  group: Pick<SidebarProjectSnapshot, "displayName" | "isScratch">,
): boolean {
  return group.isScratch === true || group.displayName === GENERAL_PROJECT_TITLE;
}

export function consolidateGeneralFolderGroups(
  groups: readonly SidebarProjectSnapshot[],
  primaryEnvironmentId: EnvironmentId | null,
): readonly SidebarProjectSnapshot[] {
  const generalGroups = groups.filter((group) => isGeneralFolderGroup(group));
  if (generalGroups.length < 2) {
    return groups;
  }

  const activeGeneralGroups = generalGroups.filter((group) => !group.archived);
  const archivedGeneralGroups = generalGroups.filter((group) => group.archived);
  const representativePool =
    activeGeneralGroups.length > 0 ? activeGeneralGroups : archivedGeneralGroups;

  const representative =
    (primaryEnvironmentId !== null
      ? representativePool.find(
          (group) =>
            group.environmentId === primaryEnvironmentId ||
            group.memberProjects.some((member) => member.environmentId === primaryEnvironmentId),
        )
      : undefined) ?? representativePool[0]!;

  const orderedGeneralGroups = [
    representative,
    ...activeGeneralGroups.filter((group) => group !== representative),
    ...archivedGeneralGroups.filter((group) => group !== representative),
  ];

  const memberProjects: SidebarProjectGroupMember[] = [];
  const seenMembers = new Set<string>();
  const memberProjectRefs: ScopedProjectRef[] = [];
  const seenRefs = new Set<string>();

  for (const group of orderedGeneralGroups) {
    for (const member of group.memberProjects) {
      const key = `${member.environmentId}:${member.id}`;
      if (seenMembers.has(key)) continue;
      seenMembers.add(key);
      memberProjects.push(member);
    }
    for (const ref of group.memberProjectRefs) {
      const key = `${ref.environmentId}:${ref.projectId}`;
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      memberProjectRefs.push(ref);
    }
  }

  const hasLocal =
    primaryEnvironmentId !== null &&
    memberProjects.some((member) => member.environmentId === primaryEnvironmentId);
  const remoteMembers =
    primaryEnvironmentId !== null
      ? memberProjects.filter((member) => member.environmentId !== primaryEnvironmentId)
      : [];
  const hasRemote = remoteMembers.length > 0;
  const remoteEnvironmentLabels = remoteMembers
    .flatMap((member) => (member.environmentLabel ? [member.environmentLabel] : []))
    .filter((label, index, labels) => labels.indexOf(label) === index);
  const groupsWithRemote = orderedGeneralGroups.filter(
    (group) => group.environmentPresence !== "local-only",
  );
  const allRemoteMembersAreDesktopLocal =
    groupsWithRemote.length > 0 &&
    groupsWithRemote.every((group) => group.allRemoteMembersAreDesktopLocal);
  const allRemoteMembersAreWsl =
    groupsWithRemote.length > 0 && groupsWithRemote.every((group) => group.allRemoteMembersAreWsl);

  const generalTitle =
    orderedGeneralGroups.find((group) => group.displayName === GENERAL_PROJECT_TITLE)
      ?.displayName ?? representative.title;
  const merged: SidebarProjectSnapshot = {
    ...representative,
    title: generalTitle,
    displayName: generalTitle,
    groupedProjectCount: memberProjects.length,
    environmentPresence: hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only",
    allRemoteMembersAreDesktopLocal,
    allRemoteMembersAreWsl,
    memberProjects,
    memberProjectRefs,
    remoteEnvironmentLabels,
    pinned: memberProjects.some((member) => member.pinnedAt != null),
    archived: activeGeneralGroups.length === 0,
  };

  const mergedSet = new Set(generalGroups);
  let inserted = false;
  const consolidated: SidebarProjectSnapshot[] = [];
  for (const group of groups) {
    if (!mergedSet.has(group)) {
      consolidated.push(group);
      continue;
    }
    if (!inserted) {
      consolidated.push(merged);
      inserted = true;
    }
  }
  return consolidated;
}

export function resolveGeneralPinTargetMembers(
  group: Pick<SidebarProjectSnapshot, "memberProjects">,
  pinned: boolean,
): readonly SidebarProjectGroupMember[] {
  if (!pinned) {
    return group.memberProjects.filter((member) => member.pinnedAt != null);
  }
  const activeMembers = group.memberProjects.filter((member) => member.archivedAt == null);
  const pool = activeMembers.length > 0 ? activeMembers : group.memberProjects;
  return pool.filter((member) => member.pinnedAt == null);
}

export function generalHostShowAllKey(projectKey: string, environmentId: EnvironmentId): string {
  return `${projectKey}:${environmentId}`;
}

export function planGeneralHostSections(input: {
  readonly group: SidebarProjectSnapshot;
  readonly resolvedLeadProjectKeys: ReadonlySet<string>;
  readonly folderThreads: readonly EnvironmentThreadShell[];
  readonly sortOrder?: SidebarThreadSortOrder;
  readonly allEnvironmentThreads: readonly EnvironmentThreadShell[];
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly collapsed: boolean;
  readonly isHostCollapsed?: (environmentId: EnvironmentId) => boolean;
  readonly showAllHostKeys: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
}): readonly GeneralHostSection[] | null {
  if (!isGeneralFolderGroup(input.group)) return null;

  const membersByEnv = new Map<EnvironmentId, SidebarProjectGroupMember>();
  for (const project of leaderlessMemberProjects(
    input.group.memberProjects,
    input.resolvedLeadProjectKeys,
  )) {
    const existing = membersByEnv.get(project.environmentId);
    if (existing === undefined || (existing.archivedAt != null && project.archivedAt == null)) {
      membersByEnv.set(project.environmentId, project);
    }
  }
  if (membersByEnv.size === 0) return [];

  const threadsByEnv = new Map<EnvironmentId, EnvironmentThreadShell[]>();
  for (const thread of input.folderThreads) {
    if (!membersByEnv.has(thread.environmentId)) continue;
    const bucket = threadsByEnv.get(thread.environmentId);
    if (bucket === undefined) {
      threadsByEnv.set(thread.environmentId, [thread]);
    } else {
      bucket.push(thread);
    }
  }

  const newestByEnv = new Map<EnvironmentId, { timestamp: string; ms: number }>();
  for (const thread of input.allEnvironmentThreads) {
    if (!membersByEnv.has(thread.environmentId)) continue;
    const timestamp = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
    const ms = Date.parse(timestamp);
    if (!Number.isFinite(ms)) continue;
    const previous = newestByEnv.get(thread.environmentId);
    if (previous === undefined || ms > previous.ms) {
      newestByEnv.set(thread.environmentId, { timestamp, ms });
    }
  }

  const retained = (thread: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === input.routeRowThreadKey;

  const entries: GeneralHostSection[] = [];
  for (const [environmentId, project] of membersByEnv) {
    const unsortedThreads = threadsByEnv.get(environmentId) ?? [];
    const allThreads = input.sortOrder
      ? sortThreads(unsortedThreads, input.sortOrder)
      : unsortedThreads;
    if (allThreads.length === 0) continue;

    const label =
      input.environmentLabelById.get(environmentId) ?? project.environmentLabel ?? environmentId;
    const machineKind = input.environmentMachineById.get(environmentId) ?? "server";
    const online = input.connectedEnvironmentIds.has(environmentId);
    const hostCollapsed =
      !input.collapsed && threadsByEnv.size > 1 && input.isHostCollapsed?.(environmentId) === true;
    const showAll =
      !input.collapsed &&
      input.showAllHostKeys.has(generalHostShowAllKey(input.group.projectKey, environmentId));

    let threads: readonly EnvironmentThreadShell[];
    let hiddenThreads: readonly EnvironmentThreadShell[];
    let canShowLess: boolean;

    if (input.collapsed || hostCollapsed) {
      threads = allThreads.filter(retained);
      hiddenThreads = hostCollapsed ? allThreads.filter((thread) => !retained(thread)) : [];
      canShowLess = false;
    } else {
      const tail = allThreads.slice(GENERAL_HOST_PREVIEW_COUNT);
      const hidden = tail.filter((thread) => !retained(thread));
      const listsAll = showAll || hidden.length === 0;
      threads = listsAll
        ? allThreads
        : [...allThreads.slice(0, GENERAL_HOST_PREVIEW_COUNT), ...tail.filter(retained)];
      hiddenThreads = listsAll ? [] : hidden;
      canShowLess = showAll && hidden.length > 0;
    }

    entries.push({
      environmentId,
      project,
      label,
      machineKind,
      online,
      lastSeenAt: newestByEnv.get(environmentId)?.timestamp ?? null,
      collapsed: hostCollapsed,
      allThreads,
      threads,
      hiddenThreads,
      canShowLess,
    });
  }
  if (entries.length === 0) return [];

  const preferredEnvironmentId =
    input.defaultEnvironmentId !== undefined
      ? input.defaultEnvironmentId
      : input.primaryEnvironmentId;
  const hostOrderRank = (host: GeneralHostSection) => {
    if (host.environmentId === preferredEnvironmentId) return 0;
    if (host.machineKind === "server") return 1;
    if (host.machineKind === "laptop") return 2;
    return 3;
  };

  return entries.toSorted(
    (left, right) =>
      hostOrderRank(left) - hostOrderRank(right) || left.label.localeCompare(right.label),
  );
}
