import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveLogicalProjectEnvironments } from "./useLogicalProjectEnvironments";

const serverEnv = EnvironmentId.make("env-server");
const macEnv = EnvironmentId.make("env-mac");
const offlineEnv = EnvironmentId.make("env-offline");

const DEFAULT_GROUPING = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(
  environmentId: EnvironmentId,
  id: string,
  title: string,
  extra: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId,
    title,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-30T18:00:00.000Z",
    scripts: [],
    ...extra,
  };
}

describe("resolveLogicalProjectEnvironments", () => {
  it.each([
    { pinned: false, expectedOrder: [serverEnv, macEnv, offlineEnv] },
    { pinned: true, expectedOrder: [offlineEnv, serverEnv, macEnv] },
  ])("orders General draft hosts (offline pinned: $pinned)", ({ pinned, expectedOrder }) => {
    const serverGeneral = makeProject(serverEnv, "gen-server", "General", { isScratch: true });
    const macGeneral = makeProject(macEnv, "gen-mac", "General", { isScratch: true });
    const offlineGeneral = makeProject(offlineEnv, "gen-offline", "General", { isScratch: true });

    const options = resolveLogicalProjectEnvironments({
      activeProject: serverGeneral,
      generalDraft: true,
      environments: [
        {
          environmentId: macEnv,
          label: "uit-gwmbp",
          connection: { phase: "connected" } as never,
          serverConfig: {
            scratchWorkspaceRoot: "/projects/gen-mac",
            environment: { platform: { machine: "laptop" } },
          } as never,
        },
        {
          environmentId: offlineEnv,
          label: "uit-vps",
          connection: { phase: "disconnected" } as never,
          serverConfig: null,
          pinned,
        },
        {
          environmentId: serverEnv,
          label: "uit-gwserver",
          connection: { phase: "connected" } as never,
          serverConfig: {
            scratchWorkspaceRoot: "/projects/gen-server",
            environment: { platform: { machine: "server" } },
          } as never,
        },
      ],
      allProjects: [macGeneral, offlineGeneral, serverGeneral],
      primaryEnvironmentId: macEnv,
      defaultEnvironmentId: serverEnv,
      projectGroupingSettings: DEFAULT_GROUPING,
    });

    expect(options.map((option) => option.environmentId)).toEqual(expectedOrder);
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          environmentId: serverEnv,
          projectId: serverGeneral.id,
          label: "uit-gwserver",
          isDefault: true,
          online: true,
        }),
        expect.objectContaining({
          environmentId: macEnv,
          projectId: macGeneral.id,
          label: "uit-gwmbp",
          isPrimary: true,
          isDefault: false,
          online: true,
        }),
        expect.objectContaining({
          environmentId: offlineEnv,
          projectId: offlineGeneral.id,
          label: "uit-vps",
          isDefault: false,
          online: false,
          pinned,
        }),
      ]),
    );
  });
});
