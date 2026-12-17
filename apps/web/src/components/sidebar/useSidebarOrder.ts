import { deadlineAfter } from "@t3tools/client-runtime/clock";
import {
  settleSidebarOrder,
  type SidebarOrderRow,
  type SidebarOrderState,
} from "@t3tools/client-runtime/state/pm-sort";
import { useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";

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
  hovering: boolean,
  resetKey: string,
) {
  const [previous, setPrevious] = useState<SidebarOrderState | null>(null);
  const deadline = previous?.deadline ?? null;
  const elapsedDeadline = useDeadlinePassed(deadline) ? deadline : null;
  const next = observeOrder(previous, groups, hovering, resetKey, elapsedDeadline);
  if (next !== previous) setPrevious(next);
  return next.groups;
}
