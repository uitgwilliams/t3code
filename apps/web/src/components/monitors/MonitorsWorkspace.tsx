import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MonitorMachine,
  MonitorsFeedState,
  MonitorsSnapshot,
} from "@t3tools/contracts/monitors";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import {
  ActivityIcon,
  ArrowLeftIcon,
  Maximize2Icon,
  PanelRightIcon,
  PictureInPicture2Icon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { useMonitorUptime } from "./machineDetail.logic";
import { MonitorAlertSettings } from "./MonitorAlertSettings";
import {
  MonitorAlertsPopover,
  MonitorOverviewAlertBanner,
  useMonitorAlertsForEnvironment,
  type MonitorAlertsView,
} from "./MonitorAlertsPopover";
import { MonitorCiOverviewCard } from "./MonitorCiOverviewCard";
import { MonitorCiTab } from "./MonitorCiTab";
import { MonitorMachineDetail } from "./MonitorMachineDetail";
import {
  MonitorEnvironmentContext,
  monitorStatus,
  resolveMonitorTab,
  useMonitorNowSecond,
} from "./monitors.logic";

const EMPTY_MACHINES: MonitorsSnapshot["machines"] = [];
const EMPTY_FEED_ATOM = Atom.make(AsyncResult.initial<MonitorsFeedState>());

function ReadingSkeleton() {
  return <Skeleton className="h-28 w-full" />;
}

function MachineHeading({ machine, connected }: { machine: MonitorMachine; connected: boolean }) {
  const gt = useGT();
  const status = monitorStatus(machine, connected);
  const now = useMonitorNowSecond();
  const age =
    machine.latest === null
      ? null
      : Math.floor(Math.max(machine.ageMs ?? 0, now - machine.latest.sampledAtMs) / 1000);
  const reasons = {
    "binary-unavailable": gt`The resource monitor is unavailable on this server.`,
    "spawn-failed": gt`The resource monitor could not start.`,
    "collector-exited": gt`The resource monitor stopped.`,
    "invalid-sample": gt`The resource monitor sent an invalid reading.`,
    "unsupported-version": gt`The resource monitor needs an update.`,
    "sample-timeout": gt`The resource monitor did not send a reading in time.`,
  };
  const labels = {
    starting: gt`Starting`,
    live: gt`Live`,
    stale: gt`Stale`,
    unavailable: gt`Unavailable`,
    disconnected: gt`Server disconnected`,
  };

  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 break-words text-sm font-semibold">{machine.label}</h2>
        <Badge variant="outline">
          <span aria-hidden>{status === "live" ? "●" : status === "stale" ? "◐" : "○"}</span>
          {labels[status]}
        </Badge>
      </header>
      {age !== null && (
        <p className="mt-1 text-xs text-muted-foreground">{gt`Last reading ${{ age }} s ago`}</p>
      )}
      {connected && machine.reason && (
        <p className="mt-1 text-xs text-muted-foreground">{reasons[machine.reason]}</p>
      )}
      {status === "starting" && (
        <div className="mt-4">
          <ReadingSkeleton />
        </div>
      )}
    </>
  );
}

function MachineCard({ machine, connected }: { machine: MonitorMachine; connected: boolean }) {
  const gt = useGT();
  const sample = machine.latest;
  const uptime = useMonitorUptime(sample?.uptimeSec);
  const disk = sample?.disks.find(({ mount }) => mount === "/") ?? sample?.disks[0];
  const status = monitorStatus(machine, connected);
  const rate = (value: number | null | undefined) =>
    value == null ? null : gt`${{ rate: formatBytes(value) }}/s`;
  const used = (value: { usedBytes: number; totalBytes: number } | undefined) =>
    value && value.totalBytes > 0
      ? `${formatBytes(value.usedBytes)} / ${formatBytes(value.totalBytes)}`
      : null;
  const readings = [
    [
      gt`CPU`,
      sample?.cpu.utilization == null ? null : `${Math.round(sample.cpu.utilization * 100)}%`,
    ],
    [gt`Memory`, used(sample?.memory)],
    [gt`Disk`, used(disk)],
    [gt`Download`, rate(sample?.network?.rxBytesPerSec)],
    [gt`Upload`, rate(sample?.network?.txBytesPerSec)],
    [
      gt`Temperature`,
      sample?.cpu.packageTempC == null ? null : `${Math.round(sample.cpu.packageTempC)} °C`,
    ],
    [gt`Load`, sample?.loadAvg?.map((value) => value.toFixed(2)).join(" / ")],
    [gt`Uptime`, uptime],
  ];
  return (
    <article className="min-w-0 rounded-xl border bg-card p-4 text-card-foreground">
      <MachineHeading machine={machine} connected={connected} />
      {sample && (
        <dl className="mt-4 grid grid-cols-2 gap-x-3 gap-y-3 border-t pt-3 text-xs">
          {readings.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-muted-foreground">{label}</dt>
              <dd
                className={
                  status === "live" && value != null ? "tabular-nums" : "text-muted-foreground"
                }
              >
                {value ?? gt`Not available`}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}

interface Props {
  tab: string;
  onTab: (tab: string) => void;
  expanded: boolean;
  onClose: () => void;
  onSwitch: (() => void) | undefined;
  /** Moves Monitors to its own window. */
  onPopOut?: (() => void) | undefined;
  /** Set only in that window: moves Monitors back beside the main window's page. */
  onDock?: (() => void) | undefined;
}

export function MonitorReadings({
  environmentId,
  connected,
  tab,
  onTab,
  feed,
  alerts,
  onOpenAlerts,
  settingsOpen = false,
  onCloseSettings,
}: Pick<Props, "tab" | "onTab"> & {
  environmentId: EnvironmentId;
  connected: boolean;
  feed: AsyncResult.AsyncResult<MonitorsFeedState, unknown>;
  alerts: MonitorAlertsView;
  onOpenAlerts: () => void;
  settingsOpen?: boolean;
  onCloseSettings?: () => void;
}) {
  const gt = useGT();
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const registerTab = (value: string) => (element: HTMLButtonElement | null) => {
    if (element) tabRefs.current.set(value, element);
    else tabRefs.current.delete(value);
  };
  const snapshot = AsyncResult.getOrElse(feed, () => null);
  const machines = snapshot?.machines ?? EMPTY_MACHINES;
  const selected = resolveMonitorTab(tab, machines);
  const machine = machines.find(({ id }) => selected === `host:${id}`);
  const openTabFromOverview = (next: string) => {
    // Overview content unmounts when switching tabs, so focus moves to the opened tab first.
    if (next !== selected) tabRefs.current.get(next)?.focus();
    onTab(next);
  };
  return (
    <MonitorEnvironmentContext value={environmentId}>
      <nav aria-label={gt`Monitor views`} className="overflow-x-auto border-b px-3 py-2">
        <ToggleGroup
          value={settingsOpen ? [] : [selected]}
          onValueChange={([next]) => {
            if (next) onTab(next);
          }}
        >
          <ToggleGroupItem ref={registerTab("overview")} value="overview">
            <T>Overview</T>
          </ToggleGroupItem>
          {machines.map(({ id, label }) => (
            <ToggleGroupItem key={id} ref={registerTab(`host:${id}`)} value={`host:${id}`}>
              {label}
            </ToggleGroupItem>
          ))}
          <ToggleGroupItem ref={registerTab("ci")} value="ci">
            <T>CI</T>
          </ToggleGroupItem>
        </ToggleGroup>
      </nav>
      <div className="@container min-h-0 flex-1 overflow-auto">
        <div className="p-3">
          {settingsOpen ? (
            <MonitorAlertSettings
              environmentId={environmentId}
              connected={connected}
              autoFocusBack
              onBack={() => {
                tabRefs.current.get(selected)?.focus();
                onCloseSettings?.();
              }}
            />
          ) : selected === "ci" ? (
            <MonitorCiTab
              ci={snapshot?.ci ?? null}
              connected={connected}
              failed={feed._tag === "Failure"}
            />
          ) : machine ? (
            <MonitorMachineDetail
              key={machine.id}
              machine={machine}
              header={<MachineHeading machine={machine} connected={connected} />}
              stale={monitorStatus(machine, connected) !== "live"}
            />
          ) : (
            <div className="grid gap-3">
              <MonitorOverviewAlertBanner
                alerts={alerts}
                machines={machines}
                onViewTab={openTabFromOverview}
                onOpenAlerts={onOpenAlerts}
              />
              <MonitorCiOverviewCard
                ci={snapshot?.ci ?? null}
                connected={connected}
                failed={feed._tag === "Failure"}
                onOpen={() => openTabFromOverview("ci")}
              />
              {machines.length ? (
                <div className="grid gap-3 @[820px]:grid-cols-2">
                  {machines.map((machine) => (
                    <MachineCard key={machine.id} machine={machine} connected={connected} />
                  ))}
                </div>
              ) : !connected || feed._tag === "Failure" ? (
                <p className="text-sm text-muted-foreground">
                  {connected ? gt`Monitor readings are unavailable.` : gt`Server disconnected`}
                </p>
              ) : feed._tag === "Initial" ? (
                <div aria-label={gt`Starting`} aria-busy="true">
                  <ReadingSkeleton />
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  <T>No machines reported.</T>
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </MonitorEnvironmentContext>
  );
}

export function MonitorsWorkspace({
  environmentId,
  connected,
  expanded,
  onClose,
  onSwitch,
  onPopOut,
  onDock,
  tab,
  onTab,
}: Props & {
  environmentId: EnvironmentId | null;
  connected: boolean;
}) {
  const gt = useGT();
  const alerts = useMonitorAlertsForEnvironment(environmentId, connected);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [settingsEnvironmentId, setSettingsEnvironmentId] = useState<EnvironmentId | null>(null);
  if (
    settingsEnvironmentId !== null &&
    environmentId !== null &&
    settingsEnvironmentId !== environmentId
  ) {
    setSettingsEnvironmentId(null);
  }
  const settingsOpen = environmentId !== null && settingsEnvironmentId === environmentId;
  if (alertsOpen && !alerts.supported) setAlertsOpen(false);
  const feed = useAtomValue(
    environmentId === null
      ? EMPTY_FEED_ATOM
      : serverEnvironment.monitorsFeed({ environmentId, input: {} }),
  );
  const machines = AsyncResult.getOrElse(feed, () => null)?.machines ?? EMPTY_MACHINES;
  const selectTab = (next: string) => {
    setSettingsEnvironmentId(null);
    onTab(next);
  };
  const action = (label: string, icon: ReactNode, onClick: () => void) => (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} onClick={onClick}>
      {icon}
    </Button>
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
      <header
        className={cn(
          // Every place this header is drawn reaches the window's top right corner.
          "flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b px-3 wco:pr-(--workspace-native-controls-inset)",
          (expanded || onDock) && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          // The pop-out has no title bar of its own, so this header moves the window.
          onDock && "drag-region",
        )}
      >
        {expanded && action(gt`Back`, <ArrowLeftIcon />, onClose)}
        <ActivityIcon aria-hidden className="size-4 text-muted-foreground" />
        <h1 className="mr-auto text-sm font-semibold">
          <T>Monitors</T>
        </h1>
        {environmentId ? (
          <MonitorAlertsPopover
            key={environmentId}
            environmentId={environmentId}
            alerts={alerts}
            machines={machines}
            open={alertsOpen}
            onOpenChange={setAlertsOpen}
            onViewTab={selectTab}
            onOpenSettings={() => setSettingsEnvironmentId(environmentId)}
          />
        ) : null}
        {onPopOut && action(gt`Pop out Monitors`, <PictureInPicture2Icon />, onPopOut)}
        {onDock && action(gt`Dock Monitors`, <PanelRightIcon />, onDock)}
        {onSwitch &&
          action(
            expanded ? gt`Dock Monitors` : gt`Expand Monitors`,
            expanded ? <PanelRightIcon /> : <Maximize2Icon />,
            onSwitch,
          )}
        {!expanded && action(gt`Close Monitors`, <XIcon />, onClose)}
      </header>
      {environmentId ? (
        <MonitorReadings
          environmentId={environmentId}
          connected={connected}
          tab={tab}
          onTab={selectTab}
          feed={feed}
          alerts={alerts}
          onOpenAlerts={() => setAlertsOpen(true)}
          settingsOpen={settingsOpen}
          onCloseSettings={() => setSettingsEnvironmentId(null)}
        />
      ) : (
        <p className="p-4 text-sm text-muted-foreground">
          <T>Monitors are unavailable for this connection.</T>
        </p>
      )}
    </div>
  );
}
