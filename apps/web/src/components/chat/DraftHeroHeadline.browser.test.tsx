import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi, describe } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import type { MonitorsCiSnapshot, MonitorsCiState } from "@t3tools/contracts/monitorsCi";
import type { MonitorsFeedEvent, MonitorsSnapshot } from "@t3tools/contracts/monitors";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Stream from "effect/Stream";
import "~/index.css";
import {
  MONITORS_POPOUT_NAME_PREFIX,
  closeMonitorsPopout,
  openMonitorsPopout,
  restoreMonitorsPopout,
  useMonitorsPopoutStore,
} from "~/monitorsPopoutStore";
import { openMonitorMachine, useMonitorsUiStore } from "~/monitorsUiStore";
import { applyPreviewServerSnapshot } from "~/previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { closeThreadPopout, openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { act, render } from "../../../test/render";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AppRoot } from "~/AppRoot";
import { environmentCatalog } from "~/connection/catalog";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";

const fixture = vi.hoisted(() => ({
  monitors: false,
  // Live connections wait on these; a test calls them to change what the server does.
  setMonitors: new Set<(monitors: boolean) => void>(),
  dropConnection: new Set<() => void>(),
  offline: null as Promise<void> | null,
}));

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return {
      ...actual,
      layer: Layer.succeed(actual.ConnectionDriver, {
        ...fakeDriver,
        connect: (entry) =>
          (fixture.offline
            ? Effect.promise(() => fixture.offline!).pipe(Effect.andThen(fakeDriver.connect(entry)))
            : fakeDriver.connect(entry)
          ).pipe(
            Effect.map((lease) => ({
              ...lease,
              session: {
                ...lease.session,
                initialConfig: Effect.map(lease.session.initialConfig, withMonitorsCapabilities),
                subscribeServerConfig: (input) =>
                  lease.session.subscribeServerConfig(input).pipe(
                    Stream.map((event) =>
                      event.type === "snapshot"
                        ? { ...event, config: withMonitorsCapabilities(event.config) }
                        : event,
                    ),
                    Stream.merge(monitorsSnapshots(lease.session.initialConfig)),
                  ),
                closed: Effect.promise(
                  () => new Promise<void>((resolve) => fixture.dropConnection.add(resolve)),
                ).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ConnectionTransientError({ reason: "transport", detail: "Dropped" }),
                    ),
                  ),
                ),
              },
            })),
          ),
      }),
    };
  },
);

function withMonitorsCapabilities(config: ServerConfig, monitors = true): ServerConfig {
  if (!fixture.monitors) return config;
  return {
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        issues: true,
        monitors,
        pullRequests: true,
        serverBrowser: true,
      },
    },
  };
}

// The config again with a changed Monitors capability, once a test toggles it.
function monitorsSnapshots<E, R>(initialConfig: Effect.Effect<ServerConfig, E, R>) {
  return Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const push = (monitors: boolean) => void Queue.offerUnsafe(queue, monitors);
        fixture.setMonitors.add(push);
        return push;
      }),
      (push) => Effect.sync(() => void fixture.setMonitors.delete(push)),
    ).pipe(Effect.asVoid),
  ).pipe(
    Stream.mapEffect((monitors) =>
      Effect.orDie(initialConfig).pipe(
        Effect.map((config) => ({
          version: 1 as const,
          type: "snapshot" as const,
          config: withMonitorsCapabilities(config, monitors),
        })),
      ),
    ),
  );
}

it("starting without a project moves focus to the newly mounted General trigger", async () => {
  const scratchProjectId = ProjectId.make("project-scratch");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: scratchProjectId, title: "scratch" }],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchProjectId }),
  );

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  await using _app = await openApp(`/draft/${emptyDraft}`);

  const startScratchButton = page.getByRole("button", { name: "or start without a project" });
  await expect.element(startScratchButton).toBeVisible();
  startScratchButton.element().focus();
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }))
    .toBeVisible();
  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toBe("General");
    expect(document.activeElement).toBe(trigger);
  });
  await expect.element(page.getByRole("combobox", { name: "General" })).toHaveFocus();
});

it("lays a right-to-left project name out right to left in the project tooltip", async () => {
  const rtlProjectId = ProjectId.make("project-rtl");
  const projectTitle = "مشروع لوحة التحكم الرئيسية (النسخة 2)";
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: rtlProjectId, title: projectTitle }],
  });

  const draftId = DraftId.make("draft-rtl-project-tooltip");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, rtlProjectId), draftId);

  await using _app = await openApp(`/draft/${draftId}`);

  const trigger = page.getByRole("combobox", { name: projectTitle });
  await expect.element(trigger).toBeVisible();
  await trigger.hover();

  const tooltip = page.getByText(projectTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(tooltip.element().closest("[data-slot='tooltip-popup']")).not.toBeNull();
  });
  expect(tooltip.element().closest("[dir]")?.getAttribute("dir")).toBe("rtl");
});

describe("Monitors docking", () => {
  const snapshot: MonitorsSnapshot = {
    type: "snapshot",
    machines: [
      {
        id: "host",
        label: "Development host",
        status: "live",
        reason: null,
        ageMs: 1000,
        history: { recent: [], minute: [] },
        latest: {
          version: 1,
          type: "sample",
          sampledAtMs: 0,
          intervalMs: 1000,
          os: "linux",
          arch: "x64",
          cpuModel: null,
          uptimeSec: 4800,
          loadAvg: [0.32, 0.41, 0.45],
          cpu: { utilization: 0.14, packageTempC: 44, clockMhz: null, throttled: null, cores: [] },
          memory: {
            totalBytes: 8_589_934_592,
            usedBytes: 2_147_483_648,
            availableBytes: 6_442_450_944,
            cachedBytes: null,
            freeBytes: null,
            swapTotalBytes: null,
            swapUsedBytes: null,
          },
          pressure: { cpu: null, memory: null, io: null, darwinMemoryLevel: null },
          disks: [],
          network: {
            interface: "eth0",
            rxBytesPerSec: null,
            txBytesPerSec: 2048,
            rxTotalBytes: 0,
            txTotalBytes: 2048,
          },
          processes: null,
        },
      },
    ],
  };

  const thread = threadWithHistory("monitors-workspace", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const threadPath = `/${ENVIRONMENT_ID}/${thread.id}`;
  const rightPanel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
  const toggleMonitors = () => page.getByRole("button", { name: "Toggle Monitors" });
  const threadDetails = () => page.getByRole("button", { name: "Toggle thread details panel" });
  const maximize = () => page.getByRole("button", { name: "Maximize panel" });
  const monitors = () => page.getByRole("complementary", { name: "Monitors" });

  let currentRouter: ReturnType<typeof getRouter> | undefined;
  // Live `monitors` subscriptions.
  let feeds = 0;

  async function setup(path = threadPath) {
    await using resources = new AsyncDisposableStack();
    fixture.monitors = true;
    resources.use(installFakeEnvironment([thread]));
    resources.defer(() => {
      fixture.monitors = false;
    });
    feeds = 0;
    resources.use(
      answerRpc(WS_METHODS.subscribeMonitors, () =>
        Stream.suspend(() => {
          feeds += 1;
          return Stream.concat(Stream.make(snapshot), Stream.never);
        }).pipe(Stream.ensuring(Effect.sync(() => void (feeds -= 1)))),
      ),
    );
    useMonitorsUiStore.setState({ mode: "off", width: 480, tab: "overview" });
    useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1480, 900);
    const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
    currentRouter = router;
    await router.load();
    resources.use(
      await render(<AppRoot router={router} />, {
        // AppRoot brings its own router.
        router: false,
      }),
    );
    await expect.element(toggleMonitors()).toBeVisible();
    await vi.waitFor(() =>
      expect(
        AsyncResult.getOrElse(
          appAtomRegistry.get(
            serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
          ),
          () => null,
        )?.source,
      ).toBe("live"),
    );
    return resources.move();
  }

  it.each([
    ["/issues", "Issues"],
    ["/pull-requests", "Pull requests"],
  ])("keeps the %s toolbar in place and omits thread details", async (path, title) => {
    await using _app = await setup(path);
    const heading = page.getByRole("heading", { level: 1, name: title });
    const toolbar = () => toggleMonitors().element().closest("[data-workspace-titlebar-controls]")!;
    await expect.element(heading).toBeVisible();
    expect(threadDetails().query()).toBeNull();
    const position = getComputedStyle(toolbar()).position;

    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    expect.soft(getComputedStyle(toolbar()).position).toBe(position);
    expect(threadDetails().query()).toBeNull();
  });

  it("returns to docked Monitors over the covered chat panel after expanding", async () => {
    await using _app = await setup();
    await act(() => useRightPanelStore.getState().open(threadRef, "diff"));
    const before = rightPanel();
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await page.getByRole("button", { name: "Expand Monitors" }).click();
    await expect.element(page.getByTitle("Back")).toBeVisible();
    await page.getByTitle("Back").click();
    await expect.element(monitors()).toBeVisible();
    expect(useMonitorsUiStore.getState().mode).toBe("docked");
    expect(rightPanel()).toEqual(before);
  });

  it("offers maximize only while the chat panel is visible", async () => {
    await using _app = await setup();
    await act(() => useRightPanelStore.getState().open(threadRef, "diff"));
    await expect.element(threadDetails()).toBeVisible();
    await expect.element(maximize()).toBeVisible();
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await expect.element(threadDetails()).toBeVisible();
    expect(maximize().query()).toBeNull();
  });

  it("maximizes the covered chat panel by shortcut and dismisses Monitors", async () => {
    await using _app = await setup();
    await act(() => useRightPanelStore.getState().open(threadRef, "diff"));
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await userEvent.keyboard("{Control>}{Alt>}e{/Alt}{/Control}");
    expect(useMonitorsUiStore.getState().mode).toBe("off");
    await expect.element(page.getByRole("button", { name: "Restore panel size" })).toBeVisible();
    expect(rightPanel()).toMatchObject({ isOpen: true, maximized: true, activeSurfaceId: "diff" });
  });

  it("restores the exact panel on Toggle Right Panel", async () => {
    await using _app = await setup();
    await act(() => useRightPanelStore.getState().open(threadRef, "diff"));
    const before = rightPanel();
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await userEvent.keyboard("{Control>}{Alt>}b{/Alt}{/Control}");
    await expect.element(monitors()).not.toBeInTheDocument();
    expect(rightPanel()).toEqual(before);
  });

  it("ignores Close Tab while the chat panel is covered", async () => {
    await using _app = await setup();
    await act(() => useRightPanelStore.getState().open(threadRef, "diff"));
    const before = rightPanel();
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await userEvent.keyboard("{Control>}w{/Control}");
    expect(rightPanel()).toEqual(before);
  });

  it.each([
    ["diff", "{Control>}d{/Control}"],
    ["preview", "{Control>}{Shift>}J{/Shift}{/Control}"],
  ] as const)(
    "restores a covered %s and toggles it closed once visible",
    async (kind, shortcut) => {
      await using _app = await setup();
      await act(() => useRightPanelStore.getState().open(threadRef, kind));
      const before = rightPanel();
      await toggleMonitors().click();
      await expect.element(monitors()).toBeVisible();
      await userEvent.keyboard(shortcut);
      expect(useMonitorsUiStore.getState().mode).toBe("off");
      expect(rightPanel()).toEqual(before);
      await expect.element(maximize()).toBeVisible();

      await userEvent.keyboard(shortcut);
      expect(rightPanel().isOpen).toBe(false);
    },
  );

  it("switches a covered Preview to Diff when the Diff shortcut is used", async () => {
    await using _app = await setup();
    await act(() => useRightPanelStore.getState().open(threadRef, "preview"));
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await userEvent.keyboard("{Control>}d{/Control}");
    expect(useMonitorsUiStore.getState().mode).toBe("off");
    expect(rightPanel()).toMatchObject({ isOpen: true, activeSurfaceId: "diff" });
  });

  it("switches a covered Diff to an existing Preview when the Preview shortcut is used", async () => {
    await using _app = await setup();
    await act(() => {
      applyPreviewServerSnapshot(threadRef, {
        threadId: thread.id,
        tabId: "retained-preview",
        navStatus: { _tag: "Idle" },
        canGoBack: false,
        canGoForward: false,
        runtime: "server",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      useRightPanelStore.getState().open(threadRef, "diff");
    });
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await userEvent.keyboard("{Control>}{Shift>}J{/Shift}{/Control}");
    await expect.element(maximize()).toBeVisible();
    expect(useMonitorsUiStore.getState().mode).toBe("off");
    expect(
      rightPanel().surfaces.find((surface) => surface.id === rightPanel().activeSurfaceId),
    ).toMatchObject({ kind: "preview", resourceId: "retained-preview" });
  });

  it("maximizes a pop-out panel without moving Monitors in the main window", async () => {
    await using _app = await setup();
    await act(() => useRightPanelStore.getState().open(threadRef, "diff"));
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    using _popout = { [Symbol.dispose]: () => closeThreadPopout(threadRef) };
    expect(await openThreadPopout(threadRef, () => import("../threadPopoutChat"))).toBe(true);
    const view = threadPopoutWindow(threadRef) as typeof window;
    const panel = () => view.document.querySelector("[data-preview-panel-maximized]");
    await vi.waitFor(() =>
      expect(panel()?.getAttribute("data-preview-panel-maximized")).toBe("false"),
    );
    await act(() => {
      view.document.body.dispatchEvent(
        new view.KeyboardEvent("keydown", {
          key: "e",
          altKey: true,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          view,
        }),
      );
    });
    await vi.waitFor(() =>
      expect(panel()?.getAttribute("data-preview-panel-maximized")).toBe("true"),
    );
    await expect.element(monitors()).toBeVisible();
    expect(useMonitorsUiStore.getState().mode).toBe("docked");
  });

  it("mutes the unavailable live network rate alongside the available rate", async () => {
    await using _app = await setup();
    await toggleMonitors().click();
    const download = page.getByText("Download", { exact: true });
    await expect.element(download).toBeVisible();
    const value = download.element().nextElementSibling;
    expect(value).toHaveTextContent("Not available");
    expect(value).toHaveClass("text-muted-foreground");
    expect(page.getByText("Upload", { exact: true }).element().nextElementSibling).toHaveClass(
      "tabular-nums",
    );
  });

  const fakeDesktopBridge = (restoreMonitors = false) => ({
    allowThreadPopout: vi.fn(async () => {}),
    allowMonitorsPopoutRestore: vi.fn(async () => restoreMonitors),
    forgetMonitorsPopout: vi.fn(async () => {}),
    revealThreadPopout: vi.fn(async () => {}),
    revealWindow: vi.fn(async () => {}),
    // The app reads these once a bridge exists.
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => true,
    onMenuAction: () => () => {},
    onQuitShortcut: () => () => {},
    getWindowZoomFactor: () => 1,
  });

  // The desktop app is what offers the pop-out. Stubbed after the app has mounted, so only the
  // Monitors controls see a bridge.
  async function setupDesktop(path?: string) {
    await using resources = new AsyncDisposableStack();
    resources.use(await setup(path));
    const bridge = fakeDesktopBridge();
    vi.stubGlobal("desktopBridge", bridge);
    resources.defer(async () => {
      await act(() => closeMonitorsPopout());
      vi.unstubAllGlobals();
    });
    return Object.assign(resources.move(), { bridge, router: currentRouter! });
  }

  const popoutView = () => useMonitorsPopoutStore.getState().popout?.window as typeof window;
  const inPopout = (selector: string) =>
    popoutView()?.document.querySelector<HTMLElement>(selector) ?? null;
  const clickInPopout = async (label: string) => {
    await vi.waitFor(() => expect(inPopout(`[aria-label="${label}"]`)).not.toBeNull());
    await act(() => inPopout(`[aria-label="${label}"]`)!.click());
  };
  const popOutButton = () => page.getByRole("button", { name: "Pop out Monitors" });
  const monitorsShortcut = () => userEvent.keyboard("{Control>}{Shift>}U{/Shift}{/Control}");

  async function popOutDocked() {
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    await page.getByRole("button", { name: "Development host" }).click();
    await popOutButton().click();
    await vi.waitFor(() =>
      expect(inPopout('[aria-pressed="true"]')?.textContent).toBe("Development host"),
    );
  }

  it("offers no pop-out outside the desktop app", async () => {
    await using _app = await setup();
    await toggleMonitors().click();
    await expect.element(monitors()).toBeVisible();
    expect(popOutButton().query()).toBeNull();
  });

  it("moves docked Monitors to one window with one feed and docks it back", async () => {
    await using app = await setupDesktop();
    await popOutDocked();
    await expect.element(monitors()).not.toBeInTheDocument();
    expect(useMonitorsUiStore.getState().mode).toBe("off");
    await vi.waitFor(() => expect(popoutView().document.title).toBe("Monitors"));
    await vi.waitFor(() => expect(feeds).toBe(1));
    expect(inPopout('[aria-label="Pop out Monitors"]')).toBeNull();

    await clickInPopout("Dock Monitors");
    await expect.element(monitors()).toBeVisible();
    expect(useMonitorsPopoutStore.getState().popout).toBeNull();
    expect(app.bridge.revealWindow).toHaveBeenCalled();
    expect(useMonitorsUiStore.getState()).toMatchObject({ mode: "docked", tab: "host:host" });
    await vi.waitFor(() => expect(feeds).toBe(1));
  });

  it.each([
    { button: "Dock Monitors", outcome: "resolves late" },
    { button: "Dock Monitors", outcome: "fails" },
    { button: "Expand Monitors", outcome: "resolves late" },
    { button: "Expand Monitors", outcome: "fails" },
  ])("$button closes its window only after a reveal that $outcome", async ({ button, outcome }) => {
    await using app = await setupDesktop();
    await popOutDocked();
    const view = popoutView();
    const reveal = Promise.withResolvers<void>();
    app.bridge.revealWindow.mockReturnValue(reveal.promise);

    await clickInPopout(button);
    await clickInPopout(button);
    // Closing now could destroy a hidden main window before it is shown.
    expect(view.closed).toBe(false);
    expect(useMonitorsUiStore.getState().mode).toBe("off");
    expect(app.router.state.location.pathname).toBe(threadPath);
    expect(app.bridge.revealWindow).toHaveBeenCalledTimes(1);

    if (outcome === "fails") reveal.reject(new Error("no window"));
    else reveal.resolve();

    await vi.waitFor(() => expect(view.closed).toBe(true));
    if (button === "Dock Monitors") {
      await expect.element(monitors()).toBeVisible();
      expect(useMonitorsUiStore.getState().mode).toBe("docked");
    } else {
      await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/monitors"));
    }
  });

  it("brings its window forward instead of opening a second view", async () => {
    await using app = await setupDesktop();
    await popOutDocked();
    const view = popoutView();
    const revealed = () => app.bridge.revealThreadPopout.mock.calls.length;

    await toggleMonitors().click();
    expect(revealed()).toBe(1);
    await monitorsShortcut();
    expect(revealed()).toBe(2);
    await page.getByRole("link", { name: "Monitors" }).click();
    expect(revealed()).toBe(3);
    await act(() => openMonitorMachine());
    expect(revealed()).toBe(4);
    expect(useMonitorsUiStore.getState()).toMatchObject({ mode: "off", tab: "host:local" });
    expect(app.bridge.revealThreadPopout).toHaveBeenCalledWith(
      expect.stringMatching(/^t3-monitors-popout:\d+$/),
    );
    await expect.element(monitors()).not.toBeInTheDocument();
    expect(app.router.state.location.pathname).toBe(threadPath);
    expect(popoutView()).toBe(view);
    expect(feeds).toBe(1);
  });

  it("stays open while the main window moves, and leaves no feed when it closes", async () => {
    await using app = await setupDesktop();
    await popOutDocked();
    const view = popoutView();
    await act(() => app.router.history.push("/issues"));
    await expect.element(page.getByRole("heading", { level: 1, name: "Issues" })).toBeVisible();
    expect(popoutView()).toBe(view);
    expect(view.closed).toBe(false);

    // The window's own close button.
    await act(() => view.close());
    await vi.waitFor(() => expect(useMonitorsPopoutStore.getState().popout).toBeNull());
    expect(useMonitorsUiStore.getState().mode).toBe("off");
    await vi.waitFor(() => expect(feeds).toBe(0));
    await expect.element(monitors()).not.toBeInTheDocument();
  });

  it("returns where Monitors was opened from, and expands back onto the page", async () => {
    await using app = await setupDesktop();
    await toggleMonitors().click();
    await page.getByRole("button", { name: "Expand Monitors" }).click();
    await expect.element(page.getByTitle("Back")).toBeVisible();
    await popOutButton().click();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(threadPath));
    expect(popoutView()).toBeDefined();

    await clickInPopout("Expand Monitors");
    await expect.element(page.getByTitle("Back")).toBeVisible();
    expect(useMonitorsPopoutStore.getState().popout).toBeNull();
    await vi.waitFor(() => expect(feeds).toBe(1));
  });

  it("shows no second view on the Monitors page", async () => {
    await using app = await setupDesktop();
    await popOutDocked();
    await act(() => app.router.navigate({ to: "/monitors", search: { tab: "overview" } }));
    await expect.element(page.getByText("Monitors is in its own window")).toBeVisible();
    // The pop-out keeps its own selection, and stays the only feed.
    expect(useMonitorsUiStore.getState().tab).toBe("host:host");
    expect(feeds).toBe(1);
    await monitorsShortcut();
    expect(app.bridge.revealThreadPopout).toHaveBeenCalled();

    await page.getByRole("button", { name: "Bring back here" }).click();
    await expect.element(page.getByTitle("Back")).toBeVisible();
    expect(useMonitorsPopoutStore.getState().popout).toBeNull();
    expect(app.router.state.location.search).toEqual({ tab: "host:host" });
  });

  it("opens one window for two requests, and another right after it closes", async () => {
    await using _app = await setupDesktop();
    using open = vi.spyOn(window, "open");
    const opened = vi.fn();
    await act(async () => {
      await Promise.all([openMonitorsPopout(opened), openMonitorsPopout(opened)]);
    });
    expect(open).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledOnce();

    const first = popoutView();
    await act(async () => {
      closeMonitorsPopout();
      await openMonitorsPopout(opened);
    });
    // Compared as booleans: printing a closed window throws.
    expect(popoutView() === first).toBe(false);
    expect(popoutView().closed).toBe(false);
  });

  it("leaves nothing behind when closed before it is ready", async () => {
    await using _app = await setupDesktop();
    using open = vi.spyOn(window, "open");
    const opened = vi.fn();
    await act(async () => {
      const result = openMonitorsPopout(opened);
      closeMonitorsPopout();
      expect(await result).toBe(true);
    });
    expect(open).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(useMonitorsPopoutStore.getState().popout).toBeNull();
  });

  it("says when the window cannot be opened and keeps the docked panel", async () => {
    await using _app = await setupDesktop();
    using _open = vi.spyOn(window, "open").mockReturnValue(null);
    await toggleMonitors().click();
    await popOutButton().click();
    await expect.element(page.getByText("Could not open the Monitors window")).toBeVisible();
    await expect.element(monitors()).toBeVisible();
    expect(useMonitorsUiStore.getState().mode).toBe("docked");
  });

  it("sends app keys to the main window, and draws menus and the theme in its own", async () => {
    await using app = await setupDesktop();
    const sample = snapshot.machines[0]!.latest!;
    const processes = [
      { pid: 1, name: "example", user: null, threads: null, cpuPercent: 1, rssBytes: 1024 },
    ];
    using _feed = answerRpc(WS_METHODS.subscribeMonitors, () =>
      Stream.concat(
        Stream.make({
          ...snapshot,
          machines: [{ ...snapshot.machines[0]!, latest: { ...sample, processes } }],
        }),
        Stream.never,
      ),
    );
    await popOutDocked();
    const view = popoutView();
    const press = (init: KeyboardEventInit) =>
      view.document.body.dispatchEvent(
        new view.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );

    // Monitors is already in front: its own key does nothing, and the browser never gets it.
    await act(() => {
      expect(press({ key: "U", code: "KeyU", ctrlKey: true, shiftKey: true })).toBe(false);
    });
    expect(popoutView()).toBe(view);
    expect(useMonitorsUiStore.getState().mode).toBe("off");
    expect(app.bridge.revealWindow).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(inPopout('[aria-label="Sort processes"]')).not.toBeNull());
    // Locators stop at this document, so the menu is opened from its own window.
    await act(() => {
      inPopout('[aria-label="Sort processes"]')!.dispatchEvent(
        new view.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => expect(inPopout('[role="listbox"]')).not.toBeNull());
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    await act(() => {
      press({ key: "k", code: "KeyK", ctrlKey: true });
    });
    await expect.element(page.getByRole("dialog")).toBeVisible();
    expect(app.bridge.revealWindow).toHaveBeenCalled();

    const root = document.documentElement;
    using _theme = { [Symbol.dispose]: () => void root.classList.remove("popout-theme-probe") };
    root.classList.add("popout-theme-probe");
    await vi.waitFor(() =>
      expect(view.document.documentElement.classList.contains("popout-theme-probe")).toBe(true),
    );
  });

  it("saves Monitors as off while it is in its own window", async () => {
    await using _app = await setupDesktop();
    await popOutDocked();
    expect(JSON.parse(localStorage.getItem("t3code:monitors-ui")!)).toEqual({
      version: 1,
      state: { mode: "off", width: 480, tab: "host:host" },
    });
  });

  it("stays open through a dropped connection", async () => {
    let resetRegistry = false;
    using _reset = {
      [Symbol.dispose]: () => {
        if (resetRegistry) appAtomRegistry.reset();
      },
    };
    await using _app = await setupDesktop();
    await popOutDocked();
    const previousTransport = Option.getOrNull(
      AsyncResult.getOrElse(
        appAtomRegistry.get(environmentSession.transportSessionAtom(ENVIRONMENT_ID)),
        () => Option.none(),
      ),
    );
    const offline = Promise.withResolvers<void>();
    let dropped = false;
    let settled = false;
    await using _online = {
      [Symbol.asyncDispose]: async () => {
        try {
          if (dropped && !settled) {
            // Stop an unfinished reconnect and its session fetch before teardown restores real
            // fetch, then reset the registry after unmount so the next test starts fresh.
            resetRegistry = true;
            await runAtomCommand(
              appAtomRegistry,
              environmentCatalog.setEnabled,
              { environmentId: ENVIRONMENT_ID, enabled: false },
              { reportFailure: false },
            );
            await vi.waitFor(() => {
              expect(
                Option.isNone(
                  AsyncResult.getOrElse(
                    appAtomRegistry.get(environmentSession.transportSessionAtom(ENVIRONMENT_ID)),
                    () => Option.none(),
                  ),
                ),
              ).toBe(true);
              expect(
                Option.isNone(
                  appAtomRegistry.get(
                    environmentSession.preparedConnectionValueAtom(ENVIRONMENT_ID),
                  ),
                ),
              ).toBe(true);
              expect(
                AsyncResult.getOrElse(
                  appAtomRegistry.get(environmentCatalog.stateAtom(ENVIRONMENT_ID)),
                  () => null,
                )?.phase,
              ).toBe("available");
            });
          }
        } catch (error) {
          console.error("Failed to cancel reconnect during cleanup:", error);
        } finally {
          fixture.offline = null;
          offline.resolve();
        }
      },
    };
    await act(() => {
      fixture.offline = offline.promise;
      dropped = fixture.dropConnection.size > 0;
      for (const drop of fixture.dropConnection) drop();
      fixture.dropConnection.clear();
    });
    await vi.waitFor(() =>
      expect(popoutView().document.body.textContent).toContain("Server disconnected"),
    );
    fixture.offline = null;
    offline.resolve();
    await vi.waitFor(() => {
      const snapshot = appAtomRegistry.get(environmentSession.sessionSnapshotAtom(ENVIRONMENT_ID));
      expect(snapshot._tag).toBe("Success");
      expect(snapshot.waiting).toBe(false);
      if (snapshot._tag === "Success") {
        expect(snapshot.value.transport).not.toBe(previousTransport);
      }
    });
    settled = true;
    await vi.waitFor(() => expect(popoutView().document.body.textContent).toContain("Live"));
  });

  it("docks Monitors after access drops and returns when no window was left open", async () => {
    await using app = await setupDesktop();
    await act(() => {
      for (const set of fixture.setMonitors) set(false);
    });
    await expect.element(toggleMonitors()).not.toBeInTheDocument();
    await act(() => {
      for (const set of fixture.setMonitors) set(true);
    });
    await expect.element(toggleMonitors()).toBeVisible();
    await vi.waitFor(() => expect(app.bridge.allowMonitorsPopoutRestore).toHaveBeenCalled());

    await toggleMonitors().click();
    expect(useMonitorsPopoutStore.getState().popout === null).toBe(true);
    await expect.element(monitors()).toBeVisible();
  });

  /** Stands in for Windows and Linux, where the window's own buttons cover its top right. */
  function drawNativeButtons(doc: Document) {
    doc.documentElement.style.setProperty("--workspace-native-controls-inset", "150px");
    doc.documentElement.classList.add("wco");
    return {
      [Symbol.dispose]() {
        doc.documentElement.style.removeProperty("--workspace-native-controls-inset");
        doc.documentElement.classList.remove("wco");
      },
    };
  }

  /** How far the header's controls end from its right edge. */
  const clearOfCorner = (header: Element) =>
    header.getBoundingClientRect().right -
    Math.max(
      ...Array.from(header.querySelectorAll("button"), (b) => b.getBoundingClientRect().right),
    );

  it.each([
    {
      place: "docked panel",
      show: async () => {
        await toggleMonitors().click();
        await expect.element(monitors()).toBeVisible();
        return document;
      },
    },
    {
      place: "docked sheet",
      show: async () => {
        await page.viewport(900, 900);
        await toggleMonitors().click();
        await expect.element(page.getByRole("dialog", { name: "Monitors" })).toBeVisible();
        return document;
      },
    },
    {
      place: "Monitors page",
      show: async () => {
        await act(() => currentRouter!.history.push("/monitors"));
        await expect.element(page.getByTitle("Back")).toBeVisible();
        return document;
      },
    },
    {
      place: "Monitors window",
      show: async () => {
        await popOutDocked();
        return popoutView().document;
      },
    },
  ])("keeps the $place header clear of the native window buttons", async ({ show }) => {
    await using _app = await setupDesktop();
    const doc = await show();
    const gap = () => {
      const control = doc.querySelector('[aria-label="Close Monitors"], [title="Back"]');
      return clearOfCorner(control!.closest("header")!);
    };
    // Nothing is reserved where the window has no buttons over the page.
    await vi.waitFor(() => expect(gap()).toBeLessThan(20));
    using _buttons = drawNativeButtons(doc);
    await vi.waitFor(() => expect(gap()).toBeGreaterThanOrEqual(150));
  });

  it("forgets the window only when the user takes Monitors back, not on reload or quit", async () => {
    await using app = await setupDesktop();
    await popOutDocked();
    // What a quit, reload or destroyed window looks like to the page.
    await act(() => void popoutView().dispatchEvent(new Event("pagehide")));
    expect(useMonitorsPopoutStore.getState().popout).toBeNull();
    expect(app.bridge.forgetMonitorsPopout).not.toHaveBeenCalled();

    await toggleMonitors().click();
    await popOutButton().click();
    await clickInPopout("Dock Monitors");
    expect(app.bridge.forgetMonitorsPopout).toHaveBeenCalledTimes(1);
  });

  it("brings the window back once Monitors is available after a restart", async () => {
    const bridge = fakeDesktopBridge(true);
    vi.stubGlobal("desktopBridge", bridge);
    using _bridge = { [Symbol.dispose]: () => void vi.unstubAllGlobals() };
    await using _app = await setup();
    await vi.waitFor(() => expect(useMonitorsPopoutStore.getState().popout).not.toBeNull());
    expect(bridge.allowMonitorsPopoutRestore).toHaveBeenLastCalledWith(
      useMonitorsPopoutStore.getState().popout!.name,
    );
    expect(bridge.allowThreadPopout).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(feeds).toBe(1));
    await act(() => closeMonitorsPopout());
  });

  it.each([
    { outcome: "was not left open", allowed: false, opens: 0, forgets: 0 },
    { outcome: "cannot be made", allowed: true, opens: 1, forgets: 1 },
  ])("stays quiet when the window $outcome", async ({ allowed, opens, forgets }) => {
    await using app = await setupDesktop();
    app.bridge.allowMonitorsPopoutRestore.mockResolvedValue(allowed);
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    await act(async () => {
      restoreMonitorsPopout(() => {});
      // Joins the restore that is still pending, to know when it has finished.
      await openMonitorsPopout(() => {});
    });
    expect(open).toHaveBeenCalledTimes(opens);
    expect(app.bridge.forgetMonitorsPopout).toHaveBeenCalledTimes(forgets);
    expect(useMonitorsPopoutStore.getState().popout).toBeNull();
    expect(document.querySelector("[data-slot='toast-popup']")).toBeNull();
  });

  it("gives each window its own name, and acts on the current one", async () => {
    await using app = await setupDesktop();
    using open = vi.spyOn(window, "open");
    const current = () => useMonitorsPopoutStore.getState().popout!;
    await act(() => openMonitorsPopout(() => {}));
    const first = current();
    await act(async () => {
      closeMonitorsPopout();
      await openMonitorsPopout(() => {});
    });
    const second = current();
    // The desktop app knows a window by its name, so a closing one must not share it.
    const names = open.mock.calls.map(([, name]) => name!);
    expect(names[0]).not.toBe(names[1]);
    expect(names.every((name) => name.startsWith(MONITORS_POPOUT_NAME_PREFIX))).toBe(true);
    expect(app.bridge.allowThreadPopout.mock.calls).toEqual(names.map((name) => [name]));

    // A late event from the closed window leaves the new one alone.
    await act(() => void first.window.dispatchEvent(new Event("pagehide")));
    expect(current() === second).toBe(true);
    expect(second.window.closed).toBe(false);
    await act(() => openMonitorsPopout(() => {}));
    expect(app.bridge.revealThreadPopout).toHaveBeenLastCalledWith(names[1]);
    expect(open).toHaveBeenCalledTimes(2);

    // The current window's own close still counts.
    await act(() => void second.window.dispatchEvent(new Event("pagehide")));
    expect(useMonitorsPopoutStore.getState().popout).toBeNull();
  });

  // Last: the connection keeps the revoked config.
  it("closes once the server takes Monitors away, and offers no other window", async () => {
    await using app = await setupDesktop();
    await act(() => app.router.history.push("/monitors"));
    await expect.element(popOutButton()).toBeVisible();
    await act(() => app.router.history.push(threadPath));
    await popOutDocked();
    const view = popoutView();
    await act(() => {
      for (const set of fixture.setMonitors) set(false);
    });
    await vi.waitFor(() => expect(useMonitorsPopoutStore.getState().popout).toBeNull());
    expect(view.closed).toBe(true);

    await act(() => app.router.history.push("/monitors"));
    await expect
      .element(page.getByText("Monitors are unavailable for this connection."))
      .toBeVisible();
    expect(popOutButton().query()).toBeNull();
  });
});

describe("Monitors CI tab", () => {
  const CI_NOW = Date.UTC(2026, 11, 23, 19, 15, 0);
  const thread = threadWithHistory("monitors-ci-workspace", 1);
  const threadPath = `/${ENVIRONMENT_ID}/${thread.id}`;

  function syntheticHistory(endMs: number): NonNullable<MonitorsCiSnapshot["history"]> {
    const baseMin = Math.floor(endMs / 60_000) * 60_000;
    const poolAPoints = Array.from({ length: 56 }, (_, idx) => {
      const offset = 59 - idx;
      if (offset === 20 || offset === 19) return null;
      const atMs = baseMin - offset * 60_000;
      const hostA = (idx % 3) + 1;
      const hostB = idx % 4 === 0 ? 2 : 1;
      const queued = idx % 5 === 0 ? 2 : idx % 3 === 0 ? 1 : 0;
      return {
        atMs,
        running: hostA + hostB,
        queued,
        hosts: {
          "host-a": { running: hostA, queued: 0 },
          "host-b": { running: hostB, queued },
        },
      };
    }).filter((p): p is NonNullable<typeof p> => p !== null);
    const poolBPoints = Array.from({ length: 50 }, (_, idx) => {
      const offset = 49 - idx;
      if (offset === 20 || offset === 19 || offset === 10) return null;
      return {
        atMs: baseMin - offset * 60_000,
        running: idx % 2,
        queued: idx % 7 === 0 ? 1 : 0,
        hosts: null,
      };
    }).filter((p): p is NonNullable<typeof p> => p !== null);
    return {
      "pool-a": { points: poolAPoints, total: poolAPoints.length },
      "pool-b": { points: poolBPoints, total: poolBPoints.length },
    };
  }

  function syntheticCiSnapshot(
    overrides: Partial<MonitorsCiSnapshot> = {},
    jobRefMs: number = CI_NOW,
  ): MonitorsCiSnapshot {
    return {
      version: 3,
      updatedAtMs: CI_NOW - 8_000,
      pollFailed: false,
      errorCount: 0,
      apiRequestsTotal: 155,
      limits: null,
      history: syntheticHistory(CI_NOW - 8_000),
      pools: null,
      jobs: {
        total: 6,
        items: [
          {
            jobId: "700001",
            repo: "example/app",
            workflow: "Checks",
            name: "server tests",
            pool: "pool-a",
            pr: 12,
            branch: "feat/ci",
            runner: "r-1",
            status: "in_progress",
            sinceMs: jobRefMs - 71_000,
            estimateSec: 100,
            bairHost: "host-a",
          },
          {
            jobId: "700002",
            repo: "example/tool",
            workflow: "Build",
            name: "package",
            pool: "pool-a",
            pr: 31,
            branch: "feat/pkg",
            runner: "r-2",
            status: "in_progress",
            sinceMs: jobRefMs - 296_000,
            estimateSec: 200,
            bairHost: "host-b",
          },
          {
            jobId: null,
            repo: "example/site",
            workflow: "Checks",
            name: "browser tests",
            pool: "pool-c",
            pr: null,
            branch: "main",
            runner: null,
            status: "in_progress",
            sinceMs: jobRefMs - 131_000,
            estimateSec: null,
            bairHost: "host-jobs-only",
          },
          {
            jobId: "700004",
            repo: "example/app",
            workflow: "Checks",
            name: "web tests",
            pool: "pool-b",
            pr: 15,
            branch: "feat/web",
            runner: null,
            status: "queued",
            sinceMs: jobRefMs - 250_000,
            estimateSec: null,
            bairHost: null,
          },
          {
            jobId: null,
            repo: null,
            workflow: "Build",
            name: "orphan job",
            pool: null,
            pr: 99,
            branch: "dev",
            runner: null,
            status: "queued",
            sinceMs: null,
            estimateSec: null,
            bairHost: null,
          },
          {
            jobId: "700006",
            repo: "example/app",
            workflow: "Release",
            name: "custom check",
            pool: "pool-a",
            pr: 18,
            branch: "release",
            runner: null,
            status: "custom_hold",
            sinceMs: jobRefMs - 40_000,
            estimateSec: null,
            bairHost: "host-a",
          },
        ],
      },
      recent: {
        total: 4,
        items: [
          {
            jobId: "699901",
            repo: "example/app",
            workflow: "Checks",
            name: "server tests",
            conclusion: "success",
            pr: 11,
            branch: "main",
            finishedAtMs: jobRefMs - 300_000,
            durationSec: 941,
          },
          {
            jobId: "699902",
            repo: "example/tool",
            workflow: "Build",
            name: "package",
            conclusion: "failure",
            pr: 30,
            branch: "main",
            finishedAtMs: jobRefMs - 600_000,
            durationSec: 198,
          },
          {
            jobId: "699903",
            repo: "example/app",
            workflow: "Checks",
            name: "lint",
            conclusion: "skipped",
            pr: 10,
            branch: "main",
            finishedAtMs: jobRefMs - 900_000,
            durationSec: 62,
          },
          {
            jobId: null,
            repo: "example/site",
            workflow: "Checks",
            name: "custom step",
            conclusion: "mystery_state",
            pr: null,
            branch: "main",
            finishedAtMs: null,
            durationSec: null,
          },
        ],
      },
      droppedRows: 2,
      ...overrides,
    };
  }

  async function setupCi(
    events: readonly MonitorsFeedEvent[],
    options: {
      path?: string;
      viewport?: readonly [number, number];
      theme?: "dark" | "light";
      tab?: string;
      mode?: "off" | "docked" | "expanded";
      locale?: string;
    } = {},
  ) {
    await using resources = new AsyncDisposableStack();
    const {
      path = "/monitors?tab=ci",
      viewport = [1280, 900],
      theme = "dark",
      tab = "ci",
      mode = "off",
      locale = "en",
    } = options;
    fixture.monitors = true;
    const prevDark = document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", theme === "dark");
    resources.defer(() => {
      document.documentElement.classList.toggle("dark", prevDark);
      fixture.monitors = false;
    });
    resources.use(vi.spyOn(Date, "now").mockReturnValue(CI_NOW));
    resources.use(installFakeEnvironment([thread]));
    resources.use(answerRpc(WS_METHODS.subscribeMonitors, () => Stream.fromIterable(events)));
    useMonitorsUiStore.setState({ mode, width: 480, tab });
    useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(viewport[0], viewport[1]);
    const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
    await router.load();
    resources.use(
      await render(<AppRoot router={router} />, {
        // AppRoot brings its own router.
        router: false,
        locale,
      }),
    );
    return resources.move();
  }

  it("opens job links from the Monitors window outside the app", async () => {
    const ci: MonitorsCiState = {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot(),
      lastGoodAtMs: CI_NOW - 8_000,
    };
    await using _app = await setupCi(
      [
        { type: "snapshot", machines: [] },
        { type: "ci", ci },
      ],
      { path: threadPath },
    );
    const openExternal = vi.fn(async () => true);
    vi.stubGlobal("desktopBridge", {
      allowThreadPopout: async () => {},
      revealThreadPopout: async () => {},
      getLocalEnvironmentBootstraps: () => [],
      getLocalEnvironmentEnabled: () => true,
      onMenuAction: () => () => {},
      getWindowZoomFactor: () => 1,
      openExternal,
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await act(() => closeMonitorsPopout());
      vi.unstubAllGlobals();
    });
    await act(async () => {
      await openMonitorsPopout(() => {});
    });
    const view = useMonitorsPopoutStore.getState().popout!.window;
    const links = () => [
      ...view.document.querySelectorAll<HTMLAnchorElement>('a[target="_blank"]'),
    ];
    await vi.waitFor(() => expect(links().length).toBeGreaterThan(1));
    const hrefs = links().map((link) => link.href);
    await act(async () => {
      for (const link of links()) link.click();
    });
    await vi.waitFor(() => expect(openExternal.mock.calls).toEqual(hrefs.map((href) => [href])));
  });

  it("renders the CI tab with empty machines, estimates, links, table toggle, and footer", async () => {
    const ci: MonitorsCiState = {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot(),
      lastGoodAtMs: CI_NOW - 8_000,
    };
    await using _app = await setupCi([
      { type: "snapshot", machines: [] },
      { type: "ci", ci },
    ]);

    await expect.element(page.getByText("Live", { exact: true })).toBeVisible();
    await expect.element(page.getByText("about 71%", { exact: true })).toBeVisible();
    await expect.element(page.getByText("1m 36s over", { exact: true })).toBeVisible();
    await expect.element(page.getByText("No estimate", { exact: true })).toBeVisible();
    await expect.element(page.getByText("custom_hold", { exact: true })).toBeVisible();
    await expect.element(page.getByText("mystery_state", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("2 rows in the CI snapshot could not be read.", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("155 CI status requests used.", { exact: true }))
      .toBeVisible();

    // Links only when repo + number are present
    const prLink = page.getByRole("link", { name: "#12" });
    await expect.element(prLink).toHaveAttribute("href", "https://github.com/example/app/pull/12");
    const jobLink = page.getByRole("link", { name: "server tests" }).first();
    await expect
      .element(jobLink)
      .toHaveAttribute("href", "https://github.com/example/app/runs/700001");
    expect(page.getByRole("link", { name: "#99" }).query()).toBeNull();
    expect(page.getByRole("link", { name: "browser tests" }).query()).toBeNull();

    // Chart live right-edge label and Show table toggle via keyboard
    await expect.element(page.getByText("Now", { exact: true })).toBeVisible();
    const showTable = page.getByRole("button", { name: "Show table" });
    showTable.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("table", { name: "CI jobs over the last 60 minutes" }))
      .toBeVisible();
    await expect.element(page.getByRole("columnheader", { name: "host-a" })).toBeVisible();
    await expect.element(page.getByRole("columnheader", { name: "pool-b" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Show chart" })).toBeVisible();
  });

  it("shows capped at-least counts and Not available for null fields without fake zeros", async () => {
    const cappedCi: MonitorsCiState = {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot({
        jobs: {
          total: 250,
          items: [
            {
              jobId: "700001",
              repo: "example/app",
              workflow: "Checks",
              name: "server tests",
              pool: "pool-a",
              pr: 12,
              branch: "main",
              runner: null,
              status: "in_progress",
              sinceMs: CI_NOW - 30_000,
              estimateSec: null,
              bairHost: "host-a",
            },
          ],
        },
        history: null,
        recent: null,
        apiRequestsTotal: null,
        droppedRows: 0,
      }),
      lastGoodAtMs: CI_NOW - 8_000,
    };
    await using _app = await setupCi([
      { type: "snapshot", machines: [] },
      { type: "ci", ci: cappedCi },
    ]);
    await expect.element(page.getByText("At least 1", { exact: true })).toBeVisible();
    await expect.element(page.getByText("At least 0", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("At least 1 (showing 1 of 250)", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("At least 0 (showing 1 of 250)", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("CI status requests used: Not available", { exact: true }))
      .toBeVisible();
  });

  it("renders stale state with frozen job times and last-reading chart edge, and unconfigured with no numbers", async () => {
    const staleAt = CI_NOW - 840_000;
    const staleCi: MonitorsCiState = {
      state: "stale",
      staleCause: "age",
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot(
        {
          updatedAtMs: staleAt,
          history: syntheticHistory(staleAt),
        },
        staleAt,
      ),
      lastGoodAtMs: staleAt,
    };
    {
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: staleCi },
      ]);
      await expect.element(page.getByText("Stale", { exact: true })).toBeVisible();
      await expect
        .element(
          page.getByText("CI snapshot is 14m 00s old. This does not mean CI has failed.", {
            exact: true,
          }),
        )
        .toBeVisible();
      // C3: right edge does not say "Now" when stale
      expect(page.getByText("Now", { exact: true }).query()).toBeNull();
      // C8: elapsed, estimate, "over", and "Oldest" stay fixed at staleAt instead of growing by 14m
      await expect.element(page.getByText("1m 11s", { exact: true })).toBeVisible();
      await expect.element(page.getByText("about 71%", { exact: true })).toBeVisible();
      await expect.element(page.getByText("1m 36s over", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Oldest 4m 10s", { exact: true })).toBeVisible();
    }

    const pollFailedCi: MonitorsCiState = {
      state: "stale",
      staleCause: "poll_failed",
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot(
        {
          updatedAtMs: staleAt,
          pollFailed: true,
          history: syntheticHistory(staleAt),
        },
        staleAt,
      ),
      lastGoodAtMs: staleAt,
    };
    {
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: pollFailedCi },
      ]);
      await expect.element(page.getByText("Last CI poll failed.", { exact: true })).toBeVisible();
      await expect.element(page.getByText("about 71%", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Oldest 4m 10s", { exact: true })).toBeVisible();
    }

    const unconfiguredCi: MonitorsCiState = {
      state: "unconfigured",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: null,
      lastGoodAtMs: null,
    };
    {
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: unconfiguredCi },
      ]);
      await expect.element(page.getByText("Not set up", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("CI monitoring is not set up on this server.", { exact: true }))
        .toBeVisible();
      expect(page.getByText("CI status requests used").query()).toBeNull();
    }
  });

  it("renders snapshot names matching Object.prototype keys without crashing", async () => {
    const baseMin = Math.floor((CI_NOW - 8_000) / 60_000) * 60_000;
    const hosts = Object.fromEntries([
      ["constructor", { running: 1, queued: 0 }],
      ["__proto__", { running: 1, queued: 0 }],
    ]);
    const history = Object.fromEntries([
      ["constructor", { total: 1, points: [{ atMs: baseMin, running: 2, queued: 0, hosts }] }],
      ["__proto__", { total: 1, points: [{ atMs: baseMin, running: 1, queued: 0, hosts: null }] }],
    ]);
    const protoCi: MonitorsCiState = {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot({
        history,
        jobs: {
          total: 1,
          items: [
            {
              jobId: "700010",
              repo: "example/app",
              workflow: "Checks",
              name: "proto job",
              pool: "__proto__",
              pr: 12,
              branch: "main",
              runner: null,
              status: "in_progress",
              sinceMs: CI_NOW - 50_000,
              estimateSec: 100,
              bairHost: "constructor",
            },
          ],
        },
        recent: {
          total: 2,
          items: [
            {
              jobId: "699910",
              repo: "example/app",
              workflow: "Checks",
              name: "ctor check",
              conclusion: "constructor",
              pr: 11,
              branch: "main",
              finishedAtMs: CI_NOW - 60_000,
              durationSec: 45,
            },
            {
              jobId: "699911",
              repo: "example/app",
              workflow: "Checks",
              name: "proto check",
              conclusion: "__proto__",
              pr: 11,
              branch: "main",
              finishedAtMs: CI_NOW - 120_000,
              durationSec: 30,
            },
          ],
        },
      }),
      lastGoodAtMs: CI_NOW - 8_000,
    };
    await using _app = await setupCi([
      { type: "snapshot", machines: [] },
      { type: "ci", ci: protoCi },
    ]);
    await expect.element(page.getByText("ctor check", { exact: true })).toBeVisible();
    await expect.element(page.getByText("proto check", { exact: true })).toBeVisible();
    await expect.element(page.getByText("about 50%", { exact: true })).toBeVisible();
  });

  it("switches to the CI tab in docked mode and stays within 390px viewport width", async () => {
    const ci: MonitorsCiState = {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot(),
      lastGoodAtMs: CI_NOW - 8_000,
    };
    {
      await using _app = await setupCi(
        [
          { type: "snapshot", machines: [] },
          { type: "ci", ci },
        ],
        { path: threadPath, viewport: [1480, 900], theme: "dark", tab: "ci", mode: "docked" },
      );
      await expect.element(page.getByText("about 71%", { exact: true })).toBeVisible();
    }
    await using _app = await setupCi(
      [
        { type: "snapshot", machines: [] },
        { type: "ci", ci },
      ],
      { path: threadPath, viewport: [390, 844], theme: "dark", tab: "overview", mode: "docked" },
    );
    const ciTab = page.getByRole("button", { name: "CI", exact: true });
    await expect.element(ciTab).toBeVisible();
    await ciTab.click();
    expect(useMonitorsUiStore.getState().tab).toBe("ci");
    await expect.element(page.getByText("about 71%", { exact: true })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  it("F-1/F-3: uses snapshot.updatedAtMs over lastGoodAtMs and keeps ticking age out of role=status", async () => {
    const twoHoursAgo = CI_NOW - 7_200_000;
    const readThreeSecAgo = CI_NOW - 3_000;
    {
      const staleTwoHours: MonitorsCiState = {
        state: "stale",
        staleCause: "age",
        receivedVersion: null,
        expectedVersion: 3,
        snapshot: syntheticCiSnapshot(
          { updatedAtMs: twoHoursAgo, history: syntheticHistory(twoHoursAgo) },
          twoHoursAgo,
        ),
        lastGoodAtMs: readThreeSecAgo,
      };
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: staleTwoHours },
      ]);
      await expect
        .element(
          page.getByText("CI snapshot is 2h 00m old. This does not mean CI has failed.", {
            exact: true,
          }),
        )
        .toBeVisible();
      await expect.element(page.getByText("about 71%", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Oldest 4m 10s", { exact: true })).toBeVisible();
      const statusText = [...document.querySelectorAll('[role="status"]')]
        .map((el) => el.textContent ?? "")
        .join(" ");
      expect(statusText).toContain("Stale");
      expect(statusText).not.toContain("2h 00m");
    }

    {
      const futureAt = CI_NOW + 300_000;
      const futureCi: MonitorsCiState = {
        state: "stale",
        staleCause: "future",
        receivedVersion: null,
        expectedVersion: 3,
        snapshot: syntheticCiSnapshot(
          { updatedAtMs: futureAt, history: syntheticHistory(futureAt) },
          futureAt,
        ),
        lastGoodAtMs: readThreeSecAgo,
      };
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: futureCi },
      ]);
      await expect
        .element(page.getByText("CI snapshot clock is ahead by 5m 00s.", { exact: true }))
        .toBeVisible();
      expect(page.getByText(/Showing last snapshot from/).query()).toBeNull();
    }

    {
      const liveCi: MonitorsCiState = {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: 3,
        snapshot: syntheticCiSnapshot({ updatedAtMs: CI_NOW - 8_000 }),
        lastGoodAtMs: readThreeSecAgo,
      };
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: liveCi },
      ]);
      await expect.element(page.getByText("Updated 8s ago", { exact: true })).toBeVisible();
      const statusText = [...document.querySelectorAll('[role="status"]')]
        .map((el) => el.textContent ?? "")
        .join(" ");
      expect(statusText).toContain("Live");
      expect(statusText).not.toContain("8s ago");
      expect(statusText).not.toContain("Updated");
    }
  });

  it("F-2: distinguishes gap minutes from real zeros in chart, legend, and table across both themes", async () => {
    const baseMin = Math.floor((CI_NOW - 8_000) / 60_000) * 60_000;
    const history: NonNullable<MonitorsCiSnapshot["history"]> = {
      "pool-a": {
        total: 2,
        points: [
          { atMs: baseMin - 2 * 60_000, running: 2, queued: 1, hosts: null },
          { atMs: baseMin - 1 * 60_000, running: 0, queued: 0, hosts: null },
          // baseMin (slot 59) is a gap — no reading
        ],
      },
    };
    const ci: MonitorsCiState = {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot({ updatedAtMs: baseMin, history }),
      lastGoodAtMs: CI_NOW - 2_000,
    };

    for (const theme of ["dark", "light"] as const) {
      await using _app = await setupCi(
        [
          { type: "snapshot", machines: [] },
          { type: "ci", ci },
        ],
        { theme },
      );
      await expect.element(page.getByText("No reading", { exact: true })).toBeVisible();
      const chartImg = document.querySelector('[role="img"]')!;
      const slots = [...chartImg.children] as HTMLElement[];
      const realZeroSlot = slots[58]!;
      const gapSlot = slots[59]!;
      expect(realZeroSlot.dataset.gap).toBeUndefined();
      expect(gapSlot.dataset.gap).toBe("true");
      expect(getComputedStyle(gapSlot).backgroundImage).not.toBe(
        getComputedStyle(realZeroSlot).backgroundImage,
      );

      await page.getByRole("button", { name: "Show table" }).click();
      const gapRows = document.querySelectorAll('tbody tr[data-gap="true"]');
      expect(gapRows.length).toBeGreaterThan(0);
      expect(gapRows[0]!.textContent).toContain("No reading");
      // Near-miss control: real zero row shows 0, not "No reading"
      const rows = [...document.querySelectorAll("tbody tr")];
      expect(rows[58]!.textContent).toContain("0");
      expect(rows[58]!.textContent).not.toContain("No reading");
    }
  });

  it("F-4: distinguishes capped empty lists from truly empty uncapped lists", async () => {
    {
      const cappedEmptyCi: MonitorsCiState = {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: 3,
        snapshot: syntheticCiSnapshot({
          jobs: {
            total: 250,
            items: [
              {
                jobId: "700006",
                repo: "example/app",
                workflow: "Release",
                name: "custom check",
                pool: "pool-a",
                pr: 18,
                branch: "release",
                runner: null,
                status: "custom_hold",
                sinceMs: CI_NOW - 40_000,
                estimateSec: null,
                bairHost: "host-a",
              },
            ],
          },
          recent: { total: 20, items: [] },
        }),
        lastGoodAtMs: CI_NOW - 2_000,
      };
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: cappedEmptyCi },
      ]);
      await expect
        .element(page.getByText("No running jobs in the shown list.", { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByText("No waiting jobs in the shown list.", { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByText("No recent jobs in the shown list.", { exact: true }))
        .toBeVisible();
      expect(page.getByText("No running jobs.", { exact: true }).query()).toBeNull();
      expect(page.getByText("No waiting jobs.", { exact: true }).query()).toBeNull();
      expect(page.getByText("No recent jobs.", { exact: true }).query()).toBeNull();
    }

    // Near-miss control: uncapped empty lists still say "No ... jobs."
    {
      const uncappedEmptyCi: MonitorsCiState = {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: 3,
        snapshot: syntheticCiSnapshot({
          jobs: { total: 0, items: [] },
          recent: { total: 0, items: [] },
        }),
        lastGoodAtMs: CI_NOW - 2_000,
      };
      await using _app = await setupCi([
        { type: "snapshot", machines: [] },
        { type: "ci", ci: uncappedEmptyCi },
      ]);
      await expect.element(page.getByText("No running jobs.", { exact: true })).toBeVisible();
      await expect.element(page.getByText("No waiting jobs.", { exact: true })).toBeVisible();
      await expect.element(page.getByText("No recent jobs.", { exact: true })).toBeVisible();
    }
  });

  it("F-7: keeps the last reading note off the chart's axis row", async () => {
    const stale: MonitorsCiState = {
      state: "stale",
      staleCause: "age",
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot({ history: syntheticHistory(CI_NOW - 900_000) }),
      lastGoodAtMs: CI_NOW - 2_000,
    };
    await using _app = await setupCi([
      { type: "snapshot", machines: [] },
      { type: "ci", ci: stale },
    ]);
    const note = page.getByText(/^Last reading /);
    await expect.element(note).toBeVisible();
    const chart = document.querySelector('[role="img"]')!.getBoundingClientRect();
    const axisStart = [...document.querySelectorAll("span")].find(
      (el) => el.textContent?.match(/^\d+:\d{2}/) && el.getBoundingClientRect().top >= chart.bottom,
    )!;
    expect(note.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
      axisStart.getBoundingClientRect().bottom,
    );
  });

  function syntheticPools(): NonNullable<MonitorsCiSnapshot["pools"]> {
    type Host = NonNullable<NonNullable<MonitorsCiSnapshot["pools"]>["bair"]>["items"][number];
    type Hold = Host["slotHolds"]["holds"]["items"][number];
    const report = (
      status: Host["slotHolds"]["status"],
      coverage: Host["slotHolds"]["coverage"],
      items: Hold[] = [],
    ): Host["slotHolds"] => ({
      status,
      coverage,
      scope: null,
      repo: null,
      updatedAtMs: CI_NOW - 8_000,
      activeSlots: null,
      maxSlots: null,
      receivedVersion: null,
      expectedVersion: 1,
      holds: { items, total: items.length },
    });
    const host = (
      name: string,
      slots: number,
      activeJobs: number,
      slotHolds: Host["slotHolds"],
      state = "active",
    ): Host => ({
      unit: `ci-${name}`,
      host: name,
      state,
      slots,
      activeJobs,
      vms: activeJobs,
      queueDepth: 0,
      measuredAtMs: null,
      lastSuccessfulPollAtMs: null,
      holdReason: null,
      repos: null,
      overflowRepos: null,
      overflowMode: null,
      overflowActiveJobs: null,
      installedConfig: null,
      limits: null,
      effectiveLimits: {
        maxParallel: null,
        maxJobMinutes: null,
        overflowAfterSec: null,
        overflowMaxParallel: null,
      },
      g3OverflowConfigured: null,
      g3OverflowEligible: null,
      g3OverflowReason: null,
      slotHolds,
    });
    const hold = (code: string, jobId: string | null = null): Hold => ({
      code,
      slots: 1,
      repo: null,
      jobId,
      detail: null,
      cooldownSec: null,
      retrySec: 120,
    });
    const hosts = [
      host(
        "host-a",
        6,
        3,
        report("reported", "host", [
          { ...hold("memory_pressure", "700001"), repo: "example/app" },
          hold("brand_new_code"),
        ]),
      ),
      host("host-b", 3, 1, report("no_reason", "host")),
      host("host-c", 2, 0, report("no_reason", "partial")),
      host("host-d", 0, 0, report("not_reported", null), "standby"),
      host("host-e", 100_000, 2, report("malformed", null)),
    ];
    return {
      linux: { items: [{ unit: "ci-linux-1", state: "active", vms: 2 }], total: 1 },
      win: { items: [{ unit: "ci-win-1", state: null, vms: null }], total: 3 },
      g3: null,
      bair: { items: hosts, total: hosts.length },
    };
  }

  const runnersEvents = (state: MonitorsCiState["state"] = "ok"): readonly MonitorsFeedEvent[] => [
    { type: "snapshot", machines: [] },
    {
      type: "ci",
      ci: {
        state,
        staleCause: state === "stale" ? "age" : null,
        receivedVersion: null,
        expectedVersion: 3,
        snapshot: syntheticCiSnapshot({ pools: syntheticPools() }),
        lastGoodAtMs: CI_NOW - 2_000,
      },
    },
  ];
  const runners = () => page.getByRole("region", { name: "Runners" });
  const slotKinds = (host: string) =>
    [...document.querySelectorAll(`[data-host="${host}"] [data-slot-kind]`)].map((el) =>
      el.getAttribute("data-slot-kind"),
    );

  it.each([
    ["expanded", "dark", [1480, 900]],
    ["expanded", "light", [1480, 900]],
    ["docked", "dark", [1480, 900]],
    ["docked", "light", [1480, 900]],
    ["docked", "dark", [390, 844]],
    ["docked", "light", [390, 844]],
  ] as const)("shows runner slots and reasons when %s, %s, %j", async (mode, theme, viewport) => {
    // The expanded view is the /monitors route; the dock sits beside a thread.
    await using _app = await setupCi(runnersEvents(), {
      ...(mode === "docked" ? { path: threadPath, mode } : {}),
      theme,
      viewport,
    });
    await expect.element(runners()).toBeVisible();
    await expect
      .element(page.getByText("2 ready, at least 1 not taking jobs, 100002 reason not reported"))
      .toBeVisible();
    await expect
      .element(
        page.getByRole("img", {
          name: "host-a: 3 of 6 slots in use, 0 ready, at least 1 not taking jobs, 2 reason not reported",
        }),
      )
      .toBeVisible();
    expect(slotKinds("host-a")).toEqual([
      "used",
      "used",
      "used",
      "held",
      "unreported",
      "unreported",
    ]);
    expect(slotKinds("host-b")).toEqual(["used", "ready", "ready"]);
    expect(slotKinds("host-c")).toEqual(["unreported", "unreported"]);
    expect(slotKinds("host-d")).toEqual([]);
    expect(slotKinds("host-e")).toEqual(["used", "unreported"]);
    const text = runners().element().textContent!;
    for (const words of [
      "Memory is under pressure.",
      "Reason not reported brand_new_code",
      "Retry in 2m 00s.",
      "Repository: example/app.",
      "2 slots are ready.",
      "2 free slots: reason not reported",
      "At least 1 slot not taking jobs.",
      "The slot report covers only a separately switched repository.",
      "The slot report could not be read.",
      "Standby. No slots are open.",
      "Free, not taking jobs",
      "VMs: not reported",
      "Showing 1 of 3",
      "Not reported",
    ]) {
      expect(text).toContain(words);
    }
    const chart = document.querySelector('[role="img"]')!.getBoundingClientRect();
    const column = runners().element().getBoundingClientRect();
    // Side by side only when the panel is wide; otherwise Runners follows the jobs.
    if (mode === "expanded") expect(column.left).toBeGreaterThanOrEqual(chart.right);
    else expect(column.top).toBeGreaterThanOrEqual(chart.bottom);
    expect(column.right).toBeLessThanOrEqual(viewport[0]);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport[0]);
  });

  it("counts no slot as ready on a stale feed", async () => {
    await using _app = await setupCi(runnersEvents("stale"));
    await expect
      .element(page.getByText("Last known figures. No slot is counted as ready."))
      .toBeVisible();
    await expect
      .element(page.getByText("0 ready, at least 1 not taking jobs, 100004 reason not reported"))
      .toBeVisible();
    expect(slotKinds("host-b")).toEqual(["used", "unreported", "unreported"]);
  });

  const runnersCi = (
    hosts: (
      host: NonNullable<ReturnType<typeof syntheticPools>["bair"]>["items"][number],
    ) => ReturnType<typeof syntheticPools>["bair"],
  ): MonitorsCiState => {
    const pools = syntheticPools();
    return {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot({ pools: { ...pools, bair: hosts(pools.bair!.items[0]!) } }),
      lastGoodAtMs: CI_NOW,
    };
  };

  it("F-10: draws no slot blocks when jobs in use are not reported", async () => {
    const ci = runnersCi((row) => ({ items: [{ ...row, slots: 4, activeJobs: null }], total: 1 }));
    await using _app = await setupCi([{ type: "ci", ci }]);
    await expect.element(page.getByText("Jobs in use: not reported")).toBeVisible();
    expect(slotKinds("host-a")).toEqual([]);
    expect(document.querySelector('[data-host="host-a"] [role="img"]')).toBeNull();
    expect(document.querySelector('[data-host="host-a"]')!.textContent).toContain(
      "Not reported / 4",
    );
  });

  it.each([
    ["docked", [390, 844]],
    ["docked", [1480, 900]],
    ["off", [1480, 900]],
    ["off", [390, 844]],
  ] as const)(
    "F-11: shows long host and unit names whole when %s at %j",
    async (mode, viewport) => {
      const prefix = "ci-regional-runner-with-a-long-shared-prefix-";
      const names = [`${prefix}east`, `${prefix}west`];
      const unit = `${prefix}linux-unit`;
      const base = runnersCi((row) => ({
        items: names.map((host) => ({ ...row, host, unit: host })),
        total: 2,
      }));
      const ci: MonitorsCiState = {
        ...base,
        snapshot: {
          ...base.snapshot!,
          pools: {
            ...base.snapshot!.pools!,
            linux: { items: [{ unit, state: "active", vms: 2 }], total: 1 },
          },
        },
      };
      await using _app = await setupCi([{ type: "ci", ci }], {
        ...(mode === "docked" ? { path: threadPath, mode } : {}),
        viewport,
      });
      await expect.element(runners()).toBeVisible();
      for (const name of [...names, unit]) {
        const element = runners().getByText(name, { exact: true }).element() as HTMLElement;
        expect(element.scrollWidth, name).toBeLessThanOrEqual(element.clientWidth);
      }
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport[0]);
    },
  );

  it("F-12: leaves the slot figures alone until the CI reading changes", async () => {
    const { MonitorCiTab } = await import("../monitors/MonitorCiTab");
    const reading = (updatedAtMs: number) => {
      const ci = runnersCi((row) => ({ items: [{ ...row }], total: 1 }));
      const reads = vi.fn(() => 6);
      // One field each for the runner, overflow and controller sections.
      for (const field of ["slots", "overflowActiveJobs", "lastSuccessfulPollAtMs"]) {
        Object.defineProperty(ci.snapshot!.pools!.bair!.items[0]!, field, { get: reads });
      }
      return { ci: { ...ci, snapshot: { ...ci.snapshot!, updatedAtMs } }, reads };
    };
    let now = CI_NOW;
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const first = reading(CI_NOW - 8_000);
    await using screen = await render(<MonitorCiTab ci={first.ci} connected failed={false} />);
    await expect.element(runners()).toBeVisible();
    expect(first.reads).toHaveBeenCalled();
    first.reads.mockClear();
    // A hardware-only frame re-renders the parent with the same CI reading.
    await screen.rerender(<MonitorCiTab ci={first.ci} connected failed={false} />);
    const age = () => document.body.textContent!.match(/Updated (.+?) ago/)?.[1];
    const before = age();
    now += 1_000;
    await expect.poll(age, { timeout: 4_000 }).not.toBe(before);
    expect(first.reads).not.toHaveBeenCalled();
    const next = reading(CI_NOW);
    await screen.rerender(<MonitorCiTab ci={next.ci} connected failed={false} />);
    await expect.poll(() => next.reads.mock.calls.length).toBeGreaterThan(0);
  });

  it("reaches a held job's link by keyboard", async () => {
    await using _app = await setupCi(runnersEvents());
    const link = page.getByRole("link", { name: "Job #700001" });
    await expect
      .element(link)
      .toHaveAttribute("href", "https://github.com/example/app/runs/700001");
    page.getByRole("button", { name: "Show table" }).element().focus();
    for (let i = 0; i < 40 && document.activeElement !== link.element(); i++) {
      await userEvent.tab();
    }
    expect(document.activeElement).toBe(link.element());
  });

  const overview = { path: "/monitors?tab=overview", tab: "overview" } as const;
  const healthCard = () => page.getByRole("region", { name: "CI health" });
  const controller = (host: string) =>
    document.querySelector(`[data-controller="${host}"]`)!.textContent;

  function detailsCi(
    state: MonitorsCiState["state"] = "ok",
    names: readonly string[] = ["host-a", "host-b", "host-c", "constructor"],
  ): MonitorsCiState {
    const base = runnersCi((row) => {
      const configured = (value: number) => ({ value, source: "installed_config" as const });
      const overrides: Partial<typeof row>[] = [
        {
          state: "active",
          measuredAtMs: CI_NOW - 40_000,
          lastSuccessfulPollAtMs: CI_NOW - 90_000,
          overflowMode: "auto",
          overflowActiveJobs: 0,
          effectiveLimits: {
            ...row.effectiveLimits,
            overflowAfterSec: configured(300),
            overflowMaxParallel: { value: 2, source: "limits" },
          },
          g3OverflowReason: "overflow_image_mismatch",
        },
        {
          state: "__proto__",
          measuredAtMs: CI_NOW + 60_000,
          g3OverflowReason: "toString",
        },
        { state: null, g3OverflowConfigured: false },
        {},
      ];
      return {
        items: names.map((host, index) => ({ ...row, ...overrides[index], host, unit: host })),
        total: names.length,
      };
    });
    return { ...base, state, staleCause: state === "stale" ? "age" : null };
  }

  it("leads the Overview CI card with ready slots and opens the CI tab by keyboard", async () => {
    await using _app = await setupCi(runnersEvents(), overview);
    await expect.element(healthCard()).toBeVisible();
    const text = healthCard().element().textContent!;
    expect(text).toContain("Slots ready2");
    expect(text).toContain("2 ready, at least 1 not taking jobs, 100002 reason not reported");
    expect(text).toContain("Waiting2");
    expect(text).toContain("Live");
    expect(text).toContain("Updated 8s ago");
    expect(text.indexOf("Slots ready")).toBeLessThan(text.indexOf("Waiting"));
    expect(text.indexOf("Waiting")).toBeLessThan(text.indexOf("Live"));
    const open = page.getByRole("button", { name: "Open CI" });
    open.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(useMonitorsUiStore.getState().tab).toBe("ci");
    await expect.element(runners()).toBeVisible();
  });

  it("marks old figures on the Overview card and counts no slot as ready", async () => {
    await using _app = await setupCi(runnersEvents("stale"), overview);
    await expect.element(healthCard()).toBeVisible();
    const text = healthCard().element().textContent!;
    expect(text).toContain("Slots ready0");
    expect(text).toContain("Stale");
    expect(text).toContain("Showing last snapshot from 8s ago.");
    expect(text).toContain("Last known figures. No slot is counted as ready.");
  });

  it("shows Not available, not zero, for unreported figures and no figures without a snapshot", async () => {
    const empty = runnersCi(() => null);
    const nulls: MonitorsCiState = {
      ...empty,
      snapshot: { ...empty.snapshot!, pools: null, jobs: null },
    };
    {
      await using _app = await setupCi([{ type: "ci", ci: nulls }], overview);
      await expect.element(healthCard()).toBeVisible();
      const text = healthCard().element().textContent!;
      expect(text).toContain("Slots readyNot available");
      expect(text).toContain("WaitingNot available");
    }
    const unconfigured: MonitorsCiState = {
      state: "unconfigured",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: null,
      lastGoodAtMs: null,
    };
    await using _app = await setupCi([{ type: "ci", ci: unconfigured }], overview);
    await expect
      .element(healthCard().getByText("CI monitoring is not set up on this server."))
      .toBeVisible();
    const text = healthCard().element().textContent!;
    expect(text).not.toContain("Slots ready");
    expect(text).not.toContain("Waiting");
  });

  it("recounts the Overview card only when the CI reading changes", async () => {
    const { MonitorCiOverviewCard } = await import("../monitors/MonitorCiOverviewCard");
    const ci = runnersCi((row) => ({ items: [{ ...row }], total: 1 }));
    const reads = vi.fn(() => 6);
    Object.defineProperty(ci.snapshot!.pools!.bair!.items[0]!, "slots", { get: reads });
    let now = CI_NOW;
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const card = () => <MonitorCiOverviewCard ci={ci} connected failed={false} onOpen={() => {}} />;
    await using screen = await render(card());
    await expect.element(healthCard()).toBeVisible();
    expect(reads).toHaveBeenCalled();
    reads.mockClear();
    await screen.rerender(card());
    now += 1_000;
    await expect.element(page.getByText("Updated 9s ago")).toBeVisible();
    expect(reads).not.toHaveBeenCalled();
    const next = runnersCi((row) => ({ items: [{ ...row, slots: 9, activeJobs: 1 }], total: 1 }));
    await screen.rerender(
      <MonitorCiOverviewCard
        ci={{ ...next, snapshot: { ...next.snapshot!, jobs: { items: [], total: 0 } } }}
        connected
        failed={false}
        onOpen={() => {}}
      />,
    );
    await expect.poll(() => healthCard().element().textContent).toContain("Waiting0");
    expect(healthCard().element().textContent).toContain("7 reason not reported");
  });

  it.each(["docked", "off"] as const)(
    "F-5: keeps the Overview card inside 390px with long names when %s",
    async (mode) => {
      const prefix = "ci-regional-runner-with-a-long-shared-prefix-";
      const ci = detailsCi("ok", [`${prefix}east`, `${prefix}west`]);
      await using _app = await setupCi(
        [
          { type: "snapshot", machines: [] },
          { type: "ci", ci },
        ],
        {
          ...overview,
          ...(mode === "docked" ? { path: threadPath, mode } : {}),
          viewport: [390, 844],
        },
      );
      await expect.element(healthCard()).toBeVisible();
      const card = healthCard().element();
      const bounds = card.getBoundingClientRect();
      expect(bounds.right).toBeLessThanOrEqual(390);
      for (const element of card.querySelectorAll("*")) {
        expect(element.getBoundingClientRect().right, element.outerHTML).toBeLessThanOrEqual(
          bounds.right,
        );
      }
    },
  );

  const unreadCi = (readings: Partial<MonitorsCiSnapshot> = {}): MonitorsCiState => ({
    state: "ok",
    staleCause: null,
    receivedVersion: null,
    expectedVersion: 3,
    snapshot: syntheticCiSnapshot({
      history: null,
      pools: null,
      jobs: null,
      recent: null,
      ...readings,
    }),
    lastGoodAtMs: CI_NOW,
  });

  // What the server parser returns for `"pools": {}`.
  const unreportedPools = { linux: null, win: null, g3: null, bair: null };

  it.each(["overview", "ci"])(
    "F-1: does not call a snapshot without readings Live on the %s tab",
    async (tab) => {
      await using _app = await setupCi([{ type: "ci", ci: unreadCi({ pools: unreportedPools }) }], {
        path: `/monitors?tab=${tab}`,
        tab,
      });
      await expect
        .element(page.getByText("The CI feed is current but has no CI readings."))
        .toBeVisible();
      await expect.element(page.getByText("No readings", { exact: true })).toBeVisible();
      expect(page.getByText("Live", { exact: true }).query()).toBeNull();
      expect(
        page
          .getByText("No readings", { exact: true })
          .element()
          .closest('[data-slot="badge"]')!
          .className.includes("success"),
      ).toBe(false);
      expect(document.body.textContent).toContain("Updated 8s ago");
      expect(document.body.textContent).not.toContain("Last known figures");
    },
  );

  it.each([
    ["an empty queue", { jobs: { items: [], total: 0 } }],
    ["an empty pool list", { pools: { ...unreportedPools, linux: { items: [], total: 0 } } }],
  ])("F-1: keeps a snapshot reporting %s Live", async (_name, readings) => {
    await using _app = await setupCi([{ type: "ci", ci: unreadCi(readings) }], overview);
    await expect.element(healthCard().getByText("Live", { exact: true })).toBeVisible();
  });

  it("F-2: marks a controller state without a successful poll as unconfirmed", async () => {
    const ci = runnersCi((row) => ({
      items: ["healthy", "active", "anything else"].map((state, index) => ({
        ...row,
        host: `host-${index}`,
        state,
        lastSuccessfulPollAtMs: index === 1 ? CI_NOW - 90_000 : null,
      })),
      total: 3,
    }));
    await using _app = await setupCi([{ type: "ci", ci }]);
    await expect.element(page.getByRole("region", { name: "Controllers" })).toBeVisible();
    expect(controller("host-0")).toContain("host-0Unconfirmed report: healthyLast");
    expect(controller("host-1")).toContain("host-1activeLast");
    expect(controller("host-2")).toContain("host-2Unconfirmed report: anything elseLast");
    // The Runners list is unchanged.
    expect(document.querySelector('[data-host="host-0"]')!.textContent).not.toContain(
      "Unconfirmed",
    );
  });

  it.each([
    ["docked", "keyboard"],
    ["docked", "pointer"],
    ["off", "keyboard"],
    ["off", "pointer"],
  ] as const)("F-3: focuses the CI tab after Open CI when %s, by %s", async (mode, input) => {
    await using _app = await setupCi(runnersEvents(), {
      ...overview,
      ...(mode === "docked" ? { path: threadPath, mode } : {}),
    });
    const open = page.getByRole("button", { name: "Open CI" });
    await expect.element(open).toBeVisible();
    if (input === "pointer") await open.click();
    else {
      open.element().focus();
      await userEvent.keyboard("{Enter}");
    }
    await expect.element(runners()).toBeVisible();
    const tab = page.getByRole("button", { name: "CI", exact: true });
    await expect.poll(() => document.activeElement).toBe(tab.element());
    // Choosing a tab directly leaves focus on the chosen tab.
    const back = page.getByRole("button", { name: "Overview", exact: true });
    await back.click();
    await expect.element(healthCard()).toBeVisible();
    expect(document.activeElement).toBe(back.element());
  });

  it.each([
    [0, "0s"],
    [59, "59s"],
    [300, "5m 00s"],
    [3600, "1h 00m 00s"],
    [3661, "1h 01m 01s"],
    [90.5, "1m 30.5s"],
    [3661.25, "1h 01m 01.25s"],
  ])("F-4: shows an overflow wait of %s seconds in full", async (value, text) => {
    const ci = runnersCi((row) => ({
      items: [
        {
          ...row,
          effectiveLimits: {
            ...row.effectiveLimits,
            overflowAfterSec: { value, source: "limits" },
          },
        },
      ],
      total: 1,
    }));
    await using _app = await setupCi([{ type: "ci", ci }]);
    const overflow = page.getByRole("region", { name: "Overflow" });
    await expect.element(overflow).toBeVisible();
    expect(overflow.element().textContent).toContain(`Starts after a wait of${text}Overflow`);
  });

  it("reports overflow, VM memory and controllers as given", async () => {
    await using _app = await setupCi([{ type: "ci", ci: detailsCi() }]);
    const overflow = page.getByRole("region", { name: "Overflow" });
    await expect.element(overflow).toBeVisible();
    const text = overflow.element().textContent!;
    for (const words of [
      "Modeauto",
      "Starts after a wait of5m 00s (configured)",
      "Overflow job limit2Overflow",
      "Overflow jobs running0",
      "Separately switched repositoryThe overflow image does not match.",
      "Separately switched repositorytoString",
      "Separately switched repositorySwitched off",
      "ModeNot reported",
    ]) {
      expect(text).toContain(words);
    }
    // A machine with no overflow value has no overflow row.
    expect(overflow.getByRole("heading", { name: "constructor" }).query()).toBeNull();
    expect(page.getByRole("region", { name: "VM memory" }).element().textContent).toBe(
      "VM memoryNot available",
    );
    expect(controller("host-a")).toBe("host-aactiveLast successful poll1m 30s agoMeasured40s ago");
    expect(controller("host-b")).toBe(
      "host-bUnconfirmed report: __proto__Last successful pollNot reportedMeasuredTime is ahead of the clock",
    );
    expect(controller("host-c")).toBe(
      "host-cNot reportedLast successful pollNot reportedMeasuredNot reported",
    );
  });

  it("freezes controller ages at the snapshot when the feed is stale", async () => {
    let now = CI_NOW + 3_600_000;
    await using _app = await setupCi([{ type: "ci", ci: detailsCi("stale") }]);
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    await expect.element(page.getByText("Ages are as of the last snapshot.")).toBeVisible();
    expect(controller("host-a")).toContain("Last successful poll1m 22s ago");
    expect(controller("host-a")).toContain("Measured32s ago");
  });

  it.each([
    ["expanded", "dark", [1480, 900]],
    ["expanded", "light", [1480, 900]],
    ["docked", "dark", [1480, 900]],
    ["docked", "dark", [390, 844]],
    ["docked", "light", [390, 844]],
  ] as const)(
    "wraps long names in the card and CI details when %s, %s, %j",
    async (mode, theme, viewport) => {
      const prefix = "ci-regional-runner-with-a-long-shared-prefix-";
      const names = [`${prefix}east`, `${prefix}west`];
      const events: readonly MonitorsFeedEvent[] = [
        { type: "snapshot", machines: [] },
        { type: "ci", ci: detailsCi("ok", names) },
      ];
      const shared = { ...(mode === "docked" ? { path: threadPath, mode } : {}), theme, viewport };
      await using _app = await setupCi(events, shared);
      for (const region of ["Overflow", "Controllers"]) {
        const locator = page.getByRole("region", { name: region });
        await expect.element(locator).toBeVisible();
        for (const name of names) {
          const heading = locator.getByRole("heading", { name }).element() as HTMLElement;
          expect(heading.scrollWidth, name).toBeLessThanOrEqual(heading.clientWidth);
        }
        expect(locator.element().getBoundingClientRect().right).toBeLessThanOrEqual(viewport[0]);
      }
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport[0]);
    },
  );

  it("F-5: translates CI durations through the active locale catalog", async () => {
    const ci: MonitorsCiState = {
      state: "ok",
      staleCause: null,
      receivedVersion: null,
      expectedVersion: 3,
      snapshot: syntheticCiSnapshot(),
      lastGoodAtMs: CI_NOW - 2_000,
    };
    await using _app = await setupCi(
      [
        { type: "snapshot", machines: [] },
        { type: "ci", ci },
      ],
      { locale: "ja" },
    );
    await expect.element(page.getByText("1分11秒", { exact: true })).toBeVisible();
    expect(page.getByText("1m 11s", { exact: true }).query()).toBeNull();
  });
});
