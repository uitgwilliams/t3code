import { create } from "zustand";

export const useProjectLeadUnlocks = create<ReadonlyMap<string, symbol>>(() => new Map());

export function setProjectLeadUnlocked(threadKey: string, unlocked: boolean) {
  const keys = new Map(useProjectLeadUnlocks.getState());
  if (unlocked) keys.set(threadKey, Symbol());
  else keys.delete(threadKey);
  useProjectLeadUnlocks.setState(keys, true);
}

export function prefixDirectMessage(text: string): string {
  return text.startsWith("!direct") ? text : `!direct ${text}`;
}

export function directMessageForSubmission(
  text: string,
  threadKey: string,
  permission: symbol | undefined,
  originalText: string = text,
) {
  return permission !== undefined && useProjectLeadUnlocks.getState().get(threadKey) === permission
    ? originalText.startsWith("!direct")
      ? originalText
      : prefixDirectMessage(text)
    : text;
}
