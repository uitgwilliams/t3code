import { expect, it } from "vite-plus/test";
import { feedAge, feedDate, feedLink, feedTime, groupByProject, isOutOfDate } from "./feed.logic";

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

it("parses thread and https links while refusing unsupported link kinds", () => {
  expect(feedLink("t3-thread://v2/sample-environment/sample-thread")).toEqual({
    kind: "thread",
    environmentId: "sample-environment",
    threadId: "sample-thread",
  });
  expect(feedLink("https://example.com/sample")).toEqual({
    kind: "web",
    href: "https://example.com/sample",
  });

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

  expect(isOutOfDate(tenMinutesExact, now)).toBe(false);
  expect(isOutOfDate(tenMinutesOneSecond, now)).toBe(true);
  expect(isOutOfDate("not-a-time", now)).toBe(true);
  expect(isOutOfDate(null, now)).toBe(true);
});
