import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { CommandId, OrchestrationV2ThreadLaunchError, ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { pendingRequestResponseError, wasLaunchThreadIdTaken } from "./orchestration.ts";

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
  const question = `Refused: the question card in thread "Waiting" (${threadId}) is still open. Only the user, or the thread's direct parent when it is a delegated child, can answer it. Do not retry.`;
  const approval = `Refused: the approval request in thread ${threadId} is still open. Only the user can approve or decline it. Do not retry.`;
  const guidance =
    "This device can't answer this request. Open this thread on another device where you're signed in and answer it there.";
  const failure = (message: string) => AsyncResult.failure(Cause.fail(new Error(message)));

  it.each([question, approval])("explains the owner refusal for this thread", (message) => {
    expect(pendingRequestResponseError(failure(message), threadId)).toBe(guidance);
    expect(pendingRequestResponseError(failure(message), "other-thread")).toBe(message);
  });

  it("preserves other failures and supplies copy for an empty failure", () => {
    expect(pendingRequestResponseError(failure(question + " More detail."), threadId)).toBe(
      question + " More detail.",
    );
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
