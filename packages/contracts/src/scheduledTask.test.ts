import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskModelRoute,
  ScheduledTaskUpsertInput,
} from "./scheduledTask.ts";
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

it.each([
  "literal",
  " ",
  "\t\n",
  "{{body.bad",
  "{{unknown.field}}",
  "{{body.issue..id}}",
  "{{body.issue. .id}}",
  "{{query.foo.}}",
  "{{query. }}",
])("rejects invalid dedupe template %s", (replayKey) => {
  expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
  expect(() =>
    decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
  ).toThrow();
});
it("accepts dedupe templates whose key names contain spaces", () => {
  const dedupe = {
    replayKey: "{{query.pull request}}",
    coalesceKey: "pr-{{ body.pull request.id }}",
  };
  expect(decodeUpsertSchedule({ type: "webhook", dedupe })).toEqual({ type: "webhook", dedupe });
});
describe("webhook filters", () => {
  const accepts = (filters: unknown) => {
    try {
      decodeUpsertSchedule({ type: "webhook", filters });
      return true;
    } catch {
      return false;
    }
  };

  it("rejects empty or unknown paths, unknown ops, and values that do not fit the op", () => {
    expect(accepts([{ path: "", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "  ", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "request", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "header.x-github-event", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: "opened" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: [] }])).toBe(false);
    for (const value of ["", " opened", "opened ", "a,b"]) {
      expect(accepts([{ path: "body.action", op: "in", value: [value] }])).toBe(false);
    }
    expect(accepts([{ path: "body.label.name", op: "in", value: ["needs review"] }])).toBe(true);
    expect(accepts([{ path: "body.action", op: "equals" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "matches", value: "^opened$" }])).toBe(false);
  });
});

describe("ScheduledTaskModelRoute", () => {
  const decodeRoute = Schema.decodeUnknownSync(ScheduledTaskModelRoute);
  const decodeUpsert = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);

  it("trims role and optional class, rejects blanks, and allows null to clear on upsert", () => {
    expect(decodeRoute({ role: "  worker  ", class: " hard " })).toEqual({
      role: "worker",
      class: "hard",
    });
    expect(decodeRoute({ role: "pm" })).toEqual({ role: "pm" });
    expect(() => decodeRoute({ role: "  " })).toThrow();
    expect(() => decodeRoute({ role: "pm", class: " " })).toThrow();

    const base = {
      title: "Check",
      prompt: "Run check",
      enabled: true,
      schedule: { type: "interval", everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS },
      projectId: "project:1",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
      runtimeMode: "full-access",
      interactionMode: "default",
    };
    expect(decodeUpsert(base).modelRoute).toBeUndefined();
    expect(decodeUpsert({ ...base, modelRoute: null }).modelRoute).toBeNull();
    expect(decodeUpsert({ ...base, modelRoute: { role: " worker " } }).modelRoute).toEqual({
      role: "worker",
    });
  });
});

describe("WebhookFilterPath", () => {
  it.each(["body", "headers.x-event", "body.items[].name", "body.[].id"])(
    "accepts valid filter path %s",
    (path) => {
      expect(decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] })).toEqual({
        type: "webhook",
        filters: [{ path, op: "exists" }],
      });
    },
  );

  it.each(["body.", "body..action", "body.action.", "query.", "body.a. .b", "unknown.action"])(
    "rejects invalid filter path %s on save",
    (path) => {
      expect(() =>
        decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] }),
      ).toThrow();
    },
  );

  it.each(["body..action", "body.action."])("keeps legacy filter path %s readable", (path) => {
    expect(
      decodeSchedule({ type: "webhook", signature: null, filters: [{ path, op: "exists" }] }),
    ).toEqual({
      type: "webhook",
      signature: null,
      filters: [{ path, op: "exists" }],
    });
  });
});
