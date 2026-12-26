import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { describe, expect, it, vi } from "vite-plus/test";
import { stubAppAtom } from "../../test/stubAppAtom";
import * as settings from "../hooks/useSettings";
import * as scratch from "../hooks/useScratchProject";
import * as entities from "../state/entities";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { startNewThreadFromContext } from "./generalNewThread";
import type { Project } from "../types";
import { resolveNewThreadModelSelectionOverride } from "./chatThreadActions";

const PROJECT_DEFAULT_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "project-default",
};
const CARRIED_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "carried-model",
};

describe("chatThreadActions", () => {
  it("does not carry a non-explicit model from the destination draft back into itself", () => {
    expect(
      resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: null,
        carrySelection: CARRIED_SELECTION,
        carrySourceDraftId: "draft-a",
        destinationDraftId: "draft-a",
      }),
    ).toBeNull();
  });

  it("keeps the project default above any carried selection", () => {
    expect(
      resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: PROJECT_DEFAULT_SELECTION,
        carrySelection: CARRIED_SELECTION,
        carrySourceDraftId: "draft-a",
        destinationDraftId: "draft-b",
      }),
    ).toEqual(PROJECT_DEFAULT_SELECTION);
  });

  it("routes General context to the online default host or opens scratch when missing", async () => {
    const serverEnv = EnvironmentId.make("env-server");
    const macEnv = EnvironmentId.make("env-mac");
    const updatedAt = "2026-01-01T00:00:00.000Z";
    const macGeneral: Project = {
      environmentId: macEnv,
      id: ProjectId.make("gen-mac"),
      title: "General",
      isScratch: true,
      archivedAt: null,
      workspaceRoot: "/mac/general",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: updatedAt,
      updatedAt,
      scripts: [],
    };
    const serverGeneral: Project = {
      ...macGeneral,
      environmentId: serverEnv,
      id: ProjectId.make("gen-srv"),
      workspaceRoot: "/server/general",
    };

    const handleNewThread = vi.fn(async () => null);
    using startScratchThread = vi.spyOn(scratch, "startScratchThread").mockResolvedValue(undefined);
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      defaultEnvironmentId: serverEnv,
    });
    using _connected = stubAppAtom(environmentSummaries.connectedEnvironmentIdsAtom, [
      serverEnv,
      macEnv,
    ]);
    using projects = stubAppAtom(environmentProjects.projectsAtom, [macGeneral, serverGeneral]);
    using readProject = vi.spyOn(entities, "readProject").mockReturnValue(macGeneral);
    const context = {
      activeDraftThread: null,
      activeThread: { environmentId: macEnv, projectId: macGeneral.id },
      defaultProjectRef: null,
      handleNewThread,
    };

    await startNewThreadFromContext(context);
    expect(handleNewThread).toHaveBeenCalledWith(scopeProjectRef(serverEnv, serverGeneral.id));
    expect(startScratchThread).not.toHaveBeenCalled();

    handleNewThread.mockClear();
    projects.set([macGeneral]);
    using _configs = stubAppAtom(
      environmentPresentations.serverConfigsAtom,
      new Map([
        [
          serverEnv,
          {
            scratchWorkspaceRoot: serverGeneral.workspaceRoot,
          } as never,
        ],
      ]),
    );
    await startNewThreadFromContext(context);
    expect(startScratchThread).toHaveBeenCalledWith(appAtomRegistry, serverEnv, handleNewThread);
    expect(handleNewThread).not.toHaveBeenCalled();

    startScratchThread.mockClear();
    const leadId = ThreadId.make("lead-server-general");
    const ledServerGeneral = { ...serverGeneral, leadThreadId: leadId };
    const leadThread = makeThreadFixture({
      environmentId: serverEnv,
      id: leadId,
      projectId: ledServerGeneral.id,
    });
    using _threads = stubAppAtom(environmentThreadShells.threadShellsAtom, [leadThread]);
    projects.set([ledServerGeneral, macGeneral]);
    readProject.mockReturnValue(ledServerGeneral);

    await startNewThreadFromContext({
      ...context,
      activeThread: { environmentId: serverEnv, projectId: ledServerGeneral.id },
    });
    expect(handleNewThread).toHaveBeenCalledWith(scopeProjectRef(macEnv, macGeneral.id));
    expect(startScratchThread).not.toHaveBeenCalled();
  });
});
