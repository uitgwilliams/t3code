import * as Schema from "effect/Schema";
import { create } from "zustand";
import { persist } from "zustand/middleware";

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
    merge: (stored, current) => (isPreferences(stored) ? stored : current),
  }),
);

export function toggleMonitorsDock() {
  useMonitorsUiStore.setState(({ mode }) => ({ mode: mode === "docked" ? "off" : "docked" }));
}
