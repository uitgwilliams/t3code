import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { ChevronDownIcon, PinIcon, PlusIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { memo, useState } from "react";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { LeadMissingBadge } from "./SidebarLeadGroup";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useLocalEnvironmentId, usePrimaryEnvironmentId } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SidebarAggregateRings } from "./SidebarAggregateRings";
import {
  hasAnyAggregateRingCounts,
  summarizeThreadStatusesForAggregate,
} from "./sidebarAggregateRings.logic";

const PROJECT_DRAG_TYPE = "application/x-t3-project-folder";

function folderSection(group: SidebarProjectSnapshot) {
  return group.archived ? "archived" : group.pinned ? "pinned" : "open";
}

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
  onDragProject?: ((key: string | null) => void) | undefined;
  draggedProject?: SidebarProjectSnapshot | undefined;
  onDropProject?: ((group: SidebarProjectSnapshot) => void) | undefined;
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
  const [dragOver, setDragOver] = useState(false);
  const [cutOffName, setCutOffName] = useState<string | null>(null);
  const canDrop =
    props.onDragProject &&
    props.draggedProject &&
    props.draggedProject !== group &&
    folderSection(props.draggedProject) === folderSection(group);
  if (dragOver && !canDrop) setDragOver(false);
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
        draggable={!!props.onDragProject}
        onDragStart={(event) => {
          event.dataTransfer.setData(PROJECT_DRAG_TYPE, "");
          event.dataTransfer.effectAllowed = "move";
          props.onDragProject?.(group.projectKey);
        }}
        onDragEnd={() => props.onDragProject?.(null)}
        onDragOver={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
          setDragOver(false);
        }}
        onDrop={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          setDragOver(false);
          props.onDropProject?.(group);
        }}
        data-thread-move-over={dragOver ? "" : undefined}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-7 w-full cursor-pointer [&[draggable=true]]:cursor-grab items-center gap-1.5 rounded-(--control-radius) px-2 text-left text-xs font-medium text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70 max-md:h-11 max-md:text-sm"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 text-secondary-label", collapsed && "-rotate-90")}
        />
        <span data-aggregate-title-slot className="flex min-w-0 flex-1 items-center gap-1.5">
          {hostIcons}
          <SharedTooltipTrigger
            render={
              <span
                ref={(name) => {
                  if (name === null) return;
                  return observeResize(name, () =>
                    setCutOffName(name.scrollWidth > name.clientWidth ? group.displayName : null),
                  );
                }}
                data-aggregate-title
                className="min-w-0 truncate"
                dir={textDirection(group.displayName)}
              />
            }
            label={group.displayName}
            align="start"
            disabled={cutOffName !== group.displayName}
          >
            {group.displayName}
          </SharedTooltipTrigger>{" "}
          {group.pinned ? (
            <PinIcon
              aria-label={gt`Pinned`}
              role="img"
              className="size-3 shrink-0 text-secondary-label"
            />
          ) : null}
          <span
            data-testid="sidebar-project-folder-count"
            className="shrink-0 font-normal text-secondary-label tabular-nums"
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
