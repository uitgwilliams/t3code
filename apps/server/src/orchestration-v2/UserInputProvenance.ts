import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
  UserInputAnswerSources,
  UserInputResponder,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

// Transports supply the responder independently of the client command and its receipt fingerprint.
export const AnsweringClient = Context.Reference<UserInputResponder | undefined>(
  "t3/orchestration-v2/AnsweringClient",
  { defaultValue: () => undefined },
);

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
