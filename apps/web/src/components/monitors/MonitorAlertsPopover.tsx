import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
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
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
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
  error: ["✕", "text-error-foreground"],
  warn: ["▲", "text-warning-foreground"],
  off: ["○", "text-muted-foreground"],
};
const PILL_TONE: Readonly<Record<MonitorAlertTone, string>> = {
  error:
    "border-error-foreground bg-(--monitor-alert-fill) text-error-foreground [--monitor-alert-fill:color-mix(in_srgb,var(--popover),var(--error)_var(--monitor-alert-tint,8%))] dark:[--monitor-alert-tint:16%]",
  warn: "border-warning-foreground bg-(--monitor-alert-fill) text-warning-foreground [--monitor-alert-fill:color-mix(in_srgb,var(--popover),var(--warning)_var(--monitor-alert-tint,8%))] dark:[--monitor-alert-tint:16%]",
  off: "border-muted-foreground bg-popover text-muted-foreground",
};
const BANNER_TONE: Readonly<Record<MonitorAlertTone, string>> = {
  error: "border-error/30 bg-error-surface",
  warn: "border-warning/30 bg-warning-surface",
  off: "bg-card",
};
const RULE_NAME: Readonly<Record<MonitorAlertRule, readonly [string, string]>> = {
  jobWaiting: [msg("Job waiting"), msg("Job waiting")],
  machineUnreachable: [msg("Machine not reachable"), msg("Machine reachability")],
  controllerFailure: [msg("CI controller failed"), msg("CI controllers")],
  diskSpace: [msg("Low disk"), msg("Disk space")],
  temperature: [msg("High temperature"), msg("Temperature")],
  memoryPressure: [msg("Memory pressure"), msg("Memory pressure")],
  cpuPressure: [msg("CPU pressure"), msg("CPU pressure")],
};

const useServerNowMinute = (environmentId: EnvironmentId | null) => {
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  return environmentId === null ? nowMs : toServerClock(environmentId, nowMs);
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
  const nowMs = useServerNowMinute(environmentId);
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
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center whitespace-nowrap rounded-full border px-0.5 text-3xs leading-none font-semibold tabular-nums",
        PILL_TONE[p.tone ?? "off"],
        p.corner && "pointer-events-none absolute -top-0.5 right-0 translate-x-1/3",
      )}
    >
      {p.count}
    </span>
  );
}

function formatAlertValue(gt: GT, rule: MonitorAlertRule, value: number | null) {
  if (value === null) return null;
  return rule === "jobWaiting" || rule === "machineUnreachable" || rule === "controllerFailure"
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
    rule === "jobWaiting" || rule === "controllerFailure"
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
  const serverNowMs = useServerNowMinute(p.alerts.environmentId);
  const nowMs = p.nowMs ?? serverNowMs;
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
        BANNER_TONE[tone],
      )}
    >
      <span aria-hidden className={cn("shrink-0 font-semibold", glyphClass)}>
        {glyph}
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">{alertHeadline(gt, m, top)}</p>
        <p className="wrap-anywhere text-foreground/75">{gt`${{ where }} · Since ${{ since }}`}</p>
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

type AlertActionKind = "snooze" | "unsnooze";
type AlertAction = {
  readonly kind: AlertActionKind;
  readonly attempt: symbol;
  readonly detached: boolean;
  readonly failed: boolean;
};

const EMPTY_ACTIONS: ReadonlyMap<string, AlertAction> = new Map();

function hasActionRow(alerts: MonitorAlertsView, id: string, kind: AlertActionKind) {
  return (kind === "snooze" ? alerts.active : alerts.snoozed).some((item) => item.id === id);
}

function ActionError({ kind }: { readonly kind: AlertActionKind }) {
  const gt = useGT();
  return (
    <p role="alert" className="wrap-anywhere text-destructive">
      {kind === "snooze" ? gt`Could not snooze alert` : gt`Could not unsnooze alert`}
    </p>
  );
}

type PopoverProps = {
  readonly alerts: MonitorAlertsView;
  readonly machines: ReadonlyArray<MonitorMachineLabel>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onViewTab: (tab: string) => void;
  readonly canSnooze?: boolean;
  readonly actions?: ReadonlyMap<string, AlertAction>;
  readonly nowMs: number;
  readonly onAction?: (id: string, kind: AlertActionKind) => void;
  readonly onOpenSettings?: () => void;
};

export function MonitorAlertsPopoverView(p: PopoverProps) {
  const gt = useGT();
  const m = useMessages();
  const fmt = useClientSettings((s) => s.timestampFormat);
  if (!p.alerts.supported) return null;
  const labels = new Map(p.machines.map((x) => [x.id, x.label]));
  const machineIds = new Set(labels.keys());
  const actions = p.actions ?? EMPTY_ACTIONS;
  const rowError = (id: string, kind: AlertActionKind) => {
    const action = actions.get(id);
    return (
      action?.failed && !action.detached && action.kind === kind && <ActionError kind={kind} />
    );
  };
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
          {Array.from(actions, ([id, action]) =>
            action.failed && (action.detached || !hasActionRow(p.alerts, id, action.kind)) ? (
              <ActionError key={id} kind={action.kind} />
            ) : null,
          )}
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
                            disabled={actions.get(item.id)?.failed === false}
                            onClick={() => p.onAction?.(item.id, "snooze")}
                          >
                            {gt`Snooze 1 h`}
                          </Button>
                        )}
                      </div>
                      {rowError(item.id, "snooze")}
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
                        {rowError(item.id, "unsnooze")}
                      </div>
                      {p.canSnooze && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={actions.get(item.id)?.failed === false}
                          onClick={() => p.onAction?.(item.id, "unsnooze")}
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
  const nowMs = useServerNowMinute(environmentId);
  const canSnooze = useAtomValue(
    serverEnvironment.snoozeMonitorAlert.permissionAtom(environmentId),
  );
  const snooze = useAtomCommand(serverEnvironment.snoozeMonitorAlert, { reportFailure: false });
  const unsnooze = useAtomCommand(serverEnvironment.unsnoozeMonitorAlert, { reportFailure: false });
  const [actions, setActions] = useState(EMPTY_ACTIONS);
  if (!props.open || !props.alerts.supported) {
    if (actions.size > 0) setActions(EMPTY_ACTIONS);
  } else {
    const moved = [...actions].filter(
      ([id, action]) => !action.detached && !hasActionRow(props.alerts, id, action.kind),
    );
    if (moved.length > 0) {
      const next = new Map(actions);
      for (const [id, action] of moved) next.set(id, { ...action, detached: true });
      setActions(next);
    }
  }

  const run = async (id: string, kind: AlertActionKind) => {
    const attempt = Symbol();
    setActions((current) =>
      new Map(current).set(id, { kind, attempt, detached: false, failed: false }),
    );
    const result = await (kind === "snooze" ? snooze : unsnooze)({ environmentId, input: { id } });
    const failed = AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result);
    setActions((current) => {
      const action = current.get(id);
      if (action?.attempt !== attempt) return current;
      const next = new Map(current);
      if (failed) next.set(id, { ...action, failed });
      else next.delete(id);
      return next;
    });
  };

  return (
    <MonitorAlertsPopoverView
      {...props}
      canSnooze={canSnooze}
      actions={actions}
      nowMs={nowMs}
      onAction={(id, kind) => void run(id, kind)}
    />
  );
}
