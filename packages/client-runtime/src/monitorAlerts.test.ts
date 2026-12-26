import type { MonitorAlertsState } from "@t3tools/contracts/monitors";
import { DEFAULT_SERVER_SETTINGS, type MonitorAlertSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import {
  MONITOR_ALERT_RULE_SPECS,
  filterHostPressureKindsForMonitorAlerts,
  isMonitorAlertSnoozed,
  isValidMonitorAlertLimit,
  monitorAlertManagedPath,
  monitorAlertSettingsDifferFromDefault,
  monitorAlertTargetTab,
  monitorAlertTone,
  partitionMonitorAlerts,
  supportedMonitorAlertRuleSpecs,
} from "./monitorAlerts.ts";

const NOW = 1_700_000_000_000;

const alert = (
  overrides: Partial<MonitorAlertsState["active"][number]> & {
    id: string;
    rule: MonitorAlertsState["active"][number]["rule"];
  },
): MonitorAlertsState["active"][number] => ({
  machineId: "local",
  target: null,
  value: 92,
  announcedAtMs: NOW - 60_000,
  cantTell: false,
  snoozedUntilMs: null,
  ...overrides,
});

describe("partitionMonitorAlerts", () => {
  it("returns zero count and empty lists for null or empty state", () => {
    expect(partitionMonitorAlerts(null, NOW)).toEqual({
      active: [],
      snoozed: [],
      cantTell: [],
      count: 0,
      badgeTone: null,
    });
    expect(partitionMonitorAlerts({ active: [], cantTell: [] }, NOW).count).toBe(0);
  });

  it("excludes cantTell and snoozed items from count and sorts warn before unreachable, newest first", () => {
    const state: MonitorAlertsState = {
      active: [
        alert({
          id: "machineUnreachable:local:",
          rule: "machineUnreachable",
          announcedAtMs: NOW - 10_000,
          value: 8,
        }),
        alert({
          id: "diskSpace:local:/",
          rule: "diskSpace",
          target: "/",
          announcedAtMs: NOW - 120_000,
          value: 7,
        }),
        alert({
          id: "jobWaiting::",
          rule: "jobWaiting",
          machineId: null,
          announcedAtMs: NOW - 30_000,
          value: 18,
        }),
        alert({
          id: "temperature:local:",
          rule: "temperature",
          announcedAtMs: NOW - 5_000,
          snoozedUntilMs: NOW + 3_600_000,
          value: 94,
        }),
        // Expired snooze returns to active count immediately on nowMs.
        alert({
          id: "memoryPressure:local:",
          rule: "memoryPressure",
          announcedAtMs: NOW - 90_000,
          snoozedUntilMs: NOW,
          value: 25,
        }),
      ],
      cantTell: [
        // Already active, so it must not duplicate in the quiet cantTell list.
        { id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" },
        { id: "cpuPressure:local:", rule: "cpuPressure", machineId: "local", target: null },
        { id: "jobWaiting::unknown", rule: "jobWaiting", machineId: null, target: null },
      ],
    };

    const result = partitionMonitorAlerts(state, NOW);
    expect(result.count).toBe(4);
    expect(result.badgeTone).toBe("warn");
    expect(result.active.map((item) => item.id)).toEqual([
      "jobWaiting::",
      "memoryPressure:local:",
      "diskSpace:local:/",
      "machineUnreachable:local:",
    ]);
    expect(result.snoozed.map((item) => item.id)).toEqual(["temperature:local:"]);
    expect(result.cantTell.map((item) => item.id)).toEqual([
      "jobWaiting::unknown",
      "cpuPressure:local:",
    ]);
  });

  it("uses grey 'off' badge tone when only machineUnreachable is active, and null when only cantTell exists", () => {
    const unreachableOnly = partitionMonitorAlerts(
      {
        active: [alert({ id: "machineUnreachable:local:", rule: "machineUnreachable" })],
        cantTell: [],
      },
      NOW,
    );
    expect(unreachableOnly.count).toBe(1);
    expect(unreachableOnly.badgeTone).toBe("off");

    const cantTellOnly = partitionMonitorAlerts(
      {
        active: [],
        cantTell: [
          { id: "temperature:local:", rule: "temperature", machineId: "local", target: null },
        ],
      },
      NOW,
    );
    expect(cantTellOnly.count).toBe(0);
    expect(cantTellOnly.badgeTone).toBeNull();
    expect(cantTellOnly.cantTell).toHaveLength(1);
  });

  it("checks snooze expiry strictly against nowMs", () => {
    expect(isMonitorAlertSnoozed({ snoozedUntilMs: null }, NOW)).toBe(false);
    expect(isMonitorAlertSnoozed({ snoozedUntilMs: NOW }, NOW)).toBe(false);
    expect(isMonitorAlertSnoozed({ snoozedUntilMs: NOW + 1 }, NOW)).toBe(true);
  });
});

describe("filterHostPressureKindsForMonitorAlerts", () => {
  const allKinds = ["memory", "disk", "io", "cpu"] as const;

  it("keeps every kind when monitor alerts are unavailable, empty, or only cantTell", () => {
    expect(filterHostPressureKindsForMonitorAlerts(allKinds, null)).toEqual(allKinds);
    expect(filterHostPressureKindsForMonitorAlerts(allKinds, { active: [], cantTell: [] })).toEqual(
      allKinds,
    );
    expect(
      filterHostPressureKindsForMonitorAlerts(allKinds, {
        active: [],
        cantTell: [
          { id: "memoryPressure:local:", rule: "memoryPressure", machineId: "local", target: null },
        ],
      }),
    ).toEqual(allKinds);
  });

  it("suppresses fresh active or snoozed memory/cpu on the same host, never disk, io, other hosts, or cantTell alerts", () => {
    const state: MonitorAlertsState = {
      active: [
        alert({ id: "memoryPressure:local:", rule: "memoryPressure", snoozedUntilMs: null }),
        // Disk mounts cannot be matched to HostPressure.disk, so disk stays shown.
        alert({
          id: "diskSpace:local:/",
          rule: "diskSpace",
          target: "/",
          snoozedUntilMs: NOW + 60_000,
        }),
        // An alert whose latest check is cantTell cannot suppress a live sidebar warning.
        alert({
          id: "cpuPressure:local:",
          rule: "cpuPressure",
          cantTell: true,
          snoozedUntilMs: null,
        }),
        // Alert on another host must not suppress local host pressure.
        alert({ id: "cpuPressure:other:", rule: "cpuPressure", machineId: "other" }),
      ],
      cantTell: [],
    };
    expect(filterHostPressureKindsForMonitorAlerts(allKinds, state, "local")).toEqual([
      "disk",
      "io",
      "cpu",
    ]);

    // A fresh snoozed cpuPressure alert on the same host does suppress cpu.
    const snoozedCpu: MonitorAlertsState = {
      active: [
        alert({
          id: "cpuPressure:local:",
          rule: "cpuPressure",
          cantTell: false,
          snoozedUntilMs: NOW + 60_000,
        }),
      ],
      cantTell: [],
    };
    expect(filterHostPressureKindsForMonitorAlerts(allKinds, snoozedCpu, "local")).toEqual([
      "memory",
      "disk",
      "io",
    ]);
  });
});

describe("tab routing and tone", () => {
  it("routes alerts to their matching tab and computes tone", () => {
    const machines = new Set(["local"]);
    expect(monitorAlertTargetTab({ rule: "jobWaiting", machineId: null }, machines)).toBe("ci");
    expect(monitorAlertTargetTab({ rule: "temperature", machineId: "local" }, machines)).toBe(
      "host:local",
    );
    expect(monitorAlertTargetTab({ rule: "temperature", machineId: "missing" }, machines)).toBe(
      "overview",
    );
    expect(monitorAlertTone("machineUnreachable")).toBe("off");
    expect(monitorAlertTone("temperature")).toBe("warn");
    expect(monitorAlertManagedPath("diskSpace")).toBe("monitorAlerts.diskSpace");
  });

  it("includes only rule specs present in the server settings payload", () => {
    expect(
      supportedMonitorAlertRuleSpecs(DEFAULT_SERVER_SETTINGS.monitorAlerts).map((s) => s.rule),
    ).toEqual([
      "jobWaiting",
      "machineUnreachable",
      "diskSpace",
      "temperature",
      "memoryPressure",
      "cpuPressure",
    ]);
    const partial = supportedMonitorAlertRuleSpecs({
      jobWaiting: DEFAULT_SERVER_SETTINGS.monitorAlerts.jobWaiting,
      diskSpace: DEFAULT_SERVER_SETTINGS.monitorAlerts.diskSpace,
    });
    expect(partial.map((spec) => spec.rule)).toEqual(["jobWaiting", "diskSpace"]);
    expect(supportedMonitorAlertRuleSpecs(null)).toEqual([]);
  });

  it("enforces server validation bounds for every rule", () => {
    const byRule = new Map(MONITOR_ALERT_RULE_SPECS.map((spec) => [spec.rule, spec]));
    expect(isValidMonitorAlertLimit(1, byRule.get("jobWaiting")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(0, byRule.get("jobWaiting")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(1.5, byRule.get("jobWaiting")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(1, byRule.get("machineUnreachable")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(2, byRule.get("machineUnreachable")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(0, byRule.get("temperature")!.limits[1]!)).toBe(true);
    expect(isValidMonitorAlertLimit(11, byRule.get("temperature")!.limits[1]!)).toBe(false);
    expect(isValidMonitorAlertLimit(29, byRule.get("temperature")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(120, byRule.get("temperature")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(99, byRule.get("diskSpace")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(100, byRule.get("diskSpace")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(null, byRule.get("diskSpace")!.limits[0]!)).toBe(false);
  });

  it("detects when alert settings differ from defaults", () => {
    const defaults = DEFAULT_SERVER_SETTINGS.monitorAlerts;
    expect(monitorAlertSettingsDifferFromDefault(defaults, defaults)).toBe(false);
    const modified: MonitorAlertSettings = {
      ...defaults,
      cpuPressure: { ...defaults.cpuPressure, enabled: true },
    };
    expect(monitorAlertSettingsDifferFromDefault(modified, defaults)).toBe(true);
  });
});
