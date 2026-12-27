import type { MonitorAlertRule, MonitorAlertsState } from "@t3tools/contracts/monitors";

export type MonitorAlertItem = MonitorAlertsState["active"][number];
export type MonitorAlertCantTellItem = MonitorAlertsState["cantTell"][number] & {
  readonly value?: number | null;
  readonly announcedAtMs?: number;
};
export type MonitorAlertTone = "error" | "warn" | "off";
const TONE_RANK: Readonly<Record<MonitorAlertTone, number>> = { error: 0, warn: 1, off: 2 };

const RULE_ORDER = [
  "jobWaiting",
  "machineUnreachable",
  "controllerFailure",
  "diskSpace",
  "temperature",
  "memoryPressure",
  "cpuPressure",
] as const satisfies ReadonlyArray<MonitorAlertRule>;
const ruleOrder = (rule: (typeof RULE_ORDER)[number]) => RULE_ORDER.indexOf(rule);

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
