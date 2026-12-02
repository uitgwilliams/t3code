import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { leaderlessMemberProjects } from "../Sidebar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { compactSidebarTimeLabel } from "./SidebarThreadRow";

const GENERAL_HOST_PREVIEW_COUNT = 3;

export interface GeneralHostSection {
  readonly environmentId: EnvironmentId;
  readonly project: SidebarProjectGroupMember;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly online: boolean;
  readonly lastSeenAt: string | null;
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly hiddenThreads: readonly EnvironmentThreadShell[];
  readonly canShowLess: boolean;
}

export function generalHostShowAllKey(projectKey: string, environmentId: EnvironmentId): string {
  return `${projectKey}:${environmentId}`;
}

export function planGeneralHostSections(input: {
  readonly group: SidebarProjectSnapshot;
  readonly resolvedLeadProjectKeys: ReadonlySet<string>;
  readonly folderThreads: readonly EnvironmentThreadShell[];
  readonly allEnvironmentThreads: readonly EnvironmentThreadShell[];
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly collapsed: boolean;
  readonly showAllHostKeys: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
}): readonly GeneralHostSection[] | null {
  if (input.group.title !== "General") return null;

  const membersByEnv = new Map<EnvironmentId, SidebarProjectGroupMember>();
  for (const project of leaderlessMemberProjects(
    input.group.memberProjects,
    input.resolvedLeadProjectKeys,
  )) {
    if (!membersByEnv.has(project.environmentId)) {
      membersByEnv.set(project.environmentId, project);
    }
  }
  if (membersByEnv.size < 2) return null;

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

  const entries = [...membersByEnv.entries()].map(([environmentId, project]) => {
    const label =
      input.environmentLabelById.get(environmentId) ?? project.environmentLabel ?? environmentId;
    const machineKind = input.environmentMachineById.get(environmentId) ?? "server";
    const online = input.connectedEnvironmentIds.has(environmentId);
    const allThreads = input.folderThreads.filter(
      (thread) => thread.environmentId === environmentId,
    );
    const showAll =
      !input.collapsed &&
      input.showAllHostKeys.has(generalHostShowAllKey(input.group.projectKey, environmentId));

    let threads: readonly EnvironmentThreadShell[];
    let hiddenThreads: readonly EnvironmentThreadShell[];
    let canShowLess: boolean;

    if (input.collapsed) {
      threads = allThreads.filter(retained);
      hiddenThreads = [];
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

    return {
      environmentId,
      project,
      label,
      machineKind,
      online,
      lastSeenAt: newestByEnv.get(environmentId)?.timestamp ?? null,
      allThreads,
      threads,
      hiddenThreads,
      canShowLess,
    } satisfies GeneralHostSection;
  });

  const hostOrderRank = (host: GeneralHostSection) => {
    if (host.environmentId === input.primaryEnvironmentId) return 0;
    if (host.machineKind === "server") return 1;
    if (host.machineKind === "laptop") return 2;
    return 3;
  };

  return entries.toSorted(
    (left, right) =>
      hostOrderRank(left) - hostOrderRank(right) || left.label.localeCompare(right.label),
  );
}

export const SidebarGeneralHostHeader = memo(function SidebarGeneralHostHeader(props: {
  host: GeneralHostSection;
  onNewThread: (project: SidebarProjectGroupMember) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const { host } = props;

  const offlineStatusLabel = (() => {
    if (host.online) return null;
    if (host.lastSeenAt === null) {
      return gt("Offline");
    }
    const age = compactSidebarTimeLabel(host.lastSeenAt, Date.parse(`${nowMinute}:00.000Z`), m);
    if (!age) {
      return gt("Offline");
    }
    if (age === m(msg("now", { $context: "relative time" }))) {
      return gt("Offline · seen just now");
    }
    return gt("Offline · seen {age} ago", { age });
  })();

  return (
    <li
      data-testid="sidebar-general-host-header"
      data-environment-id={host.environmentId}
      data-offline={host.online ? undefined : "true"}
      className="ms-5.5 list-none border-s border-sidebar-border ps-1 pt-1 first:pt-0"
    >
      <div className="flex h-7 items-center gap-1.5 px-2 text-xs">
        <EnvironmentMachineIcon
          kind={host.machineKind}
          aria-hidden
          className="size-3.5 shrink-0 text-sidebar-muted-foreground"
        />
        <span
          className={cn(
            "shrink-0 font-semibold",
            host.online ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
          )}
        >
          {host.label}
        </span>
        {host.online ? (
          <span className="inline-flex min-w-0 flex-1 items-center gap-1 truncate text-2xs font-normal text-sidebar-muted-foreground">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
            {gt("Online")}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-2xs font-normal text-warning-foreground">
            {offlineStatusLabel}
          </span>
        )}
        <span className="ms-auto shrink-0">
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="secondary"
                disabled={!host.online}
                aria-label={gt("New chat on {host}", { host: host.label })}
                onClick={() => props.onNewThread(host.project)}
              />
            }
            label={host.online ? gt("New chat") : gt("{host} is offline", { host: host.label })}
          >
            <PlusIcon aria-hidden />
          </SharedTooltipTrigger>
        </span>
      </div>
    </li>
  );
});
