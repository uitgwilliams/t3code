import { operationsEasternTimeParts } from "@t3tools/client-runtime/operations-dashboard/presentation";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const PLAIN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MINUTE_MS = 60_000;
const OUT_OF_DATE_MS = 10 * MINUTE_MS;
const FUTURE_TOLERANCE_MS = 5 * MINUTE_MS;

type EasternTimeParts = NonNullable<ReturnType<typeof operationsEasternTimeParts>>;

export interface FeedAge {
  readonly unit: "minute" | "hour" | "day";
  readonly count: number;
}

export interface FeedLink {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface FinishedTodayView<Row> {
  readonly rows: ReadonlyArray<Row>;
  readonly count: number;
  readonly countComplete: boolean;
}

export interface ProjectRowGroup<Row> {
  readonly project: string;
  readonly rows: ReadonlyArray<Row>;
}

function isSameEasternDay(a: EasternTimeParts, b: EasternTimeParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

export function feedTime(value: string | null, now: number): string | null {
  const parts = operationsEasternTimeParts(value);
  const nowParts = operationsEasternTimeParts(now);
  if (!parts || !nowParts) return null;
  const period = parts.hour >= 12 ? "PM" : "AM";
  const hour12 = parts.hour % 12 || 12;
  const clock = `${hour12}:${String(parts.minute).padStart(2, "0")} ${period}`;
  if (isSameEasternDay(parts, nowParts)) return clock;
  const month = MONTHS[parts.month - 1];
  return month ? `${month} ${parts.day}, ${clock}` : null;
}

export function finishedToday<Row extends { readonly finishedAt: string | null }>(
  rows: ReadonlyArray<Row>,
  now: number,
  complete = true,
): FinishedTodayView<Row> {
  const nowParts = operationsEasternTimeParts(now);
  const visibleRows: Row[] = [];
  let count = 0;
  let hasUnknownTime = nowParts === null;

  for (const row of rows) {
    const parts = operationsEasternTimeParts(row.finishedAt);
    if (!parts || !nowParts) {
      visibleRows.push(row);
      hasUnknownTime = true;
    } else if (isSameEasternDay(parts, nowParts)) {
      visibleRows.push(row);
      count += 1;
    }
  }

  return {
    rows: visibleRows,
    count,
    countComplete: complete && !hasUnknownTime,
  };
}

export function feedDate(value: string | null, now: number): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  const match = PLAIN_DATE.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    const label = MONTHS[month - 1];
    return label ? `${label} ${day}` : null;
  }
  return feedTime(trimmed, now);
}

export function feedAge(value: string | null, now: number): FeedAge | null {
  if (value === null || !Number.isFinite(now)) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const diffMs = now - timestamp;
  if (diffMs < -MINUTE_MS) return null;
  const minutes = Math.floor(Math.max(0, diffMs) / MINUTE_MS);
  if (minutes < 60) return { unit: "minute", count: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return { unit: "hour", count: hours };
  return { unit: "day", count: Math.floor(hours / 24) };
}

export function feedLink(link: string | null): FeedLink | null {
  if (link === null) return null;
  const trimmed = link.trim();
  if (!trimmed) return null;
  const thread = parseThreadLinkHref(trimmed);
  if (thread === null || thread.environmentId === null) return null;
  return {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
  };
}

export function groupByProject<Row extends { readonly project: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<ProjectRowGroup<Row>> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const existing = groups.get(row.project);
    if (existing) {
      existing.push(row);
    } else {
      groups.set(row.project, [row]);
    }
  }
  return Array.from(groups, ([project, groupedRows]) => ({
    project,
    rows: groupedRows,
  }));
}

export function isOutOfDate(checkedAt: string | null, now: number): boolean {
  if (checkedAt === null || !Number.isFinite(now)) return true;
  const timestamp = Date.parse(checkedAt);
  if (!Number.isFinite(timestamp)) return true;
  const age = now - timestamp;
  return age > OUT_OF_DATE_MS || age < -FUTURE_TOLERANCE_MS;
}
