import { DEFAULT_SIDEBAR_PM_SORT_ORDER, type ClientSettings } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadActivityTimestamp, sortPinnedThreadsByOrderKey } from "./threadSort.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
} from "./threadStatus.ts";

export type PmSortPreferences = Pick<
  ClientSettings,
  "sidebarPmSortOrder" | "sidebarPmKeepInactiveAtBottom"
>;

export const PM_SORT_LABELS = {
  newest: msg("Newest"),
  attention: msg("Attention"),
  manual: msg("Manual"),
  name: msg("Name (A–Z)"),
} as const;

export const PM_URGENCY = {
  needsInput: 0,
  failed: 1,
  working: 2,
  waiting: 3,
  idle: 4,
} as const;

export type PmUrgency = (typeof PM_URGENCY)[keyof typeof PM_URGENCY];

export function isSidebarOrderUrgent(urgency: PmUrgency | undefined): boolean {
  return urgency === PM_URGENCY.needsInput || urgency === PM_URGENCY.failed;
}

export function pmThreadUrgency(thread: EnvironmentThreadShell): PmUrgency {
  switch (resolveThreadListStatus(thread)) {
    case "approval":
    case "input":
    case "action":
    case "request":
      return PM_URGENCY.needsInput;
    case "failed":
    case "limited":
      return PM_URGENCY.failed;
    case "preparing":
    case "working":
      return PM_URGENCY.working;
    case "waiting":
      return PM_URGENCY.waiting;
    case "ready":
      if (thread.latestRun?.status === "failed") return PM_URGENCY.failed;
      if (thread.pullRequests.some((pr) => pr.watch != null)) return PM_URGENCY.waiting;
      return PM_URGENCY.idle;
    default:
      return PM_URGENCY.idle;
  }
}

export function isPmThreadBusy(thread: EnvironmentThreadShell): boolean {
  if (
    thread.remoteWorking ||
    thread.activeSubagents.length > 0 ||
    (thread.runningSubagentCount ?? 0) > 0
  ) {
    return true;
  }
  switch (resolveThreadListStatus(thread)) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "connecting":
    case "reconnecting":
    case "offline":
    case "preparing":
    case "working":
    case "waiting":
      return true;
    default:
      return thread.pullRequests.some((pr) => pr.watch != null);
  }
}

export function isInactivePm(
  thread: EnvironmentThreadShell,
  desk: boolean,
  hasWorkingOrWaitingChild: boolean,
  lastVisitedAt = thread.lastVisitedAt,
): boolean {
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  return (
    !desk &&
    !hasWorkingOrWaitingChild &&
    !isPmThreadBusy(thread) &&
    status !== "failed" &&
    status !== "limited" &&
    (thread.unsettledSubagentOutcomes?.failed ?? 0) === 0 &&
    !hasUnseenRunFailure({ latestRun: thread.latestRun, lastVisitedAt }) &&
    !hasUnseenCompletion({ ...thread, lastVisitedAt })
  );
}

export function isVisibleInactivePm(
  threadKey: string,
  expanded: boolean,
  selectedThreadKey?: string | null,
): boolean {
  return expanded || threadKey === selectedThreadKey;
}

export function pmThreadActivity(thread: EnvironmentThreadShell): number {
  const activity = Date.parse(resolveThreadActivityTimestamp(thread) ?? "");
  return Number.isNaN(activity) ? Number.NEGATIVE_INFINITY : activity;
}

type PmSortEntry = {
  readonly thread: Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "title" | "createdAt" | "pinnedAt" | "pinOrderKey"
  >;
  readonly desk: boolean;
  readonly urgency: PmUrgency;
  readonly activity: number;
};

export function sortPmEntries<T extends PmSortEntry>(
  entries: readonly T[],
  {
    sidebarPmSortOrder = DEFAULT_SIDEBAR_PM_SORT_ORDER,
    sidebarPmKeepInactiveAtBottom = true,
  }: Partial<PmSortPreferences> = {},
): T[] {
  const desk = entries.filter((entry) => entry.desk);
  const pms = entries.filter((entry) => !entry.desk);
  const pinned = pms.filter(({ thread }) => thread.pinnedAt != null);
  const byThread = new Map(pinned.map((entry) => [entry.thread, entry]));
  const manual = [
    ...sortPinnedThreadsByOrderKey(pinned.map(({ thread }) => thread)).map((thread) =>
      byThread.get(thread)!,
    ),
    ...pms.filter(({ thread }) => thread.pinnedAt == null),
  ];
  const name = (left: T, right: T) =>
    left.thread.title.localeCompare(right.thread.title, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  const byNameAndId = (left: T, right: T) =>
    name(left, right) ||
    left.thread.id.localeCompare(right.thread.id) ||
    left.thread.environmentId.localeCompare(right.thread.environmentId);
  const activityTie = (left: T, right: T) => {
    const leftPinned = left.thread.pinnedAt != null;
    const rightPinned = right.thread.pinnedAt != null;
    return Number(rightPinned) - Number(leftPinned) || (leftPinned ? 0 : byNameAndId(left, right));
  };
  const byMode = (left: T, right: T) => {
    switch (sidebarPmSortOrder) {
      case "attention":
        return (
          left.urgency - right.urgency || right.activity - left.activity || activityTie(left, right)
        );
      case "newest":
        return right.activity - left.activity || activityTie(left, right);
      case "name":
        return byNameAndId(left, right);
      case "manual":
        return 0;
    }
  };
  // Stable sort keeps persisted pin order for activity ties.
  manual.sort((left, right) => {
    if (sidebarPmKeepInactiveAtBottom) {
      const inactive =
        Number(left.urgency === PM_URGENCY.idle) - Number(right.urgency === PM_URGENCY.idle);
      if (inactive !== 0) return inactive;
    }
    return byMode(left, right);
  });
  return [...desk, ...manual];
}

export function pmSortPreferencesAfterDrop(
  preferences: PmSortPreferences,
  order: readonly string[],
  inactiveKeys?: ReadonlySet<string>,
): PmSortPreferences {
  const firstInactive = order.findIndex((id) => inactiveKeys?.has(id));
  return {
    sidebarPmSortOrder: "manual",
    sidebarPmKeepInactiveAtBottom:
      preferences.sidebarPmKeepInactiveAtBottom &&
      (firstInactive === -1 || order.slice(firstInactive + 1).every((id) => inactiveKeys?.has(id))),
  };
}

export {
  applySidebarOrder,
  settleSidebarOrder,
  type SidebarOrderRow,
  type SidebarOrderState,
} from "./sidebarOrder.ts";
