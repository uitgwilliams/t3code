import { deadlineAfter } from "@t3tools/client-runtime/clock";
import {
  settleSidebarOrder,
  type SidebarOrderRow,
  type SidebarOrderState,
} from "@t3tools/client-runtime/state/pm-sort";
import { useState, useSyncExternalStore } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import type { SidebarListHover } from "./SidebarListHover";

// Read the clock with the order inputs so the React Compiler cannot cache a bare clock read.
function observeOrder(
  previous: SidebarOrderState | null,
  groups: ReadonlyMap<string, readonly SidebarOrderRow[]>,
  hovering: boolean,
  resetKey: string,
  elapsedDeadline: number | null,
) {
  return settleSidebarOrder(previous, {
    groups,
    hovering,
    resetKey,
    now: Math.max(deadlineAfter(0), elapsedDeadline ?? 0),
  });
}

export function useSidebarOrder(
  groups: ReadonlyMap<string, readonly SidebarOrderRow[]>,
  hover: SidebarListHover,
  resetKey: string,
) {
  const [previous, setPrevious] = useState<SidebarOrderState | null>(null);
  const pending =
    previous !== null &&
    [...previous.groups.values()].some(
      ({ displayed, target }) =>
        displayed.length !== target.length ||
        displayed.some(
          (row, index) =>
            row.key !== target[index]?.key || !!row.inactive !== !!target[index]?.inactive,
        ),
    );
  const subscribe = (listener: () => void) => {
    if (!pending) return () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = hover.subscribe(() => {
      if (timer !== undefined) clearTimeout(timer);
      const now = deadlineAfter(0);
      const next = settleSidebarOrder(previous, { groups, hovering: false, resetKey, now });
      if (next.deadline === null) {
        listener();
      } else {
        timer = setTimeout(
          () => {
            if (!hover.hovering) listener();
          },
          Math.max(0, next.deadline - now),
        );
      }
    });
    return () => {
      unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
    };
  };
  const { hovering } = useSyncExternalStore(subscribe, hover.getSnapshot, hover.getSnapshot);
  const deadline = previous?.deadline ?? null;
  const elapsedDeadline = useDeadlinePassed(deadline) ? deadline : null;
  const next = observeOrder(previous, groups, hovering, resetKey, elapsedDeadline);
  if (next !== previous) setPrevious(next);
  return next.groups;
}
