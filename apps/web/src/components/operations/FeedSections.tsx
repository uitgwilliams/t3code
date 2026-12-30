import { Link } from "@tanstack/react-router";
import type { OperationsFeed } from "@t3tools/contracts/operations/feed";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { useId, type ReactNode } from "react";
import { InlineButton } from "../ui/button";
import {
  feedAge,
  feedDate,
  feedLink,
  feedTime,
  finishedToday,
  groupByProject,
  isOutOfDate,
  type FeedAge,
  type FinishedTodayView,
} from "./feed.logic";

type GT = ReturnType<typeof useGT>;
type Messages = ReturnType<typeof useMessages>;

const finishedResults = {
  merged: msg("merged"),
  live: msg("live"),
  reported: msg("reported done"),
  closed: msg("closed"),
  unknown: msg("result unknown"),
} as const;

const card = "min-w-0 rounded-lg border bg-card px-3 py-2 text-card-foreground";
const warningNotice =
  "grid min-w-0 gap-1 rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-xs text-warning-foreground";
const linkWrapper =
  "block min-w-0 max-w-full wrap-anywhere [--inline-button-text-align:start] [--inline-button-white-space:normal] [&_[data-slot=inline-button]]:min-w-0 [&_[data-slot=inline-button]]:max-w-full [&_[data-slot=inline-button]]:shrink";

function formatAge(age: FeedAge | null, gt: GT, m: Messages): string {
  if (age === null) return m(msg("time unknown"));
  if (age.unit === "minute") {
    return age.count === 0 ? m(msg("just now")) : gt`${{ count: age.count }} min`;
  }
  if (age.unit === "hour") {
    return gt`${plural(
      { count: age.count },
      {
        one: part`${{ count: age.count }} hour`,
        other: part`${{ count: age.count }} hours`,
      },
    )}`;
  }
  return gt`${plural(
    { count: age.count },
    {
      one: part`${{ count: age.count }} day`,
      other: part`${{ count: age.count }} days`,
    },
  )}`;
}

function finishedResultLabel(result: string, m: Messages): string {
  return Object.hasOwn(finishedResults, result)
    ? m(finishedResults[result as keyof typeof finishedResults])
    : result;
}

function buildSummarySentence(
  feed: OperationsFeed,
  finished: FinishedTodayView<OperationsFeed["sections"]["Finished"][number]>,
  isCurrent: boolean,
  gt: GT,
  m: Messages,
): string {
  const needsYouCount = feed.sections["Needs you"].length;
  const needsYouComplete = feed.sectionComplete["Needs you"];
  const waitingCount = feed.sections.Blocked.length;
  const waitingComplete = feed.sectionComplete.Blocked;
  const runningCount = feed.sections.Running.length;
  const runningComplete = feed.sectionComplete.Running;
  const finishedCount = finished.count;
  const feedComplete =
    feed.complete &&
    needsYouComplete &&
    waitingComplete &&
    runningComplete &&
    feed.sectionComplete.Finished;

  const needsYou =
    needsYouCount === 0
      ? !needsYouComplete
        ? m(msg("What needs you could not be fully read."))
        : feedComplete && isCurrent
          ? m(msg("Nothing needs you."))
          : null
      : needsYouComplete
        ? gt`${plural(
            { count: needsYouCount },
            {
              one: part`${{ count: needsYouCount }} thing needs you.`,
              other: part`${{ count: needsYouCount }} things need you.`,
            },
          )}`
        : gt`${plural(
            { count: needsYouCount },
            {
              one: part`At least ${{ count: needsYouCount }} thing needs you.`,
              other: part`At least ${{ count: needsYouCount }} things need you.`,
            },
          )}`;

  const waiting =
    waitingCount === 0
      ? null
      : waitingComplete
        ? gt`${plural(
            { count: waitingCount },
            {
              one: part`${{ count: waitingCount }} is waiting.`,
              other: part`${{ count: waitingCount }} are waiting.`,
            },
          )}`
        : gt`${plural(
            { count: waitingCount },
            {
              one: part`At least ${{ count: waitingCount }} is waiting.`,
              other: part`At least ${{ count: waitingCount }} are waiting.`,
            },
          )}`;

  const running =
    runningCount === 0
      ? null
      : runningComplete
        ? gt`${plural(
            { count: runningCount },
            {
              one: part`${{ count: runningCount }} is running.`,
              other: part`${{ count: runningCount }} are running.`,
            },
          )}`
        : gt`${plural(
            { count: runningCount },
            {
              one: part`At least ${{ count: runningCount }} is running.`,
              other: part`At least ${{ count: runningCount }} are running.`,
            },
          )}`;

  const finishedSummary =
    finishedCount === 0
      ? null
      : finished.countComplete
        ? gt`${{ count: finishedCount }} finished today.`
        : gt`At least ${{ count: finishedCount }} finished today.`;

  const partial = feedComplete ? null : m(msg("Part of this list could not be read."));

  return [needsYou, waiting, running, finishedSummary, partial].filter(Boolean).join(" ");
}

function FeedRowTitle({ summary, link }: { summary: string; link: string | null }) {
  const parsed = feedLink(link);
  if (parsed === null) {
    return (
      <span className="block min-w-0 font-medium wrap-anywhere text-foreground">{summary}</span>
    );
  }
  return (
    <span className={linkWrapper}>
      <InlineButton
        touchTarget="padded"
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: parsed.environmentId, threadId: parsed.threadId }}
          />
        }
      >
        {summary}
      </InlineButton>
    </span>
  );
}

function FeedRow({
  summary,
  link,
  meta,
  time,
}: {
  summary: string;
  link: string | null;
  meta?: string | undefined;
  time?: string | null | undefined;
}) {
  return (
    <li className="flex min-w-0 items-start justify-between gap-x-3 gap-y-1 py-2.5 text-sm first:pt-0 last:pb-0">
      <div className="grid min-w-0 flex-1 gap-0.5">
        <FeedRowTitle summary={summary} link={link} />
        {meta ? (
          <p className="min-w-0 text-xs wrap-anywhere text-muted-foreground">{meta}</p>
        ) : null}
      </div>
      {time ? (
        <span className="shrink-0 text-right text-xs tabular-nums text-muted-foreground">
          {time}
        </span>
      ) : null}
    </li>
  );
}

function FeedSection({
  title,
  count,
  complete,
  countComplete,
  hasRows,
  unavailable,
  children,
}: {
  title: string;
  count: number;
  complete: boolean;
  countComplete?: boolean;
  hasRows?: boolean;
  unavailable: ReadonlyArray<string>;
  children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const headingId = useId();
  const isCountComplete = countComplete ?? complete;
  const showRows = hasRows ?? count > 0;
  const countLabel = isCountComplete
    ? String(count)
    : count > 0
      ? gt`at least ${{ count }}`
      : m(msg("unknown"));
  const unavailableLines = Array.from(new Set(unavailable.filter((line) => line.length > 0)));

  return (
    <section className="grid min-w-0 gap-2" aria-labelledby={headingId}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <h2 id={headingId} className="text-base font-semibold">
          {title}
        </h2>
        <span className="text-xs font-medium tabular-nums text-muted-foreground">{countLabel}</span>
      </div>
      {!complete && (
        <div role="status" className={warningNotice}>
          <p className="font-medium">{m(msg("Part of this list could not be read."))}</p>
          {unavailableLines.map((line) => (
            <p key={line} className="wrap-anywhere">
              {line}
            </p>
          ))}
        </div>
      )}
      {showRows ? (
        children
      ) : complete && isCountComplete ? (
        <p className={`${card} text-xs text-muted-foreground`}>
          {m(msg("Nothing here right now."))}
        </p>
      ) : null}
    </section>
  );
}

export function FeedSections({
  feed,
  checkedAt,
  now,
  current,
}: {
  feed: OperationsFeed;
  checkedAt: string;
  now: number;
  current: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const checkedTime = feedTime(checkedAt, now);
  const outOfDate = !current || isOutOfDate(checkedAt, now);
  const needsYouRows = feed.sections["Needs you"];
  const waitingRows = feed.sections.Blocked;
  const runningRows = feed.sections.Running;
  const finished = finishedToday(feed.sections.Finished, now, feed.sectionComplete.Finished);
  const isCurrent = checkedTime !== null && !outOfDate;
  const summarySentence = buildSummarySentence(feed, finished, isCurrent, gt, m);
  const runningGroups = groupByProject(runningRows);

  return (
    <div className="grid min-w-0 gap-5">
      <div className="grid min-w-0 gap-2">
        {checkedTime === null ? (
          <p role="status" className={`${warningNotice} font-medium`}>
            {m(msg("Last read time unknown."))}
          </p>
        ) : outOfDate ? (
          <p role="status" className={`${warningNotice} font-medium`}>
            {gt`Out of date. Last read ${{ time: checkedTime }} ET.`}
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">{gt`Updated ${{ time: checkedTime }} ET`}</p>
        )}
        {summarySentence && (
          <p className="min-w-0 text-sm wrap-anywhere text-foreground">{summarySentence}</p>
        )}
      </div>

      <FeedSection
        title={m(msg("Needs you"))}
        count={needsYouRows.length}
        complete={feed.sectionComplete["Needs you"]}
        unavailable={feed.sectionUnavailable["Needs you"]}
      >
        <ul className={`${card} divide-y`}>
          {needsYouRows.map((row) => {
            const detail = row.historical ? m(msg("older item")) : null;
            const meta = [row.project, detail].filter(Boolean).join(" · ");
            return (
              <FeedRow
                key={row.id}
                summary={row.summary}
                link={row.link}
                meta={meta}
                time={formatAge(feedAge(row.openedAt, now), gt, m)}
              />
            );
          })}
        </ul>
      </FeedSection>

      <FeedSection
        title={m(msg("Waiting"))}
        count={waitingRows.length}
        complete={feed.sectionComplete.Blocked}
        unavailable={feed.sectionUnavailable.Blocked}
      >
        <ul className={`${card} divide-y`}>
          {waitingRows.map((row) => {
            const meta = [row.project, row.reason].filter(Boolean).join(" · ");
            const until = feedDate(row.waitingUntil, now);
            return (
              <FeedRow
                key={row.id}
                summary={row.summary}
                link={row.link}
                meta={meta}
                time={
                  until
                    ? gt`until ${{ date: until }}`
                    : row.reasonKind === "date"
                      ? m(msg("time unknown"))
                      : null
                }
              />
            );
          })}
        </ul>
      </FeedSection>

      <FeedSection
        title={m(msg("Running"))}
        count={runningRows.length}
        complete={feed.sectionComplete.Running}
        unavailable={feed.sectionUnavailable.Running}
      >
        <div className="grid min-w-0 gap-3">
          {runningGroups.map((group) => (
            <div key={group.project} className={`${card} grid gap-1.5 py-2.5`}>
              <h3 className="min-w-0 text-xs font-semibold wrap-anywhere text-muted-foreground">
                {group.project}
              </h3>
              <ul className="min-w-0 divide-y">
                {group.rows.map((row) => (
                  <FeedRow
                    key={row.id}
                    summary={row.summary}
                    link={row.link}
                    time={formatAge(feedAge(row.startedAt, now), gt, m)}
                  />
                ))}
              </ul>
            </div>
          ))}
        </div>
      </FeedSection>

      <FeedSection
        title={m(msg("Finished today"))}
        count={finished.count}
        complete={feed.sectionComplete.Finished}
        countComplete={finished.countComplete}
        hasRows={finished.rows.length > 0}
        unavailable={feed.sectionUnavailable.Finished}
      >
        <ul className={`${card} divide-y`}>
          {finished.rows.map((row) => {
            const meta = [row.project, finishedResultLabel(row.result, m)]
              .filter(Boolean)
              .join(" · ");
            return (
              <FeedRow
                key={row.id}
                summary={row.summary}
                link={row.link}
                meta={meta}
                time={feedTime(row.finishedAt, now) ?? m(msg("time unknown"))}
              />
            );
          })}
        </ul>
      </FeedSection>

      <p className="text-xs text-muted-foreground">
        {m(msg("Stuck work and missed dates are not tracked here yet."))}
      </p>
    </div>
  );
}
