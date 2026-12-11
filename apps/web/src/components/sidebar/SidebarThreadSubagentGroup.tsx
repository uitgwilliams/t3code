import { Fragment, type ReactNode } from "react";
import { useGT } from "gt-react";
import { projectLeadThreadKey, type LeadSubagentNode, type LeadThread } from "./projectLead.logic";
import { SidebarAggregateRings } from "./SidebarAggregateRings";
import { SidebarSubagentMore, type SidebarSubagentRowDetails } from "./SidebarSubagentControls";
import {
  hideParentWorkingStatus,
  needsSubagentFamily,
  type VisibleThreadSubagents,
} from "./threadSubagents.logic";
import { useSidebarThreadFamily } from "./useSidebarThreadFamily";

export function SidebarThreadSubagentGroup(props: {
  readonly parent: LeadThread;
  readonly parentDepth: number;
  readonly generalHost?: { readonly online: boolean; readonly indent: boolean } | undefined;
  readonly display: VisibleThreadSubagents;
  readonly onToggle: () => void;
  readonly onToggleShowAll: () => void;
  readonly renderParent: (details: SidebarSubagentRowDetails) => ReactNode;
  readonly renderSubagent: (node: LeadSubagentNode, parentKey: string) => ReactNode;
}) {
  const gt = useGT();
  const { parent, display, onToggle } = props;
  const { expanded, hasUnsettledSubthreads, counts, memberStates } = display;
  const parentKey = projectLeadThreadKey(parent);
  useSidebarThreadFamily(parent, needsSubagentFamily(parent, display));

  const renderSubagentTree = (nodes: readonly LeadSubagentNode[], ownerKey: string): ReactNode =>
    nodes.map((node) => {
      const key = projectLeadThreadKey(node.thread);
      return (
        <Fragment key={key}>
          {props.renderSubagent(node, ownerKey)}
          {renderSubagentTree(node.children, key)}
        </Fragment>
      );
    });

  return (
    <>
      {props.renderParent({
        expanded,
        hideParentWorkingStatus: hideParentWorkingStatus(display),
        onToggle,
        inputSignatures: display.inputSignatures,
        viewedChildSignatures: display.viewedChildSignatures,
        summary:
          !expanded && hasUnsettledSubthreads ? (
            <button
              type="button"
              aria-label={gt`Expand subagents`}
              className="inline-flex min-h-5 shrink-0 cursor-pointer items-center rounded-sm px-0.5 outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-7"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onToggle();
              }}
            >
              <SidebarAggregateRings
                counts={{
                  needsInput: counts.needsInput,
                  working: counts.working,
                  waiting: counts.waiting,
                  failed: counts.failed,
                  done: counts.finished,
                }}
                memberStates={memberStates}
                minTitleWidthPx={52}
                data-testid="sidebar-subagent-summary"
              />
            </button>
          ) : null,
      })}
      {renderSubagentTree(
        display.visibleRows.filter((row) => row.type === "subagent"),
        parentKey,
      )}
      {expanded ? (
        <SidebarSubagentMore
          parentKey={parentKey}
          display={display}
          onToggleShowAll={props.onToggleShowAll}
          ringsTestId="sidebar-subagent-more-rings"
          depth={props.parentDepth + 1}
          generalHost={props.generalHost}
        />
      ) : null}
    </>
  );
}
