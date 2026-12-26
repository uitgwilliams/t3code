import * as Schema from "effect/Schema";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { revealMonitorsPopout } from "./monitorsPopoutStore";

declare module "@tanstack/react-router" {
  interface HistoryState {
    monitorsReturn?: boolean;
  }
}

const Preferences = Schema.Struct({
  mode: Schema.Literals(["off", "docked", "expanded"]),
  width: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(360)),
  tab: Schema.String.check(Schema.isNonEmpty()),
});
type Preferences = typeof Preferences.Type;
const isPreferences = Schema.is(Preferences);

const defaults: Preferences = { mode: "off", width: 480, tab: "overview" };

export const useMonitorsUiStore = create<Preferences>()(
  persist(() => defaults, {
    name: "t3code:monitors-ui",
    version: 1,
    migrate: () => defaults,
    merge: (stored, current) =>
      isPreferences(stored)
        ? {
            ...stored,
            mode: stored.mode === "expanded" ? "off" : stored.mode,
            tab: stored.tab === "alert-settings" ? "overview" : stored.tab,
          }
        : current,
  }),
);

/** Monitors in its own window comes to the front; no second view opens. */
export function toggleMonitorsDock() {
  if (revealMonitorsPopout()) return;
  useMonitorsUiStore.setState(({ mode }) => ({ mode: mode === "docked" ? "off" : "docked" }));
}

export function rememberMonitorsTab(tab: string) {
  useMonitorsUiStore.setState({ tab });
}

export function openMonitorMachine() {
  useMonitorsUiStore.setState({ tab: "host:local" });
  if (revealMonitorsPopout()) return;
  useMonitorsUiStore.setState({ mode: "docked" });
}
