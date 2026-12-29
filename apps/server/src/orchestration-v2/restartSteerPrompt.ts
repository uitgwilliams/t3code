import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly run: Pick<OrchestrationV2Run, "id" | "rootNodeId" | "userMessageId">;
    readonly resumeSource?: Pick<OrchestrationV2Run, "id" | "rootNodeId" | "userMessageId">;
    readonly currentRunTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly opensThread: boolean;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const plainPrompt =
      !isSlashCommandMessage(providerMessage) && !isProviderCommand(providerMessage);
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      plainPrompt &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [withMessageReferences(item, input.session, false)]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const sourceRun = input.resumeSource ?? input.run;
    const sourceItems =
      attempt.reason === "initial" && plainPrompt && sourceRun.rootNodeId !== null
        ? input.resumeSource === undefined
          ? input.currentRunTurnItems
          : (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
              turnItemTypes: ["user_message"],
              turnItemRunIds: [sourceRun.id],
            })).turnItems
        : [];
    const joinedMessages = sourceItems
      .filter(
        (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
          item.type === "user_message" &&
          item.runId === sourceRun.id &&
          item.nodeId === sourceRun.rootNodeId &&
          item.inputIntent === "queued_turn" &&
          item.messageId !== providerMessage.id &&
          !item.textOmitted,
      )
      .toSorted((a, b) => a.ordinal - b.ordinal);
    const referencedTexts = new Map<MessageId, string>();
    const promptMessage = withMessageReferences(providerMessage, input.session, input.opensThread);
    if (promptMessage.text !== providerMessage.text) {
      referencedTexts.set(providerMessage.id, promptMessage.text);
    }
    const referencedJoined = joinedMessages.map((item) => {
      const referenced = withMessageReferences(item, input.session, false);
      if (referenced.text !== item.text) {
        referencedTexts.set(item.messageId, referenced.text);
      }
      return referenced;
    });
    const promptMessages = [...carriedSteers, promptMessage, ...referencedJoined];
    const promptText = promptMessages
      .map((part, index) => {
        const text = withMessageSenderNote(
          part,
          projectComposerContextForProvider({
            text: part.text,
            records: part.context?.records ?? [],
          }),
        );
        return part.createdBy === "user" && promptMessages[index - 1]?.createdBy === "agent"
          ? `User message:\n${text}`
          : text;
      })
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
      referencedTexts,
    };
  },
);
