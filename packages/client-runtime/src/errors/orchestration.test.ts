import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadLaunchError } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { wasLaunchThreadIdTaken, pendingRequestResponseError } from "./orchestration.ts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { orchestratorMcpQuestionAnswerRefused } from "@t3tools/contracts/orchestratorMcp";

const launchError = (fields: { readonly threadIdTaken?: true } = {}) =>
  new OrchestrationV2ThreadLaunchError({
    commandId: CommandId.make("command-1"),
    projectId: ProjectId.make("project-1"),
    message: "Failed to launch thread",
    ...fields,
  });

describe("wasLaunchThreadIdTaken", () => {
  it("recognizes a launch refused because its thread id is taken, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);
    const decode = (error: OrchestrationV2ThreadLaunchError) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));

    expect(wasLaunchThreadIdTaken(decode(launchError({ threadIdTaken: true })))).toBe(true);
    expect(wasLaunchThreadIdTaken(decode(launchError()))).toBe(false);
    expect(wasLaunchThreadIdTaken(new Error("Failed to launch thread"))).toBe(false);
  });
});

describe("pending request response errors", () => {
  const threadId = "thread:owner";
  const question = orchestratorMcpQuestionAnswerRefused({ id: threadId, title: "Waiting" });
  const multilineQuestion = orchestratorMcpQuestionAnswerRefused({
    id: threadId,
    title: "Waiting\nfor your answer",
  });
  // The server constructs this message inline in Orchestrator.ts.
  const approval = `Refused: the approval request in thread ${threadId} is still open. Only the user can approve or decline it. Do not retry.`;
  const guidance =
    "This device can't answer this request. Open this thread on another device where you're signed in and answer it there.";
  const failure = (message: string) => AsyncResult.failure(Cause.fail(new Error(message)));

  it.each([question, multilineQuestion, approval])(
    "explains the owner refusal for this thread",
    (message) => {
      expect(pendingRequestResponseError(failure(message), threadId)).toBe(guidance);
      expect(pendingRequestResponseError(failure(message), "other-thread")).toBe(message);
    },
  );

  it("preserves other failures and supplies copy for an empty failure", () => {
    expect(pendingRequestResponseError(failure(question + " More detail."), threadId)).toBe(
      question + " More detail.",
    );
    const mismatched = question.replace("the question card", "the approval request");
    expect(pendingRequestResponseError(failure(mismatched), threadId)).toBe(mismatched);
    expect(pendingRequestResponseError(failure(" "), threadId)).toBe(
      "Couldn't submit the response. Try again.",
    );
  });

  it("has nothing to display when the command did not run, succeeded or was interrupted", () => {
    expect(pendingRequestResponseError(undefined, threadId)).toBeNull();
    expect(pendingRequestResponseError(AsyncResult.success(undefined), threadId)).toBeNull();
    expect(
      pendingRequestResponseError(AsyncResult.failure(Cause.interrupt()), threadId),
    ).toBeNull();
  });
});
