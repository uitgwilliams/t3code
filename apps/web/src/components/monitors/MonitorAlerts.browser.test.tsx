import { partitionMonitorAlerts } from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MonitorAlertsState } from "@t3tools/contracts/monitors";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import {
  MonitorAlertsPopoverView,
  MonitorOverviewAlertBanner,
  reportMonitorAlertActionFailure,
  type MonitorAlertsView,
} from "./MonitorAlertsPopover";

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
});
