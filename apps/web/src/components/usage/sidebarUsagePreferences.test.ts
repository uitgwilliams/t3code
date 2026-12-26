import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { LimitPoolWindow } from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
  nextSidebarUsageReset,
  sidebarUsageCounters,
  sidebarUsagePins,
  SidebarUsagePreferences,
  visibleSidebarUsageCounters,
} from "./sidebarUsagePreferences";

it("keeps saved order and unpins when a provider's weekly quota arrives later", () => {
  const codex = ProviderDriverKind.make("codex");
  const claude = ProviderDriverKind.make("claudeAgent");
  const antigravity = ProviderDriverKind.make("antigravity");
  const window = (id: string, kind: LimitPoolWindow["kind"]): LimitPoolWindow => ({
    id,
    kind,
    label: id,
    members: [],
    columns: [],
    usedPercent: 30,
    remainingPercent: 70,
    pace: null,
    paceRemainingPercent: null,
    resets: [],
  });
  const geminiShort = window("gemini-5h", "session");
  const counters = sidebarUsageCounters([
    {
      driver: codex,
      accounts: [],
      windows: [window("session", "session"), window("weekly", "weekly")],
    },
    { driver: claude, accounts: [], windows: [window("seven_day", "weekly")] },
    {
      driver: antigravity,
      accounts: [],
      windows: [
        window("3p-weekly", "weekly"),
        window("gemini-weekly", "weekly"),
        {
          ...geminiShort,
          members: [
            {
              account: {} as LimitPoolWindow["members"][number]["account"],
              refillPercent: 0,
              window: {
                id: geminiShort.id,
                kind: "session",
                label: geminiShort.label,
                usedPercent: 0,
                disabled: true,
              },
            },
          ],
        },
      ],
    },
  ]);
  expect(counters).toHaveLength(4);
  const [codexSession, codexWeekly, claudeWeekly, geminiWeekly] = counters;
  if (!codexSession || !codexWeekly || !claudeWeekly || !geminiWeekly) {
    throw new Error("Expected quota windows for all three providers.");
  }
  const defaults = {
    providers: [codex, claude, antigravity],
    pins: [],
    unpinned: [],
    spent: false,
    autoOrder: true,
  };
  expect(sidebarUsagePins(counters, defaults)).toEqual([
    codexWeekly.id,
    claudeWeekly.id,
    geminiWeekly.id,
  ]);
  const edited = {
    ...defaults,
    pins: [claudeWeekly.id, codexSession.id],
    unpinned: [codexWeekly.id],
  };
  expect(sidebarUsagePins(counters, edited)).toEqual([
    claudeWeekly.id,
    codexSession.id,
    geminiWeekly.id,
  ]);
});

it("decodes saved preferences without auto-order and preserves an explicit opt-out", () => {
  const saved = {
    providers: ["claudeAgent"],
    pins: ["weekly", "session"],
    unpinned: ["other"],
    spent: true,
  };
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(SidebarUsagePreferences));
  expect(decode(JSON.stringify(saved))).toEqual({ ...saved, autoOrder: true });
  expect(decode(JSON.stringify({ ...saved, autoOrder: false }))).toEqual({
    ...saved,
    autoOrder: false,
  });
});

it("orders visible counters by remaining quota and preserves manual order for ties", () => {
  const driver = ProviderDriverKind.make("codex");
  const counter = (id: string, remainingPercent: number) => ({
    id,
    driver,
    window: {
      id,
      kind: "weekly" as const,
      label: id,
      members: [],
      columns: [],
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      pace: null,
      paceRemainingPercent: null,
      resets: [],
    },
  });
  const high = counter("high", 80);
  const tiedFirst = counter("tied-first", 20);
  const tiedSecond = counter("tied-second", 20);
  const empty = counter("empty", 0);
  const hidden = { ...counter("hidden", 0), driver: ProviderDriverKind.make("claudeAgent") };
  const counters = [high, tiedSecond, tiedFirst, empty, hidden];
  const preferences = {
    providers: [driver],
    pins: [high.id, tiedFirst.id, tiedSecond.id, empty.id, hidden.id],
    unpinned: [],
    spent: true,
    autoOrder: true,
  };
  expect(visibleSidebarUsageCounters(counters, preferences)).toEqual([
    empty,
    tiedFirst,
    tiedSecond,
    high,
  ]);
  expect(visibleSidebarUsageCounters(counters, { ...preferences, autoOrder: false })).toEqual([
    high,
    tiedFirst,
    tiedSecond,
    empty,
  ]);
});

it("shows the earliest reset that has not passed yet", () => {
  const member = (resetsAt: string) =>
    ({ window: { resetsAt } }) as LimitPoolWindow["resets"][number]["member"];
  const reset = (resetsAt: string) => ({
    member: member(resetsAt),
    at: Date.parse(resetsAt),
    restoresPercent: 50,
  });
  const window = {
    resets: [reset("2026-11-29T12:00:00Z"), reset("2026-12-03T12:00:00Z")],
  };
  const now = Date.parse("2026-11-30T12:00:00Z");

  expect(nextSidebarUsageReset(window, now)).toBe("2026-12-03T12:00:00Z");
  expect(nextSidebarUsageReset(window, Date.parse("2026-12-04T00:00:00Z"))).toBeUndefined();
});
