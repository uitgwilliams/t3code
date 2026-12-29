import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  isFoldableAgentRun,
  MAX_FOLDED_MESSAGES,
  queuedRunsInDeliveryOrder,
  selectFoldableQueuedRuns,
} from "./QueuedRunOrder.ts";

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

describe("foldable plain agent run eligibility and selection", () => {
  const modelA = { instanceId: "codex", model: "gpt-5.4" };
  const modelB = { instanceId: "codex", model: "gpt-5.5" };
  const baseMessage = {
    id: "message:agent",
    role: "user",
    createdBy: "agent",
    creationSource: "mcp",
    text: "Check the PR status for $50",
    attachments: [],
  };

  it("accepts plain MCP agent messages including explicitQueue, attachments, and money amounts", () => {
    expect(isFoldableAgentRun({} as never, baseMessage as never)).toBe(true);
    expect(
      isFoldableAgentRun(
        { explicitQueue: true } as never,
        { ...baseMessage, attachments: [{ id: "att:1" }], text: "Budget is $10k" } as never,
      ),
    ).toBe(true);
  });

  it.each([
    ["missing message", {}, undefined],
    ["assistant role", {}, { ...baseMessage, role: "assistant" }],
    ["user createdBy", {}, { ...baseMessage, createdBy: "user" }],
    ["system createdBy", {}, { ...baseMessage, createdBy: "system" }],
    ["provider source", {}, { ...baseMessage, creationSource: "provider" }],
    ["server source", {}, { ...baseMessage, creationSource: "server" }],
    ["web source", {}, { ...baseMessage, creationSource: "web" }],
    ["delegatedCompletion", {}, { ...baseMessage, delegatedCompletion }],
    ["notification", {}, { ...baseMessage, notification }],
    ["scheduledTaskId", {}, { ...baseMessage, scheduledTaskId: "task:1" }],
    ["guest context", {}, { ...baseMessage, context: { guest: { shareId: "s:1" } } }],
    ["idleCompaction", {}, { ...baseMessage, idleCompaction: "beforeCacheExpires" }],
    ["askingProviderThreadId", {}, { ...baseMessage, askingProviderThreadId: "pt:1" }],
    ["workflowScript", {}, { ...baseMessage, workflowScript: true }],
    ["preserveThreadModelSelection", {}, { ...baseMessage, preserveThreadModelSelection: true }],
    ["question-card answer", {}, { ...baseMessage, id: "async-answer:req:1" }],
    ["slash command", {}, { ...baseMessage, text: "/review" }],
    ["leading path with file", {}, { ...baseMessage, text: "/tmp/a", attachments: [{ id: "a" }] }],
    ["goal command", {}, { ...baseMessage, text: "/goal finish tests" }],
    ["leading skill mention", {}, { ...baseMessage, text: "$deploy now" }],
    ["mid-body skill mention", {}, { ...baseMessage, text: "please run $deploy now" }],
    ["held run", { queueHeld: true }, baseMessage],
    ["freshContext", { freshContext: true }, baseMessage],
    ["outputSchema", { outputSchema: { type: "object" } }, baseMessage],
    ["answersRuntimeRequestId", { answersRuntimeRequestId: "req:1" }, baseMessage],
    ["delegatedTaskId", { delegatedTaskId: "node:task:1" }, baseMessage],
    ["steerWhenReadyRunId", { steerWhenReadyRunId: "run:1" }, baseMessage],
    ["restartContinuationOfRunId", { restartContinuationOfRunId: "run:1" }, baseMessage],
    ["manualContinuationOfRunId", { manualContinuationOfRunId: "run:1" }, baseMessage],
    ["usageLimitContinuationOfRunId", { usageLimitContinuationOfRunId: "run:1" }, baseMessage],
    ["sourcePlanRef", { sourcePlanRef: { threadId: "t:1", planId: "p:1" } }, baseMessage],
  ])("excludes %s", (_, runPatch, message) => {
    expect(isFoldableAgentRun(runPatch as never, message as never)).toBe(false);
  });

  const entry = (
    id: string,
    ordinal: number,
    run: Record<string, unknown> = {},
    msg: Record<string, unknown> = {},
  ) => ({
    run: {
      id,
      userMessageId: `msg:${id}`,
      ordinal,
      queuePosition: ordinal,
      status: "queued",
      requestedAt: at(`10:00:${String(ordinal).padStart(2, "0")}`),
      modelSelection: modelA,
      ...run,
    },
    message: { ...baseMessage, id: `msg:${id}`, text: `work ${id}`, ...msg },
  });

  const pick = (entries: ReadonlyArray<ReturnType<typeof entry>>, extra = {}) =>
    selectFoldableQueuedRuns({
      projection: {
        runs: entries.map((e) => e.run),
        messages: entries.map((e) => e.message),
      } as never,
      hostRun: entries[0]!.run as never,
      hostModelSelection: entries[0]!.run.modelSelection as never,
      modelSelectionOf: (run) => run.modelSelection,
      ...extra,
    }).map((run) => run.id);

  const file = (i: number) => ({
    type: "file",
    id: `f:${i}`,
    name: `f${i}.txt`,
    mimeType: "text/plain",
    sizeBytes: 1,
  });
  const img = (id: string, sizeBytes: number) => ({
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes,
  });
  const [a1, a2, a3] = [entry("a1", 1), entry("a2", 2), entry("a3", 3)];

  it("joins contiguous eligible runs and enforces batch count cap", () => {
    expect(pick([a1, a2, a3])).toEqual(["a2", "a3"]);
    const burst = Array.from({ length: MAX_FOLDED_MESSAGES + 2 }, (_, i) => entry(`b${i}`, i + 1));
    expect(pick(burst)).toHaveLength(MAX_FOLDED_MESSAGES - 1);
  });

  const manyFiles = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, i) =>
    file(i),
  );
  const nearMaxImg = img("i1", PROVIDER_SEND_TURN_MAX_IMAGE_BYTES * 8 - 10);

  it.each([
    ["person", [a1, entry("p", 2, {}, { createdBy: "user", creationSource: "web" }), a3], {}],
    ["completion", [a1, entry("c", 2, {}, { delegatedCompletion }), a3], {}],
    ["notification", [a1, entry("n", 2, {}, { notification }), a3], {}],
    ["different model", [a1, entry("m", 2, { modelSelection: modelB }), a3], {}],
    ["held run on thread", [a1, a2, entry("h", 3, { queueHeld: true })], {}],
    ["non-head host without explicitSelection", [a1, a2], { hostRun: a2.run }],
    [
      "char cap",
      [
        entry("s1", 1, {}, { text: "x".repeat(40) }),
        entry("big", 2, {}, { text: "y".repeat(200) }),
        a3,
      ],
      { maxInputChars: 220 },
    ],
    [
      "attachment count cap",
      [
        entry("f1", 1, {}, { attachments: manyFiles }),
        entry("f2", 2, {}, { attachments: [file(100), file(101)] }),
        a3,
      ],
      {},
    ],
    [
      "image bytes cap",
      [
        entry("i1", 1, {}, { attachments: [nearMaxImg] }),
        entry("i2", 2, {}, { attachments: [img("i2", 20)] }),
        a3,
      ],
      {},
    ],
  ])("stops without skipping at %s", (_, entries, extra) => {
    expect(pick(entries, extra)).toEqual([]);
  });
});
