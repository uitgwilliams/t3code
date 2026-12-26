import { SidebarSubagentMore } from "./SidebarSubagentControls";
import { useSidebarThreadFamily } from "./useSidebarThreadFamily";
import type { ReactNode } from "react";
import { Fragment } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  hasUnseenCompletion,
  resolveLeadThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, createLucideIcon, NetworkIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { environmentSnapshotAtom } from "../../state/shell";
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
  hasUnsettledSubagentNodes,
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

const LEAD_TOGGLE_SLOT_CLASS_NAME = "-my-1 -ms-1.5 -me-1.5 inline-flex size-7 shrink-0";

export function SidebarLeadGroup(props: {
  lead: LeadThread;
  leadRowKey: string;
  display: VisibleLeadHub & { expanded: boolean };
  onToggle?: (() => void) | undefined;
  onToggleShowAll: () => void;
  renderLead: (details: SidebarLeadRowDetails) => ReactNode;
  renderSubagent: (node: LeadSubagentNode, parentRowKey: string) => ReactNode;
  renderProjectThread: (
    item: LeadProjectThreadItem,
    parentRowKey: string,
    options: { readonly expandedWithVisibleSubagents: boolean },
  ) => ReactNode;
}) {
  const gt = useGT();
  const { lead, leadRowKey, display } = props;
  const onToggle = display.canExpand ? props.onToggle : undefined;
  const { counts, memberStates, hasUnsettledSubthreads, visibleRows } = display;
  const expanded = display.expanded && onToggle !== undefined;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[leadRowKey]);
  useSidebarThreadFamily(lead, expanded);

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
    ownStatus === "input" ||
    ownStatus === "action" ||
    ownStatus === "approval" ||
    ownStatus === "request";
  const ownFailedLabel =
    ownStatus === "limited"
      ? gt({ context: "thread status: usage limited" })`Limited`
      : gt({ context: "thread status" })`Failed`;
  const ownNeedsInputLabel =
    ownStatus === "approval"
      ? gt({ context: "thread status: needs approval" })`Approval`
      : ownStatus === "request"
        ? gt({ context: "thread status: guest request" })`Request`
        : ownStatus === "action"
          ? gt({
              context:
                "thread status: the agent waits until the user does something outside the thread",
            })`Needs you`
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
      case "action":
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
    headerMemberStates = expanded
      ? { [leadRowKey]: ownMemberState }
      : { ...memberStates, [leadRowKey]: ownMemberState };
  }

  const summary =
    expanded && hasUnsettledSubthreads && !ownIsFailed && !ownNeedsInput ? null : (
      // Remount when switching to the PM's own status so subthread exit ghosts don't linger.
      <SidebarAggregateRings
        key={expanded ? "own" : "aggregate"}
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

  return (
    <>
      {leadRow}
      {visibleRows.map((row) => {
        const rowKey = projectLeadThreadKey(row.thread);
        return (
          <Fragment key={rowKey}>
            {row.type === "subagent"
              ? props.renderSubagent(row, leadRowKey)
              : props.renderProjectThread(row, leadRowKey, {
                  expandedWithVisibleSubagents:
                    expanded && hasUnsettledSubagentNodes(row.subagents),
                })}
            {renderSubagentTree(row.type === "subagent" ? row.children : row.subagents, rowKey)}
          </Fragment>
        );
      })}
      {expanded ? (
        <SidebarSubagentMore
          parentKey={leadRowKey}
          display={display}
          onToggleShowAll={props.onToggleShowAll}
          ringsTestId="sidebar-lead-more-rings"
        />
      ) : null}
    </>
  );
}
