import { describe, expect, it } from "vite-plus/test";
import { PM_URGENCY, settleSidebarOrder } from "@t3tools/client-runtime/state/pm-sort";
import type { ThreadListV2Item } from "./threadListV2";
import { applyPmOrder, pmOrderRows } from "./settledPmRows.logic";

function item(id: string, options: Partial<ThreadListV2Item> = {}): ThreadListV2Item {
  return {
    thread: { environmentId: "env", id, pinOrderKey: null },
    variant: "default",
    snoozed: false,
    pinned: false,
    wokeAt: null,
    isLast: false,
    ...options,
  } as ThreadListV2Item;
}

describe("settled PM rows", () => {
  it("projects held order and fold state onto live PMs without moving ordinary threads", () => {
    const a = item("a", { leadKind: "pm", pmInactive: false });
    const b = item("b", { leadKind: "pm", pmInactive: true, pmUrgency: PM_URGENCY.idle });
    const thread = item("thread");
    const initial = settleSidebarOrder(null, {
      groups: new Map([["pms", pmOrderRows([a, b, thread])]]),
      now: 0,
      hovering: false,
      resetKey: "attention",
    });
    const working = item("b", { leadKind: "pm", pmInactive: false, pmUrgency: PM_URGENCY.working });
    const items = [working, a, thread];
    const pending = settleSidebarOrder(initial, {
      groups: new Map([["pms", pmOrderRows(items)]]),
      now: 100,
      hovering: false,
      resetKey: "attention",
    });
    expect(applyPmOrder(items, pending.groups.get("pms")?.displayed)).toEqual([
      a,
      { ...working, pmFolded: true },
      thread,
    ]);
    const failed = item("b", { leadKind: "pm", pmInactive: false, pmUrgency: PM_URGENCY.failed });
    const urgent = settleSidebarOrder(pending, {
      groups: new Map([["pms", pmOrderRows([failed, a, thread])]]),
      now: 200,
      hovering: false,
      resetKey: "attention",
    });
    expect(applyPmOrder([failed, a, thread], urgent.groups.get("pms")?.displayed)).toEqual([
      failed,
      a,
      thread,
    ]);
  });
});
