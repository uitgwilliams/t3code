import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type GeneralHostSection } from "./generalFolder.logic";
import {
  SIDEBAR_FOLDER_DOT_CLASS_NAME,
  SIDEBAR_FOLDER_DOT_LABEL,
} from "./SidebarProjectFolderHeader";
import { compactSidebarTimeLabel } from "./SidebarThreadRow";

export {
  consolidateGeneralFolderGroups,
  type GeneralHostSection,
  generalHostShowAllKey,
  isGeneralFolderGroup,
  planGeneralHostSections,
  resolveGeneralPinTargetMembers,
} from "./generalFolder.logic";

export function generalHostExpansionKey(environmentId: EnvironmentId): string {
  return `general-host:${environmentId}`;
}

export function sidebarGeneralHostRowId(projectKey: string, environmentId: EnvironmentId): string {
  return `general-host:${projectKey}:${environmentId}`;
}

export const SidebarGeneralHostHeader = memo(function SidebarGeneralHostHeader(props: {
  rowId: string;
  parentRowId: string;
  host: GeneralHostSection;
  collapsed: boolean;
  onToggle: () => void;
  onNewThread: (project: SidebarProjectGroupMember) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const { host, collapsed } = props;

  const dot =
    host.hiddenThreads.length > 0
      ? resolveSidebarFolderDot(
          host.hiddenThreads.map((thread) => ({
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              localLastVisitedAtById[
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
              ],
            ),
          })),
        )
      : null;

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
      <div className="flex h-7 items-center gap-1 text-xs">
        <button
          type="button"
          data-sidebar-row={props.rowId}
          data-sidebar-parent={props.parentRowId}
          aria-expanded={!collapsed}
          onClick={props.onToggle}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-2 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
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
          {dot ? (
            <span
              data-host-status-dot={dot}
              className={cn("size-1.5 shrink-0 rounded-full", SIDEBAR_FOLDER_DOT_CLASS_NAME[dot])}
            >
              <span className="sr-only">{m(SIDEBAR_FOLDER_DOT_LABEL[dot])}</span>
            </span>
          ) : null}
          {collapsed && host.allThreads.length > 0 ? (
            <span
              data-testid="sidebar-general-host-count"
              className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground"
            >
              {host.allThreads.length}
            </span>
          ) : null}
        </button>
        {host.project.archivedAt == null ? (
          <span className="shrink-0 pe-2">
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
        ) : null}
      </div>
    </li>
  );
});
