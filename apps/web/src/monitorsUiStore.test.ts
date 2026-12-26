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
  const { useMonitorsUiStore, toggleMonitorsDock, rememberMonitorsTab, openMonitorMachine } =
    await import("./monitorsUiStore");
  return {
    store: useMonitorsUiStore,
    toggleMonitorsDock,
    rememberMonitorsTab,
    openMonitorMachine,
    stored: () => stored,
  };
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

it("restores the dock preference when leaving the route-owned expanded view", async () => {
  const { store, rememberMonitorsTab, openMonitorMachine } = await setup(null);
  rememberMonitorsTab("host:local");
  expect(store.getState()).toEqual({ mode: "off", width: 480, tab: "host:local" });
  openMonitorMachine();
  expect(store.getState()).toEqual({ mode: "docked", width: 480, tab: "host:local" });
  rememberMonitorsTab("overview");
  expect(store.getState()).toEqual({ mode: "docked", width: 480, tab: "overview" });
  rememberMonitorsTab("ci");
  expect(store.getState()).toEqual({ mode: "docked", width: 480, tab: "ci" });
});

it("retains width and tab from an older persisted expanded view", async () => {
  const { store } = await setup(
    JSON.stringify({
      version: 1,
      state: { mode: "expanded", width: 520, tab: "host:example" },
    }),
  );
  expect(store.getState()).toEqual({ mode: "off", width: 520, tab: "host:example" });
});

it("resets alert-settings back to overview on hydration", async () => {
  const { store } = await setup(
    JSON.stringify({
      version: 1,
      state: { mode: "docked", width: 520, tab: "alert-settings" },
    }),
  );
  expect(store.getState()).toEqual({ mode: "docked", width: 520, tab: "overview" });
});

it("starts with Monitors off and no window after it was popped out", async () => {
  // What the desktop app saves while Monitors is in its own window.
  const { store } = await setup(
    JSON.stringify({ version: 1, state: { mode: "off", width: 520, tab: "host:example" } }),
  );
  const { useMonitorsPopoutStore } = await import("./monitorsPopoutStore");
  expect(store.getState()).toEqual({ mode: "off", width: 520, tab: "host:example" });
  expect(useMonitorsPopoutStore.getState().popout).toBeNull();
});
