import { LeadMissingBadge } from "./SidebarLeadGroup";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ContextMenuSource, EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { memo, useId } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useClientSettings } from "../../hooks/useSettings";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  resolveDefaultEnvironmentId,
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useKnownEnvironmentMachineKinds,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { GeneralHostSection } from "./generalFolder.logic";
import { SidebarAggregateRings } from "./SidebarAggregateRings";
import { SidebarGeneralHostTag } from "./SidebarGeneralHostHeader";
import { summarizeThreadStatusesForAggregate } from "./sidebarAggregateRings.logic";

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
  leadMissing?: boolean;
  newThreadDisabled?: boolean;
  defaultEnvironmentId?: EnvironmentId | null;
  hosts?: readonly { id: string; name: string; kind: EnvironmentMachineKind }[];
  singleGeneralHost?: GeneralHostSection | undefined;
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
  const configuredDefaultEnvironmentId = useClientSettings(
    (settings) => settings.defaultEnvironmentId,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useLocalEnvironmentId();
  const machineKindByEnvironmentId = useKnownEnvironmentMachineKinds();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const effectiveDefaultEnvironmentId =
    props.defaultEnvironmentId !== undefined
      ? props.defaultEnvironmentId
      : resolveDefaultEnvironmentId({
          configuredEnvironmentId: configuredDefaultEnvironmentId,
          localEnvironmentId: primaryEnvironmentId ?? localEnvironmentId,
          connectedEnvironmentIds,
          machineKindByEnvironmentId,
          knownEnvironmentIds: identities.map((identity) => identity.environmentId),
        });
  const { group, collapsed, allThreads } = props;
  const hostTagId = useId();
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const collapsedAggregate = collapsed
    ? summarizeThreadStatusesForAggregate(allThreads, { localLastVisitedAtById })
    : null;
  const visibleHosts = (props.hosts ?? []).filter(
    (host) => host.kind !== "server" && host.id !== effectiveDefaultEnvironmentId,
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
  return (
    <li data-testid="sidebar-project-folder" className="group/project-folder relative list-none">
      <button
        type="button"
        data-aggregate-row
        data-sidebar-row={rowId}
        aria-expanded={!collapsed}
        aria-label={props.singleGeneralHost ? group.displayName : undefined}
        aria-describedby={props.singleGeneralHost ? hostTagId : undefined}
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
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform motion-reduce:transition-none",
            collapsed && "-rotate-90",
          )}
        />
        <span
          data-aggregate-title-slot
          className={cn(
            "flex flex-1 items-center gap-1.5",
            props.singleGeneralHost ? "min-w-max" : "min-w-0",
            // Aggregate rings reserve four pixels beyond the measured title width.
            props.singleGeneralHost && collapsed && "pe-1",
          )}
        >
          {hostIcons}
          <span
            data-aggregate-title
            className="min-w-0 truncate text-sm font-medium text-sidebar-foreground/90"
          >
            {group.displayName}
          </span>
        </span>
        {props.leadMissing ? <LeadMissingBadge /> : null}
        {collapsedAggregate !== null ? (
          <SidebarAggregateRings
            counts={collapsedAggregate.counts}
            memberStates={collapsedAggregate.memberStates}
            data-testid="sidebar-project-folder-summary"
          />
        ) : null}
        {props.singleGeneralHost ? (
          <SidebarGeneralHostTag id={hostTagId} host={props.singleGeneralHost} />
        ) : null}
        <span aria-hidden className="w-6 shrink-0" />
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
