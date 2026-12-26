import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";

import "../../platform/intlPolyfills.ts";
import { applyLanguage, m } from "../../i18n/messages.ts";
import {
  DEFAULT_SCHEDULE,
  modelRouteErrorLabel,
  scheduledTaskRunNotices,
  scheduleDraftForTask,
  scheduleFromDraft,
} from "./scheduledTaskForm.ts";

describe("scheduleDraftForTask", () => {
  it("opens legacy sub-minute schedules at the writable minimum", () => {
    const draft = scheduleDraftForTask({ schedule: { type: "interval", everyMs: 30_000 } });
    expect(draft.intervalMinutes).toBe("1");
    expect(scheduleFromDraft(draft)).toEqual({ type: "interval", everyMs: 60_000 });
  });

  it("sends dedupe settings only when edited and rejects invalid windows", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 3600,
    };
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, dedupe } });
    expect(scheduleFromDraft(draft)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: null,
    });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: " \n ",
        coalesceKey: " \t ",
        coalesceWindowSeconds: "",
      }),
    ).toStrictEqual({ type: "webhook", signature: null, maxDeliveryAgeMinutes: null, dedupe: {} });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: `  ${dedupe.replayKey}  `,
        coalesceKey: `\t${dedupe.coalesceKey}\n`,
        coalesceWindowSeconds: "240",
      }),
    ).toMatchObject({ dedupe: { ...dedupe, coalesceWindowSeconds: 240 } });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toMatchObject({ dedupe: {} });
    for (const coalesceWindowSeconds of ["9", "3601", "1.5", "abc"]) {
      expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds })).toBeNull();
    }
  });

  it("keeps a webhook signature on save without sending a secret", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex" as const,
      prefix: "sha256=",
    };
    const saved = scheduleFromDraft(
      scheduleDraftForTask({ schedule: { type: "webhook", signature } }),
    );
    expect(saved).toEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null });
    expect(saved?.type === "webhook" && saved.signature && "secret" in saved.signature).toBe(false);
  });

  it("round-trips webhook filters and refuses an invalid one", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.label.name", op: "in", value: ["needs review", "agent:fix"] },
    ] as const;
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, filters } });
    // Untouched rows are left out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(1) })).toMatchObject({
      filters: filters.slice(1),
    });
    expect(
      scheduleFromDraft({ ...draft, filters: [{ id: "f1", path: "", op: "exists", value: "" }] }),
    ).toBeNull();
  });

  it("keeps untouched legacy filter paths when editing other fields, but rejects submitting them", () => {
    const draft = scheduleDraftForTask({
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action.", op: "exists" }],
      },
    });
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft(draft, true)).toBeNull();
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [...draft.filters, { id: "f2", path: "body.repo", op: "exists", value: "" }],
      }),
    ).toBeNull();
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it.each([
    ["1.5", 90_000],
    ["2,5", 150_000],
    [" 2,5 ", 150_000],
    [String(60_001 / 60_000), 60_001],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["0,5", "2,5,0", "Infinity", "150119987580", ""])(
    "rejects invalid interval minutes: %s",
    (intervalMinutes) => {
      expect(
        scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
      ).toBeNull();
    },
  );
});

it("rejects dedupe keys without valid request placeholders", () => {
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", replayKey: "literal" }),
  ).toBeNull();
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", coalesceKey: "{{body.bad" }),
  ).toBeNull();
});

describe("modelRouteErrorLabel", () => {
  it("maps strict model-route hold reason codes to translated labels and keeps other errors", async () => {
    try {
      await applyLanguage("en", []);
      expect(modelRouteErrorLabel("coordinator_hold", m)).toBe("Waiting for coordinator");
      expect(modelRouteErrorLabel("resolver_unconfigured", m)).toBe("Model router not configured");
      expect(modelRouteErrorLabel("resolver_failed", m)).toBe("Model router failed");
      expect(modelRouteErrorLabel("resolver_timeout", m)).toBe("Model router timed out");
      expect(modelRouteErrorLabel("resolver_invalid_output", m)).toBe(
        "Invalid model router output",
      );
      expect(modelRouteErrorLabel("target_unverifiable", m)).toBe("Target model unavailable");
      expect(modelRouteErrorLabel("Thread was deleted.", m)).toBe("Thread was deleted.");

      await applyLanguage("de", []);
      expect(modelRouteErrorLabel("resolver_timeout", m)).toBe(
        "Zeitüberschreitung beim Modell-Router",
      );
    } finally {
      await applyLanguage("en", []);
    }
  });
});

function makeScheduledTask(overrides: Partial<ScheduledTask>): ScheduledTask {
  return {
    id: ScheduledTaskId.make("task-1"),
    title: "Strict task",
    prompt: "Check status",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project-1"),
    threadId: null,
    threadMode: "new_thread",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    sendMode: "auto",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "mobile",
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    nextRunAt: "2026-09-17T00:01:00.000Z",
    lastRunAt: "2026-09-17T00:00:00.000Z",
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    ...overrides,
  };
}

describe("scheduledTaskRunNotices", () => {
  it("formats held tasks from lastRunStatus and modelRouteError even when lastRunError is null", async () => {
    const heldWithReason = makeScheduledTask({
      lastRunStatus: "held",
      lastRunError: null,
      modelRouteError: "coordinator_hold",
    });
    const heldTimedOut = makeScheduledTask({
      lastRunStatus: "held",
      lastRunError: null,
      modelRouteError: "resolver_timeout",
    });
    const heldWithoutReason = makeScheduledTask({
      lastRunStatus: "held",
      lastRunError: null,
      modelRouteError: null,
    });
    const failed = makeScheduledTask({
      lastRunStatus: "failed",
      lastRunError: "Thread was deleted.",
      modelRouteError: null,
    });
    const succeeded = makeScheduledTask({
      lastRunStatus: "succeeded",
      lastRunError: null,
      modelRouteError: null,
    });

    try {
      await applyLanguage("en", []);
      expect(scheduledTaskRunNotices(heldWithReason, m)).toEqual([
        { tone: "warning", text: "Held: Waiting for coordinator" },
      ]);
      expect(scheduledTaskRunNotices(heldWithoutReason, m)).toEqual([
        { tone: "warning", text: "Held" },
      ]);
      expect(scheduledTaskRunNotices(failed, m)).toEqual([
        { tone: "danger", text: "Last run failed: Thread was deleted." },
      ]);
      expect(scheduledTaskRunNotices(succeeded, m)).toEqual([]);

      await applyLanguage("de", []);
      expect(scheduledTaskRunNotices(heldTimedOut, m)).toEqual([
        { tone: "warning", text: "Zurückgestellt: Zeitüberschreitung beim Modell-Router" },
      ]);
      expect(scheduledTaskRunNotices(heldWithoutReason, m)).toEqual([
        { tone: "warning", text: "Zurückgestellt" },
      ]);
    } finally {
      await applyLanguage("en", []);
    }
  });
});
