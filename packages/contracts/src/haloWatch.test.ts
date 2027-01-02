import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  HaloWatchInput,
  HaloWatchNativeOperation,
  HaloWatchNativeResult,
  HaloWatchRows,
  HaloWatchSummary,
} from "./haloWatch.ts";

const readSummary = Schema.decodeUnknownSync(HaloWatchSummary);
const readRows = Schema.decodeUnknownSync(HaloWatchRows);
const facts = {
  state: "urgent",
  checked_at: "2026-12-30T10:00:00.0001-05:00",
  good_until: "2026-12-30T15:00:00.0002Z",
  urgent_count: 1,
  failures: 0,
};
const summary = {
  ...facts,
  schema: "uit.halo.watch-summary.v1",
  open_url: "https://halo.example.test/watch",
};
const ticket = {
  ticket: 1,
  group: "long",
  yours: true,
  mine: false,
  reason: "unassigned",
  also: ["on-hold"],
  wait_text: "No owner 8 work days",
};
const rows = {
  ...facts,
  schema: "uit.halo.watch-g3-rows.v1",
  tickets_total: 1,
  truncated: false,
  tickets: [ticket],
};
const noList = {
  state: "no-list",
  checked_at: null,
  good_until: null,
  urgent_count: null,
  failures: 2,
};

it("accepts no client-supplied exporter configuration", () => {
  const decode = Schema.decodeUnknownSync(HaloWatchInput);
  expect(decode({})).toEqual({});
  expect(() => decode({ path: "/other/exporter" })).toThrow();
});

it("admits fixed native operations and only bounded text for the requested ticket", () => {
  const operation = Schema.decodeUnknownSync(HaloWatchNativeOperation);
  const result = Schema.decodeUnknownSync(HaloWatchNativeResult);
  expect(operation({ operation: "readTicket", ticketId: 2_147_483_647 })).toMatchObject({
    ticketId: 2_147_483_647,
  });
  for (const ticketId of [0, -1, 1.5, 2_147_483_648, "12", "12/notes"]) {
    expect(() => operation({ operation: "readTicket", ticketId })).toThrow();
  }
  expect(() => operation({ operation: "readTicket", ticketId: 12, path: "/customers" })).toThrow();
  expect(() => operation({ operation: "signIn", scope: "read:customers" })).toThrow();

  const display = {
    id: 12,
    summary: "s".repeat(240),
    details: "💡".repeat(2_000),
    openUrl: "https://halo.example/ticket?id=12",
  };
  const reply = { status: "ticket", ticket: display, displayLifetimeMs: 3_600_000 };
  expect(result(reply)).toEqual(reply);
  for (const ticket of [
    { ...display, details: "<img src=https://example.test>" },
    { ...display, details: display.details + "a" },
    { ...display, customer: {} },
    { ...display, summary: display.summary + "a" },
    { ...display, openUrl: "https://halo.example/ticket?id=13" },
    { ...display, openUrl: "https://halo.example@other.example/ticket?id=12" },
    { ...display, openUrl: "http://halo.example/ticket?id=12" },
    { ...display, openUrl: "https://halo.example/ticket?id=12&extra=1" },
  ]) {
    expect(() => result({ ...reply, ticket })).toThrow();
  }
  for (const displayLifetimeMs of [undefined, 0, 12.5, 3_600_001]) {
    expect(() => result({ ...reply, displayLifetimeMs })).toThrow();
  }
  expect(() => result({ status: "signedIn", access_token: "synthetic" })).toThrow();
});

describe("Halo Watch summary wire contract", () => {
  it("accepts offset timestamps, precision below milliseconds, and the null list state", () => {
    expect(readSummary(summary)).toEqual(summary);
    expect(readSummary({ ...summary, ...noList })).toMatchObject(noList);
  });

  it.each([
    { checked_at: "2026-12-30T15:00:00" },
    { checked_at: "2026-11-31T15:00:00Z" },
    { checked_at: "2026-12-30T15:00:00.0002+00:00" },
    { good_until: "2026-12-30T15:00:00-25:00" },
    { checked_at: null },
    { state: "no-list" },
    { state: "check-failed" },
    { state: "old", failures: 1 },
    { state: "urgent", urgent_count: 0 },
    { state: "nothing-urgent", urgent_count: 1 },
    { urgent_count: Number.MAX_SAFE_INTEGER + 1 },
    { open_url: "http://halo.example.test/watch" },
    { open_url: "https://name:password@halo.example.test/watch" },
    { open_url: "https://@halo.example.test/watch" },
    { open_url: "https://halo.example.test/watch?ticket=1" },
    { open_url: "https://halo.example.test/account" },
    { open_url: `https://halo.example.test/${"a".repeat(190)}` },
    { tickets: [] },
  ])("rejects conflicting or non-contract summary values %j", (patch) => {
    expect(() => readSummary({ ...summary, ...patch })).toThrow();
  });
});

describe("Halo Watch rows wire contract", () => {
  it("counts urgent and long tickets once, including unseen tickets in a truncated list", () => {
    expect(readRows(rows)).toEqual(rows);
    expect(readRows({ ...rows, tickets_total: 2, truncated: true, urgent_count: 2 })).toMatchObject(
      {
        urgent_count: 2,
      },
    );
    expect(readRows({ ...rows, ...noList, tickets: null, tickets_total: null })).toMatchObject(
      noList,
    );
  });

  it.each([
    { ...noList, tickets_total: null },
    { ...noList, truncated: true, tickets: null, tickets_total: null },
    { tickets_total: 2 },
    { tickets_total: 0 },
    { truncated: true },
    { urgent_count: 2 },
    { tickets_total: 2, tickets: [ticket, ticket] },
    { tickets: [{ ...ticket, ticket: 0 }] },
    { tickets: [{ ...ticket, title: "private" }] },
    { tickets: [{ ...ticket, reason: "unknown" }] },
    { tickets: [{ ...ticket, also: ["vendor", "vendor"] }] },
    { tickets: [{ ...ticket, also: ["unassigned"] }] },
    { tickets: [{ ...ticket, wait_text: "a".repeat(41) }] },
    { tickets: [{ ...ticket, wait_text: "Waiting\n1 day" }] },
    { tickets: [{ ...ticket, wait_text: "Private ticket title" }] },
  ])("rejects invalid rows %j", (patch) => {
    expect(() => readRows({ ...rows, ...patch })).toThrow();
  });

  it("caps rows at 200 even when the total and count agree", () => {
    const tickets = Array.from({ length: 201 }, (_, index) => ({ ...ticket, ticket: index + 1 }));
    expect(
      readRows({ ...rows, tickets: tickets.slice(0, 200), tickets_total: 200, urgent_count: 200 })
        .tickets,
    ).toHaveLength(200);
    expect(() => readRows({ ...rows, tickets, tickets_total: 201, urgent_count: 201 })).toThrow();
  });
});
