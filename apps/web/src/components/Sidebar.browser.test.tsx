import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import * as shelfHooks from "../state/olderSettledShelf";
import {
  type EnvironmentThreadShell,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, RunId, ThreadId, NodeId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { compileResolvedKeybindingsConfig, isMacPlatform } from "@t3tools/shared/keybindings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState, type CSSProperties } from "react";
import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
  useProjectOrganizationEnvironmentIds,
  useServerConfigs,
} from "../state/entities";
import { projectFaviconUrlAtom } from "../state/assets";
import {
  useEnvironmentIdentities,
  readEnvironment,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { SidebarProvider, Sidebar as SidebarFrame, useSidebar } from "./ui/sidebar";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import {
  deriveProviderEntriesByEnvironment,
  deriveProviderInstanceEntries,
} from "../providerInstances";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { primaryServerKeybindingsAtom } from "../state/server";
import { environmentSnapshotAtom } from "../state/shell";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
  type EnvironmentServerConfig,
} from "@t3tools/client-runtime/connection";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createThreadFamilyAtoms } from "@t3tools/client-runtime/state/threads";
import { threadEnvironment, threadFamilies } from "../state/threads";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
} from "@t3tools/contracts/orchestrationV2";
import type { LocalApi } from "@t3tools/contracts/ipc";
import { ServerProvider } from "@t3tools/contracts/server";
import { stubAppAtom } from "../../test/stubAppAtom";
import { ensureLocalApi, readLocalApi } from "../localApi";
import { environmentProjects, projectEnvironment } from "../state/projects";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { planSidebarLeadGroups } from "./sidebar/projectLead.logic";
import { createSidebarListHover, SidebarListHoverGroup } from "./sidebar/SidebarListHover";
import { useSidebarOrder } from "./sidebar/useSidebarOrder";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("@t3tools/client-runtime/state/runtime", { spy: true });
vi.mock("../state/assets", { spy: true });
vi.mock("@t3tools/client-runtime/state/thread-sort", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/shell", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("./sidebar/projectLead.logic", { spy: true });
vi.mock("../providerInstances", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+3", command: "thread.jump.3" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const decodeDeskProvider = Schema.decodeSync(ServerProvider);

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

it("hides and restores an environment's threads and drafts from the project picker", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const ui = useUiStateStore.getState();
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(local.id, 0),
    { ...threadShell(remote.id, 1), environmentId: remote.environmentId },
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  const draftId = DraftId.make("studio-draft");
  drafts.setProjectDraftThreadId(scopeProjectRef(remote.environmentId, remote.id), draftId, {
    threadId: ThreadId.make("studio-thread"),
  });
  drafts.setPrompt(draftId, "Unsent on Studio");

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const draft = screen.getByTestId("sidebar-draft-row");
  const remoteThread = screen.getByText("Thread 1").first();
  await expect.element(draft).toBeInTheDocument();
  await expect.element(remoteThread).toBeInTheDocument();
  await screen.getByRole("combobox", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "All environments" }).click();
  await page.getByRole("checkbox", { name: "Studio" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(remoteThread).not.toBeInTheDocument();
  await expect.element(draft).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "All environments" }).click();
  await expect.element(remoteThread).toBeInTheDocument();
  await expect.element(draft).toBeInTheDocument();
});

it("offers a way back when the environment filter hides every thread", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [local.environmentId],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(local.id, 0)]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await expect
    .element(screen.getByText("No threads in the selected environments"))
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Show all environments" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual([]);
});

// regression: #33251 opening a thread outside the project filter reset it to All projects
it("keeps unrelated projects filtered out when a thread outside the filter opens", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const [filtered, opened, unrelated] = [project("web"), project("api"), project("docs")];
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [`local:${filtered.workspaceRoot}`],
    sidebarExcludedEnvironmentIds: [],
  });
  const openedThread = threadShell(opened.id, 1);
  vi.mocked(useProjects).mockReturnValue([filtered, opened, unrelated]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(filtered.id, 0),
    openedThread,
    threadShell(unrelated.id, 2),
  ]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  stack.defer(() => vi.mocked(useThreadRouteTarget).mockRestore());
  const routeReveal = { observedKey: null, pendingKey: null };
  const sidebar = () => (
    <SidebarProvider>
      <Sidebar routeReveal={routeReveal} />
    </SidebarProvider>
  );

  await using screen = await render(sidebar());
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(screen.getByText("Thread 1")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();

  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(openedThread.environmentId, openedThread.id),
  });
  await screen.rerender(sidebar());
  await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).not.toEqual([]);
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function seedSidebarDraft(
  store: ReturnType<typeof useComposerDraftStore.getState>,
  owner: Project,
  index: number,
  prompt = `Unsent prompt ${index}`,
) {
  const id = DraftId.make(`sidebar-draft-${index}`);
  store.setProjectDraftThreadId(scopeProjectRef(owner.environmentId, owner.id), id, {
    threadId: ThreadId.make(`sidebar-draft-thread-${index}`),
    createdAt: `2026-01-0${index + 1}T00:00:00.000Z`,
  });
  store.setPrompt(id, prompt);
  return id;
}

it("folds older drafts and updates navigation and jump numbers with the visible rows", async () => {
  using stack = new DisposableStack();
  const initial = useComposerDraftStore.getState();
  const previousSettings = getClientSettings();
  stack.defer(() => {
    useComposerDraftStore.setState(initial, true);
    __setClientSettingsForTests(previousSettings);
    vi.mocked(useProjects).mockRestore();
    vi.mocked(useQuietThreadShells).mockRestore();
    vi.mocked(useThreadRouteTarget).mockRestore();
  });
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  using _keybindings = stubAppAtom(
    primaryServerKeybindingsAtom,
    compileResolvedKeybindingsConfig([
      { key: "mod+3", command: "thread.jump.3" },
      { key: "mod+4", command: "thread.jump.4" },
      { key: "mod+5", command: "thread.jump.5" },
      { key: "mod+shift+[", command: "thread.previous" },
    ]),
  );
  const owner = project("General");
  const thread = threadShell(owner.id, 0);
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  vi.mocked(useProjects).mockReturnValue([owner]);
  vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
  const sidebar = () => (
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>
  );
  await using screen = await render(sidebar());
  const heading = screen.getByRole("heading", { name: /^Drafts/ });
  const divider = screen.getByTestId("sidebar-draft-divider");
  const drafts = screen.getByTestId("sidebar-draft-row");
  await expect.element(heading).not.toBeInTheDocument();
  await expect.element(divider).not.toBeInTheDocument();

  const first = await act(() => seedSidebarDraft(initial, owner, 1));
  await expect.element(heading).toHaveAccessibleName("Drafts");
  await expect.element(divider).toBeVisible();
  const ids = [first];
  await act(() => {
    for (let i = 2; i <= 5; i++) ids.push(seedSidebarDraft(initial, owner, i));
  });
  await expect.element(heading).toHaveAccessibleName("Drafts · 5");
  const visibleIds = () =>
    [...screen.container.querySelectorAll('[data-testid="sidebar-draft-row"]')].map((row) =>
      row.getAttribute("data-sidebar-row"),
    );
  const keys = (indices: number[]) => indices.map((index) => `draft:${ids[index - 1]}`);
  expect(visibleIds()).toEqual(keys([5, 4, 3]));

  await userEvent.keyboard("{Control>}");
  await expect.element(drafts.nth(2).getByText("Ctrl+3")).toBeVisible();
  await expect.element(screen.getByText("Ctrl+4")).toBeVisible();
  await userEvent.keyboard("{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
  await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe(`/draft/${ids[2]}`));

  const showMore = screen.getByRole("button", { name: "Show 2 more" });
  showMore.element().focus();
  await userEvent.keyboard("{Enter}");
  expect(visibleIds()).toEqual(keys([5, 4, 3, 2, 1]));
  await userEvent.keyboard("{Control>}");
  await expect.element(drafts.last().getByText("Ctrl+5")).toBeVisible();
  await userEvent.keyboard("{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
  await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe(`/draft/${first}`));

  const showLess = screen.getByRole("button", { name: "Show less" });
  showLess.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(showMore).toBeVisible();
  expect(visibleIds()).toEqual(keys([5, 4, 3]));

  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId: first });
  await screen.rerender(sidebar());
  await expect.element(screen.getByRole("button", { name: "Show 1 more" })).toBeVisible();
  expect(visibleIds()).toEqual(keys([5, 4, 3, 1]));
  await expect.element(drafts.last()).toHaveAttribute("aria-current", "page");
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

const INACTIVE_PM_FOLD_KEY = "t3code:sidebar:inactive-pms-expanded";

function withExpandedInactivePms() {
  const previous = window.localStorage.getItem(INACTIVE_PM_FOLD_KEY);
  window.localStorage.setItem(INACTIVE_PM_FOLD_KEY, "true");
  return {
    [Symbol.dispose]: () => {
      if (previous === null) window.localStorage.removeItem(INACTIVE_PM_FOLD_KEY);
      else window.localStorage.setItem(INACTIVE_PM_FOLD_KEY, previous);
    },
  };
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(3);
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(3);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("reuses the sorted Settled shelf while only an active thread changes", async () => {
    const activeProject = project("active");
    const active = threadShell(activeProject.id, 0);
    const settled = Array.from({ length: 40 }, (_, index) => ({
      ...threadShell(activeProject.id, index + 1),
      settledOverride: "settled" as const,
      settledAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([active, ...settled]);
    await using _restore = {
      [Symbol.asyncDispose]: async () => {
        vi.mocked(useNowMinute).mockReset();
        vi.mocked(useProjects).mockReset();
        vi.mocked(useQuietThreadShells).mockReset();
      },
    };
    const ui = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();

    const sortsBefore = vi.mocked(sortSettledThreads).mock.calls.length;
    const readsBefore = vi.mocked(useQuietThreadShells).mock.calls.length;
    for (let tick = 1; tick <= 5; tick += 1) {
      vi.mocked(useQuietThreadShells).mockReturnValue([
        { ...active, runningSubagentCount: tick },
        ...settled,
      ]);
      await screen.rerender(ui());
    }
    expect(vi.mocked(useQuietThreadShells).mock.calls.length - readsBefore).toBeGreaterThan(4);
    expect(
      vi.mocked(sortSettledThreads).mock.calls.length - sortsBefore,
      "redundant settled sorts while only an active thread changed",
    ).toBe(0);

    const resettled = { ...settled[0]!, settledAt: "2026-01-02T00:00:00.000Z" };
    vi.mocked(useQuietThreadShells).mockReturnValue([active, resettled, ...settled.slice(1)]);
    await screen.rerender(ui());
    const resorts = vi.mocked(sortSettledThreads).mock.results.slice(sortsBefore);
    expect(resorts).toHaveLength(1);
    expect(resorts[0]?.value[0]).toBe(resettled);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    await expect.element(page.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(page.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(page.getByText("project-095")).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });

  it("only re-renders the search results whose highlight changes", async () => {
    // Keep visibility subscriptions fixed while counting highlight-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 6 }, (_, index) => threadShell(activeProject.id, index));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    using _timers = fakeTimers();
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Threa");
    const results = screen
      .getByRole("listbox", { name: "Thread search results" })
      .getByRole("option");
    await expect.element(results).toHaveLength(6);
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    // The message search debounce renders the sidebar once; polling assertions advance fake
    // timers, so finish it before counting.
    vi.advanceTimersByTime(1_000);
    const untouched = new Set(threads.slice(4).map((thread) => thread.id));
    const rendersOfUntouched = () =>
      vi
        .mocked(useThreadRunningTerminalIds)
        .mock.calls.filter(([ref]) => ref.threadId !== null && untouched.has(ref.threadId)).length;

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(1)).toHaveAttribute("aria-selected", "true");
    // The first move renders the sidebar once, to lock the message order.
    vi.mocked(useQuietThreadShells).mockClear();
    await userEvent.hover(results.nth(2));
    await expect.element(results.nth(2)).toHaveAttribute("aria-selected", "true");
    expect(
      rendersOfUntouched(),
      "redundant search result renders while the highlight moved between other rows",
    ).toBe(0);

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(3)).toHaveAttribute("aria-selected", "true");
    expect(useQuietThreadShells, "sidebar renders while the highlight moved").toHaveBeenCalledTimes(
      0,
    );

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.fill(search, "Thread");
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    expect(rendersOfUntouched(), "redundant search result renders while typing").toBe(0);
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);
      if (!failing) loaded = Math.max(loaded, input.visibleCount);
      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

    await expect.element(moreButton).toBeInTheDocument();
    await vi.waitFor(() => expect(settledRows()).toBe(10));

    failing = true;
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    await vi.waitFor(() => expect(settledRows()).toBe(10));
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    await vi.waitFor(() => expect(settledRows()).toBe(35));
  });

  // regression: #55393 one offline environment's failed page blocked revealing rows other environments already loaded
  it("reveals loaded rows while another environment's page has failed", async () => {
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      isListed: () => true,
      failed: true,
      retry: () => {},
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-row="settled:more"]')!;
    await expect.poll(() => more()).not.toBeNull();
    expect(settledRows()).toBe(10);

    await act(() => more().click());

    await expect.poll(settledRows).toBe(35);
  });
});

describe("sidebar settled placement", () => {
  // regression: #57384 a settled thread showed in Active while its environment's config was missing
  it("keeps a settled thread in Settled while its environment's config has not loaded", async () => {
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll(
            '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
          ).length,
      )
      .toBe(1);
  });

  // regression: #61399 Settled rows drew the project icon after the layout hid it
  it("hides the project icon on a settled row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());
    const settledRow = () =>
      screen.container.querySelector<HTMLElement>(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      );
    await expect.poll(settledRow).not.toBeNull();

    expect(settledRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

async function useViewport(width: number, height: number) {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

async function useDesktopViewport() {
  return useViewport(1280, 800);
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [64, 64, 82, 64, 32] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [64, 64, 82, 64, 32],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 32],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 32],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 32],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 32],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 32],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 32],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [64, 84, 82, 64, 32],
      reserved: [64, 64, 82, 64, 32],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 32],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [60, 60, 78, 60, 32],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [64, 82, 82, 82, 32],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 32],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 32],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 32],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [64, 82, 82, 82, 32],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 32],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: layout });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(environmentId);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(new Map([[remoteId, "laptop"]]));
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "example",
              key: "ABCDE-1234",
              projectId: shortProject.id,
              url: "https://linear.app/example/issue/ABCDE-1234",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "ABCDE-1234",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId, remoteId]));
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    for (const state of states) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const threadRow = item.querySelector<HTMLElement>("[data-sidebar-row]")!;
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      const marker = threadRow.querySelector<HTMLElement>('[data-testid="sidebar-thread-marker"]')!;
      expect(Math.round(threadRow.getBoundingClientRect().height / scale), state).toBe(32);
      expect(marker.querySelector("svg.lucide-message-circle"), state).not.toBeNull();
      expect(marker.getBoundingClientRect().right, state).toBeLessThanOrEqual(
        title.getBoundingClientRect().left,
      );
      expect(threadRow.querySelector('a[href*="/pull/4242"]'), state).toBeNull();
      expect(threadRow.querySelector("svg.lucide-terminal"), state).toBeNull();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      if (state === "working") {
        const status = threadRow.querySelector<HTMLElement>('[role="img"][aria-label="Working"]')!;
        expect(status.getBoundingClientRect().left).toBeGreaterThanOrEqual(
          title.getBoundingClientRect().right,
        );
      }
      await userEvent.hover(threadRow);
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
    }
  });

  it("shows the running subagents badge on a Working thread with no pending background tasks", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");
    const workingWithSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-subagents"),
      projectId: proj.id,
      title: "J: Three-Tier Telemetry Privacy Audit",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-active"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
      runningSubagentCount: 4,
    });
    const workingWithoutSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-solo"),
      projectId: proj.id,
      title: "Solo working thread",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-solo"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-solo"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      workingWithSubagents,
      workingWithoutSubagents,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const workingToggle = screen.getByRole("button", { name: /^Working\s*2$/ });
    if (workingToggle.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(workingToggle);
    }

    await expect.element(screen.getByText(workingWithSubagents.title)).toBeVisible();
    await expect.element(screen.getByText(workingWithoutSubagents.title)).toBeVisible();

    const withBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-subagents"]',
    )!;
    const withoutBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-solo"]',
    )!;

    const badge = withBadgeRow.querySelector('[role="img"][aria-label="4 subagents running"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("4");
    expect(withoutBadgeRow.querySelector('[role="img"][aria-label*="subagent"]')).toBeNull();
  });
});

it.each(["folder", "settled"] as const)(
  "fits only top-level threads in the %s preview",
  async (mode) => {
    const active = project(`lead-${mode}`);
    const settled = mode === "settled";
    const lead = {
      ...threadShell(active.id, settled ? 90 : 50),
      title: "Routing lead",
      pinnedAt: settled ? "2026-01-03T00:00:00.000Z" : null,
    };
    const projectThreads = Array.from({ length: settled ? 10 : 7 }, (_, index) => ({
      ...threadShell(active.id, 51 + index),
      title: `Routing thread ${index}`,
      updatedAt: `2026-01-02T00:${String(50 - index).padStart(2, "0")}:00.000Z`,
    }));
    const olderProject = project("older-lead-project");
    const olderLead = {
      ...threadShell(olderProject.id, 70),
      title: "Older settled lead",
      settledOverride: "settled" as const,
      settledAt: "2026-01-01T00:00:00.000Z",
    };
    const olderWorker = {
      ...threadShell(olderProject.id, 71),
      title: "Worker of older lead",
      delegatedFrom: {
        environmentId: lead.environmentId,
        threadId: olderLead.id,
        title: olderLead.title,
      },
    };
    const threadRef = scopeThreadRef(lead.environmentId, lead.id);
    const { projectExpandedById, setProjectExpanded } = useUiStateStore.getState();
    using _expanded = {
      [Symbol.dispose]: () => useUiStateStore.setState({ projectExpandedById }),
    };
    setProjectExpanded(`lead:${scopedThreadKey(threadRef)}`, false);
    const previousSettings = getClientSettings();
    using _settings = { [Symbol.dispose]: () => __setClientSettingsForTests(previousSettings) };
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: !settled });
    vi.mocked(useProjects).mockReturnValue([
      { ...active, leadThreadId: lead.id },
      ...(settled ? [{ ...olderProject, leadThreadId: olderLead.id }] : []),
    ]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      lead,
      ...projectThreads,
      ...(settled ? [olderLead, olderWorker] : []),
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(active.environmentId, active.id),
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          active.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    if (settled) {
      // The settled lead shows with the leads, so the empty shelf has nothing to open.
      expect(screen.container.querySelector('[data-sidebar-row="shelf:settled"]')).toBeNull();
      await expect.element(screen.getByText(olderLead.title, { exact: true })).toBeInTheDocument();
      for (const id of [lead.id, olderLead.id]) {
        const toggle = screen.container.querySelector<HTMLButtonElement>(
          `[data-thread-item$=":${id}"] [aria-label="Toggle project lead group"]`,
        )!;
        if (toggle.getAttribute("aria-expanded") !== "true") await userEvent.click(toggle);
      }
      await expect.element(screen.getByRole("button", { name: /^Done ·/ })).not.toBeInTheDocument();
      await expect.element(screen.getByRole("button", { name: "Show 7 more" })).toBeInTheDocument();
      await expect
        .element(screen.getByText(olderWorker.title, { exact: true }))
        .toBeInTheDocument();
      const workerRow = screen.container.querySelector(
        `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(olderWorker.environmentId, olderWorker.id))}"]`,
      );
      expect(workerRow?.getAttribute("data-sidebar-parent")).toBe(
        scopedThreadKey(scopeThreadRef(olderLead.environmentId, olderLead.id)),
      );
      await screen.getByRole("button", { name: "Show 7 more" }).click();
      await expect.element(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
    } else {
      await screen.getByRole("button", { name: "Toggle project lead group" }).click();
      await expect
        .element(screen.getByText(projectThreads[2]!.title, { exact: true }))
        .toBeInTheDocument();
      await expect
        .element(screen.getByText(projectThreads[3]!.title, { exact: true }))
        .not.toBeInTheDocument();
      await screen.getByRole("button", { name: "Show 4 more" }).click();
      await expect
        .element(screen.getByText(projectThreads[6]!.title, { exact: true }))
        .toBeInTheDocument();
      await screen.getByRole("button", { name: "Show less" }).click();
      await expect
        .element(screen.getByText(projectThreads[3]!.title, { exact: true }))
        .not.toBeInTheDocument();
    }
  },
);

it.each([false, true])("loads omitted leads with folders=%s", async (folders) => {
  const active = project("omitted-lead-project");
  const lead = threadShell(active.id, 84);
  const worker = threadShell(active.id, 85);
  const previousSettings = getClientSettings();
  const { projectExpandedById, setProjectExpanded } = useUiStateStore.getState();
  using _restore = {
    [Symbol.dispose]: () => {
      useUiStateStore.setState({ projectExpandedById });
      vi.mocked(environmentSnapshotAtom).mockRestore();
      __setClientSettingsForTests(previousSettings);
    },
  };
  setProjectExpanded(derivePhysicalProjectKey(active), false);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: folders });
  vi.mocked(useProjects).mockReturnValue([{ ...active, leadThreadId: lead.id }]);
  vi.mocked(useQuietThreadShells).mockReturnValue([worker]);
  const snapshot = Atom.make({
    schemaVersion: 1,
    snapshotSequence: 1,
    threads: [],
    archivedThreads: [],
    projects: [],
    olderSettled: { before: lead.updatedAt, asOfSequence: 1, counts: [] },
  });
  vi.mocked(environmentSnapshotAtom).mockReturnValue(snapshot);
  const family = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, Error>>(
    AsyncResult.initial(true),
  );
  using _familyRead = vi.spyOn(threadFamilies, "familyAtom").mockReturnValue(family);
  using mount = vi.spyOn(threadFamilies, "mount").mockReturnValue(() => {});
  using _inactivePms = withExpandedInactivePms();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  if (folders) {
    expect(
      screen.container
        .querySelector('[data-testid="sidebar-project-folder"] > button')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
  }
  expect(mount).toHaveBeenCalledWith(expect.anything(), lead.environmentId, lead.id);
  const warning = screen.getByText("Lead missing", { exact: true });
  expect(warning.query()).toBeNull();
  await act(() => {
    appAtomRegistry.set(family, AsyncResult.success({ snapshotSequence: 1, threads: [] }));
  });
  await expect.element(warning).toBeInTheDocument();
});

it("loads only the opened lead family and omits nested workers from Working", async () => {
  const active = project("working-lead");
  const hidden = project("hidden-lead");
  const lead = threadShell(active.id, 80);
  const hiddenLead = threadShell(hidden.id, 81);
  const worker = {
    ...threadShell(active.id, 82),
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    runtime: {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const threadRef = scopeThreadRef(lead.environmentId, lead.id);
  const previousSettings = getClientSettings();
  const { sidebarProjectScopeKeys, setSidebarProjectScopeKeys } = useUiStateStore.getState();
  using _restore = {
    [Symbol.dispose]: () => {
      setSidebarProjectScopeKeys(sidebarProjectScopeKeys);
      __setClientSettingsForTests(previousSettings);
    },
  };
  setSidebarProjectScopeKeys([derivePhysicalProjectKey(active)]);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
  vi.mocked(useProjects).mockReturnValue([
    { ...active, leadThreadId: lead.id },
    { ...hidden, leadThreadId: hiddenLead.id },
  ]);
  vi.mocked(useQuietThreadShells).mockReturnValue([lead, hiddenLead, worker]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: scopeProjectRef(active.environmentId, active.id),
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef: threadRef,
  });
  using mount = vi.spyOn(threadFamilies, "mount");
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  expect(mount).not.toHaveBeenCalled();
  await expect.element(screen.getByText(worker.title, { exact: true })).not.toBeInTheDocument();
  expect(screen.container.querySelector('[data-testid="sidebar-working-header"]')).toBeNull();
  await screen.getByRole("button", { name: "Toggle project lead group" }).click();
  expect(mount).toHaveBeenCalledWith(expect.anything(), lead.environmentId, lead.id);
  expect(mount).not.toHaveBeenCalledWith(
    expect.anything(),
    hiddenLead.environmentId,
    hiddenLead.id,
  );
  await expect.element(screen.getByText(worker.title, { exact: true })).toBeVisible();
});

it.each([
  { folders: false, pinned: false },
  { folders: false, pinned: true },
  { folders: true, pinned: false },
  { folders: true, pinned: true },
])(
  "renders one lead group with folders=$folders and pinned=$pinned",
  async ({ folders, pinned }) => {
    const active = project("lead-project");
    const lead = {
      ...threadShell(active.id, pinned ? 40 : 41),
      title: "Router PM",
      pinnedAt: pinned ? "2026-11-30T18:00:00.000Z" : null,
      pullRequests: [
        {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 4343,
          url: "https://github.com/pingdotgg/t3code/pull/4343",
          source: "manual" as const,
          linkedAt: "2026-11-30T18:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    };
    const worker = {
      ...threadShell(active.id, 42),
      title: "Router · Fix routing",
      delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    };
    const waitingSettleWorker = {
      ...worker,
      ...threadShell(active.id, 43),
      delegatedFrom: worker.delegatedFrom,
    };
    const threadRef = scopeThreadRef(worker.environmentId, worker.id);
    const projectRef = scopeProjectRef(active.environmentId, active.id);
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    using _settings = {
      [Symbol.dispose]: () => {
        useUiStateStore.setState({ projectExpandedById });
        __setClientSettingsForTests(previousSettings);
      },
    };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: folders,
      boringSidebarMultilineRows: true,
    });
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: active.environmentId, label: "server" },
    ]);
    const previousPrimaryEnv = vi.mocked(usePrimaryEnvironmentId).getMockImplementation();
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(EnvironmentId.make("this-device"));
    using _restoreEnv = {
      [Symbol.dispose]: () => {
        vi.mocked(useEnvironmentIdentities).mockRestore();
        if (previousPrimaryEnv) {
          vi.mocked(usePrimaryEnvironmentId).mockImplementation(previousPrimaryEnv);
        } else {
          vi.mocked(usePrimaryEnvironmentId).mockRestore();
        }
      },
    };
    const previousServerConfigs = vi.mocked(useServerConfigs).getMockImplementation();
    using _restoreServerConfigs = {
      [Symbol.dispose]: () => {
        if (previousServerConfigs)
          vi.mocked(useServerConfigs).mockImplementation(previousServerConfigs);
      },
    };
    // A server config is what lets rows show linked pull requests.
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          active.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([{ ...active, leadThreadId: lead.id }]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      lead,
      worker,
      ...(folders && pinned
        ? [{ ...threadShell(active.id, 44), pinnedAt: "2026-11-29T18:00:00.000Z" }]
        : []),
      waitingSettleWorker,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: projectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
    await expect.element(toggle).toBeInTheDocument();
    await expect.element(screen.getByRole("img", { name: "Project lead" })).toBeVisible();
    await expect.element(screen.getByText("Router", { exact: true })).toBeVisible();
    const workerTitle = screen.getByText("Fix routing", { exact: true });
    await expect.element(workerTitle).toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /^Router · Fix routing,/ }))
      .toBeInTheDocument();
    const leadRow = toggle.element().closest("[data-thread-item]");
    const workerRow = workerTitle.element().closest("[data-thread-item]");
    expect(leadRow?.querySelector('[role="img"][aria-label="server"]')).toBeNull();
    expect(workerRow?.querySelector('[role="img"][aria-label="server"]')).toBeNull();
    expect(leadRow?.nextElementSibling).toBe(workerRow);
    const leadRows = [...screen.container.querySelectorAll(`[data-thread-item$=":${lead.id}"]`)];
    expect(leadRows).toHaveLength(1);
    const folder = screen.container.querySelector('[data-testid="sidebar-project-folder"]');
    if (folders) {
      expect(folder).toBeNull();
    }
    if (folders && pinned) {
      const selection = useThreadSelectionStore.getState();
      selection.clearSelection();
      using _clearSelection = { [Symbol.dispose]: selection.clearSelection };
      await expect.element(screen.getByText("Thread 43", { exact: true })).not.toBeInTheDocument();
      vi.mocked(planSidebarLeadGroups).mockClear();
      await toggle.click();
      expect(planSidebarLeadGroups).not.toHaveBeenCalled();
      await expect.element(screen.getByText("Thread 43", { exact: true })).toBeVisible();
      await screen.getByText("Thread 43", { exact: true }).click({ modifiers: ["Shift"] });
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        scopedThreadKey(threadRef),
        scopedThreadKey(scopeThreadRef(worker.environmentId, ThreadId.make("thread-43"))),
      ]);
    } else if (!folders && pinned) {
      expect(
        leadRow?.compareDocumentPosition(
          screen.container.querySelector('[data-testid="sidebar-active-placeholder"]')!,
        ),
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  },
);

describe("PM sidebar redesign", () => {
  it("holds a working PM in the inactive fold while hovered and promotes an input request", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousFold = window.localStorage.getItem(INACTIVE_PM_FOLD_KEY);
    window.localStorage.removeItem(INACTIVE_PM_FOLD_KEY);
    stack.defer(() => {
      if (previousFold === null) window.localStorage.removeItem(INACTIVE_PM_FOLD_KEY);
      else window.localStorage.setItem(INACTIVE_PM_FOLD_KEY, previousFold);
    });
    const previous = getClientSettings();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    stack.defer(() => {
      __setClientSettingsForTests(previous);
      vi.mocked(useProjects).mockRestore();
      vi.mocked(useQuietThreadShells).mockRestore();
    });
    const deskProject = { ...project("sort-desk"), workspaceRoot: "/work/uit-desk" };
    const firstProject = project("sort-zulu");
    const secondProject = project("sort-alpha");
    const desk = threadShell(deskProject.id, 900);
    const first = {
      ...threadShell(firstProject.id, 901),
      title: "Zulu",
      hasPendingApprovals: true,
    };
    const secondShell = threadShell(secondProject.id, 902);
    const second = {
      ...secondShell,
      title: "Alpha",
      lastVisitedAt: "2026-01-01T00:00:00.000Z",
      latestRun: {
        runId: RunId.make("run:quiet-pm"),
        status: "completed" as const,
        requestedAt: "2026-01-02T00:00:00.000Z",
        startedAt: "2026-01-02T00:00:00.000Z",
        completedAt: "2026-01-02T00:00:00.000Z",
        assistantMessageId: null,
      },
      source: { ...secondShell.source, latestRunQuiet: true },
    };
    const projects = [
      { ...deskProject, leadThreadId: desk.id },
      { ...firstProject, leadThreadId: first.id },
      { ...secondProject, leadThreadId: second.id },
    ];
    vi.mocked(useProjects).mockReturnValue(projects.slice(0, 2));
    vi.mocked(useQuietThreadShells).mockReturnValue([desk, first]);
    const content = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(content());
    const newest = screen.getByRole("button", { name: "Sort PMs · Newest" });
    expect(newest.query()).toBeNull();
    const fold = screen.getByRole("button", { name: /^Inactive · 1/ });
    await expect.element(fold).not.toBeInTheDocument();

    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue([desk, first, second]);
    await screen.rerender(content());
    await expect.element(fold).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Alpha", { exact: true })).not.toBeInTheDocument();
    // The sidebar guards pointer presses when a shell update just inserted a row.
    fold.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(window.localStorage.getItem(INACTIVE_PM_FOLD_KEY)).toBe("true");
    await expect.element(fold).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("Alpha", { exact: true })).toBeVisible();
    const running = {
      ...second,
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: second.updatedAt,
      },
    };
    {
      using _timers = fakeTimers();
      await act(() => {
        fold
          .element()
          .dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      });
      vi.mocked(useQuietThreadShells).mockReturnValue([desk, first, running]);
      await screen.rerender(content());
      await expect.element(fold).toBeInTheDocument();
      await act(() => vi.advanceTimersByTime(10_000));
      await expect.element(fold).toBeInTheDocument();

      vi.mocked(useQuietThreadShells).mockReturnValue([
        desk,
        first,
        { ...running, hasPendingUserInput: true },
      ]);
      await screen.rerender(content());
      await expect.element(fold).not.toBeInTheDocument();
    }
    const dot = (el: Element) => el.querySelector("span.rounded-full.bg-primary");
    expect(dot(newest.element())).toBeNull();
    await newest.click();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Newest" }))
      .toHaveAttribute("aria-checked", "true");
    await page.getByRole("menuitemradio", { name: "Name (A–Z)" }).click();
    const nameSort = screen.getByRole("button", { name: "Sort PMs · Name (A–Z)" });
    await expect.element(nameSort).toBeVisible();
    expect(dot(nameSort.element())).not.toBeNull();

    await expect.element(page.getByRole("menu", { name: /Sort PMs/ })).not.toBeInTheDocument();
    await nameSort.click();
    const inactive = page.getByRole("menuitemcheckbox", { name: "Keep inactive at bottom" });
    await expect.element(inactive).toHaveAttribute("aria-checked", "true");
    await inactive.click();
    expect(getClientSettings().sidebarPmKeepInactiveAtBottom).toBe(false);
    const pmOrder = [...screen.container.querySelectorAll("[data-sidebar-pm-group]")].map((group) =>
      group.getAttribute("data-sidebar-pm-group"),
    );
    expect(pmOrder).toEqual(
      [desk, second, first].map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    );
  });

  const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);

  it("keeps resolved PM projects out of the Threads section and renders leaderless projects on one line without folder icons", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const pmProject = { ...project("pm-repo"), title: "t3code" };
    const leaderlessProject = { ...project("setup-repo"), title: "uit-gwserver-setup" };
    const pm = { ...threadShell(pmProject.id, 200), title: "G3 PM" };
    const setupT1 = {
      ...threadShell(leaderlessProject.id, 201),
      title: "Setup item 1",
      updatedAt: "2026-11-30T17:00:00.000Z",
    };
    const setupT2 = {
      ...threadShell(leaderlessProject.id, 202),
      title: "Setup item 2",
      updatedAt: "2026-11-30T19:00:00.000Z",
    };

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: pmProject.environmentId, label: "uit-gwserver" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const previousPrimaryEnv = vi.mocked(usePrimaryEnvironmentId).getMockImplementation();
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(EnvironmentId.make("this-device"));
    stack.defer(() => {
      if (previousPrimaryEnv) {
        vi.mocked(usePrimaryEnvironmentId).mockImplementation(previousPrimaryEnv);
      } else {
        vi.mocked(usePrimaryEnvironmentId).mockRestore();
      }
    });
    vi.mocked(useProjects).mockReturnValue([
      { ...pmProject, leadThreadId: pm.id },
      leaderlessProject,
    ]);
    vi.mocked(useQuietThreadShells).mockReturnValue([pm, setupT1, setupT2]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const folders = [
      ...screen.container.querySelectorAll('[data-testid="sidebar-project-folder"]'),
    ];
    expect(folders).toHaveLength(1);
    expect(folders[0]?.textContent).toContain("uit-gwserver-setup");
    expect(folders[0]?.textContent).not.toContain("t3code");
    await expect.element(screen.getByText("Threads", { exact: true })).toBeVisible();
    const list = screen.container.querySelector("ul")!;
    expect(list.querySelector(".lucide-folder")).toBeNull();
    expect(list.querySelector('[data-testid="project-favicon"]')).toBeNull();
    expect(folders[0]?.textContent).not.toMatch(/threads?\s*·\s*newest/);

    const folderButton = folders[0]!.querySelector("button")!;
    expect(folderButton.getBoundingClientRect().height).toBeLessThanOrEqual(32);
    expect(folderButton.querySelector("[data-aggregate-title]")?.textContent).toBe(
      "uit-gwserver-setup",
    );
    expect(
      folderButton.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toContain("2");
    expect(folderButton.querySelector('[role="img"][aria-label="uit-gwserver"]')).not.toBeNull();
    expect(folderButton.querySelector(".lucide-server")).not.toBeNull();
  });

  it("navigates on PM click, toggles only via chevron and ArrowRight/ArrowLeft, and persists expansion", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const active = { ...project("pm-nav"), title: "t3code" };
    const pm = { ...threadShell(active.id, 210), title: "Router PM" };
    const worker = {
      ...threadShell(active.id, 211),
      title: "Fix worker routing",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
    };
    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    const workerKey = scopedThreadKey(scopeThreadRef(worker.environmentId, worker.id));

    vi.mocked(useProjects).mockReturnValue([{ ...active, leadThreadId: pm.id }]);
    vi.mocked(useQuietThreadShells).mockReturnValue([pm, worker]);

    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
    const toggleRect = toggle.element().getBoundingClientRect();
    expect(toggleRect.width).toBeGreaterThanOrEqual(26);
    expect(toggleRect.height).toBeGreaterThanOrEqual(26);
    expect(useUiStateStore.getState().projectExpandedById[`lead:${pmKey}`]).toBeUndefined();

    // Clicking PM title navigates without expanding.
    await screen.getByText("Router", { exact: true }).click();
    expect(navigate).toHaveBeenCalledOnce();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText(worker.title, { exact: true })).not.toBeInTheDocument();
    expect(useUiStateStore.getState().projectExpandedById[`lead:${pmKey}`]).toBeUndefined();

    // Clicking chevron expands without navigating and persists expansion state.
    navigate.mockClear();
    await toggle.click();
    expect(navigate).not.toHaveBeenCalled();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText(worker.title, { exact: true })).toBeVisible();
    expect(useUiStateStore.getState().projectExpandedById[`lead:${pmKey}`]).toBe(true);

    // ArrowLeft on focused PM collapses without navigating; ArrowRight expands and moves directly to the first child.
    const pmRowEl = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${pmKey}"]`)!;
    expect(pmRowEl.getAttribute("aria-label")).toContain("Router PM");
    pmRowEl.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(navigate).not.toHaveBeenCalled();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(useUiStateStore.getState().projectExpandedById[`lead:${pmKey}`]).toBe(false);
    await expect.element(screen.getByText(worker.title, { exact: true })).not.toBeInTheDocument();

    await userEvent.keyboard("{ArrowRight}");
    expect(navigate).not.toHaveBeenCalled();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText(worker.title, { exact: true })).toBeVisible();
    expect(document.activeElement).toBe(pmRowEl);

    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement?.getAttribute("data-sidebar-row")).toBe(workerKey);

    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement?.getAttribute("data-sidebar-row")).toBe(pmKey);

    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(pmRowEl);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("aligns columns across PM, nested workers, and pinned rows and renders Claude, Codex, and Antigravity icons", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const active = { ...project("pm-align"), title: "t3code" };
    const envId = active.environmentId;
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const codexId = ProviderInstanceId.make("codex");
    const agId = ProviderInstanceId.make("antigravity");
    const makeProvider = (instanceId: ProviderInstanceId, driver: string) =>
      decodeServerProvider({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-30T18:00:00.000Z",
        models: [],
      });
    const entries = deriveProviderInstanceEntries([
      makeProvider(claudeId, "claudeAgent"),
      makeProvider(codexId, "codex"),
      makeProvider(agId, "antigravity"),
    ]);
    const entriesByEnvironment = new Map([
      [
        envId as string,
        new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
      ],
    ]);
    vi.mocked(deriveProviderEntriesByEnvironment).mockReturnValue(entriesByEnvironment);
    stack.defer(() => vi.mocked(deriveProviderEntriesByEnvironment).mockRestore());
    const registry = AtomRegistry.make();
    stack.defer(() => registry.dispose());

    const pinnedThread = {
      ...threadShell(active.id, 220),
      title: "Check CI host performance",
      pinnedAt: "2026-11-30T18:00:00.000Z",
      modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
      pullRequests: [
        {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 4242,
          url: "https://github.com/pingdotgg/t3code/pull/4242",
          source: "manual" as const,
          linkedAt: "2026-11-30T18:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    };
    const pm = {
      ...threadShell(active.id, 221),
      title: "G3 PM",
      hasPendingUserInput: true,
      modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
    };
    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, true);
    const initialDrafts = useComposerDraftStore.getState();
    stack.defer(() => useComposerDraftStore.setState(initialDrafts, true));
    initialDrafts.setPrompt(scopeThreadRef(pm.environmentId, pm.id), "Unsent PM prompt");
    // A server config is what lets rows show linked pull requests.
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [envId, { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig],
      ]),
    );

    const w1 = {
      ...threadShell(active.id, 222),
      title: "Lead-only mobile alerts",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      modelSelection: { instanceId: codexId, model: "gpt-5.4" },
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: codexId,
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-11-30T19:00:00.000Z",
      },
    };
    const w2 = {
      ...threadShell(active.id, 223),
      title: "CI progress across systems",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      hasPendingUserInput: true,
      modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
    };
    const w3 = {
      ...threadShell(active.id, 224),
      title: "Fix sidebar usage order",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      modelSelection: { instanceId: agId, model: "antigravity-default" },
    };

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: envId, label: "uit-gwserver" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const previousPrimaryEnv = vi.mocked(usePrimaryEnvironmentId).getMockImplementation();
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(EnvironmentId.make("this-device"));
    stack.defer(() => {
      if (previousPrimaryEnv) {
        vi.mocked(usePrimaryEnvironmentId).mockImplementation(previousPrimaryEnv);
      } else {
        vi.mocked(usePrimaryEnvironmentId).mockRestore();
      }
    });
    vi.mocked(useProjects).mockReturnValue([{ ...active, leadThreadId: pm.id }]);
    vi.mocked(useQuietThreadShells).mockReturnValue([pinnedThread, pm, w1, w2, w3]);

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Transitioning", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("G3", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(w1.title, { exact: true })).toBeVisible();
    await expect.element(screen.getByText(w3.title, { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("needs input");

    const pmNameEl = screen.getByText("G3", { exact: true }).element();
    expect(pmNameEl.className).toContain("font-semibold");
    const pmRowEl = pmNameEl.closest<HTMLElement>("[data-sidebar-row]")!;
    expect(pmRowEl.getAttribute("aria-label")).toContain("G3 PM");
    expect(pmRowEl.textContent).not.toContain("t3code");
    const w1Key = scopedThreadKey(scopeThreadRef(w1.environmentId, w1.id));
    const w1RowEl = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${w1Key}"]`)!;

    await expect
      .element(screen.getByTestId(`sidebar-draft-indicator-${pm.id}`))
      .toBeInTheDocument();

    // Check single-line PM layout and right-edge alignment with workers.
    const pmAgeEl = pmRowEl.querySelector<HTMLElement>(".min-w-7.text-right")!;
    const w1AgeEl = w1RowEl.querySelector<HTMLElement>(".min-w-7.text-right")!;
    expect(
      Math.abs(pmRowEl.getBoundingClientRect().height - w1RowEl.getBoundingClientRect().height),
    ).toBeLessThanOrEqual(1);
    expect(pmRowEl.querySelector('[role="img"][aria-label="uit-gwserver"]')).toBeNull();
    expect(pmRowEl.querySelector('button[aria-label="Settle thread"]')).toBeNull();
    expect(pmRowEl.querySelector('button[aria-label="Snooze thread"]')).toBeNull();
    expect(pmRowEl.getAttribute("data-lead-attention")).toBe("true");
    expect(pmRowEl.classList.contains("sidebar-row-attention")).toBe(true);
    expect(
      Math.abs(w1AgeEl.getBoundingClientRect().right - pmAgeEl.getBoundingClientRect().right),
    ).toBeLessThanOrEqual(2);

    // Verify provider icons render cleanly on PM and worker rows.
    expect(screen.container.querySelector("svg.lucide-sparkles, svg.lucide-star")).toBeNull();
    const pinnedKey = scopedThreadKey(scopeThreadRef(pinnedThread.environmentId, pinnedThread.id));
    const pinnedRowEl = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${pinnedKey}"]`,
    )!;
    expect(pinnedRowEl.querySelector('a[href*="/pull/4242"]')).toBeNull();
    expect(
      pinnedRowEl.querySelector("[data-testid=sidebar-thread-marker] svg.lucide-message-circle"),
    ).not.toBeNull();
    expect(pinnedRowEl.dataset.testid).toBe("sidebar-row-slim");
    expect(pinnedRowEl.querySelector(".max-w-18")).toBeNull();
    const heading = screen.getByText("Transitioning", { exact: true }).element();
    expect(heading.querySelector(".lucide-arrow-left-right")).not.toBeNull();
    const marker = screen.getByTestId("sidebar-pinned-header").element();
    expect(marker.nextElementSibling).toBe(heading);
    expect(marker.previousElementSibling?.getAttribute("aria-hidden")).toBe("true");
    const pmLeadMarker = pmRowEl.querySelector<HTMLElement>(
      '[role="img"][aria-label^="Project lead · "]',
    );
    expect(pmLeadMarker).not.toBeNull();
    expect(pmRowEl.querySelector("[data-lead-status-dot]")).toBeNull();
    expect(pmRowEl.querySelector('[data-testid="sidebar-lead-provider-icon"]')).toBeNull();
    const pmProviderBadge = pmLeadMarker!.querySelector<HTMLElement>(
      '[data-testid="sidebar-lead-provider-badge"]',
    );
    expect(pmProviderBadge?.querySelector("svg")).not.toBeNull();
    expect(pmLeadMarker!.getBoundingClientRect().right).toBeLessThanOrEqual(
      pmNameEl.getBoundingClientRect().left + 1,
    );
    const w2Key = scopedThreadKey(scopeThreadRef(w2.environmentId, w2.id));
    const w3Key = scopedThreadKey(scopeThreadRef(w3.environmentId, w3.id));
    const w3RowEl = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${w3Key}"]`)!;
    for (const [label, rowEl] of [
      ["w1", w1RowEl],
      ["w2", screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${w2Key}"]`)!],
      ["w3", w3RowEl],
    ] as const) {
      const providerSlot =
        rowEl.querySelector<HTMLElement>(".min-w-7.text-right")?.previousElementSibling;
      expect(
        providerSlot?.querySelector("svg"),
        `${label}: slot=${providerSlot?.outerHTML ?? "null"}`,
      ).not.toBeNull();
    }
    expect(
      w3RowEl
        .querySelector<HTMLElement>(".min-w-7.text-right")
        ?.previousElementSibling?.querySelector("svg image"),
    ).not.toBeNull();
  });

  it.each([false, true])(
    "groups workers, human threads, and schedule holders directly under the PM with folders=%s",
    async (folders) => {
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      const { projectExpandedById } = useUiStateStore.getState();
      stack.defer(() => {
        useUiStateStore.setState({ projectExpandedById });
        __setClientSettingsForTests(previousSettings);
      });
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: folders });

      const active = { ...project("pm-peers-project"), title: "Server" };
      const pm = { ...threadShell(active.id, 300), title: "Server PM" };
      const worker = {
        ...threadShell(active.id, 301),
        title: "Server · Fix CI",
        delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
        runtime: {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: pm.modelSelection.instanceId,
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-11-30T19:00:00.000Z",
        },
      };
      const human = {
        ...threadShell(active.id, 302),
        title: "Disk usage question",
        updatedAt: "2026-11-30T18:55:00.000Z",
      };
      const holder = {
        ...threadShell(active.id, 303),
        title: "Server schedules",
        createdBy: "agent" as const,
        updatedAt: "2026-11-30T18:50:00.000Z",
      };
      const agentOther = {
        ...threadShell(active.id, 304),
        title: "Unrelated agent thread",
        createdBy: "agent" as const,
        updatedAt: "2026-11-30T18:45:00.000Z",
      };

      vi.mocked(useProjects).mockReturnValue([{ ...active, leadThreadId: pm.id }]);
      vi.mocked(useQuietThreadShells).mockReturnValue([pm, worker, human, holder, agentOther]);

      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );

      await expect.element(screen.getByText("Server", { exact: true }).first()).toBeVisible();
      await expect.element(screen.getByRole("img", { name: "Project lead" })).toBeVisible();
      await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
      await expect
        .element(screen.getByRole("img", { name: /project threads?/i }))
        .not.toBeInTheDocument();
      await expect.element(screen.getByText(human.title, { exact: true })).not.toBeInTheDocument();
      await expect.element(screen.getByText("Fix CI", { exact: true })).not.toBeInTheDocument();

      if (folders) {
        expect(screen.container.querySelector('[data-testid="sidebar-project-folder"]')).toBeNull();
      }

      const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
      await screen.getByRole("button", { name: "Toggle project lead group" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Subagents" }))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: "Project threads · 3" }))
        .not.toBeInTheDocument();
      await expect.element(screen.getByText("Fix CI", { exact: true })).toBeVisible();
      await screen.getByRole("button", { name: "Show 1 more" }).click();
      await expect.element(screen.getByText(human.title, { exact: true })).toBeVisible();
      await expect.element(screen.getByText(holder.title, { exact: true })).toBeVisible();
      await expect.element(screen.getByText(agentOther.title, { exact: true })).toBeVisible();

      const workerKey = scopedThreadKey(scopeThreadRef(worker.environmentId, worker.id));
      const workerRow = screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${workerKey}"]`,
      );
      expect(workerRow?.getAttribute("data-sidebar-parent")).toBe(pmKey);

      const holderKey = scopedThreadKey(scopeThreadRef(holder.environmentId, holder.id));
      const holderRow = screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${holderKey}"]`,
      );
      expect(holderRow?.getAttribute("data-sidebar-parent")).toBe(pmKey);
      expect(holderRow?.querySelector('[role="img"][aria-label="Done"]')).toBeNull();
      expect(holderRow?.querySelector("svg.lucide-calendar, svg.lucide-message-circle")).toBeNull();
    },
  );
});

describe("sidebar folder ordering", () => {
  it.each([false, true])(
    "renders lead rows, Transitioning, and Threads above bottom-anchored shelves (withSnoozed=%s)",
    async (withSnoozed) => {
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      const selection = useThreadSelectionStore.getState();
      selection.clearSelection();
      stack.defer(() => {
        selection.clearSelection();
        __setClientSettingsForTests(previousSettings);
      });
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

      const alphaProject = { ...project("alpha-repo"), title: "Alpha" };
      const generalProject = { ...project("general-repo"), title: "General" };
      const pmProject = { ...project("pm-repo"), title: "PM Repo" };
      const zetaProject = { ...project("zeta-repo"), title: "Zeta" };

      const pinnedThread = {
        ...threadShell(alphaProject.id, 301),
        title: "Pinned item",
        pinnedAt: "2026-11-30T19:00:00.000Z",
      };
      const generalThread = {
        ...threadShell(generalProject.id, 302),
        title: "General task",
      };
      const unpinnedLead = {
        ...threadShell(pmProject.id, 303),
        title: "Repo PM",
      };
      const alphaThread = {
        ...threadShell(alphaProject.id, 304),
        title: "Alpha task",
      };
      const zetaThread = {
        ...threadShell(zetaProject.id, 305),
        title: "Zeta task",
      };
      const snoozedThread = {
        ...threadShell(alphaProject.id, 306),
        title: "Snoozed task",
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      };
      const settledThread = {
        ...threadShell(alphaProject.id, 307),
        title: "Settled task",
        settledOverride: "settled" as const,
        settledAt: "2026-11-30T17:00:00.000Z",
      };

      const routeRef = scopeThreadRef(generalThread.environmentId, generalThread.id);
      vi.mocked(useProjects).mockReturnValue([
        alphaProject,
        generalProject,
        { ...pmProject, leadThreadId: unpinnedLead.id },
        zetaProject,
      ]);
      vi.mocked(useQuietThreadShells).mockReturnValue([
        pinnedThread,
        generalThread,
        unpinnedLead,
        alphaThread,
        zetaThread,
        ...(withSnoozed ? [snoozedThread] : []),
        settledThread,
      ]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeRef });

      using _inactivePms = withExpandedInactivePms();
      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );

      const list = screen.container.querySelector("ul")!;
      const folders = [
        ...list.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
      ];
      expect(folders.map((folder) => folder.textContent)).toEqual([
        expect.stringContaining("General"),
        expect.stringContaining("Alpha"),
        expect.stringContaining("Zeta"),
      ]);

      const threadsHeadings = [...list.children].filter((child) => child.textContent === "Threads");
      expect(threadsHeadings).toHaveLength(1);

      // No bottom-dock spacer; only the first bottom shelf carries mt-auto.
      expect(list.querySelectorAll(":scope > li[aria-hidden]")).toHaveLength(1);
      const mtAutoItems = [...list.querySelectorAll<HTMLElement>(":scope > li.mt-auto")];
      expect(mtAutoItems).toHaveLength(1);
      const snoozedHeader = list.querySelector<HTMLElement>(
        '[data-testid="sidebar-snoozed-header"]',
      );
      const settledHeader = list.querySelector<HTMLElement>(
        '[data-testid="sidebar-settled-header"]',
      )!;
      if (withSnoozed) {
        expect(mtAutoItems[0]).toBe(snoozedHeader);
        expect(settledHeader.classList.contains("mt-auto")).toBe(false);
      } else {
        expect(snoozedHeader).toBeNull();
        expect(mtAutoItems[0]).toBe(settledHeader);
      }

      expect(screen.getByText("PMs", { exact: true }).query()).toBeNull();
      const orderedNodes: Element[] = [
        screen.getByText("Repo", { exact: true }).element(),
        screen.getByText("Transitioning", { exact: true }).element(),
        screen.getByText(pinnedThread.title, { exact: true }).element(),
        threadsHeadings[0]!,
        folders[0]!,
        screen.getByText(generalThread.title, { exact: true }).element(),
        folders[1]!,
        screen.getByText(alphaThread.title, { exact: true }).element(),
        folders[2]!,
        screen.getByText(zetaThread.title, { exact: true }).element(),
        ...(snoozedHeader ? [snoozedHeader] : []),
        settledHeader,
      ];
      for (let index = 0; index < orderedNodes.length - 1; index += 1) {
        expect(
          orderedNodes[index]!.compareDocumentPosition(orderedNodes[index + 1]!),
          `expected node ${index} before node ${index + 1}`,
        ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      }

      // Navigable thread order matches visual order: Transitioning -> General -> Alpha.
      await screen.getByText(alphaThread.title, { exact: true }).click({ modifiers: ["Shift"] });
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        scopedThreadKey(scopeThreadRef(generalThread.environmentId, generalThread.id)),
        scopedThreadKey(scopeThreadRef(alphaThread.environmentId, alphaThread.id)),
      ]);
    },
  );
});

describe("PM sidebar hub", () => {
  it("pages one PM list while preserving nesting and both retention modes", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const nowIso = "2026-11-30T19:00:00.000Z";
    const nowMin = "2026-11-30T19:00";
    vi.mocked(useNowMinute).mockReturnValue(nowMin);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    using _timers = fakeTimers({ now: new Date(nowIso) });

    const active = { ...project("g3-hub"), title: "T3 Code fork" };
    const pm = {
      ...threadShell(active.id, 400),
      title: "G3 PM",
      pinnedAt: "2026-11-30T18:00:00.000Z",
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerName: "Claude",
        lastError: null,
        updatedAt: nowIso,
      },
    };
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: nowIso,
    };
    const l1 = {
      ...threadShell(active.id, 401),
      title: "Fix #58: client-attested option",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:56:00.000Z",
    };
    const l2 = {
      ...threadShell(active.id, 402),
      title: "Run vp test: upload suite",
      delegatedFrom: { environmentId: l1.environmentId, threadId: l1.id, title: l1.title },
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:57:00.000Z",
    };
    const l3 = {
      ...threadShell(active.id, 403),
      title: "Bisect flaky upload test",
      delegatedFrom: { environmentId: l2.environmentId, threadId: l2.id, title: l2.title },
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:58:00.000Z",
    };
    const l4 = {
      ...threadShell(active.id, 404),
      title: "Repro on Android emulator",
      delegatedFrom: { environmentId: l3.environmentId, threadId: l3.id, title: l3.title },
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:59:00.000Z",
    };
    const awaitingSettleWorker = {
      ...threadShell(active.id, 405),
      title: "Rebase rehearsal #57",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      updatedAt: "2026-11-30T18:15:00.000Z",
      latestRun: {
        runId: threadShell(active.id, 405).latestRun?.runId ?? ("run-405" as never),
        status: "completed" as const,
        requestedAt: "2026-11-30T18:10:00.000Z",
        startedAt: "2026-11-30T18:10:00.000Z",
        completedAt: "2026-11-30T18:15:00.000Z",
        assistantMessageId: null,
      },
    };
    const settledWorker = {
      ...threadShell(active.id, 406),
      title: "Already settled worker",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T18:59:00.000Z",
    };
    const recentInProcessBase = threadShell(active.id, 407);
    const recentInProcessLineage = {
      rootThreadId: pm.id,
      parentThreadId: pm.id,
      relationshipToParent: "subagent" as const,
    };
    const recentInProcess = {
      ...recentInProcessBase,
      title: "Explore: find LeadIcon usages",
      createdBy: "agent" as const,
      lineage: recentInProcessLineage,
      runtime: null,
      updatedAt: "2026-11-30T18:57:00.000Z",
      latestRun: {
        runId: "run-407" as never,
        status: "completed" as const,
        requestedAt: "2026-11-30T18:56:00.000Z",
        startedAt: "2026-11-30T18:56:00.000Z",
        completedAt: "2026-11-30T18:57:00.000Z",
        assistantMessageId: null,
      },
      source: {
        ...recentInProcessBase.source,
        lineage: recentInProcessLineage,
        creationSource: "provider" as const,
      },
    };
    const expiredInProcessBase = threadShell(active.id, 408);
    const expiredInProcessLineage = {
      rootThreadId: pm.id,
      parentThreadId: pm.id,
      relationshipToParent: "subagent" as const,
    };
    const expiredInProcess = {
      ...expiredInProcessBase,
      title: "Explore: expired 6m ago",
      createdBy: "agent" as const,
      lineage: expiredInProcessLineage,
      runtime: null,
      updatedAt: "2026-11-30T18:54:00.000Z",
      latestRun: {
        runId: "run-408" as never,
        status: "completed" as const,
        requestedAt: "2026-11-30T18:53:00.000Z",
        startedAt: "2026-11-30T18:53:00.000Z",
        completedAt: "2026-11-30T18:54:00.000Z",
        assistantMessageId: null,
      },
      source: {
        ...expiredInProcessBase.source,
        lineage: expiredInProcessLineage,
        creationSource: "provider" as const,
      },
    };
    const projectThreads = Array.from({ length: 6 }, (_, index) => ({
      ...threadShell(active.id, 410 + index),
      title: index === 1 ? "G3 schedules" : `Project chat ${index + 1}`,
      updatedAt: `2026-11-30T18:${String(50 - index * 5).padStart(2, "0")}:00.000Z`,
    }));
    const projectThreadChild = {
      ...threadShell(active.id, 420),
      title: "Gradle cache warmup",
      delegatedFrom: {
        environmentId: projectThreads[5]!.environmentId,
        threadId: projectThreads[5]!.id,
        title: projectThreads[5]!.title,
      },
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:55:00.000Z",
    };

    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, true);

    vi.mocked(useProjects).mockReturnValue([{ ...active, leadThreadId: pm.id }]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      pm,
      l1,
      l2,
      l3,
      l4,
      awaitingSettleWorker,
      settledWorker,
      recentInProcess,
      expiredInProcess,
      ...projectThreads,
      projectThreadChild,
    ]);

    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    // PM row uses LeadIcon, displays "G3" (no "PM" text) while keeping real title accessible.
    await expect.element(screen.getByRole("img", { name: "Project lead" })).toBeVisible();
    await expect.element(screen.getByText("G3", { exact: true })).toBeVisible();
    expect(screen.getByText("G3 PM", { exact: true }).query()).toBeNull();
    const pmRow = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${pmKey}"]`)!;
    expect(pmRow.getAttribute("aria-label")).toContain("G3 PM");

    // Nesting depths 1..3 step in; depth 4 stays capped at visual depth 3 with L4 chip.
    const rowOf = (t: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
      screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(t.environmentId, t.id))}"]`,
      )!;
    expect(rowOf(l1).getAttribute("data-visual-depth")).toBe("1");
    expect(rowOf(l2).getAttribute("data-visual-depth")).toBe("2");
    expect(rowOf(l3).getAttribute("data-visual-depth")).toBe("3");
    expect(rowOf(l4).getAttribute("data-visual-depth")).toBe("3");
    expect(rowOf(l4).getAttribute("data-nesting-depth")).toBe("4");
    expect(rowOf(l4).querySelector('[data-testid="subagent-depth-chip"]')?.textContent).toBe("L4");

    await expect
      .element(screen.getByText(awaitingSettleWorker.title, { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText(settledWorker.title, { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText(recentInProcess.title, { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText(expiredInProcess.title, { exact: true }))
      .not.toBeInTheDocument();

    // Top 3 rank-first rows: working l1 + newest 2 project threads (Project chat 1, G3 schedules).
    await expect.element(screen.getByText("Project chat 1", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("G3 schedules", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Project chat 5", { exact: true }))
      .not.toBeInTheDocument();

    const moreButton = screen.getByRole("button", { name: "Show 6 more", exact: true });
    await expect.element(moreButton).toBeVisible();
    await expect.element(moreButton).toHaveAccessibleDescription("1 working, 1 done");
    expect(
      (moreButton.element().getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean),
    ).toHaveLength(1);
    await userEvent.hover(moreButton);
    await expect.element(moreButton).toHaveAccessibleDescription("1 working, 1 done");
    expect(
      (moreButton.element().getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean),
    ).toHaveLength(1);
    const moreRings = screen.getByTestId("sidebar-lead-more-rings");
    await expect.element(moreRings).toBeVisible();
    expect(moreRings.element().querySelector('[data-show-more-ring="working"]')).not.toBeNull();
    expect(moreRings.element().querySelector("[data-show-more-done]")).not.toBeNull();
    await moreButton.click();
    await expect.element(screen.getByText("Project chat 5", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Project chat 6", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(projectThreadChild.title, { exact: true })).toBeVisible();

    const olderParent = rowOf(projectThreads[5]!);
    const nestedUnderProjectThread = rowOf(projectThreadChild);
    expect(nestedUnderProjectThread.getAttribute("data-sidebar-parent")).toBe(
      olderParent.getAttribute("data-sidebar-row"),
    );
    expect(nestedUnderProjectThread.getAttribute("data-visual-depth")).toBe("2");
    olderParent.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(nestedUnderProjectThread);

    // Retention: finished in-process subagent (3m ago) stays at bottom with dimmed check and provider icon; 6m-ago one drops.
    const recentRow = rowOf(recentInProcess);
    expect(recentRow.getAttribute("data-dimmed")).toBe("true");
    expect(recentRow.querySelector('[data-testid="sidebar-row-provider"]')).not.toBeNull();
    const awaitingRow = rowOf(awaitingSettleWorker);
    expect(awaitingRow.getAttribute("data-dimmed")).toBe("true");
    expect(awaitingRow.querySelector('[data-testid="subagent-to-settle-chip"]')?.textContent).toBe(
      "to settle",
    );
    await expect
      .element(screen.getByText(settledWorker.title, { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText(expiredInProcess.title, { exact: true }))
      .not.toBeInTheDocument();
  });

  it("suppresses a working project thread's own status icon when expanded with visible subagents", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    vi.mocked(useNowMinute).mockReturnValue("2026-11-30T19:00");
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    using _timers = fakeTimers({ now: new Date("2026-11-30T19:00:00.000Z") });

    const active = project("proj-pm-status");
    const pm = { ...threadShell(active.id, 430), title: "G3 PM" };
    const runningRuntime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: pm.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: "2026-11-30T18:59:00.000Z",
    };
    const parentWithSubagent = {
      ...threadShell(active.id, 431),
      title: "Project chat with child",
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:58:00.000Z",
    };
    const childSubagent = {
      ...threadShell(active.id, 432),
      title: "Child worker",
      delegatedFrom: {
        environmentId: parentWithSubagent.environmentId,
        threadId: parentWithSubagent.id,
        title: parentWithSubagent.title,
      },
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:59:00.000Z",
    };
    const standaloneProjectThread = {
      ...threadShell(active.id, 433),
      title: "Standalone working chat",
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:57:00.000Z",
    };
    const parentWithCompletedChild = {
      ...threadShell(active.id, 434),
      title: "Project chat with finished child",
      runtime: runningRuntime,
      updatedAt: "2026-11-30T18:56:00.000Z",
    };
    const completedChildBase = threadShell(active.id, 435);
    const completedChildLineage = {
      rootThreadId: parentWithCompletedChild.id,
      parentThreadId: parentWithCompletedChild.id,
      relationshipToParent: "subagent" as const,
    };
    const completedInProcessChild = {
      ...completedChildBase,
      title: "Finished in-process child",
      createdBy: "agent" as const,
      lineage: completedChildLineage,
      runtime: null,
      updatedAt: "2026-11-30T18:58:00.000Z",
      latestRun: {
        runId: "run-435" as never,
        status: "completed" as const,
        requestedAt: "2026-11-30T18:57:00.000Z",
        startedAt: "2026-11-30T18:57:00.000Z",
        completedAt: "2026-11-30T18:58:00.000Z",
        assistantMessageId: null,
      },
      source: {
        ...completedChildBase.source,
        lineage: completedChildLineage,
        creationSource: "provider" as const,
      },
    };

    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, true);

    vi.mocked(useProjects).mockReturnValue([{ ...active, leadThreadId: pm.id }]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      pm,
      parentWithSubagent,
      childSubagent,
      standaloneProjectThread,
      parentWithCompletedChild,
      completedInProcessChild,
    ]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const rowOf = (t: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
      screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(t.environmentId, t.id))}"]`,
      )!;

    await expect
      .element(screen.getByText("Project chat with child", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("Child worker", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Standalone working chat", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Project chat with finished child", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Finished in-process child", { exact: true }))
      .toBeVisible();

    expect(
      rowOf(parentWithSubagent).querySelector('[role="img"][aria-label="Working"]'),
    ).toBeNull();
    expect(rowOf(childSubagent).querySelector('[role="img"][aria-label="Working"]')).not.toBeNull();
    expect(
      rowOf(standaloneProjectThread).querySelector('[role="img"][aria-label="Working"]'),
    ).not.toBeNull();
    expect(
      rowOf(parentWithCompletedChild).querySelector('[role="img"][aria-label="Working"]'),
    ).not.toBeNull();

    // Interrupting the delegated worker leaves it awaiting settlement (idle aggregate state),
    // so the expanded working parent must still suppress its own Working icon.
    const interruptedChildSubagent = {
      ...childSubagent,
      runtime: null,
      latestRun: {
        runId: "run-432" as never,
        status: "interrupted" as const,
        requestedAt: "2026-11-30T18:58:00.000Z",
        startedAt: "2026-11-30T18:58:00.000Z",
        completedAt: "2026-11-30T18:59:30.000Z",
        assistantMessageId: null,
      },
      updatedAt: "2026-11-30T18:59:30.000Z",
    };
    vi.mocked(useQuietThreadShells).mockReturnValue([
      pm,
      parentWithSubagent,
      interruptedChildSubagent,
      standaloneProjectThread,
      parentWithCompletedChild,
      completedInProcessChild,
    ]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    expect(
      rowOf(interruptedChildSubagent).querySelector('[data-testid="subagent-to-settle-chip"]'),
    ).not.toBeNull();
    expect(
      rowOf(parentWithSubagent).querySelector('[role="img"][aria-label="Working"]'),
    ).toBeNull();
  });

  it("renders General host sub-headers with 10-chat previews and dims the offline host", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    vi.mocked(useNowMinute).mockReturnValue("2026-11-30T19:00");
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    const serverGeneral: Project = {
      ...project("general-server"),
      environmentId: serverEnv,
      title: "General",
      isScratch: true,
    };
    const macGeneral: Project = {
      ...project("general-mac"),
      environmentId: macEnv,
      title: "General",
      isScratch: true,
    };

    const serverThreads = Array.from({ length: 11 }, (_, index) => ({
      ...makeThreadFixture({
        id: ThreadId.make(`srv-chat-${String(index).padStart(2, "0")}`),
        environmentId: serverEnv,
        projectId: serverGeneral.id,
        title: `Server chat ${index + 1}`,
        updatedAt: `2026-11-30T18:${String(55 - index).padStart(2, "0")}:00.000Z`,
      }),
    }));
    const macThreads = Array.from({ length: 11 }, (_, index) => ({
      ...makeThreadFixture({
        id: ThreadId.make(`mac-chat-${String(index).padStart(2, "0")}`),
        environmentId: macEnv,
        projectId: macGeneral.id,
        title: `MacBook chat ${index + 1}`,
        updatedAt: `2026-11-30T16:${55 - index}:00.000Z`,
      }),
    }));

    const handleNewThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(serverEnv, serverGeneral.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([serverEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, macGeneral]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...serverThreads, ...macThreads]);

    using _projects = stubAppAtom(environmentProjects.projectsAtom, [serverGeneral, macGeneral]);
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [serverEnv]);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const hostHeaders = [
      ...screen.container.querySelectorAll<HTMLElement>(
        '[data-testid="sidebar-general-host-header"]',
      ),
    ];
    expect(hostHeaders).toHaveLength(2);
    expect(hostHeaders[0]?.textContent).toContain("Server");
    expect(hostHeaders[0]?.textContent).not.toContain("Online");
    expect(hostHeaders[0]?.querySelector(".bg-success")).toBeNull();
    expect(
      hostHeaders[0]?.querySelector('[data-testid="sidebar-general-host-summary"]'),
    ).toBeNull();
    expect(hostHeaders[0]?.getAttribute("data-offline")).toBeNull();
    expect(hostHeaders[1]?.textContent).toContain("MacBook");
    expect(hostHeaders[1]?.textContent).toContain("Offline · seen 2h ago");
    expect(hostHeaders[1]?.getAttribute("data-offline")).toBe("true");

    // Per-host + buttons are removed; the single General hover button starts a thread on the default host.
    await expect
      .element(screen.getByRole("button", { name: "New chat on Server" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "New chat on MacBook" }))
      .not.toBeInTheDocument();
    const generalCompose = screen.getByRole("button", { name: "New thread in General" });
    await expect.element(generalCompose).toBeEnabled();
    await generalCompose.click({ force: true });
    expect(handleNewThread).toHaveBeenCalledWith(scopeProjectRef(serverEnv, serverGeneral.id));

    await expect.element(screen.getByText("Server chat 10", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Server chat 11", { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("MacBook chat 10", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("MacBook chat 11", { exact: true }))
      .not.toBeInTheDocument();
    const macRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(macEnv, macThreads[0]!.id))}"]`,
    )!;
    expect(macRow.getAttribute("data-dimmed")).toBe("true");

    const showMoreButtons = screen.getByRole("button", { name: "Show 1 more" });
    await showMoreButtons.nth(0).click();
    await expect.element(screen.getByText("Server chat 11", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("MacBook chat 11", { exact: true }))
      .not.toBeInTheDocument();
  });

  it("keeps the General folder plain and composes on its sole active host", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    const serverGeneral: Project = {
      ...project("general-server"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      repositoryIdentity: null,
      title: "General",
    };
    const macGeneral: Project = {
      ...project("general-mac"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      repositoryIdentity: null,
      title: "General",
    };
    const haloDispatch: Project = {
      ...project("halo-dispatch"),
      environmentId: serverEnv,
      title: "Halo Dispatch",
    };
    const bitlocker: Project = {
      ...project("uit-ninja-bitlocker"),
      environmentId: serverEnv,
      title: "UIT-Ninja-Bitlocker",
    };

    const settledGeneralThread = {
      ...makeThreadFixture({
        id: ThreadId.make("general-settled-1"),
        environmentId: serverEnv,
        projectId: serverGeneral.id,
        title: "Old server note",
        updatedAt: "2026-11-30T17:00:00.000Z",
      }),
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T17:30:00.000Z",
    };
    const haloThread = makeThreadFixture({
      id: ThreadId.make("halo-active-1"),
      environmentId: serverEnv,
      projectId: haloDispatch.id,
      title: "Halo ticket",
      updatedAt: "2026-11-30T18:50:00.000Z",
    });
    const bitlockerThread = makeThreadFixture({
      id: ThreadId.make("bitlocker-active-1"),
      environmentId: serverEnv,
      projectId: bitlocker.id,
      title: "Bitlocker audit",
      updatedAt: "2026-11-30T18:40:00.000Z",
    });

    const handleNewThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(serverEnv, serverGeneral.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([serverEnv, macEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    const serverConfig = {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [serverEnv, serverConfig],
        [macEnv, serverConfig],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(useProjects).mockReturnValue([haloDispatch, serverGeneral, bitlocker, macGeneral]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      settledGeneralThread,
      haloThread,
      bitlockerThread,
    ]);

    using _projects = stubAppAtom(environmentProjects.projectsAtom, [
      haloDispatch,
      serverGeneral,
      bitlocker,
      macGeneral,
    ]);
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [
      serverEnv,
      macEnv,
    ]);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const folders = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
    ];
    expect(folders.map((folder) => folder.textContent)).toEqual([
      expect.stringContaining("General"),
      expect.stringContaining("Halo Dispatch"),
      expect.stringContaining("UIT-Ninja-Bitlocker"),
    ]);

    // No host has an active General thread yet, so no host sub-headers or per-host + buttons render.
    expect(
      screen.container.querySelectorAll('[data-testid="sidebar-general-host-header"]'),
    ).toHaveLength(0);
    await expect
      .element(screen.getByRole("button", { name: "New chat on Server" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "New chat on MacBook" }))
      .not.toBeInTheDocument();

    // The single General compose button starts a thread on the default host (Server).
    const generalCompose = screen.getByRole("button", { name: "New thread in General" });
    await expect.element(generalCompose).toBeEnabled();
    await generalCompose.click({ force: true });
    expect(handleNewThread).toHaveBeenLastCalledWith(scopeProjectRef(serverEnv, serverGeneral.id));

    // A saved multi-host expansion preference does not hide threads in single-host mode.
    useUiStateStore.setState({
      projectExpandedById: { ...projectExpandedById, [`general-host:${macEnv}`]: false },
    });
    const activeMacThread = makeThreadFixture({
      id: ThreadId.make("general-mac-active-1"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Active Mac note",
      updatedAt: "2026-11-30T19:00:00.000Z",
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(serverEnv, serverGeneral.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([
      settledGeneralThread,
      activeMacThread,
      haloThread,
      bitlockerThread,
    ]);
    await screen.rerender(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    expect(
      screen.container.querySelector('[data-testid="sidebar-general-host-header"]'),
    ).toBeNull();
    await expect.element(screen.getByTestId("sidebar-general-host-tag")).not.toBeInTheDocument();
    const generalToggle = screen.getByRole("button", { name: /^General\b/ }).element();
    expect(generalToggle.querySelector("svg.lucide-laptop")).toBeNull();
    const generalRow = screen.getByText(activeMacThread.title, { exact: true }).element();
    const projectRow = screen.getByText(bitlockerThread.title, { exact: true }).element();
    const generalTreeRow = generalRow.closest("[data-sidebar-row]")!;
    expect(generalTreeRow.getAttribute("data-nesting-depth")).toBe("1");
    expect(generalTreeRow.getAttribute("data-sidebar-parent")).toBe(
      generalToggle.getAttribute("data-sidebar-row"),
    );
    expect(generalRow.getBoundingClientRect().left).toBe(projectRow.getBoundingClientRect().left);

    await generalCompose.click({ force: true });
    expect(handleNewThread).toHaveBeenLastCalledWith(scopeProjectRef(macEnv, macGeneral.id));

    // Settling the last active General thread restores default-host compose.
    vi.mocked(useQuietThreadShells).mockReturnValue([
      settledGeneralThread,
      {
        ...activeMacThread,
        settledOverride: "settled" as const,
        settledAt: "2026-11-30T19:05:00.000Z",
      },
      haloThread,
      bitlockerThread,
    ]);
    await screen.rerender(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByTestId("sidebar-general-host-tag")).not.toBeInTheDocument();
    await generalCompose.click({ force: true });
    expect(handleNewThread).toHaveBeenLastCalledWith(scopeProjectRef(serverEnv, serverGeneral.id));
  });

  it("keeps the General title visible for a sole offline host in a narrow sidebar", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const generalProject = { ...project("general-solo"), title: "General" };
    const alphaProject = { ...project("alpha-repo"), title: "Alpha" };
    const zetaProject = { ...project("zeta-repo"), title: "Zeta" };

    const activeGeneralThread = {
      ...threadShell(generalProject.id, 470),
      title: "Offline general chat",
      updatedAt: "2026-11-30T17:00:00.000Z",
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-11-30T17:00:00.000Z",
      },
    };
    const alphaThread = { ...threadShell(alphaProject.id, 471), title: "Alpha task" };
    const zetaThread = { ...threadShell(zetaProject.id, 472), title: "Zeta task" };

    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    const hostLabel = "Server with a long environment name that does not fit in the sidebar";
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: generalProject.environmentId, label: hostLabel },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([[generalProject.environmentId, "server" as const]]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    const serverConfig = {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[generalProject.environmentId, serverConfig]]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(useProjects).mockReturnValue([alphaProject, generalProject, zetaProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeGeneralThread, alphaThread, zetaThread]);

    await using screen = await render(
      <SidebarProvider style={{ "--sidebar-width": "240px" } as CSSProperties}>
        <SidebarFrame collapsible="none">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarFrame>
      </SidebarProvider>,
    );

    const folders = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
    ];
    expect(folders.map((folder) => folder.textContent)).toEqual([
      expect.stringContaining("General"),
      expect.stringContaining("Alpha"),
      expect.stringContaining("Zeta"),
    ]);
    expect(
      screen.container.querySelector('[data-testid="sidebar-general-host-header"]'),
    ).toBeNull();
    await expect.element(screen.getByTestId("sidebar-general-host-tag")).not.toBeInTheDocument();
    const generalToggle = screen.getByRole("button", { name: /^General\b/ });
    const generalTitle = generalToggle.element().querySelector("[data-aggregate-title]")!;
    const expectTitleToFit = () => {
      expect(generalTitle.clientWidth).toBeGreaterThan(0);
      expect(generalTitle.clientWidth).toBe(generalTitle.scrollWidth);
    };
    expectTitleToFit();
    await expect
      .element(screen.getByRole("button", { name: "New thread in General" }))
      .toBeDisabled();
    const generalRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(generalProject.environmentId, activeGeneralThread.id))}"]`,
    )!;
    expect(generalRow.getAttribute("data-dimmed")).toBe("true");
    await generalToggle.click();
    await expect
      .element(
        screen
          .getByTestId("sidebar-project-folder-summary")
          .getByRole("img", { name: "1 working" }),
        { timeout: 2_000 },
      )
      .toBeVisible();
    expectTitleToFit();
  });

  it("shows Connecting and Reconnecting on General host headers instead of Offline until disconnected", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const connectingEnv = EnvironmentId.make("env-connecting");
    const reconnectingEnv = EnvironmentId.make("env-reconnecting");
    const offlineEnv = EnvironmentId.make("env-offline");

    const connectingGeneral: Project = {
      ...project("general-connecting"),
      environmentId: connectingEnv,
      workspaceRoot: "/home/gwilliams/general",
      title: "General",
    };
    const reconnectingGeneral: Project = {
      ...project("general-reconnecting"),
      environmentId: reconnectingEnv,
      workspaceRoot: "/Users/gwilliams/general",
      title: "General",
    };
    const offlineGeneral: Project = {
      ...project("general-offline"),
      environmentId: offlineEnv,
      workspaceRoot: "/srv/general",
      title: "General",
    };
    const connectingThread = makeThreadFixture({
      id: ThreadId.make("connecting-general-thread"),
      environmentId: connectingEnv,
      projectId: connectingGeneral.id,
      title: "Connecting chat",
      updatedAt: "2026-11-30T17:10:00.000Z",
    });
    const reconnectingThread = makeThreadFixture({
      id: ThreadId.make("reconnecting-general-thread"),
      environmentId: reconnectingEnv,
      projectId: reconnectingGeneral.id,
      title: "Reconnecting chat",
      updatedAt: "2026-11-30T17:05:00.000Z",
    });
    const offlineThread = {
      ...makeThreadFixture({
        id: ThreadId.make("offline-general-thread"),
        environmentId: offlineEnv,
        projectId: offlineGeneral.id,
        title: "Offline chat",
        updatedAt: "2026-11-30T17:00:00.000Z",
      }),
    };

    const phaseAtoms = new Map<
      EnvironmentId,
      ReturnType<typeof environmentPresentations.connectionPhaseAtom>
    >([
      [connectingEnv, Atom.make("connecting")],
      [reconnectingEnv, Atom.make("reconnecting")],
      [offlineEnv, Atom.make("offline")],
    ]);
    const undefinedPhaseAtom: ReturnType<typeof environmentPresentations.connectionPhaseAtom> =
      Atom.make(undefined);
    const phaseSpy = vi
      .spyOn(environmentPresentations, "connectionPhaseAtom")
      .mockImplementation((environmentId) => phaseAtoms.get(environmentId) ?? undefinedPhaseAtom);
    stack.defer(() => phaseSpy.mockRestore());

    vi.mocked(useNowMinute).mockReturnValue("2026-11-30T19:00");
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: connectingEnv, label: "AlphaBox" },
      { environmentId: reconnectingEnv, label: "BetaBox" },
      { environmentId: offlineEnv, label: "GammaBox" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [connectingEnv, "server" as const],
        [reconnectingEnv, "server" as const],
        [offlineEnv, "server" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    vi.mocked(useProjects).mockReturnValue([
      connectingGeneral,
      reconnectingGeneral,
      offlineGeneral,
    ]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      connectingThread,
      reconnectingThread,
      offlineThread,
    ]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const headerFor = (envId: EnvironmentId) =>
      screen.container.querySelector<HTMLElement>(
        `[data-testid="sidebar-general-host-header"][data-environment-id="${envId}"]`,
      )!;

    const connectingHeader = headerFor(connectingEnv);
    expect(connectingHeader.textContent).toContain("Connecting");
    expect(connectingHeader.textContent).not.toContain("Offline");
    expect(connectingHeader.getAttribute("data-offline")).toBeNull();

    const reconnectingHeader = headerFor(reconnectingEnv);
    expect(reconnectingHeader.textContent).toContain("Reconnecting");
    expect(reconnectingHeader.textContent).not.toContain("Offline");
    expect(reconnectingHeader.getAttribute("data-offline")).toBeNull();

    const offlineHeader = headerFor(offlineEnv);
    expect(offlineHeader.textContent).toContain("Offline · seen 2h ago");
    expect(offlineHeader.getAttribute("data-offline")).toBe("true");
    const offlineTitle = offlineHeader.querySelector("[data-aggregate-title]")!;
    expect(offlineTitle.classList).toContain("font-normal");
    expect(offlineTitle.classList).toContain("text-sidebar-muted-foreground");
  });

  it("keeps exactly one General block when an archived General project has an active chat", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    const serverGeneral: Project = {
      ...project("general-server"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      title: "General",
    };
    const archivedMacGeneral: Project = {
      ...project("general-mac-archived"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      title: "General",
      archivedAt: "2026-11-29T00:00:00.000Z",
    };
    const archivedMacThread = makeThreadFixture({
      id: ThreadId.make("mac-archived-active"),
      environmentId: macEnv,
      projectId: archivedMacGeneral.id,
      title: "Archived mac active chat",
      updatedAt: "2026-11-30T18:00:00.000Z",
    });

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([serverEnv, macEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, archivedMacGeneral]);
    vi.mocked(useQuietThreadShells).mockReturnValue([archivedMacThread]);

    using _projects = stubAppAtom(environmentProjects.projectsAtom, [
      serverGeneral,
      archivedMacGeneral,
    ]);
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [
      serverEnv,
      macEnv,
    ]);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const folders = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
    ];
    expect(folders).toHaveLength(1);
    expect(folders[0]?.textContent).toContain("General");

    expect(
      screen.container.querySelector('[data-testid="sidebar-general-host-header"]'),
    ).toBeNull();
    await expect.element(screen.getByTestId("sidebar-general-host-tag")).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Archived mac active chat", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "New thread in General" }))
      .toBeEnabled();
    await expect
      .element(screen.getByRole("button", { name: "New chat on Server" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "New chat on MacBook" }))
      .not.toBeInTheDocument();
  });

  it("unpins only pinned General projects and pins all active General projects without touching other projects", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    const serverGeneral: Project = {
      ...project("general-server"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      title: "General",
      pinnedAt: "2026-11-30T10:00:00.000Z",
    };
    const macGeneral: Project = {
      ...project("general-mac"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      title: "General",
    };
    const otherProject: Project = {
      ...project("other-repo"),
      environmentId: serverEnv,
      title: "Other",
    };

    const serverConfig = {
      environment: { capabilities: { projectOrganization: true } },
    } as unknown as EnvironmentServerConfig;
    const show = vi.fn().mockResolvedValue("unpin");
    const updateProject = vi.fn().mockResolvedValue({ _tag: "Success" });
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    stack.defer(() => vi.mocked(readLocalApi).mockRestore());
    vi.mocked(useOrchestrationCommand).mockReturnValue(updateProject as never);
    stack.defer(() => vi.mocked(useOrchestrationCommand).mockRestore());
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    stack.defer(() => vi.mocked(readEnvironmentScope).mockRestore());
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set([serverEnv, macEnv]));
    stack.defer(() => vi.mocked(useEnvironmentsWithScope).mockRestore());
    vi.mocked(readEnvironment).mockImplementation(
      (environmentId) =>
        ({
          connection: { phase: "connected" },
          serverConfig,
          environmentId,
        }) as never,
    );
    stack.defer(() => vi.mocked(readEnvironment).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([serverEnv, macEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [serverEnv, serverConfig],
        [macEnv, serverConfig],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, macGeneral, otherProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const generalToggle = screen.getByRole("button", { name: /^General/ }).element();
    generalToggle.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    );
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledTimes(1));
    expect(updateProject).toHaveBeenCalledWith({
      environmentId: serverEnv,
      input: { projectId: serverGeneral.id, pinned: false },
    });

    updateProject.mockClear();
    show.mockResolvedValueOnce("pin");
    vi.mocked(useProjects).mockReturnValue([
      { ...serverGeneral, pinnedAt: null },
      macGeneral,
      otherProject,
    ]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    screen
      .getByRole("button", { name: /^General/ })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10,
        }),
      );
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledTimes(2));
    expect(updateProject).toHaveBeenNthCalledWith(1, {
      environmentId: serverEnv,
      input: { projectId: serverGeneral.id, pinned: true },
    });
    expect(updateProject).toHaveBeenNthCalledWith(2, {
      environmentId: macEnv,
      input: { projectId: macGeneral.id, pinned: true },
    });
  });

  it("offers Unpin and clears the pin when only an archived member holds the pin on a merged General block", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    const serverGeneral: Project = {
      ...project("general-server-scratch"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      title: "General",
      isScratch: true,
    };
    const archivedMacGeneral: Project = {
      ...project("general-mac-archived-pinned"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      title: "General",
      isScratch: true,
      archivedAt: "2026-11-29T00:00:00.000Z",
      pinnedAt: "2026-11-28T00:00:00.000Z",
    };

    const serverConfig = {
      environment: { capabilities: { projectOrganization: true } },
    } as unknown as EnvironmentServerConfig;
    const show = vi.fn().mockResolvedValueOnce("unpin").mockResolvedValueOnce("pin");
    const updateProject = vi.fn().mockResolvedValue({ _tag: "Success" });
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    stack.defer(() => vi.mocked(readLocalApi).mockRestore());
    vi.mocked(useOrchestrationCommand).mockReturnValue(updateProject as never);
    stack.defer(() => vi.mocked(useOrchestrationCommand).mockRestore());
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    stack.defer(() => vi.mocked(readEnvironmentScope).mockRestore());
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set([serverEnv, macEnv]));
    stack.defer(() => vi.mocked(useEnvironmentsWithScope).mockRestore());
    vi.mocked(readEnvironment).mockImplementation(
      (environmentId) =>
        ({
          connection: { phase: "connected" },
          serverConfig,
          environmentId,
        }) as never,
    );
    stack.defer(() => vi.mocked(readEnvironment).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([serverEnv, macEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [serverEnv, serverConfig],
        [macEnv, serverConfig],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(useProjectOrganizationEnvironmentIds).mockReturnValue(new Set([serverEnv, macEnv]));
    stack.defer(() => vi.mocked(useProjectOrganizationEnvironmentIds).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, archivedMacGeneral]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const generalToggle = screen.getByRole("button", { name: /^General/ }).element();
    generalToggle.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    );
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "unpin" })]),
    );
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledTimes(1));
    expect(updateProject).toHaveBeenCalledWith({
      environmentId: macEnv,
      input: { projectId: archivedMacGeneral.id, pinned: false },
    });

    updateProject.mockClear();
    vi.mocked(useProjects).mockReturnValue([
      serverGeneral,
      { ...archivedMacGeneral, pinnedAt: null },
    ]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    screen
      .getByRole("button", { name: /^General/ })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10,
        }),
      );
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "pin" })]),
    );
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledTimes(1));
    expect(updateProject).toHaveBeenCalledWith({
      environmentId: serverEnv,
      input: { projectId: serverGeneral.id, pinned: true },
    });
  });

  it("disables the General folder compose button when every General host is offline and enables it when a host is online", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    const serverGeneral: Project = {
      ...project("general-server-offline"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      title: "General",
    };
    const macGeneral: Project = {
      ...project("general-mac-offline"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      title: "General",
    };

    const handleNewThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(serverEnv, serverGeneral.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    stack.defer(() => vi.mocked(useHandleNewThread).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, macGeneral]);
    vi.mocked(useQuietThreadShells).mockReturnValue(
      [serverGeneral, macGeneral].map((project) =>
        makeThreadFixture({
          id: ThreadId.make(`offline-${project.id}`),
          environmentId: project.environmentId,
          projectId: project.id,
        }),
      ),
    );

    using _projects = stubAppAtom(environmentProjects.projectsAtom, [serverGeneral, macGeneral]);
    using connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, []);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const folderCompose = screen.getByRole("button", { name: "New thread in General" });
    await expect.element(folderCompose).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Server is offline" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "MacBook is offline" })).toBeDisabled();
    expect(handleNewThread).not.toHaveBeenCalled();

    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([macEnv]);
    await act(() => connected.set([macEnv]));
    await screen.rerender(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    await expect.element(folderCompose).toBeEnabled();
    await folderCompose.click({ force: true });
    expect(handleNewThread).toHaveBeenCalledWith(scopeProjectRef(macEnv, macGeneral.id));
  });

  it("renders the General folder header on one line with the same leading chevron as project folders", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    const serverGeneral: Project = {
      ...project("general-server-header"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      repositoryIdentity: null,
      title: "General",
    };
    const macGeneral: Project = {
      ...project("general-mac-header"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      repositoryIdentity: null,
      title: "General",
    };
    const websiteProject: Project = {
      ...project("website-header"),
      environmentId: serverEnv,
      title: "Website",
    };
    const generalThreads = [
      makeThreadFixture({
        id: ThreadId.make("general-server-chat-1"),
        environmentId: serverEnv,
        projectId: serverGeneral.id,
        title: "Server scratchpad",
        updatedAt: "2026-11-30T18:55:00.000Z",
      }),
      makeThreadFixture({
        id: ThreadId.make("general-mac-chat-1"),
        environmentId: macEnv,
        projectId: macGeneral.id,
        title: "Mac scratchpad",
        updatedAt: "2026-11-30T18:45:00.000Z",
      }),
      makeThreadFixture({
        id: ThreadId.make("general-server-chat-2"),
        environmentId: serverEnv,
        projectId: serverGeneral.id,
        title: "Quick notes",
        updatedAt: "2026-11-30T18:35:00.000Z",
      }),
    ];
    const websiteThreads = [
      makeThreadFixture({
        id: ThreadId.make("website-chat-1"),
        environmentId: serverEnv,
        projectId: websiteProject.id,
        title: "Homepage hero",
        updatedAt: "2026-11-30T18:50:00.000Z",
      }),
      makeThreadFixture({
        id: ThreadId.make("website-chat-2"),
        environmentId: serverEnv,
        projectId: websiteProject.id,
        title: "Pricing copy",
        updatedAt: "2026-11-30T18:40:00.000Z",
      }),
    ];

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([serverEnv, macEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, macGeneral, websiteProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...generalThreads, ...websiteThreads]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const folders = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
    ];
    expect(folders).toHaveLength(2);

    const generalFolder = folders[0]!;
    const generalToggle = generalFolder.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(generalToggle.querySelector("[data-aggregate-title]")?.textContent).toBe("General");
    expect(generalFolder.textContent).not.toMatch(/\bthreads?\b/i);
    expect(
      generalToggle.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toContain("3");
    expect(
      generalToggle.querySelector('[data-testid="sidebar-project-folder-rule"]'),
    ).not.toBeNull();

    const chevronIcon = generalToggle.querySelector("svg.lucide-chevron-down");
    expect(chevronIcon).not.toBeNull();
    expect(generalToggle.querySelector("svg.lucide-folder")).toBeNull();
    expect(generalToggle.firstElementChild).toBe(chevronIcon);

    await screen.getByRole("button", { name: /^General\b/ }).click();
    expect(generalToggle.getAttribute("aria-expanded")).toBe("false");
    expect(generalFolder.textContent).not.toMatch(/\bthreads?\b/i);
    expect(
      generalToggle.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toContain("3");
    expect(generalToggle.querySelector("svg.lucide-folder")).toBeNull();
    expect(generalToggle.querySelector('[role="img"][aria-label="Server"]')).toBeNull();
    expect(generalToggle.querySelector('[role="img"][aria-label="MacBook"]')).not.toBeNull();

    const websiteFolder = folders[1]!;
    const websiteToggle = websiteFolder.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(websiteToggle.querySelector("[data-aggregate-title]")?.textContent).toBe("Website");
    expect(
      websiteToggle.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toContain("2");
    expect(websiteToggle.querySelector('[role="img"][aria-label="Server"]')).toBeNull();
    expect(websiteFolder.querySelector("svg.lucide-folder")).toBeNull();

    // When MacBook is local and default, collapsed General and remote server folders show Server and hide MacBook.
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      defaultEnvironmentId: macEnv,
    });
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(macEnv);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const macLocalFolders = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
    ];
    const macLocalGeneralToggle =
      macLocalFolders[0]!.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    if (macLocalGeneralToggle.getAttribute("aria-expanded") !== "false") {
      await screen.getByRole("button", { name: /^General/ }).click();
    }
    expect(macLocalGeneralToggle.getAttribute("aria-expanded")).toBe("false");
    expect(macLocalGeneralToggle.querySelector('[role="img"][aria-label="MacBook"]')).toBeNull();
    expect(macLocalGeneralToggle.querySelector('[role="img"][aria-label="Server"]')).not.toBeNull();
    const macLocalWebsiteToggle =
      macLocalFolders[1]!.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(macLocalWebsiteToggle.querySelector('[role="img"][aria-label="Server"]')).not.toBeNull();

    // Even when the remote server is configured as default, it still shows while local MacBook stays hidden.
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      defaultEnvironmentId: serverEnv,
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const remoteDefaultGeneralToggle = screen.container
      .querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]')[0]!
      .querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(remoteDefaultGeneralToggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      remoteDefaultGeneralToggle.querySelector('[role="img"][aria-label="MacBook"]'),
    ).toBeNull();
    expect(
      remoteDefaultGeneralToggle.querySelector('[role="img"][aria-label="Server"]'),
    ).not.toBeNull();
  });

  it("does not jump to the Settled shelf on ArrowLeft from an unpinned settled PM lead under Threads", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const pmProject = { ...project("settled-pm-repo"), title: "Settled Repo" };
    const settledLead = {
      ...threadShell(pmProject.id, 450),
      title: "Settled Repo PM",
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T17:00:00.000Z",
    };
    const otherSettled = {
      ...threadShell(project("other-repo").id, 451),
      title: "Other settled chat",
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T16:00:00.000Z",
    };

    vi.mocked(useProjects).mockReturnValue([
      { ...pmProject, leadThreadId: settledLead.id },
      project("other-repo"),
    ]);
    vi.mocked(useQuietThreadShells).mockReturnValue([settledLead, otherSettled]);

    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const leadKey = scopedThreadKey(scopeThreadRef(settledLead.environmentId, settledLead.id));
    const leadRowEl = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${leadKey}"]`,
    )!;
    expect(leadRowEl).not.toBeNull();
    expect(leadRowEl.getAttribute("data-sidebar-parent")).toBeNull();

    leadRowEl.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(leadRowEl);
    expect(document.activeElement?.getAttribute("data-sidebar-row")).not.toBe("shelf:settled");
  });

  it("orders Desk, PMs, pinned threads and pinned folders without calling pin APIs", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.setState({ projectExpandedById });
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const pmProject = { ...project("new-pm-repo"), title: "New PM Repo" };
    const deskProject = {
      ...project("desk-repo"),
      title: "Dispatch",
      workspaceRoot: "/work/uit-desk",
    };
    const generalProject = { ...project("general-only"), title: "General" };
    const pinnedProject = {
      ...project("pinned-folder"),
      title: "Pinned folder",
      pinnedAt: "2026-11-30T18:00:00.000Z",
    };
    const unpinnedPm = { ...threadShell(pmProject.id, 460), title: "Router PM" };
    const desk = {
      ...threadShell(deskProject.id, 462),
      title: "Rotated dispatch thread",
      unsettledSubagentOutcomes: { done: 1, failed: 0 },
      pinnedAt: "2026-11-30T18:00:00.000Z",
      pinOrderKey: "z",
    };
    const deskKey = scopedThreadKey(scopeThreadRef(desk.environmentId, desk.id));
    useUiStateStore.setState({
      projectExpandedById: { ...projectExpandedById, [`lead:${deskKey}`]: true },
    });
    const deskWorker = {
      ...threadShell(deskProject.id, 464),
      title: "Desk lookup",
      delegatedFrom: { environmentId: desk.environmentId, threadId: desk.id, title: desk.title },
    };
    const pinnedThread = {
      ...threadShell(generalProject.id, 463),
      title: "Pinned chat",
      pinnedAt: "2026-11-30T18:00:00.000Z",
      pinOrderKey: "a",
    };
    const generalThread = { ...threadShell(generalProject.id, 461), title: "Quick question" };
    const provider = decodeDeskProvider({
      instanceId: desk.modelSelection.instanceId,
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-30T18:00:00.000Z",
      models: [],
    });
    const entries = deriveProviderInstanceEntries([provider]);
    vi.mocked(deriveProviderEntriesByEnvironment).mockReturnValue(
      new Map([[desk.environmentId, new Map(entries.map((entry) => [entry.instanceId, entry]))]]),
    );
    stack.defer(() => vi.mocked(deriveProviderEntriesByEnvironment).mockRestore());

    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    stack.defer(() => vi.mocked(readLocalApi).mockRestore());
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          desk.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    stack.defer(() => vi.mocked(readEnvironmentScope).mockRestore());

    const runCommand = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useOrchestrationCommand).mockReturnValue(runCommand as never);
    stack.defer(() => vi.mocked(useOrchestrationCommand).mockRestore());
    vi.mocked(useProjects).mockReturnValue([
      { ...pmProject, leadThreadId: unpinnedPm.id },
      { ...deskProject, leadThreadId: desk.id },
      generalProject,
      pinnedProject,
    ]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      pinnedThread,
      unpinnedPm,
      generalThread,
      desk,
      deskWorker,
    ]);

    const registry = AtomRegistry.make();
    stack.defer(() => registry.dispose());
    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    const labels = [
      "Desk",
      "Router",
      "Transitioning",
      "Pinned chat",
      "Pinned folder",
      "Threads",
      "General",
    ];
    const elements = labels.map((label) =>
      label === "General"
        ? screen.getByRole("button", { name: /^General\b/ }).element()
        : screen.getByText(label, { exact: true }).element(),
    );
    for (const [index, element] of elements.slice(1).entries()) {
      expect(elements[index]!.compareDocumentPosition(element)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }
    const deskRow = elements[0]!.closest("[data-sidebar-row]")!;
    const marker = deskRow.querySelector('[role="img"][aria-label="Desk · Codex"]')!;
    expect(marker).not.toBeNull();
    expect(deskRow.firstElementChild).toBe(marker);
    expect(screen.container.querySelector(`[data-sidebar-parent="${deskKey}"]`)).toBeNull();
    expect(screen.getByText(deskWorker.title, { exact: true }).query()).toBeNull();
    expect(deskRow.querySelector('[data-testid="sidebar-lead-summary"]')).toBeNull();
    (deskRow as HTMLElement).focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(useUiStateStore.getState().projectExpandedById[`lead:${deskKey}`]).toBe(true);
    const pmRow = elements[1]!.closest("[data-sidebar-row]")!;
    expect(pmRow.firstElementChild).toHaveAttribute("aria-hidden", "true");
    expect(pmRow.firstElementChild).toHaveClass("size-7");
    expect(screen.getByRole("button", { name: "Toggle project lead group" }).query()).toBeNull();
    expect(marker.querySelector("svg.lucide-desk")).not.toBeNull();
    expect(marker.querySelector('[data-testid="sidebar-lead-provider-badge"] svg')).not.toBeNull();
    expect(deskRow.querySelector(".lucide-server")).toBeNull();
    expect(
      deskRow.querySelector(
        'button[aria-label="Snooze thread"], button[aria-label="Settle thread"]',
      ),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-testid="sidebar-project-folder"]')?.textContent,
    ).not.toContain("Dispatch");
    for (const row of [deskRow, pmRow]) {
      await act(() => {
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      expect(show).toHaveBeenLastCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: "settle" }),
          expect.objectContaining({ id: "snooze" }),
        ]),
        expect.anything(),
        expect.anything(),
        { minWidth: 176 },
      );
    }
    expect(elements[3]!.closest("[data-sidebar-row]")).toHaveAttribute(
      "data-testid",
      "sidebar-row-slim",
    );
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    for (const [index, thread] of [desk, unpinnedPm, pinnedThread].entries()) {
      await userEvent.keyboard(`{${modifier}>}${index + 1}{/${modifier}}`);
      expect(navigate).toHaveBeenLastCalledWith(
        expect.objectContaining({ params: expect.objectContaining({ threadId: thread.id }) }),
      );
    }
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("holds a dragged PM group and its shortcut until the pin order lands, and rolls back a rejected move", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.setState({ projectExpandedById });
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const deskProject = { ...project("reorder-desk"), workspaceRoot: "/work/uit-desk" };
    const firstProject = project("reorder-alpha");
    const secondProject = project("reorder-beta");
    const plainProject = project("reorder-plain");
    const pinnedAt = "2026-11-30T18:00:00.000Z";
    const desk = { ...threadShell(deskProject.id, 470), pinnedAt, pinOrderKey: "z" };
    const first = {
      ...threadShell(firstProject.id, 471),
      pinnedAt,
      pinOrderKey: "b",
      hasPendingApprovals: true,
    };
    const second = {
      ...threadShell(secondProject.id, 472),
      pinnedAt,
      pinOrderKey: "d",
      lastVisitedAt: "2026-11-30T17:00:00.000Z",
      latestRun: {
        runId: RunId.make("reorder-unread"),
        status: "completed" as const,
        requestedAt: pinnedAt,
        startedAt: pinnedAt,
        completedAt: pinnedAt,
        assistantMessageId: null,
      },
      snoozedAt: pinnedAt,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    };
    const worker = {
      ...threadShell(secondProject.id, 473),
      delegatedFrom: {
        environmentId: second.environmentId,
        threadId: second.id,
        title: second.title,
      },
    };
    const plain = { ...threadShell(plainProject.id, 474), pinnedAt, pinOrderKey: "f" };
    const keyOf = (thread: EnvironmentThreadShell) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const fixtureProjects = [
      { ...deskProject, leadThreadId: desk.id },
      { ...firstProject, leadThreadId: first.id },
      { ...secondProject, leadThreadId: second.id },
      plainProject,
    ];
    const active = threadShell(plainProject.id, 475);
    const settled = {
      ...threadShell(plainProject.id, 476),
      settledOverride: "settled" as const,
      settledAt: pinnedAt,
    };
    const original = [desk, first, second, worker, plain, active, settled];
    vi.mocked(useProjects).mockReturnValue(fixtureProjects);
    vi.mocked(useQuietThreadShells).mockReturnValue(original);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([desk.environmentId]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [desk.environmentId, { environment: { capabilities: {} } } as EnvironmentServerConfig],
      ]),
    );
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useProjects).mockRestore();
      vi.mocked(useQuietThreadShells).mockRestore();
      vi.mocked(useConnectedEnvironmentIds).mockRestore();
      vi.mocked(useServerConfigs).mockRestore();
      vi.mocked(readEnvironmentScope).mockRestore();
      vi.mocked(useEnvironmentScope).mockRestore();
      vi.mocked(readEnvironmentServerConfigLoaded).mockRestore();
      vi.mocked(useOrchestrationCommand).mockRestore();
    });

    const accepted = Promise.withResolvers<ReturnType<typeof AsyncResult.success<void>>>();
    const reorder = vi
      .fn()
      .mockReturnValueOnce(accepted.promise)
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Order rejected"))));
    const otherCommand = vi.fn();
    vi.mocked(useOrchestrationCommand).mockImplementation((command) =>
      command === threadEnvironment.reorderPin ? reorder : otherCommand,
    );
    useUiStateStore.getState().setProjectExpanded(`lead:${keyOf(second)}`, true);
    const content = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(content());
    const row = (thread: EnvironmentThreadShell) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keyOf(thread)}"]`)!;
    const order = () =>
      [...screen.container.querySelectorAll<HTMLElement>("[data-sidebar-pm-group]")].map(
        (group) => group.dataset.sidebarPmGroup,
      );
    const drag = async (source: HTMLElement, target: HTMLElement) => {
      const from = source.getBoundingClientRect();
      const to = target.getBoundingClientRect();
      const x = from.left + from.width / 2;
      const y = from.top + from.height / 2;
      const destinationY = to.top + to.height / 2;
      const pointer = (type: string, clientY: number) =>
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: "mouse",
          clientX: x,
          clientY,
          buttons: type === "pointerup" ? 0 : 1,
        });
      await act(() => source.dispatchEvent(pointer("pointerdown", y)));
      await act(() =>
        document.dispatchEvent(pointer("pointermove", y + Math.sign(destinationY - y) * 7)),
      );
      await act(() => document.dispatchEvent(pointer("pointermove", destinationY)));
      await act(() => document.dispatchEvent(pointer("pointerup", destinationY)));
    };
    expect(order()).toEqual([desk, first, second].map(keyOf));
    await drag(row(desk), row(first));
    await drag(row(first), row(desk));
    await drag(row(second), row(plain));
    await drag(row(second), screen.getByText("Threads", { exact: true }).element() as HTMLElement);
    await drag(
      row(second),
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]')!,
    );
    await drag(row(plain), row(first));
    expect(reorder).not.toHaveBeenCalled();
    expect(otherCommand).not.toHaveBeenCalled();

    await drag(row(second), row(first));
    expect(reorder).toHaveBeenCalledExactlyOnceWith({
      environmentId: second.environmentId,
      input: { threadId: second.id, orderKey: expect.any(String) },
    });
    const orderKey = reorder.mock.calls[0]![0].input.orderKey as string;
    expect(orderKey < first.pinOrderKey).toBe(true);
    expect(order()).toEqual([desk, second, first].map(keyOf));
    expect(row(worker).closest("[data-sidebar-pm-group]")).toBe(
      row(second).closest("[data-sidebar-pm-group]"),
    );
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modifier}>}2{/${modifier}}`);
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: second.id }) }),
    );

    const settingsSave = Promise.withResolvers<void>();
    using persistSettings = vi
      .spyOn(ensureLocalApi().persistence, "setClientSettings")
      .mockReturnValue(settingsSave.promise);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      desk,
      first,
      { ...second, pinOrderKey: orderKey },
      worker,
      plain,
      active,
      settled,
    ]);
    await screen.rerender(content());
    await act(() => accepted.resolve(AsyncResult.success(undefined)));
    expect(persistSettings).toHaveBeenCalledOnce();
    expect(getClientSettings().sidebarPmSortOrder).toBe("newest");
    expect(order()).toEqual([desk, second, first].map(keyOf));
    await act(() => settingsSave.resolve());
    await expect.element(screen.getByRole("button", { name: "Sort PMs · Manual" })).toBeVisible();
    expect(getClientSettings().sidebarPmKeepInactiveAtBottom).toBe(false);
    expect(order()).toEqual([desk, second, first].map(keyOf));

    await drag(row(first), row(second));
    expect(reorder).toHaveBeenCalledTimes(2);
    expect(order()).toEqual([desk, second, first].map(keyOf));
  });

  function setupRealThreadFamilyHarness(input: {
    readonly environmentId: EnvironmentId;
    readonly shellThreads: readonly EnvironmentThreadShell[];
    readonly allThreads: readonly EnvironmentThreadShell[];
    readonly olderSettled?: OrchestrationV2ShellSnapshot["olderSettled"];
    readonly onGetThreadFamily: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadFamily, OrchestrationV2GetShellSnapshotError>;
  }) {
    const client = {
      [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (args: { readonly threadId: ThreadId }) =>
        input.onGetThreadFamily(args.threadId),
    } as unknown as WsRpcProtocolClient;
    const session = {
      client,
      initialConfig: Effect.succeed({ shellThreadFamilies: true } as never),
      ready: Effect.void,
      probe: Effect.void,
      closed: Effect.never,
    } as unknown as RpcSession;
    const runtime = Atom.runtime(
      Layer.effect(
        EnvironmentRegistry.EnvironmentRegistry,
        Effect.gen(function* () {
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: new PrimaryConnectionTarget({
              environmentId: input.environmentId,
              label: "Local",
              httpBaseUrl: "https://local.example.test",
              wsBaseUrl: "wss://local.example.test",
            }),
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              network: "online",
              phase: "connected",
              attempt: 1,
              generation: 1,
            }),
            session: yield* SubscriptionRef.make(Option.some(session)),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
            _environmentId,
            effect,
          ) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
            _environmentId,
            stream,
          ) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          return EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            followStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        }),
      ),
    );
    const makeShellState = (
      generation: number,
      threads: readonly EnvironmentThreadShell[],
      olderSettled = input.olderSettled,
    ): EnvironmentShellState => ({
      ...EMPTY_SHELL_STATE,
      status: "live",
      generation,
      snapshot: Option.some({
        schemaVersion: 1,
        snapshotSequence: olderSettled?.asOfSequence ?? 3,
        projects: [],
        threads: threads.map((t) => t.source),
        archivedThreads: [],
        ...(olderSettled ? { olderSettled } : {}),
      } as OrchestrationV2ShellSnapshot),
    });
    const shellStateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
      AsyncResult.success(makeShellState(1, input.shellThreads)),
    );
    const rawSnapshotAtom = Atom.make((get): OrchestrationV2ShellSnapshot | null =>
      Option.match(AsyncResult.value(get(shellStateAtom)), {
        onNone: () => null,
        onSome: (state) => Option.getOrNull(state.snapshot),
      }),
    );
    const families = createThreadFamilyAtoms(runtime, () => shellStateAtom);
    const shellsById = new Map(input.allThreads.map((t) => [t.id, t] as const));
    const mergedShellsAtom = Atom.make((get): readonly EnvironmentThreadShell[] => {
      const merged = get(families.snapshotAtom(input.environmentId));
      return (merged?.threads ?? []).flatMap((raw) => {
        const shell = shellsById.get(raw.id);
        if (!shell) return [];
        if (raw.unsettledSubagentOutcomes === shell.unsettledSubagentOutcomes) {
          return [shell];
        }
        const { unsettledSubagentOutcomes: _previous, ...rest } = shell;
        return [
          {
            ...rest,
            ...(raw.unsettledSubagentOutcomes === undefined
              ? {}
              : { unsettledSubagentOutcomes: raw.unsettledSubagentOutcomes }),
            source: raw,
          },
        ];
      });
    });
    return { families, shellStateAtom, rawSnapshotAtom, mergedShellsAtom, makeShellState };
  }

  it("recovers Desk when the settled snapshot omits its lead", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const deskProject = { ...project("omitted-desk"), workspaceRoot: "/work/uit-desk" };
    const desk = makeThreadFixture({
      environmentId: deskProject.environmentId,
      projectId: deskProject.id,
      id: ThreadId.make("omitted-desk"),
      title: "Dispatch lead",
      settledOverride: "settled",
    });
    const harness = setupRealThreadFamilyHarness({
      environmentId: desk.environmentId,
      shellThreads: [],
      allThreads: [desk],
      olderSettled: { before: "2026-11-30T19:00:00.000Z", asOfSequence: 3, counts: [] },
      onGetThreadFamily: () => Effect.succeed({ snapshotSequence: 3, threads: [desk.source] }),
    });

    vi.mocked(useProjects).mockReturnValue([{ ...deskProject, leadThreadId: desk.id }]);
    stack.defer(() => vi.mocked(useProjects).mockReset());
    vi.mocked(environmentSnapshotAtom).mockReturnValue(harness.rawSnapshotAtom);
    stack.defer(() => vi.mocked(environmentSnapshotAtom).mockRestore());
    vi.mocked(useQuietThreadShells).mockImplementation(() =>
      useAtomValue(harness.mergedShellsAtom),
    );
    stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
    stack.use(
      vi
        .spyOn(threadFamilies, "mount")
        .mockImplementation((reg, envId, threadId) => harness.families.mount(reg, envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "familyAtom")
        .mockImplementation((envId, threadId) => harness.families.familyAtom(envId, threadId)),
    );

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByText("Desk", { exact: true })).toBeVisible();
  });

  it("triggers no family read while collapsed and keeps done counts visible across reconnect", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const pmProject = { ...project("collapsed-pm-no-read"), title: "Collapsed PM Repo" };
    const pm = { ...threadShell(pmProject.id, 465), title: "G3 PM" };
    const liveWorker = {
      ...threadShell(pmProject.id, 466),
      title: "Working worker",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-11-30T19:00:00.000Z",
      },
    };
    const crossHostFinishedWorker = {
      ...threadShell(pmProject.id, 467),
      title: "Cross-host finished worker",
      latestRun: {
        runId: RunId.make("linked-completion"),
        status: "completed" as const,
        requestedAt: "2026-11-30T18:58:00.000Z",
        startedAt: "2026-11-30T18:58:00.000Z",
        completedAt: "2026-11-30T19:00:00.000Z",
        assistantMessageId: null,
      },
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
      runtime: null,
    };

    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, false);

    let familyRpcCalls = 0;
    const harness = setupRealThreadFamilyHarness({
      environmentId: pm.environmentId,
      shellThreads: [pm, liveWorker, crossHostFinishedWorker],
      allThreads: [pm, liveWorker, crossHostFinishedWorker],
      onGetThreadFamily: () =>
        Effect.sync(() => {
          familyRpcCalls += 1;
          return { snapshotSequence: 3, threads: [pm.source] };
        }),
    });

    vi.mocked(useProjects).mockReturnValue([{ ...pmProject, leadThreadId: pm.id }]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          pm.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: true,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(environmentSnapshotAtom).mockReturnValue(harness.rawSnapshotAtom);
    stack.defer(() => vi.mocked(environmentSnapshotAtom).mockRestore());
    vi.mocked(useQuietThreadShells).mockImplementation(() =>
      useAtomValue(harness.mergedShellsAtom),
    );
    stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
    stack.use(
      vi
        .spyOn(threadFamilies, "mount")
        .mockImplementation((reg, envId, threadId) => harness.families.mount(reg, envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "familyAtom")
        .mockImplementation((envId, threadId) => harness.families.familyAtom(envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "refresh")
        .mockImplementation((reg, envId, threadId) =>
          harness.families.refresh(reg, envId, threadId),
        ),
    );

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "1 done" })).toBeVisible();
    expect(familyRpcCalls).toBe(0);

    // A reconnect (new shell generation) must still not trigger any family read for a collapsed PM.
    await act(() => {
      appAtomRegistry.set(
        harness.shellStateAtom,
        AsyncResult.success(harness.makeShellState(2, [pm, liveWorker, crossHostFinishedWorker])),
      );
    });
    expect(familyRpcCalls).toBe(0);
    await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "1 done" })).toBeVisible();
  });

  it("shows server worker outcomes while collapsed, avoids double-counting on expand, and hides once settled", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const pmProject = { ...project("collapsed-pm-server-count"), title: "Server Count Repo" };
    const pmBase = threadShell(pmProject.id, 468);
    const pmWithTwoDone: EnvironmentThreadShell = {
      ...pmBase,
      title: "G3 PM",
      unsettledSubagentOutcomes: { done: 2, failed: 0 },
      source: { ...pmBase.source, unsettledSubagentOutcomes: { done: 2, failed: 0 } },
    };
    const pmSettled: EnvironmentThreadShell = {
      ...pmBase,
      title: "G3 PM",
      source: { ...pmBase.source },
    };
    const childLineage = {
      rootThreadId: pmBase.id,
      parentThreadId: pmBase.id,
      relationshipToParent: "subagent" as const,
    };
    const workerABase = threadShell(pmProject.id, 469);
    const workerA: EnvironmentThreadShell = {
      ...workerABase,
      title: "Omitted done worker A",
      createdBy: "agent",
      lineage: childLineage,
      runtime: null,
      source: { ...workerABase.source, lineage: childLineage, creationSource: "mcp" },
    };
    const workerBBase = threadShell(pmProject.id, 4700);
    const workerB: EnvironmentThreadShell = {
      ...workerBBase,
      title: "Omitted done worker B",
      createdBy: "agent",
      lineage: childLineage,
      runtime: null,
      source: { ...workerBBase.source, lineage: childLineage, creationSource: "mcp" },
    };

    const pmKey = scopedThreadKey(scopeThreadRef(pmBase.environmentId, pmBase.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, false);

    let familyRpcCalls = 0;
    const harness = setupRealThreadFamilyHarness({
      environmentId: pmBase.environmentId,
      shellThreads: [pmWithTwoDone],
      allThreads: [pmWithTwoDone, workerA, workerB],
      onGetThreadFamily: () =>
        Effect.sync(() => {
          familyRpcCalls += 1;
          return {
            snapshotSequence: 3,
            threads: [pmWithTwoDone.source, workerA.source, workerB.source],
          };
        }),
    });

    vi.mocked(useProjects).mockReturnValue([{ ...pmProject, leadThreadId: pmBase.id }]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          pmBase.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: true,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(environmentSnapshotAtom).mockReturnValue(harness.rawSnapshotAtom);
    stack.defer(() => vi.mocked(environmentSnapshotAtom).mockRestore());
    vi.mocked(useQuietThreadShells).mockImplementation(() =>
      useAtomValue(harness.mergedShellsAtom),
    );
    stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
    stack.use(
      vi
        .spyOn(threadFamilies, "mount")
        .mockImplementation((reg, envId, threadId) => harness.families.mount(reg, envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "familyAtom")
        .mockImplementation((envId, threadId) => harness.families.familyAtom(envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "refresh")
        .mockImplementation((reg, envId, threadId) =>
          harness.families.refresh(reg, envId, threadId),
        ),
    );

    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByRole("img", { name: "2 done" })).toBeVisible();
    expect(familyRpcCalls).toBe(0);

    // Reconnect keeps the collapsed count visible without issuing any family read.
    await act(() => {
      appAtomRegistry.set(
        harness.shellStateAtom,
        AsyncResult.success(harness.makeShellState(2, [pmWithTwoDone])),
      );
    });
    await expect.element(screen.getByRole("img", { name: "2 done" })).toBeVisible();
    expect(familyRpcCalls).toBe(0);

    // Expanding loads both omitted workers and hides header aggregate count while expanded (#32).
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => familyRpcCalls).toBe(1);
    await expect.element(screen.getByText("Omitted done worker A", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Omitted done worker B", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "2 done" })).not.toBeInTheDocument();

    // Collapsing restores "2 done" without double-counting or issuing another read, and settling hides it.
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByRole("img", { name: "2 done" })).toBeVisible();
    expect(familyRpcCalls).toBe(1);

    await act(() => {
      appAtomRegistry.set(
        harness.shellStateAtom,
        AsyncResult.success(harness.makeShellState(3, [pmSettled])),
      );
    });
    await expect.element(screen.getByRole("img", { name: "2 done" })).not.toBeInTheDocument();
    expect(familyRpcCalls).toBe(1);
  });

  it("merges omitted workers via real threadFamilies on expand and retries on expand after a failed read", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const nowIso = "2026-11-30T19:00:00.000Z";
    vi.mocked(useNowMinute).mockReturnValue("2026-11-30T19:00");
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    using _timers = fakeTimers({ now: new Date(nowIso) });

    const pmProject = { ...project("reconnect-pm"), title: "Reconnect Repo" };
    const pmBase = threadShell(pmProject.id, 470);
    const outcomes = { done: 1, failed: 0 };
    const pm = {
      ...pmBase,
      title: "G3 PM",
      unsettledSubagentOutcomes: outcomes,
      source: { ...pmBase.source, unsettledSubagentOutcomes: outcomes },
    };
    const idleWorkerLineage = {
      rootThreadId: pm.id,
      parentThreadId: pm.id,
      relationshipToParent: "subagent" as const,
    };
    const idleWorkerBase = threadShell(pmProject.id, 471);
    const idleSameHostWorker = {
      ...idleWorkerBase,
      title: "Idle same-host worker",
      createdBy: "agent" as const,
      lineage: idleWorkerLineage,
      runtime: null,
      updatedAt: "2026-11-30T18:30:00.000Z",
      latestRun: {
        runId: "run-471" as never,
        status: "completed" as const,
        requestedAt: "2026-11-30T18:25:00.000Z",
        startedAt: "2026-11-30T18:25:00.000Z",
        completedAt: "2026-11-30T18:30:00.000Z",
        assistantMessageId: null,
      },
      source: {
        ...idleWorkerBase.source,
        lineage: idleWorkerLineage,
        creationSource: "mcp" as const,
      },
    };
    const recentInProcessBase = threadShell(pmProject.id, 472);
    const recentInProcess = {
      ...recentInProcessBase,
      title: "Explore: recent in-process",
      createdBy: "agent" as const,
      lineage: idleWorkerLineage,
      runtime: null,
      updatedAt: "2026-11-30T18:58:00.000Z",
      latestRun: {
        runId: "run-472" as never,
        status: "completed" as const,
        requestedAt: "2026-11-30T18:57:00.000Z",
        startedAt: "2026-11-30T18:57:00.000Z",
        completedAt: "2026-11-30T18:58:00.000Z",
        assistantMessageId: null,
      },
      source: {
        ...recentInProcessBase.source,
        lineage: idleWorkerLineage,
        creationSource: "provider" as const,
      },
    };

    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, false);

    let familyRpcCalls = 0;
    const harness = setupRealThreadFamilyHarness({
      environmentId: pm.environmentId,
      shellThreads: [pm],
      allThreads: [pm, idleSameHostWorker, recentInProcess],
      onGetThreadFamily: () =>
        Effect.suspend(() => {
          familyRpcCalls += 1;
          if (familyRpcCalls === 1) {
            return Effect.fail(
              new OrchestrationV2GetShellSnapshotError({ message: "read failed" }),
            );
          }
          return Effect.succeed({
            snapshotSequence: 3,
            threads: [pm.source, idleSameHostWorker.source, recentInProcess.source],
          });
        }),
    });

    vi.mocked(useProjects).mockReturnValue([{ ...pmProject, leadThreadId: pm.id }]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          pm.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: true,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(environmentSnapshotAtom).mockReturnValue(harness.rawSnapshotAtom);
    stack.defer(() => vi.mocked(environmentSnapshotAtom).mockRestore());
    vi.mocked(useQuietThreadShells).mockImplementation(() =>
      useAtomValue(harness.mergedShellsAtom),
    );
    stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
    stack.use(
      vi
        .spyOn(threadFamilies, "mount")
        .mockImplementation((reg, envId, threadId) => harness.families.mount(reg, envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "familyAtom")
        .mockImplementation((envId, threadId) => harness.families.familyAtom(envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "refresh")
        .mockImplementation((reg, envId, threadId) =>
          harness.families.refresh(reg, envId, threadId),
        ),
    );

    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(familyRpcCalls).toBe(0);
    await expect.element(screen.getByRole("img", { name: "1 done" })).toBeVisible();

    // First expand hits the failed family read; omitted workers stay absent and done count stays hidden.
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => familyRpcCalls).toBe(1);
    await expect
      .element(screen.getByText("Idle same-host worker", { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("img", { name: "1 done" })).not.toBeInTheDocument();

    // Collapsing and re-expanding retries the failed read and merges omitted rows via threadFamilies.
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => familyRpcCalls).toBe(2);
    await expect.element(screen.getByText("Idle same-host worker", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Explore: recent in-process", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByRole("img", { name: "1 done" })).not.toBeInTheDocument();

    // Collapsing again restores the reported total without issuing another read.
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByRole("img", { name: "1 done" })).toBeVisible();
    expect(familyRpcCalls).toBe(2);
  });

  it("retries a stale PM family read on expand when olderSettled cutoff is newer", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const pmProject = { ...project("stale-pm"), title: "Stale Repo" };
    const pmBase = threadShell(pmProject.id, 475);
    const pm = {
      ...pmBase,
      title: "Stale PM",
      unsettledFinishedSubagentCount: 1,
      source: { ...pmBase.source, unsettledFinishedSubagentCount: 1 },
    };
    const idleWorkerLineage = {
      rootThreadId: pm.id,
      parentThreadId: pm.id,
      relationshipToParent: "subagent" as const,
    };
    const idleWorkerBase = threadShell(pmProject.id, 476);
    const idleSameHostWorker = {
      ...idleWorkerBase,
      title: "Recovered stale worker",
      createdBy: "agent" as const,
      lineage: idleWorkerLineage,
      runtime: null,
      latestRun: {
        runId: RunId.make("stale-family-interrupted"),
        status: "interrupted" as const,
        requestedAt: "2026-11-30T18:25:00.000Z",
        startedAt: "2026-11-30T18:25:00.000Z",
        completedAt: "2026-11-30T18:30:00.000Z",
        assistantMessageId: null,
      },
      source: {
        ...idleWorkerBase.source,
        lineage: idleWorkerLineage,
        creationSource: "mcp" as const,
      },
    };

    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, false);

    let familyRpcCalls = 0;
    const harness = setupRealThreadFamilyHarness({
      environmentId: pm.environmentId,
      shellThreads: [pm],
      allThreads: [pm, idleSameHostWorker],
      olderSettled: { before: "2026-11-30T18:00:00.000Z", asOfSequence: 5, counts: [] },
      onGetThreadFamily: () =>
        Effect.sync(() => {
          familyRpcCalls += 1;
          return {
            snapshotSequence: familyRpcCalls === 1 ? 2 : 5,
            threads: [pm.source, idleSameHostWorker.source],
          };
        }),
    });

    vi.mocked(useProjects).mockReturnValue([{ ...pmProject, leadThreadId: pm.id }]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          pm.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: true,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    vi.mocked(environmentSnapshotAtom).mockReturnValue(harness.rawSnapshotAtom);
    stack.defer(() => vi.mocked(environmentSnapshotAtom).mockRestore());
    vi.mocked(useQuietThreadShells).mockImplementation(() =>
      useAtomValue(harness.mergedShellsAtom),
    );
    stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
    stack.use(
      vi
        .spyOn(threadFamilies, "mount")
        .mockImplementation((reg, envId, threadId) => harness.families.mount(reg, envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "familyAtom")
        .mockImplementation((envId, threadId) => harness.families.familyAtom(envId, threadId)),
    );
    stack.use(
      vi
        .spyOn(threadFamilies, "refresh")
        .mockImplementation((reg, envId, threadId) =>
          harness.families.refresh(reg, envId, threadId),
        ),
    );

    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
    await toggle.click();
    await expect.poll(() => familyRpcCalls).toBe(1);
    await expect
      .element(screen.getByText("Recovered stale worker", { exact: true }))
      .not.toBeInTheDocument();

    // Collapse and re-expand refreshes the stale read (snapshotSequence 2 < asOfSequence 5).
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect.poll(() => familyRpcCalls).toBe(2);
    await expect.element(screen.getByText("Recovered stale worker", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "1 done" })).not.toBeInTheDocument();
  });

  it("renders PM hub corner provider icons without status dots across PM states", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const claudeId = ProviderInstanceId.make("claudeAgent");
    const codexId = ProviderInstanceId.make("codex");
    const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
    const makeProvider = (instanceId: ProviderInstanceId, driver: string) =>
      decodeServerProvider({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-30T18:00:00.000Z",
        models: [],
      });
    const entries = deriveProviderInstanceEntries([
      makeProvider(claudeId, "claudeAgent"),
      makeProvider(codexId, "codex"),
    ]);
    const envId = project("pm-provider-env").environmentId;
    vi.mocked(deriveProviderEntriesByEnvironment).mockReturnValue(
      new Map([
        [
          envId as string,
          new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
        ],
      ]),
    );
    stack.defer(() => vi.mocked(deriveProviderEntriesByEnvironment).mockRestore());
    const registry = AtomRegistry.make();
    stack.defer(() => registry.dispose());

    const baseRuntime = {
      status: "idle" as const,
      activeRunId: null,
      providerInstanceId: claudeId,
      providerName: "Claude",
      lastError: null,
      updatedAt: "2026-11-30T19:00:00.000Z",
    };
    const completedRun = {
      runId: "run-pm" as never,
      status: "completed" as const,
      requestedAt: "2026-11-30T18:55:00.000Z",
      startedAt: "2026-11-30T18:55:00.000Z",
      completedAt: "2026-11-30T18:58:00.000Z",
      assistantMessageId: null,
    };

    const specs = [
      {
        name: "input",
        title: "Input PM",
        overrides: {
          modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
          hasPendingUserInput: true,
          runtime: { ...baseRuntime, status: "running" as const },
        },
        expectedLabel: "Project lead · Claude",
      },
      {
        name: "approval",
        title: "Approval PM",
        overrides: {
          modelSelection: { instanceId: codexId, model: "gpt-5.4" },
          hasPendingApprovals: true,
          runtime: {
            ...baseRuntime,
            providerInstanceId: codexId,
            providerName: "Codex",
            status: "running" as const,
          },
        },
        expectedLabel: "Project lead · Codex",
      },
      {
        name: "failed",
        title: "Failed PM",
        overrides: {
          modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
          runtime: { ...baseRuntime, status: "failed" as const, lastError: "Turn failed" },
          latestRun: { ...completedRun, status: "failed" as const },
          lastVisitedAt: "2026-11-30T18:50:00.000Z",
        },
        expectedLabel: "Project lead · Claude",
      },
      {
        name: "working",
        title: "Working PM",
        overrides: {
          modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
          runtime: { ...baseRuntime, status: "running" as const },
        },
        expectedLabel: "Project lead · Claude",
      },
      {
        name: "unread",
        title: "Unread PM",
        overrides: {
          modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
          runtime: baseRuntime,
          latestRun: completedRun,
          lastVisitedAt: "2026-11-30T18:50:00.000Z",
        },
        expectedLabel: "Project lead · Claude",
      },
      {
        name: "idle",
        title: "Idle PM",
        overrides: {
          modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
          runtime: baseRuntime,
          latestRun: completedRun,
          lastVisitedAt: "2026-11-30T18:59:00.000Z",
        },
        expectedLabel: "Project lead · Claude",
      },
    ] as const;

    const projectsWithLeads = specs.map((spec, index) => {
      const proj = project(`pm-provider-${spec.name}`);
      const lead = {
        ...threadShell(proj.id, 900 + index),
        title: spec.title,
        pinnedAt: `2026-11-30T18:${String(index).padStart(2, "0")}:00.000Z`,
        ...spec.overrides,
      };
      return { proj: { ...proj, leadThreadId: lead.id }, lead, spec };
    });

    vi.mocked(useProjects).mockReturnValue(projectsWithLeads.map((entry) => entry.proj));
    vi.mocked(useQuietThreadShells).mockReturnValue(projectsWithLeads.map((entry) => entry.lead));

    using _inactivePms = withExpandedInactivePms();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    for (const { lead, spec } of projectsWithLeads) {
      const key = scopedThreadKey(scopeThreadRef(lead.environmentId, lead.id));
      const row = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${key}"]`);
      expect(row).not.toBeNull();
      const leadMarker = row!.querySelector<HTMLElement>(
        `[role="img"][aria-label="${spec.expectedLabel}"]`,
      );
      expect(leadMarker).not.toBeNull();
      expect(row!.querySelector("[data-lead-status-dot]")).toBeNull();
      expect(row!.querySelector('[data-testid="sidebar-lead-provider-icon"]')).toBeNull();
      const badge = leadMarker!.querySelector<HTMLElement>(
        '[data-testid="sidebar-lead-provider-badge"]',
      );
      expect(badge).not.toBeNull();
      expect(badge!.querySelector("svg")).not.toBeNull();
    }
  });

  it.each([true, false])(
    "keeps ordinary folder rows and PM rows single-line with one current provider icon (multilineRows=%s)",
    async (multilineRows) => {
      await using _viewport = await useDesktopViewport();
      using stack = new DisposableStack();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      stack.defer(() => style.remove());

      const previousSettings = getClientSettings();
      const { projectExpandedById } = useUiStateStore.getState();
      stack.defer(() => {
        useUiStateStore.setState({ projectExpandedById });
        __setClientSettingsForTests(previousSettings);
      });
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: true,
        boringSidebarMultilineRows: multilineRows,
      });

      const folderProject = { ...project("dispatcher-repo"), title: "Dispatcher" };
      const pmProject = { ...project("pm-multiline-repo"), title: "t3code" };
      const envId = folderProject.environmentId;
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const codexId = ProviderInstanceId.make("codex");
      const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
      const makeProvider = (instanceId: ProviderInstanceId, driver: string) =>
        decodeServerProvider({
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-30T18:00:00.000Z",
          models: [],
        });
      const entries = deriveProviderInstanceEntries([
        makeProvider(claudeId, "claudeAgent"),
        makeProvider(codexId, "codex"),
      ]);
      vi.mocked(deriveProviderEntriesByEnvironment).mockReturnValue(
        new Map([
          [
            envId as string,
            new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
          ],
        ]),
      );
      stack.defer(() => vi.mocked(deriveProviderEntriesByEnvironment).mockRestore());
      const registry = AtomRegistry.make();
      stack.defer(() => registry.dispose());
      const previousServerConfigs = vi.mocked(useServerConfigs).getMockImplementation();
      stack.defer(() => {
        if (previousServerConfigs) {
          vi.mocked(useServerConfigs).mockImplementation(previousServerConfigs);
        }
      });
      vi.mocked(useServerConfigs).mockReturnValue(
        new Map([
          [envId, { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig],
        ]),
      );

      const longFolderThread = {
        ...threadShell(folderProject.id, 480),
        title: "Recurring Dispatcher Issue with a long title that truncates on one line",
        modelSelection: { instanceId: codexId, model: "gpt-5.4" },
        providerInstanceHistory: [claudeId, codexId],
        pendingBackgroundTasks: [{ taskId: "subagent-1", kind: "subagent" as const }],
        pullRequests: [
          {
            host: "github.com",
            repository: "uitgwilliams/t3code",
            number: 99,
            url: "https://github.com/uitgwilliams/t3code/pull/99",
            source: "manual" as const,
            linkedAt: "2026-11-30T18:00:00.000Z",
            snapshot: null,
            stack: null,
          },
        ],
      };
      const pmThread = {
        ...threadShell(pmProject.id, 481),
        title: "G3 PM",
        modelSelection: { instanceId: claudeId, model: "claude-opus-4-6" },
      };
      const pinnedThread = {
        ...threadShell(folderProject.id, 482),
        title: "Pinned multi-provider card",
        pinnedAt: "2026-11-30T18:00:00.000Z",
        modelSelection: { instanceId: codexId, model: "gpt-5.4" },
        providerInstanceHistory: [claudeId, codexId],
      };

      vi.mocked(useProjects).mockReturnValue([
        folderProject,
        { ...pmProject, leadThreadId: pmThread.id },
      ]);
      vi.mocked(useQuietThreadShells).mockReturnValue([longFolderThread, pmThread, pinnedThread]);

      using _inactivePms = withExpandedInactivePms();
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <SidebarProvider>
            {/* The app sidebar's width, so long titles have to truncate beside the metadata. */}
            <div className="flex w-64 min-w-0 flex-col overflow-hidden">
              <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
            </div>
          </SidebarProvider>
        </RegistryContext.Provider>,
      );

      const folderTitleEl = screen.getByText(longFolderThread.title, { exact: true }).element();
      await expect.element(screen.getByText(longFolderThread.title, { exact: true })).toBeVisible();
      const folderKey = scopedThreadKey(
        scopeThreadRef(longFolderThread.environmentId, longFolderThread.id),
      );
      const folderRowEl = screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${folderKey}"]`,
      )!;
      expect(folderRowEl.getAttribute("data-testid")).toBe("sidebar-row-folder");

      const folderRowRect = folderRowEl.getBoundingClientRect();
      const titleRect = folderTitleEl.getBoundingClientRect();
      const titleCenterY = (titleRect.top + titleRect.bottom) / 2;
      expect(Math.round(folderRowRect.height)).toBe(32);
      expect(titleRect.height).toBeLessThanOrEqual(24);
      expect(folderTitleEl.scrollWidth).toBeGreaterThan(folderTitleEl.clientWidth);
      expect(getComputedStyle(folderTitleEl).textOverflow).toBe("ellipsis");

      const marker = folderRowEl.querySelector<HTMLElement>(
        '[data-testid="sidebar-thread-marker"]',
      )!;
      expect(marker.querySelectorAll("svg")).toHaveLength(2);
      expect(marker.querySelector(".grayscale")).toBeNull();
      const iconRect = marker.getBoundingClientRect();
      expect(iconRect.width).toBeGreaterThan(0);
      expect(iconRect.right).toBeLessThanOrEqual(titleRect.left);
      expect(Math.abs((iconRect.top + iconRect.bottom) / 2 - titleCenterY)).toBeLessThanOrEqual(4);

      const pinnedKey = scopedThreadKey(
        scopeThreadRef(pinnedThread.environmentId, pinnedThread.id),
      );
      const pinnedRowEl = screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${pinnedKey}"]`,
      )!;
      expect(pinnedRowEl.getBoundingClientRect().height).toBe(folderRowRect.height);
      expect(
        pinnedRowEl.querySelector("[data-testid=sidebar-thread-marker] svg.lucide-message-circle"),
      ).not.toBeNull();

      const pmTitleEl = screen.getByText("G3", { exact: true }).element();
      const pmRowEl = pmTitleEl.closest<HTMLElement>("[data-sidebar-row]")!;
      expect(pmRowEl.textContent).not.toContain("t3code");
      expect(pmRowEl.getBoundingClientRect().height).toBeLessThanOrEqual(folderRowRect.height);
      const pmLeadMarker = pmRowEl.querySelector<HTMLElement>(
        '[role="img"][aria-label="Project lead · Claude"]',
      );
      expect(pmLeadMarker).not.toBeNull();
      expect(pmRowEl.querySelector("[data-lead-status-dot]")).toBeNull();
      expect(pmRowEl.querySelector('[data-testid="sidebar-lead-provider-icon"]')).toBeNull();
      const pmProviderBadge = pmLeadMarker!.querySelector<HTMLElement>(
        '[data-testid="sidebar-lead-provider-badge"]',
      );
      expect(pmProviderBadge?.querySelectorAll("svg")).toHaveLength(1);
      expect(pmLeadMarker!.getBoundingClientRect().right).toBeLessThanOrEqual(
        pmTitleEl.getBoundingClientRect().left + 1,
      );
    },
  );

  it.each([true, false])(
    "keeps configured branch, subagent, and PR metadata off ordinary folder rows (multilineRows=%s)",
    async (multilineRows) => {
      await using _viewport = await useDesktopViewport();
      using stack = new DisposableStack();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      stack.defer(() => style.remove());

      const previousSettings = getClientSettings();
      const { projectExpandedById } = useUiStateStore.getState();
      stack.defer(() => {
        useUiStateStore.setState({ projectExpandedById });
        __setClientSettingsForTests(previousSettings);
      });
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: true,
        boringSidebarMultilineRows: multilineRows,
        sidebarRowLayout: {
          top: ["projectIcon", "title", "spacer", "time"],
          middle: ["projectName"],
          bottom: [
            "environment:wide",
            "branch:wide",
            "spacer",
            "terminals",
            "subagents",
            "pullRequest",
            "issues",
            "agents",
          ],
          hidden: [],
        },
      });

      const folderProject = { ...project("dispatcher-branch-repo"), title: "Dispatcher" };
      const envId = folderProject.environmentId;
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const codexId = ProviderInstanceId.make("codex");
      const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
      const makeProvider = (instanceId: ProviderInstanceId, driver: string) =>
        decodeServerProvider({
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-30T18:00:00.000Z",
          models: [],
        });
      const entries = deriveProviderInstanceEntries([
        makeProvider(claudeId, "claudeAgent"),
        makeProvider(codexId, "codex"),
      ]);
      vi.mocked(deriveProviderEntriesByEnvironment).mockReturnValue(
        new Map([
          [
            envId as string,
            new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
          ],
        ]),
      );
      stack.defer(() => vi.mocked(deriveProviderEntriesByEnvironment).mockRestore());
      const registry = AtomRegistry.make();
      stack.defer(() => registry.dispose());
      const previousServerConfigs = vi.mocked(useServerConfigs).getMockImplementation();
      stack.defer(() => {
        if (previousServerConfigs) {
          vi.mocked(useServerConfigs).mockImplementation(previousServerConfigs);
        }
      });
      vi.mocked(useServerConfigs).mockReturnValue(
        new Map([
          [envId, { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig],
        ]),
      );

      const branchFolderThread = {
        ...threadShell(folderProject.id, 483),
        title: "A project thread with linked branch and subagent work",
        branch: "g3/folder-row-oneline",
        modelSelection: { instanceId: codexId, model: "gpt-5.4" },
        providerInstanceHistory: [claudeId, codexId],
        pendingBackgroundTasks: [{ taskId: "subagent-1", kind: "subagent" as const }],
        pullRequests: [
          {
            host: "github.com",
            repository: "uitgwilliams/t3code",
            number: 99,
            url: "https://github.com/uitgwilliams/t3code/pull/99",
            source: "manual" as const,
            linkedAt: "2026-11-30T18:00:00.000Z",
            snapshot: null,
            stack: null,
          },
        ],
      };

      vi.mocked(useProjects).mockReturnValue([folderProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([branchFolderThread]);

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <SidebarProvider>
            <div className="flex w-64 min-w-0 flex-col overflow-hidden">
              <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
            </div>
          </SidebarProvider>
        </RegistryContext.Provider>,
      );

      const titleEl = screen.getByText(branchFolderThread.title, { exact: true }).element();
      await expect
        .element(screen.getByText(branchFolderThread.title, { exact: true }))
        .toBeVisible();
      const rowKey = scopedThreadKey(
        scopeThreadRef(branchFolderThread.environmentId, branchFolderThread.id),
      );
      const rowEl = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${rowKey}"]`)!;
      expect(Math.round(rowEl.getBoundingClientRect().height)).toBe(32);
      expect(titleEl.clientWidth).toBeGreaterThan(0);
      expect(rowEl.querySelector('[role="img"][aria-label="g3/folder-row-oneline"]')).toBeNull();
      expect(rowEl.querySelector('[role="img"][aria-label="1 subagent running"]')).toBeNull();
      expect(
        rowEl.querySelector('a[href="https://github.com/uitgwilliams/t3code/pull/99"]'),
      ).toBeNull();
    },
  );

  it("fits the provider and age on folder rows at 16rem with linked metadata", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: true,
      sidebarRowLayout: {
        top: ["projectIcon", "title", "spacer", "time"],
        middle: ["projectName"],
        bottom: [
          "environment:wide",
          "branch:wide",
          "spacer",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
          "agents",
        ],
        hidden: [],
      },
    });

    const folderProject = { ...project("heavy-folder-row-repo"), title: "Dispatcher" };
    const envId = folderProject.environmentId;
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const codexId = ProviderInstanceId.make("codex");
    const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
    const makeProvider = (instanceId: ProviderInstanceId, driver: string) =>
      decodeServerProvider({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-30T18:00:00.000Z",
        models: [],
      });
    const entries = deriveProviderInstanceEntries([
      makeProvider(claudeId, "claudeAgent"),
      makeProvider(codexId, "codex"),
    ]);
    vi.mocked(deriveProviderEntriesByEnvironment).mockReturnValue(
      new Map([
        [
          envId as string,
          new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
        ],
      ]),
    );
    stack.defer(() => vi.mocked(deriveProviderEntriesByEnvironment).mockRestore());
    const registry = AtomRegistry.make();
    stack.defer(() => registry.dispose());
    const previousServerConfigs = vi.mocked(useServerConfigs).getMockImplementation();
    stack.defer(() => {
      if (previousServerConfigs) {
        vi.mocked(useServerConfigs).mockImplementation(previousServerConfigs);
      }
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [envId, { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig],
      ]),
    );

    const heavyFolderThread = {
      ...threadShell(folderProject.id, 484),
      title: "Heavy folder row with branch, terminal, four subagents, PR, and long issue key",
      branch: "g3/folder-row-oneline-heavy-metadata-overflow",
      modelSelection: { instanceId: codexId, model: "gpt-5.4" },
      providerInstanceHistory: [claudeId, codexId],
      activeSubagents: [
        {
          id: NodeId.make("sub-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexId,
        },
        {
          id: NodeId.make("sub-2"),
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeId,
        },
        {
          id: NodeId.make("sub-3"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexId,
        },
        {
          id: NodeId.make("sub-4"),
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeId,
        },
      ],
      pullRequests: [
        {
          host: "github.com",
          repository: "uitgwilliams/t3code",
          number: 76,
          url: "https://github.com/uitgwilliams/t3code/pull/76",
          source: "manual" as const,
          linkedAt: "2026-11-30T18:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
      issues: [
        {
          tracker: IssueTrackerKind.make("linear"),
          host: "linear.app",
          scope: "PLATFORM",
          key: "PLATFORM-123456789",
          projectId: folderProject.id,
          url: "https://linear.app/issue/PLATFORM-123456789",
          source: "manual" as const,
          linkedAt: "2026-11-30T18:00:00.000Z",
          displayKey: "PLATFORM-123456789",
          title: "Very long linked issue key for narrow sidebar overflow check",
        },
      ],
    };

    const runningTerminals = ["term-heavy-1"];
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === heavyFolderThread.id ? runningTerminals : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());

    vi.mocked(useProjects).mockReturnValue([folderProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([heavyFolderThread]);

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <div className="flex w-64 min-w-0 flex-col overflow-hidden">
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </div>
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    const titleEl = screen.getByText(heavyFolderThread.title, { exact: true }).element();
    await expect.element(screen.getByText(heavyFolderThread.title, { exact: true })).toBeVisible();
    const rowKey = scopedThreadKey(
      scopeThreadRef(heavyFolderThread.environmentId, heavyFolderThread.id),
    );
    const rowEl = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${rowKey}"]`)!;
    const rowRect = rowEl.getBoundingClientRect();
    const titleRect = titleEl.getBoundingClientRect();
    const containerEl = titleEl.parentElement!;
    expect(Math.round(rowRect.height)).toBe(32);
    expect(titleRect.width).toBeGreaterThanOrEqual(47);
    expect(titleEl.scrollWidth).toBeGreaterThan(titleEl.clientWidth);
    expect(containerEl.scrollWidth).toBeLessThanOrEqual(containerEl.clientWidth + 1);
    expect(rowEl.querySelector('[role="img"][aria-label="4 subagents working"]')).toBeNull();
    expect(
      rowEl.querySelector('a[href="https://github.com/uitgwilliams/t3code/pull/76"]'),
    ).toBeNull();
    expect(rowEl.querySelector('button[aria-label^="Issue PLATFORM-123456789"]')).toBeNull();
    expect(rowEl.querySelector("svg.lucide-terminal")).toBeNull();

    const age = rowEl.querySelector<HTMLElement>(".min-w-7.text-right")!;
    const marker = rowEl.querySelector<HTMLElement>('[data-testid="sidebar-thread-marker"]')!;
    expect(marker.querySelectorAll("svg")).toHaveLength(2);
    const iconRect = marker.getBoundingClientRect();
    expect(iconRect.width).toBeGreaterThan(0);
    expect(iconRect.right).toBeLessThanOrEqual(titleRect.left);
    expect(titleRect.right).toBeLessThanOrEqual(age.getBoundingClientRect().left);
    expect(age.getBoundingClientRect().right).toBeLessThanOrEqual(rowRect.right);
  });
});

describe("sidebar folder and General host nesting", () => {
  it("renders group headers as section labels with counts, aligns threads flush, indents delegates one level, and preserves collapse across desktop and phone widths", async () => {
    await using _desktop = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const pmProject = { ...project("pm-indent-repo"), title: "t3code" };
    const folderProject = { ...project("bitlocker-repo"), title: "UIT-Ninja-Bitlocker" };
    const clientsProject = { ...project("clients-repo"), title: "Clients" };
    const pm = { ...threadShell(pmProject.id, 601), title: "G3 PM", remoteWorking: true };
    const pmWorker = {
      ...threadShell(pmProject.id, 602),
      title: "Nested worker",
      delegatedFrom: { environmentId: pm.environmentId, threadId: pm.id, title: pm.title },
    };
    const folderThread = {
      ...threadShell(folderProject.id, 603),
      title: "Bitlocker audit",
    };
    const folderDelegate = {
      ...threadShell(folderProject.id, 604),
      title: "Bitlocker delegate check",
      delegatedFrom: {
        environmentId: folderThread.environmentId,
        threadId: folderThread.id,
        title: folderThread.title,
      },
    };
    const clientThreads = Array.from({ length: 4 }, (_, index) => ({
      ...threadShell(clientsProject.id, 610 + index),
      title: `Client thread ${index + 1}`,
    }));

    const pmKey = scopedThreadKey(scopeThreadRef(pm.environmentId, pm.id));
    useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, true);

    vi.mocked(useProjects).mockReturnValue([
      { ...pmProject, leadThreadId: pm.id },
      folderProject,
      clientsProject,
    ]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      pm,
      pmWorker,
      folderThread,
      folderDelegate,
      ...clientThreads,
    ]);

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const folderHeaders = [
      ...screen.container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="sidebar-project-folder"] > button[data-sidebar-row]',
      ),
    ];
    expect(folderHeaders).toHaveLength(2);
    const bitlockerHeaderEl = folderHeaders.find((button) =>
      button.textContent?.includes("UIT-Ninja-Bitlocker"),
    )!;
    const clientsHeaderEl = folderHeaders.find((button) =>
      button.textContent?.includes("Clients"),
    )!;

    // Group headers render as section labels with counts and hairline rules.
    expect(getComputedStyle(bitlockerHeaderEl).textTransform).toBe("none");
    expect(
      bitlockerHeaderEl.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toContain("1");
    expect(
      bitlockerHeaderEl.querySelector('[data-testid="sidebar-project-folder-rule"]'),
    ).not.toBeNull();
    expect(bitlockerHeaderEl.getBoundingClientRect().height).toBe(28);
    expect(
      clientsHeaderEl.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toContain("4");

    const folderThreadKey = scopedThreadKey(
      scopeThreadRef(folderThread.environmentId, folderThread.id),
    );
    const folderThreadItemEl = screen.container.querySelector<HTMLElement>(
      `li[data-thread-item="${folderThreadKey}"]`,
    )!;
    const folderThreadRowEl = folderThreadItemEl.querySelector<HTMLElement>("[data-sidebar-row]")!;

    const folderDelegateKey = scopedThreadKey(
      scopeThreadRef(folderDelegate.environmentId, folderDelegate.id),
    );
    const folderDelegateItemEl = screen.container.querySelector<HTMLElement>(
      `li[data-thread-item="${folderDelegateKey}"]`,
    )!;
    const folderDelegateRowEl =
      folderDelegateItemEl.querySelector<HTMLElement>("[data-sidebar-row]")!;

    const pmWorkerKey = scopedThreadKey(scopeThreadRef(pmWorker.environmentId, pmWorker.id));
    const pmWorkerRowEl = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${pmWorkerKey}"]`,
    )!;

    // Top-level thread sits flush under its label with no guide line.
    expect(folderThreadItemEl.className).not.toContain("border-s");
    expect(Number.parseFloat(getComputedStyle(folderThreadItemEl).borderLeftWidth)).toBe(0);
    expect(
      Math.abs(
        folderThreadRowEl.getBoundingClientRect().left -
          bitlockerHeaderEl.getBoundingClientRect().left,
      ),
    ).toBeLessThanOrEqual(1);
    expect(folderThreadRowEl.getBoundingClientRect().left).toBeLessThan(
      pmWorkerRowEl.getBoundingClientRect().left - 16,
    );

    // Delegate child indents by exactly one level (one guide line on its li, none inside).
    expect(folderDelegateItemEl.className).toContain("border-s");
    expect(folderDelegateItemEl.querySelectorAll(".border-s")).toHaveLength(0);
    expect(
      Math.abs(
        folderDelegateRowEl.getBoundingClientRect().left -
          pmWorkerRowEl.getBoundingClientRect().left,
      ),
    ).toBeLessThanOrEqual(1);
    expect(folderDelegateRowEl.getBoundingClientRect().left).toBeGreaterThan(
      folderThreadRowEl.getBoundingClientRect().left + 16,
    );

    // Collapse/expand works and keeps the count visible while collapsed.
    await userEvent.click(clientsHeaderEl);
    expect(clientsHeaderEl.getAttribute("aria-expanded")).toBe("false");
    expect(
      clientsHeaderEl.querySelector('[data-testid="sidebar-project-folder-count"]')?.textContent,
    ).toContain("4");
    await expect
      .element(screen.getByText("Client thread 1", { exact: true }))
      .not.toBeInTheDocument();

    clientsHeaderEl.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(clientsHeaderEl.getAttribute("aria-expanded")).toBe("true");
    await expect.element(screen.getByText("Client thread 1", { exact: true })).toBeVisible();

    // Phone viewport (375px): group headers, top-level threads, and delegates are all >= 44px tall.
    await using _phone = await useViewport(375, 812);
    expect(bitlockerHeaderEl.offsetHeight).toBeGreaterThanOrEqual(44);
    expect(folderThreadRowEl.offsetHeight).toBeGreaterThanOrEqual(44);
    expect(folderDelegateRowEl.offsetHeight).toBeGreaterThanOrEqual(44);
  });

  it("aligns multiple General hosts and their threads flush with General and preserves host navigation and collapse", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const serverEnv = EnvironmentId.make("env-general-nest-server");
    const macEnv = EnvironmentId.make("env-general-nest-mac");
    const serverGeneral: Project = {
      ...project("general-nest-server"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      repositoryIdentity: null,
      title: "General",
    };
    const macGeneral: Project = {
      ...project("general-nest-mac"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      repositoryIdentity: null,
      title: "General",
    };

    const bitlocker = {
      ...project("bitlocker-rail"),
      environmentId: serverEnv,
      title: "UIT-Ninja-Bitlocker",
    };
    const serverWorking = makeThreadFixture({
      id: ThreadId.make("gen-nest-srv-working"),
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Server working chat",
      updatedAt: "2026-11-30T19:00:00.000Z",
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-11-30T19:00:00.000Z",
      },
    });
    const bitlockerWorking = {
      ...serverWorking,
      id: ThreadId.make("bitlocker-working"),
      projectId: bitlocker.id,
      title: "BitLocker Script Updates",
    };
    const serverFailed = makeThreadFixture({
      id: ThreadId.make("gen-nest-srv-failed"),
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Server failed chat",
      updatedAt: "2026-11-30T18:55:00.000Z",
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "boom",
        updatedAt: "2026-11-30T18:55:00.000Z",
      },
    });
    const serverDone = makeThreadFixture({
      id: ThreadId.make("gen-nest-srv-done"),
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Server done chat",
      runtime: null,
      latestRun: {
        runId: RunId.make("run-gen-nest-srv-done"),
        status: "completed",
        requestedAt: "2026-11-30T18:51:00.000Z",
        startedAt: "2026-11-30T18:51:00.000Z",
        completedAt: "2026-11-30T18:52:00.000Z",
        assistantMessageId: null,
      },
      lastVisitedAt: "2026-11-30T18:50:00.000Z",
      updatedAt: "2026-11-30T18:52:00.000Z",
    });
    const macAttention = makeThreadFixture({
      id: ThreadId.make("gen-nest-mac-attention"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Mac needs input chat",
      hasPendingUserInput: true,
      updatedAt: "2026-11-30T18:45:00.000Z",
    });
    const macIdle = makeThreadFixture({
      id: ThreadId.make("gen-nest-mac-idle"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Mac idle chat",
      updatedAt: "2026-11-30T18:40:00.000Z",
    });
    const macDoneThreads = [1, 2].map((index) => ({
      ...serverDone,
      id: ThreadId.make(`gen-nest-mac-done-${index}`),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: `Mac done chat ${index}`,
      latestRun: { ...serverDone.latestRun!, runId: RunId.make(`run-gen-nest-mac-done-${index}`) },
    }));
    const macOlderThreads = Array.from({ length: 7 }, (_, index) => ({
      ...macIdle,
      id: ThreadId.make(`gen-nest-mac-older-${index}`),
      title: `Mac older chat ${index + 1}`,
      updatedAt: `2026-11-30T17:${50 - index}:00.000Z`,
    }));

    const previousPrimaryEnv = vi.mocked(usePrimaryEnvironmentId).getMockImplementation();
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(serverEnv);
    stack.defer(() => {
      if (previousPrimaryEnv) {
        vi.mocked(usePrimaryEnvironmentId).mockImplementation(previousPrimaryEnv);
      } else {
        vi.mocked(usePrimaryEnvironmentId).mockRestore();
      }
    });
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([serverEnv, macEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "uit-gwserver" },
      { environmentId: macEnv, label: "uit-gwmbp" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, macGeneral, bitlocker]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      serverWorking,
      serverFailed,
      serverDone,
      macAttention,
      macIdle,
      ...macDoneThreads,
      ...macOlderThreads,
      bitlockerWorking,
    ]);

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const generalToggle = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-project-folder"] > button[data-sidebar-row]',
    )!;
    const hostHeaders = [
      ...screen.container.querySelectorAll<HTMLElement>(
        '[data-testid="sidebar-general-host-header"]',
      ),
    ];
    expect(hostHeaders).toHaveLength(2);
    const serverHostLi = hostHeaders[0]!;
    const macHostLi = hostHeaders[1]!;
    const serverToggle = serverHostLi.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    const macToggle = macHostLi.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(serverToggle).not.toBeNull();
    expect(macToggle).not.toBeNull();
    expect(serverToggle.getAttribute("aria-expanded")).toBe("true");
    expect(serverToggle.getAttribute("data-sidebar-parent")).toBe(
      generalToggle.getAttribute("data-sidebar-row"),
    );

    expect(getComputedStyle(serverHostLi).paddingTop).toBe("0px");
    expect(getComputedStyle(macHostLi).paddingTop).toBe("8px");
    for (const toggle of [serverToggle, macToggle]) {
      const titleSlot = toggle.querySelector("[data-aggregate-title-slot]")!;
      const title = titleSlot.querySelector("[data-aggregate-title]")!;
      expect([...titleSlot.classList].some((className) => className.startsWith("after:"))).toBe(
        false,
      );
      expect(toggle.querySelectorAll("svg")).toHaveLength(1);
      expect(toggle.querySelector("svg.lucide-chevron-down")).not.toBeNull();
      expect(getComputedStyle(title).fontWeight).toBe("400");
      expect(title.classList).toContain("text-sidebar-foreground/72");
    }
    expect(appCss).toContain(String.raw`.text-sidebar-foreground\/72`);

    const serverTitle = screen.getByText(serverWorking.title, { exact: true }).element();
    const projectTitle = screen.getByText(bitlockerWorking.title, { exact: true }).element();
    const serverThreadRow = serverTitle.closest<HTMLElement>("[data-sidebar-row]")!;
    const projectRow = projectTitle.closest("[data-sidebar-row]")!;
    expect(serverThreadRow.getAttribute("data-nesting-depth")).toBe("1");
    expect(serverThreadRow.getAttribute("data-sidebar-parent")).toBe(
      serverToggle.getAttribute("data-sidebar-row"),
    );
    expect(projectRow.getBoundingClientRect().left).toBe(
      generalToggle.getBoundingClientRect().left,
    );
    const generalLeft = generalToggle.getBoundingClientRect().left;
    expect(serverHostLi.className).not.toContain("border-s");
    expect(macHostLi.className).not.toContain("border-s");
    expect(serverThreadRow.closest("li")?.className).not.toContain("border-s");
    expect(serverToggle.getBoundingClientRect().left).toBe(generalLeft);
    expect(macToggle.getBoundingClientRect().left).toBe(generalLeft);
    expect(serverToggle.getBoundingClientRect().height).toBeCloseTo(22);
    expect(serverThreadRow.getBoundingClientRect().left).toBe(generalLeft);
    expect(
      serverTitle.getBoundingClientRect().left - serverThreadRow.getBoundingClientRect().left,
    ).toBe(projectTitle.getBoundingClientRect().left - projectRow.getBoundingClientRect().left);
    expect(
      serverThreadRow.querySelector('[aria-label="Working"]')!.getBoundingClientRect().left,
    ).toBeGreaterThan(serverTitle.getBoundingClientRect().right);
    const showMore = screen.getByRole("button", { name: "Show 1 more" });
    expect(showMore.element().closest("li")?.className).not.toContain("border-s");
    expect(showMore.element().getBoundingClientRect().left).toBe(generalLeft);
    await expect
      .element(showMore)
      .toHaveAttribute("data-sidebar-parent", macToggle.dataset.sidebarRow!);
    await showMore.click();
    const showLess = screen.getByRole("button", { name: "Show less" });
    expect(showLess.element().closest("li")?.className).not.toContain("border-s");
    expect(showLess.element().getBoundingClientRect().left).toBe(generalLeft);
    await showLess.click();

    serverThreadRow.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(serverToggle);
    await userEvent.keyboard("{ArrowLeft}");
    expect(serverToggle.getAttribute("aria-expanded")).toBe("false");
    await userEvent.keyboard("{ArrowRight}");
    expect(serverToggle.getAttribute("aria-expanded")).toBe("true");

    // Connected host headers omit "Online" and show status summary counts matching PM rows.
    expect(serverHostLi.textContent).not.toContain("Online");
    expect(macHostLi.textContent).not.toContain("Online");
    expect(serverHostLi.querySelector(".bg-success")).toBeNull();
    // Expanded host headers hide aggregate summaries (#32).
    expect(serverHostLi.querySelector('[data-testid="sidebar-general-host-summary"]')).toBeNull();
    expect(macHostLi.querySelector('[data-testid="sidebar-general-host-summary"]')).toBeNull();

    // Collapse uit-gwserver host: hides its threads, persists per-host, shows aggregate rings + count (3).
    await userEvent.click(serverToggle);
    expect(serverToggle.getAttribute("aria-expanded")).toBe("false");
    expect(useUiStateStore.getState().projectExpandedById[`general-host:${serverEnv}`]).toBe(false);
    await expect
      .element(screen.getByText(serverWorking.title, { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText(macAttention.title, { exact: true })).toBeVisible();
    expect(serverHostLi.textContent).not.toContain("Online");
    expect(serverHostLi.querySelector('[role="img"][aria-label="1 working"]')).not.toBeNull();
    expect(serverHostLi.querySelector('[role="img"][aria-label="1 failed"]')).not.toBeNull();
    const serverDoneSummary = serverHostLi.querySelector('[role="img"][aria-label="1 done"]');
    expect(serverDoneSummary?.querySelector("svg.lucide-circle-check")).toBeInstanceOf(SVGElement);
    expect(serverDoneSummary?.textContent).toBe("");
    expect(
      serverHostLi.querySelector('[data-testid="sidebar-general-host-count"]')?.textContent,
    ).toBe("3");

    // Collapse uit-gwmbp host: shows aggregate rings (1 needs input, 2 overlapped done rings) and total count.
    await userEvent.click(macToggle);
    expect(macToggle.getAttribute("aria-expanded")).toBe("false");
    expect(useUiStateStore.getState().projectExpandedById[`general-host:${macEnv}`]).toBe(false);
    await expect
      .element(screen.getByText(macAttention.title, { exact: true }))
      .not.toBeInTheDocument();
    expect(macHostLi.querySelector('[role="img"][aria-label="1 needs input"]')).not.toBeNull();
    const macDoneSummary = macHostLi.querySelector('[role="img"][aria-label="2 done"]');
    expect(macDoneSummary?.querySelectorAll("svg.lucide-circle-check")).toHaveLength(2);
    expect(macDoneSummary?.textContent).toBe("");
    expect(macHostLi.querySelector('[data-testid="sidebar-general-host-count"]')?.textContent).toBe(
      "11",
    );

    for (const host of [serverHostLi, macHostLi]) {
      const rings = host.querySelector('[data-testid="sidebar-general-host-summary"]')!;
      const count = host.querySelector('[data-testid="sidebar-general-host-count"]')!;
      const compose = host.querySelector('[data-testid="sidebar-general-host-new-thread"]')!;
      const before = count.getBoundingClientRect();
      await userEvent.hover(host.querySelector("button[data-sidebar-row]")!);
      expect(getComputedStyle(compose.parentElement!).opacity).toBe("1");
      expect(rings.getBoundingClientRect().right).toBeLessThanOrEqual(before.left);
      expect(before.right).toBeLessThanOrEqual(compose.getBoundingClientRect().left);
      expect(count.getBoundingClientRect().x).toBe(before.x);
    }

    // Re-expand uit-gwserver: restores its threads and clears collapsed count/summary.
    await userEvent.click(serverToggle);
    expect(serverToggle.getAttribute("aria-expanded")).toBe("true");
    expect(useUiStateStore.getState().projectExpandedById[`general-host:${serverEnv}`]).toBe(true);
    await expect.element(screen.getByText(serverWorking.title, { exact: true })).toBeVisible();
    expect(serverHostLi.querySelector('[data-testid="sidebar-general-host-count"]')).toBeNull();
    expect(serverHostLi.querySelector('[data-testid="sidebar-general-host-summary"]')).toBeNull();

    // Collapsing the General folder shows aggregate rings on the folder header.
    await userEvent.click(generalToggle);
    expect(generalToggle.getAttribute("aria-expanded")).toBe("false");
    expect(generalToggle.querySelector('[role="img"][aria-label="1 needs input"]')).not.toBeNull();
  });

  it.each(["Automatic", "MacBook"])("routes General compose with %s", async (setting) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });
    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-macbook");
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      defaultEnvironmentId: setting === "Automatic" ? null : macEnv,
    });

    const automatic = setting === "Automatic";
    const defaultEnv = automatic ? serverEnv : macEnv;
    const otherEnv = automatic ? macEnv : serverEnv;
    const serverGeneral: Project = {
      ...project("general-server-default"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      title: "General",
    };
    const macGeneral: Project = {
      ...project("general-mac-default"),
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      title: "General",
    };
    const sharedRepo = {
      canonicalKey: "github.com/uitgwilliams/shared-app",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/uitgwilliams/shared-app.git",
      },
      displayName: "uitgwilliams/shared-app",
    };
    const serverApp: Project = {
      ...project("shared-app-server"),
      environmentId: serverEnv,
      title: "shared-app",
      repositoryIdentity: sharedRepo,
    };
    const macApp: Project = {
      ...project("shared-app-mac"),
      environmentId: macEnv,
      title: "shared-app",
      repositoryIdentity: sharedRepo,
    };
    const serverThread = makeThreadFixture({
      id: ThreadId.make("default-setting-server-chat"),
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Server General chat",
      updatedAt: "2026-11-30T19:00:00.000Z",
    });
    const macThread = makeThreadFixture({
      id: ThreadId.make("default-setting-mac-chat"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Mac General chat",
      updatedAt: "2026-11-30T18:55:00.000Z",
    });
    const serverAppThread = makeThreadFixture({
      id: ThreadId.make("default-setting-server-app-chat"),
      environmentId: serverEnv,
      projectId: serverApp.id,
      title: "Server app task",
      updatedAt: "2026-11-30T18:50:00.000Z",
    });
    const macAppThread = makeThreadFixture({
      id: ThreadId.make("default-setting-mac-app-chat"),
      environmentId: macEnv,
      projectId: macApp.id,
      title: "Mac app task",
      updatedAt: "2026-11-30T18:45:00.000Z",
    });

    const handleNewThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: serverThread,
      defaultProjectRef: scopeProjectRef(serverEnv, serverGeneral.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(serverEnv, serverThread.id),
    });
    stack.defer(() => vi.mocked(useHandleNewThread).mockRestore());
    vi.mocked(useLocalEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(useLocalEnvironmentId).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([macEnv, serverEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral, macGeneral, serverApp, macApp]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      serverThread,
      macThread,
      serverAppThread,
      macAppThread,
    ]);

    using _projects = stubAppAtom(environmentProjects.projectsAtom, [
      serverGeneral,
      macGeneral,
      serverApp,
      macApp,
    ]);
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [
      macEnv,
      serverEnv,
    ]);
    using _local = stubAppAtom(localEnvironmentIdAtom, macEnv);
    using _configs = stubAppAtom(
      environmentPresentations.serverConfigsAtom,
      new Map([
        [
          serverEnv,
          {
            environment: { platform: { machine: "server" }, capabilities: {} },
          } as EnvironmentServerConfig,
        ],
        [
          macEnv,
          {
            environment: { platform: { machine: "laptop" }, capabilities: {} },
          } as EnvironmentServerConfig,
        ],
      ]),
    );

    using _identities = stubAppAtom(environmentSummaries.identitiesAtom, [
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <div className="flex w-72 min-w-0 flex-col overflow-hidden">
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const hostHeaders = [
      ...screen.container.querySelectorAll<HTMLElement>(
        '[data-testid="sidebar-general-host-header"]',
      ),
    ];
    expect(hostHeaders.map((header) => header.getAttribute("data-environment-id"))).toEqual([
      defaultEnv,
      otherEnv,
    ]);

    await screen.getByRole("button", { name: "New thread in General" }).click({ force: true });
    expect(handleNewThread).toHaveBeenLastCalledWith(
      scopeProjectRef(defaultEnv, automatic ? serverGeneral.id : macGeneral.id),
    );

    const otherHost = hostHeaders[1]!;
    await userEvent.hover(otherHost.querySelector("button[data-sidebar-row]")!);
    const hostCompose = screen.getByRole("button", {
      name: automatic ? "New thread on MacBook" : "New thread on Server",
    });
    await expect.element(hostCompose).toBeEnabled();
    await hostCompose.click();
    expect(handleNewThread).toHaveBeenLastCalledWith(
      scopeProjectRef(otherEnv, automatic ? macGeneral.id : serverGeneral.id),
    );

    const macRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(macEnv, macAppThread.id))}"]`,
    )!;
    const serverRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(serverEnv, serverAppThread.id))}"]`,
    )!;
    expect(macRow.querySelector('[role="img"][aria-label="MacBook"]')).toBeNull();
    expect(serverRow.querySelector('[role="img"][aria-label="Server"]')).toBeNull();
  });

  it("creates scratch on the reachable fallback host when the sole active General host is offline", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const { projectExpandedById } = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState({ projectExpandedById });
      __setClientSettingsForTests(previousSettings);
    });

    const serverEnv = EnvironmentId.make("env-server-offline");
    const macEnv = EnvironmentId.make("env-mac-fallback");
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      defaultEnvironmentId: serverEnv,
    });

    const serverGeneral: Project = {
      ...project("general-server-offline"),
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      title: "General",
      isScratch: true,
    };
    const serverThread = makeThreadFixture({
      id: ThreadId.make("offline-default-general-chat"),
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Offline default general chat",
      updatedAt: "2026-11-30T19:00:00.000Z",
    });
    const createdMacProjectId = ProjectId.make("general-mac-created");

    const show = vi.fn().mockResolvedValue("new-thread");
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    stack.defer(() => vi.mocked(readLocalApi).mockRestore());
    const handleNewThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: serverThread,
      defaultProjectRef: scopeProjectRef(serverEnv, serverGeneral.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(serverEnv, serverThread.id),
    });
    stack.defer(() => vi.mocked(useHandleNewThread).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([macEnv]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: serverEnv, label: "Server" },
      { environmentId: macEnv, label: "MacBook" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    vi.mocked(useEnvironmentMachines).mockReturnValue(
      new Map([
        [serverEnv, "server" as const],
        [macEnv, "laptop" as const],
      ]),
    );
    stack.defer(() => vi.mocked(useEnvironmentMachines).mockRestore());
    const configs = new Map([
      [
        macEnv,
        {
          scratchWorkspaceRoot: "/Users/gwilliams/general",
          environment: { capabilities: {}, platform: { machine: "laptop" } },
        } as EnvironmentServerConfig,
      ],
    ]);
    vi.mocked(useServerConfigs).mockReturnValue(configs);
    stack.defer(() => vi.mocked(useServerConfigs).mockRestore());
    const openScratchSpy = vi.mocked(runAtomCommand).mockResolvedValue({
      _tag: "Success",
      value: { environmentId: macEnv, id: createdMacProjectId },
    } as never);
    stack.defer(() => openScratchSpy.mockRestore());
    vi.mocked(useProjects).mockReturnValue([serverGeneral]);
    vi.mocked(useQuietThreadShells).mockReturnValue([serverThread]);

    using _projects = stubAppAtom(environmentProjects.projectsAtom, [serverGeneral]);
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [macEnv]);
    using _configs = stubAppAtom(environmentPresentations.serverConfigsAtom, configs);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );

    const generalCompose = screen.getByRole("button", { name: "New thread in General" });
    await expect.element(generalCompose).toBeEnabled();
    await generalCompose.click({ force: true });

    await vi.waitFor(() =>
      expect(openScratchSpy).toHaveBeenCalledWith(
        appAtomRegistry,
        projectEnvironment.openScratch,
        { environmentId: macEnv, input: {} },
        expect.anything(),
      ),
    );
    await vi.waitFor(() =>
      expect(handleNewThread).toHaveBeenCalledWith(scopeProjectRef(macEnv, createdMacProjectId)),
    );

    screen
      .getByRole("button", { name: /^General\b/ })
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(
      show.mock.calls[0]?.[0]?.find((item: { id: string }) => item.id === "new-thread"),
    ).toEqual({ id: "new-thread", label: "New thread" });
    await vi.waitFor(() => expect(handleNewThread).toHaveBeenCalledTimes(2));
    expect(handleNewThread).toHaveBeenLastCalledWith(scopeProjectRef(macEnv, createdMacProjectId));
  });
});

describe("ordinary thread subagents in the sidebar", () => {
  it.each(["single General", "multi General", "Project"] as const)(
    "aligns parents and leaf threads and nests workers in %s",
    async (layout) => {
      await using _viewport = await useDesktopViewport();
      using stack = new DisposableStack();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      stack.defer(() => style.remove());
      const previousSettings = getClientSettings();
      const { projectExpandedById, threadLastVisitedAtById } = useUiStateStore.getState();
      stack.defer(() => {
        useUiStateStore.setState({ projectExpandedById, threadLastVisitedAtById });
        __setClientSettingsForTests(previousSettings);
      });
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
      const folder =
        layout === "Project"
          ? project("BitLocker")
          : { ...project("General"), workspaceRoot: "/home/test/general" };
      const local = folder.environmentId;
      const remote = EnvironmentId.make("remote-general");
      const otherFolder = {
        ...folder,
        id: ProjectId.make("other-general"),
        environmentId: remote,
      };
      vi.mocked(usePrimaryEnvironmentId).mockReturnValue(local);
      vi.mocked(useConnectedEnvironmentIds).mockReturnValue(
        layout === "multi General" ? [local, remote] : [local],
      );
      vi.mocked(useEnvironmentIdentities).mockReturnValue([
        { environmentId: local, label: "Local" },
        { environmentId: remote, label: "Remote" },
      ]);
      stack.defer(() => {
        vi.mocked(usePrimaryEnvironmentId).mockRestore();
        vi.mocked(useConnectedEnvironmentIds).mockRestore();
        vi.mocked(useEnvironmentIdentities).mockRestore();
      });
      const parent = {
        ...threadShell(folder.id, 901),
        title: "David Rio 343649",
        hasPendingUserInput: true,
      };
      const leaf = {
        ...threadShell(folder.id, 902),
        title: "Sibling thread",
        hasPendingUserInput: true,
      };
      const olderProjectThreads = Array.from({ length: 9 }, (_, index) => ({
        ...threadShell(folder.id, 920 + index),
        title: `Older project chat ${index + 1}`,
        updatedAt: `2026-11-30T17:${50 - index}:00.000Z`,
      }));
      const workerFor = (owner: EnvironmentThreadShell, index: number, title: string) => ({
        ...threadShell(owner.projectId, index),
        title,
        delegatedFrom: {
          environmentId: owner.environmentId,
          threadId: owner.id,
          title: owner.title,
        },
      });
      const worker = { ...workerFor(parent, 903, "Completed worker"), hasPendingUserInput: true };
      const deep = workerFor(worker, 904, "Second level worker");
      const deepest = workerFor(deep, 905, "Third level worker");
      using _clock = fakeTimers({ now: new Date("2026-11-30T18:00:00.000Z") });
      const retainedBot = {
        ...threadShell(folder.id, 906),
        title: "Recent provider subagent",
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
        },
        source: { ...parent.source, creationSource: "provider" as const },
        updatedAt: "2026-11-30T17:58:00.000Z",
      };
      const extraWorkers = [907, 908, 909].map((id) => ({
        ...workerFor(parent, id, `Running worker ${id}`),
        blockedOnThreadWait: true,
        runtime: {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-11-30T18:00:00.000Z",
        },
      }));
      const otherHost = {
        ...threadShell(otherFolder.id, 910),
        environmentId: remote,
        title: "Remote thread",
      };
      const pmProject = project("pm-parity");
      const pm = { ...threadShell(pmProject.id, 911), title: "Sidebar PM", remoteWorking: true };
      const pmWorker = workerFor(pm, 912, "PM worker");
      const keyOf = (thread: EnvironmentThreadShell) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const parentKey = keyOf(parent);
      const pmKey = keyOf(pm);
      const routeReveal = { observedKey: null, pendingKey: null };
      const sidebar = (width = "w-72") => (
        <SidebarProvider>
          <div className={`flex ${width} min-w-0 flex-col overflow-hidden`}>
            <Sidebar routeReveal={routeReveal} />
          </div>
        </SidebarProvider>
      );
      vi.mocked(useProjects).mockReturnValue([
        folder,
        ...(layout === "multi General" ? [otherFolder] : []),
        { ...pmProject, leadThreadId: pm.id },
      ]);
      const shells = [
        ...extraWorkers,
        parent,
        leaf,
        worker,
        deep,
        deepest,
        retainedBot,
        pm,
        pmWorker,
        ...(layout === "Project" ? olderProjectThreads : []),
        ...(layout === "multi General" ? [otherHost] : []),
      ];
      vi.mocked(useQuietThreadShells).mockReturnValue(shells);
      vi.mocked(useThreadRouteTarget).mockReturnValue(null);
      useUiStateStore.getState().setProjectExpanded(`lead:${pmKey}`, true);

      await using screen = await render(sidebar());
      const row = (thread: EnvironmentThreadShell) =>
        screen.container.querySelector<HTMLElement>(
          `[data-thread-item] [data-sidebar-row="${keyOf(thread)}"]`,
        )!;
      const parentRow = row(parent);
      const parentTitle = screen
        .getByRole("button", { name: /^David Rio 343649,/ })
        .getByText(parent.title, { exact: true });
      const leafTitle = screen.getByText(leaf.title, { exact: true });
      expect(parentRow).toHaveAttribute("aria-expanded", "true");
      expect(row(worker)).toHaveAttribute("data-sidebar-parent", parentKey);
      expect(row(worker)).toHaveAttribute("data-nesting-depth", "2");
      expect(row(deepest)).toHaveAttribute("data-visual-depth", "3");
      expect(row(deepest).querySelector('[data-testid="subagent-depth-chip"]')).toHaveTextContent(
        "L4",
      );
      const parentIcon = parentRow.querySelector<SVGElement>(
        "[data-testid=sidebar-thread-marker] .lucide-message-circle",
      )!;
      const leafIcon = row(leaf).querySelector<SVGElement>(
        "[data-testid=sidebar-thread-marker] .lucide-message-circle",
      )!;
      expect(parentIcon.getBoundingClientRect().left).toBe(leafIcon.getBoundingClientRect().left);
      const pmMarker = row(pm).querySelector<HTMLElement>(
        '[role="img"][aria-label^="Project lead"]',
      )!;
      expect(parentIcon.getBoundingClientRect().left).toBe(pmMarker.getBoundingClientRect().left);
      expect(parentRow.closest("li")?.className).not.toContain("border-s");
      expect(row(worker).getBoundingClientRect().left + 8).toBe(
        parentIcon.getBoundingClientRect().left + 5,
      );
      expect(row(worker).closest("li")?.querySelectorAll(".border-s")).toHaveLength(0);
      expect(parentTitle.element().getBoundingClientRect().left).toBe(
        leafTitle.element().getBoundingClientRect().left,
      );
      expect(row(pmWorker)).toHaveAttribute("data-sidebar-parent", pmKey);
      expect(row(pm)).not.toHaveAttribute("data-aggregate-title-slot");
      if (layout !== "Project") {
        expect(parentTitle.element()).not.toHaveAttribute("data-slot", "tooltip-trigger");
        return;
      }

      const tenthThread = screen.getByText("Older project chat 8", { exact: true });
      const eleventhThread = screen.getByText("Older project chat 9", { exact: true });
      await expect.element(tenthThread).toBeVisible();
      await expect.element(eleventhThread).not.toBeInTheDocument();
      const folderMore = screen.getByRole("button", { name: "Show 1 more", exact: true });
      const folderMoreItem = folderMore.element().closest("li")!;
      expect(folderMoreItem.className).not.toContain("border-s");
      expect(folderMore.element().getBoundingClientRect().left).toBe(
        row(leaf).getBoundingClientRect().left,
      );
      await folderMore.click();
      await expect.element(eleventhThread).toBeVisible();
      const folderLess = screen.getByRole("button", { name: "Show less", exact: true });
      const folderLessItem = folderLess.element().closest("li")!;
      expect(folderLessItem.className).not.toContain("border-s");
      expect(folderLess.element().getBoundingClientRect().left).toBe(
        row(leaf).getBoundingClientRect().left,
      );
      await folderLess.click();
      await expect.element(eleventhThread).not.toBeInTheDocument();

      using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
      const toggle = () =>
        parentRow.querySelector<HTMLButtonElement>("[data-sidebar-expand-toggle]")!;
      expect(getComputedStyle(toggle()).opacity).toBe("1");
      await parentTitle.hover();
      expect(getComputedStyle(toggle()).opacity).toBe("1");
      expect(getComputedStyle(parentIcon).visibility).toBe("visible");
      await screen.getByRole("button", { name: "Collapse subagents", exact: true }).click();
      expect(navigate).not.toHaveBeenCalled();
      expect(useUiStateStore.getState().projectExpandedById[`subagents:${parentKey}`]).toBe(false);
      expect(row(worker)).toBeNull();
      await screen.getByTestId("sidebar-subagent-summary").click();
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.getByTestId("sidebar-subagent-summary").query()).toBeNull();

      const more = screen.getByRole("button", { name: /^Show 2 more\b/ });
      expect(
        more.element().querySelector('[data-testid="sidebar-subagent-more-rings"]'),
      ).not.toBeNull();
      expect(
        parentRow.parentElement?.parentElement?.querySelectorAll(
          `[data-thread-item] [data-sidebar-parent="${parentKey}"]`,
        ),
      ).toHaveLength(3);
      await more.click();
      expect(row(retainedBot).querySelector('[data-testid="sidebar-row-provider"]')).not.toBeNull();
      expect(row(deep).querySelector('[data-testid="subagent-to-settle-chip"]')).not.toBeNull();
      await screen.getByRole("button", { name: "Show less", exact: true }).click();
      expect(row(retainedBot)).toBeNull();

      row(worker).focus();
      await userEvent.keyboard("{ArrowLeft}");
      expect(document.activeElement).toBe(parentRow);
      expect(getComputedStyle(toggle()).opacity).toBe("1");
      await userEvent.keyboard("{ArrowLeft}");
      expect(parentRow).toHaveAttribute("aria-expanded", "false");
      await userEvent.keyboard("{ArrowRight}");
      expect(parentRow).toHaveAttribute("aria-expanded", "true");
      await userEvent.keyboard("{ArrowLeft}");
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: scopeThreadRef(deepest.environmentId, deepest.id),
      });
      await screen.rerender(sidebar());
      expect(row(parent)).toHaveAttribute("aria-expanded", "false");
      expect(row(deepest)).toHaveAttribute("aria-current", "page");
      expect(row(worker)).toBeInTheDocument();
      expect(row(extraWorkers[0]!)).toBeNull();
      await parentTitle.click();
      expect(navigate).toHaveBeenCalledOnce();

      const wakeAt = "2026-11-30T17:56:00.000Z";
      vi.mocked(useThreadRouteTarget).mockReturnValue(null);
      vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(false);
      vi.mocked(useQuietThreadShells).mockReturnValue(
        shells.map((thread) =>
          thread === parent
            ? {
                ...parent,
                hasPendingUserInput: false,
                snoozedAt: "2026-11-30T17:55:00.000Z",
                snoozedUntil: wakeAt,
              }
            : thread,
        ),
      );
      await screen.rerender(sidebar());
      await screen.getByRole("button", { name: "Dismiss Woke notification", exact: true }).click();
      expect(useUiStateStore.getState().threadLastVisitedAtById[parentKey]).toBe(wakeAt);
      expect(navigate).toHaveBeenCalledOnce();
      expect(row(parent)).toHaveAttribute("aria-expanded", "false");

      const finishedWorkers = Array.from({ length: 5 }, (_, index) => {
        const id = 913 + index;
        return {
          ...workerFor(parent, id, `Finished worker ${id}`),
          latestRun: {
            runId: `run-${id}` as never,
            status: index < 2 ? ("failed" as const) : ("completed" as const),
            requestedAt: "2026-11-30T17:50:00.000Z",
            startedAt: "2026-11-30T17:50:00.000Z",
            completedAt: "2026-11-30T17:55:00.000Z",
            assistantMessageId: null,
          },
        };
      });
      vi.mocked(useQuietThreadShells).mockReturnValue([parent, ...finishedWorkers]);
      await screen.rerender(sidebar("w-56"));
      const summary = screen.getByTestId("sidebar-subagent-summary");
      const counts = summary.getByRole("img", { name: "2 failed, 3 done" });
      await expect.element(counts).toBeVisible();
      await parentTitle.hover();
      await expect.element(counts).toBeVisible();

      await summary.click();
      const child = finishedWorkers[0]!;
      const settleChip = () =>
        row(child).querySelector<HTMLElement>('[data-testid="subagent-to-settle-chip"]')!;
      expect(row(child)).toHaveAttribute("data-nesting-depth", "2");
      expect(settleChip()).toHaveTextContent("to settle");
      expect(getComputedStyle(settleChip()).display).toBe("none");
      await screen.rerender(sidebar("w-96"));
      expect(getComputedStyle(settleChip()).display).not.toBe("none");
    },
  );
});

describe("sidebar thread group collapse", () => {
  // regression: #51884 toggling a group in Snoozed collapsed the same group in Active above it
  it("expands a group in Snoozed without collapsing it in Active", async () => {
    using stack = new DisposableStack();
    for (const key of ["t3code:sidebar:collapsed-groups", "t3code:sidebar:snoozed-expanded"]) {
      const previous = window.localStorage.getItem(key);
      stack.defer(() =>
        previous === null
          ? window.localStorage.removeItem(key)
          : window.localStorage.setItem(key, previous),
      );
    }
    window.localStorage.removeItem("t3code:sidebar:collapsed-groups");
    window.localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");

    const proj = project("t3code");
    const group = { id: "shared-group", name: "Shared Group" };
    const thread = (id: string, snoozed: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        group,
        ...(snoozed
          ? { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil: "2099-01-01T00:00:00.000Z" }
          : {}),
      });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("active-1", false),
      thread("active-2", false),
      thread("snoozed-1", true),
      thread("snoozed-2", true),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("sidebar list hover", () => {
  it("settles after leaving without rendering for pointer changes", async () => {
    const hover = createSidebarListHover();
    let renders = 0;
    function Content({ reversed }: { reversed: boolean }) {
      renders++;
      const groups = new Map([
        ["pms", (reversed ? ["b", "a"] : ["a", "b"]).map((key) => ({ key }))],
      ]);
      const order = useSidebarOrder(groups, hover, "attention");
      return (
        <div data-testid="order">
          {order
            .get("pms")
            ?.displayed.map(({ key }) => key)
            .join("")}
        </div>
      );
    }
    await using screen = await render(<Content reversed={false} />);
    using _timers = fakeTimers();
    await act(() => {
      hover.set(true);
    });
    await screen.rerender(<Content reversed />);
    await expect.element(screen.getByTestId("order")).toHaveTextContent("ab");
    const before = renders;
    await act(() => {
      hover.set(false);
    });
    expect(renders).toBe(before);
    await act(() => {
      vi.advanceTimersByTime(10_000);
    });
    await expect.element(screen.getByTestId("order")).toHaveTextContent("ba");

    await screen.rerender(<Content reversed={false} />);
    await act(() => {
      hover.set(true);
      vi.advanceTimersByTime(10_000);
    });
    await expect.element(screen.getByTestId("order")).toHaveTextContent("ba");
    await act(() => {
      hover.set(false);
    });
    await expect.element(screen.getByTestId("order")).toHaveTextContent("ab");
  });

  it("tracks only the list, avoids parent renders, and clears on hide or unmount", async () => {
    const hover = createSidebarListHover();
    let renders = 0;
    function Content({ show }: { show: boolean }) {
      renders++;
      const { setOpen, setOpenMobile } = useSidebar();
      return (
        <>
          <button
            onClick={() => {
              setOpen(true);
              setOpenMobile(true);
            }}
          >
            Open sidebar
          </button>
          <button
            onClick={() => {
              setOpen(false);
              setOpenMobile(false);
            }}
          >
            Close sidebar
          </button>
          <div data-testid="header">Header</div>
          {show && (
            <SidebarListHoverGroup hover={hover} data-testid="list">
              List
            </SidebarListHoverGroup>
          )}
        </>
      );
    }
    const content = (show: boolean) => (
      <SidebarProvider>
        <Content show={show} />
      </SidebarProvider>
    );
    await using screen = await render(content(true));
    await screen.getByRole("button", { name: "Open sidebar" }).click();
    const enter = (element: Element) =>
      element.dispatchEvent(
        new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }),
      );
    await act(() => {
      enter(screen.getByTestId("header").element());
    });
    expect(hover.hovering).toBe(false);
    const before = renders;
    await act(() => {
      enter(screen.getByTestId("list").element());
    });
    expect(hover.hovering).toBe(true);
    expect(renders).toBe(before);
    await screen.getByRole("button", { name: "Close sidebar" }).click();
    expect(hover.hovering).toBe(false);
    await act(() => {
      enter(screen.getByTestId("list").element());
    });
    expect(hover.hovering).toBe(true);
    await screen.rerender(content(false));
    expect(hover.hovering).toBe(false);
  });
});

describe("sidebar thread group rows", () => {
  // regression: #62559 grouped rows drew the project icon after the layout hid it
  it("hides the project icon on a grouped row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("grouped-thread"),
        title: "Grouped thread",
        group: { id: "icon-group", name: "Icon group" },
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const groupedRow = () =>
      screen.container.querySelector<HTMLElement>('[data-testid="sidebar-row-outline"]');
    await expect.poll(groupedRow).not.toBeNull();

    expect(groupedRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

describe("sidebar thread hover card", () => {
  it("lays a right-to-left machine name out right to left", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const machineName = "حاسوب المكتب الرئيسي في الطابق الثاني";
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(activeProject.id, 0)]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: activeProject.environmentId, label: machineName },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    await userEvent.hover(screen.getByText("Thread 0").first());

    const cardLine = () =>
      Array.from(document.querySelectorAll('[data-slot="tooltip-popup"] .truncate')).find(
        (element) => element.textContent === machineName,
      );
    await expect.poll(() => cardLine()?.getAttribute("dir")).toBe("rtl");
  });
});

describe("sidebar thread project name", () => {
  // regression: #57096 a thread in a repository's subfolder project showed the repository's name
  it("names a subfolder project, not its repository group, on the thread row", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example-org/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example-org/demo-repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "example-org",
      name: "demo-repo",
      displayName: "example-org/demo-repo",
      rootPath: "/projects/demo-repo",
    };
    const root = {
      ...project("demo-repo"),
      workspaceRoot: "/projects/demo-repo",
      repositoryIdentity,
    };
    const storefront = {
      ...project("storefront"),
      workspaceRoot: "/projects/demo-repo/apps/storefront",
      repositoryIdentity,
    };
    vi.mocked(useProjects).mockReturnValue([root, storefront]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(storefront.id, 0)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Thread 0, storefront" }))
      .toBeInTheDocument();
  });
});
