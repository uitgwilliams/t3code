import { expect, it } from "vite-plus/test";
import {
  feedAge,
  feedDate,
  feedLink,
  feedTime,
  finishedToday,
  groupByProject,
  isOutOfDate,
} from "./feed.logic";

it("formats Eastern times for same day, previous Eastern day on same UTC day, and DST offsets", () => {
  const winterNow = Date.parse("2026-01-15T16:15:00Z"); // Jan 15, 11:15 AM EST
  expect(feedTime("2026-01-15T16:15:00Z", winterNow)).toBe("11:15 AM");
  expect(feedTime("2026-01-15T05:00:00Z", winterNow)).toBe("12:00 AM");
  expect(feedTime("2026-01-15T17:00:00Z", winterNow)).toBe("12:00 PM");

  // Same UTC date (2026-01-15), previous Eastern day (Jan 14, 9:30 PM EST).
  expect(feedTime("2026-01-15T02:30:00Z", winterNow)).toBe("Jan 14, 9:30 PM");

  // Summer daylight saving offset (EDT, UTC-4).
  const summerNow = Date.parse("2026-07-15T15:15:00Z"); // Jul 15, 11:15 AM EDT
  expect(feedTime("2026-07-15T15:15:00Z", summerNow)).toBe("11:15 AM");
  expect(feedTime("2026-07-14T18:05:00Z", summerNow)).toBe("Jul 14, 2:05 PM");

  expect(feedTime(null, winterNow)).toBeNull();
  expect(feedTime("not-a-time", winterNow)).toBeNull();
});

it("formats plain dates without shifting across midnight Eastern and delegates full times", () => {
  const beforeMidnightEt = Date.parse("2026-03-04T04:55:00Z"); // Mar 3, 11:55 PM EST
  const afterMidnightEt = Date.parse("2026-03-04T05:05:00Z"); // Mar 4, 12:05 AM EST
  const justAfterUtcMidnight = Date.parse("2026-03-04T00:01:00Z"); // Mar 3, 7:01 PM EST

  expect(feedDate("2026-03-04", beforeMidnightEt)).toBe("Mar 4");
  expect(feedDate("2026-03-04", afterMidnightEt)).toBe("Mar 4");
  expect(feedDate("2026-03-04", justAfterUtcMidnight)).toBe("Mar 4");
  expect(feedDate("2026-03-04T16:15:00Z", afterMidnightEt)).toBe("11:15 AM");
  expect(feedDate("2026-03-05T16:15:00Z", afterMidnightEt)).toBe("Mar 5, 11:15 AM");

  expect(feedDate(null, afterMidnightEt)).toBeNull();
  expect(feedDate("2026-02-30", afterMidnightEt)).toBeNull();
  expect(feedDate("not-a-date", afterMidnightEt)).toBeNull();
});

it("computes rounded-down ages at minute, hour, day, and future boundaries", () => {
  const now = Date.parse("2026-03-04T16:15:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();

  expect(feedAge(ago(0), now)).toEqual({ unit: "minute", count: 0 });
  expect(feedAge(ago(59_000), now)).toEqual({ unit: "minute", count: 0 });
  expect(feedAge(ago(-60_000), now)).toEqual({ unit: "minute", count: 0 });
  expect(feedAge(ago(-60_001), now)).toBeNull();

  expect(feedAge(ago(59 * 60_000 + 59_000), now)).toEqual({ unit: "minute", count: 59 });
  expect(feedAge(ago(60 * 60_000), now)).toEqual({ unit: "hour", count: 1 });
  expect(feedAge(ago(47 * 3_600_000 + 59 * 60_000), now)).toEqual({ unit: "hour", count: 47 });
  expect(feedAge(ago(48 * 3_600_000), now)).toEqual({ unit: "day", count: 2 });
  expect(feedAge(ago(71 * 3_600_000 + 59 * 60_000), now)).toEqual({ unit: "day", count: 2 });
  expect(feedAge(ago(72 * 3_600_000), now)).toEqual({ unit: "day", count: 3 });

  expect(feedAge(null, now)).toBeNull();
  expect(feedAge("invalid", now)).toBeNull();
});

it("parses thread links with an environment id and rejects web or unsupported links", () => {
  expect(feedLink("t3-thread://v2/sample-environment/sample-thread")).toEqual({
    environmentId: "sample-environment",
    threadId: "sample-thread",
  });
  expect(feedLink("https://app.t3.codes/threads/sample-environment/sample-thread")).toEqual({
    environmentId: "sample-environment",
    threadId: "sample-thread",
  });

  expect(feedLink("https://example.com/sample")).toBeNull();
  expect(feedLink(null)).toBeNull();
  expect(feedLink("")).toBeNull();
  expect(feedLink("t3-thread://v1/sample-thread")).toBeNull();
  expect(feedLink("http://example.com/sample")).toBeNull();
  expect(feedLink("javascript:alert(1)")).toBeNull();
  expect(feedLink("data:text/plain,sample")).toBeNull();
  expect(feedLink("/relative/path")).toBeNull();
  expect(feedLink("not a link")).toBeNull();
});

it("groups rows by project while preserving first-seen project and row order", () => {
  const rows = [
    { id: "1", project: "Beta" },
    { id: "2", project: "Alpha" },
    { id: "3", project: "Beta" },
    { id: "4", project: "Gamma" },
    { id: "5", project: "Alpha" },
  ] as const;

  expect(groupByProject(rows)).toEqual([
    {
      project: "Beta",
      rows: [
        { id: "1", project: "Beta" },
        { id: "3", project: "Beta" },
      ],
    },
    {
      project: "Alpha",
      rows: [
        { id: "2", project: "Alpha" },
        { id: "5", project: "Alpha" },
      ],
    },
    {
      project: "Gamma",
      rows: [{ id: "4", project: "Gamma" }],
    },
  ]);
  expect(groupByProject([])).toEqual([]);
});

it("marks checks out of date after 10 minutes or when unreadable", () => {
  const now = Date.parse("2026-03-04T16:15:00Z");
  const tenMinutesExact = new Date(now - 10 * 60_000).toISOString();
  const tenMinutesOneSecond = new Date(now - (10 * 60_000 + 1_000)).toISOString();
  const fiveMinutesAhead = new Date(now + 5 * 60_000).toISOString();
  const fiveMinutesOneSecondAhead = new Date(now + (5 * 60_000 + 1_000)).toISOString();

  expect(isOutOfDate(tenMinutesExact, now)).toBe(false);
  expect(isOutOfDate(tenMinutesOneSecond, now)).toBe(true);
  expect(isOutOfDate(fiveMinutesAhead, now)).toBe(false);
  expect(isOutOfDate(fiveMinutesOneSecondAhead, now)).toBe(true);
  expect(isOutOfDate("not-a-time", now)).toBe(true);
  expect(isOutOfDate(null, now)).toBe(true);
});

it("filters finished rows to the current Eastern day across midnight and DST changes", () => {
  const afterMidnightEst = Date.parse("2026-03-04T05:01:00Z"); // Mar 4, 12:01 AM EST
  const standardDay = finishedToday(
    [
      { id: "prev", finishedAt: "2026-03-04T04:59:00Z" }, // Mar 3, 11:59 PM EST
      { id: "today", finishedAt: "2026-03-04T05:00:00Z" }, // Mar 4, 12:00 AM EST
      { id: "null", finishedAt: null },
      { id: "bad", finishedAt: "not-a-time" },
    ],
    afterMidnightEst,
  );
  expect(standardDay).toEqual({
    rows: [
      { id: "today", finishedAt: "2026-03-04T05:00:00Z" },
      { id: "null", finishedAt: null },
      { id: "bad", finishedAt: "not-a-time" },
    ],
    count: 1,
    countComplete: false,
  });

  // Spring forward: Mar 8, 2026 switched from EST (UTC-5) to EDT (UTC-4).
  const afterSpringForwardMidnight = Date.parse("2026-03-09T04:01:00Z"); // Mar 9, 12:01 AM EDT
  expect(
    finishedToday(
      [
        { id: "prev-edt", finishedAt: "2026-03-09T03:59:00Z" }, // Mar 8, 11:59 PM EDT
        { id: "today-edt", finishedAt: "2026-03-09T04:00:00Z" }, // Mar 9, 12:00 AM EDT
      ],
      afterSpringForwardMidnight,
    ),
  ).toEqual({
    rows: [{ id: "today-edt", finishedAt: "2026-03-09T04:00:00Z" }],
    count: 1,
    countComplete: true,
  });

  // Fall back: Nov 1, 2026 switched from EDT (UTC-4) to EST (UTC-5).
  const fallBackMorning = Date.parse("2026-11-01T15:00:00Z"); // Nov 1, 10:00 AM EST
  expect(
    finishedToday(
      [
        { id: "oct31", finishedAt: "2026-11-01T03:59:00Z" }, // Oct 31, 11:59 PM EDT
        { id: "nov1-edt", finishedAt: "2026-11-01T04:30:00Z" }, // Nov 1, 12:30 AM EDT
      ],
      fallBackMorning,
    ),
  ).toEqual({
    rows: [{ id: "nov1-edt", finishedAt: "2026-11-01T04:30:00Z" }],
    count: 1,
    countComplete: true,
  });

  const afterFallBackMidnight = Date.parse("2026-11-02T05:01:00Z"); // Nov 2, 12:01 AM EST
  expect(
    finishedToday(
      [
        { id: "nov1-est", finishedAt: "2026-11-02T04:59:00Z" }, // Nov 1, 11:59 PM EST
        { id: "nov2-est", finishedAt: "2026-11-02T05:00:00Z" }, // Nov 2, 12:00 AM EST
      ],
      afterFallBackMidnight,
      false,
    ),
  ).toEqual({
    rows: [{ id: "nov2-est", finishedAt: "2026-11-02T05:00:00Z" }],
    count: 1,
    countComplete: false,
  });
});

it("marks finishedToday count incomplete when the current Eastern day is unreadable, even with no rows", () => {
  expect(finishedToday([], Number.NaN, true)).toEqual({
    rows: [],
    count: 0,
    countComplete: false,
  });
  expect(
    finishedToday([{ id: "finished-1", finishedAt: "2026-03-04T15:30:00Z" }], Number.NaN, true),
  ).toEqual({
    rows: [{ id: "finished-1", finishedAt: "2026-03-04T15:30:00Z" }],
    count: 0,
    countComplete: false,
  });
  expect(finishedToday([], Date.parse("2026-03-04T16:15:00Z"), true)).toEqual({
    rows: [],
    count: 0,
    countComplete: true,
  });
});
