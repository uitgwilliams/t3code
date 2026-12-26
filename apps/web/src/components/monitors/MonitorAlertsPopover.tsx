import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  monitorAlertTargetTab,
  monitorAlertTone,
  partitionMonitorAlerts,
  type MonitorAlertCantTellItem,
  type MonitorAlertItem,
  type MonitorAlertTone,
  type PartitionedMonitorAlerts,
} from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MonitorAlertRule, MonitorAlertsState } from "@t3tools/contracts/monitors";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { BellIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { formatFixed } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { useMonitorsAccess } from "./monitors.logic";

export type MonitorMachineLabel = { readonly id: string; readonly label: string };
export type MonitorAlertsView = PartitionedMonitorAlerts & {
  readonly environmentId: EnvironmentId | null;
  readonly connected: boolean;
  readonly supported: boolean;
  readonly state: MonitorAlertsState | null;
};
type GT = ReturnType<typeof useGT>;
type Messages = ReturnType<typeof useMessages>;

const EMPTY_ALERTS_ATOM = Atom.make(AsyncResult.initial<MonitorAlertsState | null>());
const GLYPH: Readonly<Record<MonitorAlertTone, readonly [string, string]>> = {
  warn: ["▲", "text-warning-foreground"],
  off: ["○", "text-muted-foreground"],
};
const RULE_NAME: Readonly<Record<MonitorAlertRule, readonly [string, string]>> = {
  jobWaiting: [msg("Job waiting"), msg("Job waiting")],
  machineUnreachable: [msg("Machine not reachable"), msg("Machine reachability")],
  diskSpace: [msg("Low disk"), msg("Disk space")],
  temperature: [msg("High temperature"), msg("Temperature")],
  memoryPressure: [msg("Memory pressure"), msg("Memory pressure")],
  cpuPressure: [msg("CPU pressure"), msg("CPU pressure")],
};

/** Reads `monitors.subscribeAlerts` without starting the 2-second monitors feed. */
export function useMonitorAlertsForEnvironment(
  environmentId: EnvironmentId | null,
  connected: boolean,
): MonitorAlertsView {
  const result = useAtomValue(
    environmentId === null
      ? EMPTY_ALERTS_ATOM
      : serverEnvironment.monitorAlerts({ environmentId, input: {} }),
  );
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const state = connected ? AsyncResult.getOrElse(result, () => null) : null;
  return {
    environmentId,
    connected,
    supported: state !== null,
    state,
    ...partitionMonitorAlerts(state, nowMs),
  };
}

export function useMonitorAlerts(): MonitorAlertsView {
  const { environmentId, connected } = useMonitorsAccess();
  return useMonitorAlertsForEnvironment(environmentId, connected);
}

export function MonitorAlertCountBadge(p: {
  readonly count: number;
  readonly tone: MonitorAlertTone | null;
  readonly corner?: boolean;
}) {
  if (p.count <= 0) return null;
  const badge = (
    <Badge aria-hidden size="sm" variant={p.tone === "warn" ? "warning" : "secondary"}>
      {p.count}
    </Badge>
  );
  return p.corner ? (
    <span className="pointer-events-none absolute -top-1 -right-1">{badge}</span>
  ) : (
    badge
  );
}

export function reportMonitorAlertActionFailure(
  kind: "snooze" | "unsnooze",
  result: AsyncResult.AsyncResult<unknown, unknown>,
  gt: GT,
  m: Messages,
) {
  if (!AsyncResult.isFailure(result) || isAtomCommandInterrupted(result)) return;
  const detail = atomCommandFailureMessage(result, m);
  toastManager.add({
    type: "error",
    title: kind === "snooze" ? gt`Could not snooze alert` : gt`Could not unsnooze alert`,
    ...(detail ? { description: detail } : {}),
  });
}

function formatAlertValue(gt: GT, rule: MonitorAlertRule, value: number | null) {
  if (value === null) return null;
  return rule === "jobWaiting" || rule === "machineUnreachable"
    ? gt`${{ minutes: Math.round(value) }} min`
    : rule === "diskSpace"
      ? gt`${{ percent: formatFixed(value, 0) }}% free`
      : rule === "temperature"
        ? gt`${{ celsius: formatFixed(value, 0) }} °C`
        : gt`${{ percent: formatFixed(value, 0) }}%`;
}

function alertHeadline(
  gt: GT,
  m: Messages,
  { rule, value }: Pick<MonitorAlertItem, "rule" | "value">,
) {
  const name = m(RULE_NAME[rule][0]);
  const formatted = formatAlertValue(gt, rule, value);
  return formatted === null ? name : `${name} (${formatted})`;
}

function alertWhere(
  gt: GT,
  { rule, machineId, target }: Pick<MonitorAlertCantTellItem, "rule" | "machineId" | "target">,
  labels: ReadonlyMap<string, string>,
) {
  const host =
    rule === "jobWaiting"
      ? gt`CI`
      : machineId === null
        ? gt`Server`
        : (labels.get(machineId) ?? machineId);
  return target === null ? host : `${host} · ${target}`;
}

const formatTime = (ms: number, fmt: TimestampFormat, nowMs: number, m: Messages, up = false) =>
  (up ? formatUpcomingTimestamp : formatDayAwareTimestamp)(
    new Date(ms).toISOString(),
    fmt,
    nowMs,
    undefined,
    m,
  );

export function MonitorOverviewAlertBanner(p: {
  readonly alerts: MonitorAlertsView;
  readonly machines: ReadonlyArray<MonitorMachineLabel>;
  readonly onViewTab: (tab: string) => void;
  readonly onOpenAlerts: () => void;
  readonly nowMs?: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const fmt = useClientSettings((s) => s.timestampFormat);
  const nowMinute = useNowMinute();
  const nowMs = p.nowMs ?? Date.parse(`${nowMinute}:00Z`);
  const top = p.alerts.active[0];
  if (!top) return null;
  const labels = new Map(p.machines.map((x) => [x.id, x.label]));
  const tone = monitorAlertTone(top.rule);
  const [glyph, glyphClass] = GLYPH[tone];
  const more = p.alerts.active.length - 1;
  const where = alertWhere(gt, top, labels);
  const since = formatTime(top.announcedAtMs, fmt, nowMs, m);
  const onAction = () =>
    more > 0 ? p.onOpenAlerts() : p.onViewTab(monitorAlertTargetTab(top, new Set(labels.keys())));
  return (
    <div
      role="status"
      className={cn(
        "flex items-center gap-2.5 rounded-xl border px-3 py-2 text-xs",
        tone === "warn" ? "border-warning/30 bg-warning-surface" : "bg-card",
      )}
    >
      <span aria-hidden className={cn("shrink-0 font-semibold", glyphClass)}>
        {glyph}
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">{alertHeadline(gt, m, top)}</p>
        <p className="wrap-anywhere text-muted-foreground">{gt`${{ where }} · Since ${{ since }}`}</p>
      </div>
      <Button size="xs" variant="ghost" onClick={onAction}>
        {more > 0 ? (
          gt`${{ count: more }} more`
        ) : (
          <T context="verb, opens the tab for an alert">View</T>
        )}
      </Button>
    </div>
  );
}

type PopoverProps = {
  readonly alerts: MonitorAlertsView;
  readonly machines: ReadonlyArray<MonitorMachineLabel>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onViewTab: (tab: string) => void;
  readonly canSnooze: boolean;
  readonly busyId: string | null;
  readonly nowMs: number;
  readonly onSnooze: (id: string) => void;
  readonly onUnsnooze: (id: string) => void;
  readonly onOpenSettings?: () => void;
};

export function MonitorAlertsPopoverView(p: PopoverProps) {
  const gt = useGT();
  const m = useMessages();
  const fmt = useClientSettings((s) => s.timestampFormat);
  if (!p.alerts.supported) return null;
  const labels = new Map(p.machines.map((x) => [x.id, x.label]));
  const machineIds = new Set(labels.keys());
  const label =
    p.alerts.count > 0 ? gt`Alerts, ${{ count: p.alerts.count }} active` : gt`Alerts, none`;

  return (
    <Popover open={p.open} onOpenChange={p.onOpenChange}>
      <span className="relative inline-flex shrink-0">
        <PopoverTrigger
          render={
            <Button variant="ghost" size="icon-sm" aria-label={label} title={label}>
              <BellIcon />
            </Button>
          }
        />
        <MonitorAlertCountBadge count={p.alerts.count} tone={p.alerts.badgeTone} corner />
      </span>
      <PopoverPopup side="bottom" align="end" padding="compact" width="md">
        <div className="space-y-2 text-xs">
          <PopoverTitle>{gt`Alerts`}</PopoverTitle>
          {p.alerts.active.length === 0 ? (
            <div className="py-2 text-muted-foreground">
              <p className="font-medium text-foreground">{gt`No active alerts`}</p>
              {p.alerts.snoozed.length === 0 && p.alerts.cantTell.length === 0 && (
                <p className="mt-0.5">{gt`Everything watched is within its limits.`}</p>
              )}
            </div>
          ) : (
            <ul className="divide-y divide-border/60">
              {p.alerts.active.map((item) => {
                const [glyph, glyphClass] = GLYPH[monitorAlertTone(item.rule)];
                const where = alertWhere(gt, item, labels);
                const since = formatTime(item.announcedAtMs, fmt, p.nowMs, m);
                return (
                  <li key={item.id} className="flex gap-2 py-2 first:pt-0">
                    <span aria-hidden className={cn("mt-0.5 shrink-0 font-semibold", glyphClass)}>
                      {glyph}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="font-medium text-foreground">{alertHeadline(gt, m, item)}</p>
                      <p className="wrap-anywhere text-muted-foreground">{gt`${{ where }} · Since ${{ since }}`}</p>
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            p.onOpenChange(false);
                            p.onViewTab(monitorAlertTargetTab(item, machineIds));
                          }}
                        >
                          <T context="verb, opens the tab for an alert">View</T>
                        </Button>
                        {p.canSnooze && (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={p.busyId === item.id}
                            onClick={() => p.onSnooze(item.id)}
                          >
                            {gt`Snooze 1 h`}
                          </Button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {p.alerts.snoozed.length > 0 && (
            <section className="border-t border-border/60 pt-2">
              <h3 className="mb-1 font-medium text-muted-foreground">{gt`Snoozed`}</h3>
              <ul className="space-y-1.5">
                {p.alerts.snoozed.map((item) => {
                  const where = alertWhere(gt, item, labels);
                  const until =
                    item.snoozedUntilMs === null
                      ? ""
                      : formatTime(item.snoozedUntilMs, fmt, p.nowMs, m, true);
                  return (
                    <li
                      key={item.id}
                      className="flex items-start justify-between gap-2 text-muted-foreground"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{alertHeadline(gt, m, item)}</p>
                        <p className="wrap-anywhere">
                          {until ? gt`${{ where }} · Until ${{ until }}` : where}
                        </p>
                      </div>
                      {p.canSnooze && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={p.busyId === item.id}
                          onClick={() => p.onUnsnooze(item.id)}
                        >
                          <T context="verb, cancels an alert snooze">Undo</T>
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {p.alerts.cantTell.length > 0 && (
            <section className="border-t border-border/60 pt-2 text-muted-foreground">
              <h3 className="mb-1 font-medium">{gt`Can't check right now`}</h3>
              <ul className="space-y-1">
                {p.alerts.cantTell.map((item) => {
                  const lastValue =
                    item.announcedAtMs !== undefined
                      ? formatAlertValue(gt, item.rule, item.value ?? null)
                      : null;
                  const since =
                    item.announcedAtMs !== undefined
                      ? formatTime(item.announcedAtMs, fmt, p.nowMs, m)
                      : null;
                  return (
                    <li key={item.id} className="flex items-baseline gap-1.5">
                      <span aria-hidden className="shrink-0">
                        ○
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="wrap-anywhere">
                          {gt`${{ rule: m(RULE_NAME[item.rule][1]) }} · ${{ where: alertWhere(gt, item, labels) }}`}
                        </p>
                        {since !== null && (
                          <p className="wrap-anywhere">
                            {lastValue !== null
                              ? gt`Last known: ${{ value: lastValue }} · Since ${{ since }}`
                              : gt`Last known · Since ${{ since }}`}
                          </p>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {p.onOpenSettings && (
            <div className="-mx-2 flex flex-col border-t border-border/60 pt-1.5">
              <Button
                variant="ghost"
                size="compact"
                onClick={() => {
                  p.onOpenChange(false);
                  p.onOpenSettings?.();
                }}
              >
                <SettingsIcon />
                <T>Alert settings</T>
              </Button>
            </div>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function MonitorAlertsPopover({
  environmentId,
  ...props
}: Pick<
  PopoverProps,
  "alerts" | "machines" | "open" | "onOpenChange" | "onViewTab" | "onOpenSettings"
> & {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const canSnooze = useAtomValue(
    serverEnvironment.snoozeMonitorAlert.permissionAtom(environmentId),
  );
  const snooze = useAtomCommand(serverEnvironment.snoozeMonitorAlert, { reportFailure: false });
  const unsnooze = useAtomCommand(serverEnvironment.unsnoozeMonitorAlert, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);
  const run = async (id: string, kind: "snooze" | "unsnooze") => {
    setBusyId(id);
    const result = await (kind === "snooze" ? snooze : unsnooze)({ environmentId, input: { id } });
    setBusyId((current) => (current === id ? null : current));
    reportMonitorAlertActionFailure(kind, result, gt, m);
  };
  return (
    <MonitorAlertsPopoverView
      {...props}
      canSnooze={canSnooze}
      busyId={busyId}
      nowMs={nowMs}
      onSnooze={(id) => void run(id, "snooze")}
      onUnsnooze={(id) => void run(id, "unsnooze")}
    />
  );
}
