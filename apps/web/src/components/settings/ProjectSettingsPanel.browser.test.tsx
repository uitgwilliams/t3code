import { RegistryContext } from "@effect/atom-react";
import { Profiler } from "react";
import type {
  DeleteProjectInput,
  UpdateProjectInput,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import { stubAppAtom } from "../../../test/stubAppAtom";
import { environmentCatalog } from "../../connection/catalog";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { threadEnvironment } from "../../state/threads";
import type { Project } from "../../types";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const state = vi.hoisted(() => ({
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  projects: [] as Project[],
  update:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: UpdateProjectInput;
      }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
    >(),
  delete:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: DeleteProjectInput;
      }) => Promise<AsyncResult.Success<void>>
    >(),
  confirm: vi.fn<() => Promise<boolean>>(),
  releaseUploads: vi.fn(),
  clearDraft: vi.fn(),
  toast: vi.fn(),
  refreshFavicon: vi.fn(),
  candidateScan: vi.fn(),
}));

// Session grants come from the server; each test drives them through these atoms.
vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => ({
      ...actual.createEnvironmentSessionAtoms(...args),
      sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
    })) as typeof actual.createEnvironmentSessionAtoms,
  };
});
vi.mock(import("../../state/assets"), async (original) => ({
  ...(await original()),
  refreshProjectFaviconUrl: state.refreshFavicon,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments })) as never,
  readEnvironment: ((id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id) ?? null) as never,
  usePrimaryEnvironmentId: () => primaryId,
}));
vi.mock(import("~/state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useProjects: (() => state.projects) as never,
    useQuietThreadShells: (...args: Parameters<typeof actual.useQuietThreadShells>) => {
      state.candidateScan();
      return actual.useQuietThreadShells(...args);
    },
    readThreadShells: () => [],
    useServerConfigs: (() =>
      new Map(
        environments.map((environment) => [environment.environmentId, environment.serverConfig]),
      )) as never,
    useProjectOrganizationEnvironmentIds: (() =>
      new Set(
        environments
          .filter(
            (environment) =>
              environment.serverConfig?.environment.capabilities.projectOrganization === true,
          )
          .map((environment) => environment.environmentId),
      )) as never,
    waitForProjectRemoval: async () => true,
  };
});
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      update: { ...actual.projectEnvironment.update, label: "update" },
      delete: "delete",
    } as unknown as typeof actual.projectEnvironment,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: "update" } | "delete") =>
    state[typeof command === "string" ? command : command.label]) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS) as never,
}));
vi.mock(import("~/localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ dialogs: { confirm: state.confirm } })) as never,
}));
vi.mock(import("~/lib/composerDraftUploads"), async (original) => ({
  ...(await original()),
  releaseProjectDraftUploads: state.releaseUploads,
}));
// No toaster is mounted in these tests; the guard's error toast is read at this seam.
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});
// These sections have separate data sources and their own tests.
vi.mock(import("./ProjectDefaultsSettings"), async (original) => ({
  ...(await original()),
  ProjectDefaultsSettings: (() => null) as never,
}));
vi.mock(import("./ProjectActionsSettings"), async (original) => ({
  ...(await original()),
  ProjectActionsSettings: (() => <div data-testid="project-actions" />) as never,
}));

vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: () => missingProjectFile,
}));

import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { ProjectsSettings } from "./ProjectsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const instanceId = ProviderInstanceId.make("codex");
const environments = [primaryId, remoteId].map((environmentId) => ({
  environmentId,
  label: environmentId,
  connection: { phase: "connected" },
  serverConfig: {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    settings: DEFAULT_SERVER_SETTINGS,
    environment: { platform: { machine: "server" }, capabilities: { projectOrganization: true } },
  },
}));
const session = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  scopes,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
});
const writable = () => AsyncResult.success(session([AuthOrchestrationOperateScope]));
const missingProjectFile = Atom.make(AsyncResult.initial<never, never>());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  vi.clearAllMocks();
  state.sessions.clear();
  for (const id of [primaryId, remoteId])
    state.sessions.set(id, Atom.make<SessionResult>(writable()).pipe(Atom.keepAlive));
  state.projects = [primaryId, remoteId].map((environmentId) => ({
    id: ProjectId.make(`project-${environmentId}`),
    environmentId,
    title: "Shared repo",
    workspaceRoot: `/work/${environmentId}`,
    repositoryIdentity: {
      canonicalKey: "github.com/example/shared-repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    },
    defaultModelSelection: { instanceId, model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  }));
  state.update.mockImplementation(async ({ environmentId, input }) => {
    const { projectId, ...updates } = input;
    const patch = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ) as Partial<Project>;
    state.projects = state.projects.map((project) =>
      project.environmentId === environmentId && project.id === projectId
        ? { ...project, ...patch }
        : project,
    );
    return AsyncResult.success(undefined);
  });
  state.delete.mockResolvedValue(AsyncResult.success(undefined));
  state.confirm.mockResolvedValue(true);
  useComposerDraftStore.setState({ clearProjectDraftThreadId: state.clearDraft });
}

function projectKey() {
  return buildSidebarProjectSnapshots({
    projects: state.projects,
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: primaryId,
    resolveEnvironmentLabel: (id) => id,
  })[0]!.projectKey;
}

async function mountPanel(
  search: Omit<SettingsScopeSearch, "project"> = {},
  onRender?: () => void,
) {
  const key = projectKey();
  const rootRoute = createRootRoute();
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const projectsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "projects",
    component: () => (
      <Profiler id="project-settings" onRender={() => onRender?.()}>
        <ProjectSettingsPanel
          projectKey={key}
          environmentId={search.machine ? EnvironmentId.make(search.machine) : null}
          checkoutKey={search.checkout ?? null}
        />
      </Profiler>
    ),
  });
  const query = new URLSearchParams({ project: key });
  for (const [name, value] of Object.entries(search)) {
    if (value !== undefined) query.set(name, value);
  }
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute.addChildren([projectsRoute])]),
    history: createMemoryHistory({ initialEntries: [`/settings/projects?${query}`] }),
  });
  await router.load();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    // The panel's own route tree validates settings search params, which the default router lacks.
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    ),
  );
  await vi.waitFor(() => expect(nameInput(screen)).not.toBeNull());
  stack.move();
  return { ...screen, router };
}

async function mountSettings(search: SettingsScopeSearch) {
  const searchParams = new URLSearchParams(
    Object.entries(search).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  );
  const route = createRootRoute({
    validateSearch: validateSettingsScopeSearch,
    component: () => (
      <SettingsScopeProvider
        search={route.useSearch()}
        onChange={(next) => void router.navigate({ to: "/settings/projects", search: () => next })}
      >
        <ProjectsSettings />
      </SettingsScopeProvider>
    ),
  });
  const router = createRouter({
    routeTree: route,
    history: createMemoryHistory({
      initialEntries: [`/settings/projects?${searchParams.toString()}`],
    }),
  });
  await router.load();
  // The settings route tree above validates scope search params, which the default router lacks.
  const screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  return { ...screen, router };
}

const nameInput = (screen: Screen) =>
  screen.container.querySelector<HTMLInputElement>('[aria-label="Project name"]')!;
const removeCheckout = (screen: Screen, root: string) =>
  screen.container.querySelector<HTMLButtonElement>(`[aria-label="Remove checkout ${root}"]`)!;
const removeAll = (screen: Screen) =>
  [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Remove all entries"),
  )!;

async function grant(id: EnvironmentId, result: SessionResult) {
  await act(async () => appAtomRegistry.set(state.sessions.get(id)!, result));
}

async function rename(screen: Screen, title: string) {
  await userEvent.fill(nameInput(screen), title);
  await userEvent.keyboard("{Enter}");
}

// The recheck reports the denial by toast; seeing it proves the recheck ran.
async function expectProjectAccessDeniedToast(title: string) {
  await vi.waitFor(() =>
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title,
        description: "This connection cannot change projects in remote.",
      }),
    ),
  );
  expect(state.toast).toHaveBeenCalledOnce();
}

describe("project organization", () => {
  it("archives the checkout on every machine while one machine is picked", async () => {
    setup();
    await using _screen = await mountPanel({ machine: primaryId });
    await userEvent.click(page.getByRole("button", { name: "Archive" }));
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(
      state.update.mock.calls.map(([request]) => [request.environmentId, request.input.archived]),
    ).toEqual([
      [primaryId, true],
      [remoteId, true],
    ]);
  });
});

describe("project settings permissions", () => {
  it("disables shared edits when any member lacks project access", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([AuthSettingsWriteScope])));
    await using screen = await mountPanel();

    expect(nameInput(screen).disabled).toBe(true);
    expect(removeAll(screen).disabled).toBe(true);
    expect(screen.container.textContent).toContain(
      "Shared settings require permission to change every checkout in this group.",
    );
    expect(state.update).not.toHaveBeenCalled();
  });

  it("renames every member when all have project access without settings access", async () => {
    setup();
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update.mock.calls.map(([request]) => request.environmentId)).toEqual([
      primaryId,
      remoteId,
    ]);
    expect(nameInput(screen).value).toBe("Renamed");
  });

  it("stops before the next member if its grant is revoked during an earlier update", async () => {
    setup();
    const firstUpdate = deferred<AsyncResult.Success<void>>();
    state.update.mockReturnValueOnce(firstUpdate.promise);
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      firstUpdate.resolve(AsyncResult.success(undefined));
      await firstUpdate.promise;
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update.mock.calls[0]![0].environmentId).toBe(primaryId);
  });

  it("disables removal for a checkout whose project grant is missing", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    expect(removeCheckout(screen, "/work/remote").disabled).toBe(true);
    expect(removeCheckout(screen, "/work/primary").disabled).toBe(false);
  });

  it("removes a writable checkout while removal of the mixed group stays denied", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    const initialHref = screen.router.state.location.href;
    expect(removeAll(screen).disabled).toBe(true);

    await userEvent.click(removeCheckout(screen, "/work/primary"));
    await vi.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    expect(state.delete).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { projectId: state.projects[0]!.id, force: true },
    });
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    expect(state.clearDraft).toHaveBeenCalledOnce();
    expect(screen.router.state.location.href).toBe(initialHref);
  });

  it("does not navigate when removal finishes after leaving for another project", async () => {
    setup();
    state.projects = [state.projects[0]!];
    const deletion = deferred<AsyncResult.Success<void>>();
    state.delete.mockReturnValueOnce(deletion.promise);
    await using screen = await mountPanel();

    await userEvent.click(page.getByRole("button", { name: "Remove project" }));
    await vi.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    await screen.router.navigate({ to: "/settings/projects", search: { project: "another" } });
    await act(async () => deletion.resolve(AsyncResult.success(undefined)));

    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: "another" }),
    );
  });

  it("moves a draft on the removed checkout to a remaining checkout of the group", async () => {
    setup();
    const draftId = DraftId.make("draft-handed-off");
    const [primaryProject, remoteProject] = state.projects;
    const drafts = useComposerDraftStore.getState();
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(primaryId, primaryProject!.id),
      draftId,
    );
    // "Add to another machine" hands the open draft to the new checkout this way.
    drafts.setDraftThreadContext(draftId, {
      projectRef: scopeProjectRef(remoteId, remoteProject!.id),
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
    });
    drafts.setPrompt(draftId, "keep this prompt");
    const groupDraftId = DraftId.make("draft-in-group");
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(remoteId, remoteProject!.id),
      groupDraftId,
      { group: { id: "release", name: "Release work" } },
    );
    drafts.setPrompt(groupDraftId, "keep this group prompt");
    await using screen = await mountPanel();

    await userEvent.click(removeCheckout(screen, "/work/remote"));
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());

    for (const [id, prompt] of [
      [draftId, "keep this prompt"],
      [groupDraftId, "keep this group prompt"],
    ] as const) {
      expect(useComposerDraftStore.getState().getDraftSession(id)).toMatchObject({
        environmentId: primaryId,
        projectId: primaryProject!.id,
      });
      expect(useComposerDraftStore.getState().getComposerDraft(id)?.prompt).toBe(prompt);
    }
  });

  it("rechecks every removal target after confirmation before deleting or clearing drafts", async () => {
    setup();
    const confirmed = deferred<boolean>();
    state.confirm.mockReturnValueOnce(confirmed.promise);
    await using screen = await mountPanel();
    await userEvent.click(removeAll(screen));
    expect(state.confirm).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      confirmed.resolve(true);
      await confirmed.promise;
    });
    await expectProjectAccessDeniedToast("Failed to remove project");
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.releaseUploads).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
  });

  it("does not save an edit whose grant was revoked mid-edit, and recovers when restored", async () => {
    setup();
    await using screen = await mountPanel();
    await userEvent.fill(nameInput(screen), "Renamed");
    await grant(remoteId, AsyncResult.success(session([])));
    // Chromium takes focus off a newly disabled input without firing blur. Send the
    // focusout so the save attempt runs and hits the same recheck as a real blur.
    await act(async () => {
      nameInput(screen).dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).not.toHaveBeenCalled();
    expect(nameInput(screen).disabled).toBe(true);

    await grant(remoteId, writable());
    expect(nameInput(screen).disabled).toBe(false);
    await rename(screen, "Recovered");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(nameInput(screen).value).toBe("Recovered");
  });

  it.each([
    ["loading", () => AsyncResult.initial<AuthSessionState, Error>(), false],
    [
      "failed",
      () => AsyncResult.failure<AuthSessionState, Error>(Cause.fail(new Error("Disconnected"))),
      false,
    ],
    ["refreshing", () => AsyncResult.waiting(writable()), true],
  ] as const)(
    "uses the current grant while a member's session is %s",
    async (_state, result, allowed) => {
      setup();
      await grant(remoteId, result());
      await using screen = await mountPanel();
      expect(nameInput(screen).disabled).toBe(!allowed);
      if (!allowed) return;
      await rename(screen, "Renamed");
      expect(state.update).toHaveBeenCalledTimes(2);
    },
  );
});

describe("project settings scope", () => {
  it("lists only the selected environment's projects and keeps it when one is opened", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    state.projects = [
      primaryProject!,
      {
        ...remoteProject!,
        title: "Remote only",
        repositoryIdentity: null,
      },
    ];
    await using screen = await mountSettings({ machine: primaryId });

    await expect.element(page.getByRole("button", { name: /^Shared repo/ })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /^Remote only/ }))
      .not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: /^Shared repo/ }));
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({
        project: projectKey(),
        machine: primaryId,
      }),
    );
  });

  it("reaches each checkout on one environment and returns to all of them", async () => {
    setup();
    const [first] = state.projects;
    state.projects = [
      { ...first!, id: ProjectId.make("clone-a"), workspaceRoot: "/work/clone-a" },
      { ...first!, id: ProjectId.make("clone-b"), workspaceRoot: "/work/clone-b" },
    ];
    const key = projectKey();
    await using screen = await mountSettings({ project: key, machine: primaryId });

    await userEvent.click(page.getByRole("button", { name: "Checkout scope: All checkouts" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /clone-b/ }));

    await expect
      .element(page.getByRole("button", { name: "Checkout scope: clone-b" }))
      .toBeVisible();
    expect(screen.router.state.location.search).toMatchObject({
      project: key,
      machine: primaryId,
      checkout: expect.stringContaining("clone-b"),
    });

    await userEvent.click(page.getByRole("button", { name: "Checkout scope: clone-b" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "All checkouts" }));

    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: key, machine: primaryId }),
    );
  });
});

const SHELL_TIME = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

function makeThreadShell(
  id: string,
  projectId: ProjectId,
  title: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId,
    title,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    lastErrorClass: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_TIME,
    updatedAt: SHELL_TIME,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeSnapshot(threads: ReadonlyArray<OrchestrationV2ThreadShell>) {
  return { threads } as unknown as OrchestrationV2ShellSnapshot;
}

function seedLeadThreads(input: {
  primary: ReadonlyArray<OrchestrationV2ThreadShell>;
  remote?: ReadonlyArray<OrchestrationV2ThreadShell>;
}) {
  using stack = new DisposableStack();
  const catalog = stack.use(
    stubAppAtom(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map(
        [primaryId, remoteId].map((environmentId) => [
          environmentId,
          {
            target: { _tag: "PrimaryConnectionTarget", environmentId, label: environmentId },
            profile: Option.none(),
            enabled: true,
          } as never,
        ]),
      ),
    }),
  );
  const primary = stack.use(
    stubAppAtom(threadEnvironment.snapshotAtom(primaryId), makeSnapshot(input.primary)),
  );
  const remote = stack.use(
    stubAppAtom(threadEnvironment.snapshotAtom(remoteId), makeSnapshot(input.remote ?? [])),
  );
  const resources = stack.move();
  return {
    setPrimary: async (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      await act(async () => primary.set(makeSnapshot(threads)));
    },
    setPrimarySync: (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      primary.set(makeSnapshot(threads));
    },
    setRemote: async (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      await act(async () => remote.set(makeSnapshot(threads)));
    },
    catalog,
    [Symbol.dispose]() {
      resources.dispose();
    },
  };
}

const leadTrigger = (screen: Screen, environment: EnvironmentId) =>
  screen.container.querySelector<HTMLButtonElement>(
    `[aria-label="Lead thread on ${environment}"]`,
  )!;

describe("lead thread picker", () => {
  it("skips candidate scans while pickers are closed and unfocused, while keeping closed lead labels live", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    const otherProjectId = ProjectId.make("project-other");
    const lead = makeThreadShell("lead-primary", primaryProject!.id, "Primary PM");
    const unrelated = makeThreadShell("unrelated-primary", primaryProject!.id, "Unrelated thread");
    const remoteThread = makeThreadShell("remote-thread", remoteProject!.id, "Remote thread");
    state.projects = [
      { ...primaryProject!, leadThreadId: lead.id },
      remoteProject!,
      {
        ...primaryProject!,
        id: otherProjectId,
        title: "Other repo",
        workspaceRoot: "/work/other",
        repositoryIdentity: null,
      },
    ];

    using seeded = seedLeadThreads({ primary: [lead, unrelated], remote: [remoteThread] });
    const onRender = vi.fn();
    await using screen = await mountPanel({}, onRender);

    expect(leadTrigger(screen, primaryId).textContent).toContain("Primary PM");
    expect(leadTrigger(screen, remoteId).textContent).toContain("None");
    expect(state.candidateScan).toHaveBeenCalledTimes(0);

    onRender.mockClear();
    await seeded.setPrimary([lead, { ...unrelated, title: "Unrelated edited" }]);
    expect(onRender).toHaveBeenCalledTimes(0);
    expect(state.candidateScan).toHaveBeenCalledTimes(0);

    const renamed = { ...lead, title: "Primary PM Renamed" };
    await seeded.setPrimary([renamed, unrelated]);
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).textContent).toContain("Primary PM Renamed"),
    );
    expect(onRender.mock.calls.length).toBeGreaterThan(0);
    expect(state.candidateScan).toHaveBeenCalledTimes(0);

    // Moving the lead to another project on the same environment keeps its title visible.
    const moved = { ...renamed, projectId: otherProjectId };
    await seeded.setPrimary([moved, unrelated]);
    expect(leadTrigger(screen, primaryId).textContent).toContain("Primary PM Renamed");
    expect(screen.container.textContent).not.toContain("Lead missing");
    expect(state.candidateScan).toHaveBeenCalledTimes(0);

    // Archiving or deleting the lead shows the missing badge and unavailable text.
    await seeded.setPrimary([{ ...moved, archivedAt: SHELL_TIME }, unrelated]);
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).textContent).toContain(
        "The configured lead thread could not be found.",
      ),
    );
    expect(screen.container.textContent).toContain("Lead missing");
    expect(state.candidateScan).toHaveBeenCalledTimes(0);

    await seeded.setPrimary([renamed, unrelated]);
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).textContent).toContain("Primary PM Renamed"),
    );
    await seeded.setPrimary([unrelated]);
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).textContent).toContain(
        "The configured lead thread could not be found.",
      ),
    );
    expect(screen.container.textContent).toContain("Lead missing");
    expect(state.candidateScan).toHaveBeenCalledTimes(0);

    // Opening one picker computes candidates; closing and blurring stops future scans.
    await userEvent.click(leadTrigger(screen, primaryId));
    await expect.element(page.getByRole("option", { name: "Unrelated thread" })).toBeVisible();
    expect(state.candidateScan.mock.calls.length).toBeGreaterThan(0);

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(leadTrigger(screen, primaryId)));
    nameInput(screen).focus();
    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(0));
    expect(state.update).not.toHaveBeenCalled();
    state.candidateScan.mockClear();
    onRender.mockClear();
    await seeded.setPrimary([{ ...unrelated, title: "Unrelated after close" }]);
    expect(state.candidateScan).toHaveBeenCalledTimes(0);
    expect(onRender).toHaveBeenCalledTimes(0);
    expect(state.update).not.toHaveBeenCalled();
  });

  it("hides a tag-filtered lead while closed and restores it when the tag is shown again", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    const lead = makeThreadShell("lead-tagged", primaryProject!.id, "Tagged PM", {
      tags: ["private"],
    });
    const other = makeThreadShell("other-thread", primaryProject!.id, "Other thread");
    state.projects = [{ ...primaryProject!, leadThreadId: lead.id }, remoteProject!];

    using _seeded = seedLeadThreads({ primary: [lead, other], remote: [] });
    using hiddenTags = stubAppAtom(serverEnvironment.hiddenThreadTagsAtom(primaryId), null);
    await using screen = await mountPanel();

    expect(leadTrigger(screen, primaryId).textContent).toContain("Tagged PM");
    expect(screen.container.textContent).not.toContain("Lead missing");

    await act(async () => hiddenTags.set(["private"]));
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).textContent).toContain(
        "The configured lead thread could not be found.",
      ),
    );
    expect(screen.container.textContent).toContain("Lead missing");

    await userEvent.click(leadTrigger(screen, primaryId));
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    expect(options.map((option) => option.textContent)).toEqual([
      "None",
      "The configured lead thread could not be found.",
      "Other thread",
    ]);
    expect(options[1]?.getAttribute("aria-disabled")).toBe("true");

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).getAttribute("aria-expanded")).toBe("false"),
    );
    nameInput(screen).focus();

    await act(async () => hiddenTags.set(null));
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).textContent).toContain("Tagged PM"),
    );
    expect(screen.container.textContent).not.toContain("Lead missing");
  });

  it("treats a departed lead whose continuation is confirmed gone as missing", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    const continuedId = ThreadId.make("continued-remote");
    const departed = makeThreadShell("lead-departed", primaryProject!.id, "Departed PM", {
      handoff: {
        state: "departed",
        handoffId: "handoff-1",
        environmentId: remoteId,
        label: remoteId,
        threadId: continuedId,
      },
    });
    state.projects = [{ ...primaryProject!, leadThreadId: departed.id }, remoteProject!];

    using _seeded = seedLeadThreads({ primary: [departed], remote: [] });
    using remoteShell = stubAppAtom(environmentShell.stateValueAtom(remoteId), {
      snapshot: Option.none(),
      status: "empty",
      error: Option.none(),
      generation: 0,
      removedAt: new Map(),
    });
    await using screen = await mountPanel();

    expect(leadTrigger(screen, primaryId).textContent).toContain("Departed PM");
    expect(screen.container.textContent).not.toContain("Lead missing");

    await act(async () =>
      remoteShell.set({
        snapshot: Option.none(),
        status: "live",
        error: Option.none(),
        generation: 1,
        removedAt: new Map([[continuedId, 1]]),
      }),
    );
    await vi.waitFor(() =>
      expect(leadTrigger(screen, primaryId).textContent).toContain(
        "The configured lead thread could not be found.",
      ),
    );
    expect(screen.container.textContent).toContain("Lead missing");
  });

  it("lists candidates in order, sends updates on pick, and ignores disappeared threads", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    const otherProjectId = ProjectId.make("project-other");
    const deskProjectId = ProjectId.make("project-desk");
    const first = makeThreadShell("thread-first", primaryProject!.id, "First thread");
    const archived = makeThreadShell("thread-archived", primaryProject!.id, "Archived thread", {
      archivedAt: SHELL_TIME,
    });
    const subagent = makeThreadShell("thread-subagent", primaryProject!.id, "Subagent thread", {
      lineage: {
        rootThreadId: first.id,
        parentThreadId: first.id,
        relationshipToParent: "subagent",
      },
    });
    const delegated = makeThreadShell("thread-delegated", primaryProject!.id, "Delegated thread", {
      delegatedFrom: {
        environmentId: remoteId,
        threadId: ThreadId.make("remote-parent"),
        title: "Remote parent",
      },
    });
    const otherLead = makeThreadShell("thread-other-lead", otherProjectId, "Other project PM");
    const otherRegular = makeThreadShell("thread-other-regular", otherProjectId, "Other regular");
    const deskLead = makeThreadShell("thread-desk-lead", deskProjectId, "Desk PM");
    const second = makeThreadShell("thread-second", primaryProject!.id, "Second thread");
    const remoteThread = makeThreadShell("thread-remote", remoteProject!.id, "Remote thread");

    state.projects = [
      { ...primaryProject!, leadThreadId: ThreadId.make("missing-lead") },
      remoteProject!,
      {
        ...primaryProject!,
        id: otherProjectId,
        title: "Other repo",
        workspaceRoot: "/work/other",
        repositoryIdentity: null,
        leadThreadId: otherLead.id,
      },
      {
        ...primaryProject!,
        id: deskProjectId,
        title: "Desk",
        workspaceRoot: "/work/desk",
        repositoryIdentity: null,
        leadThreadId: deskLead.id,
      },
    ];

    const primaryThreads = [
      first,
      archived,
      subagent,
      delegated,
      otherLead,
      otherRegular,
      deskLead,
      second,
    ];
    using seeded = seedLeadThreads({ primary: primaryThreads, remote: [remoteThread] });
    await using screen = await mountPanel();

    expect(screen.container.textContent).toContain("Lead missing");
    await userEvent.click(leadTrigger(screen, primaryId));

    const options = Array.from(document.querySelectorAll('[role="option"]'));
    expect(options.map((option) => option.textContent)).toEqual([
      "None",
      "The configured lead thread could not be found.",
      "First thread",
      "Other project PM",
      "Second thread",
    ]);
    expect(options[1]?.getAttribute("aria-disabled")).toBe("true");

    await userEvent.click(page.getByRole("option", { name: "Other project PM" }));
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(1));
    expect(state.update).toHaveBeenLastCalledWith({
      environmentId: primaryId,
      input: { projectId: primaryProject!.id, leadThreadId: otherLead.id },
    });

    await userEvent.click(leadTrigger(screen, primaryId));
    await userEvent.click(page.getByRole("option", { name: "None" }));
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(state.update).toHaveBeenLastCalledWith({
      environmentId: primaryId,
      input: { projectId: primaryProject!.id, leadThreadId: null },
    });

    // If a thread disappears from the store right as it is picked, no update is sent.
    state.update.mockClear();
    await userEvent.click(leadTrigger(screen, primaryId));
    const secondOption = document.querySelector<HTMLElement>('[role="option"]:last-of-type')!;
    expect(secondOption.textContent).toBe("Second thread");
    seeded.setPrimarySync(primaryThreads.filter((thread) => thread.id !== second.id));
    secondOption.click();
    await act(async () => {});
    expect(state.update).not.toHaveBeenCalled();
  });

  it("supports keyboard opening, typing to jump, focus return, and permission-disabled state", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    const alpha = makeThreadShell("thread-alpha", primaryProject!.id, "Alpha lead");
    const zebra = makeThreadShell("thread-zebra", primaryProject!.id, "Zebra lead");

    using _seeded = seedLeadThreads({ primary: [alpha, zebra], remote: [] });
    await using screen = await mountPanel();

    const trigger = leadTrigger(screen, primaryId);
    trigger.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("option", { name: "Zebra lead" })).toBeVisible();

    await userEvent.keyboard("z");
    await vi.waitFor(() =>
      expect(document.querySelector('[role="option"][data-highlighted]')?.textContent).toBe(
        "Zebra lead",
      ),
    );
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(1));
    expect(state.update).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { projectId: primaryProject!.id, leadThreadId: zebra.id },
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));

    await grant(primaryId, AsyncResult.success(session([])));
    expect(leadTrigger(screen, primaryId).disabled).toBe(true);
    expect(leadTrigger(screen, remoteId).disabled).toBe(false);
    expect(remoteProject).toBeDefined();
  });

  it("changes the lead when typing on a focused closed trigger", async () => {
    setup();
    const [primaryProject] = state.projects;
    const alpha = makeThreadShell("thread-alpha", primaryProject!.id, "Alpha lead");
    const zebra = makeThreadShell("thread-zebra", primaryProject!.id, "Zebra lead");

    using _seeded = seedLeadThreads({ primary: [alpha, zebra], remote: [] });
    await using screen = await mountPanel();

    const trigger = leadTrigger(screen, primaryId);
    trigger.focus();
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0),
    );
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await userEvent.keyboard("z");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(1));
    expect(state.update).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { projectId: primaryProject!.id, leadThreadId: zebra.id },
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("unmounts options and stops scanning after blur without sending an update", async () => {
    setup();
    const [primaryProject] = state.projects;
    const alpha = makeThreadShell("thread-alpha", primaryProject!.id, "Alpha lead");
    const zebra = makeThreadShell("thread-zebra", primaryProject!.id, "Zebra lead");

    using seeded = seedLeadThreads({ primary: [alpha, zebra], remote: [] });
    const onRender = vi.fn();
    await using screen = await mountPanel({}, onRender);

    const trigger = leadTrigger(screen, primaryId);
    trigger.focus();
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0),
    );

    nameInput(screen).focus();
    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(0));
    expect(state.update).not.toHaveBeenCalled();

    state.candidateScan.mockClear();
    onRender.mockClear();
    await seeded.setPrimary([{ ...alpha, title: "Alpha renamed" }, zebra]);
    expect(state.candidateScan).toHaveBeenCalledTimes(0);
    expect(onRender).toHaveBeenCalledTimes(0);
    expect(state.update).not.toHaveBeenCalled();
  });
});
