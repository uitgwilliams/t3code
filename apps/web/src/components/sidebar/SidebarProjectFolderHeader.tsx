import { LeadMissingBadge } from "./SidebarLeadGroup";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ContextMenuSource, EnvironmentMachineKind } from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useLocalEnvironmentId, usePrimaryEnvironmentId } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarAggregateRings } from "./SidebarAggregateRings";
import {
  hasAnyAggregateRingCounts,
  summarizeThreadStatusesForAggregate,
} from "./sidebarAggregateRings.logic";

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar for projects without a PM.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  isFirst?: boolean;
  showRule?: boolean;
  leadMissing?: boolean;
  newThreadDisabled?: boolean;
  hosts?: readonly { id: string; name: string; kind: EnvironmentMachineKind }[];
  allThreads: readonly EnvironmentThreadShell[];
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useLocalEnvironmentId();
  const currentLocalEnvironmentId = primaryEnvironmentId ?? localEnvironmentId;
  const { group, collapsed, allThreads } = props;
  const showRule = props.showRule ?? true;
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const collapsedAggregate = collapsed
    ? summarizeThreadStatusesForAggregate(allThreads, { localLastVisitedAtById })
    : null;
  const hasTrailingAccessories =
    Boolean(props.leadMissing) ||
    (collapsedAggregate !== null && hasAnyAggregateRingCounts(collapsedAggregate.counts));
  const visibleHosts = (props.hosts ?? []).filter((host) => host.id !== currentLocalEnvironmentId);
  const hostIcons = visibleHosts.length ? (
    <span className="flex shrink-0 items-center gap-1">
      {visibleHosts.map(({ id, name, kind }) => (
        <SharedTooltipTrigger
          key={id}
          render={<span role="img" aria-label={name} className="inline-flex items-center" />}
          label={name}
        >
          <EnvironmentMachineIcon kind={kind} aria-hidden className="size-3 text-secondary-label" />
        </SharedTooltipTrigger>
      ))}
    </span>
  ) : null;
  return (
    <li
      data-testid="sidebar-project-folder"
      className={cn(
        "group/project-folder relative list-none",
        props.isFirst ? "mt-0.5" : "mt-2.5 first:mt-0.5 max-md:mt-1 max-md:first:mt-0.5",
      )}
    >
      <button
        type="button"
        data-aggregate-row
        data-sidebar-row={rowId}
        data-project-folder={group.projectKey}
        aria-expanded={!collapsed}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2 text-left text-2xs font-semibold tracking-wider text-sidebar-muted-foreground uppercase outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70 max-md:h-11 max-md:text-xs"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-2.75 shrink-0 text-secondary-label", collapsed && "-rotate-90")}
        />
        <span data-aggregate-title-slot className="flex min-w-0 flex-1 items-center gap-1.5">
          {hostIcons}
          <span
            data-aggregate-title
            className="min-w-0 truncate"
            dir={textDirection(group.displayName)}
          >
            {group.displayName}
          </span>{" "}
          <span
            data-testid="sidebar-project-folder-count"
            className="shrink-0 font-medium tracking-normal text-secondary-label tabular-nums"
          >
            <span aria-hidden>{"·\u00a0"}</span>
            {allThreads.length}
          </span>
          <span
            aria-hidden
            data-aggregate-filler
            data-testid={showRule ? "sidebar-project-folder-rule" : undefined}
            className={cn(
              "ms-1 h-px flex-1",
              showRule && "bg-sidebar-border",
              !hasTrailingAccessories &&
                "group-hover/project-folder:me-7 group-focus-within/project-folder:me-7 pointer-coarse:me-7",
            )}
          />
        </span>
        {props.leadMissing ? <LeadMissingBadge /> : null}
        {collapsedAggregate !== null ? (
          <SidebarAggregateRings
            counts={collapsedAggregate.counts}
            memberStates={collapsedAggregate.memberStates}
            measureKey={`${allThreads.length}:${group.displayName}:${visibleHosts.length}`}
            data-testid="sidebar-project-folder-summary"
          />
        ) : null}
        {hasTrailingAccessories ? <span aria-hidden className="w-6 shrink-0" /> : null}
      </button>
      <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/project-folder:pointer-events-auto group-hover/project-folder:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              disabled={props.newThreadDisabled}
              aria-label={gt`New thread in ${{ project: group.displayName }}`}
              onClick={() => props.onNewThread(group)}
            />
          }
          label={
            <>
              <T>
                New thread in <Var>{group.displayName}</Var>
              </T>
            </>
          }
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});
