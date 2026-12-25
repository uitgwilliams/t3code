import { describe, expect, it } from "vite-plus/test";

import {
  applySidebarOrder,
  settleSidebarOrder,
  type SidebarOrderRow,
  type SidebarOrderState,
} from "./sidebarOrder.ts";
import { isSidebarOrderUrgent, PM_URGENCY } from "./pmSort.ts";

const row = (key: string, placement: Omit<SidebarOrderRow, "key"> = {}) => ({ key, ...placement });
const a = row("a");
const b = row("b");
const c = row("c");

function update(
  previous: SidebarOrderState | null,
  rows: readonly SidebarOrderRow[],
  now: number,
  hovering = false,
  resetKey = "attention",
) {
  return settleSidebarOrder(previous, { groups: new Map([["pm", rows]]), now, hovering, resetKey });
}

const keys = (state: SidebarOrderState) => state.groups.get("pm")?.displayed.map(({ key }) => key);

describe("settleSidebarOrder", () => {
  it("immediately unfolds a failed PM while a working PM waits through hover and settling", () => {
    const inactive = row("b", { inactive: true });
    const initial = update(null, [a, inactive], 0);
    const working = [a, row("b", { urgent: isSidebarOrderUrgent(PM_URGENCY.working) })];
    const pending = update(initial, working, 100, true);
    expect(pending.groups.get("pm")?.displayed[1]?.inactive).toBe(true);
    expect(update(pending, working, 20_000, true).groups.get("pm")?.displayed[1]?.inactive).toBe(
      true,
    );
    expect(update(pending, working, 10_100).groups.get("pm")?.displayed[1]?.inactive).toBeFalsy();
    const failed = [a, row("b", { urgent: isSidebarOrderUrgent(PM_URGENCY.failed) })];
    expect(update(initial, failed, 100, true).groups.get("pm")?.displayed[1]?.inactive).toBeFalsy();
  });
  it("keeps a newly urgent row at its target position in name order", () => {
    const initial = update(null, [a, b, c], 0, false, "name");
    expect(keys(update(initial, [a, b, row("c", { urgent: true })], 100, false, "name"))).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
  it("holds existing rows for ten seconds", () => {
    const pending = update(update(null, [a, b], 0), [b, a], 100);
    expect(pending.deadline).toBe(10_100);
    expect(keys(update(pending, [b, a], 10_099))).toEqual(["a", "b"]);
    expect(keys(update(pending, [b, a], 10_100))).toEqual(["b", "a"]);
  });

  it("restarts the hold when the target order changes", () => {
    const initial = update(null, [a, b, c], 0);
    const pending = update(update(initial, [b, a, c], 100), [c, b, a], 500);
    expect(pending.deadline).toBe(10_500);
    expect(keys(update(pending, [c, b, a], 10_100))).toEqual(["a", "b", "c"]);
    expect(keys(update(pending, [c, b, a], 10_500))).toEqual(["c", "b", "a"]);
  });

  it("holds during hover and counts time toward the deadline", () => {
    const pending = update(update(null, [a, b], 0), [b, a], 100, true);
    expect(pending.deadline).toBeNull();
    const stillHovering = update(pending, [b, a], 20_000, true);
    expect(keys(stillHovering)).toEqual(["a", "b"]);
    expect(update(pending, [b, a], 500).deadline).toBe(10_100);
    expect(keys(update(stillHovering, [b, a], 20_000))).toEqual(["b", "a"]);
  });

  it("promotes newly urgent rows while hovering without moving other rows out of order", () => {
    const desk = row("desk", { fixed: true });
    const urgent = row("c", { urgent: true });
    const initial = update(null, [desk, a, b, row("c", { inactive: true })], 0);
    const promoted = update(initial, [desk, urgent, b, a], 100, true);
    expect(keys(promoted)).toEqual(["desk", "c", "a", "b"]);
    expect(promoted.groups.get("pm")?.displayed[1]?.inactive).toBeFalsy();
    expect(keys(update(promoted, [desk, urgent, b, a], 200, true))).toEqual([
      "desk",
      "c",
      "a",
      "b",
    ]);
  });

  it("promotes past a stale predecessor even when its immediate neighbor ranks higher", () => {
    const initial = update(null, [a, b, c], 0);
    const held = update(initial, [b, c, a], 100, true);
    const promoted = update(held, [b, row("c", { urgent: true }), a], 200, true);
    expect(keys(promoted)).toEqual(["c", "a", "b"]);
  });

  it("inserts new rows at their target index and removes missing rows immediately", () => {
    const initial = update(null, [a, b, c], 0);
    expect(keys(update(initial, [b, row("d"), a], 100, true))).toEqual(["a", "d", "b"]);
  });

  it("applies a sort change or manual move immediately", () => {
    const initial = update(null, [a, b, c], 0);
    const sorted = update(initial, [b, c, a], 100, true, "newest");
    expect(keys(sorted)).toEqual(["b", "c", "a"]);
    expect(keys(update(sorted, [c, b, a], 200, true, "manual-drop"))).toEqual(["c", "b", "a"]);
    const manual = update(null, [row("a", { pinOrderKey: "a" }), b], 0, false, "manual");
    const pinWrite = update(
      manual,
      [row("b", { pinOrderKey: "0" }), row("a", { pinOrderKey: "a" })],
      100,
      false,
      "manual",
    );
    expect(keys(pinWrite)).toEqual(["b", "a"]);
  });

  it("keeps child groups independent and projects held positions onto live rows", () => {
    const groups = (parents: readonly SidebarOrderRow[], childRows: readonly SidebarOrderRow[]) =>
      new Map([
        ["pm", parents],
        ["a", childRows],
      ]);
    const initial = settleSidebarOrder(null, {
      groups: groups([a, b], [a, b]),
      now: 0,
      hovering: false,
      resetKey: "attention",
    });
    const pmPending = settleSidebarOrder(initial, {
      groups: groups([b, a], [a, b]),
      now: 100,
      hovering: false,
      resetKey: "attention",
    });
    const next = settleSidebarOrder(pmPending, {
      groups: groups([b, a], [b, a]),
      now: 200,
      hovering: false,
      resetKey: "attention",
    });
    expect(next.deadline).toBe(10_100);
    const live = [
      { ...b, status: "ready" },
      { ...a, status: "working" },
    ];
    expect(applySidebarOrder(live, (item) => item.key, next.groups.get("a")?.displayed)).toEqual([
      live[1],
      live[0],
    ]);
    const parentsSettled = settleSidebarOrder(next, {
      groups: groups([b, a], [b, a]),
      now: 10_100,
      hovering: false,
      resetKey: "attention",
    });
    expect(keys(parentsSettled)).toEqual(["b", "a"]);
    expect(parentsSettled.deadline).toBe(10_200);
  });

  it("holds placement entering and leaving the inactive fold", () => {
    const active = update(null, [a, b], 0);
    const folded = [a, row("b", { inactive: true })];
    const entering = update(active, folded, 100);
    expect(entering.groups.get("pm")?.displayed).toEqual([a, b]);
    const inactive = update(entering, folded, 10_100);
    expect(inactive.groups.get("pm")?.displayed).toEqual(folded);
    const leaving = update(inactive, [a, b], 20_000);
    expect(leaving.groups.get("pm")?.displayed).toEqual(folded);
    expect(update(leaving, [a, b], 30_000).groups.get("pm")?.displayed).toEqual([a, b]);
  });
});
