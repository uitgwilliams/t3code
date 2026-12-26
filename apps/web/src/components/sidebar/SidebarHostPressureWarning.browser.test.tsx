import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MonitorAlertsState } from "@t3tools/contracts/monitors";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = {
  readonly environment: {
    readonly label: string;
    readonly capabilities: { readonly threadHandoffBlocked?: boolean; readonly monitors?: boolean };
  };
  hostPressure: HostPressure;
};
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  primaryId: null as EnvironmentId | null,
  monitorAlerts: null as MonitorAlertsState | null,
  canReadDiagnostics: true,
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
  shell: null as object | null,
  openHandoff: vi.fn(),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
  environmentHostPressureAtom: state.hostPressureAtom,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.presentationsAtom) {
        return new Map(
          [...state.configs.keys()].map((id) => [
            id,
            { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
          ]),
        );
      }
      if (atom === state.hostPressureAtom) {
        return new Map([...state.configs].map(([id, config]) => [id, config.hostPressure]));
      }
      if (atom === primaryEnvironmentIdAtom) return state.primaryId;
      if (state.primaryId !== null) {
        if (atom === environmentSession.sessionStateAtom(state.primaryId)) {
          const session = AsyncResult.success({
            authenticated: true,
            scopes: state.canReadDiagnostics ? [AuthDiagnosticsReadScope] : [],
          });
          const selector = rest[0] as ((value: unknown) => unknown) | undefined;
          return selector ? selector(session) : session;
        }
        if (
          atom === serverEnvironment.monitorAlerts({ environmentId: state.primaryId, input: {} })
        ) {
          return state.monitorAlerts === null
            ? AsyncResult.initial()
            : AsyncResult.success(state.monitorAlerts);
        }
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useQuietThreadShell: () => state.shell,
}));
vi.mock("../../state/threadHandoff", async () => {
  const { Atom } = await import("effect/reactivity");
  const canMove = Atom.make(true);
  return { canMoveThreadsAtom: () => canMove, openThreadHandoffDialog: state.openHandoff };
});
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.disconnected = new Set(disconnected);
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label, capabilities: { threadHandoffBlocked: true } },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

const warning = (
  <SidebarMenu>
    <SidebarHostPressureWarning />
  </SidebarMenu>
);

const idleShell = {
  title: "Big build",
  handoff: null,
  runtime: null,
  archivedAt: null,
  pendingBackgroundTasks: [],
};

describe("SidebarHostPressureWarning", () => {
  it("names the strained machine on the icon and in the details", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "cups is low on memory" });
    expect(trigger.element().textContent).toBe("");
    await trigger.click();
    await expect
      .element(page.getByRole("heading", { name: "cups is low on memory" }))
      .toBeVisible();
    await expect.element(page.getByRole("group", { name: "Dismiss notice" })).toBeVisible();
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "cups is overloaded" });
    await trigger.click();
    await page.getByRole("button", { name: "Until it clears" }).click();
    await expect.element(trigger).not.toBeInTheDocument();

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(<SidebarProvider key="returned">{warning}</SidebarProvider>);
    await expect.element(trigger).toBeVisible();
  });

  it("offers to move an idle heavy thread to another machine", async () => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, source: {} };
    setup({ cups: { memory: "severe" } });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await page.getByRole("button", { name: "Move", exact: true }).click();
    expect(state.openHandoff).toHaveBeenCalledWith({
      environmentId: "cups",
      threadId: "cups-thread",
    });
  });

  it.each([
    ["a follow-up is held after Stop", { source: { handoffBlocked: true } }, true],
    [
      "a subagent still works after the turn",
      { source: {}, pendingBackgroundTasks: [{ kind: "subagent" }] },
      true,
    ],
    // An older host hides a held follow-up and never sends `handoffBlocked`.
    ["the host does not report what blocks a move", { source: {} }, false],
  ])("does not offer Move while %s, which the server refuses", async (_, blocked, reports) => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, ...blocked };
    setup({ cups: { memory: "severe" } });
    const machine = state.configs.get("cups")!;
    state.configs.set("cups", {
      ...machine,
      environment: { ...machine.environment, capabilities: { threadHandoffBlocked: reports } },
    });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Move", exact: true }))
      .not.toBeInTheDocument();
  });

  it("keeps the sidebar memory warning when a host memory alert is snoozed during a severe agents memory warning", async () => {
    using _cleanup = {
      [Symbol.dispose]: () => {
        state.primaryId = null;
        state.monitorAlerts = null;
        state.canReadDiagnostics = true;
      },
    };
    setup({ cups: { memory: "severe" } });
    const cupsId = EnvironmentId.make("cups");
    const machine = state.configs.get(cupsId)!;
    state.configs.set(cupsId, {
      ...machine,
      environment: { ...machine.environment, capabilities: { monitors: true } },
    });
    state.primaryId = cupsId;
    state.monitorAlerts = {
      active: [
        {
          id: "memoryPressure:local:",
          rule: "memoryPressure",
          machineId: "local",
          target: null,
          value: 25,
          announcedAtMs: 1_000,
          cantTell: false,
          snoozedUntilMs: 9_999_999_999_999,
        },
      ],
      cantTell: [],
    };
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await expect
      .element(screen.getByRole("button", { name: "cups is low on memory" }))
      .toBeVisible();
  });

  it("suppresses only fresh covered cpu alerts and keeps memory, disk, cantTell, and unauthorized warnings", async () => {
    using _cleanup = {
      [Symbol.dispose]: () => {
        state.primaryId = null;
        state.monitorAlerts = null;
        state.canReadDiagnostics = true;
      },
    };
    setup({ cups: { memory: "severe", cpu: "severe" } });
    const cupsId = EnvironmentId.make("cups");
    const machine = state.configs.get(cupsId)!;
    state.configs.set(cupsId, {
      ...machine,
      environment: { ...machine.environment, capabilities: { monitors: true } },
    });
    state.primaryId = cupsId;
    state.monitorAlerts = {
      active: [
        {
          id: "cpuPressure:local:",
          rule: "cpuPressure",
          machineId: "local",
          target: null,
          value: 65,
          announcedAtMs: 1_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [],
    };
    // CPU is covered by Monitors, while memory stays visible here.
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await expect
      .element(screen.getByRole("button", { name: "cups is low on memory" }))
      .toBeVisible();

    // Snoozed fresh cpuPressure alert stays suppressed here so the user's snooze is respected.
    state.monitorAlerts = {
      active: [{ ...state.monitorAlerts.active[0]!, snoozedUntilMs: 9_999_999_999_999 }],
      cantTell: [],
    };
    await screen.rerender(<SidebarProvider key="snoozed">{warning}</SidebarProvider>);
    await expect
      .element(screen.getByRole("button", { name: "cups is low on memory" }))
      .toBeVisible();

    // If Monitors' cpuPressure alert becomes cantTell, keep the live sidebar CPU warning.
    setup({ cups: { cpu: "severe" } });
    const cpuMachine = state.configs.get(cupsId)!;
    state.configs.set(cupsId, {
      ...cpuMachine,
      environment: { ...cpuMachine.environment, capabilities: { monitors: true } },
    });
    state.monitorAlerts = {
      active: [{ ...state.monitorAlerts.active[0]!, cantTell: true, snoozedUntilMs: null }],
      cantTell: [],
    };
    await screen.rerender(<SidebarProvider key="cant-tell">{warning}</SidebarProvider>);
    await expect.element(screen.getByRole("button", { name: "cups is overloaded" })).toBeVisible();

    // Disk alerts cannot be matched by mount to HostPressure.disk, so disk always stays shown.
    setup({ cups: { disk: "severe" } });
    const diskMachine = state.configs.get(cupsId)!;
    state.configs.set(cupsId, {
      ...diskMachine,
      environment: { ...diskMachine.environment, capabilities: { monitors: true } },
    });
    state.monitorAlerts = {
      active: [
        {
          id: "diskSpace:local:/mnt/other",
          rule: "diskSpace",
          machineId: "local",
          target: "/mnt/other",
          value: 5,
          announcedAtMs: 1_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [],
    };
    await screen.rerender(<SidebarProvider key="disk">{warning}</SidebarProvider>);
    await expect
      .element(screen.getByRole("button", { name: "cups is almost out of disk space" }))
      .toBeVisible();

    // Without diagnostics permission, Monitors cannot warn so the CPU warning stays visible.
    setup({ cups: { cpu: "severe" } });
    const unauthMachine = state.configs.get(cupsId)!;
    state.configs.set(cupsId, {
      ...unauthMachine,
      environment: { ...unauthMachine.environment, capabilities: { monitors: true } },
    });
    state.monitorAlerts = {
      active: [
        {
          id: "cpuPressure:local:",
          rule: "cpuPressure",
          machineId: "local",
          target: null,
          value: 65,
          announcedAtMs: 1_000,
          cantTell: false,
          snoozedUntilMs: null,
        },
      ],
      cantTell: [],
    };
    state.canReadDiagnostics = false;
    await screen.rerender(<SidebarProvider key="no-scope">{warning}</SidebarProvider>);
    await expect.element(screen.getByRole("button", { name: "cups is overloaded" })).toBeVisible();
  });
});
