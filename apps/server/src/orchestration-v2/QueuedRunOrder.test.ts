import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { isFoldableAgentRun, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    { name: "missing evidence", priority: true },
    { name: "unknown origin", reason: "session-provenance-missing", priority: true },
    { name: "agent origin", reason: "agent-origin", priority: false },
  ])("ranks the message lane head with $name", ({ reason, priority }) => {
    const projection = {
      messages: [
        { id: "completion", delegatedCompletion },
        { id: "wake", notification },
        {
          id: "typed",
          createdBy: "user",
          role: "user",
          ...(reason === undefined
            ? {}
            : { authenticatedEvidence: { status: "unverified", reason } }),
        },
        { id: "agent", createdBy: "agent", role: "user" },
      ],
      runs: [
        { id: "completion", position: 1, time: "10:00:00" },
        { id: "wake", position: 1, time: "10:01:00" },
        { id: "typed", position: 2, time: "10:02:00" },
        { id: "agent", position: 1, time: "10:00:30" },
      ].map(({ id, position, time }, index) => ({
        id,
        userMessageId: id,
        queuePosition: position,
        ordinal: index + 1,
        status: "queued",
        requestedAt: at(time),
      })),
    } as never;
    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "completion",
      "agent",
      ...(priority ? ["typed", "wake"] : ["wake", "typed"]),
    ]);
  });

  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it("keeps manual queue order for queued messages when history holds automatic ones", () => {
    const projection = {
      messages: [
        { id: "message:delivered-wake", notification },
        { id: "message:first" },
        { id: "message:moved" },
      ],
      runs: [
        {
          id: "run:delivered-wake",
          ordinal: 1,
          requestedAt: at("09:00:00"),
          status: "completed",
          userMessageId: "message:delivered-wake",
        },
        {
          id: "run:first",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:first",
        },
        {
          id: "run:moved",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:moved",
      "run:first",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });
});

describe("foldable plain agent run eligibility", () => {
  const baseRun = {};
  const baseMessage = {
    id: "message:agent",
    role: "user",
    createdBy: "agent",
    creationSource: "mcp",
    text: "Check the PR status",
    attachments: [],
  };

  it("accepts plain agent messages including explicitQueue, attachments, and ignoreHeld", () => {
    expect(isFoldableAgentRun(baseRun as never, baseMessage as never)).toBe(true);
    expect(
      isFoldableAgentRun(
        { explicitQueue: true, queueHeld: true } as never,
        { ...baseMessage, attachments: [{ id: "att:1" }], text: "/not-slash-with-file" } as never,
        { ignoreHeld: true },
      ),
    ).toBe(true);
  });

  it.each([
    ["missing message", {}, undefined],
    ["assistant role", {}, { ...baseMessage, role: "assistant" }],
    ["user createdBy", {}, { ...baseMessage, createdBy: "user" }],
    ["system createdBy", {}, { ...baseMessage, createdBy: "system" }],
    ["provider source", {}, { ...baseMessage, creationSource: "provider" }],
    ["delegatedCompletion", {}, { ...baseMessage, delegatedCompletion }],
    ["notification", {}, { ...baseMessage, notification }],
    ["scheduledTaskId", {}, { ...baseMessage, scheduledTaskId: "task:1" }],
    ["guest context", {}, { ...baseMessage, context: { guest: { shareId: "s:1" } } }],
    ["idleCompaction", {}, { ...baseMessage, idleCompaction: "beforeCacheExpires" }],
    ["askingProviderThreadId", {}, { ...baseMessage, askingProviderThreadId: "pt:1" }],
    ["workflowScript", {}, { ...baseMessage, workflowScript: true }],
    ["question-card answer id", {}, { ...baseMessage, id: "async-answer:req:1" }],
    ["slash command", {}, { ...baseMessage, text: "/review" }],
    ["goal command", {}, { ...baseMessage, text: "/goal finish tests" }],
    ["held run", { queueHeld: true }, baseMessage],
    ["freshContext", { freshContext: true }, baseMessage],
    ["outputSchema", { outputSchema: { type: "object" } }, baseMessage],
    ["answersRuntimeRequestId", { answersRuntimeRequestId: "req:1" }, baseMessage],
    ["delegatedTaskId", { delegatedTaskId: "node:task:1" }, baseMessage],
    ["restartContinuationOfRunId", { restartContinuationOfRunId: "run:1" }, baseMessage],
    ["manualContinuationOfRunId", { manualContinuationOfRunId: "run:1" }, baseMessage],
    ["usageLimitContinuationOfRunId", { usageLimitContinuationOfRunId: "run:1" }, baseMessage],
    ["sourcePlanRef", { sourcePlanRef: { threadId: "t:1", planId: "p:1" } }, baseMessage],
  ])("excludes %s", (_, runPatch, message) => {
    expect(isFoldableAgentRun({ ...baseRun, ...runPatch } as never, message as never)).toBe(false);
  });
});
