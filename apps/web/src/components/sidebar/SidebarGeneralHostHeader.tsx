import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { useUiStateStore } from "../../uiStateStore";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type GeneralHostSection } from "./generalFolder.logic";
import { SidebarAggregateRings } from "./SidebarAggregateRings";
import { summarizeThreadStatusesForAggregate } from "./sidebarAggregateRings.logic";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";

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

function useGeneralHostConnection(host: GeneralHostSection) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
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
    if (connectionState === "connecting") return gt`Connecting`;
    if (connectionState === "reconnecting") return gt`Reconnecting`;
    if (host.lastSeenAt === null) {
      return gt`Offline`;
    }
    const age = formatCompactRelativeTime(host.lastSeenAt, m, Date.parse(`${nowMinute}:00.000Z`));
    if (!age) {
      return gt`Offline`;
    }
    if (age === m(msg({ context: "relative time" })`now`)) {
      return gt`Offline · seen just now`;
    }
    return gt`Offline · seen ${{ age }} ago`;
  })();

  return { offline: connectionState === "offline", connectionStatusLabel };
}

export const SidebarGeneralHostHeader = memo(function SidebarGeneralHostHeader(props: {
  rowId: string;
  parentRowId: string;
  host: GeneralHostSection;
  hasTopGap: boolean;
  onToggle: () => void;
  canStartNewThread: boolean;
  onNewThread: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const { host } = props;
  const { collapsed } = host;
  const { offline, connectionStatusLabel } = useGeneralHostConnection(host);
  const collapsedAggregate = collapsed
    ? summarizeThreadStatusesForAggregate(host.allThreads, { localLastVisitedAtById })
    : null;

  const composeLabel = host.online
    ? gt`New thread on ${{ host: host.label }}`
    : gt`${{ host: host.label }} is offline`;
  const composeDisabled = !host.online || !props.canStartNewThread;
  const composeButton = (
    <Button
      size="icon-micro"
      variant="ghost-muted"
      data-sidebar-action-for={props.rowId}
      data-testid="sidebar-general-host-new-thread"
      aria-label={composeLabel}
      disabled={composeDisabled}
      onClick={() => props.onNewThread(host.environmentId)}
    >
      <PlusIcon aria-hidden />
    </Button>
  );

  return (
    <li
      data-testid="sidebar-general-host-header"
      data-environment-id={host.environmentId}
      data-offline={offline ? "true" : undefined}
      className={cn("list-none", props.hasTopGap && "pt-2")}
    >
      <div className="group/general-host relative flex h-5.5 max-md:h-11 items-center text-xs">
        <button
          type="button"
          data-aggregate-row
          data-sidebar-row={props.rowId}
          data-sidebar-parent={props.parentRowId}
          aria-expanded={!collapsed}
          onClick={props.onToggle}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-2 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground",
              collapsed && "-rotate-90",
            )}
          />
          <span
            data-aggregate-title-slot
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
          >
            <span
              data-aggregate-title
              className={cn(
                "min-w-0 truncate",
                offline
                  ? "font-normal text-sidebar-muted-foreground"
                  : "font-normal text-sidebar-foreground/72",
              )}
            >
              {host.label}
            </span>
            {connectionStatusLabel !== null ? (
              <span className="min-w-0 shrink truncate text-2xs font-normal text-sidebar-muted-foreground">
                {connectionStatusLabel}
              </span>
            ) : null}
          </span>
          {collapsedAggregate !== null ? (
            <SidebarAggregateRings
              counts={collapsedAggregate.counts}
              memberStates={collapsedAggregate.memberStates}
              measureKey={`${host.allThreads.length}:${host.label}:${connectionStatusLabel ?? ""}`}
              data-testid="sidebar-general-host-summary"
            />
          ) : null}
          {collapsed && host.allThreads.length > 0 ? (
            <span
              data-testid="sidebar-general-host-count"
              className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground"
            >
              {host.allThreads.length}
            </span>
          ) : null}
          <span aria-hidden className="w-6 shrink-0" />
        </button>
        <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/general-host:pointer-events-auto group-hover/general-host:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
          <SharedTooltipTrigger
            render={
              composeDisabled ? <span className="inline-flex">{composeButton}</span> : composeButton
            }
            label={composeLabel}
          />
        </span>
      </div>
    </li>
  );
});
