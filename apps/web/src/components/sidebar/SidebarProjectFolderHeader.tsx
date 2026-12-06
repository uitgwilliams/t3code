import { LeadMissingBadge } from "./SidebarLeadGroup";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { ContextMenuSource, EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { ChevronDownIcon, FolderIcon, PlusIcon } from "lucide-react";
import { plural, part, msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  resolveDefaultEnvironmentId,
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { compactSidebarTimeLabel } from "./SidebarThreadRow";

export const SIDEBAR_FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

export const SIDEBAR_FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

function ProjectFolderNewestAge(props: { timestamp: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return <>{compactSidebarTimeLabel(props.timestamp, Date.parse(`${nowMinute}:00.000Z`), m)}</>;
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
  defaultEnvironmentId?: EnvironmentId | null;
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
  const configuredDefaultEnvironmentId = useClientSettings(
    (settings) => settings.defaultEnvironmentId,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useLocalEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const effectiveDefaultEnvironmentId =
    props.defaultEnvironmentId !== undefined
      ? props.defaultEnvironmentId
      : resolveDefaultEnvironmentId({
          configuredEnvironmentId: configuredDefaultEnvironmentId,
          localEnvironmentId: primaryEnvironmentId ?? localEnvironmentId,
          connectedEnvironmentIds,
          knownEnvironmentIds: identities.map((identity) => identity.environmentId),
        });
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
  const showCount = !props.hideCount && totalCount > 0;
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
  const visibleHosts = (props.hosts ?? []).filter(
    (host) => host.id !== effectiveDefaultEnvironmentId,
  );
  const hostIcons = visibleHosts.length ? (
    <span className="flex shrink-0 items-center gap-1">
      {visibleHosts.map(({ id, name, kind }) => (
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
  const countLabel = showCount
    ? gt`${plural(
        { count: totalCount },
        {
          one: part`${{ count: totalCount }} thread`,
          other: part`${{ count: totalCount }} threads`,
        },
      )}`
    : null;
  return (
    <li
      data-testid="sidebar-project-folder"
      className={cn(
        "group/project-folder relative list-none",
        props.showFolderIcon && "mt-1 first:mt-0",
      )}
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
        className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
        {props.showFolderIcon ? (
          <FolderIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
        ) : (
          <span aria-hidden className="size-3.5 shrink-0" />
        )}
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {hostIcons}
          <span className="min-w-0 truncate text-sm font-medium text-sidebar-foreground/90">
            {group.displayName}
          </span>
        </span>
        {props.leadMissing ? <LeadMissingBadge /> : null}
        {dot ? (
          <span
            className={cn("size-1.5 shrink-0 rounded-full", SIDEBAR_FOLDER_DOT_CLASS_NAME[dot])}
          >
            <span className="sr-only">{m(SIDEBAR_FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {showCount && newestTimestamp !== null ? (
          <SharedTooltipTrigger
            render={
              <span className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground" />
            }
            label={countLabel}
          >
            {totalCount}
          </SharedTooltipTrigger>
        ) : null}
        <span className="min-w-7 shrink-0 text-right text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
          {newestTimestamp !== null ? (
            <ProjectFolderNewestAge timestamp={newestTimestamp} />
          ) : showCount ? (
            totalCount
          ) : null}
        </span>
      </button>
      {/* Sits over the right age/count slot, which hides on hover or focus. */}
      <span className="absolute inset-y-0 right-2 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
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
