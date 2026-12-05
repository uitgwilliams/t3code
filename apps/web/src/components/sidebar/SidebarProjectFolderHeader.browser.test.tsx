import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { usePrimaryEnvironmentId } from "../../state/environments";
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
    title: "uit-gwserver-setup",
    displayName: "uit-gwserver-setup",
    groupedProjectCount: 1,
    workspaceRoot: "/projects/uit-gwserver-setup",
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

describe("SidebarProjectFolderHeader single-line layout", () => {
  it("renders a single line with name, right-aligned count and newest age, no second line, and omits host icon on local machine", async () => {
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
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <ul className="w-72">
        <SidebarProjectFolderHeader
          group={group}
          collapsed={false}
          hosts={[{ id: LOCAL_ENV, name: "uit-gwserver", kind: "server" }]}
          allThreads={[t1, t2]}
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const folder = screen.getByTestId("sidebar-project-folder").element();
    const button = folder.querySelector<HTMLElement>("[data-sidebar-row]")!;

    // No second-line subtitle copy ("2 threads · newest 12m").
    expect(button.textContent).not.toMatch(/threads?\s*·\s*newest/i);
    expect(button.textContent).not.toMatch(/\b2 threads\b/i);
    // Single-line height (matches normal 32px row).
    expect(button.getBoundingClientRect().height).toBeLessThanOrEqual(36);
    // No folder icon on regular project folders.
    expect(button.querySelector(".lucide-folder")).toBeNull();
    // Local host icon is omitted.
    expect(button.querySelector('[role="img"][aria-label="uit-gwserver"]')).toBeNull();

    const name = screen.getByText("uit-gwserver-setup", { exact: true }).element();
    const count = screen.getByText("2", { exact: true }).element();
    const age = screen.getByText("12m", { exact: true }).element();

    const rowMidY = centerY(button);
    for (const element of [name, count, age]) {
      expect(Math.abs(centerY(element) - rowMidY)).toBeLessThanOrEqual(4);
    }
    expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(
      count.getBoundingClientRect().left + 1,
    );
    expect(count.getBoundingClientRect().right).toBeLessThanOrEqual(
      age.getBoundingClientRect().left + 1,
    );
  });

  it("shows the host icon inline on the single line only for non-local hosts", async () => {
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
            { id: LOCAL_ENV, name: "uit-gwserver", kind: "server" },
            { id: REMOTE_ENV, name: "uit-gwmbp", kind: "laptop" },
          ]}
          allThreads={[t1]}
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const button = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const name = screen.getByText("mac-app", { exact: true }).element();
    const count = screen.getByText("1", { exact: true }).element();
    expect(button.getBoundingClientRect().height).toBeLessThanOrEqual(36);
    expect(button.querySelector('[role="img"][aria-label="uit-gwserver"]')).toBeNull();
    const remoteHost = button.querySelector<HTMLElement>('[role="img"][aria-label="uit-gwmbp"]')!;
    expect(remoteHost).not.toBeNull();
    expect(Math.abs(centerY(remoteHost) - centerY(button))).toBeLessThanOrEqual(4);
    // Host icon sits inline right before the project name, not among counts/time on the right.
    expect(remoteHost.getBoundingClientRect().right).toBeLessThanOrEqual(
      name.getBoundingClientRect().left + 1,
    );
    expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(
      count.getBoundingClientRect().left + 1,
    );
  });

  it("hides the configured default host icon and shows non-default host icons before the folder name", async () => {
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
            { id: LOCAL_ENV, name: "uit-gwserver", kind: "server" },
            { id: REMOTE_ENV, name: "uit-gwmbp", kind: "laptop" },
          ]}
          allThreads={[t1]}
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const button = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const name = screen.getByText("server-app", { exact: true }).element();
    expect(button.querySelector('[role="img"][aria-label="uit-gwmbp"]')).toBeNull();
    const serverHost = button.querySelector<HTMLElement>(
      '[role="img"][aria-label="uit-gwserver"]',
    )!;
    expect(serverHost).not.toBeNull();
    expect(serverHost.getBoundingClientRect().right).toBeLessThanOrEqual(
      name.getBoundingClientRect().left + 1,
    );
  });

  it("keeps General folder icon and hides default host while showing non-default collapsed hosts before General", async () => {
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
          showFolderIcon
          hideSubtitle
          hideCount
          hosts={[
            { id: LOCAL_ENV, name: "uit-gwserver", kind: "server" },
            { id: REMOTE_ENV, name: "uit-gwmbp", kind: "laptop" },
          ]}
          allThreads={[t1]}
          hiddenThreads={[t1]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
    );

    const button = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const generalName = screen.getByText("General", { exact: true }).element();
    expect(button.querySelector(".lucide-folder")).not.toBeNull();
    expect(button.textContent).toContain("General");
    expect(button.textContent).not.toContain("12m");
    expect(button.textContent).not.toContain("1");
    expect(button.querySelector('[role="img"][aria-label="uit-gwserver"]')).toBeNull();
    const remoteHost = button.querySelector<HTMLElement>('[role="img"][aria-label="uit-gwmbp"]')!;
    expect(remoteHost).not.toBeNull();
    expect(remoteHost.getBoundingClientRect().right).toBeLessThanOrEqual(
      generalName.getBoundingClientRect().left + 1,
    );
  });

  it("aligns default-host project folder label left edge with General label without rendering a folder icon and leaves no trailing gap after the last thread", async () => {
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
      title: "UIT-Ninja-Bitlocker",
      displayName: "UIT-Ninja-Bitlocker",
    });
    const nextProject = makeGroup({
      environmentId: LOCAL_ENV,
      projectKey: `${LOCAL_ENV}:project-next`,
      id: ProjectId.make("project-next"),
      title: "Halo Dispatch",
      displayName: "Halo Dispatch",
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
          showFolderIcon
          hideSubtitle
          hideCount
          hosts={[]}
          allThreads={[]}
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
        <SidebarProjectFolderHeader
          group={bitlocker}
          collapsed={false}
          hosts={[{ id: LOCAL_ENV, name: "uit-gwserver", kind: "server" }]}
          allThreads={[bitlockerThread]}
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onNewThread={vi.fn()}
          onContextMenu={vi.fn()}
        />
        <li
          data-testid="folder-last-thread"
          className="ms-5.5 list-none border-s border-sidebar-border ps-1"
        >
          <div className="flex h-9 items-center px-2 text-sm">BitLocker Script Updates</div>
        </li>
        <SidebarProjectFolderHeader
          group={nextProject}
          collapsed={false}
          hosts={[{ id: LOCAL_ENV, name: "uit-gwserver", kind: "server" }]}
          allThreads={[bitlockerThread]}
          hiddenThreads={[]}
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
    const bitlockerLabel = screen.getByText("UIT-Ninja-Bitlocker", { exact: true }).element();
    const bitlockerButton = folders[1]!.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const lastThreadLi = screen.getByTestId("folder-last-thread").element();
    const nextFolderLi = folders[2]!;

    // Project folder label aligns with General's label column without drawing a folder icon.
    expect(bitlockerButton.querySelector(".lucide-folder")).toBeNull();
    expect(
      Math.abs(
        bitlockerLabel.getBoundingClientRect().left - generalLabel.getBoundingClientRect().left,
      ),
    ).toBeLessThanOrEqual(1);
    // Label sits inside the tree guide line column, never to its left.
    expect(bitlockerLabel.getBoundingClientRect().left).toBeGreaterThan(
      lastThreadLi.getBoundingClientRect().left,
    );

    // No extra vertical trailing gap between the last thread and the next group beyond list gap-px.
    const trailingGap =
      nextFolderLi.getBoundingClientRect().top - lastThreadLi.getBoundingClientRect().bottom;
    expect(trailingGap).toBeLessThanOrEqual(2);
    expect(trailingGap).toBeGreaterThanOrEqual(0);
  });
});
