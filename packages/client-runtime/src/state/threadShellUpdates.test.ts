import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { markUnread } from "./threadShellUpdates.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";

it.each([true, false])("marks a completion unread immediately (quiet=%s)", (latestRunQuiet) => {
  const completedAt = DateTime.makeUnsafe("2026-06-20T10:00:00.000Z");
  const visitedAt = DateTime.add(completedAt, { minutes: 1 });
  const environmentId = EnvironmentId.make("local");
  const thread = {
    ...v2ThreadShell,
    status: "completed" as const,
    lastVisitedAt: visitedAt,
    latestRunId: RunId.make("completed"),
    latestRunCompletedAt: completedAt,
    latestRunQuiet,
  };
  expect(hasUnseenCompletion(presentThreadShell(environmentId, thread))).toBe(false);

  const updated = markUnread(thread, visitedAt, false);
  expect(hasUnseenCompletion(presentThreadShell(environmentId, updated))).toBe(true);
  expect(updated.attentionCompletionAt).toBe(
    latestRunQuiet ? DateTime.formatIso(completedAt) : undefined,
  );
});
