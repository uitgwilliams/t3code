import type { ReactNode } from "react";
import { Fragment, useEffect } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  hasUnseenCompletion,
  resolveLeadThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, OrchestrationV2ShellSnapshot, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import { ChevronDownIcon, createLucideIcon, NetworkIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSnapshotAtom } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { useProjectLeadFamilies } from "./useProjectLeadFamilies";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarAggregateRings } from "./SidebarAggregateRings";
import {
  aggregateMemberState,
  type AggregateRingCounts,
  type AggregateRingMemberStates,
  type AggregateRingStatusKind,
} from "./sidebarAggregateRings.logic";
import {
  projectLeadThreadKey,
  type LeadProjectThreadItem,
  type LeadSubagentNode,
  type LeadThread,
  type VisibleLeadHub,
} from "./projectLead.logic";

export const LeadIcon = NetworkIcon;
export const DeskIcon = createLucideIcon("desk", [
  ["path", { d: "M2 6h20v4H2z", key: "top" }],
  ["path", { d: "M4 10v10h7V10m-7 5h7m9-5v5", key: "base" }],
]);

export interface SidebarLeadRowDetails {
  readonly pmInactive?: boolean;
  expanded: boolean;
  onToggle?: (() => void) | undefined;
  toggle: ReactNode;
  summary: ReactNode;
  hasLiveSubthreads?: boolean;
  inputSignatures?: readonly string[];
  viewedChildSignatures?: readonly string[];
}

export function LeadMissingBadge() {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <span className="truncate rounded bg-warning/10 px-1.5 text-2xs text-warning-foreground" />
      }
      label={gt`The configured lead thread could not be found.`}
    >
      <T>Lead missing</T>
    </SharedTooltipTrigger>
  );
}

export function LoadOmittedProjectLead(props: {
  environmentId: EnvironmentId;
  leadThreadId: ThreadId;
}) {
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  useProjectLeadFamilies(
    snapshot?.olderSettled != null &&
      !snapshot.threads.some((thread) => thread.id === props.leadThreadId)
      ? [props]
      : [],
  );
  return null;
}

const olderSettledCutBySnapshotAtom = new WeakMap<
  Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  Atom.Atom<number>
>();

function olderSettledCutAtom(snapshotAtom: Atom.Atom<OrchestrationV2ShellSnapshot | null>) {
  let derived = olderSettledCutBySnapshotAtom.get(snapshotAtom);
  if (!derived) {
    derived = Atom.make((get) => get(snapshotAtom)?.olderSettled?.asOfSequence ?? 0).pipe(
      Atom.withLabel("sidebar-lead-older-settled-cut"),
    );
    olderSettledCutBySnapshotAtom.set(snapshotAtom, derived);
  }
  return derived;
}

const LEAD_TOGGLE_SLOT_CLASS_NAME = "-my-1 -ms-1.5 -me-1.5 inline-flex size-7 shrink-0";

export function SidebarLeadGroup(props: {
  lead: LeadThread;
  leadRowKey: string;
  display: VisibleLeadHub & { expanded: boolean };
  onToggle?: (() => void) | undefined;
  onToggleShowAll: () => void;
  renderLead: (details: SidebarLeadRowDetails) => ReactNode;
  renderSubagent: (node: LeadSubagentNode, parentRowKey: string) => ReactNode;
  renderProjectThread: (item: LeadProjectThreadItem, parentRowKey: string) => ReactNode;
}) {
  const gt = useGT();
  const { lead, leadRowKey, display } = props;
  const onToggle = display.canExpand ? props.onToggle : undefined;
  const {
    counts,
    memberStates,
    hiddenLiveCounts,
    hiddenMemberStates,
    hasUnsettledSubthreads,
    visibleRows,
    hiddenCount,
    canShowLess,
  } = display;
  const expanded = display.expanded && onToggle !== undefined;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[leadRowKey]);
  const olderSettledCut = useAtomValue(
    olderSettledCutAtom(environmentSnapshotAtom(lead.environmentId)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the PM family only while expanded and retries failed or stale reads
  useEffect(() => {
    if (!expanded) return;
    const release = threadFamilies.mount(appAtomRegistry, lead.environmentId, lead.id);
    if (olderSettledCut > 0) {
      const read = appAtomRegistry.get(threadFamilies.familyAtom(lead.environmentId, lead.id));
      if (
        !read.waiting &&
        AsyncResult.isSuccess(read) &&
        read.value.snapshotSequence < olderSettledCut
      ) {
        threadFamilies.refresh(appAtomRegistry, lead.environmentId, lead.id);
      }
    }
    return release;
  }, [expanded, lead.environmentId, lead.id, olderSettledCut]);

  // Rule #31: show subthread aggregate when unsettled subthreads exist; otherwise show the PM's own status.
  // Rule #32: hide aggregate count on the header while expanded; a PM with no open subthreads keeps its own icon.
  let headerCounts: AggregateRingCounts = {};
  let headerMemberStates: AggregateRingMemberStates = {};
  let headerLabelOverrides: Partial<Record<AggregateRingStatusKind, string>> | undefined;
  // A PM's own failure or request stays visible even after a visit or behind open subthreads.
  const ownStatus = resolveLeadThreadListStatus({ ...lead, pendingSubagentRequest: null });
  const ownMemberState = aggregateMemberState(lead, ownStatus);
  const ownIsFailed = ownStatus === "failed" || ownStatus === "limited";
  const ownNeedsInput =
    ownStatus === "input" || ownStatus === "approval" || ownStatus === "request";
  const ownFailedLabel =
    ownStatus === "limited"
      ? gt({ context: "thread status: usage limited" })`Limited`
      : gt({ context: "thread status" })`Failed`;
  const ownNeedsInputLabel =
    ownStatus === "approval"
      ? gt({ context: "thread status: needs approval" })`Approval`
      : ownStatus === "request"
        ? gt({ context: "thread status: guest request" })`Request`
        : gt`Needs input`;
  if (hasUnsettledSubthreads) {
    if (!expanded) {
      headerCounts = {
        needsInput: counts.needsInput + (ownNeedsInput ? 1 : 0),
        working: counts.working,
        waiting: counts.waiting,
        failed: counts.failed + (ownIsFailed ? 1 : 0),
        done: counts.finished,
      };
      headerMemberStates =
        ownIsFailed || ownNeedsInput
          ? { ...memberStates, [leadRowKey]: ownMemberState }
          : memberStates;
      if (ownIsFailed && counts.failed === 0) {
        headerLabelOverrides = { failed: ownFailedLabel };
      } else if (ownNeedsInput && counts.needsInput === 0) {
        headerLabelOverrides = { needsInput: ownNeedsInputLabel };
      }
    } else if (ownIsFailed) {
      headerCounts = { failed: 1 };
      headerMemberStates = { [leadRowKey]: ownMemberState };
      headerLabelOverrides = { failed: ownFailedLabel };
    } else if (ownNeedsInput) {
      headerCounts = { needsInput: 1 };
      headerMemberStates = { [leadRowKey]: ownMemberState };
      headerLabelOverrides = { needsInput: ownNeedsInputLabel };
    }
  } else {
    const lastVisitedAt = resolveThreadLastVisitedAt(lead.lastVisitedAt, localLastVisitedAt);
    switch (ownStatus) {
      case "preparing":
        headerCounts = { working: 1 };
        headerLabelOverrides = { working: gt`Setting up` };
        break;
      case "working":
        headerCounts = { working: 1 };
        headerLabelOverrides = { working: gt({ context: "thread status" })`Working` };
        break;
      case "waiting":
        headerCounts = { waiting: 1 };
        headerLabelOverrides = { waiting: gt({ context: "thread status" })`Waiting` };
        break;
      case "input":
      case "approval":
      case "request":
        headerCounts = { needsInput: 1 };
        headerLabelOverrides = { needsInput: ownNeedsInputLabel };
        break;
      case "failed":
      case "limited":
        headerCounts = { failed: 1 };
        headerLabelOverrides = { failed: ownFailedLabel };
        break;
      case "ready":
        if (ownMemberState === "completed" && hasUnseenCompletion({ ...lead, lastVisitedAt })) {
          headerCounts = { done: 1 };
          headerLabelOverrides = { done: gt({ context: "thread status" })`Done` };
        }
        break;
      default:
        break;
    }
    headerMemberStates = { ...memberStates, [leadRowKey]: ownMemberState };
  }

  const showsOwnStatusOnly = expanded && hasUnsettledSubthreads;
  const summary =
    showsOwnStatusOnly && !ownIsFailed && !ownNeedsInput ? null : (
      // Remount when switching to the PM's own status so subthread exit ghosts don't linger.
      <SidebarAggregateRings
        key={showsOwnStatusOnly ? "own" : "aggregate"}
        counts={headerCounts}
        memberStates={headerMemberStates}
        labelOverrides={headerLabelOverrides}
        data-testid="sidebar-lead-summary"
      />
    );

  const leadRow = props.renderLead({
    expanded,
    onToggle,
    hasLiveSubthreads: counts.live > 0,
    inputSignatures: display.inputSignatures,
    viewedChildSignatures: display.viewedChildSignatures,
    toggle: onToggle ? (
      <button
        type="button"
        aria-label={gt`Toggle project lead group`}
        aria-expanded={expanded}
        className={cn(
          LEAD_TOGGLE_SLOT_CLASS_NAME,
          "cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey
          ) {
            return;
          }
          if (event.key === "ArrowRight" && !expanded) {
            event.preventDefault();
            event.stopPropagation();
            onToggle();
          } else if (event.key === "ArrowLeft" && expanded) {
            event.preventDefault();
            event.stopPropagation();
            onToggle();
          }
        }}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 transition-transform motion-reduce:transition-none",
            !expanded && "-rotate-90",
          )}
        />
      </button>
    ) : props.onToggle ? (
      <span aria-hidden className={LEAD_TOGGLE_SLOT_CLASS_NAME} />
    ) : null,
    summary,
  });

  const renderSubagentTree = (nodes: readonly LeadSubagentNode[], parentKey: string): ReactNode =>
    nodes.map((node) => {
      const nodeKey = projectLeadThreadKey(node.thread);
      return (
        <Fragment key={nodeKey}>
          {props.renderSubagent(node, parentKey)}
          {node.children.length > 0 ? renderSubagentTree(node.children, nodeKey) : null}
        </Fragment>
      );
    });

  const showMore = hiddenCount > 0;

  return (
    <>
      {leadRow}
      {visibleRows.map((row) => {
        const rowKey = projectLeadThreadKey(row.thread);
        return (
          <Fragment key={rowKey}>
            {row.type === "subagent"
              ? props.renderSubagent(row, leadRowKey)
              : props.renderProjectThread(row, leadRowKey)}
            {renderSubagentTree(row.type === "subagent" ? row.children : row.subagents, rowKey)}
          </Fragment>
        );
      })}
      {expanded && (showMore || canShowLess) ? (
        <li className="ms-5.5 list-none border-s border-sidebar-border ps-1">
          <button
            type="button"
            data-aggregate-row
            data-sidebar-row={`${leadRowKey}:more`}
            data-sidebar-parent={leadRowKey}
            onClick={props.onToggleShowAll}
            className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 shrink-0", !showMore && "rotate-180")}
            />
            <span data-aggregate-title-slot className="flex min-w-0 flex-1 items-center">
              <span data-aggregate-title className="min-w-0 truncate">
                {showMore
                  ? gt`${plural(
                      { count: hiddenCount },
                      {
                        one: part`Show ${{ count: hiddenCount }} more`,
                        other: part`Show ${{ count: hiddenCount }} more`,
                      },
                    )}`
                  : gt`Show less`}
              </span>
            </span>
            {showMore ? (
              <SidebarAggregateRings
                counts={hiddenLiveCounts}
                memberStates={hiddenMemberStates}
                data-testid="sidebar-lead-more-rings"
              />
            ) : null}
          </button>
        </li>
      ) : null}
    </>
  );
}
