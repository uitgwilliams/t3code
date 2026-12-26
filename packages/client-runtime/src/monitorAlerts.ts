import type { MonitorAlertRule, MonitorAlertsState } from "@t3tools/contracts/monitors";
import type { HostPressureKind } from "@t3tools/contracts/resourceTelemetry";
import type { MonitorAlertSettings } from "@t3tools/contracts/settings";

export type MonitorAlertItem = MonitorAlertsState["active"][number];
export type MonitorAlertCantTellItem = MonitorAlertsState["cantTell"][number] & {
  readonly value?: number | null;
  readonly announcedAtMs?: number;
};
export type MonitorAlertTone = "warn" | "off";

export interface MonitorAlertNumericLimit {
  readonly field: string;
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
  readonly defaultValue: number;
}
export interface MonitorAlertRuleSpec {
  readonly rule: MonitorAlertRule;
  readonly limits: ReadonlyArray<MonitorAlertNumericLimit>;
}

const num = (
  field: string,
  min: number,
  max: number,
  integer: boolean,
  defaultValue: number,
): MonitorAlertNumericLimit => ({ field, min, max, integer, defaultValue });

/** Ordered rule definitions matching server bounds; adding a future rule is one entry here. */
export const MONITOR_ALERT_RULE_SPECS: ReadonlyArray<MonitorAlertRuleSpec> = [
  { rule: "jobWaiting", limits: [num("minutes", 1, 1440, true, 15)] },
  { rule: "machineUnreachable", limits: [num("minutes", 2, 1440, true, 5)] },
  { rule: "diskSpace", limits: [num("freePercent", 1, 99, false, 10)] },
  {
    rule: "temperature",
    limits: [num("celsius", 30, 120, false, 90), num("minutes", 0, 10, true, 2)],
  },
  { rule: "memoryPressure", limits: [num("percent", 1, 99, false, 20)] },
  { rule: "cpuPressure", limits: [num("percent", 1, 99, false, 40)] },
];
const RULE_ORDER = MONITOR_ALERT_RULE_SPECS.map((spec) => spec.rule);

export const supportedMonitorAlertRuleSpecs = (
  settings: Partial<Record<MonitorAlertRule, unknown>> | null | undefined,
): ReadonlyArray<MonitorAlertRuleSpec> =>
  settings == null
    ? []
    : MONITOR_ALERT_RULE_SPECS.filter(
        ({ rule }) => Object.hasOwn(settings, rule) && settings[rule] !== undefined,
      );
// `disk` is null: `HostPressure.disk` checks T3's data/worktrees volumes without naming a mount,
// so it cannot be matched to a per-mount `diskSpace` alert `target`.
const PRESSURE_TO_RULE: Readonly<Record<HostPressureKind, MonitorAlertRule | null>> = {
  memory: "memoryPressure",
  cpu: "cpuPressure",
  disk: null,
  io: null,
};

export const monitorAlertTone = (rule: MonitorAlertRule): MonitorAlertTone =>
  rule === "machineUnreachable" ? "off" : "warn";
export const isMonitorAlertSnoozed = (a: Pick<MonitorAlertItem, "snoozedUntilMs">, nowMs: number) =>
  a.snoozedUntilMs !== null && a.snoozedUntilMs > nowMs;
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface PartitionedMonitorAlerts {
  readonly active: ReadonlyArray<MonitorAlertItem>;
  readonly snoozed: ReadonlyArray<MonitorAlertItem>;
  readonly cantTell: ReadonlyArray<MonitorAlertCantTellItem>;
  readonly count: number;
  readonly badgeTone: MonitorAlertTone | null;
}

export function partitionMonitorAlerts(
  state: MonitorAlertsState | null | undefined,
  nowMs: number,
): PartitionedMonitorAlerts {
  if (state == null) return { active: [], snoozed: [], cantTell: [], count: 0, badgeTone: null };
  const active: Array<MonitorAlertItem> = [];
  const snoozed: Array<MonitorAlertItem> = [];
  const cantTell: Array<MonitorAlertCantTellItem> = [];
  const seenIds = new Set<string>();
  for (const alert of state.active) {
    seenIds.add(alert.id);
    if (isMonitorAlertSnoozed(alert, nowMs)) {
      snoozed.push(alert);
    } else if (alert.cantTell) {
      cantTell.push({
        id: alert.id,
        rule: alert.rule,
        machineId: alert.machineId,
        target: alert.target,
        value: alert.value,
        announcedAtMs: alert.announcedAtMs,
      });
    } else {
      active.push(alert);
    }
  }
  for (const item of state.cantTell) {
    if (!seenIds.has(item.id)) {
      seenIds.add(item.id);
      cantTell.push(item);
    }
  }
  active.sort(
    (a, b) =>
      Number(monitorAlertTone(a.rule) === "off") - Number(monitorAlertTone(b.rule) === "off") ||
      b.announcedAtMs - a.announcedAtMs ||
      byId(a, b),
  );
  snoozed.sort((a, b) => (a.snoozedUntilMs ?? 0) - (b.snoozedUntilMs ?? 0) || byId(a, b));
  cantTell.sort((a, b) => RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule) || byId(a, b));
  const badgeTone =
    active.length === 0
      ? null
      : active.some((a) => monitorAlertTone(a.rule) === "warn")
        ? "warn"
        : "off";
  return { active, snoozed, cantTell, count: active.length, badgeTone };
}

export const monitorAlertTargetTab = (
  alert: Pick<MonitorAlertCantTellItem, "rule" | "machineId">,
  machineIds: ReadonlySet<string>,
) =>
  alert.rule === "jobWaiting"
    ? "ci"
    : alert.machineId !== null && machineIds.has(alert.machineId)
      ? `host:${alert.machineId}`
      : "overview";

/**
 * Suppresses host-wide `memory` and `cpu` pressure warnings covered by a fresh (`!cantTell`)
 * Monitors alert (active or snoozed) on the same host. `disk`, `io`, disabled rules, `cantTell`
 * alerts, missing permission, and older servers stay shown so no warning is lost.
 */
export function filterHostPressureKindsForMonitorAlerts(
  kinds: ReadonlyArray<HostPressureKind>,
  alerts: MonitorAlertsState | null | undefined,
  machineId = "local",
): ReadonlyArray<HostPressureKind> {
  if (alerts == null || alerts.active.length === 0) return kinds;
  const covered = new Set(
    alerts.active.filter((a) => a.machineId === machineId && !a.cantTell).map((a) => a.rule),
  );
  if (covered.size === 0) return kinds;
  return kinds.filter((k) => PRESSURE_TO_RULE[k] === null || !covered.has(PRESSURE_TO_RULE[k]!));
}

export const monitorAlertManagedPath = (rule: MonitorAlertRule) => `monitorAlerts.${rule}`;

export const isValidMonitorAlertLimit = (
  value: number | null,
  limit: Pick<MonitorAlertNumericLimit, "min" | "max" | "integer">,
): value is number =>
  value !== null &&
  Number.isFinite(value) &&
  (!limit.integer || Number.isInteger(value)) &&
  value >= limit.min &&
  value <= limit.max;

export const monitorAlertSettingsDifferFromDefault = (
  current: MonitorAlertSettings,
  defaults: MonitorAlertSettings,
): boolean =>
  supportedMonitorAlertRuleSpecs(current).some((spec) => {
    const actual = current[spec.rule] as Record<string, unknown>;
    const expected = defaults[spec.rule] as Record<string, unknown>;
    return (
      actual.enabled !== expected.enabled ||
      spec.limits.some((limit) => actual[limit.field] !== expected[limit.field])
    );
  });
