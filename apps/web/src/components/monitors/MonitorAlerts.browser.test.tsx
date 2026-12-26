import { RegistryContext } from "@effect/atom-react";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import { partitionMonitorAlerts } from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MonitorAlertsState, MonitorsFeedState } from "@t3tools/contracts/monitors";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { toastManager } from "../ui/toast";
import {
  MonitorAlertsPopover,
  MonitorAlertsPopoverView,
  MonitorOverviewAlertBanner,
  reportMonitorAlertActionFailure,
  useMonitorAlertsForEnvironment,
  type MonitorAlertsView,
} from "./MonitorAlertsPopover";
import { MonitorReadings } from "./MonitorsWorkspace";

const NOW = Date.UTC(2026, 11, 26, 15, 30, 0);
const ENV_ID = EnvironmentId.make("primary");
const MACHINES = [{ id: "local", label: "Server" }];

function makeView(state: MonitorAlertsState | null, connected = true): MonitorAlertsView {
  const effective = connected ? state : null;
  return {
    environmentId: ENV_ID,
    connected,
    supported: effective !== null,
    state: effective,
    ...partitionMonitorAlerts(effective, NOW),
  };
}

describe("MonitorAlertsPopoverView", () => {
  it("lists active, snoozed, and quiet cantTell items, gates Snooze/Undo, and toasts failures", async () => {
    using toastAdd = vi.spyOn(toastManager, "add");
    const state: MonitorAlertsState = {
      active: [
        {
          id: "jobWaiting::",
          rule: "jobWaiting",
          machineId: null,
          target: null,
          value: 18,
          announcedAtMs: NOW - 10 * 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
        {
          id: "temperature:local:",
          rule: "temperature",
          machineId: "local",
          target: null,
          value: 93,
          announcedAtMs: NOW - 5 * 60_000,
          cantTell: false,
          snoozedUntilMs: NOW + 60 * 60_000,
        },
      ],
      cantTell: [{ id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" }],
    };
    const actions: Array<string> = [];
    function Harness({ canSnooze, fail }: { canSnooze: boolean; fail?: boolean }) {
      const gt = useGT();
      const m = useMessages();
      const [open, setOpen] = useState(true);
      return (
        <MonitorAlertsPopoverView
          alerts={makeView(state)}
          machines={MACHINES}
          open={open}
          onOpenChange={setOpen}
          onViewTab={(tab) => actions.push(`tab:${tab}`)}
          canSnooze={canSnooze}
          busyId={null}
          nowMs={NOW}
          onSnooze={(id) => {
            actions.push(`snooze:${id}`);
            if (fail) {
              reportMonitorAlertActionFailure(
                "snooze",
                AsyncResult.fail(new Error("Permission denied")),
                gt,
                m,
              );
            }
          }}
          onUnsnooze={(id) => {
            actions.push(`unsnooze:${id}`);
            if (fail) {
              reportMonitorAlertActionFailure(
                "unsnooze",
                AsyncResult.fail(new Error("Server unavailable")),
                gt,
                m,
              );
            }
          }}
        />
      );
    }

    await using screen = await render(<Harness canSnooze={true} fail={true} />);
    await expect.element(screen.getByRole("button", { name: "Alerts, 1 active" })).toBeVisible();
    await expect.element(page.getByText("Job waiting (18 min)")).toBeVisible();
    await expect.element(page.getByText("High temperature (93 °C)")).toBeVisible();
    await expect.element(page.getByText("Can't check right now")).toBeVisible();
    await expect.element(page.getByText("Disk space · Server · /")).toBeVisible();

    await page.getByRole("button", { name: "Snooze 1 h" }).click();
    await page.getByRole("button", { name: "Undo" }).click();
    expect(actions).toEqual(["snooze:jobWaiting::", "unsnooze:temperature:local:"]);
    expect(toastAdd).toHaveBeenCalledWith({
      type: "error",
      title: "Could not snooze alert",
      description: "Permission denied",
    });
    expect(toastAdd).toHaveBeenCalledWith({
      type: "error",
      title: "Could not unsnooze alert",
      description: "Server unavailable",
    });
    // Failed actions report via toast only, with no inline alert banner inside the popover.
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

    await screen.rerender(<Harness canSnooze={false} />);
    await expect.element(page.getByRole("button", { name: "Snooze 1 h" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("shows 'Everything watched is within its limits.' only when all lists are empty", async () => {
    const emptyState: MonitorAlertsState = { active: [], cantTell: [] };
    const snoozedOnly: MonitorAlertsState = {
      active: [
        {
          id: "temperature:local:",
          rule: "temperature",
          machineId: "local",
          target: null,
          value: 93,
          announcedAtMs: NOW - 5 * 60_000,
          cantTell: false,
          snoozedUntilMs: NOW + 60 * 60_000,
        },
      ],
      cantTell: [],
    };
    const cantTellOnly: MonitorAlertsState = {
      active: [],
      cantTell: [{ id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" }],
    };

    const renderPopover = (state: MonitorAlertsState) => (
      <MonitorAlertsPopoverView
        alerts={makeView(state)}
        machines={MACHINES}
        open={true}
        onOpenChange={() => {}}
        onViewTab={() => {}}
        canSnooze={true}
        busyId={null}
        nowMs={NOW}
        onSnooze={() => {}}
        onUnsnooze={() => {}}
      />
    );

    await using screen = await render(renderPopover(emptyState));
    await expect.element(page.getByText("No active alerts")).toBeVisible();
    await expect.element(page.getByText("Everything watched is within its limits.")).toBeVisible();

    await screen.rerender(renderPopover(snoozedOnly));
    await expect.element(page.getByText("No active alerts")).toBeVisible();
    await expect
      .element(page.getByText("Everything watched is within its limits."))
      .not.toBeInTheDocument();

    await screen.rerender(renderPopover(cantTellOnly));
    await expect.element(page.getByText("No active alerts")).toBeVisible();
    await expect
      .element(page.getByText("Everything watched is within its limits."))
      .not.toBeInTheDocument();
  });

  it("renders nothing when alerts are unsupported or disconnected, and shows banner summary", async () => {
    const unsupported = makeView(null);
    const opened: Array<string> = [];
    const alerts = makeView({
      active: [
        {
          id: "diskSpace:local:/",
          rule: "diskSpace",
          machineId: "local",
          target: "/",
          value: 7,
          announcedAtMs: NOW - 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
        {
          id: "machineUnreachable:local:",
          rule: "machineUnreachable",
          machineId: "local",
          target: null,
          value: 6,
          announcedAtMs: NOW - 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [],
    });

    await using screen = await render(
      <>
        <MonitorAlertsPopoverView
          alerts={unsupported}
          machines={MACHINES}
          open={false}
          onOpenChange={() => {}}
          onViewTab={() => {}}
          canSnooze={true}
          busyId={null}
          nowMs={NOW}
          onSnooze={() => {}}
          onUnsnooze={() => {}}
        />
        <MonitorOverviewAlertBanner
          alerts={alerts}
          machines={MACHINES}
          onViewTab={(tab) => opened.push(`tab:${tab}`)}
          onOpenAlerts={() => opened.push("popover")}
          nowMs={NOW}
        />
      </>,
    );
    await expect.element(screen.getByRole("button", { name: /Alerts/ })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Low disk (7% free)")).toBeVisible();
    await screen.getByRole("button", { name: "1 more" }).click();
    expect(opened).toEqual(["popover"]);
  });

  it("keeps an active cantTell alert quiet without counting, colouring the bell, or showing in the banner", async () => {
    const unavailableState: MonitorAlertsState = {
      active: [
        {
          id: "diskSpace:local:/",
          rule: "diskSpace",
          machineId: "local",
          target: "/",
          value: 7,
          announcedAtMs: NOW - 10 * 60_000,
          cantTell: true,
          snoozedUntilMs: null,
        },
        {
          id: "temperature:local:",
          rule: "temperature",
          machineId: "local",
          target: null,
          value: 93,
          announcedAtMs: NOW - 5 * 60_000,
          cantTell: true,
          snoozedUntilMs: NOW + 60 * 60_000,
        },
      ],
      cantTell: [
        { id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" },
        { id: "temperature:local:", rule: "temperature", machineId: "local", target: null },
      ],
    };

    const renderBoth = (state: MonitorAlertsState) => {
      const alerts = makeView(state);
      return (
        <>
          <MonitorAlertsPopoverView
            alerts={alerts}
            machines={MACHINES}
            open={true}
            onOpenChange={() => {}}
            onViewTab={() => {}}
            canSnooze={true}
            busyId={null}
            nowMs={NOW}
            onSnooze={() => {}}
            onUnsnooze={() => {}}
          />
          <MonitorOverviewAlertBanner
            alerts={alerts}
            machines={MACHINES}
            onViewTab={() => {}}
            onOpenAlerts={() => {}}
            nowMs={NOW}
          />
        </>
      );
    };

    await using screen = await render(renderBoth(unavailableState));
    await expect.element(screen.getByRole("button", { name: "Alerts, none" })).toBeVisible();
    await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
    await expect.element(page.getByText("No active alerts")).toBeVisible();
    await expect
      .element(page.getByText("Everything watched is within its limits."))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Can't check right now")).toBeVisible();
    await expect.element(page.getByText("Disk space · Server · /")).toBeVisible();
    await expect.element(page.getByText(/Last known: 7% free · Since /)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Snooze 1 h" })).not.toBeInTheDocument();
    // Snoozed cantTell stays under Snoozed and does not duplicate under Can't check right now.
    await expect.element(page.getByText("High temperature (93 °C)")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Undo" })).toBeVisible();
    await expect.element(page.getByText("Temperature · Server")).not.toBeInTheDocument();

    // Near-miss: when the disk reading becomes fresh again, it counts and shows in the banner.
    const freshState: MonitorAlertsState = {
      active: [{ ...unavailableState.active[0]!, cantTell: false }, unavailableState.active[1]!],
      cantTell: [unavailableState.cantTell[1]!],
    };
    await screen.rerender(renderBoth(freshState));
    await expect.element(screen.getByRole("button", { name: "Alerts, 1 active" })).toBeVisible();
    await expect.element(screen.getByRole("status")).toBeVisible();
    await expect.element(page.getByText("Disk space · Server · /")).not.toBeInTheDocument();
  });

  it("moves keyboard focus to the opened tab when Overview's View activates", async () => {
    const feed = AsyncResult.success<MonitorsFeedState>({
      type: "snapshot",
      machines: [
        {
          id: "local",
          label: "Server",
          status: "live",
          reason: null,
          ageMs: 0,
          latest: null,
          history: { recent: [], minute: [] },
        },
      ],
      ci: null,
    });

    function Harness({ alerts }: { alerts: MonitorAlertsView }) {
      const [tab, setTab] = useState("overview");
      return (
        <MonitorReadings
          connected={true}
          tab={tab}
          onTab={setTab}
          feed={feed}
          alerts={alerts}
          onOpenAlerts={() => {}}
        />
      );
    }

    const jobAlert = makeView({
      active: [
        {
          id: "jobWaiting::",
          rule: "jobWaiting",
          machineId: null,
          target: null,
          value: 18,
          announcedAtMs: NOW - 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [],
    });

    await using screen = await render(<Harness alerts={jobAlert} />);
    const ciView = screen.getByRole("button", { name: "View" });
    (ciView.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const ciTab = screen.getByRole("button", { name: "CI" });
    await expect.element(ciTab).toHaveFocus();
    await expect.element(ciTab).toHaveAttribute("aria-pressed", "true");

    // Machine alert focuses its host tab.
    const diskAlert = makeView({
      active: [
        {
          id: "diskSpace:local:/",
          rule: "diskSpace",
          machineId: "local",
          target: "/",
          value: 7,
          announcedAtMs: NOW - 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [],
    });
    await screen.rerender(<Harness key="machine" alerts={diskAlert} />);
    const machineView = screen.getByRole("button", { name: "View" });
    (machineView.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const serverTab = screen.getByRole("button", { name: "Server" });
    await expect.element(serverTab).toHaveFocus();
    await expect.element(serverTab).toHaveAttribute("aria-pressed", "true");

    // Near-miss: an alert whose machine is absent stays on Overview without dropping focus.
    const missingMachineAlert = makeView({
      active: [
        {
          id: "diskSpace:missing:/",
          rule: "diskSpace",
          machineId: "missing",
          target: "/",
          value: 7,
          announcedAtMs: NOW - 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [],
    });
    await screen.rerender(<Harness key="missing" alerts={missingMachineAlert} />);
    const stayView = screen.getByRole("button", { name: "View" });
    (stayView.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(stayView).toHaveFocus();
  });

  it("wraps long mount names instead of clipping in the banner and every popover row", async () => {
    const activeMount = "/mnt/very_long_single_component_backup_storage_volume_partition_alpha";
    const snoozedMount = "/mnt/very_long_single_component_backup_storage_volume_partition_beta";
    const cantTellMount = "/mnt/very_long_single_component_backup_storage_volume_partition_gamma";
    const alerts = makeView({
      active: [
        {
          id: `diskSpace:local:${activeMount}`,
          rule: "diskSpace",
          machineId: "local",
          target: activeMount,
          value: 7,
          announcedAtMs: NOW - 10 * 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
        {
          id: `diskSpace:local:${snoozedMount}`,
          rule: "diskSpace",
          machineId: "local",
          target: snoozedMount,
          value: 8,
          announcedAtMs: NOW - 5 * 60_000,
          cantTell: false,
          snoozedUntilMs: NOW + 60 * 60_000,
        },
        {
          id: `diskSpace:local:${cantTellMount}`,
          rule: "diskSpace",
          machineId: "local",
          target: cantTellMount,
          value: 9,
          announcedAtMs: NOW - 15 * 60_000,
          cantTell: true,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [
        {
          id: `diskSpace:local:${cantTellMount}`,
          rule: "diskSpace",
          machineId: "local",
          target: cantTellMount,
        },
        { id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" },
      ],
    });

    await using _screen = await render(
      <div className="w-60">
        <MonitorOverviewAlertBanner
          alerts={alerts}
          machines={MACHINES}
          onViewTab={() => {}}
          onOpenAlerts={() => {}}
          nowMs={NOW}
        />
        <MonitorAlertsPopoverView
          alerts={alerts}
          machines={MACHINES}
          open={true}
          onOpenChange={() => {}}
          onViewTab={() => {}}
          canSnooze={true}
          busyId={null}
          nowMs={NOW}
          onSnooze={() => {}}
          onUnsnooze={() => {}}
        />
      </div>,
    );

    const expectWraps = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      expect(style.whiteSpace).not.toBe("nowrap");
      expect(style.overflowWrap).toBe("anywhere");
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
    };

    // Banner + popover active row both show activeMount; verify both wrap without clipping.
    const activeMatches = page.getByText(new RegExp(activeMount)).elements() as Array<HTMLElement>;
    expect(activeMatches).toHaveLength(2);
    for (const el of activeMatches) expectWraps(el);

    expectWraps(page.getByText(new RegExp(snoozedMount)).element() as HTMLElement);
    expectWraps(page.getByText(new RegExp(cantTellMount)).element() as HTMLElement);

    // Near-miss: short mount stays readable without horizontal overflow.
    const shortRow = page.getByText("Disk space · Server · /").element() as HTMLElement;
    expect(shortRow.scrollWidth).toBeLessThanOrEqual(shortRow.clientWidth + 1);
  });

  it("uses the server clock for snooze expiry and relative day labels when client clock is skewed", async () => {
    const serverStart = new Date(2026, 11, 27, 0, 10, 0).getTime();
    const snoozedState: MonitorAlertsState = {
      active: [
        {
          id: "temperature:local:",
          rule: "temperature",
          machineId: "local",
          target: null,
          value: 93,
          announcedAtMs: serverStart - 5 * 60_000,
          cantTell: false,
          snoozedUntilMs: serverStart + 60 * 60_000,
        },
      ],
      cantTell: [],
    };
    const skewEnv = EnvironmentId.make("skew-env");
    function SkewHarness() {
      const alerts = useMonitorAlertsForEnvironment(skewEnv, true);
      return (
        <>
          <MonitorAlertsPopover
            environmentId={skewEnv}
            alerts={alerts}
            machines={MACHINES}
            open={true}
            onOpenChange={() => {}}
            onViewTab={() => {}}
          />
          <MonitorOverviewAlertBanner
            alerts={alerts}
            machines={MACHINES}
            onViewTab={() => {}}
            onOpenAlerts={() => {}}
          />
        </>
      );
    }

    using _cleanup = {
      [Symbol.dispose]: () => {
        recordServerClock(skewEnv, { serverTimeMs: undefined, requestedAtMs: 0, receivedAtMs: 0 });
      },
    };
    const runSkewScenario = async (clientOffsetMinutes: number) => {
      const clientStart = serverStart + clientOffsetMinutes * 60_000;
      using _timers = fakeTimers({ now: clientStart });
      recordServerClock(skewEnv, {
        serverTimeMs: serverStart,
        requestedAtMs: clientStart,
        receivedAtMs: clientStart,
      });
      const registry = AtomRegistry.make({
        initialValues: [
          [
            serverEnvironment.monitorAlerts({ environmentId: skewEnv, input: {} }),
            AsyncResult.success(snoozedState),
          ],
          [serverEnvironment.snoozeMonitorAlert.permissionAtom(skewEnv), true],
        ],
      });
      using _registry = { [Symbol.dispose]: () => registry.dispose() };

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <SkewHarness />
        </RegistryContext.Provider>,
      );

      // Right after snoozing: under Snoozed with Undo, count excluded, same-day Until label.
      await expect.element(screen.getByRole("button", { name: "Alerts, none" })).toBeVisible();
      await expect.element(page.getByText("Snoozed")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Undo" })).toBeVisible();
      await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
      await expect.element(page.getByText(/tomorrow/i)).not.toBeInTheDocument();

      // 5 minutes before the server deadline (client is already past deadline when 5 min ahead).
      await act(() => vi.advanceTimersByTime(55 * 60_000));
      await expect.element(screen.getByRole("button", { name: "Alerts, none" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Undo" })).toBeVisible();

      // At the server deadline (client is still 65 min before deadline when 65 min behind).
      await act(() => vi.advanceTimersByTime(5 * 60_000));
      await expect.element(screen.getByRole("button", { name: "Alerts, 1 active" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Snooze 1 h" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      await expect.element(screen.getByRole("status")).toBeVisible();
      await expect.element(page.getByText(/yesterday/i)).not.toBeInTheDocument();
    };

    // Client 5 minutes ahead of server.
    await runSkewScenario(5);
    // Client 65 minutes behind server.
    await runSkewScenario(-65);
  });
});
