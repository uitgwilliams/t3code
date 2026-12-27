import type { MonitorAlertsState } from "@t3tools/contracts/monitors";
import { DEFAULT_SERVER_SETTINGS, type MonitorAlertSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import {
  MONITOR_ALERT_RULE_SPECS,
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

  it("moves unsnoozed active cantTell alerts into cantTell once with last known details while keeping snoozed under snoozed", () => {
    const state: MonitorAlertsState = {
      active: [
        alert({
          id: "diskSpace:local:/",
          rule: "diskSpace",
          target: "/",
          value: 7,
          announcedAtMs: NOW - 120_000,
          cantTell: true,
        }),
        alert({
          id: "temperature:local:",
          rule: "temperature",
          value: 94,
          announcedAtMs: NOW - 60_000,
          cantTell: true,
          snoozedUntilMs: NOW + 3_600_000,
        }),
        alert({
          id: "memoryPressure:local:",
          rule: "memoryPressure",
          value: 25,
          announcedAtMs: NOW - 90_000,
          cantTell: true,
        }),
      ],
      cantTell: [
        { id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" },
        { id: "temperature:local:", rule: "temperature", machineId: "local", target: null },
        { id: "memoryPressure:local:", rule: "memoryPressure", machineId: "local", target: null },
      ],
    };

    const result = partitionMonitorAlerts(state, NOW);
    expect(result.count).toBe(0);
    expect(result.badgeTone).toBeNull();
    expect(result.active).toEqual([]);
    expect(result.snoozed.map((item) => item.id)).toEqual(["temperature:local:"]);
    expect(result.cantTell).toEqual([
      {
        id: "diskSpace:local:/",
        rule: "diskSpace",
        machineId: "local",
        target: "/",
        value: 7,
        announcedAtMs: NOW - 120_000,
      },
      {
        id: "memoryPressure:local:",
        rule: "memoryPressure",
        machineId: "local",
        target: null,
        value: 25,
        announcedAtMs: NOW - 90_000,
      },
    ]);

    // Near-miss: once the snooze expires while cantTell is still true, it moves to cantTell, not active.
    const expiredSnooze = partitionMonitorAlerts(state, NOW + 3_600_000);
    expect(expiredSnooze.count).toBe(0);
    expect(expiredSnooze.badgeTone).toBeNull();
    expect(expiredSnooze.snoozed).toEqual([]);
    expect(expiredSnooze.cantTell.map((item) => item.id)).toEqual([
      "diskSpace:local:/",
      "temperature:local:",
      "memoryPressure:local:",
    ]);

    // Near-miss: a fresh active alert alongside cantTell still counts and colours the badge.
    const mixed = partitionMonitorAlerts(
      {
        ...state,
        active: [{ ...state.active[0]!, cantTell: false }, state.active[1]!, state.active[2]!],
      },
      NOW,
    );
    expect(mixed.count).toBe(1);
    expect(mixed.badgeTone).toBe("warn");
    expect(mixed.active.map((item) => item.id)).toEqual(["diskSpace:local:/"]);
    expect(mixed.cantTell.map((item) => item.id)).toEqual(["memoryPressure:local:"]);
  });

  it("orders controllerFailure ahead of newer warnings and unreachable with error tone, while snoozed and cantTell controller items never turn the badge red", () => {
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
          announcedAtMs: NOW - 20_000,
          value: 7,
        }),
        alert({
          id: "controllerFailure::runner-a",
          rule: "controllerFailure",
          machineId: null,
          target: "runner-a",
          value: null,
          announcedAtMs: NOW - 120_000,
        }),
        alert({
          id: "controllerFailure::runner-c",
          rule: "controllerFailure",
          machineId: null,
          target: "runner-c",
          value: 2,
          announcedAtMs: NOW - 60_000,
        }),
      ],
      cantTell: [
        { id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" },
        {
          id: "controllerFailure::runner-b",
          rule: "controllerFailure",
          machineId: null,
          target: "runner-b",
        },
        {
          id: "machineUnreachable:local:",
          rule: "machineUnreachable",
          machineId: "local",
          target: null,
        },
        { id: "jobWaiting::", rule: "jobWaiting", machineId: null, target: null },
      ],
    };

    const result = partitionMonitorAlerts(state, NOW);
    expect(result.count).toBe(4);
    expect(result.active.map((item) => [item.id, item.target, item.value])).toEqual([
      ["controllerFailure::runner-c", "runner-c", 2],
      ["controllerFailure::runner-a", "runner-a", null],
      ["diskSpace:local:/", "/", 7],
      ["machineUnreachable:local:", null, 8],
    ]);
    expect(result.badgeTone).toBe("error");
    expect(result.cantTell.map((item) => item.id)).toEqual([
      "jobWaiting::",
      "controllerFailure::runner-b",
    ]);

    const snoozedOrCantTellController = partitionMonitorAlerts(
      {
        active: [
          alert({
            id: "diskSpace:local:/",
            rule: "diskSpace",
            target: "/",
            announcedAtMs: NOW - 20_000,
            value: 7,
          }),
          alert({
            id: "controllerFailure::snoozed",
            rule: "controllerFailure",
            machineId: null,
            target: "runner-s",
            value: null,
            announcedAtMs: NOW - 120_000,
            snoozedUntilMs: NOW + 60_000,
          }),
          alert({
            id: "controllerFailure::cant-tell",
            rule: "controllerFailure",
            machineId: null,
            target: "runner-u",
            value: null,
            announcedAtMs: NOW - 90_000,
            cantTell: true,
          }),
        ],
        cantTell: [
          {
            id: "controllerFailure::runner-b",
            rule: "controllerFailure",
            machineId: null,
            target: "runner-b",
          },
          { id: "diskSpace:other:/", rule: "diskSpace", machineId: "other", target: "/" },
          {
            id: "machineUnreachable:other:",
            rule: "machineUnreachable",
            machineId: "other",
            target: null,
          },
          { id: "jobWaiting::", rule: "jobWaiting", machineId: null, target: null },
        ],
      },
      NOW,
    );
    expect(snoozedOrCantTellController.count).toBe(1);
    expect(snoozedOrCantTellController.badgeTone).toBe("warn");
    expect(snoozedOrCantTellController.active.map((item) => item.id)).toEqual([
      "diskSpace:local:/",
    ]);
    expect(snoozedOrCantTellController.snoozed.map((item) => item.id)).toEqual([
      "controllerFailure::snoozed",
    ]);
    expect(snoozedOrCantTellController.cantTell.map((item) => item.id)).toEqual([
      "jobWaiting::",
      "machineUnreachable:other:",
      "controllerFailure::cant-tell",
      "controllerFailure::runner-b",
      "diskSpace:other:/",
    ]);

    const quietControllerOnly = partitionMonitorAlerts(
      {
        active: [
          alert({
            id: "controllerFailure::snoozed",
            rule: "controllerFailure",
            machineId: null,
            target: "runner-s",
            value: null,
            snoozedUntilMs: NOW + 60_000,
          }),
          alert({
            id: "controllerFailure::cant-tell",
            rule: "controllerFailure",
            machineId: null,
            target: "runner-u",
            value: null,
            cantTell: true,
          }),
        ],
        cantTell: [],
      },
      NOW,
    );
    expect(quietControllerOnly.count).toBe(0);
    expect(quietControllerOnly.badgeTone).toBeNull();
  });

  it("checks snooze expiry strictly against nowMs", () => {
    expect(isMonitorAlertSnoozed({ snoozedUntilMs: null }, NOW)).toBe(false);
    expect(isMonitorAlertSnoozed({ snoozedUntilMs: NOW }, NOW)).toBe(false);
    expect(isMonitorAlertSnoozed({ snoozedUntilMs: NOW + 1 }, NOW)).toBe(true);
  });
});

describe("tab routing and tone", () => {
  it("routes alerts to their matching tab and computes tone", () => {
    const machines = new Set(["local"]);
    expect(monitorAlertTargetTab({ rule: "jobWaiting", machineId: null }, machines)).toBe("ci");
    expect(monitorAlertTargetTab({ rule: "controllerFailure", machineId: null }, machines)).toBe(
      "ci",
    );
    expect(monitorAlertTargetTab({ rule: "temperature", machineId: "local" }, machines)).toBe(
      "host:local",
    );
    expect(monitorAlertTargetTab({ rule: "temperature", machineId: "missing" }, machines)).toBe(
      "overview",
    );
    expect(monitorAlertTone("machineUnreachable")).toBe("off");
    expect(monitorAlertTone("controllerFailure")).toBe("error");
    expect(monitorAlertTone("temperature")).toBe("warn");
    expect(monitorAlertManagedPath("diskSpace")).toBe("monitorAlerts.diskSpace");
  });

  it("includes only rule specs present in the server settings payload", () => {
    expect(
      supportedMonitorAlertRuleSpecs(DEFAULT_SERVER_SETTINGS.monitorAlerts).map((s) => s.rule),
    ).toEqual([
      "jobWaiting",
      "machineUnreachable",
      "controllerFailure",
      "diskSpace",
      "temperature",
      "memoryPressure",
      "cpuPressure",
    ]);
    const { controllerFailure: _omitted, ...olderServer } = DEFAULT_SERVER_SETTINGS.monitorAlerts;
    expect(supportedMonitorAlertRuleSpecs(olderServer).map((spec) => spec.rule)).toEqual([
      "jobWaiting",
      "machineUnreachable",
      "diskSpace",
      "temperature",
      "memoryPressure",
      "cpuPressure",
    ]);
    expect(supportedMonitorAlertRuleSpecs(null)).toEqual([]);
  });

  it("enforces server validation bounds for every rule", () => {
    const byRule = new Map(MONITOR_ALERT_RULE_SPECS.map((spec) => [spec.rule, spec]));
    expect(isValidMonitorAlertLimit(1, byRule.get("jobWaiting")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(0, byRule.get("jobWaiting")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(1.5, byRule.get("jobWaiting")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(1, byRule.get("machineUnreachable")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(2, byRule.get("machineUnreachable")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(0, byRule.get("controllerFailure")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(1440, byRule.get("controllerFailure")!.limits[0]!)).toBe(true);
    expect(isValidMonitorAlertLimit(-1, byRule.get("controllerFailure")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(1441, byRule.get("controllerFailure")!.limits[0]!)).toBe(false);
    expect(isValidMonitorAlertLimit(1.5, byRule.get("controllerFailure")!.limits[0]!)).toBe(false);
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
    const controllerModified: MonitorAlertSettings = {
      ...defaults,
      controllerFailure: { ...defaults.controllerFailure, minutes: 5 },
    };
    expect(monitorAlertSettingsDifferFromDefault(controllerModified, defaults)).toBe(true);
    const withoutController = supportedMonitorAlertRuleSpecs(controllerModified).filter(
      (spec) => spec.rule !== "controllerFailure",
    );
    expect(
      monitorAlertSettingsDifferFromDefault(controllerModified, defaults, withoutController),
    ).toBe(false);
  });
});
