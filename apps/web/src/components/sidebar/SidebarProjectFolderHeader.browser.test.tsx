import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../../state/environments";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarProjectFolderHeader } from "./SidebarProjectFolderHeader";

vi.mock("../../hooks/useNowMinute", { spy: true });
vi.mock("../../state/environments", { spy: true });

const NOW_MINUTE = "2026-11-30T19:12";
const LOCAL_ENV = EnvironmentId.make("env-local");
const REMOTE_ENV = EnvironmentId.make("env-remote");

function makeGroup(overrides: Partial<SidebarProjectSnapshot> = {}): SidebarProjectSnapshot {
  const environmentId = overrides.environmentId ?? LOCAL_ENV;
  const id = ProjectId.make("project-setup");
  return {
    projectKey: `${environmentId}:${id}`,
    environmentId,
    id,
    title: "host-setup",
    displayName: "host-setup",
    groupedProjectCount: 1,
    workspaceRoot: "/projects/host-setup",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-11-30T18:00:00.000Z",
    updatedAt: "2026-11-30T19:00:00.000Z",
    scripts: [],
    memberProjects: [],
    memberProjectRefs: [{ environmentId, projectId: id }],
    environmentPresence: "local-only",
    remoteEnvironmentLabels: [],
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    archived: false,
    pinned: false,
    ...overrides,
  };
}

function centerY(element: Element) {
  const rect = element.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

async function useViewport(width: number, height: number) {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height) };
}

describe("SidebarProjectFolderHeader single-line layout", () => {
  it("renders a section label with count, hairline, and single-line height on desktop", async () => {
    await using _desktop = await useViewport(1280, 800);
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const group = makeGroup();
    const onNewThread = vi.fn();
    const t1 = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId: group.id,
      id: ThreadId.make("setup-1"),
      title: "Older setup thread",
      updatedAt: "2026-11-30T18:00:00.000Z",
    });
    const t2 = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId: group.id,
      id: ThreadId.make("setup-2"),
      title: "Newest setup thread",
      hasPendingUserInput: true,
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={group}
          collapsed
          hosts={[{ id: LOCAL_ENV, name: "build-server", kind: "server" }]}
          allThreads={[t1, t2]}
          onToggle={vi.fn()}
          onNewThread={onNewThread}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const folder = screen.getByTestId("sidebar-project-folder").element();
    const button = folder.querySelector<HTMLElement>("[data-sidebar-row]")!;

    // No second-line subtitle copy ("2 threads · newest 12m").
    expect(button.textContent).not.toMatch(/threads?\s*·\s*newest/i);
    expect(button.textContent).not.toMatch(/\b2 threads\b/i);
    // Section label height (28px on desktop) and sentence case styling.
    expect(button.getBoundingClientRect().height).toBeLessThanOrEqual(32);
    expect(getComputedStyle(button).textTransform).toBe("none");
    // No folder icon on regular project folders.
    expect(button.querySelector(".lucide-folder")).toBeNull();
    // Local host icon is omitted.
    expect(button.querySelector('[role="img"][aria-label="build-server"]')).toBeNull();

    const name = screen.getByText("host-setup", { exact: true }).element();
    const count = screen.getByTestId("sidebar-project-folder-count").element();
    expect(count.textContent).toContain("2");
    expect(screen.getByTestId("sidebar-project-folder-rule").element()).not.toBeNull();
    const rings = screen.getByTestId("sidebar-project-folder-summary").element();
    expect(rings.querySelector('[data-aggregate-kind="needsInput"]')).not.toBeNull();
    const ringsBeforeHover = rings.getBoundingClientRect().left;
    await userEvent.hover(button);
    await screen.getByRole("button", { name: "New thread in host-setup" }).click();
    expect(onNewThread).toHaveBeenCalledWith(group);
    expect(rings.getBoundingClientRect().left).toBe(ringsBeforeHover);
    expect(Math.abs(centerY(name) - centerY(button))).toBeLessThanOrEqual(4);
    const chevron = button.querySelector("svg.lucide-chevron-down")!;
    expect(
      name.getBoundingClientRect().left - chevron.getBoundingClientRect().right,
    ).toBeLessThanOrEqual(7);
  });

  it("omits only the local host icon regardless of kind and shows every non-local host", async () => {
    await using _desktop = await useViewport(1280, 800);
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const laptopEnv = EnvironmentId.make("env-laptop");
    const remoteLaptopEnv = EnvironmentId.make("env-remote-laptop");
    const group = makeGroup({
      environmentId: REMOTE_ENV,
      title: "mac-app",
      displayName: "mac-app",
    });
    const t1 = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId: group.id,
      id: ThreadId.make("mac-1"),
      title: "Build macOS client",
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={group}
          collapsed={false}
          hosts={[
            { id: LOCAL_ENV, name: "build-server", kind: "server" },
            { id: laptopEnv, name: "laptop-one", kind: "laptop" },
            { id: REMOTE_ENV, name: "desktop-studio", kind: "desktop" },
          ]}
          allThreads={[t1]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const button = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const name = screen.getByText("mac-app", { exact: true }).element();
    expect(button.getBoundingClientRect().height).toBeLessThanOrEqual(36);
    expect(button.querySelector('[role="img"][aria-label="build-server"]')).toBeNull();
    const remoteLaptop = button.querySelector<HTMLElement>(
      '[role="img"][aria-label="laptop-one"]',
    )!;
    expect(remoteLaptop).not.toBeNull();
    const remoteHost = button.querySelector<HTMLElement>(
      '[role="img"][aria-label="desktop-studio"]',
    )!;
    expect(remoteHost).not.toBeNull();
    expect(Math.abs(centerY(remoteHost) - centerY(button))).toBeLessThanOrEqual(4);
    // Host icon sits inline right before the project name, not among counts/time on the right.
    expect(remoteHost.getBoundingClientRect().right).toBeLessThanOrEqual(
      name.getBoundingClientRect().left + 1,
    );
    expect(screen.getByTestId("sidebar-project-folder-count").element().textContent).toContain("1");

    // When the client runs locally against a laptop, omit that local laptop and show all remote hosts including servers.
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(laptopEnv);
    await screen.rerender(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={group}
          collapsed={false}
          hosts={[
            { id: LOCAL_ENV, name: "build-server", kind: "server" },
            { id: laptopEnv, name: "laptop-one", kind: "laptop" },
            { id: remoteLaptopEnv, name: "laptop-two", kind: "laptop" },
            { id: REMOTE_ENV, name: "desktop-studio", kind: "desktop" },
          ]}
          allThreads={[t1]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );
    expect(button.querySelector('[role="img"][aria-label="build-server"]')).not.toBeNull();
    expect(button.querySelector('[role="img"][aria-label="laptop-one"]')).toBeNull();
    expect(button.querySelector('[role="img"][aria-label="laptop-two"]')).not.toBeNull();
    expect(button.querySelector('[role="img"][aria-label="desktop-studio"]')).not.toBeNull();

    // When the client runs locally against a desktop, omit that local desktop and show all remote hosts.
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(REMOTE_ENV);
    await screen.rerender(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={group}
          collapsed={false}
          hosts={[
            { id: LOCAL_ENV, name: "build-server", kind: "server" },
            { id: laptopEnv, name: "laptop-one", kind: "laptop" },
            { id: remoteLaptopEnv, name: "laptop-two", kind: "laptop" },
            { id: REMOTE_ENV, name: "desktop-studio", kind: "desktop" },
          ]}
          allThreads={[t1]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );
    expect(button.querySelector('[role="img"][aria-label="build-server"]')).not.toBeNull();
    expect(button.querySelector('[role="img"][aria-label="laptop-one"]')).not.toBeNull();
    expect(button.querySelector('[role="img"][aria-label="laptop-two"]')).not.toBeNull();
    expect(button.querySelector('[role="img"][aria-label="desktop-studio"]')).toBeNull();
  });

  it("shows a remote default host icon while hiding the local host", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      defaultEnvironmentId: REMOTE_ENV,
    });

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: LOCAL_ENV, label: "build-server" },
      { environmentId: REMOTE_ENV, label: "laptop-one" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());

    const group = makeGroup({
      environmentId: LOCAL_ENV,
      title: "server-app",
      displayName: "server-app",
    });
    const t1 = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId: group.id,
      id: ThreadId.make("srv-1"),
      title: "Server thread",
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={group}
          collapsed={false}
          hosts={[
            { id: LOCAL_ENV, name: "build-server", kind: "server" },
            { id: REMOTE_ENV, name: "laptop-one", kind: "laptop" },
          ]}
          allThreads={[t1]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const button = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
    expect(button.querySelector('[role="img"][aria-label="laptop-one"]')).not.toBeNull();
    expect(button.querySelector('[role="img"][aria-label="build-server"]')).toBeNull();
  });

  it("hides the local host while showing non-local collapsed hosts before General", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const general = makeGroup({
      title: "General",
      displayName: "General",
      isScratch: true,
    });
    const t1 = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId: general.id,
      id: ThreadId.make("gen-1"),
      title: "Quick question",
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={general}
          collapsed
          hosts={[
            { id: LOCAL_ENV, name: "build-server", kind: "server" },
            { id: REMOTE_ENV, name: "laptop-one", kind: "laptop" },
          ]}
          allThreads={[t1]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const button = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const generalName = screen.getByText("General", { exact: true }).element();
    expect(button.querySelector(".lucide-folder")).toBeNull();
    expect(button.textContent).toContain("General");
    expect(button.textContent).not.toContain("12m");
    expect(screen.getByTestId("sidebar-project-folder-count").element().textContent).toContain("1");
    expect(button.querySelector('[role="img"][aria-label="build-server"]')).toBeNull();
    const remoteHost = button.querySelector<HTMLElement>('[role="img"][aria-label="laptop-one"]')!;
    expect(remoteHost).not.toBeNull();
    expect(remoteHost.getBoundingClientRect().right).toBeLessThanOrEqual(
      generalName.getBoundingClientRect().left + 1,
    );

    // When a laptop is local and default, collapsing General hides the local laptop and shows the remote server.
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      defaultEnvironmentId: REMOTE_ENV,
    });
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(REMOTE_ENV);
    await screen.rerender(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={general}
          collapsed
          hosts={[
            { id: LOCAL_ENV, name: "build-server", kind: "server" },
            { id: REMOTE_ENV, name: "laptop-one", kind: "laptop" },
          ]}
          allThreads={[t1]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );
    expect(button.querySelector('[role="img"][aria-label="laptop-one"]')).toBeNull();
    const remoteServer = button.querySelector<HTMLElement>(
      '[role="img"][aria-label="build-server"]',
    )!;
    expect(remoteServer).not.toBeNull();
    expect(remoteServer.getBoundingClientRect().right).toBeLessThanOrEqual(
      generalName.getBoundingClientRect().left + 1,
    );
  });

  it("omits the blank leading slot and separates subsequent groups with top margin", async () => {
    await using _desktop = await useViewport(1280, 800);
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const general = makeGroup({
      projectKey: `${LOCAL_ENV}:project-general`,
      id: ProjectId.make("project-general"),
      title: "General",
      displayName: "General",
      isScratch: true,
    });
    const bitlocker = makeGroup({
      environmentId: LOCAL_ENV,
      projectKey: `${LOCAL_ENV}:project-bitlocker`,
      id: ProjectId.make("project-bitlocker"),
      title: "Disk-Encryption-Tool",
      displayName: "Disk-Encryption-Tool",
    });
    const nextProject = makeGroup({
      environmentId: LOCAL_ENV,
      projectKey: `${LOCAL_ENV}:project-next`,
      id: ProjectId.make("project-next"),
      title: "Ticket Dispatch",
      displayName: "Ticket Dispatch",
    });
    const bitlockerThread = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId: bitlocker.id,
      id: ThreadId.make("bitlocker-1"),
      title: "BitLocker Script Updates",
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <ul className="flex w-72 flex-col gap-px">
        <SidebarProjectFolderHeader
          group={general}
          collapsed={false}
          hosts={[]}
          allThreads={[]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
        <SidebarProjectFolderHeader
          group={bitlocker}
          collapsed={false}
          hosts={[{ id: LOCAL_ENV, name: "build-server", kind: "server" }]}
          allThreads={[bitlockerThread]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
        <li
          data-testid="folder-last-thread"
          className="ms-5.5 list-none border-s border-sidebar-border ps-1"
        >
          <div className="flex h-8 items-center px-2 text-sm">BitLocker Script Updates</div>
        </li>
        <SidebarProjectFolderHeader
          group={nextProject}
          collapsed={false}
          hosts={[{ id: LOCAL_ENV, name: "build-server", kind: "server" }]}
          allThreads={[bitlockerThread]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const folders = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
    ];
    expect(folders).toHaveLength(3);

    const generalLabel = screen.getByText("General", { exact: true }).element();
    const bitlockerLabel = screen.getByText("Disk-Encryption-Tool", { exact: true }).element();
    const bitlockerButton = folders[1]!.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const lastThreadLi = screen.getByTestId("folder-last-thread").element();
    const nextFolderLi = folders[2]!;

    expect(bitlockerButton.querySelector(".lucide-folder")).toBeNull();
    expect(folders[0]!.querySelector("svg.lucide-folder")).toBeNull();
    expect(
      folders[0]!.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toBe("·\u00a00");
    expect(generalLabel.getBoundingClientRect().left).toBe(
      bitlockerLabel.getBoundingClientRect().left,
    );
    expect(bitlockerLabel.getBoundingClientRect().left).toBeGreaterThan(
      lastThreadLi.getBoundingClientRect().left,
    );

    // Subsequent section labels carry top separation above the hairline header.
    const trailingGap =
      nextFolderLi.getBoundingClientRect().top - lastThreadLi.getBoundingClientRect().bottom;
    expect(trailingGap).toBeGreaterThanOrEqual(8);
    expect(trailingGap).toBeLessThanOrEqual(14);
  });

  it("re-measures aggregate rings when the folder thread count widens from 9 to 10", async () => {
    await using _desktop = await useViewport(1280, 800);
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const group = makeGroup({
      title: "Release Automation",
      displayName: "Release Automation",
    });
    const makeWorkingThread = (index: number) =>
      makeThreadFixture({
        environmentId: LOCAL_ENV,
        projectId: group.id,
        id: ThreadId.make(`working-${index}`),
        title: `Working ${index}`,
        runtime: {
          status: "running",
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-11-30T19:00:00.000Z",
        },
        updatedAt: "2026-11-30T19:00:00.000Z",
      });
    const makeIdleThread = (index: number) =>
      makeThreadFixture({
        environmentId: LOCAL_ENV,
        projectId: group.id,
        id: ThreadId.make(`idle-${index}`),
        title: `Idle ${index}`,
        updatedAt: "2026-11-30T18:00:00.000Z",
      });

    const nineThreads = [
      makeWorkingThread(1),
      makeWorkingThread(2),
      makeWorkingThread(3),
      ...Array.from({ length: 6 }, (_, index) => makeIdleThread(index + 1)),
    ];
    const tenThreads = [...nineThreads, makeIdleThread(7)];

    const renderHeader = (widthPx: number, allThreads: typeof nineThreads) => (
      <ul style={{ width: `${widthPx}px` }}>
        <SidebarProjectFolderHeader
          group={group}
          collapsed
          hosts={[{ id: LOCAL_ENV, name: "build-server", kind: "server" }]}
          allThreads={allThreads}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>
    );

    const initialWidthPx = 360;
    let tightWidthPx: number;
    {
      await using probe = await render(renderHeader(initialWidthPx, nineThreads));
      const rule = probe.getByTestId("sidebar-project-folder-rule").element();
      const sparePx = Math.floor(rule.getBoundingClientRect().width);
      // Leave just enough slack (5px) for all 3 working rings and the untruncated title at count 9,
      // so widening the count from 9 to 10 requires rings to re-measure and shrink.
      tightWidthPx = initialWidthPx - sparePx + 5;
    }

    await using screen = await render(renderHeader(tightWidthPx, nineThreads));
    const title = screen.getByText("Release Automation", { exact: true }).element();
    const rings = screen.getByTestId("sidebar-project-folder-summary").element();
    expect(rings.querySelectorAll('[data-aggregate-kind="working"] svg')).toHaveLength(3);
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);

    await screen.rerender(renderHeader(tightWidthPx, tenThreads));
    expect(screen.getByTestId("sidebar-project-folder-count").element().textContent).toBe(
      "·\u00a010",
    );
    expect(rings.querySelectorAll('[data-aggregate-kind="working"] svg')).toHaveLength(1);
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
  });
});
