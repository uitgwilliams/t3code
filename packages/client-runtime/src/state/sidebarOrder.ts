export interface SidebarOrderRow {
  readonly key: string;
  readonly inactive?: boolean;
  readonly urgent?: boolean;
  readonly fixed?: boolean;
  readonly pinOrderKey?: string | null;
}

interface GroupOrder {
  readonly displayed: readonly SidebarOrderRow[];
  readonly target: readonly SidebarOrderRow[];
  readonly stableSince: number;
}

export interface SidebarOrderState {
  readonly groups: ReadonlyMap<string, GroupOrder>;
  readonly deadline: number | null;
  readonly resetKey: string;
}

const SETTLE_MS = 10_000;

function samePlacement(left: readonly SidebarOrderRow[], right: readonly SidebarOrderRow[]) {
  return (
    left.length === right.length &&
    left.every((row, index) => {
      const other = right[index];
      return row.key === other?.key && !!row.inactive === !!other.inactive;
    })
  );
}

function settleGroup(
  previous: GroupOrder | undefined,
  target: readonly SidebarOrderRow[],
  now: number,
  hovering: boolean,
): GroupOrder {
  if (previous === undefined) return { displayed: target, target, stableSince: now };

  const unchanged = samePlacement(previous.target, target);
  const sameTarget =
    unchanged &&
    target.every(
      (row, index) =>
        !!row.urgent === !!previous.target[index]?.urgent &&
        !!row.fixed === !!previous.target[index]?.fixed &&
        row.pinOrderKey === previous.target[index]?.pinOrderKey,
    );
  if (sameTarget) {
    if (
      !hovering &&
      now >= previous.stableSince + SETTLE_MS &&
      !samePlacement(previous.displayed, target)
    ) {
      return { ...previous, displayed: previous.target };
    }
    return previous;
  }

  const previousTarget = new Map(previous.target.map((row) => [row.key, row]));
  const promoted = target.filter((row) => {
    const prior = previousTarget.get(row.key);
    return row.urgent && !row.fixed && prior !== undefined && !prior.urgent;
  });
  const stableSince = unchanged && promoted.length === 0 ? previous.stableSince : now;
  const movedManually = target.some((row) => {
    const prior = previousTarget.get(row.key);
    return prior !== undefined && prior.pinOrderKey !== row.pinOrderKey;
  });
  if (movedManually || (!hovering && now >= stableSince + SETTLE_MS)) {
    return { displayed: target, target, stableSince };
  }

  const fixed = target.filter((row) => row.fixed);
  const remaining = target.filter((row) => !row.fixed);
  const remainingKeys = new Set(remaining.map((row) => row.key));
  const existing = previous.displayed.filter((row) => remainingKeys.has(row.key));
  let index = 0;
  const displayed = [
    ...fixed,
    ...remaining.map((row) => (previousTarget.has(row.key) ? existing[index++]! : row)),
  ];
  const ranks = new Map(target.map((row, rank) => [row.key, rank]));
  for (const row of promoted) {
    const rank = ranks.get(row.key)!;
    let position = displayed.findIndex((other) => other.key === row.key);
    displayed[position] = { ...row, inactive: false };
    while (position > 0 && (ranks.get(displayed[position - 1]!.key) ?? Infinity) > rank) {
      [displayed[position - 1], displayed[position]] = [
        displayed[position]!,
        displayed[position - 1]!,
      ];
      position--;
    }
  }

  return { displayed, target, stableSince };
}

export function settleSidebarOrder(
  previous: SidebarOrderState | null,
  input: {
    readonly groups: ReadonlyMap<string, readonly SidebarOrderRow[]>;
    readonly now: number;
    readonly hovering: boolean;
    readonly resetKey: string;
  },
): SidebarOrderState {
  const { now, hovering, resetKey } = input;
  const priorGroups = previous?.resetKey === resetKey ? previous.groups : undefined;
  const groups = new Map<string, GroupOrder>();
  let deadline: number | null = null;
  let unchanged = priorGroups?.size === input.groups.size;
  for (const [key, rows] of input.groups) {
    const prior = priorGroups?.get(key);
    const group = settleGroup(prior, rows, now, hovering);
    unchanged &&= group === prior;
    groups.set(key, group);
    if (!hovering && !samePlacement(group.displayed, group.target)) {
      const wake = group.stableSince + SETTLE_MS;
      deadline = deadline === null ? wake : Math.min(deadline, wake);
    }
  }
  if (unchanged && previous?.deadline === deadline) return previous;
  return { groups, deadline, resetKey };
}

export function applySidebarOrder<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  displayed: readonly SidebarOrderRow[] | undefined,
): readonly T[] {
  if (displayed === undefined) return items;
  const itemsByKey = new Map(items.map((item) => [keyOf(item), item]));
  return displayed.flatMap(({ key }) => {
    const item = itemsByKey.get(key);
    return item === undefined ? [] : [item];
  });
}
