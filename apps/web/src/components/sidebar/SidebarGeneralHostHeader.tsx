import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hasUnseenRunFailure } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  PlusIcon,
} from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { environmentPresentations } from "../../state/presentation";
import { useUiStateStore } from "../../uiStateStore";
import {
  hasUnseenCompletion,
  resolveSidebarFolderDot,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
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

  let working = 0;
  let waiting = 0;
  let failed = 0;
  let done = 0;
  for (const thread of host.allThreads) {
    const withVisited = {
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    };
    switch (resolveSidebarRowStatus(withVisited)) {
      case "preparing":
      case "working":
        working += 1;
        break;
      case "approval":
      case "input":
      case "request":
      case "limited":
        waiting += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "waiting":
        if (withVisited.runtime?.status === "running" && withVisited.blockedOnThreadWait === true) {
          waiting += 1;
        } else if (hasUnseenRunFailure(withVisited)) {
          failed += 1;
        } else if (hasUnseenCompletion(withVisited)) {
          done += 1;
        }
        break;
      case "ready":
        if (hasUnseenRunFailure(withVisited)) {
          failed += 1;
        } else if (hasUnseenCompletion(withVisited)) {
          done += 1;
        }
        break;
      default:
        break;
    }
  }

  const countItems = [
    working > 0
      ? {
          key: "working",
          count: working,
          label: gt("{count} working", { count: working }),
          Icon: CircleDashedIcon,
          iconClassName: "text-info-foreground",
        }
      : null,
    waiting > 0
      ? {
          key: "waiting",
          count: waiting,
          label: gt("{count} waiting", { count: waiting }),
          Icon: CircleAlertIcon,
          iconClassName: "text-warning-foreground",
        }
      : null,
    done > 0
      ? {
          key: "done",
          count: done,
          label: gt("{count} done", { count: done }),
          Icon: CircleCheckIcon,
          iconClassName: "text-success-foreground",
        }
      : null,
    failed > 0
      ? {
          key: "failed",
          count: failed,
          label: gt("{count} failed", { count: failed }),
          Icon: CircleAlertIcon,
          iconClassName: "text-error-foreground",
        }
      : null,
  ].filter((item) => item !== null);

  const statusSummary =
    countItems.length > 0 ? (
      <span
        data-testid="sidebar-general-host-summary"
        className="inline-flex shrink-0 items-center gap-2 text-xs tabular-nums text-sidebar-muted-foreground"
      >
        {countItems.map(({ key, count, label, Icon, iconClassName }) => (
          <SharedTooltipTrigger
            key={key}
            render={
              <span role="img" aria-label={label} className="inline-flex items-center gap-0.75" />
            }
            label={label}
          >
            <Icon className={cn("size-3 shrink-0", iconClassName)} aria-hidden />
            <span>{count}</span>
          </SharedTooltipTrigger>
        ))}
      </span>
    ) : null;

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

  const connectionPhase = useAtomValue(
    environmentPresentations.connectionPhaseAtom(host.environmentId),
  );
  const connectionState = host.online
    ? "online"
    : connectionPhase === "connecting"
      ? "connecting"
      : connectionPhase === "reconnecting"
        ? "reconnecting"
        : "offline";

  const connectionStatusLabel = (() => {
    if (connectionState === "online") return null;
    if (connectionState === "connecting") return gt("Connecting");
    if (connectionState === "reconnecting") return gt("Reconnecting");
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
      data-offline={connectionState === "offline" ? "true" : undefined}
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
              "min-w-0 truncate font-semibold",
              host.online ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
            )}
          >
            {host.label}
          </span>
          {connectionStatusLabel === null ? (
            <span className="min-w-0 flex-1" />
          ) : (
            <span className="min-w-0 flex-1 truncate text-2xs font-normal text-sidebar-muted-foreground">
              {connectionStatusLabel}
            </span>
          )}
          {statusSummary}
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
              label={
                connectionState === "online"
                  ? gt("New chat")
                  : connectionState === "connecting"
                    ? gt("Connecting")
                    : connectionState === "reconnecting"
                      ? gt("Reconnecting")
                      : gt("{host} is offline", { host: host.label })
              }
            >
              <PlusIcon aria-hidden />
            </SharedTooltipTrigger>
          </span>
        ) : null}
      </div>
    </li>
  );
});
