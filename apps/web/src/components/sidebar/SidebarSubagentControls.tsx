import type { ReactNode } from "react";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { SidebarAggregateRings } from "./SidebarAggregateRings";
import { LEAD_SUBAGENT_MAX_VISUAL_DEPTH, type VisibleLeadHub } from "./projectLead.logic";

export interface SidebarSubagentRowDetails {
  readonly expanded: boolean;
  readonly hideParentWorkingStatus: boolean;
  readonly onToggle: () => void;
  readonly summary: ReactNode;
  readonly inputSignatures: readonly string[];
  readonly viewedChildSignatures: readonly string[];
}

export function SidebarSubagentToggle(props: {
  readonly details: SidebarSubagentRowDetails;
  readonly icon: ReactNode;
  readonly className?: string;
  readonly alwaysVisible?: boolean;
}) {
  const gt = useGT();
  const { expanded, onToggle } = props.details;
  return (
    <span
      className={cn(
        "relative inline-flex size-3.5 shrink-0 items-center justify-center",
        props.className,
      )}
    >
      <span className="inline-flex group-hover/sidebar-row:invisible group-focus-within/sidebar-row:invisible pointer-coarse:invisible">
        {props.icon}
      </span>
      <button
        type="button"
        data-sidebar-expand-toggle
        aria-label={expanded ? gt`Collapse subagents` : gt`Expand subagents`}
        aria-expanded={expanded}
        className={cn(
          "absolute top-1/2 left-1/2 grid size-6 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-sm text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.alwaysVisible
            ? "pointer-events-auto opacity-100"
            : "pointer-events-none opacity-0 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100 group-focus-within/sidebar-row:pointer-events-auto group-focus-within/sidebar-row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
        )}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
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
    </span>
  );
}

export function sidebarNestedRails(child: ReactNode, depth: number): ReactNode {
  const visualDepth = Math.min(depth, LEAD_SUBAGENT_MAX_VISUAL_DEPTH);
  for (let rail = 1; rail < visualDepth; rail += 1) {
    child = <div className="ms-2.5 border-s border-sidebar-border ps-1">{child}</div>;
  }
  return child;
}

export function SidebarSubagentMore(props: {
  readonly parentKey: string;
  readonly display: Pick<
    VisibleLeadHub,
    "hiddenCount" | "canShowLess" | "hiddenLiveCounts" | "hiddenMemberStates"
  >;
  readonly onToggleShowAll: () => void;
  readonly ringsTestId: string;
  readonly depth?: number;
  readonly generalHost?: { readonly indent: boolean } | undefined;
}) {
  const gt = useGT();
  const { hiddenCount, canShowLess, hiddenLiveCounts, hiddenMemberStates } = props.display;
  const showMore = hiddenCount > 0;
  if (!showMore && !canShowLess) return null;
  return (
    <li
      className={cn(
        "ms-5.5 list-none border-s border-sidebar-border ps-1",
        props.generalHost?.indent && "ms-[calc(--spacing(11)+5px)]",
      )}
    >
      {sidebarNestedRails(
        <button
          type="button"
          data-aggregate-row
          data-sidebar-row={`${props.parentKey}:more`}
          data-sidebar-parent={props.parentKey}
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
              data-testid={props.ringsTestId}
            />
          ) : null}
        </button>,
        (props.depth ?? 1) - (props.generalHost ? 1 : 0),
      )}
    </li>
  );
}
