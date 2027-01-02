import { expect, it } from "vite-plus/test";

import { presentHaloWatchSummary } from "./haloWatch.ts";

const saved = {
  schema: "uit.halo.watch-summary.v1",
  open_url: "https://halo.example/watch",
  checked_at: "2026-12-26T22:30:00Z",
  good_until: "2026-12-26T23:30:00Z",
  urgent_count: 2,
  failures: 0,
} as const;

it("uses only fresh urgent counts for the badge and never fabricates zero from an error", () => {
  expect(presentHaloWatchSummary({ ...saved, state: "urgent" })).toMatchObject({
    enabled: true,
    urgentCount: 2,
    badge: 2,
    checkTime: "Dec 26, 2026, 5:30 PM ET",
  });
  expect(presentHaloWatchSummary({ ...saved, state: "old" })).toMatchObject({
    urgentCount: 2,
    lastKnown: true,
    badge: null,
  });
  expect(presentHaloWatchSummary({ ...saved, state: "check-failed", failures: 1 })).toMatchObject({
    urgentCount: 2,
    lastKnown: true,
    badge: null,
  });
  expect(
    presentHaloWatchSummary({ ...saved, state: "nothing-urgent", urgent_count: 0 }),
  ).toMatchObject({
    urgentCount: 0,
    lastKnown: false,
    badge: null,
  });
  expect(
    presentHaloWatchSummary({
      ...saved,
      state: "no-list",
      checked_at: null,
      good_until: null,
      urgent_count: null,
    }),
  ).toMatchObject({ urgentCount: null, checkTime: null, openUrl: saved.open_url });
  expect(
    presentHaloWatchSummary({ state: "unavailable", message: "Watch unavailable" }),
  ).toMatchObject({
    enabled: true,
    urgentCount: null,
    badge: null,
    openUrl: null,
  });
  expect(presentHaloWatchSummary({ state: "unreachable", enabled: false })).toMatchObject({
    enabled: false,
    urgentCount: null,
    badge: null,
    openUrl: null,
  });
  expect(presentHaloWatchSummary({ state: "disabled" })).toMatchObject({
    enabled: false,
    urgentCount: null,
    badge: null,
    openUrl: null,
  });
});
