import { OPERATIONS_FEED_SCHEMA, type OperationsFeed } from "@t3tools/contracts/operations/feed";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { FeedSections } from "./FeedSections";

const NOW = Date.parse("2026-03-04T16:15:00Z"); // Mar 4, 11:15 AM EST
const FRESH_CHECK = "2026-03-04T16:12:00Z"; // Mar 4, 11:12 AM EST

const baseFeed: OperationsFeed = {
  schema: OPERATIONS_FEED_SCHEMA,
  complete: true,
  contentHash: "sample-hash",
  sections: {
    "Needs you": [
      {
        id: "needs-1",
        project: "Sample project",
        kind: "decision",
        summary: "Sample checker",
        link: "t3-thread://v2/sample-environment/sample-thread",
        openedAt: "2026-03-04T16:09:00Z",
        ageSeconds: 360,
        historical: true,
      },
    ],
    Blocked: [
      {
        id: "waiting-1",
        project: "Other sample",
        kind: "waiting",
        summary: "Sample approval",
        link: "https://example.com/sample",
        reasonKind: "external",
        reason: "Waiting on review",
        waitingUntil: "2026-03-06",
      },
      {
        id: "waiting-2",
        project: "Sample project",
        kind: "waiting",
        summary: "Sample follow-up",
        link: null,
        reasonKind: "manual",
        reason: "Needs sign-off",
        waitingUntil: null,
      },
    ],
    Running: [
      {
        id: "running-1",
        project: "Sample project",
        kind: "worker",
        summary: "Sample build",
        link: null,
        startedAt: "2026-03-04T13:15:00Z",
      },
      {
        id: "running-2",
        project: "Other sample",
        kind: "worker",
        summary: "Sample sync",
        link: "https://example.com/sample-sync",
        startedAt: "2026-03-02T16:15:00Z",
      },
    ],
    Finished: [
      {
        id: "finished-1",
        project: "Sample project",
        kind: "pr",
        summary: "Sample release",
        link: "https://example.com/sample-release",
        finishedAt: "2026-03-04T15:30:00Z",
        result: "merged",
      },
      {
        id: "finished-2",
        project: "Other sample",
        kind: "task",
        summary: "Sample report",
        link: null,
        finishedAt: "2026-03-04T14:45:00Z",
        result: "reported",
      },
    ],
  },
  sectionComplete: {
    "Needs you": true,
    Running: true,
    Blocked: true,
    Finished: true,
  },
  sectionUnavailable: {
    "Needs you": [],
    Running: [],
    Blocked: [],
    Finished: [],
  },
};

function cleanText(element: Element): string {
  return (element.textContent ?? "").replaceAll(/\p{Cf}/gu, "");
}

it("shows the four sections, the summary sentence, and the rows of a complete feed", async () => {
  await using screen = await render(
    <FeedSections current feed={baseFeed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  for (const heading of ["Needs you", "Waiting", "Running", "Finished today"]) {
    await expect.element(screen.getByRole("heading", { level: 2, name: heading })).toBeVisible();
  }

  const text = cleanText(screen.container);
  expect(text).toContain("Updated 11:12 AM ET");
  expect(text).toContain("1 thing needs you. 2 are waiting. 2 are running. 2 finished today.");
  expect(text).toContain("Sample project · older item");
  expect(text).toContain("6 min");
  expect(text).toContain("Other sample · Waiting on review");
  expect(text).toContain("until Mar 6");
  expect(text).toContain("Sample build");
  expect(text).toContain("3 hours");
  expect(text).toContain("2 days");
  expect(text).toContain("Sample project · merged");
  expect(text).toContain("10:30 AM");
  expect(text).toContain("Other sample · reported done");
  expect(text).toContain("9:45 AM");
  expect(text).toContain("Stuck work and missed dates are not tracked here yet.");

  await expect
    .element(screen.getByRole("heading", { level: 3, name: "Sample project" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { level: 3, name: "Other sample" }))
    .toBeVisible();
});

it('says "Nothing needs you." when an empty "Needs you" list is complete', async () => {
  const feed: OperationsFeed = {
    ...baseFeed,
    sections: {
      ...baseFeed.sections,
      "Needs you": [],
    },
  };

  await using screen = await render(
    <FeedSections current feed={feed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  const text = cleanText(screen.container);
  expect(text).toContain("Nothing needs you.");
  const needsYouSection = screen.getByRole("region", { name: "Needs you" });
  expect(cleanText(needsYouSection.element())).toContain("Nothing here right now.");
});

it.each([
  ["an unreadable clock", FRESH_CHECK, Number.NaN, "Last read time unknown."],
  ["an unreadable check time", "invalid", NOW, "Last read time unknown."],
  ["an 11-minute-old check", "2026-03-04T16:04:00Z", NOW, "Out of date. Last read 11:04 AM ET."],
] as const)('omits "Nothing needs you." with %s', async (_, checkedAt, now, warning) => {
  const feed: OperationsFeed = {
    ...baseFeed,
    sections: { "Needs you": [], Blocked: [], Running: [], Finished: [] },
  };

  await using screen = await render(
    <FeedSections current feed={feed} checkedAt={checkedAt} now={now} />,
    {
      router: "/operations",
    },
  );

  expect(cleanText(screen.getByRole("status").element())).toBe(warning);
  expect(cleanText(screen.container)).not.toContain("Nothing needs you.");
  expect(screen.container.querySelector("p:empty")).toBeNull();
});

it('never says "Nothing needs you." or "Nothing here right now." for an incomplete empty "Needs you" list', async () => {
  const feed: OperationsFeed = {
    ...baseFeed,
    complete: false,
    sections: {
      ...baseFeed.sections,
      "Needs you": [],
    },
    sectionComplete: {
      ...baseFeed.sectionComplete,
      "Needs you": false,
    },
    sectionUnavailable: {
      ...baseFeed.sectionUnavailable,
      "Needs you": ["The sample inbox could not be read."],
    },
  };

  await using screen = await render(
    <FeedSections current feed={feed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  const allText = cleanText(screen.container);
  expect(allText).toContain("What needs you could not be fully read.");
  expect(allText).not.toContain("Nothing needs you.");

  const needsYouSection = screen.getByRole("region", { name: "Needs you" });
  const sectionText = cleanText(needsYouSection.element());
  expect(sectionText).toContain("unknown");
  expect(sectionText).toContain("Part of this list could not be read.");
  expect(sectionText).toContain("The sample inbox could not be read.");
  expect(sectionText).not.toContain("Nothing here right now.");
});

it("keeps rows for an incomplete list, prefixes with At least, and deduplicates unavailable lines", async () => {
  const unavailableLine = "Sample queue could not be read.";
  const feed: OperationsFeed = {
    ...baseFeed,
    complete: false,
    sectionComplete: {
      ...baseFeed.sectionComplete,
      Blocked: false,
    },
    sectionUnavailable: {
      ...baseFeed.sectionUnavailable,
      Blocked: [unavailableLine, unavailableLine, "Second sample source timed out."],
    },
  };

  await using screen = await render(
    <FeedSections current feed={feed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  const allText = cleanText(screen.container);
  expect(allText).toContain("At least 2 are waiting.");

  const waitingSection = screen.getByRole("region", { name: "Waiting" });
  const sectionText = cleanText(waitingSection.element());
  expect(sectionText).toContain("at least 2");
  expect(sectionText).toContain("Sample approval");
  expect(sectionText).toContain("Sample follow-up");
  expect(sectionText).toContain("Part of this list could not be read.");
  expect(sectionText).toContain("Second sample source timed out.");
  expect(sectionText.split(unavailableLine).length - 1).toBe(1);
});

it('shows "time unknown" for unknown times and never "0" or "just now"', async () => {
  const feed: OperationsFeed = {
    ...baseFeed,
    sections: {
      "Needs you": [
        {
          id: "unknown-1",
          project: "Sample project",
          kind: "decision",
          summary: "Sample checker",
          link: null,
          openedAt: null,
          ageSeconds: null,
        },
      ],
      Blocked: [],
      Running: [
        {
          id: "unknown-2",
          project: "Sample project",
          kind: "worker",
          summary: "Sample runner",
          link: null,
          startedAt: null,
        },
      ],
      Finished: [
        {
          id: "unknown-3",
          project: "Sample project",
          kind: "task",
          summary: "Sample outcome",
          link: null,
          finishedAt: null,
          result: "unknown",
        },
      ],
    },
  };

  await using screen = await render(
    <FeedSections current feed={feed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  for (const name of ["Needs you", "Running", "Finished today"]) {
    const sectionText = cleanText(screen.getByRole("region", { name }).element());
    expect(sectionText).toContain("time unknown");
    expect(sectionText).not.toContain("just now");
    expect(sectionText).not.toMatch(/\b0\b/);
  }
  const finishedText = cleanText(screen.getByRole("region", { name: "Finished today" }).element());
  expect(finishedText).toContain("result unknown");
});

it("wires thread links without printing addresses and leaves web or unlinked rows plain", async () => {
  await using screen = await render(
    <FeedSections current feed={baseFeed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  const threadLink = screen.getByRole("link", { name: "Sample checker" });
  await expect.element(threadLink).toBeVisible();
  expect(threadLink.element().getAttribute("href")).toBe("/sample-environment/sample-thread");

  await expect.element(screen.getByText("Sample approval")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Sample approval" }))
    .not.toBeInTheDocument();

  await expect.element(screen.getByText("Sample build")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Sample build" })).not.toBeInTheDocument();

  const text = cleanText(screen.container);
  expect(text).not.toContain("https://example.com");
  expect(text).not.toContain("t3-thread://");
});

it("counts only today's Eastern finished rows and leaves unknown completion times uncounted", async () => {
  const afterMidnightEt = Date.parse("2026-03-04T05:01:00Z"); // Mar 4, 12:01 AM EST
  const midnightCheck = "2026-03-04T05:00:00Z";
  const previousDayRow = {
    id: "finished-prev",
    project: "Sample project",
    kind: "pr",
    summary: "Sample yesterday release",
    link: null,
    finishedAt: "2026-03-04T04:59:00Z", // Mar 3, 11:59 PM EST
    result: "merged",
  };
  const todayRow = {
    id: "finished-today",
    project: "Sample project",
    kind: "pr",
    summary: "Sample midnight release",
    link: null,
    finishedAt: "2026-03-04T05:00:00Z", // Mar 4, 12:00 AM EST
    result: "live",
  };
  const unknownRow = {
    id: "finished-null",
    project: "Other sample",
    kind: "task",
    summary: "Sample undated release",
    link: null,
    finishedAt: null,
    result: "reported",
  };

  await using screen = await render(
    <FeedSections
      current
      feed={{
        ...baseFeed,
        sections: {
          ...baseFeed.sections,
          Finished: [previousDayRow, todayRow, unknownRow],
        },
      }}
      checkedAt={midnightCheck}
      now={afterMidnightEt}
    />,
    { router: "/operations" },
  );

  const summaryText = cleanText(screen.container.firstElementChild!.firstElementChild!);
  expect(summaryText).toContain("At least 1 finished today.");
  expect(summaryText).not.toContain("3 finished today.");
  expect(summaryText).not.toContain("Part of this list could not be read.");

  const finishedText = cleanText(screen.getByRole("region", { name: "Finished today" }).element());
  expect(finishedText).toContain("at least 1");
  expect(finishedText).toContain("Sample midnight release");
  expect(finishedText).toContain("Sample undated release");
  expect(finishedText).toContain("time unknown");
  expect(finishedText).not.toContain("Sample yesterday release");
  expect(finishedText).not.toContain("Part of this list could not be read.");

  await screen.rerender(
    <FeedSections
      current
      feed={{
        ...baseFeed,
        sections: {
          ...baseFeed.sections,
          Finished: [previousDayRow, unknownRow],
        },
      }}
      checkedAt={midnightCheck}
      now={afterMidnightEt}
    />,
  );

  const zeroKnownSummary = cleanText(screen.container.firstElementChild!.firstElementChild!);
  expect(zeroKnownSummary).not.toContain("finished today.");

  const zeroKnownFinished = cleanText(
    screen.getByRole("region", { name: "Finished today" }).element(),
  );
  expect(zeroKnownFinished).toContain("unknown");
  expect(zeroKnownFinished).toContain("Sample undated release");
  expect(zeroKnownFinished).toContain("time unknown");
  expect(zeroKnownFinished).not.toContain("Sample yesterday release");
  expect(zeroKnownFinished).not.toContain("Part of this list could not be read.");
  expect(zeroKnownFinished).not.toContain("Nothing here right now.");
});

it('never says "Nothing needs you." when the feed or another section is incomplete', async () => {
  const partialFeed: OperationsFeed = {
    ...baseFeed,
    complete: false,
    sections: {
      ...baseFeed.sections,
      "Needs you": [],
    },
    sectionComplete: {
      ...baseFeed.sectionComplete,
      Blocked: false,
    },
    sectionUnavailable: {
      ...baseFeed.sectionUnavailable,
      Blocked: ["Sample queue could not be read."],
    },
  };

  await using screen = await render(
    <FeedSections current feed={partialFeed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  const summaryText = cleanText(screen.container.firstElementChild!.firstElementChild!);
  expect(summaryText).not.toContain("Nothing needs you.");
  expect(summaryText.split("Part of this list could not be read.").length - 1).toBe(1);

  const needsYouText = cleanText(screen.getByRole("region", { name: "Needs you" }).element());
  expect(needsYouText).toContain("Nothing here right now.");
  expect(needsYouText).not.toContain("Part of this list could not be read.");

  const waitingText = cleanText(screen.getByRole("region", { name: "Waiting" }).element());
  expect(waitingText).toContain("Sample queue could not be read.");

  await screen.rerender(
    <FeedSections
      current
      feed={{
        ...partialFeed,
        complete: true,
      }}
      checkedAt={FRESH_CHECK}
      now={NOW}
    />,
  );

  const mismatchedSummary = cleanText(screen.container.firstElementChild!.firstElementChild!);
  expect(mismatchedSummary).not.toContain("Nothing needs you.");
  expect(mismatchedSummary.split("Part of this list could not be read.").length - 1).toBe(1);

  await screen.rerender(
    <FeedSections
      current
      feed={{
        ...baseFeed,
        complete: false,
        sections: {
          ...baseFeed.sections,
          "Needs you": [],
        },
      }}
      checkedAt={FRESH_CHECK}
      now={NOW}
    />,
  );

  const topLevelPartialSummary = cleanText(screen.container.firstElementChild!.firstElementChild!);
  expect(topLevelPartialSummary).not.toContain("Nothing needs you.");
  expect(topLevelPartialSummary.split("Part of this list could not be read.").length - 1).toBe(1);
});

it("keeps focus on a thread link when earlier rows are added and removed", async () => {
  const earlierRow = {
    id: "needs-0",
    project: "Sample project",
    kind: "decision",
    summary: "Earlier sample item",
    link: null,
    openedAt: "2026-03-04T16:11:00Z",
    ageSeconds: 240,
  };
  const firstRow = {
    id: "needs-1",
    project: "Sample project",
    kind: "decision",
    summary: "First sample item",
    link: null,
    openedAt: "2026-03-04T16:10:00Z",
    ageSeconds: 300,
  };
  const targetRow = {
    id: "needs-2",
    project: "Sample project",
    kind: "decision",
    summary: "Focused sample thread",
    link: "t3-thread://v2/sample-environment/sample-thread",
    openedAt: "2026-03-04T16:09:00Z",
    ageSeconds: 360,
  };

  await using screen = await render(
    <FeedSections
      current
      feed={{
        ...baseFeed,
        sections: {
          ...baseFeed.sections,
          "Needs you": [firstRow, targetRow],
        },
      }}
      checkedAt={FRESH_CHECK}
      now={NOW}
    />,
    { router: "/operations" },
  );

  const targetLink = screen.getByRole("link", { name: "Focused sample thread" }).element();
  if (!(targetLink instanceof HTMLElement)) {
    throw new Error("Expected focused thread link to be an HTMLElement");
  }
  targetLink.focus();
  expect(document.activeElement).toBe(targetLink);

  await screen.rerender(
    <FeedSections
      current
      feed={{
        ...baseFeed,
        sections: {
          ...baseFeed.sections,
          "Needs you": [earlierRow, firstRow, targetRow],
        },
      }}
      checkedAt={FRESH_CHECK}
      now={NOW}
    />,
  );
  expect(document.activeElement).toBe(targetLink);

  await screen.rerender(
    <FeedSections
      current
      feed={{
        ...baseFeed,
        sections: {
          ...baseFeed.sections,
          "Needs you": [targetRow],
        },
      }}
      checkedAt={FRESH_CHECK}
      now={NOW}
    />,
  );
  expect(document.activeElement).toBe(targetLink);
});

it('shows "time unknown" for date-based waiting rows without a readable date', async () => {
  const feed: OperationsFeed = {
    ...baseFeed,
    sections: {
      ...baseFeed.sections,
      Blocked: [
        {
          id: "waiting-missing-date",
          project: "Sample project",
          kind: "waiting",
          summary: "Sample missing due date",
          link: null,
          reasonKind: "date",
          reason: "Waiting for target date",
          waitingUntil: null,
        },
        {
          id: "waiting-bad-date",
          project: "Sample project",
          kind: "waiting",
          summary: "Sample unreadable due date",
          link: null,
          reasonKind: "date",
          reason: "Waiting for review window",
          waitingUntil: "not-a-date",
        },
        {
          id: "waiting-hold",
          project: "Sample project",
          kind: "waiting",
          summary: "Sample manual hold",
          link: null,
          reasonKind: "hold",
          reason: "Held by requester",
          waitingUntil: null,
        },
      ],
    },
  };

  await using screen = await render(
    <FeedSections current feed={feed} checkedAt={FRESH_CHECK} now={NOW} />,
    { router: "/operations" },
  );

  const waitingSection = screen.getByRole("region", { name: "Waiting" }).element();
  const rows = Array.from(waitingSection.querySelectorAll("li"));
  expect(rows).toHaveLength(3);
  expect(cleanText(rows[0]!)).toContain("time unknown");
  expect(cleanText(rows[1]!)).toContain("time unknown");
  expect(cleanText(rows[2]!)).not.toContain("time unknown");
});

it("shows a warning when the check is 11 minutes old", async () => {
  const staleCheck = "2026-03-04T16:04:00Z"; // 11 minutes before NOW (11:04 AM EST)

  await using screen = await render(
    <FeedSections current feed={baseFeed} checkedAt={staleCheck} now={NOW} />,
    { router: "/operations" },
  );

  const notice = screen.getByRole("status").filter({ hasText: "Out of date." });
  await expect.element(notice).toBeVisible();
  expect(cleanText(notice.element())).toBe("Out of date. Last read 11:04 AM ET.");
});

it("shows an unknown Finished count without an empty message when the clock is unreadable", async () => {
  const emptyFinishedFeed: OperationsFeed = {
    ...baseFeed,
    sections: {
      ...baseFeed.sections,
      Finished: [],
    },
  };

  await using screen = await render(
    <FeedSections current feed={emptyFinishedFeed} checkedAt={FRESH_CHECK} now={Number.NaN} />,
    { router: "/operations" },
  );

  const summaryText = cleanText(screen.container.firstElementChild!.firstElementChild!);
  expect(summaryText).toContain("Last read time unknown.");
  expect(summaryText).not.toContain("finished today.");
  expect(summaryText).not.toContain("Part of this list could not be read.");

  const finishedSection = screen.getByRole("region", { name: "Finished today" });
  const finishedHeadingCount = finishedSection.element().querySelector("h2 + span");
  expect(cleanText(finishedHeadingCount!)).toBe("unknown");
  const unknownFinishedText = cleanText(finishedSection.element());
  expect(unknownFinishedText).not.toContain("Nothing here right now.");
  expect(unknownFinishedText).not.toContain("Part of this list could not be read.");

  await screen.rerender(
    <FeedSections current feed={emptyFinishedFeed} checkedAt={FRESH_CHECK} now={NOW} />,
  );

  expect(cleanText(finishedSection.element().querySelector("h2 + span")!)).toBe("0");
  const knownFinishedText = cleanText(finishedSection.element());
  expect(knownFinishedText).not.toContain("unknown");
  expect(knownFinishedText).toContain("Nothing here right now.");
});
