import { describe, expect, it } from "vite-plus/test";
import {
  monitorsDockBounds,
  monitorStatus,
  offersMonitors,
  resolveMonitorTab,
  threadPanelTakesEdge,
} from "./monitors.logic";

describe("monitors shell", () => {
  it("leaves 360px for chat, caps width and switches layouts at both breakpoints", () => {
    expect(monitorsDockBounds(1400, 960)).toEqual({ overlay: false, full: false, max: 600 });
    expect(monitorsDockBounds(1400, 1400).max).toBe(980);
    expect(monitorsDockBounds(980, 720).overlay).toBe(false);
    expect(monitorsDockBounds(979, 720).overlay).toBe(true);
    expect(monitorsDockBounds(760, 760).full).toBe(true);
    expect(monitorsDockBounds(761, 761).full).toBe(false);
  });

  it("only yields the edge when the current thread panel opens or selects another surface", () => {
    const open = { isOpen: true, activeSurfaceId: "files" };
    const closed = { ...open, isOpen: false };
    expect(threadPanelTakesEdge(closed, open)).toBe(true);
    expect(threadPanelTakesEdge(open, { ...open, activeSurfaceId: "diff" })).toBe(true);
    expect(threadPanelTakesEdge(open, closed)).toBe(false);
    expect(threadPanelTakesEdge(open, open)).toBe(false);
    expect(threadPanelTakesEdge(open, open, true)).toBe(true);
  });

  it("validates deep links against the machine list and accepts the CI tab even with no machines", () => {
    const machines = [{ id: "example" }];
    expect(resolveMonitorTab("host:example", machines)).toBe("host:example");
    expect(resolveMonitorTab("host:unknown", machines)).toBe("overview");
    expect(resolveMonitorTab("ci", machines)).toBe("ci");
    expect(resolveMonitorTab("ci", [])).toBe("ci");
    expect(resolveMonitorTab("alert-settings", [])).toBe("alert-settings");
  });

  it.each(["starting", "live", "stale", "unavailable"] as const)(
    "distinguishes %s from a disconnected server",
    (status) => {
      const machine = {
        id: "example",
        label: "Example",
        status,
        latest: null,
        reason: null,
        ageMs: null,
      };
      expect(monitorStatus(machine, true)).toBe(status);
      expect(monitorStatus(machine, false)).toBe("disconnected");
    },
  );

  it("requires both the advertised feed capability and diagnostics permission", () => {
    expect(offersMonitors(true, true)).toBe(true);
    expect(offersMonitors(true, false)).toBe(false);
    expect(offersMonitors(undefined, true)).toBe(false);
    expect(offersMonitors(false, true)).toBe(false);
  });
});
