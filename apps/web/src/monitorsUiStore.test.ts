import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { StateStorage } from "zustand/middleware";

async function setup(raw: string | null) {
  vi.resetModules();
  let stored = raw;
  const storage: StateStorage = {
    getItem: () => stored,
    setItem: (_key, value) => {
      stored = value;
    },
    removeItem: () => {
      stored = null;
    },
  };
  vi.stubGlobal("window", { localStorage: storage });
  const { useMonitorsUiStore, toggleMonitorsDock } = await import("./monitorsUiStore");
  return { store: useMonitorsUiStore, toggleMonitorsDock, stored: () => stored };
}

afterEach(() => vi.unstubAllGlobals());

describe("monitors preferences", () => {
  it("hydrates the mode, width and tab and keeps them through a dock toggle", async () => {
    const { store, toggleMonitorsDock, stored } = await setup(
      JSON.stringify({
        version: 1,
        state: { mode: "docked", width: 520, tab: "host:example" },
      }),
    );
    expect(store.getState()).toEqual({ mode: "docked", width: 520, tab: "host:example" });
    toggleMonitorsDock();
    expect(stored()).toBe(
      JSON.stringify({ state: { mode: "off", width: 520, tab: "host:example" }, version: 1 }),
    );
  });

  it.each([
    "{",
    JSON.stringify({ version: 0, state: { mode: "docked", width: 520, tab: "host:example" } }),
    JSON.stringify({ version: 1, state: { mode: "other", width: -1, tab: "" } }),
  ])("falls back on an invalid or obsolete snapshot", async (raw) => {
    const { store } = await setup(raw);
    expect(store.getState()).toEqual({ mode: "off", width: 480, tab: "overview" });
  });
});
