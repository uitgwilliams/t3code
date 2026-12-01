import { isSlashCommandPrompt } from "@t3tools/shared/model";
import { create } from "zustand";

export const useProjectLeadUnlocks = create<ReadonlyMap<string, symbol>>(() => new Map());

export function setProjectLeadUnlocked(threadKey: string, unlocked: boolean) {
  const keys = new Map(useProjectLeadUnlocks.getState());
  if (unlocked) keys.set(threadKey, Symbol());
  else keys.delete(threadKey);
  useProjectLeadUnlocks.setState(keys, true);
}

const DIRECT_PREFIX = /^!direct(\s|$)/;

export function prefixDirectMessage(text: string): string {
  return DIRECT_PREFIX.test(text) ? text : `!direct ${text}`;
}

export function directMessageForSubmission(
  text: string,
  threadKey: string,
  permission: symbol | undefined,
) {
  return !isSlashCommandPrompt(text) &&
    permission !== undefined &&
    useProjectLeadUnlocks.getState().get(threadKey) === permission
    ? prefixDirectMessage(text)
    : text;
}
