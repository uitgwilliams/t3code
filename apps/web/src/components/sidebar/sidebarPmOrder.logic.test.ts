import {
  pinOrderKeyBetween,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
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

it.each([
  ["beta", "alpha", true],
  ["gamma", "alpha", false],
  ["alpha", "gamma", false],
] as const)(
  "switches to Manual when moving %s over %s",
  (activeId, overId, keepInactiveAtBottom) => {
    const plan = planSidebarPmDrop({
      ...input,
      activeId,
      overId,
      inactiveKeys: new Set(["gamma", "delta"]),
      preferences: { sidebarPmSortOrder: "attention", sidebarPmKeepInactiveAtBottom: true },
    });
    expect(plan?.preferences).toEqual({
      sidebarPmSortOrder: "manual",
      sidebarPmKeepInactiveAtBottom: keepInactiveAtBottom,
    });
  },
);

it("persists the displayed order even when the rest of the pinned prefix and unpinned tail have been sorted", () => {
  const manual = ["desk", "alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  const allPms = [
    ...pms,
    { id: "epsilon", createdAt: time, pinnedAt: null, pinOrderKey: null },
    { id: "zeta", createdAt: time, pinnedAt: null, pinOrderKey: null },
  ];
  const displayed = ["desk", "beta", "alpha", "delta", "zeta", "epsilon", "gamma"];
  const plan = planSidebarPmDrop({
    ...input,
    pms: displayed.map((id) => allPms.find((pm) => pm.id === id)!),
    writableKeys: new Set(manual),
    manualOrder: manual,
    activeId: "delta",
    overId: "alpha",
  });
  const written = allPms.slice(1).map((pm) => {
    const write = plan?.assignments.find(({ id }) => id === pm.id);
    return write ? { ...pm, pinnedAt: time, pinOrderKey: write.orderKey } : pm;
  });
  expect([
    "desk",
    ...sortPinnedThreadsByOrderKey(written.filter((pm) => pm.pinnedAt !== null)).map(
      ({ id }) => id,
    ),
    ...written.filter((pm) => pm.pinnedAt === null).map(({ id }) => id),
  ]).toEqual(["desk", "beta", "delta", "alpha", "zeta", "epsilon", "gamma"]);
});

it("switches to Manual when the moved PM already has the midpoint key", () => {
  const pms = ["first", "last", "middle"].map((id) => ({ id, pinnedAt: time }));
  const preferences = {
    sidebarPmSortOrder: "newest",
    sidebarPmKeepInactiveAtBottom: true,
  } as const;
  const input = {
    pms,
    deskKeys: new Set<string>(),
    writableKeys: new Set(pms.map(({ id }) => id)),
    keysById: new Map([
      ["first", "b"],
      ["middle", pinOrderKeyBetween("b", "f")],
      ["last", "f"],
    ]),
    activeId: "middle",
    overId: "last",
    placement: "before",
  } as const;
  expect(planSidebarPmDrop({ ...input, preferences })).toEqual({
    order: ["first", "middle", "last"],
    assignments: [],
    preferences: { ...preferences, sidebarPmSortOrder: "manual" },
  });
  expect(
    planSidebarPmDrop({
      ...input,
      preferences: { ...preferences, sidebarPmSortOrder: "manual" },
    }),
  ).toBeNull();
  expect(
    planSidebarPmDrop({
      ...input,
      inactiveKeys: new Set(["middle"]),
      preferences: { ...preferences, sidebarPmSortOrder: "manual" },
    }),
  ).toEqual({
    order: ["first", "middle", "last"],
    assignments: [],
    preferences: { sidebarPmSortOrder: "manual", sidebarPmKeepInactiveAtBottom: false },
  });
});

it.each([
  ["alpha", "gamma", "before", true],
  ["alpha", "gamma", "after", false],
  ["delta", "beta", "after", true],
  ["delta", "beta", "before", false],
] as const)(
  "handles dropping %s on %s with %s placement (keep inactive: %s)",
  (activeId, overId, placement, keepInactiveAtBottom) => {
    const plan = planSidebarPmDrop({
      ...input,
      activeId,
      overId,
      placement,
      inactiveKeys: new Set(["desk", "gamma", "delta"]),
      preferences: { sidebarPmSortOrder: "newest", sidebarPmKeepInactiveAtBottom: true },
    });
    expect(plan?.preferences).toEqual({
      sidebarPmSortOrder: "manual",
      sidebarPmKeepInactiveAtBottom: keepInactiveAtBottom,
    });
  },
);
