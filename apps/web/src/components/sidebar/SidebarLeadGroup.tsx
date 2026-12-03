import type { ReactNode } from "react";
import { Fragment, useEffect } from "react";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  MessageCircleIcon,
  NetworkIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSnapshotAtom } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import { useProjectLeadFamilies } from "./useProjectLeadFamilies";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  projectLeadThreadKey,
  type LeadProjectThreadItem,
  type LeadSubagentNode,
  type LeadThread,
  type VisibleLeadHub,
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

const IDLE_FAMILY_ATOM = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
  AsyncResult.initial(false),
).pipe(Atom.withLabel("sidebar-lead-family:idle"));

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

export function SidebarLeadGroup(props: {
  lead: LeadThread;
  leadRowKey: string;
  shellOmitsIdleSubagents?: boolean;
  display: VisibleLeadHub & {
    expanded: boolean;
    subagentsExpanded: boolean;
    projectThreadsExpanded: boolean;
    showAllProjectThreads: boolean;
  };
  onToggle: () => void;
  onToggleSubagents: () => void;
  onToggleProjectThreads: () => void;
  onToggleShowAllProjectThreads: () => void;
  renderLead: (details: SidebarLeadRowDetails) => ReactNode;
  renderSubagent: (node: LeadSubagentNode, parentRowKey: string) => ReactNode;
  renderProjectThread: (item: LeadProjectThreadItem, parentRowKey: string) => ReactNode;
}) {
  const gt = useGT();
  const { lead, leadRowKey, display } = props;
  const {
    counts,
    hasSubagents,
    hasProjectThreads,
    visibleSubagents,
    visibleProjectThreads,
    hiddenProjectThreadCount,
    canShowLessProjectThreads,
    expanded,
    subagentsExpanded,
    projectThreadsExpanded,
  } = display;
  const olderSettledCut = useAtomValue(
    olderSettledCutAtom(environmentSnapshotAtom(lead.environmentId)),
  );
  const shellOmitsIdleSubagents = props.shellOmitsIdleSubagents === true || olderSettledCut > 0;
  // Never subscribe to familyAtom while collapsed: reading it triggers an RPC per PM.
  const familyResult = useAtomValue(
    expanded && shellOmitsIdleSubagents
      ? threadFamilies.familyAtom(lead.environmentId, lead.id)
      : IDLE_FAMILY_ATOM,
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

  const familyLoaded =
    expanded &&
    !familyResult.waiting &&
    AsyncResult.isSuccess(familyResult) &&
    familyResult.value.snapshotSequence >= olderSettledCut;
  const showFinishedCount = !shellOmitsIdleSubagents || familyLoaded;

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
    showFinishedCount && counts.finished > 0
      ? {
          key: "finished",
          count: counts.finished,
          label: gt("{count} done", { count: counts.finished }),
          Icon: CircleCheckIcon,
          iconClassName: "text-success-foreground",
        }
      : null,
    counts.projectThreads > 0
      ? {
          key: "project-threads",
          count: counts.projectThreads,
          label: gt(
            "{count, plural, one {{count} project thread} other {{count} project threads}}",
            { count: counts.projectThreads },
          ),
          Icon: MessageCircleIcon,
          iconClassName: "text-sidebar-muted-foreground",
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

  const subagentsGroupRowKey = `${leadRowKey}:subagents`;
  const projectThreadsGroupRowKey = `${leadRowKey}:threads`;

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

  const showMoreProjectThreads = expanded && projectThreadsExpanded && hiddenProjectThreadCount > 0;
  const showLessProjectThreads = expanded && projectThreadsExpanded && canShowLessProjectThreads;

  return (
    <>
      {leadRow}
      {expanded && hasSubagents ? (
        <li
          data-testid="sidebar-lead-subagents-group"
          className="ms-5.5 list-none border-s border-sidebar-border ps-1"
        >
          <button
            type="button"
            data-sidebar-row={subagentsGroupRowKey}
            data-sidebar-parent={leadRowKey}
            aria-expanded={subagentsExpanded}
            onClick={props.onToggleSubagents}
            className="flex h-6 w-full cursor-pointer items-center gap-1 rounded-sm px-2 text-left text-3xs font-medium uppercase tracking-wider text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 transition-transform",
                !subagentsExpanded && "-rotate-90",
              )}
            />
            {counts.live > 0
              ? gt("Subagents · {count} live", { count: counts.live })
              : gt("Subagents")}
          </button>
        </li>
      ) : null}
      {renderSubagentTree(
        visibleSubagents,
        expanded && hasSubagents ? subagentsGroupRowKey : leadRowKey,
      )}
      {expanded && hasProjectThreads ? (
        <li
          data-testid="sidebar-lead-threads-group"
          className={cn(
            "ms-5.5 list-none border-s border-sidebar-border ps-1",
            hasSubagents && "pt-1",
          )}
        >
          <button
            type="button"
            data-sidebar-row={projectThreadsGroupRowKey}
            data-sidebar-parent={leadRowKey}
            aria-expanded={projectThreadsExpanded}
            onClick={props.onToggleProjectThreads}
            className="flex h-6 w-full cursor-pointer items-center gap-1 rounded-sm px-2 text-left text-3xs font-medium uppercase tracking-wider text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 transition-transform",
                !projectThreadsExpanded && "-rotate-90",
              )}
            />
            {gt("Project threads · {count}", { count: counts.projectThreads })}
          </button>
        </li>
      ) : null}
      {visibleProjectThreads.map((item) => {
        const itemKey = projectLeadThreadKey(item.thread);
        return (
          <Fragment key={itemKey}>
            {props.renderProjectThread(
              item,
              expanded && hasProjectThreads ? projectThreadsGroupRowKey : leadRowKey,
            )}
            {item.subagents.length > 0 ? renderSubagentTree(item.subagents, itemKey) : null}
          </Fragment>
        );
      })}
      {showMoreProjectThreads || showLessProjectThreads ? (
        <li className="ms-5.5 list-none border-s border-sidebar-border ps-1">
          <button
            type="button"
            data-sidebar-row={`${leadRowKey}:more`}
            data-sidebar-parent={projectThreadsGroupRowKey}
            onClick={props.onToggleShowAllProjectThreads}
            className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 shrink-0", !showMoreProjectThreads && "rotate-180")}
            />
            {showMoreProjectThreads
              ? gt("{count, plural, one {Show {count} more} other {Show {count} more}}", {
                  count: hiddenProjectThreadCount,
                })
              : gt("Show less")}
          </button>
        </li>
      ) : null}
    </>
  );
}
