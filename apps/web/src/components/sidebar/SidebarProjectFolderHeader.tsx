import { LeadMissingBadge } from "./SidebarLeadGroup";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { ContextMenuSource, EnvironmentMachineKind } from "@t3tools/contracts";
import { ChevronDownIcon, FolderIcon, SquarePenIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { compactSidebarTimeLabel } from "./SidebarThreadRow";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg(", needs you", { $context: "project folder status, read after its name" }),
  failed: msg(", failed", { $context: "project folder status, read after its name" }),
  unread: msg(", done", { $context: "project folder status, read after its name" }),
  working: msg(", working", { $context: "project folder status, read after its name" }),
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

function ProjectFolderSubtitle(props: { count: number; newestTimestamp: string | null }) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const m = useMessages();
  const age =
    props.newestTimestamp === null
      ? ""
      : compactSidebarTimeLabel(props.newestTimestamp, Date.parse(`${nowMinute}:00.000Z`), m);
  if (age) {
    return (
      <>
        {gt(
          "{count, plural, one {{count} thread · newest {age}} other {{count} threads · newest {age}}}",
          { count: props.count, age },
        )}
      </>
    );
  }
  return (
    <>
      {gt("{count, plural, one {{count} thread} other {{count} threads}}", {
        count: props.count,
      })}
    </>
  );
}

/**
 * A project folder in the boring sidebar for projects without a PM.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  leadMissing?: boolean;
  newThreadDisabled?: boolean;
  showFolderIcon?: boolean;
  hideSubtitle?: boolean;
  hideCount?: boolean;
  hosts?: readonly { id: string; name: string; kind: EnvironmentMachineKind }[];
  allThreads: readonly EnvironmentThreadShell[];
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, allThreads, hiddenThreads } = props;
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const dot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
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
  const totalCount = allThreads.length;
  let newestTimestamp: string | null = null;
  if (!props.hideSubtitle) {
    let newestMs = Number.NEGATIVE_INFINITY;
    for (const thread of allThreads) {
      const timestamp = resolveThreadActivityTimestamp(thread);
      if (timestamp === null) continue;
      const ms = Date.parse(timestamp);
      if (Number.isFinite(ms) && ms > newestMs) {
        newestMs = ms;
        newestTimestamp = timestamp;
      }
    }
  }
  const hostIcons = props.hosts?.length ? (
    <span
      className={cn(
        "flex shrink-0 items-center justify-end gap-1",
        !props.hideSubtitle && "min-w-7",
      )}
    >
      {props.hosts.map(({ id, name, kind }) => (
        <SharedTooltipTrigger
          key={id}
          render={<span role="img" aria-label={name} className="inline-flex items-center" />}
          label={name}
        >
          <EnvironmentMachineIcon
            kind={kind}
            aria-hidden
            className="size-3.5 text-sidebar-muted-foreground"
          />
        </SharedTooltipTrigger>
      ))}
    </span>
  ) : null;
  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-1 list-none first:mt-0"
    >
      <button
        type="button"
        data-sidebar-row={rowId}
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
        className="flex w-full cursor-pointer flex-col justify-center rounded-(--control-radius) px-2 py-1.5 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex h-5 w-full min-w-0 items-center gap-1.5">
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
          {props.showFolderIcon ? (
            <FolderIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
          ) : null}
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
            {group.displayName}
          </span>
          {props.leadMissing ? <LeadMissingBadge /> : null}
          {dot ? (
            <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
              <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
            </span>
          ) : null}
          {props.hideSubtitle ? hostIcons : null}
          <span className="w-7 shrink-0 text-right text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
            {!props.hideCount && totalCount > 0 ? totalCount : null}
          </span>
        </span>
        {props.hideSubtitle ? null : (
          <span className="mt-0.5 flex h-4.5 w-full min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate ps-4.5 text-xs text-sidebar-muted-foreground">
              <ProjectFolderSubtitle count={totalCount} newestTimestamp={newestTimestamp} />
            </span>
            {hostIcons}
          </span>
        )}
      </button>
      {/* Sits over Line 1's count, which hides on hover or focus. */}
      <span
        className={cn(
          "absolute right-2 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100",
          props.hideSubtitle ? "inset-y-0" : "top-1",
        )}
      >
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              disabled={props.newThreadDisabled}
              aria-label={gt("New thread in {project}", { project: group.displayName })}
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
          <SquarePenIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});
