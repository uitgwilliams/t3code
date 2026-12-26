import type { MonitorAlertRule, MonitorAlertsState } from "@t3tools/contracts/monitors";
import type { HostPressureKind } from "@t3tools/contracts/resourceTelemetry";

export type MonitorAlertItem = MonitorAlertsState["active"][number];
export type MonitorAlertCantTellItem = MonitorAlertsState["cantTell"][number] & {
  readonly value?: number | null;
  readonly announcedAtMs?: number;
};
export type MonitorAlertTone = "warn" | "off";

const RULE_ORDER: ReadonlyArray<MonitorAlertRule> = [
  "jobWaiting",
  "machineUnreachable",
  "diskSpace",
  "temperature",
  "memoryPressure",
  "cpuPressure",
];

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
 * Suppresses host-wide `cpu` warnings covered by a fresh (`!cantTell`) `cpuPressure` alert on the
 * same host. `memory` (which can reflect an agents cgroup limit), `disk`, `io`, `cantTell`, and
 * unavailable alerts stay shown so no warning is lost.
 */
export function filterHostPressureKindsForMonitorAlerts(
  kinds: ReadonlyArray<HostPressureKind>,
  alerts: MonitorAlertsState | null | undefined,
  machineId = "local",
): ReadonlyArray<HostPressureKind> {
  return kinds.includes("cpu") &&
    alerts?.active.some((a) => a.rule === "cpuPressure" && a.machineId === machineId && !a.cantTell)
    ? kinds.filter((k) => k !== "cpu")
    : kinds;
}
