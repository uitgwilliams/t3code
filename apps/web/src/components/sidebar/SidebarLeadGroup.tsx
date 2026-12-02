import type { ReactNode } from "react";
import { Fragment } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  NetworkIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { environmentSnapshotAtom } from "../../state/shell";
import { useProjectLeadFamilies } from "./useProjectLeadFamilies";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  projectLeadThreadKey,
  type visibleLeadMembers,
  type LeadThread,
} from "./projectLead.logic";

export const LeadIcon = NetworkIcon;

export interface SidebarLeadRowDetails {
  expanded: boolean;
  onToggle: () => void;
  toggle: ReactNode;
  summary: ReactNode;
}

export function LeadMissingBadge() {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <span className="truncate rounded bg-warning/10 px-1.5 text-2xs text-warning-foreground" />
      }
      label={gt("The configured lead thread could not be found.")}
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

export function SidebarLeadGroup(props: {
  lead: LeadThread;
  leadRowKey: string;
  display: ReturnType<typeof visibleLeadMembers> & {
    expanded: boolean;
    showAll: boolean;
  };
  onToggle: () => void;
  onToggleShowAll: () => void;
  renderLead: (details: SidebarLeadRowDetails) => ReactNode;
  renderMember: (thread: LeadThread) => ReactNode;
}) {
  const gt = useGT();
  const { lead, display } = props;
  const { counts, visibleMembers, hiddenCount, canShowLess, expanded } = display;
  useProjectLeadFamilies(
    expanded ? [{ environmentId: lead.environmentId, leadThreadId: lead.id }] : [],
  );

  const countItems = [
    counts.working > 0
      ? {
          key: "working",
          count: counts.working,
          label: gt("{count} working", { count: counts.working }),
          Icon: CircleDashedIcon,
          iconClassName: "text-info-foreground",
        }
      : null,
    counts.waiting > 0
      ? {
          key: "waiting",
          count: counts.waiting,
          label: gt("{count} waiting", { count: counts.waiting }),
          Icon: CircleDotDashedIcon,
          iconClassName: "text-muted-foreground",
        }
      : null,
    counts.done > 0
      ? {
          key: "done",
          count: counts.done,
          label: gt("{count} done", { count: counts.done }),
          Icon: CircleCheckIcon,
          iconClassName: "text-success-foreground",
        }
      : null,
  ].filter((item) => item !== null);

  const summary =
    countItems.length > 0 ? (
      <span className="inline-flex shrink-0 items-center gap-2 tabular-nums">
        {countItems.map(({ key, count, label, Icon, iconClassName }) => (
          <SharedTooltipTrigger
            key={key}
            render={
              <span role="img" aria-label={label} className="inline-flex items-center gap-0.75" />
            }
            label={label}
          >
            <Icon className={cn("size-3 shrink-0", iconClassName)} aria-hidden />
            <span>{count}</span>
          </SharedTooltipTrigger>
        ))}
      </span>
    ) : null;

  const leadRow = props.renderLead({
    expanded,
    onToggle: props.onToggle,
    toggle: (
      <button
        type="button"
        aria-label={gt("Toggle project lead group")}
        aria-expanded={expanded}
        className="-my-1 -ms-1.5 -me-1.5 inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          props.onToggle();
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
            props.onToggle();
          } else if (event.key === "ArrowLeft" && expanded) {
            event.preventDefault();
            event.stopPropagation();
            props.onToggle();
          }
        }}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 transition-transform", !expanded && "-rotate-90")}
        />
      </button>
    ),
    summary,
  });

  const showMore = expanded && hiddenCount > 0;

  return (
    <>
      {leadRow}
      {visibleMembers.map((thread) => (
        <Fragment key={projectLeadThreadKey(thread)}>{props.renderMember(thread)}</Fragment>
      ))}
      {expanded && (showMore || canShowLess) ? (
        <li className="ms-9 list-none border-s border-sidebar-border ps-1.25">
          <button
            type="button"
            data-sidebar-row={`${props.leadRowKey}:more`}
            data-sidebar-parent={props.leadRowKey}
            onClick={props.onToggleShowAll}
            className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 shrink-0", !showMore && "rotate-180")}
            />
            {showMore
              ? gt("{count, plural, one {Show {count} more} other {Show {count} more}}", {
                  count: hiddenCount,
                })
              : gt("Show less")}
          </button>
        </li>
      ) : null}
    </>
  );
}
