import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { getMessages } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render, stubGlobal, act } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { SidebarProvider, SidebarMenuItem } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type {
  UpdateEverythingRow,
  UpdateEverythingMachine,
  UpdateEverythingRun,
} from "./updateEverything.logic";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    run: null as UpdateEverythingRun | null,
    environmentId: "fixture",
    pressure: false,
    counters: false,
    undo: vi.fn(() => true),
    isElectron: true,
    update: null as DesktopUpdateState | null,
    updateServer: vi.fn(),
    hasUpdates: false,
    machines: [] as ReadonlyArray<UpdateEverythingMachine>,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("../ServerUpdateAction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ServerUpdateAction")>()),
  useServerUpdate: () => mocks.updateServer,
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: mocks.machines,
        restarts: [],
      };
    },
  };
});

vi.mock("./updateEverythingRun", async (original) => ({
  ...(await original<typeof import("./updateEverythingRun")>()),
  useUpdateEverythingRun: () => mocks.run,
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        connection: { phase: "connected" },
        serverConfig: {
          environment: { capabilities: { operations: { read: true, views: ["overview"] } } },
        },
      },
    ],
  }),
}));

vi.mock("./SidebarUsageCounters", () => ({
  SidebarUsageCounters: ({ fallback }: { fallback: React.ReactNode }) =>
    mocks.counters ? (
      <SidebarMenuItem className="me-auto max-w-full flex-none">
        <div className="flex flex-wrap items-center gap-0.5">
          <button aria-label="Usage counter" className="size-8" />
          <button aria-label="Another usage counter" className="size-8" />
        </div>
      </SidebarMenuItem>
    ) : (
      fallback
    ),
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useServerConfigs: () =>
    new Map(
      mocks.pressure
        ? [[mocks.environmentId, { environment: { label: "Fixture", capabilities: {} } }]]
        : [],
    ),
}));
vi.mock("../../state/presentation", async (original) => {
  const actual = await original<typeof import("../../state/presentation")>();
  const { Atom } = await import("effect/reactivity");
  const { CALM_HOST_PRESSURE } = await import("@t3tools/contracts/resourceTelemetry");
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(
        new Map([[mocks.environmentId, { connection: { phase: "connected" } }]]),
      ),
    },
    environmentHostPressureAtom: Atom.make(
      new Map([
        [
          mocks.environmentId,
          {
            ...CALM_HOST_PRESSURE,
            memory: "severe",
          },
        ],
      ]),
    ),
  };
});

vi.mock("../../hooks/showThreadUndoNotice", async (original) => ({
  ...(await original<typeof import("../../hooks/showThreadUndoNotice")>()),
  undoLatestThreadAction: mocks.undo,
}));

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.updateServer.mockReset();
  mocks.machines = [];
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.updateServer.mockReset();
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(nightlyUpdate(RELEASE_NOTES));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(nightlyUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});

function setupWaitingForMirror() {
  setup({ ...nightlyUpdate([]), status: "idle", availableVersion: null });
  const environmentId = EnvironmentId.make("mirror");
  const updateMirror = { organization: "Example Corp", newestVersion: "0.0.40" };
  mocks.machines = [
    {
      environmentId,
      label: "Mirror host",
      serverConfig: {
        environment: {
          environmentId,
          label: "Mirror host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.30",
          capabilities: { repositoryIdentity: true, serverSelfUpdate: "boot-service" },
        },
        updateMirror,
        settings: { continueThreadsAfterServerUpdate: false },
      },
      connected: true,
      hostedByThisApp: false,
      canMaintain: true,
      updateState: {
        status: "failed",
        stage: "downloading",
        fromVersion: "0.0.30",
        targetVersion: "0.0.40",
        message: "Missing archive",
        mirrorMissingVersion: {
          ...updateMirror,
          newestVersionAtRequest: updateMirror.newestVersion,
        },
      },
    },
  ];
}

it("offers a desktop update check and retries the rejected server version while waiting for the mirror", async () => {
  setupWaitingForMirror();
  const environmentId = EnvironmentId.make("mirror");
  await using screen = await render(<SidebarUpdatePill />);
  await userEvent.click(screen.getByRole("button", { name: "Waiting for mirror" }));
  await expect.element(page.getByText("Waiting for Example Corp’s update mirror")).toBeVisible();
  await expect.element(page.getByText("Mirror has 0.0.40")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Check for updates" })).toBeEnabled();
  await userEvent.click(page.getByRole("button", { name: "Retry update" }));
  expect(mocks.updateServer).toHaveBeenCalledWith({
    environmentId,
    serverLabel: "Mirror host",
    selfUpdate: "boot-service",
    targetVersion: "0.0.40",
  });
});

describe("Sidebar background download", () => {
  const appRow = {
    environmentId: null,
    label: "This app",
    app: "this-app",
    skipped: null,
    providers: [],
  } as const;
  const serverRow = {
    environmentId: EnvironmentId.make("remote"),
    label: "gwserver",
    app: "server",
    skipped: null,
    providers: [],
  } as const;
  it("keeps the refresh icon while downloading and shows progress on hover", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        { ...serverRow, readiness: { version: "0.1.15", status: "downloading", percent: 40 } },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.hover(screen.getByRole("button", { name: "Check for updates" }));
    await expect.element(page.getByText("Downloading… 40%", { exact: true })).toBeVisible();
  });

  it("uses the ready capsule and Install & restart for prepared machines", async () => {
    const ready = { version: "0.1.15", status: "ready" } as const;
    setup(null, {
      hasUpdates: true,
      rows: [
        { ...appRow, readiness: ready },
        { ...serverRow, readiness: ready },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Ready to install" }));
    await expect.element(page.getByRole("columnheader", { name: "Status" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Install & restart", exact: true }))
      .toBeVisible();
  });

  it("counts mirror waits in the footer and allows the ready machines to install", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        { ...appRow, readiness: { version: "0.1.15", status: "ready" } },
        { ...serverRow, app: null, readiness: "mirror", skipped: "Waiting for mirror" },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    const capsule = screen.getByRole("button", { name: "1 of 2 ready" });
    await userEvent.hover(capsule);
    await expect.element(page.getByRole("button", { name: "Update…", exact: true })).toBeVisible();
    await userEvent.click(capsule);
    await expect.element(page.getByRole("cell", { name: "Waiting for mirror" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Install & restart", exact: true }))
      .toBeVisible();
  });

  it("shows complete machine names and statuses without horizontal scrolling at 390px", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(390, 844);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
    };
    const laptop = EnvironmentId.make("laptop");
    const mirror = EnvironmentId.make("mirror-wait");
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          ...serverRow,
          targetVersion: "0.1.15",
          providers: ["Claude Code", "Codex"],
          readiness: { version: "0.1.15", status: "ready" },
        },
        {
          ...serverRow,
          environmentId: laptop,
          label: "linux-laptop",
          targetVersion: "0.1.15",
          providers: ["OpenCode"],
          readiness: { version: "0.1.15", status: "downloading", percent: 60 },
        },
        {
          ...serverRow,
          environmentId: mirror,
          label: "Mirror host",
          app: null,
          readiness: "mirror",
          skipped: "Waiting for mirror",
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "1 of 3 ready" }));

    const dialog = page.getByRole("alertdialog");
    const table = dialog.getByRole("table");
    await expect.element(table.getByRole("columnheader", { name: "Status" })).toBeInTheDocument();
    const viewport = dialog
      .element()
      .querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const grid = table.element();
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
    expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth);

    for (const label of ["gwserver", "linux-laptop"]) {
      const machine = table.getByRole("cell", { name: label, exact: true });
      const visibleName = machine.element().querySelector<HTMLElement>("[title]")!;
      expect(visibleName.textContent).toBe(label);
      for (const part of visibleName.querySelectorAll("span")) {
        expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth);
      }
    }
    for (const status of ["Ready to install", "Downloading… 60%", "Waiting for mirror"]) {
      const cell = table.getByRole("cell", { name: status, exact: true });
      await expect.element(cell).toBeVisible();
      const rect = cell.element().getBoundingClientRect();
      const bounds = grid.getBoundingClientRect();
      expect(rect.left).toBe(bounds.left);
      expect(rect.right).toBe(bounds.right);
    }
  });

  it("offers a manual retry with the background download failure", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        { ...serverRow, readiness: { version: "0.1.15", status: "failed", message: "HTTP 503" } },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.hover(screen.getByRole("button", { name: "Download failed" }));
    await expect.element(page.getByText("HTTP 503", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Retry now" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update…", exact: true })).toBeVisible();
  });
});

function footerFixture(width: number, direction: "ltr" | "rtl" = "ltr") {
  return (
    <SidebarProvider key={String(mocks.counters)}>
      <div className="bg-sidebar" dir={direction} style={{ width }}>
        <SidebarChromeFooter isElectron />
      </div>
    </SidebarProvider>
  );
}

function inlineGap(first: Element, second: Element) {
  const a = first.getBoundingClientRect();
  const b = second.getBoundingClientRect();
  return getComputedStyle(first).direction === "rtl" ? a.left - b.right : b.left - a.right;
}

function footerGap(button: Element) {
  return parseFloat(getComputedStyle(button.closest("ul")!).columnGap);
}

function setupFooter({ counters = false, pressure = false } = {}) {
  mocks.counters = counters;
  mocks.pressure = pressure;
  mocks.undo.mockClear();
  if (pressure) {
    useThreadUndoNotice.setState({
      notice: { action: "Archived", count: 1, undo: async () => {} },
    });
  }
  return {
    [Symbol.dispose]() {
      mocks.run = null;
      mocks.counters = false;
      mocks.pressure = false;
      useThreadUndoNotice.setState({ notice: null });
    },
  };
}

it.each([208, 256])("groups the update states and Settings at %i px", async (width) => {
  setup(nightlyUpdate([]));
  using _fixture = setupFooter({ counters: width === 256 });
  await using screen = await render(footerFixture(width));
  const operations = screen.getByRole("button", { name: "Operations" });
  const icon = screen.getByRole("button", { name: /ready to download/i });
  const running = screen.getByRole("button", { name: "Downloading 40%" });

  await vi.waitFor(() => {
    const button = operations.element();
    expect(inlineGap(button, icon.element())).toBeCloseTo(footerGap(button), 1);
    expect(icon.element().getBoundingClientRect().width).toBeCloseTo(32, 1);
  });

  mocks.run = { phase: "updating", localVersion: "0.1.15", restartAt: null, machines: [] };
  await publish({ ...nightlyUpdate([]), status: "downloading", downloadPercent: 40 });
  await vi.waitFor(() => {
    const button = operations.element();
    expect(inlineGap(button, running.element())).toBeCloseTo(footerGap(button), 1);
    expect(running.element().getBoundingClientRect().width).toBeGreaterThanOrEqual(80);
  });
  await running.click();
  await expect.element(page.getByText("This app", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  if (width === 256) {
    await screen.rerender(footerFixture(208));
    await vi.waitFor(() => {
      const button = operations.element();
      expect(running.element().getBoundingClientRect().width).toBeCloseTo(32, 1);
      expect(inlineGap(button, running.element())).toBeCloseTo(footerGap(button), 1);
    });
    await screen.rerender(footerFixture(width));
  }

  mocks.run = null;
  await publish(null);
  await expect.element(running).not.toBeInTheDocument();
  const button = operations.element();
  // Wrapped takes its place again once nothing else needs the room.
  const wrapped = screen.getByRole("button", { name: "Wrapped 2026" }).element();
  const settings = screen.getByRole("button", { name: "Settings" }).element();
  expect(inlineGap(button, wrapped)).toBeCloseTo(footerGap(button), 1);
  expect(inlineGap(wrapped, settings)).toBeCloseTo(footerGap(button), 1);
});

it.each([
  { width: 208, direction: "ltr" },
  { width: 256, direction: "ltr" },
  { width: 208, direction: "rtl" },
  { width: 256, direction: "rtl" },
] as const)("keeps Undo clickable at $width px in $direction", async ({ width, direction }) => {
  setupWaitingForMirror();
  using _fixture = setupFooter({ counters: true, pressure: true });
  await using screen = await render(footerFixture(width, direction));
  const operations = screen.getByRole("button", { name: "Operations" });
  const undo = screen.getByRole("button", { name: /undo/i });
  const control = screen.getByRole("button", { name: "Waiting for mirror" });
  const warning = screen.getByRole("button", { name: "Fixture is low on memory" });

  await vi.waitFor(() => {
    const button = operations.element();
    const undoItem = undo.element().closest("li")!;
    expect(inlineGap(button, undoItem)).toBeCloseTo(footerGap(button), 1);
    expect(control.element().getBoundingClientRect().width).toBeCloseTo(32, 1);
    expect(inlineGap(undoItem, control.element())).toBeCloseTo(footerGap(button), 1);
    expect(inlineGap(control.element(), warning.element())).toBeGreaterThanOrEqual(0);
    expect(inlineGap(undo.element(), control.element())).toBeGreaterThanOrEqual(0);
    expect(inlineGap(undo.element(), warning.element())).toBeGreaterThanOrEqual(0);
  });
  await undo.click();
  expect(mocks.undo).toHaveBeenCalledOnce();
});

it.each([208, 256])(
  "groups the mirror control and clears its spacing in RTL at %i px",
  async (width) => {
    setupWaitingForMirror();
    using _fixture = setupFooter({ counters: true });
    await using screen = await render(footerFixture(width, "rtl"));
    const operations = screen.getByRole("button", { name: "Operations" });
    const mirror = screen.getByRole("button", { name: "Waiting for mirror" });
    await vi.waitFor(() => {
      const button = operations.element();
      expect(inlineGap(button, mirror.element())).toBeCloseTo(footerGap(button), 1);
      expect(mirror.element().getBoundingClientRect().width).toBeCloseTo(32, 1);
    });
    mocks.machines = [];
    await publish(null);
    await expect.element(mirror).not.toBeInTheDocument();
    const button = operations.element();
    // Wrapped takes its place again once nothing else needs the room.
    const wrapped = screen.getByRole("button", { name: "Wrapped 2026" }).element();
    const settings = screen.getByRole("button", { name: "Settings" }).element();
    expect(inlineGap(button, wrapped)).toBeCloseTo(footerGap(button), 1);
    expect(inlineGap(wrapped, settings)).toBeCloseTo(footerGap(button), 1);
  },
);

it("shows the staged count when it fits at the minimum width", async () => {
  setup(null, {
    hasUpdates: true,
    rows: [
      {
        environmentId: null,
        label: "This app",
        app: "this-app",
        skipped: null,
        providers: [],
        readiness: { version: "0.1.15", status: "ready" },
      },
      {
        environmentId: EnvironmentId.make("fixture-mirror"),
        label: "Mirror",
        app: null,
        skipped: "Waiting for mirror",
        providers: [],
        readiness: "mirror",
      },
    ],
  });
  using _fixture = setupFooter();
  await using screen = await render(footerFixture(208));
  const operations = screen.getByRole("button", { name: "Operations" });
  const staged = screen.getByRole("button", { name: "1 of 2 ready" });
  await expect.element(staged).toBeVisible();
  await vi.waitFor(() => {
    const button = operations.element();
    expect(inlineGap(button, staged.element())).toBeCloseTo(footerGap(button), 1);
  });
  const count = screen.getByText("1 of 2", { exact: true });
  await expect.element(count).toBeVisible();
  const requiredWidth = staged.element().getBoundingClientRect().width;
  expect(count.element().scrollWidth).toBeLessThanOrEqual(count.element().clientWidth);
  expect(staged.element().scrollWidth).toBe(staged.element().clientWidth);

  mocks.counters = true;
  await screen.rerender(footerFixture(208));
  await expect.element(count).not.toBeVisible();
  const slotWidth = staged.element().closest("li")!.getBoundingClientRect().width;
  expect(slotWidth).toBeLessThan(requiredWidth);
  await vi.waitFor(() => {
    const button = operations.element();
    expect(inlineGap(button, staged.element())).toBeCloseTo(footerGap(button), 1);
  });
});

describe("SidebarUpdatePill install", () => {
  it("moves the release notes into the install dialog when a screen reader opens it", async () => {
    using _bridge = stubGlobal("desktopBridge", { getLocalEnvironmentBootstraps: () => [] });
    setup({
      ...nightlyUpdate([
        { version: "0.0.50-nightly.2", items: ["Faster sidebar scrolling."], totalItems: 1 },
      ]),
      status: "downloaded",
      downloadedVersion: "0.0.50-nightly.2",
    });
    await using screen = await render(
      <>
        <SidebarUpdatePill />
        <ConfirmDialogHost />
      </>,
    );
    // Already loaded in the running app, where the dialog takes focus right after the press.
    await getMessages();
    await userEvent.tab();
    await expect.element(page.getByText("Faster sidebar scrolling.")).toBeVisible();

    // Screen readers turn Enter into a whole pointer press. Base UI ignores focus moves until its
    // 0 ms pointerdown timer fires, and in the app the dialog takes focus before that.
    const setTimeout = window.setTimeout;
    using _timers = vi
      .spyOn(window, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number) =>
        setTimeout(run, ms || 250)) as typeof window.setTimeout);
    const button = screen.getByRole("button", { name: /restart and install/ }).element();
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1 }));
    button.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));

    await expect.element(page.getByRole("button", { name: "Confirm" })).toHaveFocus();
    const notes = page.getByText("Faster sidebar scrolling.");
    await expect
      .element(
        page
          .getByRole("region", { name: "Update release notes" })
          .getByText("Faster sidebar scrolling."),
      )
      .toBeVisible();
    await expect.element(notes).toHaveLength(1);
  });
});
