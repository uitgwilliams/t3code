import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2UserInputQuestion,
  type UserInputAnswerSources,
  type UserInputResponder,
} from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";

export interface LinkedAnsweringClient {
  readonly sessionId: string;
  readonly senderThread?:
    | Pick<OrchestrationV2LinkedSender, "environmentId" | "threadId">
    | undefined;
  readonly delegatedChildThreadId?: ThreadId | undefined;
}

export type AnsweringClientContext = UserInputResponder & {
  readonly linked?: LinkedAnsweringClient | undefined;
};

// Transports supply the responder independently of the client command and its receipt fingerprint.
export const AnsweringClient = Context.Reference<AnsweringClientContext | undefined>(
  "t3/orchestration-v2/AnsweringClient",
  { defaultValue: () => undefined },
);

const ASYNC_ANSWER_MESSAGE_PREFIX = "async-answer:";

// Card answers keep agent/mcp authorship while delivery, queue, settle, Stop and recovery
// keep treating them as card answers rather than disposable unattended agent prompts.
export function isQuestionCardAnswerMessage(
  message:
    | {
        readonly id?: string | undefined;
        readonly messageId?: string | undefined;
        readonly scheduledTaskId?: unknown;
        readonly notification?: unknown;
        readonly delegatedCompletion?: unknown;
      }
    | undefined,
): boolean {
  if (message === undefined) return false;
  const id = message.id ?? message.messageId;
  return (
    id !== undefined &&
    id.startsWith(ASYNC_ANSWER_MESSAGE_PREFIX) &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined
  );
}

export function isAgentResponder(
  responder: AnsweringClientContext | undefined,
): responder is AnsweringClientContext & { readonly agentOriginated: true } {
  return responder?.agentOriginated === true;
}

export function storedUserInputResponder(
  responder: AnsweringClientContext | undefined,
): UserInputResponder | undefined {
  if (responder === undefined) return undefined;
  const { linked: _linked, ...stored } = responder;
  return stored;
}

export function canAgentAnswerQuestion(
  responder: AnsweringClientContext,
  thread: Pick<
    OrchestrationV2AppThread,
    "id" | "lineage" | "creationSource" | "delegatedFrom" | "linkOrigin"
  >,
): boolean {
  if (
    (responder.authKind === "agentThread" || responder.authKind === "delegatedChild") &&
    responder.threadId !== undefined
  ) {
    return (
      thread.lineage.relationshipToParent === "subagent" &&
      thread.lineage.parentThreadId === responder.threadId &&
      !isProviderNativeSubagentThread(thread)
    );
  }
  const linked = responder.linked;
  if (linked?.senderThread === undefined || linked.delegatedChildThreadId === undefined)
    return false;
  return (
    linked.delegatedChildThreadId === thread.id &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.delegatedFrom != null &&
    thread.linkOrigin?.sessionId === linked.sessionId &&
    linked.senderThread.environmentId === thread.delegatedFrom.environmentId &&
    linked.senderThread.threadId === thread.delegatedFrom.threadId
  );
}

// The transport sets this from the authenticated session, never from command fields.
export const HumanMessageEnvironment = Context.Reference<EnvironmentId | undefined>(
  "t3/orchestration-v2/HumanMessageEnvironment",
  { defaultValue: () => undefined },
);

export const PrivateWorkspacePreparation = Context.Reference<boolean>(
  "t3/orchestration-v2/PrivateWorkspacePreparation",
  { defaultValue: () => false },
);

export type MessageDispatch = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

export function isHumanTurn(command: MessageDispatch): boolean {
  return (
    command.createdBy === "user" &&
    (command.creationSource === "web" || command.creationSource === "mobile") &&
    command.scheduledTaskId === undefined &&
    command.senderThreadId === undefined &&
    command.linkedSender === undefined &&
    command.guestMessageId === undefined &&
    command.notification === undefined &&
    command.idleCompaction === undefined &&
    command.delegatedCompletion === undefined &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.manualContinuationOfRunId === undefined &&
    command.steerFollowUpOfRunId === undefined
  );
}

// Attachment intake can append paths before provider delivery, after the client chose its answer.
export const UserInputBeforeAttachments = Context.Reference<ProviderUserInputAnswers | undefined>(
  "t3/orchestration-v2/UserInputBeforeAttachments",
  { defaultValue: () => undefined },
);

export function validateUserInputAnswerSources(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: ProviderUserInputAnswers,
  sources: UserInputAnswerSources,
): UserInputAnswerSources {
  const entries: Array<[string, UserInputAnswerSources[string]]> = [];
  for (const question of questions) {
    if (!Object.hasOwn(answers, question.id) || !Object.hasOwn(sources, question.id)) continue;
    const source = sources[question.id];
    // The client attests to how the answer was entered. A validated option is meaningful
    // as approval evidence only alongside a trusted, server-authenticated responder.
    if (source?.source === "option") {
      const answer = answers[question.id];
      const selected = question.multiSelect ? answer : [answer];
      const { optionIds } = source;
      if (
        Array.isArray(selected) &&
        selected.length === optionIds.length &&
        optionIds.length > 0 &&
        new Set(optionIds).size === optionIds.length &&
        optionIds.every(
          (id, index) =>
            selected[index] === id &&
            question.options.some((option) => (option.value ?? option.label.trim()) === id),
        )
      ) {
        entries.push([question.id, source]);
        continue;
      }
    }
    entries.push([question.id, { source: "freeText" }]);
  }
  return Object.fromEntries(entries);
}
