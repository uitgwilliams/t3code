import {
  applySidebarOrder,
  isSidebarOrderUrgent,
  type SidebarOrderRow,
} from "@t3tools/client-runtime/state/pm-sort";
import type { ThreadListItem } from "./threadList";
import { scopedThreadKey } from "../../lib/scopedEntities";

const leadItemKey = ({ thread }: ThreadListItem) =>
  scopedThreadKey(thread.environmentId, thread.id);

export function pmOrderRows(items: readonly ThreadListItem[]): SidebarOrderRow[] {
  return items
    .filter((item) => item.leadKind !== undefined)
    .map((item) => ({
      key: leadItemKey(item),
      inactive: item.pmInactive === true,
      urgent: !item.pmInactive && isSidebarOrderUrgent(item.pmUrgency),
      fixed: item.leadKind === "desk",
      pinOrderKey: item.thread.pinOrderKey ?? null,
    }));
}

export function applyPmOrder(
  items: readonly ThreadListItem[],
  displayed: readonly SidebarOrderRow[] | undefined,
): readonly ThreadListItem[] {
  if (displayed === undefined || displayed.length === 0) return items;
  const leading = items.slice(0, displayed.length);
  return [
    ...applySidebarOrder(leading, leadItemKey, displayed).map((item, index) => {
      const pmFolded = displayed[index]?.inactive === true;
      return item.pmInactive === pmFolded ? item : { ...item, pmFolded };
    }),
    ...items.slice(displayed.length),
  ];
}
