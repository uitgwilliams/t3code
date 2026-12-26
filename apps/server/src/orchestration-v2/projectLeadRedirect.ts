import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";

export function redirectMessageId(
  source: { readonly threadId: ThreadId; readonly messageId: MessageId },
  kind: "notice" | "delivery",
): MessageId {
  return MessageId.make(
    `project-lead-redirect:${kind}:${JSON.stringify([source.threadId, source.messageId])}`,
  );
}
