import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { planPinnedReorder, sortPinnedThreadsByOrderKey } from "./threadSort.ts";
import { pmSortPreferencesAfterDrop, type PmSortPreferences } from "./pmSort.ts";

type PmOrderEntry = {
  readonly id: string;
  readonly pinnedAt: string | null | undefined;
};

export function planSidebarPmDrop(input: {
  readonly pms: readonly PmOrderEntry[];
  readonly deskKeys: ReadonlySet<string>;
  readonly writableKeys: ReadonlySet<string>;
  readonly keysById: ReadonlyMap<string, string | null | undefined>;
  readonly activeId: string;
  readonly overId: string;
  readonly placement?: "before" | "after";
  readonly inactiveKeys?: ReadonlySet<string>;
  readonly preferences?: PmSortPreferences;
  readonly manualOrder?: readonly string[];
}) {
  const { pms, deskKeys, writableKeys, keysById, activeId, overId } = input;
  if (deskKeys.has(activeId) || deskKeys.has(overId) || !writableKeys.has(activeId)) return null;
  const order = pms.map(({ id }) => id);
  const from = order.indexOf(activeId);
  const to = order.indexOf(overId);
  if (from === -1 || to === -1 || from === to) return null;
  const insertionIndex =
    input.placement === undefined
      ? to
      : to + Number(input.placement === "after") - Number(from < to);
  if (insertionIndex === from) return null;
  order.splice(from, 1);
  order.splice(insertionIndex, 0, activeId);

  const byId = new Map(pms.map((pm) => [pm.id, pm]));
  const movable = order.filter((id) => !deskKeys.has(id));
  // Unpinned PMs sort after all pinned PMs. Pin only the prefix required
  // to keep the new order after reloading, leaving the untouched tail alone.
  let lastPinned = movable.findLastIndex((id) => byId.get(id)?.pinnedAt != null || id === activeId);
  const manualIndex = new Map(input.manualOrder?.map((id, index) => [id, index]));
  for (let index = movable.length - 2; index > lastPinned; index -= 1) {
    const current = manualIndex.get(movable[index]!);
    const next = manualIndex.get(movable[index + 1]!);
    if (current !== undefined && next !== undefined && current > next) lastPinned = index;
  }
  const pinnedOrder = movable.slice(0, lastPinned + 1);
  const newlyPinned = new Set(pinnedOrder.filter((id) => byId.get(id)?.pinnedAt == null));
  const planningKeys = new Map(keysById);
  // Moving past another unpinned PM requires keys for both, so use the
  // planner's spread-key path for the affected prefix.
  const otherPinned = pinnedOrder.filter((id) => id !== activeId);
  const needsSpread = otherPinned.some((id, index) => {
    if (newlyPinned.has(id)) return true;
    const previous = otherPinned[index - 1];
    if (previous === undefined) return false;
    const before = manualIndex.get(previous);
    const after = manualIndex.get(id);
    return before !== undefined && after !== undefined && before > after;
  });
  if (needsSpread) {
    for (const id of pinnedOrder) planningKeys.set(id, null);
  }
  const assignments = planPinnedReorder({
    orderedIds: pinnedOrder,
    keysById: planningKeys,
    movedId: activeId,
  })
    .filter(({ id, orderKey }) => newlyPinned.has(id) || keysById.get(id) !== orderKey)
    .map(({ id, orderKey }) => ({ id, orderKey, pin: newlyPinned.has(id) }));
  const nextPreferences =
    input.preferences === undefined
      ? undefined
      : pmSortPreferencesAfterDrop(input.preferences, movable, input.inactiveKeys);
  const preferencesChanged =
    nextPreferences?.sidebarPmSortOrder !== input.preferences?.sidebarPmSortOrder ||
    nextPreferences?.sidebarPmKeepInactiveAtBottom !==
      input.preferences?.sidebarPmKeepInactiveAtBottom;
  if (
    (assignments.length === 0 && !preferencesChanged) ||
    assignments.some(({ id }) => !writableKeys.has(id))
  ) {
    return null;
  }
  return { order, assignments, preferences: nextPreferences };
}

export type PmDropPlan = NonNullable<ReturnType<typeof planSidebarPmDrop>>;

export type PmDropTarget = {
  readonly section: "pms";
  readonly targetId: string;
  readonly placement: "before" | "after";
};

export function createPmMovePlanner(input: {
  readonly pms: readonly EnvironmentThreadShell[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly projects: readonly EnvironmentProject[];
  readonly deskKeys: ReadonlySet<string>;
  readonly inactivePmKeys: ReadonlySet<string>;
  readonly preferences: PmSortPreferences;
  readonly writableEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const keyOf = (thread: EnvironmentThreadShell) => `${thread.environmentId}:${thread.id}`;
  const keysById = new Map(input.threads.map((thread) => [keyOf(thread), thread.pinOrderKey]));
  const pms = input.pms.map((thread) => ({ id: keyOf(thread), pinnedAt: thread.pinnedAt }));
  const writableKeys = new Set(
    input.pms.filter((thread) => input.writableEnvironmentIds.has(thread.environmentId)).map(keyOf),
  );
  const manualOrder = [
    ...new Set([
      ...sortPinnedThreadsByOrderKey(input.pms.filter((thread) => thread.pinnedAt != null)).map(
        keyOf,
      ),
      ...input.projects
        .map((project) => `${project.environmentId}:${project.leadThreadId}`)
        .filter((key) => pms.some((pm) => pm.id === key && pm.pinnedAt == null)),
    ]),
  ];
  let last: {
    readonly activeId: string;
    readonly target: PmDropTarget | "up" | "down";
    readonly plan: PmDropPlan | null;
  } | null = null;
  const sameTarget = (
    previous: PmDropTarget | "up" | "down",
    next: PmDropTarget | "up" | "down",
  ) => {
    if (typeof next === "string" || typeof previous === "string") {
      return next === previous;
    }
    return next.targetId === previous.targetId && next.placement === previous.placement;
  };
  return (activeId: string, target: PmDropTarget | "up" | "down") => {
    if (last !== null && last.activeId === activeId && sameTarget(last.target, target)) {
      return last.plan;
    }
    const index = pms.findIndex(({ id }) => id === activeId);
    const overId =
      typeof target === "string" ? pms[index + (target === "up" ? -1 : 1)]?.id : target.targetId;
    const plan =
      index < 0 || overId === undefined
        ? null
        : planSidebarPmDrop({
            pms,
            deskKeys: input.deskKeys,
            writableKeys,
            keysById,
            activeId,
            overId,
            ...(typeof target === "string" ? {} : { placement: target.placement }),
            inactiveKeys: input.inactivePmKeys,
            preferences: input.preferences,
            manualOrder,
          });
    last = { activeId, target, plan };
    return plan;
  };
}
