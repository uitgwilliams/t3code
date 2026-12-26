import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { OrchestrationV2ThreadLaunchError } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "../state/runtime.ts";
import type { M } from "gt-i18n";
import { thrownErrorMessage } from "./translatable.ts";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "deleted"
  );
}

export function wasBootstrapThreadNotCreated(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "not-created"
  );
}

export function wasLaunchThreadIdTaken(error: unknown): boolean {
  return isOrchestrationV2ThreadLaunchError(error) && error.threadIdTaken === true;
}

const ownerRefusal =
  /^Refused: the (question card|approval request) in thread ([\s\S]+) is still open\. (Only the user, or the thread's direct parent when it is a delegated child, can answer it\.|Only the user can approve or decline it\.) Do not retry\.$/;

export function pendingRequestResponseError(
  result: AtomCommandResult<unknown, unknown> | undefined,
  threadId: string,
  resolve?: M,
  fallback = "Couldn't submit the response. Try again.",
): string | null {
  if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const message = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
  const refusal = message?.match(ownerRefusal);
  if (refusal) {
    const [, kind, label, reason] = refusal;
    if (
      (label === threadId || (label?.startsWith('"') && label.endsWith(`" (${threadId})`))) &&
      (kind === "question card") === reason?.startsWith("Only the user,")
    ) {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Catalog update is tracked separately.
      return "This device can't answer this request. Open this thread on another device where you're signed in and answer it there.";
    }
  }
  return message?.trim() ? message : fallback;
}
