import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProjectId,
  WS_METHODS,
  type MonitorsSnapshot,
  type ServerConfig,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { useMonitorsUiStore } from "~/monitorsUiStore";
import { applyPreviewServerSnapshot } from "~/previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { closeThreadPopout, openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

const fixture = vi.hoisted(() => ({ monitors: false }));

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
          fakeDriver.connect(entry).pipe(
            Effect.map((lease) => ({
              ...lease,
              session: {
                ...lease.session,
                initialConfig: Effect.map(lease.session.initialConfig, withMonitorsCapabilities),
                subscribeServerConfig: (input) =>
                  lease.session
                    .subscribeServerConfig(input)
                    .pipe(
                      Stream.map((event) =>
                        event.type === "snapshot"
                          ? { ...event, config: withMonitorsCapabilities(event.config) }
                          : event,
                      ),
                    ),
              },
            })),
          ),
      }),
    };
  },
);

function withMonitorsCapabilities(config: ServerConfig): ServerConfig {
  if (!fixture.monitors) return config;
  return {
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        issues: true,
        monitors: true,
        pullRequests: true,
        serverBrowser: true,
      },
    },
  };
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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${emptyDraft}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-rtl-project-tooltip");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, rtlProjectId), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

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

  async function setup(path = threadPath) {
    await using resources = new AsyncDisposableStack();
    fixture.monitors = true;
    resources.use(installFakeEnvironment([thread]));
    resources.defer(() => {
      fixture.monitors = false;
    });
    resources.use(answerRpc(WS_METHODS.subscribeMonitors, () => Stream.make(snapshot)));
    useMonitorsUiStore.setState({ mode: "off", width: 480, tab: "overview" });
    useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1480, 900);
    const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
    await router.load();
    resources.use(
      await render(<AppRoot router={router} />, {
        // AppRoot brings its own router.
        router: false,
      }),
    );
    await expect.element(toggleMonitors()).toBeVisible();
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
});
