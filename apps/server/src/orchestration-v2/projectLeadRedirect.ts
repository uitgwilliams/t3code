import { MessageId, type ThreadId } from "@t3tools/contracts";

export const PROJECT_LEAD_DELIVERY_ID_PREFIX = "project-lead-redirect:delivery:";

export function redirectMessageId(
  source: { readonly threadId: ThreadId; readonly messageId: MessageId },
  kind: "notice" | "delivery",
): MessageId {
  const prefix =
    kind === "delivery" ? PROJECT_LEAD_DELIVERY_ID_PREFIX : "project-lead-redirect:notice:";
  return MessageId.make(prefix + JSON.stringify([source.threadId, source.messageId]));
}
