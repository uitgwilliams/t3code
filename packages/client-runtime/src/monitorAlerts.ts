import type { MonitorAlertRule, MonitorAlertsState } from "@t3tools/contracts/monitors";
import type { MonitorAlertSettings } from "@t3tools/contracts/settings";

export type MonitorAlertItem = MonitorAlertsState["active"][number];
export type MonitorAlertCantTellItem = MonitorAlertsState["cantTell"][number] & {
  readonly value?: number | null;
  readonly announcedAtMs?: number;
};
export type MonitorAlertTone = "error" | "warn" | "off";
const TONE_RANK: Readonly<Record<MonitorAlertTone, number>> = { error: 0, warn: 1, off: 2 };

export interface MonitorAlertNumericLimit<Field extends string = string> {
  readonly field: Field;
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
  readonly defaultValue: number;
}
export interface MonitorAlertRuleSpec {
  readonly rule: MonitorAlertRule;
  readonly limits: ReadonlyArray<MonitorAlertNumericLimit>;
}

const num = <const Field extends string>(
  field: Field,
  min: number,
  max: number,
  integer: boolean,
  defaultValue: number,
): MonitorAlertNumericLimit<Field> => ({ field, min, max, integer, defaultValue });

const RULE_LIMITS = {
  jobWaiting: [num("minutes", 1, 1440, true, 15)],
  machineUnreachable: [num("minutes", 2, 1440, true, 5)],
  controllerFailure: [num("minutes", 0, 1440, true, 0)],
  diskSpace: [num("freePercent", 1, 99, false, 10)],
  temperature: [num("celsius", 30, 120, false, 90), num("minutes", 0, 10, true, 2)],
  memoryPressure: [num("percent", 1, 99, false, 20)],
  cpuPressure: [num("percent", 1, 99, false, 40)],
} as const satisfies {
  readonly [R in MonitorAlertRule | keyof MonitorAlertSettings]: ReadonlyArray<
    MonitorAlertNumericLimit<Exclude<keyof MonitorAlertSettings[R], "enabled"> & string>
  >;
};
const RULE_ORDER = Object.keys(RULE_LIMITS) as ReadonlyArray<MonitorAlertRule>;
const ruleOrder = (rule: MonitorAlertRule) => RULE_ORDER.indexOf(rule);

export const MONITOR_ALERT_RULE_SPECS: ReadonlyArray<MonitorAlertRuleSpec> = RULE_ORDER.map(
  (rule) => ({ rule, limits: RULE_LIMITS[rule] }),
);

export const supportedMonitorAlertRuleSpecs = (
  settings: Partial<Record<MonitorAlertRule, unknown>> | null | undefined,
): ReadonlyArray<MonitorAlertRuleSpec> =>
  settings == null
    ? []
    : MONITOR_ALERT_RULE_SPECS.filter(
        ({ rule }) => Object.hasOwn(settings, rule) && settings[rule] !== undefined,
      );

export const monitorAlertTone = (rule: MonitorAlertRule): MonitorAlertTone =>
  rule === "controllerFailure" ? "error" : rule === "machineUnreachable" ? "off" : "warn";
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
    if (isMonitorAlertSnoozed(alert, nowMs)) snoozed.push(alert);
    else if (alert.cantTell) {
      const { id, rule, machineId, target, value, announcedAtMs } = alert;
      cantTell.push({ id, rule, machineId, target, value, announcedAtMs });
    } else active.push(alert);
  }
  for (const item of state.cantTell) {
    if (!seenIds.has(item.id)) {
      seenIds.add(item.id);
      cantTell.push(item);
    }
  }
  active.sort(
    (a, b) =>
      TONE_RANK[monitorAlertTone(a.rule)] - TONE_RANK[monitorAlertTone(b.rule)] ||
      b.announcedAtMs - a.announcedAtMs ||
      byId(a, b),
  );
  snoozed.sort((a, b) => (a.snoozedUntilMs ?? 0) - (b.snoozedUntilMs ?? 0) || byId(a, b));
  cantTell.sort((a, b) => ruleOrder(a.rule) - ruleOrder(b.rule) || byId(a, b));
  const badgeTone = active[0] ? monitorAlertTone(active[0].rule) : null;
  return { active, snoozed, cantTell, count: active.length, badgeTone };
}

export const monitorAlertTargetTab = (
  alert: Pick<MonitorAlertCantTellItem, "rule" | "machineId">,
  machineIds: ReadonlySet<string>,
) =>
  alert.rule === "jobWaiting" || alert.rule === "controllerFailure"
    ? "ci"
    : alert.machineId !== null && machineIds.has(alert.machineId)
      ? `host:${alert.machineId}`
      : "overview";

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
  current: Partial<MonitorAlertSettings>,
  defaults: MonitorAlertSettings,
  specs: ReadonlyArray<MonitorAlertRuleSpec> = supportedMonitorAlertRuleSpecs(current),
): boolean =>
  specs.some((spec) => {
    const actual = current[spec.rule] as Record<string, unknown> | undefined;
    if (actual === undefined) return false;
    const expected = defaults[spec.rule] as Record<string, unknown>;
    return (
      actual.enabled !== expected.enabled ||
      spec.limits.some((limit) => actual[limit.field] !== expected[limit.field])
    );
  });
