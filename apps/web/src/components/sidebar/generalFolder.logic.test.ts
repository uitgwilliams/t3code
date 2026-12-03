import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import {
  consolidateGeneralFolderGroups,
  isGeneralFolderGroup,
  planGeneralHostSections,
} from "./generalFolder.logic";

const DEFAULT_GROUPING_SETTINGS = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(
  overrides: Omit<Partial<Project>, "id"> & {
    id: string;
    title: string;
    environmentId?: EnvironmentId;
  },
): Project {
  const environmentId = overrides.environmentId ?? EnvironmentId.make("env-server");
  return {
    id: ProjectId.make(overrides.id),
    environmentId,
    title: overrides.title,
    workspaceRoot: overrides.workspaceRoot ?? `/projects/${overrides.id}`,
    repositoryIdentity: overrides.repositoryIdentity ?? null,
    defaultModelSelection: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-30T18:00:00.000Z",
    scripts: [],
    ...(overrides.isScratch ? { isScratch: true } : {}),
    ...(overrides.pinnedAt !== undefined ? { pinnedAt: overrides.pinnedAt } : {}),
    ...(overrides.archivedAt !== undefined ? { archivedAt: overrides.archivedAt } : {}),
  };
}

describe("generalFolder.logic", () => {
  const serverEnv = EnvironmentId.make("env-server");
  const macEnv = EnvironmentId.make("env-macbook");

  it("identifies General groups across regular, renamed, and scratch-titled projects", () => {
    expect(isGeneralFolderGroup({ title: "General", displayName: "General" })).toBe(true);
    expect(
      isGeneralFolderGroup({ title: "General", displayName: "No project", isScratch: true }),
    ).toBe(true);
    expect(
      isGeneralFolderGroup({ title: "No project", displayName: "No project", isScratch: true }),
    ).toBe(false);
    expect(isGeneralFolderGroup({ title: "General", displayName: "Renamed Work" })).toBe(false);
    expect(isGeneralFolderGroup({ title: "Halo Dispatch", displayName: "Halo Dispatch" })).toBe(
      false,
    );
  });

  it("merges ungrouped non-scratch General projects from multiple hosts into one group while preserving other folder order", () => {
    const halo = makeProject({ id: "halo", title: "Halo Dispatch", environmentId: serverEnv });
    const serverGeneral = makeProject({
      id: "gen-srv",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
    });
    const bitlocker = makeProject({
      id: "bitlocker",
      title: "UIT-Ninja-Bitlocker",
      environmentId: serverEnv,
    });
    const macGeneral = makeProject({
      id: "gen-mac",
      title: "General",
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [halo, macGeneral, bitlocker, serverGeneral],
      groupScratchProjects: true,
      scratchProjectLabel: "No project",
      settings: DEFAULT_GROUPING_SETTINGS,
      primaryEnvironmentId: serverEnv,
      resolveEnvironmentLabel: (envId) => (envId === serverEnv ? "Server" : "MacBook"),
    });

    // Without consolidation, ungrouped non-scratch General projects stay split across 2 groups.
    expect(snapshots.filter((group) => group.title === "General")).toHaveLength(2);

    const consolidated = consolidateGeneralFolderGroups(snapshots, serverEnv);
    expect(consolidated.map((group) => group.displayName)).toEqual([
      "Halo Dispatch",
      "General",
      "UIT-Ninja-Bitlocker",
    ]);

    const general = consolidated.find((group) => group.displayName === "General")!;
    expect(general.projectKey).toBe(
      snapshots.find((group) => group.environmentId === serverEnv && group.title === "General")!
        .projectKey,
    );
    expect(general.groupedProjectCount).toBe(2);
    expect(general.environmentPresence).toBe("mixed");
    expect(general.memberProjects.map((member) => member.environmentId)).toEqual([
      serverEnv,
      macEnv,
    ]);
    expect(general.memberProjectRefs).toEqual([
      { environmentId: serverEnv, projectId: serverGeneral.id },
      { environmentId: macEnv, projectId: macGeneral.id },
    ]);
  });

  it("does not merge archived General groups into active General", () => {
    const activeGeneral = makeProject({
      id: "gen-active",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
    });
    const archivedGeneral = makeProject({
      id: "gen-archived",
      title: "General",
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      archivedAt: "2026-11-29T00:00:00.000Z",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [activeGeneral, archivedGeneral],
      groupScratchProjects: true,
      scratchProjectLabel: "No project",
      settings: DEFAULT_GROUPING_SETTINGS,
      primaryEnvironmentId: serverEnv,
      resolveEnvironmentLabel: (envId) => (envId === serverEnv ? "Server" : "MacBook"),
    });

    const consolidated = consolidateGeneralFolderGroups(snapshots, serverEnv);
    expect(consolidated).toBe(snapshots);
  });

  it("plans host sections for consolidated General even when both hosts have zero active threads", () => {
    const serverGeneral = makeProject({
      id: "gen-srv",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
    });
    const macGeneral = makeProject({
      id: "gen-mac",
      title: "General",
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [serverGeneral, macGeneral],
      groupScratchProjects: true,
      scratchProjectLabel: "No project",
      settings: DEFAULT_GROUPING_SETTINGS,
      primaryEnvironmentId: serverEnv,
      resolveEnvironmentLabel: (envId) => (envId === serverEnv ? "Server" : "MacBook"),
    });
    const [general] = consolidateGeneralFolderGroups(snapshots, serverEnv);

    const settledMacThread = {
      ...makeThreadFixture({
        id: ThreadId.make("mac-settled"),
        environmentId: macEnv,
        projectId: macGeneral.id,
        title: "Settled mac chat",
        updatedAt: "2026-11-30T17:00:00.000Z",
      }),
      settledOverride: "settled" as const,
      settledAt: "2026-11-30T17:00:00.000Z",
    };

    const hosts = planGeneralHostSections({
      group: general!,
      resolvedLeadProjectKeys: new Set(),
      folderThreads: [],
      allEnvironmentThreads: [settledMacThread],
      environmentLabelById: new Map([
        [serverEnv, "Server"],
        [macEnv, "MacBook"],
      ]),
      environmentMachineById: new Map([
        [serverEnv, "server"],
        [macEnv, "laptop"],
      ]),
      connectedEnvironmentIds: new Set([serverEnv]),
      primaryEnvironmentId: serverEnv,
      collapsed: false,
      showAllHostKeys: new Set(),
      routeRowThreadKey: null,
    });

    expect(hosts).not.toBeNull();
    expect(hosts).toHaveLength(2);
    expect(hosts![0]).toMatchObject({
      environmentId: serverEnv,
      label: "Server",
      online: true,
      allThreads: [],
      threads: [],
    });
    expect(hosts![1]).toMatchObject({
      environmentId: macEnv,
      label: "MacBook",
      online: false,
      lastSeenAt: "2026-11-30T17:00:00.000Z",
      allThreads: [],
      threads: [],
    });
  });
});
