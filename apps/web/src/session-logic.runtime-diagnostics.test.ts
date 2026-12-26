import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { providerErrorPresentation } from "@t3tools/client-runtime/work-log/presentation";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  workEntryDisplayIndicatesToolFailure,
} from "./session-logic";
import {
  deriveMessagesTimelineRows,
  workEntryDisplayLabel,
} from "./components/chat/MessagesTimeline.logic";

const retainedMessage =
  "2026-03-14T16:11:12.550224Z ERROR codex_core::codex: failed to load skill /home/sebherrerabe/repos/devsuite/.agent/skills/monorepo-scaffolding/SKILL.md: invalid YAML: mapping va...";
const now = DateTime.makeUnsafe("2026-09-05T00:00:00.000Z");
const baseItem = {
  id: TurnItemId.make("diagnostic"),
  threadId: ThreadId.make("thread-1"),
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed" as const,
  title: "Runtime error",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};

function timelineEntries(item: OrchestrationV2TurnItem) {
  return deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: item.threadId,
        sourceItemId: item.id,
        item,
      },
    ],
    optimisticMessages: [],
  });
}

function workEntry(item: OrchestrationV2TurnItem) {
  const [entry] = timelineEntries(item);
  if (entry?.kind !== "work") throw new Error("Expected a work-log entry");
  return entry.entry;
}

function errorItem(
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "error" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "error" }> {
  return {
    ...baseItem,
    type: "error",
    failure: {
      class: "provider_error",
      message: retainedMessage,
      code: "runtime_error",
      retryable: false,
    },
    ...overrides,
  };
}

describe("runtime diagnostics in the v2 work log", () => {
  it("shows the retained error message in place of a generic row label", () => {
    const entry = workEntry(errorItem());

    expect(entry).toMatchObject({ label: "Runtime error", detail: retainedMessage });
    expect(workEntryDisplayLabel(entry, undefined)).toBe(retainedMessage);
  });

  it("shows a single non-fatal countdown for a rate limit until the retry resolves", () => {
    const message = "exceeded retry limit, last status: 429 Too Many Requests";
    const retry = { attempt: 1, maxAttempts: 5, retryDelayMs: 256_000 };
    const item = errorItem({
      title: "Provider retry",
      status: "running",
      startedAt: DateTime.makeUnsafe("2026-09-04T23:59:00.000Z"),
      retry,
      failure: {
        class: "transport_error",
        message,
        code: "responseStreamDisconnected",
        retryable: true,
      },
    });
    const entry = workEntry(item);
    const updatedAt = DateTime.toEpochMillis(now);
    const rows = deriveMessagesTimelineRows({
      timelineEntries: timelineEntries(item),
      isWorking: true,
      activeTurnStartedAt: entry.createdAt,
      latestRun: {
        runId: baseItem.runId,
        status: "running",
        startedAt: entry.createdAt,
        completedAt: null,
      },
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(
      rows.filter(
        (row) => "groupedEntries" in row && row.groupedEntries.some((work) => work.id === item.id),
      ),
    ).toMatchObject([{ kind: "work", groupedEntries: [{ id: item.id }] }]);
    expect(workEntryDisplayLabel(entry, undefined)).toBe("Rate limited (429): retrying (1/5)");
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
    expect(providerErrorPresentation(item, undefined, undefined, updatedAt)).toEqual({
      label: "Rate limited (429): retrying in 4m 16s (1/5)",
      detail: message,
    });
    expect(providerErrorPresentation(item, undefined, undefined, updatedAt + 61_000).label).toBe(
      "Rate limited (429): retrying in 3m 15s (1/5)",
    );
    expect(providerErrorPresentation(item, undefined, undefined, updatedAt + 256_000).label).toBe(
      "Rate limited (429): retrying (1/5)",
    );

    const recovered = workEntry({ ...item, status: "completed", retry: { ...retry, attempt: 2 } });
    expect(workEntryDisplayLabel(recovered, undefined)).toBe("Provider recovered (2/5 retries)");
    expect(workEntryDisplayIndicatesToolFailure(recovered)).toBe(false);

    const failed = workEntry({
      ...item,
      status: "failed",
      retry: { ...retry, attempt: 5 },
      failure: { ...item.failure, class: "usage_limit", code: "max_retries", retryable: false },
    });
    expect(workEntryDisplayLabel(failed, undefined)).toBe("Usage limit reached after 5/5 retries");
    expect(failed.tone).toBe("error");
    expect(workEntryDisplayIndicatesToolFailure(failed)).toBe(true);
  });

  it("keeps a diagnostic separate from adjacent tool summaries", () => {
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          ...baseItem,
          type: "command_execution" as const,
          id: TurnItemId.make("command-before"),
          input: "git status",
          output: "clean",
          exitCode: 0,
        },
        errorItem(),
        {
          ...baseItem,
          type: "command_execution" as const,
          id: TurnItemId.make("command-after"),
          input: "git diff",
          output: "",
          exitCode: 0,
        },
      ].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: item.threadId,
        sourceItemId: item.id,
        item,
      })),
      optimisticMessages: [],
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: true,
      activeTurnStartedAt: DateTime.formatIso(now),
      latestRun: {
        runId: baseItem.runId,
        status: "running",
        startedAt: DateTime.formatIso(now),
        completedAt: null,
      },
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const diagnostic = rows.find((row) => row.id === baseItem.id);

    expect(diagnostic?.kind).toBe("work");
    if (diagnostic?.kind !== "work") throw new Error("Expected a diagnostic row");
    expect(diagnostic.isExpandedToolGroup).toBe(false);
    expect(diagnostic.groupedEntries).toHaveLength(1);
    expect(workEntryDisplayLabel(diagnostic.groupedEntries[0]!, undefined)).toBe(retainedMessage);
  });
});
