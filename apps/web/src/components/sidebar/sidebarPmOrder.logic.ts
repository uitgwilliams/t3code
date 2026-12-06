import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";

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
}) {
  const { pms, deskKeys, writableKeys, keysById, activeId, overId } = input;
  if (deskKeys.has(activeId) || deskKeys.has(overId) || !writableKeys.has(activeId)) return null;
  const order = pms.map(({ id }) => id);
  const from = order.indexOf(activeId);
  const to = order.indexOf(overId);
  if (from === -1 || to === -1 || from === to) return null;
  order.splice(from, 1);
  order.splice(to, 0, activeId);

  const byId = new Map(pms.map((pm) => [pm.id, pm]));
  const movable = order.filter((id) => !deskKeys.has(id));
  // Unpinned PMs sort after all pinned PMs. Pin only the prefix required
  // to keep the new order after reloading, leaving the untouched tail alone.
  const lastPinned = movable.findLastIndex(
    (id) => byId.get(id)?.pinnedAt != null || id === activeId,
  );
  const pinnedOrder = movable.slice(0, lastPinned + 1);
  const newlyPinned = new Set(pinnedOrder.filter((id) => byId.get(id)?.pinnedAt == null));
  const planningKeys = new Map(keysById);
  // Moving past another unpinned PM requires keys for both, so use the
  // planner's spread-key path for the affected prefix.
  if ([...newlyPinned].some((id) => id !== activeId)) {
    for (const id of pinnedOrder) planningKeys.set(id, null);
  }
  const assignments = planPinnedReorder({
    orderedIds: pinnedOrder,
    keysById: planningKeys,
    movedId: activeId,
  })
    .filter(({ id, orderKey }) => newlyPinned.has(id) || keysById.get(id) !== orderKey)
    .map(({ id, orderKey }) => ({ id, orderKey, pin: newlyPinned.has(id) }));
  return assignments.length > 0 && assignments.every(({ id }) => writableKeys.has(id))
    ? { order, assignments }
    : null;
}
