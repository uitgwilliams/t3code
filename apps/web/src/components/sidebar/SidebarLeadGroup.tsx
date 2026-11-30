import type { ReactNode } from "react";
import { Fragment, useState } from "react";
import { T, msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ClockIcon, CrownIcon } from "lucide-react";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ScheduledRelativeLabel } from "../settings/ScheduledTasksSettings";
import {
  compareLeadMembers,
  leadMemberBlocker,
  leadMemberNeedsInput,
  leadMemberOutcome,
  projectLeadThreadKey,
  splitLeadMembers,
  type LeadThread,
} from "./projectLead.logic";

const PAGE_SIZE = 20;
const outcomes = {
  merged: msg("Merged", { $context: "project lead worker outcome" }),
  failed: msg("Failed", { $context: "project lead worker outcome" }),
  reviewed: msg("Reviewed", { $context: "project lead worker outcome" }),
  reported: msg("Reported", { $context: "project lead worker outcome" }),
};
const blockers = {
  question: msg("Waiting on a question"),
  "pull-request": msg("PR still open"),
  schedule: msg("Has a scheduled task"),
};

export function LeadMissingBadge() {
  return (
    <span className="truncate rounded bg-warning/10 px-1.5 text-2xs text-warning">
      <T>Lead thread not found</T>
    </span>
  );
}

export function SidebarLeadGroup(props: {
  lead: LeadThread;
  members: readonly LeadThread[];
  currentThreadKey: string | null;
  memberKind: (thread: LeadThread) => "worker" | "unmanaged" | null;
  renderLead: (label: ReactNode) => ReactNode;
  renderMember: (thread: LeadThread, label: ReactNode) => ReactNode;
  onOpenAutomations: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { lead, members } = props;
  const leadKey = projectLeadThreadKey(lead);
  const [expanded, setExpanded] = useLocalStorage(
    `t3code:sidebar:lead:${leadKey}`,
    true,
    Schema.Boolean,
  );
  const [doneExpanded, setDoneExpanded] = useLocalStorage(
    `t3code:sidebar:lead-done:${leadKey}`,
    false,
    Schema.Boolean,
  );
  const [doneLimit, setDoneLimit] = useState(PAGE_SIZE);
  const tasks =
    useEnvironmentQuery(
      serverEnvironment.scheduledTasksLive({ environmentId: lead.environmentId, input: {} }),
      m,
    ).data?.tasks ?? [];
  const enabled = tasks.filter((task) => task.enabled);
  const bound = enabled.filter((task) => task.threadId === lead.id);
  const scheduledThreads = new Set(enabled.map((task) => task.threadId));
  const hasSchedule = (thread: LeadThread) =>
    thread.environmentId === lead.environmentId && scheduledThreads.has(thread.id);
  const { active, done } = splitLeadMembers(members);
  const olderDone = useOlderSettledShelf({
    scopes: [{ environmentId: lead.environmentId, projectIds: [lead.projectId] }],
    expanded: expanded && doneExpanded,
    visibleCount: doneLimit,
  });
  useOlderSettledShelfGrowth(olderDone, done);
  const doneCount = done.length + olderDone.unloadedCount(members);
  const current = (thread: LeadThread) => projectLeadThreadKey(thread) === props.currentThreadKey;
  const workers = active.filter((thread) => props.memberKind(thread) === "worker").length;
  const needsInput = active.filter(leadMemberNeedsInput).length;
  const renderNested = (thread: LeadThread, doneRow = false) => {
    const blocker = doneRow ? null : leadMemberBlocker(thread, hasSchedule(thread));
    return (
      <Fragment key={projectLeadThreadKey(thread)}>
        {props.renderMember(
          thread,
          <>
            {doneRow ? (
              <span className="shrink-0 text-2xs text-muted-foreground">
                {m(outcomes[leadMemberOutcome(thread)])}
              </span>
            ) : null}
            {blocker ? (
              <SharedTooltipTrigger
                render={<span className="shrink-0 text-2xs text-muted-foreground" />}
                label={m(blockers[blocker])}
              >
                <T>Done, not settled</T>
              </SharedTooltipTrigger>
            ) : null}
            {!doneRow && props.memberKind(thread) === "unmanaged" ? (
              <SharedTooltipTrigger
                render={<span className="shrink-0 text-2xs text-muted-foreground" />}
                label={gt("Not started by the lead")}
              >
                <T>unmanaged</T>
              </SharedTooltipTrigger>
            ) : null}
          </>,
        )}
      </Fragment>
    );
  };

  return (
    <>
      {props.renderLead(
        <>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <CrownIcon className="size-3" aria-hidden />
            <T>Lead</T>
          </span>
          <button
            type="button"
            aria-label={gt("Toggle project lead group")}
            aria-expanded={expanded}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-sidebar-row-hover"
            onClick={(event) => {
              event.stopPropagation();
              setExpanded(!expanded);
            }}
          >
            <ChevronDownIcon aria-hidden className={expanded ? "size-3" : "size-3 -rotate-90"} />
          </button>
          {!expanded ? (
            <span className="truncate text-2xs text-muted-foreground">
              {gt("{count, plural, one {{count} worker} other {{count} workers}}", {
                count: workers,
              })}
              {" · "}
              {gt("{count} needs input", { count: needsInput })}
              {bound.length > 0 ? ` · ⏱${bound.length}` : null}
              {doneCount > 0 ? (
                <>
                  {" · "}
                  {gt("{count} done", { count: doneCount })}
                </>
              ) : null}
            </span>
          ) : null}
        </>,
      )}
      {active
        .filter((thread) => expanded || current(thread))
        .toSorted((a, b) => compareLeadMembers(a, b, hasSchedule))
        .map((thread) => renderNested(thread))}
      {expanded
        ? bound.map((task) => (
            <li key={task.id} className="ms-5 list-none border-s border-sidebar-border">
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-xs text-muted-foreground hover:bg-sidebar-row-hover"
                onClick={props.onOpenAutomations}
              >
                <ClockIcon className="size-3 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{task.title}</span>
                <ScheduledRelativeLabel value={task.nextRunAt} />
              </button>
            </li>
          ))
        : null}
      {expanded && doneCount > 0 ? (
        <li className="ms-5 list-none border-s border-sidebar-border">
          <button
            type="button"
            aria-expanded={doneExpanded}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-xs text-muted-foreground hover:bg-sidebar-row-hover"
            onClick={() => setDoneExpanded(!doneExpanded)}
          >
            <ChevronDownIcon
              className={doneExpanded ? "size-3" : "size-3 -rotate-90"}
              aria-hidden
            />
            {gt("Done ({count})", { count: doneCount })}
          </button>
        </li>
      ) : null}
      {done
        .filter(
          (thread, index) => (expanded && doneExpanded && index < doneLimit) || current(thread),
        )
        .map((thread) => renderNested(thread, true))}
      {expanded && doneExpanded && doneCount > doneLimit ? (
        <li className="ms-5 list-none border-s border-sidebar-border">
          <button
            type="button"
            className="w-full rounded-sm px-2 py-1 text-left text-xs text-muted-foreground hover:bg-sidebar-row-hover"
            onClick={() => setDoneLimit(doneLimit + PAGE_SIZE)}
          >
            <T>Show more</T>
          </button>
        </li>
      ) : null}
    </>
  );
}
