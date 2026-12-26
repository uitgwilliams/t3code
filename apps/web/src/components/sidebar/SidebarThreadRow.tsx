import { formatModelSlugName } from "@t3tools/shared/model";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";
import { projectIconTintClassName } from "../../projectIconColors";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useDraggable } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import {
  formatWorkingDurationLabel,
  resolveThreadProviderStack,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  ArrowRightLeftIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  FolderGit2Icon,
  GitBranchIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  UnplugIcon,
  XIcon,
  CircleIcon,
  MessageCircleIcon,
} from "lucide-react";
import {
  memo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { msg, T, useGT, useMessages, Var, plural, part, n } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { useUiStateStore } from "../../uiStateStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { vcsEnvironment, vcsBranchRevalidation } from "../../state/vcs";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { parseTimestampDate } from "../../timestampFormat";
import type { SidebarThreadSummary } from "../../types";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  AlarmClockFilledIcon,
  CircleAlertFilledIcon,
  CircleCheckFilledIcon,
  CircleHelpFilledIcon,
  ShieldAlertFilledIcon,
  UserAlertFilledIcon,
  UserFilledIcon,
} from "../Icons";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  shouldRecedeThreadListRow,
  type ThreadListStatus,
  resolveLeadThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  animateSidebarLayoutChanges,
  resolveSidebarRowAccessibility,
  type SidebarDropVerb,
  type SidebarSection,
  resolveThreadLastVisitedAt,
  resolveWorkingStartedAt,
  useRetainedValue,
  withoutRemovedCheckout,
  useSidebarRowSubscriptionLease,
  setFileDragActive,
} from "../Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "../BranchToolbar.logic";
import {
  ThreadPullRequestsMiniList,
  terminalStatusFromRunningIds,
  type TerminalStatusIndicator,
  ThreadSearchPullRequestNumber,
} from "../ThreadStatusIndicators";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "../Sidebar.snooze";
import { useQuietThreadShell } from "../../state/entities";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { ThreadSearchMatchExcerpt } from "../ThreadSearchMatch";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { shouldShowInstanceBadge, type ProviderInstanceEntry } from "../../providerInstances";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  SidebarThreadHostPressureIcon,
  SidebarThreadHostPressureLine,
} from "./SidebarThreadHostPressure";
import { MiddleTruncate } from "../ui/middle-truncate";
import { type SidebarRowLayout, type SidebarRowLine } from "./sidebarRowLayout";
import { ActivityShimmerOverlay } from "../chat/TimelineRowParts";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { visibleClock } from "~/lib/visibleClock";
import { useThreadHasUnsentDraft } from "../../composerDraftStore";
import { useThreadIntentPrefetch } from "./useThreadIntentPrefetch";
import { showParentStatus } from "./sidebarThreadStatus.logic";
import { generalThreadAgeTimestamp } from "./generalFolder.logic";
import {
  sidebarNestedRails,
  SidebarSubagentToggle,
  type SidebarSubagentRowDetails,
} from "./SidebarSubagentControls";
import { sidebarInputSignatures } from "./sidebarInputFlash.logic";
import { useSidebarInputFlash } from "./useSidebarInputFlash";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { DeskIcon, LeadIcon, type SidebarLeadRowDetails } from "./SidebarLeadGroup";
import {
  displayProjectLeadTitle,
  displayWorkerTitle,
  LEAD_SUBAGENT_MAX_VISUAL_DEPTH,
} from "./projectLead.logic";
import { isDeskProject } from "@t3tools/client-runtime/state/threads";
import { useClientSettings } from "../../hooks/useSettings";
import {
  resolveDefaultEnvironmentId,
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useKnownEnvironmentMachineKinds,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { EnvironmentSubagentAvatar } from "../chat/V2LifecycleRow";

// The fields thread rows show. Provider status pushes refresh `checkedAt`,
// status and auth on every provider; leaving those out keeps each
// environment's map, and every memoized row, stable across them.
export type SidebarProviderEntry = Pick<
  ProviderInstanceEntry,
  | "instanceId"
  | "driverKind"
  | "enabled"
  | "displayName"
  | "accentColor"
  | "acpRegistryAgentId"
  | "acpRegistryIconUrl"
  | "models"
>;
function PendingSyncLabel() {
  return (
    <SharedTooltipTrigger
      render={<span />}
      label={
        <>
          <T>Waiting to sync with its environment</T>
        </>
      }
    >
      <T>Pending</T>
    </SharedTooltipTrigger>
  );
}

// Subscribes to the minute tick itself, so only the label re-renders each
// minute. The minute is passed as the clock so it is the formatter's input.
export function RelativeTimeLabel(props: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return props.timestamp === null
    ? null
    : formatCompactRelativeTime(props.timestamp, m, Date.parse(`${nowMinute}:00.000Z`));
}

export function SnoozeWakeLabel(props: { snoozedUntil: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return snoozeWakeLabel(props.snoozedUntil, { now: `${nowMinute}:00.000Z` }, m);
}

export function JumpHintBadge(props: { label: string }) {
  return (
    <Kbd aria-hidden data-jump-hint>
      {props.label}
    </Kbd>
  );
}

// The hint stacks over the slot's hidden contents, so the slot keeps their width and the row
// does not shift under the pointer when the hint is narrower (⌘N on macOS).
export const JUMP_HINT_SLOT_CLASS_NAME =
  "grid justify-items-end [&>*]:col-start-1 [&>*]:row-start-1 [&>:not([data-jump-hint])]:invisible";

function WorkingDuration(props: { environmentId: EnvironmentId; startedAt: string | null }) {
  const startedMs = props.startedAt !== null ? Date.parse(props.startedAt) : Number.NaN;
  if (Number.isNaN(startedMs)) return null;
  return <WorkingDurationLabel environmentId={props.environmentId} startedMs={startedMs} />;
}

// Self-ticking on the shared clock, keeping the snapshot stable until the displayed duration changes.
function WorkingDurationLabel(props: { environmentId: EnvironmentId; startedMs: number }) {
  const readShownMs = () =>
    workingDurationShownMs(
      toServerClock(props.environmentId, secondTick.getSnapshot()) - props.startedMs,
    );
  const clock = visibleClock(secondTick, useOwnerWindow());
  const shownMs = useSyncExternalStore(clock.subscribe, readShownMs, readShownMs);
  const messages = useMessages();
  return <span className="tabular-nums">{formatWorkingDurationLabel(shownMs, messages)}</span>;
}

function terminalProcessLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} terminal process running`,
        other: part`${{ count }} terminal processes running`,
      },
    )}`,
  );
}

const SUBAGENT_STACK_LIMIT = 3;

function SidebarSubagentStack(props: { thread: SidebarThreadSummary }) {
  const gt = useGT();
  const agents = props.thread.activeSubagents;
  if (agents.length === 0) return null;
  const label = gt`${plural(
    { count: agents.length },
    {
      one: part`${{ count: agents.length }} subagent working`,
      other: part`${{ count: agents.length }} subagents working`,
    },
  )}`;
  const hidden = agents.length - SUBAGENT_STACK_LIMIT;
  return (
    <span role="img" aria-label={label} className="inline-flex shrink-0 items-center -space-x-1">
      {agents.slice(0, SUBAGENT_STACK_LIMIT).map((agent) => (
        <EnvironmentSubagentAvatar
          key={agent.id}
          environmentId={props.thread.environmentId}
          providerInstanceId={agent.providerInstanceId}
          driver={agent.driver}
          hideUnknown
          remote={agent.remoteChild}
          className="size-4 ring-1"
          iconClassName="size-2.5"
        />
      ))}
      {hidden > 0 ? (
        <span className="relative inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-0.5 text-3xs font-medium text-muted-foreground ring-1 ring-background">
          +{hidden}
        </span>
      ) : null}
    </span>
  );
}

export function SidebarProviderStack(props: {
  thread: SidebarThreadSummary;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  iconClassName?: string | undefined;
  showBadge?: boolean | undefined;
  currentOnly?: boolean | undefined;
}) {
  const stack = resolveThreadProviderStack(props.thread);
  const currentInstanceId = stack[stack.length - 1]!;
  const currentEntry = props.providerEntryByInstanceId.get(currentInstanceId) ?? null;
  if (currentEntry === null) return null;
  const showInstanceBadge =
    props.showBadge ??
    shouldShowInstanceBadge(currentEntry, props.providerEntryByInstanceId.values());
  const current = (
    <ProviderInstanceIcon
      driverKind={currentEntry.driverKind}
      displayName={currentEntry.displayName}
      accentColor={currentEntry.accentColor}
      acpRegistryAgentId={currentEntry.acpRegistryAgentId}
      acpRegistryIconUrl={currentEntry.acpRegistryIconUrl}
      showBadge={showInstanceBadge}
      size="compact"
      iconClassName={props.iconClassName ?? "opacity-60"}
    />
  );
  if (props.currentOnly || stack.length === 1) {
    return <span className="inline-flex shrink-0 items-center">{current}</span>;
  }
  return (
    <span className="inline-flex shrink-0 items-center">
      {stack.slice(0, -1).map((instanceId) => {
        const entry = props.providerEntryByInstanceId.get(instanceId);
        if (entry === undefined) return null;
        return (
          <ProviderInstanceIcon
            key={instanceId}
            // The next icon overlaps this one. The mask cuts a circle around that icon's whole box
            // out of it, in rem so the cut follows the interface font size.
            className="-mr-1.5 [mask-image:radial-gradient(circle_at_0.78125rem_50%,transparent_0.5625rem,black_0.59375rem)]"
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            iconClassName="size-3 opacity-35 grayscale"
          />
        );
      })}
      {current}
    </span>
  );
}

function SidebarThreadTooltip({
  thread,
  project,
  projectIconFallbacks,
  projectDisplayName,
  environmentLabel,
  environmentMachine,
  providerEntry,
  providerEntryByInstanceId,
  showInstanceBadge,
  modelInstanceId,
  modelLabel,
  branchMismatch,
  terminalStatus,
  terminalProcessCount,
}: {
  thread: SidebarThreadSummary;
  project: ProjectFaviconProject | null;
  projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntry: SidebarProviderEntry | null;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  showInstanceBadge: boolean;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  terminalStatus: TerminalStatusIndicator | null;
  terminalProcessCount: number;
}) {
  const driverKind = providerEntry?.driverKind ?? null;
  const worktreePath = thread.worktreePath?.trim();
  const previousProviderNames = thread.providerInstanceHistory
    .filter((instanceId) => instanceId !== modelInstanceId)
    .map((instanceId) => providerEntryByInstanceId.get(instanceId)?.displayName ?? instanceId);
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const gt = useGT();
  const m = useMessages();
  return (
    <>
      <ThreadHoverCard
        title={thread.title}
        footer={
          supportsMultiplePullRequests &&
          thread.pullRequests.some((link) => link.source !== "stack-dismissed") ? (
            <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
              <ThreadPullRequestsMiniList
                environmentId={thread.environmentId}
                projectId={thread.projectId}
                pullRequests={thread.pullRequests}
              />
            </div>
          ) : null
        }
      >
        {projectDisplayName ? (
          <div className="flex min-w-0 items-center gap-2">
            {project ? (
              <ProjectFavicon
                project={project}
                fallbackProjects={projectIconFallbacks}
                className="size-3 shrink-0"
              />
            ) : null}
            <div
              className="min-w-0 truncate text-foreground/75"
              dir={textDirection(projectDisplayName)}
            >
              {projectDisplayName}
            </div>
          </div>
        ) : null}
        {environmentLabel ? (
          <div className="flex min-w-0 items-center gap-2">
            {environmentMachine !== "server" && environmentMachine !== "laptop" ? (
              <EnvironmentMachineIcon
                kind={environmentMachine}
                className="size-3 shrink-0 stroke-muted-foreground"
              />
            ) : null}
            <div
              className="min-w-0 truncate text-foreground/75"
              dir={textDirection(environmentLabel)}
            >
              {environmentLabel}
            </div>
          </div>
        ) : null}
        {thread.branch ? (
          <div className="flex min-w-0 items-center gap-2">
            <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <MiddleTruncate value={thread.branch} className="flex" />
          </div>
        ) : null}
        {worktreePath ? (
          <div className="flex min-w-0 items-center gap-2">
            <FolderGit2Icon className="size-3 shrink-0 stroke-muted-foreground" />
            <MiddleTruncate value={formatWorktreePathForDisplay(worktreePath)} className="flex" />
          </div>
        ) : null}
        <SidebarThreadHostPressureLine environmentId={thread.environmentId} threadId={thread.id} />
        {branchMismatch ? (
          <div className="flex min-w-0 items-start gap-2 text-warning">
            <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
            <div className="min-w-0 flex-1 wrap-break-word">
              <T>You're currently checked out on another branch.</T>
            </div>
          </div>
        ) : null}
        {driverKind ? (
          <div className="flex min-w-0 items-center gap-2">
            <ProviderInstanceIcon
              driverKind={driverKind}
              displayName={
                providerEntry?.displayName ?? thread.runtime?.providerName ?? modelInstanceId
              }
              accentColor={providerEntry?.accentColor}
              acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
              acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
              showBadge={showInstanceBadge && providerEntry?.accentColor !== undefined}
              badgeContent="none"
              badgeClassName="h-2 min-w-2 px-0"
              iconClassName="size-3 shrink-0 opacity-60"
            />
            <div className="min-w-0 truncate text-foreground/75">
              {showInstanceBadge && providerEntry
                ? `${modelLabel} · ${providerEntry.displayName}`
                : modelLabel}
            </div>
          </div>
        ) : null}
        {previousProviderNames.length > 0 ? (
          <div className="flex min-w-0 items-center gap-2">
            <ArrowRightLeftIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <div className="min-w-0 truncate text-foreground/75">
              <T>
                Handed off from <Var>{previousProviderNames.join(", ")}</Var>
              </T>
            </div>
          </div>
        ) : null}
        {terminalStatus ? (
          <div className="flex min-w-0 items-center gap-2">
            <TerminalIcon
              aria-hidden
              className={cn("size-3 shrink-0", terminalStatus.colorClass)}
            />
            <div className="min-w-0 truncate text-foreground/75">
              {terminalProcessLabel(terminalProcessCount, m)}
            </div>
          </div>
        ) : null}
        {thread.activeSubagents.length > 0 ? (
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden className="size-3 shrink-0" />
            <div className="min-w-0 truncate text-foreground/75">
              {gt`${plural(
                { count: thread.activeSubagents.length },
                {
                  one: part`${{ count: thread.activeSubagents.length }} subagent working`,
                  other: part`${{ count: thread.activeSubagents.length }} subagents working`,
                },
              )}`}
            </div>
          </div>
        ) : null}
        {thread.runtime?.lastError ? (
          <div
            className={cn(
              "flex min-w-0 items-center gap-2",
              thread.runtime.lastErrorClass === "usage_limit" ? "text-warning" : "text-error",
            )}
          >
            <CircleAlertIcon className="size-3 shrink-0 stroke-current" />
            <div className="min-w-0 truncate">
              {thread.runtime.lastErrorClass === "usage_limit"
                ? gt`Usage limit reached`
                : gt`Error occurred`}
            </div>
          </div>
        ) : null}
      </ThreadHoverCard>
    </>
  );
}

function SnoozeMenuButton(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
  environmentId: EnvironmentId;
  /** Set while the thread shows Woke: the button turns into the Woke alarm and the menu leads with Dismiss. */
  onDismissWoke: (() => void) | null;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat, environmentId, onDismissWoke } = props;
  const gt = useGT();
  const messages = useMessages();
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={onDismissWoke ? gt`Woke from snooze` : gt`Snooze thread`}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                className={cn(
                  "inline-flex h-full cursor-pointer items-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs",
                  onDismissWoke
                    ? "text-info-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              />
            }
          />
        }
        label={onDismissWoke ? gt`Woke from snooze` : <T>Snooze thread</T>}
      >
        {onDismissWoke ? (
          <AlarmClockFilledIcon className="size-3" />
        ) : (
          <ClockIcon className="size-3" />
        )}
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end">
        {onDismissWoke ? (
          <>
            <MenuItem
              onClick={(event) => {
                event.stopPropagation();
                onDismissWoke();
              }}
            >
              <T>Dismiss Woke notification</T>
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={(event) => {
              event.stopPropagation();
              const picked = pickSnoozePreset(
                presets,
                preset.id,
                timestampFormat,
                environmentId,
                messages,
              );
              if (picked) onSnooze(picked);
            }}
          >
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async (event) => {
            event.stopPropagation();
            const choice = await requestCustomSnooze();
            if (choice) onSnooze(choice);
          }}
        >
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

type SortableThreadRowBag = Pick<
  ReturnType<typeof useSortable>,
  "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
>;

export const draftSurfaceClassName = "bg-warning/4 hover:bg-warning/8";
/** Stronger inside a colored group, whose own tint mutes the amber. */
const groupedDraftSurfaceClassName = "bg-warning/8 hover:bg-warning/12";
export const draftPenClassName = "size-3 shrink-0 text-warning-foreground";

/** A card's height in rem, from the lines it shows; summed in px at the 16px default. */
export function sidebarCardHeightRem(input: {
  middleFolds: boolean;
  bottomFolds: boolean;
  titleLine: Exclude<SidebarRowLine, "hidden">;
  reservesWrappedTitle: boolean;
}): number {
  return (
    (16 +
      20 +
      (input.middleFolds ? 0 : 24) +
      (input.bottomFolds ? 0 : input.titleLine === "bottom" ? 22 : 18) +
      (input.reservesWrappedTitle ? 20 : 0)) /
    16
  );
}

// useSortable memoizes on its `disabled` object, so a fresh one per render
// re-renders every row and marker on each sidebar update.
/**
 * The offset of the group heading being dragged, set on each of its member rows. The heading
 * writes it in the commit that moves it, so the group moves in one frame. On the list, each move
 * would restyle every row.
 */
export const SIDEBAR_GROUP_DRAG_OFFSET = "--sidebar-group-drag-y";
export const SIDEBAR_SORTABLE_DRAG_DISABLED = { draggable: true } as const;
export const SIDEBAR_SORTABLE_DRAG_ENABLED = { draggable: false } as const;

// Takes the row's props rather than a render function: a closure from the
// sidebar body is new on every sidebar render, which rebuilt the bag and
// re-rendered every memoized row with it.
export function SortableThreadRow(
  props: Omit<SidebarThreadRowProps, "sortable"> & {
    sortableId: string;
    sortableDisabled: boolean;
    contextDrag: boolean;
  },
) {
  const { sortableId, sortableDisabled, contextDrag, ...rowProps } = props;
  const canOperateThread = useEnvironmentScope(
    rowProps.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
    disabled:
      sortableDisabled || !canOperateThread
        ? SIDEBAR_SORTABLE_DRAG_DISABLED
        : SIDEBAR_SORTABLE_DRAG_ENABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // dnd-kit memoizes each field but not the bag, so the memoized row would
  // rerender on every shell update without this.
  const bag = {
    listeners,
    setNodeRef,
    // A drag gives every row a zero offset when it finds its first target. Null keeps the rows
    // that stay in place from rendering again.
    transform: contextDrag || (transform?.y === 0 && transform.scaleY === 1) ? null : transform,
    transition: contextDrag && isDragging ? "transform 150ms ease-out" : transition,
    isDragging: isDragging && !contextDrag,
  };
  // Quiet shells skip opens increments and running streaming-tick count/preview churn.
  const liveThread = useQuietThreadShell(
    scopeThreadRef(rowProps.thread.environmentId, rowProps.thread.id),
  );
  // A runtime on the arranged copy but not the run-less live shell is the list's launch overlay.
  const thread =
    liveThread === null
      ? rowProps.thread
      : rowProps.thread.runtime !== null
        ? asLaunchingThread(liveThread)
        : liveThread;
  // Keyed by variant so a card/slim switch remounts the row.
  return <SidebarThreadRow key={rowProps.variant} {...rowProps} thread={thread} sortable={bag} />;
}
export type SidebarSweepAction = "settle" | "unsettle" | "unsnooze";
const dropVerbBadge: Record<SidebarDropVerb, ReactNode> = {
  pin: (
    <>
      <PinIcon aria-hidden className="size-3" />
      <T>Pin</T>
    </>
  ),
  unpin: (
    <>
      <PinOffIcon aria-hidden className="size-3" />
      <T>Unpin</T>
    </>
  ),
  settle: (
    <>
      <CircleCheckIcon aria-hidden className="size-3" />
      <T>Settle</T>
    </>
  ),
  unsettle: (
    <>
      <Undo2Icon aria-hidden className="size-3" />
      <T>Un-settle</T>
    </>
  ),
  wake: (
    <>
      <AlarmClockOffIcon aria-hidden className="size-3" />
      <T>Wake</T>
    </>
  ),
};

const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: CircleHelpFilledIcon,
  action: UserAlertFilledIcon,
  request: UserFilledIcon,
  approval: ShieldAlertFilledIcon,
  failed: CircleAlertFilledIcon,
  done: CircleCheckFilledIcon,
  doneViewed: CircleIcon,
  woke: AlarmClockFilledIcon,
} as const;

export function TopStatusIcon(props: {
  icon: keyof typeof TOP_STATUS_ICONS;
  className?: string | undefined;
}) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  // Icons center on the line box; Inter's caps sit half a pixel above its middle.
  return (
    <Icon aria-hidden className={cn("size-3.5 shrink-0 -translate-y-[0.5px]", props.className)} />
  );
}

/** A thread's status as rows show it: label, icon and color. Null when there is nothing to show. */
export function resolveThreadStatusPresentation(
  gt: ReturnType<typeof useGT>,
  input: {
    readonly status: ThreadListStatus;
    /** The thread works on an active goal. */
    readonly goal: boolean;
    readonly woke: boolean;
    readonly unread: boolean;
  },
) {
  return input.status === "preparing" || input.status === "working"
    ? {
        label:
          input.status === "preparing"
            ? gt`Setting up`
            : input.goal
              ? gt({ context: "thread status: working on a goal" })`Goal`
              : gt({ context: "thread status" })`Working`,
        icon: "working" as const,
        className: "text-info-foreground",
      }
    : input.status === "waiting"
      ? {
          label: gt({ context: "thread status" })`Waiting`,
          icon: "waiting" as const,
          className: "text-muted-foreground",
        }
      : input.status === "approval"
        ? {
            label: gt({ context: "thread status: needs approval" })`Approval`,
            icon: "approval" as const,
            className: "text-warning-foreground",
          }
        : input.status === "input"
          ? {
              label: gt({ context: "thread status: needs user input" })`Input`,
              icon: "input" as const,
              className: "text-indigo-600 dark:text-indigo-300",
            }
          : input.status === "action"
            ? {
                label: gt({
                  context:
                    "thread status: the agent waits until the user does something outside the thread",
                })`Needs you`,
                icon: "action" as const,
                className: "text-indigo-600 dark:text-indigo-300",
              }
            : input.status === "request"
              ? {
                  label: gt({ context: "thread status: guest request" })`Request`,
                  icon: "request" as const,
                  className: "text-guest-foreground",
                }
              : input.status === "limited"
                ? {
                    label: gt({ context: "thread status: usage limited" })`Limited`,
                    icon: "failed" as const,
                    className: "text-warning-foreground",
                  }
                : input.status === "failed"
                  ? {
                      label: gt({ context: "thread status" })`Failed`,
                      icon: "failed" as const,
                      className: "text-error-foreground",
                    }
                  : input.woke
                    ? {
                        label: gt({ context: "thread status: woke from snooze" })`Woke`,
                        icon: "woke" as const,
                        className: "text-info-foreground",
                      }
                    : input.unread
                      ? {
                          label: gt({ context: "thread status" })`Done`,
                          icon: "done" as const,
                          className: "text-success-foreground",
                        }
                      : null;
}

/** Resolves a thread row's status and top-right badge; null `topStatus` leaves the slot to time. */
export function resolveSidebarThreadStatus(
  thread: SidebarThreadSummary,
  lastVisitedAt: string | undefined,
  wokeAt: string | null,
  gt: ReturnType<typeof useGT>,
  status: ThreadListStatus = resolveThreadListRowStatus({ ...thread, lastVisitedAt }),
) {
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  const topStatus =
    status === "connecting" || status === "reconnecting" || status === "offline"
      ? {
          label:
            status === "connecting"
              ? gt`Connecting`
              : status === "reconnecting"
                ? gt`Reconnecting`
                : gt`Offline`,
          icon: "connection" as const,
          className: "text-muted-foreground",
        }
      : resolveThreadStatusPresentation(gt, {
          status,
          goal: thread.goal?.status === "active",
          woke: isWoke,
          unread: isUnread,
        });
  return { status, topStatus, isWoke, isUnread };
}

export function ThreadTopStatusLabel(props: {
  topStatus: NonNullable<ReturnType<typeof resolveSidebarThreadStatus>["topStatus"]>;
  status: ThreadListStatus;
  thread: Pick<SidebarThreadSummary, "environmentId" | "latestRun" | "runtime">;
}) {
  const { topStatus, status, thread } = props;
  const durationStart =
    status === "preparing" || status === "working"
      ? resolveWorkingStartedAt(thread)
      : status === "waiting"
        ? (thread.latestRun?.completedAt ?? null)
        : null;
  return (
    <span className={cn("inline-flex items-center gap-1 font-medium", topStatus.className)}>
      <TopStatusIcon icon={topStatus.icon} />
      {/* Not a live region: a collapsed sidebar is inert, so
          BackgroundThreadAnnouncer and the open thread's
          timeline speak status changes instead. */}
      {topStatus.label}
      {durationStart !== null ? (
        <span aria-hidden>
          <WorkingDuration environmentId={thread.environmentId} startedAt={durationStart} />
        </span>
      ) : null}
    </span>
  );
}

export interface SidebarNestedHubOptions {
  readonly kind: "subagent" | "project_thread" | "general_thread";
  readonly depth: number;
  readonly inFolder?: boolean | undefined;
  readonly isInProcessSubagent?: boolean;
  readonly finished?: boolean;
  readonly awaitingSettle?: boolean;
  readonly expandedWithVisibleSubagents?: boolean;
}

type SidebarThreadRowProps = {
  nested?: boolean | undefined;
  nestedHub?: SidebarNestedHubOptions | undefined;
  dimmed?: boolean | undefined;
  nestedUnderLeadTitle?: string | undefined;
  leadLabel?: ReactNode;
  leadDetails?: SidebarLeadRowDetails | undefined;
  subagentDetails?: SidebarSubagentRowDetails | undefined;
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's top and bottom line items under it.
  // "outline" is a row under a thread group.
  variant: "card" | "slim" | "folder" | "folder-multiline" | "outline";
  /** Outline rows: the last row ends the group's connector line. */
  lastInGroup?: boolean | undefined;
  /** The heading of this row's group is being dragged, and the row moves with it. */
  followsGroupDrag?: boolean | undefined;
  /** While this row is dragged: whether the drop puts it in a group. Null when it is not dragged. */
  dragInGroup?: boolean | null | undefined;
  /** Outline rows: the open thread is in this group. */
  activeGroup?: boolean | undefined;
  /** Outline rows: the group's color, drawn behind the row. */
  groupTint?: ProjectIconColor | undefined;
  layout: SidebarRowLayout;
  navigationKey?: string | undefined;
  leadRelated?: boolean;
  navigationParent?: string | undefined;
  /** Read by the list motion, which fades a row that moves into or out of Working. */
  section?: SidebarSection | undefined;
  variantAction: SidebarSweepAction;
  settlementSupported: boolean;
  snoozeSupported: boolean;
  multiplePullRequestsSupported: boolean;
  isPinned: boolean;
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  sweepAction: SidebarSweepAction | null;
  snoozedUntil: string | null;
  wokeAt: string | null;
  isActive: boolean;
  // Set on the active row only; scrolls it into view when a reveal is owed.
  revealRef?: ((row: HTMLElement, threadKey: string) => (() => void) | undefined) | undefined;
  // Unlike isActive, never true for the ancestor standing in for an open
  // subagent: drafts and PR clicks care about which composer is on screen.
  isRouteThread: boolean;
  // Read at click time; a prop would re-render every row on entering or leaving a thread route.
  jumpLabel: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  hideHostIcon?: boolean | undefined;
  project: EnvironmentProject | null;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
  projectDisplayName: string | null;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  timestampFormat: TimestampFormat;
  onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
  onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  onCancelRename: () => void;
  isRenaming: boolean;
  renamingTitle: string;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onSettle: (threadRef: ScopedThreadRef) => void;
  onActionSweepStart: (
    threadRef: ScopedThreadRef,
    action: SidebarSweepAction,
    event: PointerEvent,
  ) => void;
  onUnsettle: (threadRef: ScopedThreadRef) => void;
  onSnooze: (threadRef: ScopedThreadRef, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  onUnsnooze: (threadRef: ScopedThreadRef) => void;
  onAcknowledgeWoke: (threadRef: ScopedThreadRef, visitedAt: string) => void;
  onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
  /** A sample row in the layout editor: no live git, pull request or issue lookups, no hover card. */
  preview?: boolean | undefined;
};

// Mounted only while renaming, so each rename starts uncommitted.
function ThreadRenameInput(props: {
  title: string;
  onTitleChange: (title: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  className?: string | undefined;
}) {
  // Enter and Escape blur the input as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const gt = useGT();
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={props.title}
      dir="auto"
      aria-label={gt`Thread title`}
      onChange={(event) => props.onTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground",
        props.className,
      )}
    />
  );
}

const NO_INTENT_PREFETCH = {
  onPointerEnter: undefined,
  onPointerLeave: undefined,
  onPointerDown: undefined,
} as const;

function SidebarRowHostIconGlyph(props: {
  environmentLabel: string;
  environmentMachine: EnvironmentMachineKind;
  className?: string | undefined;
}) {
  if (props.environmentMachine === "server" || props.environmentMachine === "laptop") return null;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={props.environmentLabel}
          data-testid="sidebar-row-host-icon"
          className="inline-flex shrink-0 items-center"
        />
      }
      side="top"
      label={props.environmentLabel}
    >
      <EnvironmentMachineIcon
        aria-hidden
        kind={props.environmentMachine}
        className={cn("size-3.5 shrink-0 text-sidebar-muted-foreground", props.className)}
      />
    </SharedTooltipTrigger>
  );
}

function SidebarRowDefaultAwareHostIcon(props: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  environmentMachine: EnvironmentMachineKind;
  className?: string | undefined;
}) {
  const configuredEnvironmentId = useClientSettings((settings) => settings.defaultEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useLocalEnvironmentId();
  const machineKindByEnvironmentId = useKnownEnvironmentMachineKinds();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const defaultEnvironmentId = resolveDefaultEnvironmentId({
    configuredEnvironmentId,
    localEnvironmentId: primaryEnvironmentId ?? localEnvironmentId,
    connectedEnvironmentIds,
    machineKindByEnvironmentId,
    knownEnvironmentIds: identities.map((identity) => identity.environmentId),
  });
  if (defaultEnvironmentId !== null && props.environmentId === defaultEnvironmentId) {
    return null;
  }
  return (
    <SidebarRowHostIconGlyph
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      className={props.className}
    />
  );
}

export const SidebarThreadRow = memo(function SidebarThreadRow(props: SidebarThreadRowProps) {
  const gt = useGT();
  const messages = useMessages();
  const {
    isRenaming,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onFileDropThreads,
    onRenameTitleChange,
    onSettle,
    onActionSweepStart,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    onAcknowledgeWoke,
    renamingTitle,
    thread,
    variant,
    variantAction,
  } = props;
  const isTransitioningRow =
    variant === "slim" && props.isPinned && !props.leadRelated && variantAction === "settle";
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const canTriageThread = !useEnvironmentScopeDenied(
    thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const pendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const { leaseLiveStatus: leased, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(
    props.isActive,
  );
  // A preview row draws from its thread alone: its sample checkouts and links don't exist.
  const leaseLiveStatus = leased && !props.preview;
  const { revealRef } = props;
  const rowRef = (row: HTMLElement | null) => {
    const stopReveal = row === null ? undefined : revealRef?.(row, threadKey);
    const releaseLease = leaseRowRef(row);
    if (!stopReveal) return releaseLease;
    return () => {
      stopReveal();
      releaseLease?.();
    };
  };
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, messages);
  const terminalProcessCount = runningTerminalIds.length;
  const hasUnsentDraft = useThreadHasUnsentDraft(props.isRouteThread ? null : threadRef);
  const handleDiscardDraftClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    discardComposerDraft(threadRef);
  };

  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const branchTarget =
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? { environmentId: thread.environmentId, cwd: gitCwd }
      : null;
  const gitStatus = useEnvironmentQuery(
    branchTarget === null
      ? null
      : vcsEnvironment.branch({
          environmentId: branchTarget.environmentId,
          input: { cwd: branchTarget.cwd },
        }),
  );
  useAtomMount(vcsBranchRevalidation(branchTarget));
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus, props.project);
  // PM and subagent rows keep a failed run visible after a visit, like PM urgency does.
  const keepsFailedRun =
    props.leadDetails !== undefined ||
    (props.nested &&
      props.nestedHub?.kind !== "project_thread" &&
      props.nestedHub?.kind !== "general_thread");
  const { isUnread, status, isWoke, topStatus } = resolveSidebarThreadStatus(
    thread,
    lastVisitedAt,
    props.wokeAt,
    gt,
    keepsFailedRun ? resolveLeadThreadListStatus(thread) : undefined,
  );
  const shouldRecede =
    !isTransitioningRow &&
    shouldRecedeThreadListRow({
      status,
      isUnread,
      isWoke,
      isActive: props.isActive,
      isSelected,
    });
  const wokeLabel = gt({ context: "thread status: woke from snooze" })`Woke`;
  const isWokeStatus = topStatus?.icon === "woke";

  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });

  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : formatModelSlugName(thread.modelSelection.model);

  const projectIconFallbacks = props.projectIconFallbacks ?? [];
  const detailsTooltip = (
    <SidebarThreadTooltip
      thread={checkoutThread}
      project={props.project}
      projectIconFallbacks={projectIconFallbacks}
      projectDisplayName={props.projectDisplayName}
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      providerEntry={providerEntry}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
      showInstanceBadge={showInstanceBadge}
      modelInstanceId={modelInstanceId}
      modelLabel={modelLabel}
      branchMismatch={branchMismatch}
      terminalStatus={terminalStatus}
      terminalProcessCount={terminalProcessCount}
    />
  );

  const threadPrefetch = useThreadIntentPrefetch(threadRef);
  // A preview's sample thread does not exist on the server, so hovering it fetches nothing.
  const intentPrefetch = props.preview ? NO_INTENT_PREFETCH : threadPrefetch;
  const handleClick = (event: ReactMouseEvent) => {
    onThreadClick(event, threadRef);
  };
  const wokeAt = isWoke ? props.wokeAt : null;
  const handleDismissWoke = wokeAt === null ? null : () => onAcknowledgeWoke(threadRef, wokeAt);
  const handleAcknowledgeWokeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    handleDismissWoke?.();
  };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(threadRef, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (
      event.key === "F2" &&
      !isRenaming &&
      readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
    ) {
      event.preventDefault();
      onStartRename(threadRef, thread.title);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onThreadActivate(threadRef);
  };
  const handleLeadKeyDownCapture = (event: ReactKeyboardEvent) => {
    if (
      !props.leadDetails?.onToggle ||
      event.target !== event.currentTarget ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    if (event.key === "ArrowRight" && !props.leadDetails.expanded) {
      event.preventDefault();
      event.stopPropagation();
      props.leadDetails.onToggle();
    } else if (event.key === "ArrowLeft" && props.leadDetails.expanded) {
      event.preventDefault();
      event.stopPropagation();
      props.leadDetails.onToggle();
    }
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (
      !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) ||
      isRenaming ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    event.preventDefault();
    onStartRename(threadRef, thread.title);
  };
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = onFileDropThreads
    ? makeWorkspaceFileDropHandlers({
        setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
        addFiles: (files) => {
          onFileDropThreads(threadRef, files);
        },
        addFolders: () => {},
      })
    : null;
  const handleSettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onSettle(threadRef);
  };
  const handleActionPointerDown = (event: ReactPointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    onActionSweepStart(threadRef, variantAction, event.nativeEvent);
  };
  const handleUnsettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsettle(threadRef);
  };
  const handleUnsnoozeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsnooze(threadRef);
  };
  const handleSnoozePreset = (preset: Pick<SnoozePreset, "snoozedUntil">) => {
    onSnooze(threadRef, preset);
  };
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // If the turn isn't queued even at zero message age, no clock reading
  // could make it queued. Skip the clock reset and its extra render as the
  // thread streams. Otherwise keep the clock in state so the compiler can't freeze it.
  const snoozeGateKey = hasQueuedTurnStart(thread, { now: thread.latestUserMessageAt ?? "" })
    ? thread
    : null;
  const [snoozeGateClock, setSnoozeGateClock] = useState(() => ({
    key: snoozeGateKey,
    now: new Date().toISOString(),
  }));
  if (snoozeGateClock.key !== snoozeGateKey) {
    // oxlint-disable-next-line react/purity -- Reseeds the snooze gate clock only in the render-phase adjustment that runs when the thread changes.
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date().toISOString() });
  }
  const snoozeGateNow = snoozeGateClock.now;
  const snoozeGateExpiryMs = hasQueuedTurnStart(thread, { now: snoozeGateNow })
    ? Date.parse(thread.latestUserMessageAt ?? "") + QUEUED_TURN_START_GRACE_MS
    : Number.NaN;
  // A gate still closed past its expiry is held by runtime status, not time,
  // so no clock tick can open it.
  const snoozeGateOpensAt =
    Number.isFinite(snoozeGateExpiryMs) && snoozeGateExpiryMs > Date.parse(snoozeGateNow)
      ? snoozeGateExpiryMs + 50
      : null;
  const snoozeGateOpened = useDeadlinePassed(snoozeGateOpensAt);
  if (snoozeGateOpened && snoozeGateOpensAt !== null) {
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showSnoozeButton =
    canTriageThread && props.snoozeSupported && canSnooze(thread, { now: snoozeGateNow });
  // Closing here, not just masking, keeps the menu from reopening when the button returns.
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  const jumpHintLabel = snoozeMenuOpen ? null : props.jumpLabel;
  const hasSelectedSurface = props.isActive || isSelected || props.sweepAction !== null;
  const leadOwnStatus =
    props.leadDetails === undefined
      ? null
      : resolveLeadThreadListStatus({ ...thread, pendingSubagentRequest: null });
  const leadNeedsAttention =
    leadOwnStatus === "approval" ||
    leadOwnStatus === "input" ||
    leadOwnStatus === "action" ||
    leadOwnStatus === "request" ||
    leadOwnStatus === "limited";
  const { subagentDetails } = props;
  const subagentSummary = subagentDetails?.summary;
  const isLeadChild = props.nested && props.nestedHub?.kind !== "general_thread";
  const canFlash = !isLeadChild && !props.preview;
  const inputSignatures = !canFlash
    ? []
    : [
        ...sidebarInputSignatures(thread, props.leadDetails === undefined),
        ...(props.leadDetails?.inputSignatures ?? subagentDetails?.inputSignatures ?? []),
      ];
  const inputFlash = useSidebarInputFlash(
    threadKey,
    inputSignatures,
    canFlash,
    props.isRouteThread,
    props.leadDetails?.viewedChildSignatures ?? subagentDetails?.viewedChildSignatures,
  );
  const needsAttention = inputSignatures.length > 0 || leadNeedsAttention;
  const canDimRow = !hasSelectedSurface && !props.sortable?.isDragging && !isFileDragOver;
  const dimmedRowClassName = "opacity-50 hover:opacity-100 focus-within:opacity-100";
  const shouldDimIdleThread = shouldRecede && status === "ready" && !needsAttention;
  const dimmedThreadClassName = shouldDimIdleThread
    ? dimmedRowClassName
    : "opacity-55 hover:opacity-100 focus-visible:opacity-100";
  const inputFlashAttribute = inputFlash ? "true" : undefined;
  // A thread dragged on its own can land in another group, so it drops its tint.
  const groupTint =
    variant === "outline" && props.dragInGroup == null ? props.groupTint : undefined;
  const rowSurfaceClassName = cn(
    "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    variantAction === "unsettle" &&
      !props.isActive &&
      !props.nested &&
      !props.leadDetails &&
      "[&:not(:hover):not(:focus-within)_*:not(.live-activity-focus_*)]:text-secondary-label",
    props.isActive &&
      "forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
    needsAttention && !isFileDragOver && !props.sortable?.isDragging
      ? hasSelectedSurface
        ? "sidebar-row-attention-selected text-sidebar-foreground"
        : "sidebar-row-attention text-sidebar-foreground"
      : hasSelectedSurface
        ? "sidebar-row-selected text-sidebar-foreground"
        : hasUnsentDraft
          ? cn(
              groupTint ? groupedDraftSurfaceClassName : draftSurfaceClassName,
              "text-sidebar-foreground",
            )
          : shouldRecede
            ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    isFileDragOver && "ring-1 ring-inset ring-primary/70",
    isFileDragOver && !props.isActive && !isSelected && "bg-sidebar-row-hover",
    props.sortable?.isDragging &&
      "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg",
  );
  const sortable = props.sortable;
  const sortableRootProps = sortable
    ? {
        ref: sortable.setNodeRef,
        style: {
          transform: props.followsGroupDrag
            ? `translate3d(0, var(${SIDEBAR_GROUP_DRAG_OFFSET}, 0px), 0)`
            : CSS.Translate.toString(sortable.transform),
          transition: props.followsGroupDrag ? "none" : sortable.transition,
          // A zero-height boundary also makes dnd-kit scale the source to
          // zero. Only projected peers use scaleY as a visibility sentinel.
          visibility:
            !sortable.isDragging && !props.followsGroupDrag && sortable.transform?.scaleY === 0
              ? ("hidden" as const)
              : undefined,
        },
        ...sortable.listeners,
      }
    : { style: undefined };
  const destinationVerb = sortable?.isDragging
    ? props.dropVerb
    : props.sweepAction === "unsnooze"
      ? "wake"
      : props.sweepAction;
  const dragDestination =
    destinationVerb !== null ? (
      <span
        role="status"
        className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-primary/40 bg-primary/10 px-1.5 text-2xs font-medium text-primary"
      >
        {dropVerbBadge[destinationVerb]}
      </span>
    ) : null;

  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: pendingSync ? gt`Pending` : (topStatus?.label ?? null),
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  const visibleTitle =
    props.nestedUnderLeadTitle === undefined
      ? thread.title
      : displayWorkerTitle(props.nestedUnderLeadTitle, thread.title);
  const titleContent = isRenaming ? (
    <ThreadRenameInput
      title={renamingTitle}
      onTitleChange={onRenameTitleChange}
      onCommit={() => onCommitRename(threadRef, renamingTitle)}
      onCancel={onCancelRename}
      // Card lines clip their overflow, so only padded slim and folder rows can let the frame bleed.
      // Stretched, so a spacer on the title's line cannot take half the field.
      className={cn("min-w-0 flex-1", variant !== "card" && "-mx-1")}
    />
  ) : (
    <span
      data-aggregate-title={subagentDetails ? "" : undefined}
      ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
      className={cn(
        "min-w-0 text-start text-sm max-md:text-base transition-opacity motion-reduce:transition-none",
        "min-w-12 flex-1",
        shouldRecede ? "font-normal" : "font-medium",
        isRegeneratingTitle
          ? "relative truncate text-muted-foreground"
          : variant !== "slim"
            ? cn(
                "truncate",
                shouldRecede
                  ? "text-sidebar-foreground/75 group-hover/sidebar-row:text-sidebar-foreground group-focus-visible/sidebar-row:text-sidebar-foreground"
                  : status === "failed" && !isUnread && !isWoke
                    ? "text-sidebar-foreground/95"
                    : props.nested && !props.isActive && !isSelected
                      ? "text-sidebar-foreground/85"
                      : "text-sidebar-foreground",
              )
            : cn(
                "truncate",
                isTransitioningRow
                  ? "text-sidebar-foreground"
                  : cn(
                      "group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                      shouldRecede
                        ? "text-secondary-label"
                        : props.isActive ||
                            isWoke ||
                            status === "input" ||
                            status === "action" ||
                            status === "request"
                          ? "text-foreground"
                          : isUnread ||
                              status === "preparing" ||
                              status === "working" ||
                              status === "waiting"
                            ? "text-muted-foreground"
                            : "text-secondary-label/70",
                    ),
              ),
      )}
      dir={textDirection(visibleTitle)}
    >
      {visibleTitle}
      {isRegeneratingTitle ? (
        <ActivityShimmerOverlay className="truncate">{visibleTitle}</ActivityShimmerOverlay>
      ) : null}
    </span>
  );

  const threadTitle =
    isLeadChild && !isRenaming ? (
      <Tooltip>
        <TooltipTrigger render={titleContent} />
        <TooltipPopup>{thread.title}</TooltipPopup>
      </Tooltip>
    ) : (
      titleContent
    );

  const title = threadTitle;

  const inFolderVariant = variant === "folder" || variant === "folder-multiline";
  const isOrdinaryFolderRow =
    inFolderVariant &&
    !props.leadDetails &&
    !props.leadRelated &&
    !props.leadLabel &&
    !props.nested &&
    !props.isPinned;
  const draftIndicator = hasUnsentDraft ? (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={gt`Unsent draft`}
          data-testid={`sidebar-draft-indicator-${thread.id}`}
          className="inline-flex shrink-0 items-center"
        />
      }
      label={
        <>
          <T>Unsent draft</T>
        </>
      }
    >
      <SquarePenIcon aria-hidden className={draftPenClassName} />
    </SharedTooltipTrigger>
  ) : null;
  const hostPressureIcon = (
    <SidebarThreadHostPressureIcon environmentId={thread.environmentId} threadId={thread.id} />
  );

  const showsEnvironmentItem =
    props.leadDetails !== undefined ||
    !props.layout.hidden.some((token) => token.id === "environment");
  // When Sidebar passes a boolean hideHostIcon, rows skip environment subscriptions entirely.
  const inlineHostIcon =
    !showsEnvironmentItem ||
    props.environmentLabel === null ||
    props.environmentMachine === "server" ||
    props.environmentMachine === "laptop" ||
    props.hideHostIcon === true ? null : props.hideHostIcon === false || props.preview ? (
      <SidebarRowHostIconGlyph
        environmentLabel={props.environmentLabel}
        environmentMachine={props.environmentMachine}
      />
    ) : (
      <SidebarRowDefaultAwareHostIcon
        environmentId={thread.environmentId}
        environmentLabel={props.environmentLabel}
        environmentMachine={props.environmentMachine}
      />
    );
  const runningSubagents = thread.runningSubagentCount ?? 0;
  const subagentsLabel = gt`${plural(
    { count: runningSubagents },
    {
      one: part`${n} subagent running`,
      other: part`${n} subagents running`,
    },
  )}`;
  const subagentsBadge =
    thread.activeSubagents.length > 0 ? (
      <SidebarSubagentStack thread={thread} />
    ) : runningSubagents > 0 ? (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={subagentsLabel}
            className="inline-flex shrink-0 items-center gap-1 text-xs text-secondary-label"
          />
        }
        side="top"
        label={subagentsLabel}
      >
        {runningSubagents}
      </SharedTooltipTrigger>
    ) : null;
  const leadOrChildStatus = (() => {
    if (pendingSync) {
      return {
        icon: "waiting" as const,
        className: "text-muted-foreground",
        label: gt`Pending`,
      };
    }
    if (status === "connecting" || status === "reconnecting" || status === "offline") {
      return {
        icon: "connection" as const,
        className: "text-muted-foreground",
        label:
          topStatus?.label ??
          (status === "connecting"
            ? gt`Connecting`
            : status === "reconnecting"
              ? gt`Reconnecting`
              : gt`Offline`),
      };
    }
    if (status === "approval") {
      return {
        icon: "approval" as const,
        className: "text-warning-foreground",
        label: gt({ context: "thread status: needs approval" })`Approval`,
      };
    }
    if (status === "input") {
      return {
        icon: "input" as const,
        className: "text-warning-foreground",
        label: gt`Needs input`,
      };
    }
    if (status === "action") {
      return {
        icon: "action" as const,
        className: "text-warning-foreground",
        label:
          topStatus?.label ??
          gt({
            context:
              "thread status: the agent waits until the user does something outside the thread",
          })`Needs you`,
      };
    }
    if (status === "request") {
      return {
        icon: "request" as const,
        className: "text-guest-foreground",
        label: topStatus?.label ?? gt({ context: "thread status: guest request" })`Request`,
      };
    }
    if (status === "preparing" || status === "working") {
      return {
        icon: "working" as const,
        className: "text-info-foreground",
        label: topStatus?.label ?? gt({ context: "thread status" })`Working`,
      };
    }
    if (status === "waiting") {
      return {
        icon: "waiting" as const,
        className: "text-muted-foreground",
        label: topStatus?.label ?? gt({ context: "thread status" })`Waiting`,
      };
    }
    if (status === "limited") {
      return {
        icon: "failed" as const,
        className: "text-warning-foreground",
        label: topStatus?.label ?? gt({ context: "thread status: usage limited" })`Limited`,
      };
    }
    if (
      status === "failed" ||
      (thread.settledOverride === "settled" && thread.latestRun?.status === "failed")
    ) {
      return {
        icon: "failed" as const,
        className: "text-error-foreground",
        label: gt({ context: "thread status" })`Failed`,
      };
    }
    if (isWokeStatus) {
      return {
        icon: "woke" as const,
        className: "text-info-foreground",
        label: wokeLabel,
      };
    }
    return {
      icon: "done" as const,
      className: "text-success-foreground",
      label: gt({ context: "thread status" })`Done`,
    };
  })();

  const leadOrChildDurationStart =
    status === "preparing" || status === "working"
      ? resolveWorkingStartedAt(thread)
      : status === "waiting"
        ? (thread.latestRun?.completedAt ?? null)
        : null;
  const leadOrChildStatusTooltip =
    leadOrChildDurationStart !== null ? (
      <span className="inline-flex items-center gap-1">
        {leadOrChildStatus.label}
        <WorkingDuration
          environmentId={thread.environmentId}
          startedAt={leadOrChildDurationStart}
        />
      </span>
    ) : (
      leadOrChildStatus.label
    );
  const leadOrChildStatusIcon = isWokeStatus ? (
    <SharedTooltipTrigger
      holdPositionOnExit
      render={
        <button
          type="button"
          aria-label={wokeLabel}
          onClick={handleAcknowledgeWokeClick}
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            leadOrChildStatus.className,
          )}
        />
      }
      label={wokeLabel}
    >
      <TopStatusIcon icon="woke" className="size-3.5" />
    </SharedTooltipTrigger>
  ) : (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={leadOrChildStatus.label}
          className={cn("inline-flex shrink-0 items-center", leadOrChildStatus.className)}
        />
      }
      label={leadOrChildStatusTooltip}
    >
      <TopStatusIcon icon={leadOrChildStatus.icon} className="size-3.5" />
    </SharedTooltipTrigger>
  );

  const rightAgeText = pendingSync ? (
    <PendingSyncLabel />
  ) : variantAction === "unsnooze" && props.snoozedUntil !== null ? (
    <span className="inline-flex items-center gap-1 text-info-foreground">
      <AlarmClockIcon aria-hidden className="size-3 shrink-0" />
      <SnoozeWakeLabel snoozedUntil={props.snoozedUntil} />
    </span>
  ) : (
    <RelativeTimeLabel
      timestamp={
        variantAction === "unsettle"
          ? resolveSettledThreadTimestamp(thread)
          : props.nestedHub?.kind === "general_thread"
            ? generalThreadAgeTimestamp(thread)
            : resolveThreadActivityTimestamp(thread)
      }
    />
  );

  const isFinishedInProcessSubagent =
    props.nestedHub?.isInProcessSubagent === true && props.nestedHub.finished === true;
  const isAwaitingSettleWorker = props.nestedHub?.awaitingSettle === true;

  const topLevelRightCluster = (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {isAwaitingSettleWorker ? (
        <SharedTooltipTrigger
          render={
            <span
              data-testid="subagent-to-settle-chip"
              className={cn(
                "pointer-events-auto shrink-0 rounded-full bg-secondary px-1.5 text-3xs leading-4 text-sidebar-muted-foreground",
                props.nested && "hidden @[240px]/sidebar-row:inline",
              )}
            />
          }
          label={gt`Done, awaiting PM settle`}
        >
          <T>to settle</T>
        </SharedTooltipTrigger>
      ) : null}
      {isFinishedInProcessSubagent ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              data-testid="sidebar-row-provider"
              aria-label={gt`In-process subagent`}
              className={cn(
                "pointer-events-auto inline-flex shrink-0 items-center",
                providerEntry === null && "size-3.5",
              )}
            />
          }
          label={gt`In-process subagent (no thread). Drops ~5 min after finishing`}
        >
          <SidebarProviderStack
            thread={thread}
            providerEntryByInstanceId={props.providerEntryByInstanceId}
            iconClassName="opacity-90"
            currentOnly
          />
        </SharedTooltipTrigger>
      ) : (
        <span
          aria-hidden
          data-testid="sidebar-row-provider"
          className="pointer-events-none inline-flex shrink-0 items-center"
        >
          <SidebarProviderStack
            thread={thread}
            providerEntryByInstanceId={props.providerEntryByInstanceId}
            iconClassName="opacity-90"
            currentOnly={isOrdinaryFolderRow}
          />
        </span>
      )}
      <span className="min-w-7 text-right text-xs max-md:text-sm tabular-nums text-sidebar-muted-foreground">
        {rightAgeText}
      </span>
    </span>
  );

  const discardDraftButton = hasUnsentDraft ? (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={gt`Discard draft`}
          onClick={handleDiscardDraftClick}
          className="inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
        />
      }
      label={
        <>
          <T>Discard draft</T>
        </>
      }
    >
      <XIcon className="size-3.5" />
    </SharedTooltipTrigger>
  ) : null;

  const renderTopLevelRightSlot = (fullCardControls: boolean, includeProvider = true) => {
    if (sortable?.isDragging) return dragDestination;
    const hasHoverControls =
      props.leadDetails === undefined &&
      !isFinishedInProcessSubagent &&
      ((variantAction === "unsnooze" && props.snoozeSupported) ||
        (variantAction === "unsettle" && props.settlementSupported) ||
        (variantAction === "settle" &&
          (props.settlementSupported ||
            (fullCardControls && (showSnoozeButton || hasUnsentDraft)))));
    return (
      <>
        <span
          className={cn(
            "group/sidebar-status-slot relative flex h-5 shrink-0 items-stretch justify-end text-xs",
            includeProvider && "ml-auto",
            props.sweepAction !== null && "hidden",
            jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
          )}
        >
          <span
            className={cn(
              "pointer-events-none flex items-center self-center justify-self-end transition-opacity",
              hasHoverControls &&
                "group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0 group-any-hover/sidebar-row:opacity-0",
              snoozeMenuOpen && "pointer-events-none absolute right-0 opacity-0",
            )}
          >
            {includeProvider ? (
              topLevelRightCluster
            ) : (
              <span className="min-w-7 text-right text-xs max-md:text-sm tabular-nums text-sidebar-muted-foreground">
                {rightAgeText}
              </span>
            )}
          </span>
          {hasHoverControls ? (
            <span
              className={cn(
                "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
                snoozeMenuOpen && "pointer-events-auto static opacity-100",
              )}
            >
              {variantAction === "unsnooze" ? (
                <button
                  type="button"
                  aria-label={gt`Wake thread now`}
                  onClick={handleUnsnoozeClick}
                  onPointerDown={handleActionPointerDown}
                  className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  <AlarmClockOffIcon className="mb-px size-3" />
                </button>
              ) : variantAction === "unsettle" ? (
                <SharedTooltipTrigger
                  side="right"
                  render={
                    <button
                      type="button"
                      aria-label={gt`Un-settle thread`}
                      onClick={handleUnsettleClick}
                      onPointerDown={handleActionPointerDown}
                      className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    />
                  }
                  label={
                    <>
                      <T>Un-settle thread</T>
                    </>
                  }
                >
                  <Undo2Icon className="mb-px size-3.5" />
                </SharedTooltipTrigger>
              ) : fullCardControls ? (
                <>
                  {discardDraftButton}
                  {showSnoozeButton ? (
                    <SnoozeMenuButton
                      open={snoozeMenuOpen}
                      onOpenChange={setSnoozeMenuOpen}
                      onSnooze={handleSnoozePreset}
                      timestampFormat={props.timestampFormat}
                      environmentId={thread.environmentId}
                      onDismissWoke={handleDismissWoke}
                    />
                  ) : null}
                  {props.settlementSupported ? (
                    <SharedTooltipTrigger
                      side="right"
                      render={
                        <button
                          type="button"
                          aria-label={gt`Settle thread`}
                          onClick={handleSettleClick}
                          onPointerDown={handleActionPointerDown}
                          className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                        />
                      }
                      label={
                        <>
                          <T>Settle thread</T>
                        </>
                      }
                    >
                      <CheckIcon className="size-3.5" />
                      <T>Settle</T>
                    </SharedTooltipTrigger>
                  ) : null}
                </>
              ) : (
                <SharedTooltipTrigger
                  side="right"
                  render={
                    <button
                      type="button"
                      aria-label={gt`Settle thread`}
                      onClick={handleSettleClick}
                      onPointerDown={handleActionPointerDown}
                      className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    />
                  }
                  label={
                    <>
                      <T>Settle thread</T>
                    </>
                  }
                >
                  <CheckIcon className="size-3" />
                </SharedTooltipTrigger>
              )}
            </span>
          ) : null}
          {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
        </span>
        {props.sweepAction !== null ? dragDestination : null}
      </>
    );
  };

  if (props.leadDetails !== undefined) {
    const isCard = variant === "card";
    const isDesk = props.project !== null && isDeskProject(props.project);
    const leadDisplayTitle = isDesk
      ? gt`Desk`
      : displayProjectLeadTitle(thread.title, props.projectDisplayName);
    const leadOwnIsLive =
      leadNeedsAttention ||
      leadOwnStatus === "failed" ||
      leadOwnStatus === "preparing" ||
      leadOwnStatus === "working" ||
      leadOwnStatus === "waiting";
    const isIdleLead =
      !props.isActive &&
      !isSelected &&
      (props.leadDetails.pmInactive ??
        (!leadOwnIsLive && props.leadDetails.hasLiveSubthreads !== true));
    const leadMarkerLabel = isDesk
      ? providerEntry !== null
        ? gt`Desk · ${{ provider: providerEntry.displayName }}`
        : gt`Desk`
      : providerEntry !== null
        ? gt`Project lead · ${{ provider: providerEntry.displayName }}`
        : gt`Project lead`;
    const leadMarkerIcon = (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={leadMarkerLabel}
            className="relative isolate mr-0.5 inline-flex size-4 shrink-0 items-center justify-center text-sidebar-foreground"
          />
        }
        label={leadMarkerLabel}
      >
        {isDesk ? (
          <DeskIcon aria-hidden className="size-4 shrink-0" />
        ) : (
          <LeadIcon aria-hidden className="size-4 shrink-0" />
        )}
        {providerEntry !== null ? (
          <span
            aria-hidden
            data-testid="sidebar-lead-provider-badge"
            className="pointer-events-none absolute -right-1 -bottom-1 inline-flex size-3 items-center justify-center rounded-sm bg-sidebar ring-1 ring-sidebar-border"
          >
            <SidebarProviderStack
              thread={thread}
              providerEntryByInstanceId={props.providerEntryByInstanceId}
              iconClassName="size-2.5"
              showBadge={false}
              currentOnly
            />
          </span>
        ) : null}
      </SharedTooltipTrigger>
    );
    const pmTitleContent = isRenaming ? (
      <ThreadRenameInput
        title={renamingTitle}
        onTitleChange={onRenameTitleChange}
        onCommit={() => onCommitRename(threadRef, renamingTitle)}
        onCancel={onCancelRename}
      />
    ) : (
      <span
        ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
        data-aggregate-title
        className={cn(
          "min-w-0 truncate text-start text-sm max-md:text-base transition-opacity motion-reduce:transition-none",
          isRegeneratingTitle
            ? "relative font-semibold text-muted-foreground"
            : isIdleLead
              ? "font-normal text-muted-foreground"
              : "font-semibold text-foreground",
        )}
        dir={textDirection(leadDisplayTitle)}
      >
        {leadDisplayTitle}
        {isRegeneratingTitle ? (
          <ActivityShimmerOverlay className="truncate">{leadDisplayTitle}</ActivityShimmerOverlay>
        ) : null}
      </span>
    );
    return (
      <li
        data-thread-item={threadKey}
        data-sidebar-section={props.section}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          "list-none [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(8)] max-md:[contain-intrinsic-size:auto_--spacing(11)]",
          sortable?.isDragging && "relative z-20",
        )}
      >
        <ThreadHoverCardTrigger
          card={detailsTooltip}
          disabled={isRenaming || snoozeMenuOpen || sortable?.isDragging || props.preview}
          render={
            <div
              ref={rowRef}
              role="button"
              tabIndex={0}
              data-sidebar-row={props.navigationKey ?? threadKey}
              data-input-flash={inputFlashAttribute}
              data-sidebar-parent={props.navigationParent}
              data-aggregate-row
              data-lead-attention={needsAttention ? "true" : undefined}
              data-lead-idle={isIdleLead ? "true" : undefined}
              aria-label={accessibility.label}
              aria-current={accessibility.current}
              data-testid={isCard ? "sidebar-row-card" : "sidebar-row-folder"}
              aria-busy={isRegeneratingTitle || undefined}
              className={cn(
                rowSurfaceClassName,
                "flex h-8 max-md:h-11 items-center gap-1.5 px-2",
                isIdleLead &&
                  canDimRow &&
                  !isUnread &&
                  !isWoke &&
                  !needsAttention &&
                  !leadOwnIsLive &&
                  dimmedRowClassName,
              )}
              onClick={handleClick}
              onPointerEnter={intentPrefetch.onPointerEnter}
              onPointerLeave={intentPrefetch.onPointerLeave}
              onPointerDown={intentPrefetch.onPointerDown}
              onDoubleClick={handleDoubleClick}
              onKeyDownCapture={handleLeadKeyDownCapture}
              onKeyDown={handleKeyDown}
              onContextMenu={handleContextMenu}
            />
          }
        >
          {props.leadDetails.toggle}
          {leadMarkerIcon}
          <div
            data-aggregate-title-slot
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
          >
            {!isRenaming ? inlineHostIcon : null}
            {pmTitleContent}
            {draftIndicator}
            {hostPressureIcon}
          </div>
          {isRegeneratingTitle ? (
            <span role="status" className="sr-only">
              <T>Regenerating title</T>
            </span>
          ) : null}
          {props.leadDetails.summary}
          {renderTopLevelRightSlot(isCard, false)}
        </ThreadHoverCardTrigger>
      </li>
    );
  }

  const isGeneralThread = props.nestedHub?.kind === "general_thread";
  const isProjectThread = props.nestedHub?.kind === "project_thread";
  const regularThreadMarker = (
    <span
      aria-hidden
      data-testid="sidebar-thread-marker"
      className="relative isolate ml-0.5 mr-0.5 inline-flex size-4 max-md:size-5 shrink-0 items-center justify-center text-sidebar-foreground"
    >
      <MessageCircleIcon className="size-4 max-md:size-5" />
      {providerEntry !== null ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 inline-flex size-3 items-center justify-center rounded-sm bg-sidebar ring-1 ring-sidebar-border">
          <SidebarProviderStack
            thread={thread}
            providerEntryByInstanceId={props.providerEntryByInstanceId}
            iconClassName="size-2.5"
            currentOnly
          />
        </span>
      ) : null}
    </span>
  );
  const isRegularThread = isGeneralThread || (!props.nested && !props.leadRelated);
  const folderLeadingStatus = pendingSync
    ? null
    : (topStatus ??
      ((isRegularThread || isProjectThread || isOrdinaryFolderRow || isTransitioningRow) &&
      status === "ready" &&
      thread.latestRun?.status === "completed"
        ? {
            label: gt({ context: "thread status" })`Done`,
            icon: "doneViewed" as const,
            className: "text-success-foreground",
          }
        : null));
  const dismissFolderWoke = isWokeStatus ? (
    <SharedTooltipTrigger
      holdPositionOnExit
      render={
        <button
          type="button"
          aria-label={gt`Dismiss Woke notification`}
          onClick={handleAcknowledgeWokeClick}
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            folderLeadingStatus?.className,
          )}
        />
      }
      label={<T>Dismiss Woke notification</T>}
    >
      <TopStatusIcon icon="woke" className="size-3.5" />
    </SharedTooltipTrigger>
  ) : null;
  const folderLeadingStatusIcon =
    !(isRegularThread || isProjectThread || isOrdinaryFolderRow || isTransitioningRow) ||
    folderLeadingStatus === null ? null : isWokeStatus ? (
      subagentDetails && !isRegularThread ? (
        <TopStatusIcon icon="woke" className={cn("size-3.5", folderLeadingStatus.className)} />
      ) : (
        dismissFolderWoke
      )
    ) : (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={folderLeadingStatus.label}
            className={cn("inline-flex shrink-0 items-center", folderLeadingStatus.className)}
          />
        }
        label={
          leadOrChildDurationStart !== null ? (
            <span className="inline-flex items-center gap-1">
              {folderLeadingStatus.label}
              <WorkingDuration
                environmentId={thread.environmentId}
                startedAt={leadOrChildDurationStart}
              />
            </span>
          ) : (
            folderLeadingStatus.label
          )
        }
      >
        <TopStatusIcon icon={folderLeadingStatus.icon} className="size-3.5" />
      </SharedTooltipTrigger>
    );
  const suppressLeadingStatus =
    subagentDetails !== undefined
      ? !showParentStatus({
          expanded: subagentDetails.expanded,
          hasUnsettledSubthreads: subagentDetails.hasUnsettledSubthreads,
          icon: folderLeadingStatus?.icon ?? null,
        })
      : props.nestedHub?.expandedWithVisibleSubagents === true &&
        !showParentStatus({
          expanded: true,
          hasUnsettledSubthreads: true,
          icon: folderLeadingStatus?.icon ?? null,
        });
  const visibleFolderLeadingStatusIcon = suppressLeadingStatus ? null : folderLeadingStatusIcon;
  const folderLeadingSlot =
    subagentDetails && visibleFolderLeadingStatusIcon ? (
      <SidebarSubagentToggle details={subagentDetails} icon={visibleFolderLeadingStatusIcon} />
    ) : (
      visibleFolderLeadingStatusIcon
    );
  const folderFallbackToggle =
    subagentDetails && !visibleFolderLeadingStatusIcon ? (
      <SidebarSubagentToggle details={subagentDetails} icon={null} />
    ) : null;
  const dismissSubagentWoke =
    subagentDetails && visibleFolderLeadingStatusIcon ? dismissFolderWoke : null;

  if (isRegularThread) {
    const outline = variant === "outline";
    const inFolder = inFolderVariant || isGeneralThread;
    const isDimmedRow = canDimRow && (shouldDimIdleThread || props.dimmed === true);
    return (
      <li
        data-thread-item={threadKey}
        data-sidebar-section={props.section}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          "list-none [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(8)] max-md:[contain-intrinsic-size:auto_--spacing(11)]",
          sortable?.isDragging && "relative z-20",
          props.followsGroupDrag && "z-20 bg-sidebar",
          (props.dragInGroup ?? outline) && "ps-5",
          outline && "relative",
          groupTint &&
            cn(
              "isolate before:absolute before:inset-x-0 before:-top-px before:bottom-0 before:-z-10",
              props.lastInGroup && "before:rounded-b-md",
              projectIconTintClassName(groupTint),
            ),
        )}
      >
        {outline && props.dragInGroup !== false ? (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute start-3 -top-px bottom-0 w-2",
              "text-sidebar-foreground",
              props.activeGroup ? "opacity-40" : "opacity-20",
            )}
          >
            {props.lastInGroup ? null : (
              <span className="absolute inset-y-0 start-0 border-s border-current" />
            )}
            <span className="absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es border-s border-b border-current" />
          </span>
        ) : null}
        <ThreadHoverCardTrigger
          card={detailsTooltip}
          disabled={isRenaming || snoozeMenuOpen || sortable?.isDragging || props.preview}
          render={
            <div
              ref={rowRef}
              role="button"
              tabIndex={0}
              data-sidebar-row={props.navigationKey ?? threadKey}
              data-input-flash={inputFlashAttribute}
              data-sidebar-parent={props.navigationParent}
              data-aggregate-row={subagentDetails ? "" : undefined}
              aria-expanded={subagentDetails?.expanded}
              data-dimmed={isDimmedRow ? "true" : undefined}
              data-nesting-depth={isGeneralThread ? props.nestedHub?.depth : undefined}
              data-visual-depth={isGeneralThread ? props.nestedHub?.depth : undefined}
              aria-label={accessibility.label}
              aria-current={accessibility.current}
              data-testid={
                outline
                  ? "sidebar-row-outline"
                  : inFolder
                    ? "sidebar-row-folder"
                    : variant === "card"
                      ? "sidebar-row-card"
                      : "sidebar-row-slim"
              }
              aria-busy={isRegeneratingTitle || undefined}
              className={cn(
                rowSurfaceClassName,
                "flex h-8 max-md:h-11 items-center gap-1.5 px-2",
                isDimmedRow && dimmedThreadClassName,
              )}
              onClick={handleClick}
              onPointerEnter={intentPrefetch.onPointerEnter}
              onPointerLeave={intentPrefetch.onPointerLeave}
              onPointerDown={intentPrefetch.onPointerDown}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleKeyDown}
              onContextMenu={handleContextMenu}
            />
          }
        >
          {subagentDetails ? (
            <SidebarSubagentToggle details={subagentDetails} icon={null} alwaysVisible />
          ) : (
            <span aria-hidden className="size-3.5 shrink-0" />
          )}
          {regularThreadMarker}
          <div
            data-aggregate-title-slot={subagentDetails ? "" : undefined}
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
          >
            {!isRenaming ? inlineHostIcon : null}
            {title}
            {draftIndicator}
            {props.leadLabel}
            {hostPressureIcon}
          </div>
          {isRegeneratingTitle ? (
            <span role="status" className="sr-only">
              <T>Regenerating title</T>
            </span>
          ) : null}
          {showParentStatus({
            expanded: subagentDetails?.expanded ?? false,
            hasUnsettledSubthreads: subagentDetails?.hasUnsettledSubthreads ?? false,
            icon: folderLeadingStatus?.icon ?? null,
          })
            ? folderLeadingStatusIcon
            : null}
          {subagentSummary ?? (thread.activeSubagents.length === 0 ? subagentsBadge : null)}
          {renderTopLevelRightSlot(variant === "card" || isTransitioningRow, false)}
        </ThreadHoverCardTrigger>
      </li>
    );
  }

  if (props.nested) {
    const depth = props.nestedHub?.depth ?? 1;
    const visualDepth = Math.min(Math.max(depth, 1), LEAD_SUBAGENT_MAX_VISUAL_DEPTH);
    const isDimmedNested =
      canDimRow &&
      (shouldDimIdleThread || props.dimmed === true || props.nestedHub?.finished === true);
    const nestedLeadingIcon =
      isGeneralThread || isProjectThread ? folderLeadingSlot : leadOrChildStatusIcon;
    const depthChip =
      depth > LEAD_SUBAGENT_MAX_VISUAL_DEPTH ? (
        <SharedTooltipTrigger
          render={
            <span
              data-testid="subagent-depth-chip"
              className="shrink-0 rounded bg-secondary px-1 text-3xs font-semibold leading-4 text-sidebar-muted-foreground"
            />
          }
          label={gt`Nesting level ${{ depth }}`}
        >
          {`L${depth}`}
        </SharedTooltipTrigger>
      ) : null;
    const nestedRowContent = (
      <ThreadHoverCardTrigger
        card={detailsTooltip}
        disabled={isRenaming || sortable?.isDragging || props.preview}
        render={
          <div
            ref={rowRef}
            role="button"
            tabIndex={0}
            data-sidebar-row={props.navigationKey ?? threadKey}
            data-input-flash={inputFlashAttribute}
            data-sidebar-parent={props.navigationParent}
            data-aggregate-row={subagentDetails ? "" : undefined}
            aria-expanded={subagentDetails?.expanded}
            data-dimmed={isDimmedNested ? "true" : undefined}
            data-nesting-depth={depth}
            data-visual-depth={visualDepth}
            aria-label={accessibility.label}
            aria-current={accessibility.current}
            data-testid="sidebar-row-folder"
            aria-busy={isRegeneratingTitle || undefined}
            className={cn(
              rowSurfaceClassName,
              "@container/sidebar-row flex h-8 max-md:h-11 items-center gap-1.5 px-2",
              isDimmedNested && dimmedThreadClassName,
            )}
            onClick={handleClick}
            onPointerEnter={intentPrefetch.onPointerEnter}
            onPointerLeave={intentPrefetch.onPointerLeave}
            onPointerDown={intentPrefetch.onPointerDown}
            onDoubleClick={handleDoubleClick}
            onKeyDown={handleKeyDown}
            onContextMenu={handleContextMenu}
          />
        }
      >
        <div
          data-aggregate-title-slot={subagentDetails ? "" : undefined}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1.5",
            !subagentDetails && "overflow-hidden",
          )}
        >
          {nestedLeadingIcon}
          {depthChip}
          {draftIndicator}
          {threadTitle}
          {hostPressureIcon}
        </div>
        {isRegeneratingTitle ? (
          <span role="status" className="sr-only">
            <T>Regenerating title</T>
          </span>
        ) : null}
        {dismissSubagentWoke}
        {folderFallbackToggle}
        {subagentSummary}
        {renderTopLevelRightSlot(false)}
      </ThreadHoverCardTrigger>
    );
    return (
      <li
        data-thread-item={threadKey}
        data-sidebar-section={props.section}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          "ms-5.5 list-none border-s border-sidebar-border ps-1 [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(8)] max-md:[contain-intrinsic-size:auto_--spacing(11)]",
          sortable?.isDragging && "relative z-20",
        )}
      >
        {sidebarNestedRails(nestedRowContent, visualDepth - (props.nestedHub?.inFolder ? 1 : 0))}
      </li>
    );
  }

  return null;
});

const scrollHighlightedResultIntoView = (node: HTMLLIElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

export const SidebarSearchResultRow = memo(function SidebarSearchResultRow(props: {
  isSettled: boolean;
  thread: SidebarThreadSummary;
  project: EnvironmentProject | null;
  projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  isHighlighted: boolean;
  isKeyboardHighlighted?: boolean;
  scrollIntoView: boolean;
  isRouteActive: boolean;
  resultId: string;
  resultIndex: number;
  searchMatch: EnvironmentThreadSearchMatch | null;
  searchQuery: string;
  /** The query `searchMatch` was found for, which lags `searchQuery` while a search runs. */
  searchMatchQuery?: string;
  onHighlight: (resultIndex: number) => void;
  onSelect: (thread: SidebarThreadSummary) => void;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDropThreads: (threadRef: ScopedThreadRef, files: File[]) => void;
}) {
  const messages = useMessages();
  const thread =
    useQuietThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id)) ??
    props.thread;
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isRouteActive,
  });
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  // Results only drag out as chat context; the row keeps its own listbox attributes.
  const { listeners: dragListeners, setNodeRef: setDragNodeRef } = useDraggable({
    id: scopedThreadKey(threadRef),
  });
  const { leaseLiveStatus, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(
    props.isHighlighted || props.isRouteActive,
  );
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const rowRef = (row: HTMLElement | null) => {
    setDragNodeRef(row);
    return leaseRowRef(row);
  };
  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const branchTarget =
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? { environmentId: thread.environmentId, cwd: gitCwd }
      : null;
  const gitStatus = useEnvironmentQuery(
    branchTarget === null
      ? null
      : vcsEnvironment.branch({
          environmentId: branchTarget.environmentId,
          input: { cwd: branchTarget.cwd },
        }),
  );
  useAtomMount(vcsBranchRevalidation(branchTarget));
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus, props.project);
  const projectIconFallbacks = props.projectIconFallbacks ?? [];
  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : thread.modelSelection.model;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, messages);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const onFileDropThreads = props.onFileDropThreads;
  const fileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
    addFiles: (files) => {
      onFileDropThreads(threadRef, files);
    },
    addFolders: () => {},
  });
  return (
    <li
      ref={props.scrollIntoView ? scrollHighlightedResultIntoView : undefined}
      role="presentation"
      className="list-none"
      {...fileDropHandlers}
    >
      <ThreadHoverCardTrigger
        card={
          <SidebarThreadTooltip
            thread={checkoutThread}
            project={props.project}
            projectIconFallbacks={projectIconFallbacks}
            projectDisplayName={props.projectDisplayName}
            environmentLabel={props.environmentLabel}
            environmentMachine={props.environmentMachine}
            providerEntry={providerEntry}
            providerEntryByInstanceId={props.providerEntryByInstanceId}
            showInstanceBadge={showInstanceBadge}
            modelInstanceId={modelInstanceId}
            modelLabel={modelLabel}
            branchMismatch={branchMismatch}
            terminalStatus={terminalStatus}
            terminalProcessCount={runningTerminalIds.length}
          />
        }
        render={
          <button
            ref={rowRef}
            id={props.resultId}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={props.isHighlighted}
            aria-current={accessibility.current}
            aria-describedby={`${props.resultId}-pr`}
            aria-label={accessibility.label}
            {...dragListeners}
            onMouseMove={() => props.onHighlight(props.resultIndex)}
            // Focus stays in the search box, as for Enter. A focused result would lose focus as
            // the results close, and its recovery scrolls the list away from the opened thread.
            // dnd-kit ignores a prevented press, so the drag listener runs first.
            onPointerDown={(event) => {
              dragListeners?.onPointerDown?.(event);
              event.preventDefault();
            }}
            onClick={() => props.onSelect(props.thread)}
            onContextMenu={(event) => {
              event.preventDefault();
              props.onContextMenu(
                threadRef,
                { x: event.clientX, y: event.clientY },
                contextMenuSourceOf(event),
              );
            }}
            className={cn(
              "group/sidebar-row flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm outline-none",
              props.isHighlighted || props.isRouteActive
                ? "bg-sidebar-row-active text-sidebar-foreground"
                : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              // Show the focus ring only for keyboard navigation; keep the forced-colors outline for active selection.
              props.isKeyboardHighlighted && "ring-2 ring-inset ring-ring",
              props.isHighlighted &&
                "forced-colors:outline-solid forced-colors:outline-2 forced-colors:-outline-offset-2",
              isFileDragOver && "ring-1 ring-inset ring-primary/70",
              isFileDragOver && !props.isRouteActive && "bg-sidebar-row-hover",
            )}
          />
        }
      >
        {props.project ? (
          <ProjectFavicon
            project={props.project}
            fallbackProjects={projectIconFallbacks}
            className={cn(
              "size-4 shrink-0 transition-opacity",
              props.isSettled &&
                !props.isRouteActive &&
                !props.isHighlighted &&
                "opacity-40 grayscale group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
            )}
          />
        ) : null}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2.5">
            <span
              ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
              className={cn(
                "min-w-0 flex-1 truncate",
                props.isSettled ? "font-normal" : "font-medium",
                isRegeneratingTitle
                  ? "relative text-muted-foreground"
                  : props.isSettled && !props.isHighlighted && !props.isRouteActive
                    ? "text-secondary-label/70 group-hover/sidebar-row:text-foreground"
                    : "text-foreground",
              )}
              dir={textDirection(thread.title)}
            >
              {thread.title}
              {isRegeneratingTitle ? (
                <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
              ) : null}
            </span>
            <span id={`${props.resultId}-pr`} className="contents">
              <ThreadSearchPullRequestNumber
                thread={thread}
                query={props.searchQuery}
                enabled={leaseLiveStatus}
                settled={props.isSettled}
              />
            </span>
            <span className="min-w-8 shrink-0 text-right text-xs text-muted-foreground/55 tabular-nums">
              <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
            </span>
          </span>
          {props.searchMatch ? (
            <ThreadSearchMatchExcerpt
              match={{
                source: props.searchMatch.source,
                snippet: props.searchMatch.snippet,
                query: props.searchMatchQuery ?? props.searchQuery,
              }}
            />
          ) : null}
        </span>
      </ThreadHoverCardTrigger>
    </li>
  );
});
