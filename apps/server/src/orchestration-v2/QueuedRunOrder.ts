import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  parseGoalCommand,
  type AuthenticatedInputContext,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";

import { isQuestionCardAnswerMessage } from "./UserInputProvenance.ts";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

/** Queue priority only. These fields do not prove authorship or authorize an action. */
export function isPersonTypedMessage(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "role"
        | "createdBy"
        | "scheduledTaskId"
        | "context"
        | "notification"
        | "delegatedCompletion"
      >
    | undefined,
  evidence: AuthenticatedInputContext | undefined,
): boolean {
  return (
    message?.role === "user" &&
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined &&
    queueLane(message) === "message" &&
    !(evidence?.status === "unverified" && evidence.reason === "agent-origin")
  );
}

/** Whether a run carries a plain agent message eligible to host or join a folded turn. */
export function isFoldableAgentRun(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
  options?: { readonly ignoreHeld?: boolean },
): boolean {
  return (
    message !== undefined &&
    message.role === "user" &&
    message.createdBy === "agent" &&
    message.creationSource !== "provider" &&
    queueLane(message) === "message" &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined &&
    message.idleCompaction === undefined &&
    message.askingProviderThreadId === undefined &&
    message.workflowScript !== true &&
    !isQuestionCardAnswerMessage(message) &&
    !isSlashCommand(message) &&
    parseGoalCommand(message) === null &&
    (options?.ignoreHeld === true || run.queueHeld !== true) &&
    run.freshContext !== true &&
    run.outputSchema === undefined &&
    run.answersRuntimeRequestId === undefined &&
    run.delegatedTaskId === undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.manualContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    run.sourcePlanRef === undefined
  );
}

function queueLane(
  message:
    | Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">
    | undefined,
): (typeof LANES)[number] {
  if (message?.delegatedCompletion !== undefined) return "completion";
  return message?.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const messageById = new Map<MessageId, OrchestrationV2ConversationMessage>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) messageById.set(message.id, message);
  }
  queued.sort(
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  );
  const laneOf = (run: OrchestrationV2Run) => queueLane(messageById.get(run.userMessageId));
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.map((lane) => ({
    kind: lane,
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // A typed message can lead across lanes only when it is already first in its own lane.
  // Otherwise the lane heads interleave by request time.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (run === undefined) continue;
      if (lane.kind === "message") {
        const message = messageById.get(run.userMessageId);
        if (isPersonTypedMessage(message, message?.authenticatedEvidence)) {
          next = { lane, run };
          break;
        }
      }
      if (
        next === undefined ||
        DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt)
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) return ordered;
    ordered.push(next.run);
    next.lane.index += 1;
  }
}
