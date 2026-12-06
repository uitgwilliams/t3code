import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
import { describe, expect, it } from "vite-plus/test";
import { planSidebarPmDrop } from "./sidebarPmOrder.logic";

const time = "2026-11-30T18:00:00.000Z";
const pms = ["desk", "alpha", "beta", "gamma", "delta"].map((id, index) => ({
  id,
  createdAt: time,
  pinnedAt: index < 3 ? time : null,
  pinOrderKey: ["z", "b", "c"][index] ?? null,
}));
const input = {
  pms,
  deskKeys: new Set(["desk"]),
  writableKeys: new Set(pms.map(({ id }) => id)),
  keysById: new Map([
    ...pms.map(({ id, pinOrderKey }) => [id, pinOrderKey] as const),
    ["plain", "e"],
  ]),
};

describe("PM drop planning", () => {
  it.each([
    ["beta", "alpha", ["desk", "beta", "alpha", "gamma", "delta"], []],
    ["alpha", "gamma", ["desk", "beta", "gamma", "alpha", "delta"], ["gamma"]],
    ["delta", "gamma", ["desk", "alpha", "beta", "delta", "gamma"], ["delta"]],
  ] as const)("persists %s over %s with monotonic pin keys", (activeId, overId, order, pins) => {
    const plan = planSidebarPmDrop({ ...input, activeId, overId });
    expect(plan?.order).toEqual(order);
    expect(plan?.assignments.filter(({ pin }) => pin).map(({ id }) => id)).toEqual(pins);
    const byId = new Map(plan?.assignments.map((write) => [write.id, write]));
    const written = pms.slice(1).map((pm) => {
      const write = byId.get(pm.id);
      return write ? { ...pm, pinnedAt: time, pinOrderKey: write.orderKey } : pm;
    });
    const pinned = sortPinnedThreadsByOrderKey(written.filter((pm) => pm.pinnedAt !== null));
    expect([
      "desk",
      ...pinned.map(({ id }) => id),
      ...written.filter((pm) => pm.pinnedAt === null).map(({ id }) => id),
    ]).toEqual(order);
    expect(pinned.map(({ pinOrderKey }) => pinOrderKey)).not.toContain("e");
    expect(
      pinned.every((pm, index) => index === 0 || pinned[index - 1]!.pinOrderKey! < pm.pinOrderKey!),
    ).toBe(true);
  });

  it.each([
    ["desk", "alpha"],
    ["alpha", "desk"],
    ["alpha", "plain"],
    ["plain", "alpha"],
  ])("rejects %s over %s", (activeId, overId) => {
    expect(planSidebarPmDrop({ ...input, activeId, overId })).toBeNull();
  });
});
