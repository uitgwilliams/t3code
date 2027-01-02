import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2HeldMessages,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { OrchestratorV2 } from "./Orchestrator.ts";
import { isRefusedPromptNotice } from "./refusedPrompt.ts";

type HeldRow = OrchestrationV2HeldMessages[number];

function messageKind(message: OrchestrationV2ConversationMessage | undefined): HeldRow["kind"] {
  if (message?.role !== "user") return "unknown";
  if (message.scheduledTaskId !== undefined) {
    // ScheduledTaskService.occurrenceIdentity puts the webhook trigger in the stored message ID.
    return message.id.startsWith(`scheduled-task-message:${message.scheduledTaskId}:webhook:`)
      ? "webhook"
      : "scheduled";
  }
  if (message.delegatedCompletion !== undefined) return "completion";
  if (message.notification !== undefined) return "notification";
  const evidence = message.authenticatedEvidence;
  if (
    message.createdBy === "agent" ||
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined ||
    (evidence?.status === "unverified" && evidence.reason === "agent-origin")
  )
    return "agent";
  const client = message.creationSource === "web" || message.creationSource === "mobile";
  if (message.createdBy === "user" && (client || evidence?.status === "verified")) return "typed";
  return "unknown";
}

export const makeList = (
  orchestrator: Pick<OrchestratorV2["Service"], "getThreadRecords" | "getMessagesById">,
) =>
  Effect.fn("HeldMessages.list")(function* (threadId: ThreadId) {
    const { thread, turnItems } = yield* orchestrator.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["system_notice"],
    });
    if (thread.deletedAt !== null) return null;
    const notices = turnItems
      .filter((item) => item.type === "system_notice")
      .filter((item) => item.nativeItemRef?.driver === "claudeAgent" && isRefusedPromptNotice(item))
      .sort((left, right) => DateTime.Order(left.updatedAt, right.updatedAt));
    const messages = yield* orchestrator.getMessagesById(
      threadId,
      notices.flatMap((item) =>
        item.refusedMessageId === undefined ? [] : [item.refusedMessageId],
      ),
    );
    const rows = new Map<string, HeldRow>();
    for (const notice of notices) {
      const messageId = notice.refusedMessageId ?? null;
      const message = messageId === null ? undefined : messages.get(messageId);
      const key = messageId === null ? `notice:${notice.id}` : `message:${messageId}`;
      rows.set(key, {
        messageId,
        runId: notice.runId,
        kind: messageKind(message),
        state: messageId === null ? "unidentified" : "held",
        refusedAt: DateTime.formatIso(notice.updatedAt),
        count: (rows.get(key)?.count ?? 0) + 1,
        ...(message?.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
      });
    }
    return [...rows.values()];
  });
