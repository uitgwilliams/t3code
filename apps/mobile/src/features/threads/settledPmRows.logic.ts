import {
  applySidebarOrder,
  isSidebarOrderUrgent,
  type SidebarOrderRow,
} from "@t3tools/client-runtime/state/pm-sort";
import type { ThreadListV2Item } from "./threadListV2";
import { scopedThreadKey } from "../../lib/scopedEntities";

const leadItemKey = ({ thread }: ThreadListV2Item) =>
  scopedThreadKey(thread.environmentId, thread.id);

export function pmOrderRows(items: readonly ThreadListV2Item[]): SidebarOrderRow[] {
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
  items: readonly ThreadListV2Item[],
  displayed: readonly SidebarOrderRow[] | undefined,
): readonly ThreadListV2Item[] {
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
