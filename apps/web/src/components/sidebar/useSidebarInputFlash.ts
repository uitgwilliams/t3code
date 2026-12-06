import { useEffect } from "react";
import { create } from "zustand";
import { hasUnseenSidebarInput } from "./sidebarInputFlash.logic";

const EMPTY_SIGNATURES: readonly string[] = [];

const useSeenSidebarInput = create<Record<string, readonly string[]>>(() => ({}));

export function useSidebarInputFlash(
  rowKey: string,
  pending: readonly string[],
  enabled: boolean,
  viewing: boolean,
  viewedChildSignatures?: readonly string[],
): boolean {
  const seen = useSeenSidebarInput((state) => state[rowKey] ?? EMPTY_SIGNATURES);
  const viewed = viewing ? pending : (viewedChildSignatures ?? EMPTY_SIGNATURES);
  const pendingKey = pending.join("\0");
  const viewedKey = viewed.join("\0");
  const flash = enabled && !viewing && hasUnseenSidebarInput(pending, [...seen, ...viewed]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acknowledges viewed prompts and expires acknowledgments when their requests clear
  useEffect(() => {
    if (!enabled) return;
    const pending = pendingKey === "" ? EMPTY_SIGNATURES : pendingKey.split("\0");
    const viewed = viewedKey === "" ? EMPTY_SIGNATURES : viewedKey.split("\0");
    useSeenSidebarInput.setState((state) => {
      const previous = state[rowKey] ?? EMPTY_SIGNATURES;
      const next = pending.filter(
        (signature) => previous.includes(signature) || viewed.includes(signature),
      );
      if (
        next.length === previous.length &&
        next.every((value, index) => value === previous[index])
      )
        return state;
      const updated = { ...state };
      if (next.length > 0) updated[rowKey] = next;
      else delete updated[rowKey];
      return updated;
    }, true);
  }, [rowKey, pendingKey, viewedKey, enabled]);
  return flash;
}
