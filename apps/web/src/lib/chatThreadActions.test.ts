import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { planGeneralNewThread } from "../components/sidebar/generalFolder.logic";
import {
  resolveNewThreadModelSelectionOverride,
  startNewThreadFromContext,
} from "./chatThreadActions";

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
    const macGeneral = {
      environmentId: macEnv,
      id: ProjectId.make("gen-mac"),
      title: "General",
      isScratch: true as const,
      archivedAt: null,
    };
    const serverGeneral = {
      environmentId: serverEnv,
      id: ProjectId.make("gen-srv"),
      title: "General",
      isScratch: true as const,
      archivedAt: null,
    };

    const handleNewThread = vi.fn(async () => undefined);
    const startScratchThread = vi.fn(async () => undefined);

    await startNewThreadFromContext({
      activeDraftThread: null,
      activeThread: { environmentId: macEnv, projectId: macGeneral.id },
      defaultProjectRef: null,
      handleNewThread,
      generalRouting: {
        projects: [macGeneral, serverGeneral],
        threads: [],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([serverEnv, macEnv]),
        canCreateScratchOn: () => true,
        startScratchThread,
      },
    });
    expect(handleNewThread).toHaveBeenCalledWith(scopeProjectRef(serverEnv, serverGeneral.id));
    expect(startScratchThread).not.toHaveBeenCalled();

    handleNewThread.mockClear();
    await startNewThreadFromContext({
      activeDraftThread: null,
      activeThread: { environmentId: macEnv, projectId: macGeneral.id },
      defaultProjectRef: null,
      handleNewThread,
      generalRouting: {
        projects: [macGeneral],
        threads: [],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([serverEnv, macEnv]),
        canCreateScratchOn: (envId) => envId === serverEnv,
        startScratchThread,
      },
    });
    expect(startScratchThread).toHaveBeenCalledWith(serverEnv);
    expect(handleNewThread).not.toHaveBeenCalled();

    handleNewThread.mockClear();
    startScratchThread.mockClear();
    const leadId = ThreadId.make("lead-server-general");
    const ledServerGeneral = { ...serverGeneral, leadThreadId: leadId };
    const leadThread = {
      environmentId: serverEnv,
      id: leadId,
      projectId: ledServerGeneral.id,
      archivedAt: null,
      deletedAt: null,
    };
    const sidebarPlan = planGeneralNewThread({
      candidates: [ledServerGeneral, macGeneral],
      threads: [leadThread],
      defaultEnvironmentId: serverEnv,
      primaryEnvironmentId: macEnv,
      connectedEnvironmentIds: new Set([serverEnv, macEnv]),
      canCreateScratchOn: () => true,
    });
    expect(sidebarPlan).toEqual({ kind: "project", project: macGeneral });

    await startNewThreadFromContext({
      activeDraftThread: null,
      activeThread: { environmentId: serverEnv, projectId: ledServerGeneral.id },
      defaultProjectRef: null,
      handleNewThread,
      generalRouting: {
        projects: [ledServerGeneral, macGeneral],
        threads: [leadThread],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([serverEnv, macEnv]),
        canCreateScratchOn: () => true,
        startScratchThread,
      },
    });
    expect(handleNewThread).toHaveBeenCalledWith(scopeProjectRef(macEnv, macGeneral.id));
    expect(startScratchThread).not.toHaveBeenCalled();
  });
});
