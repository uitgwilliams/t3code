import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { OPERATIONS_FEED_SCHEMA, OperationsFeed, OperationsFeedEvent } from "./feed.ts";

const checkedAt = "2026-03-04T12:00:00.000Z";

const feed = {
  schema: "uit.desk.feed.v1",
  complete: true,
  contentHash: "sample-content-hash",
  sections: {
    "Needs you": [
      {
        id: "sample-needs-you-1",
        project: "Sample project",
        kind: "sample_kind",
        summary: "Sample checker",
        link: null,
        lastVerifiedLink: null,
        openedAt: "2026-03-04T11:00:00.000Z",
        ageSeconds: 3600,
        historical: false,
      },
    ],
    Running: [
      {
        id: "sample-running-1",
        project: "Sample project",
        kind: "sample_kind",
        summary: "Sample runner",
        link: "https://example.com/sample",
        lastVerifiedLink: true,
        startedAt: "2026-03-04T11:30:00.000Z",
      },
    ],
    Blocked: [
      {
        id: "sample-blocked-1",
        project: "Sample project",
        kind: "sample_kind",
        summary: "Sample blocker",
        link: null,
        lastVerifiedLink: null,
        reasonKind: "sample_reason_kind",
        reason: "Sample reason",
        waitingUntil: "2026-03-04",
      },
    ],
    Finished: [
      {
        id: "sample-finished-1",
        project: "Sample project",
        kind: "sample_kind",
        summary: "Sample finish",
        link: "https://example.com/sample",
        lastVerifiedLink: false,
        finishedAt: "2026-03-04T11:45:00.000Z",
        result: "sample_result",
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

const decodeFeed = Schema.decodeUnknownSync(OperationsFeed);
const decodeEvent = Schema.decodeUnknownSync(OperationsFeedEvent);
const encodeEvent = Schema.encodeSync(OperationsFeedEvent);

it("decodes a complete feed to the same value", () => {
  expect(OPERATIONS_FEED_SCHEMA).toBe("uit.desk.feed.v1");
  expect(decodeFeed(feed)).toEqual(feed);
});

it("drops extra top-level and row fields", () => {
  const withExtras = {
    ...feed,
    extraTopLevel: "ignored",
    sections: {
      ...feed.sections,
      Running: [{ ...feed.sections.Running[0]!, extraRowField: "ignored" }],
    },
  };
  expect(decodeFeed(withExtras)).toEqual(feed);
});

it("keeps unknown times as null", () => {
  const withUnknownTimes = {
    ...feed,
    sections: {
      "Needs you": [{ ...feed.sections["Needs you"][0]!, openedAt: null, ageSeconds: null }],
      Running: [{ ...feed.sections.Running[0]!, startedAt: null }],
      Blocked: [{ ...feed.sections.Blocked[0]!, waitingUntil: null }],
      Finished: [{ ...feed.sections.Finished[0]!, finishedAt: null }],
    },
  };
  expect(decodeFeed(withUnknownTimes)).toEqual(withUnknownTimes);
});

it("accepts unseen kind, reasonKind, and result values", () => {
  const withNewValues = {
    ...feed,
    sections: {
      "Needs you": [{ ...feed.sections["Needs you"][0]!, kind: "unseen_kind" }],
      Running: feed.sections.Running,
      Blocked: [{ ...feed.sections.Blocked[0]!, reasonKind: "unseen_reason_kind" }],
      Finished: [{ ...feed.sections.Finished[0]!, result: "unseen_result" }],
    },
  };
  expect(decodeFeed(withNewValues)).toEqual(withNewValues);
});

it("refuses a different feed schema version", () => {
  expect(() => decodeFeed({ ...feed, schema: "uit.desk.feed.v2" })).toThrow();
});

it("refuses a feed missing a section key", () => {
  const missingNeedsYou = {
    ...feed,
    sections: {
      Running: feed.sections.Running,
      Blocked: feed.sections.Blocked,
      Finished: feed.sections.Finished,
    },
  };
  expect(() => decodeFeed(missingNeedsYou)).toThrow();
});

it("decodes each feed event and refuses an unknown failure reason", () => {
  const feedEvent = { _tag: "feed", feed, checkedAt };
  const checkedEvent = { _tag: "checked", checkedAt };
  const failedEvent = { _tag: "failed", reason: "not_available", attemptedAt: checkedAt };

  expect(decodeEvent(feedEvent)).toEqual(feedEvent);
  expect(decodeEvent(checkedEvent)).toEqual(checkedEvent);
  expect(decodeEvent(failedEvent)).toEqual(failedEvent);
  expect(() =>
    decodeEvent({ _tag: "failed", reason: "unknown_reason", attemptedAt: checkedAt }),
  ).toThrow();
});

it("round-trips an incomplete feed event over JSON", () => {
  const warning = "sample source unavailable";
  const incompleteEvent = {
    _tag: "feed" as const,
    checkedAt,
    feed: {
      ...feed,
      schema: OPERATIONS_FEED_SCHEMA,
      complete: false,
      sections: {
        ...feed.sections,
        "Needs you": [],
        Running: [
          {
            ...feed.sections.Running[0]!,
            link: null,
            startedAt: "2026-03-04T06:30:00.000-05:00",
          },
        ],
      },
      sectionComplete: {
        ...feed.sectionComplete,
        "Needs you": false,
      },
      sectionUnavailable: {
        ...feed.sectionUnavailable,
        "Needs you": [warning],
      },
    },
  };

  const wire: unknown = JSON.parse(JSON.stringify(encodeEvent(incompleteEvent)));
  const decoded = decodeEvent(wire);

  expect(decoded).toEqual(incompleteEvent);
  if (decoded._tag !== "feed") {
    throw new Error("Expected a feed event");
  }
  expect(decoded.feed.sectionComplete["Needs you"]).toBe(false);
  expect(decoded.feed.sectionUnavailable["Needs you"]).toEqual([warning]);
});
