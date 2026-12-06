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
): boolean {
  const seen = useSeenSidebarInput((state) => state[rowKey] ?? EMPTY_SIGNATURES);
  const flash = !viewing && hasUnseenSidebarInput(pending, seen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acknowledges requests while viewing a row and expires acknowledgments when their requests clear
  useEffect(() => {
    if (!enabled) return;
    const next = viewing ? pending : seen.filter((signature) => pending.includes(signature));
    if (next.length === seen.length && next.every((value, index) => value === seen[index])) return;
    useSeenSidebarInput.setState((state) => {
      const updated = { ...state };
      if (next.length > 0) updated[rowKey] = next;
      else delete updated[rowKey];
      return updated;
    });
  }, [rowKey, pending, enabled, viewing, seen]);
  return flash;
}
