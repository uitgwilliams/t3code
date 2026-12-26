import { expect, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { orchestratorMcpQuestionBlocksSend } from "@t3tools/contracts/orchestratorMcp";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import { ThreadToolkit } from "./tools.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it("preserves optional consume-schedule fields through the MCP and WebSocket input schemas", () => {
  const rpc = WsRpcGroup.requests.get(WS_METHODS.scheduledTasksRunNow);
  if (rpc === undefined) throw new Error("The run-now RPC is not registered.");
  const expectedNextRunAt = "2026-11-01T08:00:00.000Z";
  const options = { consumeSchedule: true, expectedNextRunAt };
  const toolInput = { environmentId: "local", taskId: "task:test" };
  const rpcInput = { id: toolInput.taskId };
  const decodeMcp = Schema.decodeUnknownSync(
    ThreadToolkit.tools.run_scheduled_task_now.parametersSchema,
  );
  const decodeRpc = Schema.decodeUnknownSync(rpc.payloadSchema);
  expect(decodeMcp(toolInput)).toEqual(toolInput);
  expect(decodeMcp({ ...toolInput, ...options })).toEqual({ ...toolInput, ...options });
  expect(decodeRpc(rpcInput)).toEqual(rpcInput);
  expect(decodeRpc({ ...rpcInput, ...options })).toEqual({ ...rpcInput, ...options });
});

it("A15: question-blocking guidance and t3_pending_request description restrict answering to direct delegated children", () => {
  const blocked = orchestratorMcpQuestionBlocksSend("thread-1", ["req-1"]);
  expect(blocked).toMatch(/local direct delegated child/i);
  expect(blocked).toMatch(/ask the user/i);
  expect(blocked).not.toMatch(/Answer it with action respond only when the answer follows/i);

  const linked = orchestratorMcpQuestionBlocksSend("thread-1", ["req-1"], true);
  expect(linked).toContain("Ask the user to answer it in G3 Code.");
  expect(linked).not.toContain("action respond");

  const description = ThreadToolkit.tools.t3_pending_request.description ?? "";
  expect(description).toMatch(/direct delegated child/i);
  expect(description).toContain(
    "Linked children must have a recognized delegated launch. Otherwise ask the user to answer.",
  );
});
