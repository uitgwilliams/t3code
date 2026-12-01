import type { ReactNode } from "react";
import { Fragment, useState } from "react";
import { T, msg, useGT, useMessages } from "gt-react";
import {
  BotMessageSquareIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  ClockIcon,
  FileCheckIcon,
} from "lucide-react";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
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
export const LeadIcon = BotMessageSquareIcon;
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

export interface SidebarLeadRowDetails {
  marker: ReactNode;
  toggle: ReactNode;
  summary: ReactNode;
}

const outcomeClasses = {
  failed: "text-error-foreground",
  merged: "text-success-foreground",
  reviewed: "text-info-foreground",
  reported: "text-muted-foreground",
};

const outcomeIcons = {
  failed: CircleAlertIcon,
  merged: PullRequestGlyph.merged,
  reviewed: FileCheckIcon,
  reported: CircleCheckIcon,
};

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

export function SidebarLeadGroup(props: {
  lead: LeadThread;
  compact?: boolean;
  members: readonly LeadThread[];
  currentThreadKey: string | null;
  memberKind: (thread: LeadThread) => "worker" | "unmanaged" | null;
  renderLead: (details: SidebarLeadRowDetails) => ReactNode;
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
  const doneCount = done.length;
  const current = (thread: LeadThread) => projectLeadThreadKey(thread) === props.currentThreadKey;
  const working = active.filter(
    (thread) => !leadMemberNeedsInput(thread) && isThreadWorking(thread),
  ).length;
  const notSettled = active.filter(
    (thread) =>
      !leadMemberNeedsInput(thread) && leadMemberBlocker(thread, hasSchedule(thread)) !== null,
  ).length;
  const outcomeCounts = { failed: 0, merged: 0, reviewed: 0, reported: 0 };
  for (const thread of done) outcomeCounts[leadMemberOutcome(thread)] += 1;
  const outcomeLabels = [
    {
      count: outcomeCounts.failed,
      label: gt("{count} failed", { count: outcomeCounts.failed }),
      kind: "failed",
    },
    {
      count: outcomeCounts.merged,
      label: gt("{count} merged", { count: outcomeCounts.merged }),
      kind: "merged",
    },
    {
      count: outcomeCounts.reviewed,
      label: gt("{count} reviewed", { count: outcomeCounts.reviewed }),
      kind: "reviewed",
    },
    {
      count: outcomeCounts.reported,
      label: gt("{count} reported", { count: outcomeCounts.reported }),
      kind: "reported",
    },
  ] as const;
  const needsInput = active.filter(leadMemberNeedsInput).length;
  const renderNested = (thread: LeadThread, doneRow = false) => {
    const outcome = leadMemberOutcome(thread);
    const OutcomeIcon = outcomeIcons[outcome];
    const blocker = doneRow ? null : leadMemberBlocker(thread, hasSchedule(thread));
    return (
      <Fragment key={projectLeadThreadKey(thread)}>
        {props.renderMember(
          thread,
          <>
            {doneRow ? (
              <SharedTooltipTrigger
                render={
                  <span
                    role="img"
                    aria-label={m(outcomes[outcome])}
                    className={outcomeClasses[outcome]}
                  />
                }
                label={m(outcomes[outcome])}
              >
                <OutcomeIcon className="size-3.5" aria-hidden />
              </SharedTooltipTrigger>
            ) : null}
            {blocker ? (
              <SharedTooltipTrigger
                render={
                  <span className="shrink-0 rounded border border-sidebar-border px-1 text-2xs text-muted-foreground" />
                }
                label={gt("Done, not settled: {blocker}", { blocker: m(blockers[blocker]) })}
              >
                <T>Not settled</T>
              </SharedTooltipTrigger>
            ) : null}
            {!doneRow && props.memberKind(thread) === "unmanaged" ? (
              <SharedTooltipTrigger
                render={
                  <span className="shrink-0 rounded border border-sidebar-border px-1 text-2xs text-muted-foreground" />
                }
                label={gt("Not started by the lead")}
              >
                <T>Unmanaged</T>
              </SharedTooltipTrigger>
            ) : null}
          </>,
        )}
      </Fragment>
    );
  };

  const summaryParts = [
    { count: needsInput, text: gt("{count} needs input", { count: needsInput }), warning: true },
    { count: working, text: gt("{count} working", { count: working }) },
    { count: notSettled, text: gt("{count} not settled", { count: notSettled }) },
    { count: bound.length, text: gt("{count} scheduled", { count: bound.length }) },
    { count: doneCount, text: gt("{count} done", { count: doneCount }) },
  ].filter(({ count }) => count > 0);
  const summaryText = summaryParts.map(({ text }) => text).join(" · ");
  const leadLabel = gt("Project lead");
  const leadRow = props.renderLead({
    marker: (
      <SharedTooltipTrigger
        render={<span role="img" aria-label={leadLabel} className="shrink-0 text-primary" />}
        label={leadLabel}
      >
        <LeadIcon className="size-3" aria-hidden />
      </SharedTooltipTrigger>
    ),
    toggle: props.compact ? null : (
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
    ),
    summary: summaryText ? (
      <SharedTooltipTrigger
        render={<span className="block min-w-0 truncate text-2xs text-sidebar-muted-foreground" />}
        label={summaryText}
      >
        {summaryParts.map(({ text, warning }, index) => (
          <Fragment key={text}>
            {index > 0 ? " · " : null}
            <span className={warning ? "text-warning-foreground" : undefined}>{text}</span>
          </Fragment>
        ))}
      </SharedTooltipTrigger>
    ) : null,
  });
  if (props.compact) return leadRow;

  return (
    <>
      {leadRow}
      {active
        .filter((thread) => expanded || current(thread))
        .toSorted((a, b) => compareLeadMembers(a, b))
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
            {gt("Done · {count}", { count: doneCount })}
            <span className="ms-auto flex items-center gap-1 text-2xs">
              {outcomeLabels
                .filter(({ count }) => count > 0)
                .map(({ kind, label }) => (
                  <span key={kind} className={outcomeClasses[kind]}>
                    {label}
                  </span>
                ))}
            </span>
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
