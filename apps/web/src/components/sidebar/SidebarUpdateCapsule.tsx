import { stagedUpdateLabel } from "@t3tools/client-runtime/state/server";
import { DesktopUpdateStatusIcon } from "./DesktopUpdateStatusIcon";
import { SidebarMenuItem } from "../ui/sidebar";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useSyncExternalStore } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentUpdateStatesAtom } from "~/state/server";
import { ServerUpdateErrorText, useServerUpdate } from "../ServerUpdateAction";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  describeUpdateCapsule,
  updateEverythingReadiness,
  type UpdateEverythingRow,
  formatUpdateElapsed,
  isUpdateRunMachineActive,
  RUN_STATUS_LABELS,
  resolveRestoredRetry,
  resolveUpdateRunMachineStatus,
  type UpdateEverythingMachine,
  type UpdateEverythingRun,
  type UpdateRunLocalState,
  type UpdateRunMachineView,
} from "./updateEverything.logic";
import {
  dismissSettledUpdateRunMachines,
  postponeUpdateRestart,
  retryFailedUpdateRunServers,
} from "./updateEverythingRun";

function alignUpdateNeighbors(slot: HTMLLIElement | null) {
  const row = slot?.parentElement;
  const control = slot?.querySelector(":scope > [data-sidebar-update-control]");
  if (!slot || !row || !control) return;

  // Keep the slot's width available to its container query while its control is compact.
  const stop = observeResize([slot, control], () => {
    const unusedWidth = slot.getBoundingClientRect().width - control.getBoundingClientRect().width;
    row.style.setProperty("--sidebar-update-unused-width", `${Math.max(0, unusedWidth)}px`);
  });
  return () => {
    stop();
    row.style.removeProperty("--sidebar-update-unused-width");
  };
}

export function SidebarResponsiveUpdateItem({ children }: { children: ReactNode }) {
  return (
    <SidebarMenuItem
      ref={alignUpdateNeighbors}
      data-sidebar-update=""
      className="@container/sidebar-update pointer-events-none flex min-w-8 flex-1 justify-end *:pointer-events-auto"
    >
      {children}
    </SidebarMenuItem>
  );
}

function useNow(intervalMs: number | null): number {
  const step = intervalMs ?? 60_000;
  const subscribe = (onChange: () => void) => {
    if (intervalMs === null) return () => {};
    const timer = setInterval(onChange, intervalMs);
    return () => clearInterval(timer);
  };
  return useSyncExternalStore(subscribe, () => Math.floor(Date.now() / step) * step);
}

function useUpdateRunMachineViews(
  run: UpdateEverythingRun,
  current: ReadonlyArray<UpdateEverythingMachine>,
): ReadonlyArray<UpdateRunMachineView> {
  const m = useMessages();
  const updateStates = useAtomValue(
    environmentUpdateStatesAtom(
      environmentIdsKey(run.machines.map(({ environmentId }) => environmentId)),
    ),
  );
  return run.machines.map((machine, index) => ({
    machine,
    status: resolveUpdateRunMachineStatus(machine, updateStates[index]!),
    restoredRetry: resolveRestoredRetry(machine, current, m),
  }));
}

function restartSecondsLeft(run: UpdateEverythingRun, now: number): number | null {
  return run.phase === "countdown" && run.restartAt !== null
    ? Math.max(0, Math.ceil((run.restartAt - now) / 1000))
    : null;
}

function localStatusLabel(
  run: UpdateEverythingRun,
  local: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver,
) {
  const seconds = restartSecondsLeft(run, now);
  if (seconds !== null) return resolve(msg`restarts in ${{ seconds }}s`);
  if (run.phase === "installing") return resolve(msg("restarting"));
  if (local?.status === "downloading") {
    return local.percent === null
      ? resolve(msg("downloading"))
      : resolve(msg`downloading ${{ percent: Math.floor(local.percent) }}%`);
  }
  return resolve(msg("restarts after the servers"));
}

export function SidebarUpdateCapsule({
  run,
  current,
  local,
  icon,
  onRestart,
}: {
  readonly run: UpdateEverythingRun;
  /** Every server as it is now, to rebuild the retry of a row restored after a relaunch. */
  readonly current: ReadonlyArray<UpdateEverythingMachine>;
  readonly local: UpdateRunLocalState;
  readonly icon: ReactNode;
  readonly onRestart?: () => Promise<void>;
}) {
  const machines = useUpdateRunMachineViews(run, current);
  const hasActiveMachine = machines.some(
    ({ status }) => isUpdateRunMachineActive(status) && status !== "waiting",
  );
  const now = useNow(run.phase === "countdown" ? 1_000 : hasActiveMachine ? 30_000 : null);
  const gt = useGT();
  const m = useMessages();
  const view = describeUpdateCapsule(run, machines, local, now, m);
  const updateServer = useServerUpdate();
  const failed = machines.some(({ status }) => status === "failed");
  const settled = !hasActiveMachine && run.localVersion === null;
  const restartSeconds = restartSecondsLeft(run, now);
  const compactCountdown = restartSeconds === null ? null : m(msg`${{ seconds: restartSeconds }}s`);

  const actionLabel =
    view.action === "later" ? gt`Later` : view.action === "retry" ? gt`Retry` : gt`Dismiss`;
  const runAction = () => {
    if (view.action === "later") postponeUpdateRestart();
    else if (view.action === "retry") {
      retryFailedUpdateRunServers(
        updateServer,
        new Map(
          machines.flatMap(({ machine, restoredRetry }) =>
            restoredRetry === null ? [] : [[machine.environmentId, restoredRetry] as const],
          ),
        ),
        m,
      );
    } else dismissSettledUpdateRunMachines();
  };

  return (
    <Popover>
      <div
        data-sidebar-update-control=""
        className={cn(
          "relative flex h-8 w-8 max-w-full shrink-0 items-center justify-end rounded-full bg-sidebar-control-surface text-sidebar-foreground transition-[width] duration-200 ease-out motion-reduce:transition-none @min-[5rem]/sidebar-update:w-full",
          view.tone === "slow" && "ring-1 ring-warning/40 ring-inset",
          view.tone === "failed" && "ring-1 ring-destructive/40 ring-inset",
        )}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={
                view.slow ? `${view.label} ${view.slow.status} ${view.slow.elapsed}` : view.label
              }
              className="absolute inset-0 cursor-pointer rounded-full outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
            />
          }
        />
        <span className="pointer-events-none relative hidden min-w-0 flex-1 truncate pl-3 text-xs transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none @min-[5rem]/sidebar-update:block">
          {compactCountdown !== null ? (
            // The seconds start at zero width. If the label wraps to the clipped second line,
            // the seconds fill the first line.
            <span className="flex h-lh flex-wrap overflow-hidden tabular-nums">
              <span aria-hidden="true" className="min-w-0 flex-1 overflow-hidden">
                {compactCountdown}
              </span>
              <span className="min-w-max basis-full">{view.label}</span>
            </span>
          ) : (
            <span className={cn(view.tone === "failed" && "text-destructive")}>{view.label}</span>
          )}
          {view.slow ? (
            <span className="text-warning tabular-nums"> {view.slow.elapsed}</span>
          ) : null}
        </span>
        {view.action !== null ? (
          <button
            type="button"
            className={cn(
              "relative hidden shrink-0 cursor-pointer pr-3 pl-1.5 text-xs underline decoration-muted-foreground/60 underline-offset-3 hover:decoration-current transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none @min-[5rem]/sidebar-update:block",
              // Reserve 2.25rem for the seconds and their padding.
              restartSeconds !== null &&
                "max-w-[calc(100%-2.25rem)] truncate @max-[6rem]/sidebar-update:pr-2 @max-[6rem]/sidebar-update:pl-1",
            )}
            onClick={runAction}
          >
            {actionLabel}
          </button>
        ) : null}
        <span
          className={cn(
            "pointer-events-none relative grid size-8 shrink-0 place-items-center",
            view.action !== null && "@min-[5rem]/sidebar-update:hidden",
            restartSeconds !== null &&
              "rounded-full text-xs font-medium tabular-nums ring-1 ring-current/22 ring-inset",
          )}
        >
          {compactCountdown ?? icon}
        </span>
      </div>
      <PopoverPopup side="top" align="end" padding="compact" width="sm">
        <div className="flex flex-col gap-1 text-xs">
          {run.localVersion !== null ? (
            <div className="flex items-center justify-between gap-3">
              <span>
                <T>This app</T>
              </span>
              <span className="text-muted-foreground tabular-nums">
                {localStatusLabel(run, local, now, m)}
              </span>
            </div>
          ) : onRestart ? (
            <div className="flex items-center justify-between gap-3">
              <span>
                <T>This app</T>
              </span>
              <Button size="xs" variant="outline" onClick={() => void onRestart()}>
                <T>Restart to update</T>
              </Button>
            </div>
          ) : null}
          {machines.map(({ machine, status }) => (
            <div key={machine.environmentId} className="flex min-w-0 flex-col">
              <div className="flex items-center justify-between gap-3">
                <span dir="auto" className="truncate">
                  {machine.label}
                </span>
                <span
                  className={cn(
                    "shrink-0 tabular-nums",
                    status === "failed" ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {m(RUN_STATUS_LABELS[status])}
                  {isUpdateRunMachineActive(status) && status !== "waiting"
                    ? ` ${formatUpdateElapsed(now - machine.startedAt, m)}`
                    : ""}
                </span>
              </div>
              {machine.failure !== null ? (
                <span className="break-words text-muted-foreground">
                  <ServerUpdateErrorText message={machine.failure} />
                </span>
              ) : null}
            </div>
          ))}
          {view.action !== null ? (
            <div className="mt-1 flex justify-end gap-1">
              <Button size="xs" variant="outline" onClick={runAction}>
                {actionLabel}
              </Button>
              {settled && failed && view.action !== "dismiss" ? (
                <Button size="xs" variant="ghost" onClick={dismissSettledUpdateRunMachines}>
                  <T>Dismiss</T>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function SidebarStagedUpdateCapsule({
  rows,
  canUpdate,
  onUpdate,
  onRetry,
}: {
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
  readonly canUpdate: boolean;
  readonly onUpdate: () => void;
  readonly onRetry: (row: UpdateEverythingRow) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { ready, total, allReady, waiting } = updateEverythingReadiness(rows);
  const complete = allReady && waiting === 0;
  const failed = rows.some(
    (row) => typeof row.readiness === "object" && row.readiness.status === "failed",
  );
  const showReady = ready > 0 && !failed;
  const preparing = rows.find(
    (row) => typeof row.readiness === "object" && row.readiness.status === "downloading",
  )?.readiness;
  const label = failed
    ? gt`Download failed`
    : complete
      ? gt`Ready to install`
      : ready > 0
        ? gt`${{ ready }} of ${{ total }} ready`
        : gt`Check for updates`;
  return (
    <SidebarResponsiveUpdateItem>
      <Popover
        onOpenChange={(open, details) => {
          if (open && showReady && details.reason === "trigger-press") details.cancel();
        }}
      >
        <PopoverTrigger
          openOnHover
          closeDelay={150}
          render={
            <button
              type="button"
              aria-label={label}
              data-sidebar-update-control=""
              className={cn(
                "flex h-8 min-w-8 max-w-full items-center justify-end rounded-full text-sidebar-foreground hover:bg-sidebar-row-hover",
                showReady && "bg-sidebar-control-surface",
                showReady && waiting > 0 && "ring-1 ring-inset ring-warning/45",
              )}
              onClick={showReady && canUpdate ? onUpdate : undefined}
            >
              {showReady ? (
                complete ? (
                  <span className="hidden min-w-0 truncate ps-3 pe-2 text-xs @min-[10rem]/sidebar-update:inline">
                    {label}
                  </span>
                ) : (
                  <>
                    <span className="hidden min-w-0 truncate ps-2 pe-1 text-xs @min-[5rem]/sidebar-update:inline @min-[10rem]/sidebar-update:hidden">{gt`${{ ready }} of ${{ total }}`}</span>
                    <span className="hidden min-w-0 truncate ps-3 pe-2 text-xs @min-[10rem]/sidebar-update:inline">
                      {label}
                    </span>
                  </>
                )
              ) : null}
              <span className="grid size-8 shrink-0 place-items-center">
                <DesktopUpdateStatusIcon
                  status={showReady ? "downloaded" : failed ? "background-failed" : "idle"}
                />
              </span>
            </button>
          }
        />
        <PopoverPopup side="top" align="end" padding="compact" width="sm" aria-label={label}>
          <div className="space-y-2 text-xs">
            {rows
              .filter((row) => row.app !== null || row.readiness === "mirror")
              .map((row) => (
                <div key={row.environmentId ?? "this-app"}>
                  <div className="flex justify-between gap-2">
                    <span className="min-w-0 truncate">{row.label}</span>
                    <span
                      className={cn(
                        "text-right tabular-nums",
                        row.readiness === "mirror"
                          ? "text-warning-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      {stagedUpdateLabel(row.readiness, m)}
                    </span>
                  </div>
                  {row.readiness === "mirror" ? (
                    <div className="text-muted-foreground">{row.skipped}</div>
                  ) : row.readiness?.status === "failed" ? (
                    <>
                      <div className="mt-1 break-words text-muted-foreground">
                        {row.readiness.message}
                      </div>
                      <Button
                        size="xs"
                        variant="outline"
                        className="mt-1"
                        onClick={() => onRetry(row)}
                      >
                        <T>Retry now</T>
                      </Button>
                    </>
                  ) : null}
                </div>
              ))}
            {typeof preparing === "object" ? (
              <p className="text-muted-foreground">
                {gt`Preparing ${{ version: preparing.version }} in the background. Nothing restarts until you choose Update.`}
              </p>
            ) : null}
            {canUpdate ? (
              <div className="flex justify-end">
                <Button size="xs" onClick={onUpdate}>
                  {complete ? gt`Install & restart…` : gt`Update…`}
                </Button>
              </div>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarResponsiveUpdateItem>
  );
}
