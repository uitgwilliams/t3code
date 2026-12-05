import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { stubAppAtom } from "../../test/stubAppAtom";
import { environmentSummaries } from "../state/presentation";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { openCommandPalette } from "../commandPaletteBus";
import { dispatchCommandPalette, useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

vi.mock("../state/environments", { spy: true });

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  delegatedUnderParent: new Set<string>() as ReadonlySet<string>,
  handleNewThread: vi.fn(async () => undefined),
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  readProject: (ref: { environmentId: EnvironmentId; projectId: ProjectId }) =>
    entities.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
  useVisibleThreadShells: () => entities.threads,
  useDelegatedUnderParent: () => entities.delegatedUnderParent,
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.delegatedUnderParent = state.delegatedUnderParent ?? new Set();
  entities.handleNewThread.mockClear();
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("CommandPalette open intents", () => {
  it("drags a searched thread into the current composer without navigating", async () => {
    const environmentId = EnvironmentId.make("remote");
    const threadId = ThreadId.make("dragged-thread");
    setup({
      threads: [makeThreadFixture({ environmentId, id: threadId, title: "Drag this thread" })],
    });
    const onDrop = vi.fn();
    await using screen = await render(
      <CommandPalette>
        <div
          data-thread-context-drop="true"
          ref={(node) => {
            node?.addEventListener("t3-thread-context-drop", onDrop);
          }}
          style={{ position: "fixed", bottom: 0, width: 300, height: 100 }}
        >
          Composer
        </div>
      </CommandPalette>,
    );
    const pathname = screen.router?.state.location.pathname;
    openCommandPalette({ query: "Drag this thread" });
    const row = page.getByRole("option", { name: /Drag this thread/ });
    await expect.element(row).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      row.element().dispatchEvent(pointer("pointerdown", bounds.x + 20, bounds.y + 10));
      document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 20));
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await act(() => {
      document.dispatchEvent(pointer("pointermove", 50, window.innerHeight - 30));
      document.dispatchEvent(pointer("pointerup", 50, window.innerHeight - 30));
    });
    expect(onDrop).toHaveBeenCalledOnce();
    expect((onDrop.mock.calls[0]![0] as CustomEvent).detail).toEqual([
      { environmentId, threadId, title: "Drag this thread" },
    ]);
    expect(screen.router?.state.location.pathname).toBe(pathname);
  });

  it("opens New thread in... with focus in the search input, not the Back button", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
  });

  it("highlights the first project when New thread in... opens from the root list", async () => {
    const environmentId = EnvironmentId.make("local");
    const project = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/work/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    });
    setup({
      projects: [project("acme", "Acme"), project("beta", "Beta"), project("gamma", "Gamma")],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");
    await expect.element(page.getByRole("option").nth(1)).not.toHaveAttribute("data-highlighted");
  });

  it("opens a search intent with its query in the focused input", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });

    const input = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("acme");
  });

  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      delegatedUnderParent: new Set([threadKey({ environmentId, threadId: delegatedId })]),
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("starts a thread in an open copy when the current project's copy is archived", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example/acme",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/acme.git",
      },
    };
    const archived = {
      ...makeProject("acme"),
      repositoryIdentity,
      archivedAt: "2026-03-02T00:00:00.000Z",
    };
    const open = {
      ...makeProject("acme"),
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    };
    setup({
      projects: [archived, open],
      activeThread: makeThreadFixture({
        environmentId: archived.environmentId,
        projectId: archived.id,
      }),
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await page.getByRole("option", { name: /acme/i }).click();

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: open.environmentId,
        projectId: open.id,
      }),
    );
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl+1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("leaves a submenu only on a fresh, unmodified Backspace", async () => {
    setup({ projects: [makeProject("Acme"), makeProject("Beta")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    const rootInput = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(rootInput).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toHaveFocus();

    for (const init of [
      { repeat: true },
      { ctrlKey: true },
      { isComposing: true },
    ] satisfies ReadonlyArray<KeyboardEventInit>) {
      const event = new KeyboardEvent("keydown", {
        key: "Backspace",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      await act(() => submenuInput.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(submenuInput).toBeVisible();
    }

    await userEvent.keyboard("{Backspace}");
    await expect.element(rootInput).toHaveFocus();
  });

  it("ignores repeated Escape keydowns after stepping back from file search", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    const palette = page.getByTestId("command-palette");
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");

    await act(() => {
      dispatchCommandPalette({
        _tag: "OpenChildSearch",
        mode: "files",
        context: { query: "", linkedThreadSearch: null },
      });
    });
    await expect.element(palette).toHaveAttribute("data-palette-mode", "files");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();

    await act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(useCommandPaletteStore.getState().open).toBe(true);
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette).not.toBeInTheDocument();
  });

  it("routes New thread in General to the configured online default host instead of the viewed host", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-mac");
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      defaultEnvironmentId: serverEnv,
    });

    const serverGeneral: Project = {
      ...makeProject("General"),
      id: ProjectId.make("general-server"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      isScratch: true,
    };
    const macGeneral: Project = {
      ...makeProject("General"),
      id: ProjectId.make("general-mac"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      isScratch: true,
    };
    const macThread = makeThreadFixture({
      id: ThreadId.make("mac-general-thread"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Mac General chat",
    });

    const mockEnvironments: EnvironmentPresentation[] = [
      {
        environmentId: macEnv,
        label: "MacBook",
        displayUrl: null,
        relayManaged: false,
        entry: {
          enabled: true,
          target: { _tag: "PrimaryConnectionTarget", label: "MacBook" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/Users/gwilliams/general",
          environment: { platform: { os: "darwin", machine: "laptop" }, capabilities: {} },
          settings: {},
        } as never,
        refusedRouteIds: [],
      },
      {
        environmentId: serverEnv,
        label: "Server",
        displayUrl: null,
        relayManaged: false,
        entry: {
          enabled: true,
          target: { _tag: "SavedConnectionTarget", label: "Server" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/home/gwilliams/general",
          environment: { platform: { os: "linux", machine: "server" }, capabilities: {} },
          settings: {},
        } as never,
        refusedRouteIds: [],
      },
    ];
    vi.mocked(useEnvironments).mockReturnValue({
      isReady: true,
      networkStatus: "online",
      environments: mockEnvironments,
      presentationById: new Map(mockEnvironments.map((env) => [env.environmentId, env])),
    });
    stack.defer(() => vi.mocked(useEnvironments).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    setup({
      projects: [macGeneral, serverGeneral],
      threads: [macThread],
      activeThread: macThread,
    });
    using _projects = stubAppAtom(environmentProjects.projectsAtom, entities.projects);
    using _threads = stubAppAtom(environmentThreadShells.threadShellsAtom, entities.threads);
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [
      macEnv,
      serverEnv,
    ]);
    using _identities = stubAppAtom(
      environmentSummaries.identitiesAtom,
      mockEnvironments.map(({ environmentId, label }) => ({ environmentId, label })),
    );
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <CommandPalette>{null}</CommandPalette>
      </AppAtomRegistryProvider>,
    );

    openCommandPalette({});
    const newGeneralOption = page.getByRole("option", { name: /^New thread in General/ });
    await expect.element(newGeneralOption).toBeVisible();
    await userEvent.click(newGeneralOption.element());

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith(
        scopeProjectRef(serverEnv, serverGeneral.id),
      ),
    );
  });

  it("skips a PM-led default General host and opens on the same non-lead host as the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));

    const serverEnv = EnvironmentId.make("env-server-led");
    const macEnv = EnvironmentId.make("env-mac-unled");
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      defaultEnvironmentId: serverEnv,
    });

    const serverLeadId = ThreadId.make("server-general-lead");
    const serverGeneral: Project = {
      ...makeProject("General"),
      id: ProjectId.make("general-server-led"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      isScratch: true,
      leadThreadId: serverLeadId,
    };
    const macGeneral: Project = {
      ...makeProject("General"),
      id: ProjectId.make("general-mac-unled"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      isScratch: true,
    };
    const serverLeadThread = makeThreadFixture({
      id: serverLeadId,
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Server General PM",
    });
    const macThread = makeThreadFixture({
      id: ThreadId.make("mac-general-thread-unled"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Mac General chat",
    });

    const mockEnvironments: EnvironmentPresentation[] = [
      {
        environmentId: macEnv,
        label: "MacBook",
        displayUrl: null,
        relayManaged: false,
        entry: {
          enabled: true,
          target: { _tag: "PrimaryConnectionTarget", label: "MacBook" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/Users/gwilliams/general",
          environment: { platform: { os: "darwin", machine: "laptop" }, capabilities: {} },
          settings: {},
        } as never,
        refusedRouteIds: [],
      },
      {
        environmentId: serverEnv,
        label: "Server",
        displayUrl: null,
        relayManaged: false,
        entry: {
          enabled: true,
          target: { _tag: "SavedConnectionTarget", label: "Server" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/home/gwilliams/general",
          environment: { platform: { os: "linux", machine: "server" }, capabilities: {} },
          settings: {},
        } as never,
        refusedRouteIds: [],
      },
    ];
    vi.mocked(useEnvironments).mockReturnValue({
      isReady: true,
      networkStatus: "online",
      environments: mockEnvironments,
      presentationById: new Map(mockEnvironments.map((env) => [env.environmentId, env])),
    });
    stack.defer(() => vi.mocked(useEnvironments).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    setup({
      projects: [serverGeneral, macGeneral],
      threads: [serverLeadThread, macThread],
      activeThread: macThread,
    });
    using _projects = stubAppAtom(environmentProjects.projectsAtom, entities.projects);
    using _threads = stubAppAtom(environmentThreadShells.threadShellsAtom, entities.threads);
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [
      macEnv,
      serverEnv,
    ]);
    using _identities = stubAppAtom(
      environmentSummaries.identitiesAtom,
      mockEnvironments.map(({ environmentId, label }) => ({ environmentId, label })),
    );
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <CommandPalette>{null}</CommandPalette>
      </AppAtomRegistryProvider>,
    );

    openCommandPalette({});
    const newGeneralOption = page.getByRole("option", { name: /^New thread in General/ });
    await expect.element(newGeneralOption).toBeVisible();
    await userEvent.click(newGeneralOption.element());

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith(scopeProjectRef(macEnv, macGeneral.id)),
    );
  });
});
