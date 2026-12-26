import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  displayLimitWindows,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export const SidebarUsagePreferences = Schema.Struct({
  providers: Schema.Array(ProviderDriverKind),
  pins: Schema.Array(Schema.String),
  unpinned: Schema.Array(Schema.String),
  spent: Schema.Boolean,
  autoOrder: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});

const defaults: typeof SidebarUsagePreferences.Type = {
  providers: ["codex", "claudeAgent", "antigravity"].map((driver) =>
    ProviderDriverKind.make(driver),
  ),
  pins: [],
  unpinned: [],
  spent: false,
  autoOrder: true,
};

export function useSidebarUsagePreferences() {
  return useLocalStorage("t3code:sidebar-usage:v1", defaults, SidebarUsagePreferences);
}

export function sidebarUsageCounters(pools: readonly LimitPool[]) {
  return pools.flatMap((pool) =>
    displayLimitWindows(pool)
      .filter(
        (window) =>
          !window.members.some(({ window }) => window.disabled) &&
          (pool.driver !== "antigravity" || window.id.startsWith("gemini-")),
      )
      .map((window) => ({
        id: JSON.stringify([pool.driver, window.kind, window.id]),
        driver: pool.driver,
        window,
      })),
  );
}

export function sidebarUsagePins(
  counters: ReturnType<typeof sidebarUsageCounters>,
  preferences: typeof SidebarUsagePreferences.Type,
) {
  const implicit = preferences.providers.flatMap((driver) => {
    const windows = counters.filter((counter) => counter.driver === driver);
    const first = windows.find(({ window }) => window.kind === "weekly") ?? windows[0];
    return first && !preferences.unpinned.includes(first.id) ? [first.id] : [];
  });
  return [...new Set([...preferences.pins, ...implicit])];
}

export function visibleSidebarUsageCounters(
  counters: ReturnType<typeof sidebarUsageCounters>,
  preferences: typeof SidebarUsagePreferences.Type,
) {
  const byId = new Map(
    counters
      .filter(({ driver }) => preferences.providers.includes(driver))
      .map((counter) => [counter.id, counter]),
  );
  const visible = sidebarUsagePins(counters, preferences).flatMap((id) => {
    const counter = byId.get(id);
    return counter ? [counter] : [];
  });
  return preferences.autoOrder
    ? visible.sort((left, right) => left.window.remainingPercent - right.window.remainingPercent)
    : visible;
}

export function nextSidebarUsageReset(window: Pick<LimitPoolWindow, "resets">, now: number) {
  return window.resets.find(({ at }) => at > now)?.member.window.resetsAt;
}
