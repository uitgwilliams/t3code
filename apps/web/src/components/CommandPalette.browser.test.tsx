import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { stubAppAtom } from "../../test/stubAppAtom";
import { environmentSummaries } from "../state/presentation";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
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
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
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
  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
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
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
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

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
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
        pinned: false,
        entry: {
          enabled: true,
          target: { _tag: "PrimaryConnectionTarget", label: "MacBook" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/Users/gwilliams/general",
          environment: { platform: { os: "darwin", machine: "laptop" }, capabilities: {} },
          settings: DEFAULT_SERVER_SETTINGS,
        } as never,
        refusedRouteIds: [],
      },
      {
        environmentId: serverEnv,
        label: "Server",
        displayUrl: null,
        relayManaged: false,
        pinned: false,
        entry: {
          enabled: true,
          target: { _tag: "SavedConnectionTarget", label: "Server" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/home/gwilliams/general",
          environment: { platform: { os: "linux", machine: "server" }, capabilities: {} },
          settings: DEFAULT_SERVER_SETTINGS,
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
        pinned: false,
        entry: {
          enabled: true,
          target: { _tag: "PrimaryConnectionTarget", label: "MacBook" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/Users/gwilliams/general",
          environment: { platform: { os: "darwin", machine: "laptop" }, capabilities: {} },
          settings: DEFAULT_SERVER_SETTINGS,
        } as never,
        refusedRouteIds: [],
      },
      {
        environmentId: serverEnv,
        label: "Server",
        displayUrl: null,
        relayManaged: false,
        pinned: false,
        entry: {
          enabled: true,
          target: { _tag: "SavedConnectionTarget", label: "Server" },
        } as never,
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/home/gwilliams/general",
          environment: { platform: { os: "linux", machine: "server" }, capabilities: {} },
          settings: DEFAULT_SERVER_SETTINGS,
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
