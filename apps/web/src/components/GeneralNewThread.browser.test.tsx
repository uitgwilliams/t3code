import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  installFakeEnvironment,
  ENVIRONMENT_ID,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { stubAppAtom } from "../../test/stubAppAtom";
import { AppRoot } from "../AppRoot";
import { openCommandPalette } from "../commandPaletteBus";
import * as newThread from "../hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { getRouter } from "../router";
import { installChatRouteCommands } from "../shortcuts/chatRouteCommands";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import "./ChatView";
import stylesheet from "../index.css?inline";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock("../hooks/useHandleNewThread", { spy: true });

function general(host: string, environmentId = EnvironmentId.make(host), day = "01"): Project {
  return {
    id: ProjectId.make(`general-${host}`),
    environmentId,
    title: "General",
    workspaceRoot: `/workspace/${host}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: `2026-01-${day}T00:00:00.000Z`,
    scripts: [],
  };
}

it.each([
  { name: "unled default", led: false, hideLead: false, alternatives: 2, target: "default" },
  { name: "hidden lead", led: true, hideLead: true, alternatives: 1, target: "older" },
  {
    name: "only reachable General has a lead",
    led: true,
    hideLead: false,
    alternatives: 0,
    target: null,
  },
  {
    name: "sidebar recency differs from catalog order",
    led: true,
    hideLead: false,
    alternatives: 2,
    target: "older",
  },
] as const)("agrees across General entry points with $name", async (scenario) => {
  using stack = new DisposableStack();
  const priorSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(priorSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    defaultEnvironmentId: ENVIRONMENT_ID,
  });
  const leadId = ThreadId.make("general-pm");
  const defaultProject = {
    ...general("default", ENVIRONMENT_ID),
    leadThreadId: scenario.led ? leadId : null,
  };
  const older = general("older");
  const newer = general("newer", undefined, "02");
  const projects =
    scenario.alternatives === 2 ? [defaultProject, older, newer] : [defaultProject, older];
  const targetProject =
    scenario.target === "default" ? defaultProject : scenario.target === "older" ? older : null;
  const expected = targetProject && scopeProjectRef(targetProject.environmentId, targetProject.id);
  const current = { ...threadWithHistory("current-general", 1), projectId: defaultProject.id };
  using _environment = installFakeEnvironment([current], {
    extraProjects: [{ id: defaultProject.id, title: defaultProject.title }],
  });
  const lead = makeThreadFixture({
    environmentId: ENVIRONMENT_ID,
    id: leadId,
    projectId: defaultProject.id,
    title: "General PM",
  });
  const currentShell = makeThreadFixture({
    environmentId: ENVIRONMENT_ID,
    id: current.id,
    projectId: current.projectId,
    title: current.title,
  });
  const otherShells = projects.slice(1).map((project) =>
    makeThreadFixture({
      environmentId: project.environmentId,
      id: ThreadId.make(`thread-${project.environmentId}`),
      projectId: project.id,
      updatedAt: project.updatedAt,
    }),
  );
  const unfiltered = [currentShell, ...otherShells, ...(scenario.led ? [lead] : [])];
  const visible = scenario.hideLead ? unfiltered.filter((thread) => thread !== lead) : unfiltered;
  const connected = projects
    .slice(0, scenario.alternatives + 1)
    .map((project) => project.environmentId);
  using _projects = stubAppAtom(environmentProjects.projectsAtom, projects);
  using _threads = stubAppAtom(environmentThreadShells.threadShellsAtom, unfiltered);
  using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, connected);
  const presentationsAtom = environmentPresentations.presentationsAtom;
  const readPresentations = presentationsAtom.read;
  using _presentations = vi.spyOn(presentationsAtom, "read").mockImplementation((get) => {
    const presentations = readPresentations(get);
    const primary = presentations.get(ENVIRONMENT_ID);
    return primary
      ? new Map([
          ...presentations,
          ...projects.slice(1).map(
            (project) =>
              [
                project.environmentId,
                {
                  ...primary,
                  connection: connected.includes(project.environmentId)
                    ? primary.connection
                    : { ...primary.connection, phase: "offline" as const },
                  entry: {
                    ...primary.entry,
                    target: { ...primary.entry.target, label: project.environmentId },
                  },
                },
              ] as const,
          ),
        ])
      : presentations;
  });
  appAtomRegistry.refresh(presentationsAtom);
  stack.defer(() => appAtomRegistry.refresh(presentationsAtom));
  using _quietShells = stubAppAtom(environmentThreadShells.quietThreadShellsAtom, visible);
  using _visibleShells = stubAppAtom(environmentThreadShells.visibleThreadShellsAtom, visible);
  const start = vi.fn(async () => null);
  using _context = vi.spyOn(newThread, "useHandleNewThread").mockReturnValue({
    activeDraftThread: null,
    activeThread: currentShell,
    defaultProjectRef: scopeProjectRef(ENVIRONMENT_ID, defaultProject.id),
    defaultProjectFallbackReady: true,
    handleNewThread: start,
    routeDraftId: null,
    routeThreadRef: { environmentId: ENVIRONMENT_ID, threadId: current.id },
  });
  using _header = vi.spyOn(newThread, "useNewThreadHandler").mockReturnValue(start);
  using _shortcut = vi.spyOn(newThread, "createNewThreadHandler").mockReturnValue(start);

  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${current.id}`] }),
  );
  stack.defer(installChatRouteCommands(router));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot supplies the router used by ChatView and the keybindings.
    router: false,
  });
  const header = screen
    .getByRole("navigation", { name: "Thread breadcrumb" })
    .getByRole("button", { name: "New thread in General" });
  await expect.element(header).toBeVisible();
  const folder = screen
    .getByTestId("sidebar-project-folder")
    .getByRole("button", { name: "New thread in General", exact: true });
  await expect.element(folder).toBeInTheDocument();

  const expectTarget = (entry: string) => {
    expect.soft(start.mock.calls, entry).toEqual(expected ? [[expected]] : []);
    start.mockClear();
  };

  if (expected) await folder.click({ force: true });
  else expect.soft(folder.element(), "sidebar folder").toBeDisabled();
  expectTarget("sidebar folder");

  if (!header.element().matches(":disabled")) await header.click({ force: true });
  expectTarget("chat header");

  const dialog = page.getByTestId("command-palette");
  for (const open of [undefined, "new-thread-in"] as const) {
    await act(() => openCommandPalette(open ? { open } : {}));
    await expect.element(dialog).toBeVisible();
    const palette = dialog
      .getByRole("option", { name: open ? /^General/ : /^New thread in General/ })
      .first();
    if (expected || palette.query()) await palette.click();
    else {
      // In the project picker, the first Escape steps back to the root list.
      if (open) {
        await userEvent.keyboard("{Escape}");
        await expect.element(dialog).toBeVisible();
      }
      await userEvent.keyboard("{Escape}");
    }
    await expect.element(dialog).not.toBeInTheDocument();
    expectTarget(open ? "command palette project picker" : "command palette root action");
  }

  await userEvent.keyboard("{Control>}{Shift>}N{/Shift}{/Control}");
  expectTarget("keyboard shortcut");
  if (!expected) {
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard("{Escape}");
  }
});
