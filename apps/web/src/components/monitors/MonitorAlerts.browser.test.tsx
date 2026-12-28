import { RegistryContext } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import { partitionMonitorAlerts } from "@t3tools/client-runtime/state/server";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  appendMonitorHistory,
  type HostMonitorSample,
  type MonitorAlertsState,
  type MonitorsFeedState,
} from "@t3tools/contracts/monitors";
import type { MonitorsCiSnapshot } from "@t3tools/contracts/monitorsCi";
import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { rememberMonitorsTab, useMonitorsUiStore } from "../../monitorsUiStore";
import { serverEnvironment } from "../../state/server";
import { PortalContainerContext } from "../ui/portal-container";
import { toastManager } from "../ui/toast";
import { MonitorAlertSettingsView } from "./MonitorAlertSettings";
import {
  MonitorAlertCountBadge,
  MonitorAlertsPopover,
  MonitorAlertsPopoverView,
  MonitorOverviewAlertBanner,
  useMonitorAlertsForEnvironment,
  type MonitorAlertsView,
} from "./MonitorAlertsPopover";
import { ciAge } from "./ciTab.logic";
import { MonitorEnvironmentContext, useMonitorNowSecond } from "./monitors.logic";
import { MonitorReadings, MonitorsWorkspace } from "./MonitorsWorkspace";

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

const ACTION_ALERT = {
  id: "jobWaiting::",
  rule: "jobWaiting",
  machineId: null,
  target: null,
  value: 18,
  announcedAtMs: NOW - 60_000,
  cantTell: false,
  snoozedUntilMs: null,
} satisfies MonitorAlertsState["active"][number];

const actionView = (...active: MonitorAlertsState["active"]) => makeView({ active, cantTell: [] });
const actionFailure = Effect.fail(
  new EnvironmentAuthorizationError({
    message: "Permission denied",
    requiredScope: AuthSettingsWriteScope,
  }),
);

function AlertActionsFixture({
  registry,
  alerts,
  popout,
  open = true,
}: {
  registry: AtomRegistry.AtomRegistry;
  alerts: MonitorAlertsView;
  popout?: Window;
  open?: boolean;
}) {
  const view = (
    <RegistryContext.Provider value={registry}>
      <MonitorAlertsPopover
        environmentId={ENV_ID}
        alerts={alerts}
        machines={MACHINES}
        open={open}
        onOpenChange={() => {}}
        onViewTab={() => {}}
      />
    </RegistryContext.Provider>
  );
  return popout
    ? createPortal(
        <OwnerWindowContext value={popout}>
          <PortalContainerContext value={popout.document.body}>{view}</PortalContainerContext>
        </OwnerWindowContext>,
        popout.document.body,
      )
    : view;
}

async function clickAlertAction(doc: Document, label: string) {
  const button = [...doc.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!button) throw new Error(`Missing action: ${label}`);
  await act(() => button.click());
}

describe("Monitor alert action failures", () => {
  it.each([
    {
      label: "Snooze 1 h",
      command: serverEnvironment.snoozeMonitorAlert,
      message: "Could not snooze alert",
      alerts: actionView(ACTION_ALERT),
    },
    {
      label: "Undo",
      command: serverEnvironment.unsnoozeMonitorAlert,
      message: "Could not unsnooze alert",
      alerts: actionView({ ...ACTION_ALERT, snoozedUntilMs: NOW + 60 * 60_000 }),
    },
  ])(
    "shows failed $label in the document holding the alert list",
    async ({ label, command, message, alerts }) => {
      using _time = fakeTimers({ now: NOW });
      const popout = window.open("about:blank", "", "popup,width=480,height=320");
      if (!popout) throw new Error("Expected an alert list pop-out");
      using _window = { [Symbol.dispose]: () => popout.close() };
      using toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("alert-test");
      using run = vi.spyOn(command, "run").mockReturnValue(actionFailure);
      const permission = Atom.make(false);
      using _permission = vi
        .spyOn(serverEnvironment.snoozeMonitorAlert, "permissionAtom")
        .mockReturnValue(permission);
      const registry = AtomRegistry.make({ initialValues: [[permission, true]] });
      using _registry = { [Symbol.dispose]: () => registry.dispose() };

      await using screen = await render(
        <AlertActionsFixture registry={registry} alerts={alerts} popout={popout} />,
      );
      await clickAlertAction(popout.document, label);
      expect(popout.document.querySelector('li [role="alert"]')?.textContent).toBe(message);
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(toastAdd).not.toHaveBeenCalled();

      await screen.rerender(<AlertActionsFixture registry={registry} alerts={alerts} />);
      await clickAlertAction(document, label);
      await expect
        .element(page.getByRole("listitem").getByRole("alert"))
        .toHaveTextContent(message);
      expect(run).toHaveBeenLastCalledWith(registry, {
        environmentId: ENV_ID,
        input: { id: ACTION_ALERT.id },
      });
      expect(toastAdd).not.toHaveBeenCalled();

      const retry = Promise.withResolvers<void>();
      run.mockReturnValueOnce(Effect.promise(() => retry.promise));
      await clickAlertAction(document, label);
      const button = page.getByRole("button", { name: label });
      await expect.element(button).toBeDisabled();
      await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
      await act(() => retry.resolve());
      await expect.element(button).toBeEnabled();
      await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

      run.mockReturnValueOnce(Effect.interrupt);
      await clickAlertAction(document, label);
      await expect.element(button).toBeEnabled();
      await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

      await clickAlertAction(document, label);
      await expect.element(page.getByRole("alert")).toHaveTextContent(message);
      await screen.rerender(
        <AlertActionsFixture registry={registry} alerts={alerts} open={false} />,
      );
      await screen.rerender(<AlertActionsFixture registry={registry} alerts={alerts} />);
      await expect.element(button).toBeEnabled();
      await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

      const pending = Promise.withResolvers<void>();
      run.mockReturnValueOnce(
        Effect.promise(() => pending.promise).pipe(Effect.andThen(actionFailure)),
      );
      await clickAlertAction(document, label);
      await screen.rerender(
        <AlertActionsFixture registry={registry} alerts={alerts} open={false} />,
      );
      await screen.rerender(<AlertActionsFixture registry={registry} alerts={alerts} />);
      await act(() => pending.resolve());
      await expect.element(button).toBeEnabled();
      await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

      const readOnly = AtomRegistry.make({ initialValues: [[permission, false]] });
      using _readOnly = { [Symbol.dispose]: () => readOnly.dispose() };
      await screen.rerender(<AlertActionsFixture registry={readOnly} alerts={alerts} />);
      await expect.element(button).not.toBeInTheDocument();
    },
  );

  it.each(["moves", "disappears"] as const)(
    "puts a failed action at the top when its row %s during the request",
    async (change) => {
      using _time = fakeTimers({ now: NOW });
      const finish = Promise.withResolvers<void>();
      const command = serverEnvironment.snoozeMonitorAlert;
      using _run = vi
        .spyOn(command, "run")
        .mockReturnValue(Effect.promise(() => finish.promise).pipe(Effect.andThen(actionFailure)));
      const permission = Atom.make(true);
      using _permission = vi.spyOn(command, "permissionAtom").mockReturnValue(permission);
      const registry = AtomRegistry.make({
        initialValues: [[permission, true]],
      });
      using _registry = { [Symbol.dispose]: () => registry.dispose() };

      await using screen = await render(
        <AlertActionsFixture registry={registry} alerts={actionView(ACTION_ALERT)} />,
      );
      await clickAlertAction(document, "Snooze 1 h");
      const alerts =
        change === "moves"
          ? actionView({ ...ACTION_ALERT, snoozedUntilMs: NOW + 60 * 60_000 })
          : actionView();
      await screen.rerender(<AlertActionsFixture registry={registry} alerts={alerts} />);
      if (change === "moves") {
        await screen.rerender(
          <AlertActionsFixture registry={registry} alerts={actionView(ACTION_ALERT)} />,
        );
      }
      await act(() => finish.resolve());
      await expect.element(page.getByRole("alert")).toHaveTextContent("Could not snooze alert");
      const alert = page.getByRole("alert").element();
      expect(alert.closest("li")).toBeNull();
      expect(alert.previousElementSibling?.textContent).toBe("Alerts");
    },
  );
});

describe("MonitorAlertsPopoverView", () => {
  it("keeps the alert list closed and preserves focus when support returns", async () => {
    using _time = fakeTimers({ now: NOW });
    const registry = AtomRegistry.make({
      initialValues: [
        [
          serverEnvironment.monitorAlerts({ environmentId: ENV_ID, input: {} }),
          AsyncResult.success({ active: [ACTION_ALERT], cantTell: [] }),
        ],
      ],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const workspace = (connected: boolean) => (
      <RegistryContext.Provider value={registry}>
        <input aria-label="Draft" />
        <MonitorsWorkspace
          environmentId={ENV_ID}
          connected={connected}
          expanded={false}
          onClose={() => {}}
          onSwitch={undefined}
          tab="overview"
          onTab={() => {}}
        />
      </RegistryContext.Provider>
    );

    await using screen = await render(workspace(true));
    const bell = screen.getByRole("button", { name: "Alerts, 1 active" });
    const list = page.getByRole("dialog", { name: "Alerts" });
    await bell.click();
    await expect.element(list).toBeVisible();

    await screen.rerender(workspace(false));
    await expect.element(list).not.toBeInTheDocument();
    const draft = screen.getByRole("textbox", { name: "Draft" });
    await draft.click();
    await expect.element(draft).toHaveFocus();

    await screen.rerender(workspace(true));
    await expect.element(bell).toBeVisible();
    await expect.element(bell).toHaveAttribute("aria-expanded", "false");
    await expect.element(list).not.toBeInTheDocument();
    await expect.element(draft).toHaveFocus();
  });

  it("uses opaque, outlined count pills with distinct error, warning, and unreachable tones", async () => {
    await using screen = await render(
      <>
        <MonitorAlertCountBadge count={3} tone="error" />
        <MonitorAlertCountBadge count={1} tone="warn" />
        <MonitorAlertCountBadge count={12} tone="off" />
      </>,
    );
    const error = getComputedStyle(screen.getByText("3", { exact: true }).element());
    const warning = getComputedStyle(screen.getByText("1", { exact: true }).element());
    const unreachable = getComputedStyle(screen.getByText("12", { exact: true }).element());
    const canvas = document.createElement("canvas").getContext("2d")!;
    const alpha = (color: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return canvas.getImageData(0, 0, 1, 1).data[3];
    };

    for (const style of [error, warning, unreachable]) {
      expect(alpha(style.backgroundColor)).toBe(255);
      expect(style.borderTopStyle).toBe("solid");
      expect(style.borderTopWidth).toBe("1px");
      expect(alpha(style.borderTopColor)).toBe(255);
      expect(style.borderTopColor).not.toBe(style.backgroundColor);
    }
    expect(new Set([error.color, warning.color, unreachable.color]).size).toBe(3);
    expect(
      new Set([error.borderTopColor, warning.borderTopColor, unreachable.borderTopColor]).size,
    ).toBe(3);
  });

  it("lists active, snoozed, and quiet cantTell items", async () => {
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
    await using screen = await render(
      <MonitorAlertsPopoverView
        alerts={makeView(state)}
        machines={MACHINES}
        open={true}
        onOpenChange={() => {}}
        onViewTab={() => {}}
        nowMs={NOW}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Alerts, 1 active" })).toBeVisible();
    await expect.element(page.getByText("Job waiting (18 min)")).toBeVisible();
    await expect.element(page.getByText("High temperature (93 °C)")).toBeVisible();
    await expect.element(page.getByText("Can't check right now")).toBeVisible();
    await expect.element(page.getByText("Disk space · Server · /")).toBeVisible();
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
        nowMs={NOW}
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
          nowMs={NOW}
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
            nowMs={NOW}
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
    // Snoozed cantTell stays under Snoozed and does not duplicate under Can't check right now.
    await expect.element(page.getByText("High temperature (93 °C)")).toBeVisible();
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
          environmentId={ENV_ID}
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

  it("renders controllerFailure first with red failure styling in the banner, list row, and pill alongside a newer low-disk alert", async () => {
    const state: MonitorAlertsState = {
      active: [
        {
          id: "diskSpace:local:/var",
          rule: "diskSpace",
          machineId: "local",
          target: "/var",
          value: 7,
          announcedAtMs: NOW - 2 * 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
        {
          id: "controllerFailure::runner-a",
          rule: "controllerFailure",
          machineId: null,
          target: "runner-a",
          value: null,
          announcedAtMs: NOW - 10 * 60_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
        {
          id: "controllerFailure::runner-b",
          rule: "controllerFailure",
          machineId: null,
          target: "runner-b",
          value: 4,
          announcedAtMs: NOW - 5 * 60_000,
          cantTell: false,
          snoozedUntilMs: NOW + 60 * 60_000,
        },
      ],
      cantTell: [
        { id: "diskSpace:local:/", rule: "diskSpace", machineId: "local", target: "/" },
        { id: "controllerFailure::", rule: "controllerFailure", machineId: null, target: null },
        {
          id: "machineUnreachable:local:",
          rule: "machineUnreachable",
          machineId: "local",
          target: null,
        },
      ],
    };
    const warnOnly = makeView({ active: [state.active[0]!], cantTell: [] });
    const alerts = makeView(state);
    const tabs: Array<string> = [];

    await using screen = await render(
      <>
        <MonitorAlertsPopoverView
          alerts={alerts}
          machines={MACHINES}
          open={true}
          onOpenChange={() => {}}
          onViewTab={(tab) => tabs.push(tab)}
          canSnooze
          nowMs={NOW}
        />
        <MonitorOverviewAlertBanner
          alerts={alerts}
          machines={MACHINES}
          onViewTab={(tab) => tabs.push(tab)}
          onOpenAlerts={() => {}}
          nowMs={NOW}
        />
        <MonitorOverviewAlertBanner
          alerts={warnOnly}
          machines={MACHINES}
          onViewTab={() => {}}
          onOpenAlerts={() => {}}
          nowMs={NOW}
        />
        <MonitorAlertCountBadge count={9} tone="warn" />
      </>,
    );

    const banners = screen.getByRole("status").elements() as Array<HTMLElement>;
    const [errorBanner, warnBanner] = banners;
    expect(errorBanner?.textContent).toContain("CI controller failed");
    expect(errorBanner?.textContent).toContain("✕");
    expect(getComputedStyle(errorBanner!).backgroundColor).not.toBe(
      getComputedStyle(warnBanner!).backgroundColor,
    );
    expect(getComputedStyle(errorBanner!).borderTopColor).not.toBe(
      getComputedStyle(warnBanner!).borderTopColor,
    );

    const activeRows = Array.from(
      page.getByText("Alerts", { exact: true }).element().closest("div")!.querySelectorAll("ul")[0]!
        .children,
    ) as Array<HTMLElement>;
    expect(activeRows.map((row) => row.querySelector("p")?.textContent)).toEqual([
      "CI controller failed",
      "Low disk (7% free)",
    ]);
    const failureGlyph = activeRows[0]!.querySelector("span[aria-hidden]") as HTMLElement;
    const warningGlyph = activeRows[1]!.querySelector("span[aria-hidden]") as HTMLElement;
    expect(failureGlyph.textContent).toBe("✕");
    expect(warningGlyph.textContent).toBe("▲");
    expect(getComputedStyle(failureGlyph).color).not.toBe(getComputedStyle(warningGlyph).color);

    const errorPill = screen.getByText("2", { exact: true }).element() as HTMLElement;
    const warnPill = screen.getByText("9", { exact: true }).element() as HTMLElement;
    expect(getComputedStyle(errorPill).color).toBe(getComputedStyle(failureGlyph).color);
    expect(getComputedStyle(errorPill).color).not.toBe(getComputedStyle(warnPill).color);
    expect(getComputedStyle(errorPill).borderTopColor).not.toBe(
      getComputedStyle(warnPill).borderTopColor,
    );

    await expect.element(page.getByText(/^CI · runner-a · Since /).first()).toBeVisible();
    await expect.element(page.getByText("CI controller failed (4 min)")).toBeVisible();
    await expect.element(page.getByText(/^CI · runner-b · Until /)).toBeVisible();
    for (const row of activeRows) {
      await expect
        .element(page.elementLocator(row).getByRole("button", { name: "Snooze 1 h" }))
        .toBeVisible();
    }
    await expect.element(page.getByRole("button", { name: "Undo" })).toBeVisible();

    const cantTellHeading = page.getByText("Can't check right now").element() as HTMLElement;
    const cantTellItems = Array.from(
      cantTellHeading.closest("section")!.querySelectorAll("li p"),
    ).map((el) => el.textContent);
    expect(cantTellItems).toEqual([
      "Machine reachability · Server",
      "CI controllers · CI",
      "Disk space · Server · /",
    ]);

    await page.elementLocator(activeRows[0]!).getByRole("button", { name: "View" }).click();
    expect(tabs).toEqual(["ci"]);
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
          nowMs={NOW}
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
        ],
      });
      using _registry = { [Symbol.dispose]: () => registry.dispose() };

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <SkewHarness />
        </RegistryContext.Provider>,
      );

      // Right after snoozing: under Snoozed, count excluded, same-day Until label.
      await expect.element(screen.getByRole("button", { name: "Alerts, none" })).toBeVisible();
      await expect.element(page.getByText("Snoozed")).toBeVisible();
      await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
      await expect.element(page.getByText(/tomorrow/i)).not.toBeInTheDocument();

      // 5 minutes before the server deadline (client is already past deadline when 5 min ahead).
      await act(() => vi.advanceTimersByTime(55 * 60_000));
      await expect.element(screen.getByRole("button", { name: "Alerts, none" })).toBeVisible();

      // At the server deadline (client is still 65 min before deadline when 65 min behind).
      await act(() => vi.advanceTimersByTime(5 * 60_000));
      await expect.element(screen.getByRole("button", { name: "Alerts, 1 active" })).toBeVisible();
      await expect.element(screen.getByRole("status")).toBeVisible();
      await expect.element(page.getByText(/yesterday/i)).not.toBeInTheDocument();
    };

    // Client 5 minutes ahead of server.
    await runSkewScenario(5);
    // Client 65 minutes behind server.
    await runSkewScenario(-65);
  });
});

describe("Monitor reading times", () => {
  function ciSnapshot(overrides: Partial<MonitorsCiSnapshot> = {}): MonitorsCiSnapshot {
    return {
      version: 3,
      updatedAtMs: NOW - 2_000,
      pollFailed: false,
      errorCount: null,
      apiRequestsTotal: null,
      limits: null,
      history: null,
      pools: null,
      jobs: { items: [], total: 0 },
      recent: null,
      droppedRows: 0,
      ...overrides,
    };
  }

  function readings(
    tab: string,
    connected: boolean,
    machines: MonitorsFeedState["machines"],
    snapshot: MonitorsCiSnapshot,
    environmentId: EnvironmentId = ENV_ID,
  ) {
    return (
      <MonitorReadings
        environmentId={environmentId}
        connected={connected}
        tab={tab}
        onTab={() => {}}
        feed={AsyncResult.success({
          type: "snapshot",
          machines,
          ci: {
            state: "ok",
            staleCause: null,
            receivedVersion: null,
            expectedVersion: 3,
            snapshot,
            lastGoodAtMs: snapshot.updatedAtMs,
          },
        })}
        alerts={makeView(null, connected)}
        onOpenAlerts={() => {}}
      />
    );
  }

  const sample: HostMonitorSample = {
    version: 1,
    type: "sample",
    sampledAtMs: NOW - 2_000,
    intervalMs: 2_000,
    os: "linux",
    arch: "x64",
    cpuModel: null,
    uptimeSec: null,
    loadAvg: null,
    cpu: { utilization: 0.5, packageTempC: null, clockMhz: null, throttled: null, cores: [] },
    memory: {
      totalBytes: 1000,
      usedBytes: 500,
      availableBytes: 500,
      cachedBytes: null,
      freeBytes: null,
      swapTotalBytes: null,
      swapUsedBytes: null,
    },
    pressure: { cpu: null, memory: null, io: null, darwinMemoryLevel: null },
    disks: [],
    network: null,
    processes: null,
  };

  it("shows a fresh CI reading as age zero with a fractional server clock offset", async () => {
    const environmentId = EnvironmentId.make("fractional-monitor-clock");
    const clientMs = NOW + 1_200_900;
    using _time = fakeTimers({ now: clientMs });
    recordServerClock(environmentId, {
      serverTimeMs: NOW + 400,
      requestedAtMs: clientMs,
      receivedAtMs: clientMs,
    });
    using _clock = {
      [Symbol.dispose]: () =>
        recordServerClock(environmentId, {
          serverTimeMs: undefined,
          requestedAtMs: 0,
          receivedAtMs: 0,
        }),
    };

    function ReadingAge() {
      const age = ciAge(NOW, useMonitorNowSecond());
      return <output>{age.kind === "age" ? age.sec : age.kind}</output>;
    }

    await using screen = await render(
      <MonitorEnvironmentContext value={environmentId}>
        <ReadingAge />
      </MonitorEnvironmentContext>,
    );
    expect(screen.getByRole("status").element().textContent).toBe("0");
  });

  it.each([20, -20])(
    "uses the source clock when the viewer is %i minutes from it",
    async (offset) => {
      const environmentId = EnvironmentId.make("monitor-readings-clock-test");
      const clientMs = NOW + offset * 60_000;
      using _time = fakeTimers({ now: clientMs });
      recordServerClock(environmentId, {
        serverTimeMs: NOW,
        requestedAtMs: clientMs,
        receivedAtMs: clientMs,
      });
      using _clock = {
        [Symbol.dispose]: () =>
          recordServerClock(environmentId, {
            serverTimeMs: undefined,
            requestedAtMs: 0,
            receivedAtMs: 0,
          }),
      };
      const machines: MonitorsFeedState["machines"] = [
        {
          id: "local",
          label: "Server",
          status: "live",
          reason: null,
          ageMs: 0,
          latest: sample,
          history: appendMonitorHistory({ recent: [], minute: [] }, sample),
        },
      ];
      const view = (tab: string, connected: boolean) =>
        readings(tab, connected, machines, ciSnapshot(), environmentId);
      await using screen = await render(view("host:local", true));

      const chart = () => screen.getByRole("img", { name: "CPU over the last 15 minutes" }).query();
      expect.soft(screen.getByText("Last reading 2 s ago").query()).not.toBeNull();
      expect.soft(chart()).not.toBeNull();

      await screen.rerender(view("host:local", false));
      await act(() => vi.advanceTimersByTime(3_000));
      expect(screen.getByRole("article").element().textContent).toContain("Server disconnected");
      expect.soft(screen.getByText("Last reading 5 s ago").query()).not.toBeNull();
      expect.soft(chart()).not.toBeNull();

      await screen.rerender(view("overview", true));
      expect.soft(screen.getByText("Updated 5s ago").query()).not.toBeNull();
      await screen.rerender(view("ci", true));
      expect.soft(screen.getByText("Updated 5s ago").query()).not.toBeNull();
      await screen.rerender(view("ci", false));
      await act(() => vi.advanceTimersByTime(1_000));
      expect(screen.getByText("Showing last snapshot from 6s ago.").query()).not.toBeNull();
    },
  );

  it.each(["recent job", "chart"] as const)(
    "handles an unsupported %s time from an older server",
    async (field) => {
      using _time = fakeTimers({ now: NOW });
      const invalidMs = 8.64e15 + 4_000_000;
      const snapshot = ciSnapshot(
        field === "recent job"
          ? {
              recent: {
                items: [
                  {
                    jobId: null,
                    repo: "example/app",
                    workflow: "Checks",
                    name: "Unit tests",
                    conclusion: "success",
                    pr: null,
                    branch: null,
                    finishedAtMs: invalidMs,
                    durationSec: 10,
                  },
                ],
                total: 1,
              },
            }
          : {
              history: {
                linux: {
                  points: [{ atMs: invalidMs, running: 1, queued: 0, hosts: null }],
                  total: 1,
                },
              },
            },
      );
      await using screen = await render(readings("ci", false, [], snapshot));
      if (field === "recent job") {
        const row = screen.getByRole("listitem").filter({ hasText: "Unit tests" });
        await expect.element(row.getByText("Not available")).toBeVisible();
      } else {
        await expect.element(screen.getByRole("img", { name: /Running jobs over/ })).toBeVisible();
        const chart = screen.getByRole("heading", { name: "Running jobs", exact: true });
        expect(chart.element().closest("section")?.textContent).toContain("Not available");
      }
    },
  );
});

describe("MonitorAlertSettingsView", () => {
  it("renders all server rules including controllerFailure, saves single-field patches including 0, and refuses invalid or out-of-range input", async () => {
    const patches: Array<ServerSettingsPatch> = [];
    const initial = {
      ...DEFAULT_SERVER_SETTINGS.monitorAlerts,
      controllerFailure: { enabled: true, minutes: 5 },
      cpuPressure: { enabled: true, percent: 55 },
    };
    await using screen = await render(
      <MonitorAlertSettingsView
        alertsSettings={initial}
        connected={true}
        canWrite={true}
        policy={undefined}
        onPatch={(patch) => patches.push(patch)}
        onBack={() => {}}
      />,
    );

    for (const heading of [
      "A job waits too long",
      "A machine is not reachable",
      "A CI controller stops or fails",
      "Low disk",
      "High temperature",
      "Memory pressure",
      "CPU pressure",
    ]) {
      await expect.element(screen.getByRole("heading", { name: heading })).toBeVisible();
    }

    await screen.getByRole("switch", { name: "A CI controller stops or fails" }).click();
    expect(patches.at(-1)).toEqual({ monitorAlerts: { controllerFailure: { enabled: false } } });

    const controllerInput = screen.getByRole("textbox", {
      name: "A CI controller stops or fails, limit in min",
    });
    await controllerInput.click();
    await userEvent.keyboard("{Control>}a{/Control}12{Enter}");
    expect(patches.at(-1)).toEqual({ monitorAlerts: { controllerFailure: { minutes: 12 } } });

    await controllerInput.click();
    await userEvent.keyboard("{Control>}a{/Control}0{Enter}");
    expect(patches.at(-1)).toEqual({ monitorAlerts: { controllerFailure: { minutes: 0 } } });

    // Non-integer and out-of-range values save nothing and restore the field.
    const patchCountBeforeInvalid = patches.length;
    await controllerInput.click();
    await userEvent.keyboard("{Control>}a{/Control}1.5{Enter}");
    expect(patches).toHaveLength(patchCountBeforeInvalid);
    await expect.element(controllerInput).toHaveValue("5");

    await controllerInput.click();
    await userEvent.keyboard("{Control>}a{/Control}1441{Enter}");
    expect(patches).toHaveLength(patchCountBeforeInvalid);
    await expect.element(controllerInput).toHaveValue("5");

    const jobInput = screen.getByRole("textbox", { name: "A job waits too long, limit in min" });
    await jobInput.click();
    await userEvent.keyboard("{Control>}a{/Control}0{Enter}");
    expect(patches).toHaveLength(patchCountBeforeInvalid);
    await expect.element(jobInput).toHaveValue("15");

    await screen.getByRole("switch", { name: "CPU pressure" }).click();
    expect(patches.at(-1)).toEqual({ monitorAlerts: { cpuPressure: { enabled: false } } });

    await jobInput.click();
    await userEvent.keyboard("{Control>}a{/Control}20{Enter}");
    expect(patches.at(-1)).toEqual({ monitorAlerts: { jobWaiting: { minutes: 20 } } });

    await screen.getByRole("button", { name: "Reset" }).click();
    expect(patches.at(-1)).toEqual({ monitorAlerts: DEFAULT_SERVER_SETTINGS.monitorAlerts });
  });

  it("hides Reset when only a locked rule differs, shows it when a writable rule differs, and writes only writable rules", async () => {
    const patches: Array<ServerSettingsPatch> = [];
    const policy = { organization: "Acme Corp", lockedSettings: ["monitorAlerts.diskSpace"] };
    const lockedOnlyModified = {
      ...DEFAULT_SERVER_SETTINGS.monitorAlerts,
      diskSpace: { enabled: true, freePercent: 25 },
    };
    await using screen = await render(
      <MonitorAlertSettingsView
        alertsSettings={lockedOnlyModified}
        connected={true}
        canWrite={true}
        policy={policy}
        onPatch={(patch) => patches.push(patch)}
        onBack={() => {}}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Reset" })).not.toBeInTheDocument();

    const writableAlsoModified = {
      ...lockedOnlyModified,
      cpuPressure: { enabled: true, percent: 55 },
    };
    await screen.rerender(
      <MonitorAlertSettingsView
        alertsSettings={writableAlsoModified}
        connected={true}
        canWrite={true}
        policy={policy}
        onPatch={(patch) => patches.push(patch)}
        onBack={() => {}}
      />,
    );
    await screen.getByRole("button", { name: "Reset" }).click();
    const { diskSpace: _locked, ...writableDefaults } = DEFAULT_SERVER_SETTINGS.monitorAlerts;
    expect(patches.at(-1)).toEqual({ monitorAlerts: writableDefaults });
  });

  it("disables rows with a reason when managed by policy, lacking write permission, or disconnected", async () => {
    const modified = {
      ...DEFAULT_SERVER_SETTINGS.monitorAlerts,
      cpuPressure: { enabled: true, percent: 55 },
    };
    await using screen = await render(
      <MonitorAlertSettingsView
        alertsSettings={DEFAULT_SERVER_SETTINGS.monitorAlerts}
        connected={true}
        canWrite={true}
        policy={{ organization: "Acme Corp", lockedSettings: ["monitorAlerts.diskSpace"] }}
        onPatch={() => {}}
        onBack={() => {}}
      />,
    );
    await expect.element(screen.getByText("Managed by Acme Corp.")).toBeVisible();
    await expect
      .element(screen.getByRole("group", { name: "Low disk" }))
      .toHaveAttribute("aria-disabled", "true");

    await screen.rerender(
      <MonitorAlertSettingsView
        alertsSettings={modified}
        connected={true}
        canWrite={false}
        policy={undefined}
        onPatch={() => {}}
        onBack={() => {}}
      />,
    );
    await expect
      .element(
        screen
          .getByText("This connection lacks permission to change settings on this server.")
          .first(),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("group", { name: "A CI controller stops or fails" }))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(screen.getByRole("button", { name: "Reset" })).not.toBeInTheDocument();

    await screen.rerender(
      <MonitorAlertSettingsView
        alertsSettings={modified}
        connected={false}
        canWrite={true}
        policy={undefined}
        onPatch={() => {}}
        onBack={() => {}}
      />,
    );
    await expect
      .element(screen.getByText("Reconnect the server to change this setting.").first())
      .toBeVisible();
    await expect
      .element(screen.getByRole("group", { name: "A CI controller stops or fails" }))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(screen.getByRole("button", { name: "Reset" })).not.toBeInTheDocument();
  });

  it("opens alert settings from the alert list and returns to the previous tab", async () => {
    using _time = fakeTimers({ now: NOW });
    const registry = AtomRegistry.make({
      initialValues: [
        [
          serverEnvironment.monitorAlerts({ environmentId: ENV_ID, input: {} }),
          AsyncResult.success({ active: [ACTION_ALERT], cantTell: [] }),
        ],
      ],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    function Harness() {
      const [tab, setTab] = useState("ci");
      return (
        <RegistryContext.Provider value={registry}>
          <MonitorsWorkspace
            environmentId={ENV_ID}
            connected={true}
            expanded={false}
            onClose={() => {}}
            onSwitch={undefined}
            tab={tab}
            onTab={setTab}
          />
        </RegistryContext.Provider>
      );
    }

    await using screen = await render(<Harness />);
    await expect
      .element(screen.getByRole("button", { name: "CI" }))
      .toHaveAttribute("aria-pressed", "true");

    await screen.getByRole("button", { name: "Alerts, 1 active" }).click();
    await page.getByRole("button", { name: "Alert settings" }).click();
    await expect.element(screen.getByRole("heading", { name: "Alert settings" })).toBeVisible();
    await expect.element(page.getByRole("dialog", { name: "Alerts" })).not.toBeInTheDocument();
    const backButton = screen.getByRole("button", { name: "Back to monitors" });
    await expect.element(backButton).toHaveFocus();

    await backButton.click();
    await expect
      .element(screen.getByRole("heading", { name: "Alert settings" }))
      .not.toBeInTheDocument();
    const ciTab = screen.getByRole("button", { name: "CI" });
    await expect.element(ciTab).toHaveAttribute("aria-pressed", "true");
    await expect.element(ciTab).toHaveFocus();
  });

  it("restores settings after a missing environment but closes them after switching environments", async () => {
    using _time = fakeTimers({ now: NOW });
    const registry = AtomRegistry.make({
      initialValues: [
        [
          serverEnvironment.monitorAlerts({ environmentId: ENV_ID, input: {} }),
          AsyncResult.success({ active: [ACTION_ALERT], cantTell: [] }),
        ],
      ],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const workspace = (environmentId: EnvironmentId | null) => (
      <RegistryContext.Provider value={registry}>
        <input aria-label="Draft" />
        <MonitorsWorkspace
          environmentId={environmentId}
          connected={environmentId !== null}
          expanded={false}
          onClose={() => {}}
          onSwitch={undefined}
          tab="ci"
          onTab={() => {}}
        />
      </RegistryContext.Provider>
    );

    await using screen = await render(workspace(ENV_ID));
    await screen.getByRole("button", { name: "Alerts, 1 active" }).click();
    await page.getByRole("button", { name: "Alert settings" }).click();
    const settings = screen.getByRole("heading", { name: "Alert settings" });
    expect(settings.query()).not.toBeNull();

    await screen.rerender(workspace(null));
    expect(settings.query()).toBeNull();
    await screen.rerender(workspace(ENV_ID));
    expect(settings.query()).not.toBeNull();

    await screen.rerender(workspace(EnvironmentId.make("secondary")));
    expect(settings.query()).toBeNull();
    const draft = screen.getByRole("textbox", { name: "Draft" });
    await draft.click();
    await screen.rerender(workspace(ENV_ID));
    expect(settings.query()).toBeNull();
    expect(screen.getByRole("button", { name: "CI" }).element().getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(document.activeElement).toBe(draft.element());
  });

  it("shows CI without moving focus when the docked workspace unmounts and remounts after opening alert settings", async () => {
    const previousState = useMonitorsUiStore.getState();
    useMonitorsUiStore.setState({ mode: "docked", width: 480, tab: "ci" });
    using _restoreStore = {
      [Symbol.dispose]: () => useMonitorsUiStore.setState(previousState),
    };
    const registry = AtomRegistry.make({
      initialValues: [
        [
          serverEnvironment.monitorAlerts({ environmentId: ENV_ID, input: {} }),
          AsyncResult.success({ active: [ACTION_ALERT], cantTell: [] }),
        ],
      ],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    function DockHarness({ open }: { open: boolean }) {
      const tab = useMonitorsUiStore((state) => state.tab);
      return (
        <RegistryContext.Provider value={registry}>
          <button type="button">Outside</button>
          {open ? (
            <MonitorsWorkspace
              environmentId={ENV_ID}
              connected={true}
              expanded={false}
              onClose={() => {}}
              onSwitch={undefined}
              tab={tab}
              onTab={rememberMonitorsTab}
            />
          ) : null}
        </RegistryContext.Provider>
      );
    }

    await using screen = await render(<DockHarness open={true} />);
    await screen.getByRole("button", { name: "Alerts, 1 active" }).click();
    await page.getByRole("button", { name: "Alert settings" }).click();
    await expect.element(screen.getByRole("heading", { name: "Alert settings" })).toBeVisible();

    await screen.rerender(<DockHarness open={false} />);
    const outside = screen.getByRole("button", { name: "Outside" });
    (outside.element() as HTMLButtonElement).focus();
    await expect.element(outside).toHaveFocus();

    await screen.rerender(<DockHarness open={true} />);
    expect(useMonitorsUiStore.getState().tab).toBe("ci");
    await expect
      .element(screen.getByRole("heading", { name: "Alert settings" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "CI" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(outside).toHaveFocus();
  });

  it("shows CI without moving focus when the expanded page unmounts and remounts after opening alert settings", async () => {
    const registry = AtomRegistry.make({
      initialValues: [
        [
          serverEnvironment.monitorAlerts({ environmentId: ENV_ID, input: {} }),
          AsyncResult.success({ active: [ACTION_ALERT], cantTell: [] }),
        ],
      ],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    function ExpandedHarness({ mounted }: { mounted: boolean }) {
      const router = useRouter();
      const tab = useLocation({
        select: (location) => new URLSearchParams(location.searchStr).get("tab") ?? "overview",
      });
      return (
        <RegistryContext.Provider value={registry}>
          <button type="button">Outside</button>
          {mounted ? (
            <MonitorsWorkspace
              environmentId={ENV_ID}
              connected={true}
              expanded={true}
              onClose={() => {}}
              onSwitch={undefined}
              tab={tab}
              onTab={(next) => {
                router.history.replace(`/monitors?tab=${encodeURIComponent(next)}`);
              }}
            />
          ) : null}
        </RegistryContext.Provider>
      );
    }

    await using screen = await render(<ExpandedHarness mounted={true} />, {
      router: "/monitors?tab=ci",
    });
    await screen.getByRole("button", { name: "Alerts, 1 active" }).click();
    await page.getByRole("button", { name: "Alert settings" }).click();
    await expect.element(screen.getByRole("heading", { name: "Alert settings" })).toBeVisible();

    await screen.rerender(<ExpandedHarness mounted={false} />);
    const outside = screen.getByRole("button", { name: "Outside" });
    (outside.element() as HTMLButtonElement).focus();
    await expect.element(outside).toHaveFocus();

    await screen.rerender(<ExpandedHarness mounted={true} />);
    expect(screen.router?.state.location.searchStr).toBe("?tab=ci");
    await expect
      .element(screen.getByRole("heading", { name: "Alert settings" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "CI" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(outside).toHaveFocus();
  });

  it("wraps High temperature controls to the right edge at 360 px without squeezing text, and keeps them inline at 480 px", async () => {
    const renderAt = (widthClass: string, locked = false) => (
      <div data-testid="settings-frame" className={`${widthClass} p-3`}>
        <MonitorAlertSettingsView
          alertsSettings={DEFAULT_SERVER_SETTINGS.monitorAlerts}
          connected={true}
          canWrite={true}
          policy={
            locked
              ? { organization: "Acme Corp", lockedSettings: ["monitorAlerts.temperature"] }
              : undefined
          }
          onPatch={() => {}}
          onBack={() => {}}
        />
      </div>
    );

    const measureRow = (screen: Awaited<ReturnType<typeof render>>) => {
      const frame = screen.getByTestId("settings-frame").element() as HTMLElement;
      const heading = screen
        .getByRole("heading", { name: "High temperature" })
        .element() as HTMLElement;
      const row = heading.closest<HTMLElement>('[data-slot="settings-row"]')!;
      const textCol = heading.parentElement as HTMLElement;
      const tempSwitch = row.querySelector<HTMLElement>('[role="switch"]')!;
      const rowRight =
        row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
      return {
        frame,
        row,
        textRect: textCol.getBoundingClientRect(),
        switchRect: tempSwitch.getBoundingClientRect(),
        rowRight,
      };
    };

    await using screen = await render(renderAt("w-[360px]"));
    for (const locked of [false, true]) {
      if (locked) await screen.rerender(renderAt("w-[360px]", true));
      const { frame, row, textRect, switchRect, rowRight } = measureRow(screen);
      expect(textRect.width).toBeGreaterThanOrEqual(128);
      expect(frame.scrollWidth).toBeLessThanOrEqual(frame.clientWidth + 1);
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
      expect(Math.abs(rowRight - switchRect.right)).toBeLessThanOrEqual(2);
      expect(switchRect.top).toBeGreaterThanOrEqual(textRect.bottom - 1);
    }

    await screen.rerender(renderAt("w-[480px]"));
    const { frame, row, textRect, switchRect, rowRight } = measureRow(screen);
    const controls = row.lastElementChild as HTMLElement;
    expect(textRect.width).toBeGreaterThanOrEqual(128);
    expect(frame.scrollWidth).toBeLessThanOrEqual(frame.clientWidth + 1);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    expect(controls.getBoundingClientRect().left).toBeGreaterThanOrEqual(textRect.right - 1);
    expect(switchRect.top).toBeLessThan(textRect.bottom);
    expect(Math.abs(rowRight - switchRect.right)).toBeLessThanOrEqual(2);
  });
});
