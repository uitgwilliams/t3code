import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import {
  consolidateGeneralFolderGroups,
  isGeneralFolderGroup,
  planGeneralHostSections,
  generalThreadAgeTimestamp,
  planGeneralNewThread,
  resolveGeneralNewThreadTarget,
  resolveGeneralPinTargetMembers,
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

  it("orders General host threads by the selected thread sort", () => {
    const project = makeProject({ id: "general", title: "General", environmentId: serverEnv });
    const [group] = consolidateGeneralFolderGroups(
      buildSidebarProjectSnapshots({
        projects: [project],
        groupScratchProjects: true,
        scratchProjectLabel: "No project",
        settings: DEFAULT_GROUPING_SETTINGS,
        primaryEnvironmentId: serverEnv,
        resolveEnvironmentLabel: () => "Server",
      }),
      serverEnv,
    );
    const older = makeThreadFixture({
      id: ThreadId.make("parent"),
      environmentId: serverEnv,
      projectId: project.id,
      createdAt: "2026-01-01T00:00:00Z",
      latestUserAuthoredMessageAt: "2026-01-03T00:00:00Z",
    });
    const newer = makeThreadFixture({
      id: ThreadId.make("plain"),
      environmentId: serverEnv,
      projectId: project.id,
      createdAt: "2025-12-31T00:00:00Z",
      latestUserAuthoredMessageAt: "2026-01-04T00:00:00Z",
    });
    const input = {
      group: group!,
      resolvedLeadProjectKeys: new Set<string>(),
      folderThreads: [older, newer],
      allEnvironmentThreads: [older, newer],
      environmentLabelById: new Map([[serverEnv, "Server"]]),
      environmentMachineById: new Map([[serverEnv, "server" as const]]),
      connectedEnvironmentIds: new Set([serverEnv]),
      primaryEnvironmentId: serverEnv,
      collapsed: false,
      showAllHostKeys: new Set<string>(),
      routeRowThreadKey: null,
    };
    expect(
      generalThreadAgeTimestamp(
        { ...older, latestRun: { ...older.latestRun!, completedAt: "2026-01-05T00:00:00Z" } },
        "updated_at",
      ),
    ).toBe("2026-01-03T00:00:00.000Z");
    expect(generalThreadAgeTimestamp(older, "created_at")).toBe("2026-01-01T00:00:00.000Z");
    expect(
      planGeneralHostSections({ ...input, sortOrder: "updated_at" })?.[0]?.threads.map((t) => t.id),
    ).toEqual([newer.id, older.id]);
    expect(
      planGeneralHostSections({ ...input, sortOrder: "created_at" })?.[0]?.threads.map((t) => t.id),
    ).toEqual([older.id, newer.id]);
  });

  it("identifies General groups across regular, renamed, and scratch-titled projects", () => {
    expect(isGeneralFolderGroup({ displayName: "General" })).toBe(true);
    expect(isGeneralFolderGroup({ displayName: "Général", isScratch: true })).toBe(true);
    expect(isGeneralFolderGroup({ displayName: "Renamed Work" })).toBe(false);
    expect(isGeneralFolderGroup({ displayName: "Halo Dispatch" })).toBe(false);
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

  it("consolidates archived General groups into the active General block and only surfaces archived host sections that have active threads", () => {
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
      pinnedAt: "2026-11-28T00:00:00.000Z",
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
    expect(consolidated).toHaveLength(1);
    const general = consolidated[0]!;
    expect(general.archived).toBe(false);
    expect(general.pinned).toBe(true);
    expect(resolveGeneralPinTargetMembers(general, false).map((m) => m.id)).toEqual([
      archivedGeneral.id,
    ]);

    const emptyHosts = planGeneralHostSections({
      group: general,
      resolvedLeadProjectKeys: new Set(),
      folderThreads: [],
      allEnvironmentThreads: [],
      environmentLabelById: new Map([
        [serverEnv, "Server"],
        [macEnv, "MacBook"],
      ]),
      environmentMachineById: new Map([
        [serverEnv, "server"],
        [macEnv, "laptop"],
      ]),
      connectedEnvironmentIds: new Set([serverEnv, macEnv]),
      primaryEnvironmentId: serverEnv,
      collapsed: false,
      showAllHostKeys: new Set(),
      routeRowThreadKey: null,
    });
    expect(emptyHosts).toEqual([]);

    const archivedActiveThread = makeThreadFixture({
      id: ThreadId.make("mac-archived-active"),
      environmentId: macEnv,
      projectId: archivedGeneral.id,
      title: "Active chat in archived General",
      updatedAt: "2026-11-30T18:00:00.000Z",
    });
    const hostsWithArchivedChat = planGeneralHostSections({
      group: general,
      resolvedLeadProjectKeys: new Set(),
      folderThreads: [archivedActiveThread],
      allEnvironmentThreads: [archivedActiveThread],
      environmentLabelById: new Map([
        [serverEnv, "Server"],
        [macEnv, "MacBook"],
      ]),
      environmentMachineById: new Map([
        [serverEnv, "server"],
        [macEnv, "laptop"],
      ]),
      connectedEnvironmentIds: new Set([serverEnv, macEnv]),
      primaryEnvironmentId: serverEnv,
      collapsed: false,
      showAllHostKeys: new Set(),
      routeRowThreadKey: null,
    });
    expect(hostsWithArchivedChat?.map((host) => host.environmentId)).toEqual([macEnv]);
    expect(hostsWithArchivedChat?.[0]?.threads).toEqual([archivedActiveThread]);
  });

  it("keeps a single offline General host open despite its saved collapse preference", () => {
    const soloGeneral = makeProject({
      id: "gen-solo",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
    });

    const [general] = buildSidebarProjectSnapshots({
      projects: [soloGeneral],
      groupScratchProjects: true,
      scratchProjectLabel: "No project",
      settings: DEFAULT_GROUPING_SETTINGS,
      primaryEnvironmentId: serverEnv,
      resolveEnvironmentLabel: () => "Server",
    });

    const soloThread = makeThreadFixture({
      id: ThreadId.make("solo-chat"),
      environmentId: serverEnv,
      projectId: soloGeneral.id,
      title: "Solo chat",
      updatedAt: "2026-11-30T17:00:00.000Z",
    });

    const hosts = planGeneralHostSections({
      group: general!,
      resolvedLeadProjectKeys: new Set(),
      folderThreads: [soloThread],
      allEnvironmentThreads: [soloThread],
      environmentLabelById: new Map([[serverEnv, "Server"]]),
      environmentMachineById: new Map([[serverEnv, "server"]]),
      connectedEnvironmentIds: new Set(),
      primaryEnvironmentId: serverEnv,
      collapsed: false,
      isHostCollapsed: () => true,
      showAllHostKeys: new Set(),
      routeRowThreadKey: null,
    });

    expect(hosts).not.toBeNull();
    expect(hosts).toHaveLength(1);
    expect(hosts![0]).toMatchObject({
      environmentId: serverEnv,
      label: "Server",
      online: false,
      collapsed: false,
      lastSeenAt: "2026-11-30T17:00:00.000Z",
      threads: [soloThread],
    });
  });

  it("hides host sections when hosts have zero active General threads and shows only hosts with threads", () => {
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

    const emptyHosts = planGeneralHostSections({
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
    expect(emptyHosts).toEqual([]);

    const activeMacThread = makeThreadFixture({
      id: ThreadId.make("mac-active"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Mac chat",
      updatedAt: "2026-11-30T18:00:00.000Z",
    });
    const hosts = planGeneralHostSections({
      group: general!,
      resolvedLeadProjectKeys: new Set(),
      folderThreads: [activeMacThread],
      allEnvironmentThreads: [settledMacThread, activeMacThread],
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

    expect(hosts).toHaveLength(1);
    expect(hosts![0]).toMatchObject({
      environmentId: macEnv,
      label: "MacBook",
      online: false,
      lastSeenAt: "2026-11-30T18:00:00.000Z",
      allThreads: [activeMacThread],
      threads: [activeMacThread],
    });
  });

  it("picks the default host for new General threads and falls back to another connected host when offline", () => {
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

    expect(
      resolveGeneralNewThreadTarget({
        candidates: [macGeneral, serverGeneral],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([macEnv, serverEnv]),
      })?.id,
    ).toBe(serverGeneral.id);

    expect(
      resolveGeneralNewThreadTarget({
        candidates: [macGeneral, serverGeneral],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([macEnv]),
      })?.id,
    ).toBe(macGeneral.id);
  });

  it("buckets interleaved General threads by host in a single pass while preserving per-host order", () => {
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

    const srv1 = makeThreadFixture({
      id: ThreadId.make("srv-1"),
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Server 1",
    });
    const mac1 = makeThreadFixture({
      id: ThreadId.make("mac-1"),
      environmentId: macEnv,
      projectId: macGeneral.id,
      title: "Mac 1",
    });
    const macTail = Array.from({ length: 10 }, (_, index) =>
      makeThreadFixture({
        id: ThreadId.make(`mac-${index + 2}`),
        environmentId: macEnv,
        projectId: macGeneral.id,
      }),
    );
    const srv2 = makeThreadFixture({
      id: ThreadId.make("srv-2"),
      environmentId: serverEnv,
      projectId: serverGeneral.id,
      title: "Server 2",
    });
    const otherEnvThread = makeThreadFixture({
      id: ThreadId.make("other-1"),
      environmentId: EnvironmentId.make("env-other"),
      projectId: ProjectId.make("other-proj"),
      title: "Other",
    });

    const threads = [srv1, mac1, otherEnvThread, srv2, ...macTail];
    const hosts = planGeneralHostSections({
      group: general!,
      resolvedLeadProjectKeys: new Set(),
      folderThreads: threads,
      allEnvironmentThreads: threads,
      environmentLabelById: new Map([
        [serverEnv, "Server"],
        [macEnv, "MacBook"],
      ]),
      environmentMachineById: new Map([
        [serverEnv, "server"],
        [macEnv, "laptop"],
      ]),
      connectedEnvironmentIds: new Set([serverEnv, macEnv]),
      primaryEnvironmentId: serverEnv,
      collapsed: false,
      isHostCollapsed: (environmentId) => environmentId === serverEnv,
      showAllHostKeys: new Set(),
      routeRowThreadKey: scopedThreadKey(scopeThreadRef(serverEnv, srv2.id)),
    });

    expect(hosts?.[0]?.allThreads.map((t) => t.id)).toEqual([srv1.id, srv2.id]);
    expect(hosts?.[0]).toMatchObject({
      collapsed: true,
      threads: [srv2],
      hiddenThreads: [srv1],
      canShowLess: false,
    });
    expect(hosts?.[1]?.collapsed).toBe(false);
    expect(hosts?.[1]?.threads.map((t) => t.id)).toEqual([
      mac1.id,
      ...macTail.slice(0, 9).map((t) => t.id),
    ]);
    expect(hosts?.[1]?.hiddenThreads.map((t) => t.id)).toEqual([macTail[9]!.id]);
  });

  it("unpins every pinned General member including archived ones and pins only active unpinned members", () => {
    const serverGeneral = makeProject({
      id: "gen-srv",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      pinnedAt: "2026-11-30T10:00:00.000Z",
    });
    const macGeneral = makeProject({
      id: "gen-mac",
      title: "General",
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
    });
    const archivedGeneral = makeProject({
      id: "gen-archived",
      title: "General",
      environmentId: EnvironmentId.make("env-old"),
      workspaceRoot: "/old/general",
      archivedAt: "2026-11-29T00:00:00.000Z",
      pinnedAt: "2026-11-28T00:00:00.000Z",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [serverGeneral, macGeneral, archivedGeneral],
      groupScratchProjects: true,
      scratchProjectLabel: "No project",
      settings: DEFAULT_GROUPING_SETTINGS,
      primaryEnvironmentId: serverEnv,
      resolveEnvironmentLabel: (envId) => envId,
    });
    const [general] = consolidateGeneralFolderGroups(snapshots, serverEnv);

    expect(general?.pinned).toBe(true);
    expect(resolveGeneralPinTargetMembers(general!, false).map((m) => m.id)).toEqual([
      serverGeneral.id,
      archivedGeneral.id,
    ]);
    expect(resolveGeneralPinTargetMembers(general!, true).map((m) => m.id)).toEqual([
      macGeneral.id,
    ]);
  });

  it("clears an archived member's pin on a pre-existing merged General group", () => {
    const activeScratchGeneral = makeProject({
      id: "gen-srv-scratch",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      isScratch: true,
    });
    const archivedScratchGeneral = makeProject({
      id: "gen-mac-scratch",
      title: "General",
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      isScratch: true,
      archivedAt: "2026-11-29T00:00:00.000Z",
      pinnedAt: "2026-11-28T00:00:00.000Z",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [activeScratchGeneral, archivedScratchGeneral],
      groupScratchProjects: true,
      scratchProjectLabel: "General",
      settings: DEFAULT_GROUPING_SETTINGS,
      primaryEnvironmentId: serverEnv,
      resolveEnvironmentLabel: (envId) => (envId === serverEnv ? "Server" : "MacBook"),
    });
    expect(snapshots).toHaveLength(1);
    const [general] = consolidateGeneralFolderGroups(snapshots, serverEnv);
    expect(general?.pinned).toBe(true);
    expect(resolveGeneralPinTargetMembers(general!, false).map((m) => m.id)).toEqual([
      archivedScratchGeneral.id,
    ]);
  });

  it("consolidates multiple archived General groups into one archived General group", () => {
    const archivedServer = makeProject({
      id: "gen-srv-archived",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      archivedAt: "2026-11-29T00:00:00.000Z",
    });
    const archivedMac = makeProject({
      id: "gen-mac-archived",
      title: "General",
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      archivedAt: "2026-11-29T00:00:00.000Z",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [archivedServer, archivedMac],
      groupScratchProjects: true,
      scratchProjectLabel: "No project",
      settings: DEFAULT_GROUPING_SETTINGS,
      primaryEnvironmentId: serverEnv,
      resolveEnvironmentLabel: (envId) => (envId === serverEnv ? "Server" : "MacBook"),
    });
    const consolidated = consolidateGeneralFolderGroups(snapshots, serverEnv);

    expect(consolidated).toHaveLength(1);
    expect(consolidated[0]?.archived).toBe(true);
    expect(consolidated[0]?.pinned).toBe(false);
    expect(resolveGeneralPinTargetMembers(consolidated[0]!, true).map((m) => m.id)).toEqual([
      archivedServer.id,
      archivedMac.id,
    ]);
  });

  it("plans General compose on the default host or creates scratch on a reachable fallback host", () => {
    const serverGeneral = makeProject({
      id: "gen-srv",
      title: "General",
      environmentId: serverEnv,
      workspaceRoot: "/home/gwilliams/general",
      isScratch: true,
    });
    const macGeneral = makeProject({
      id: "gen-mac",
      title: "General",
      environmentId: macEnv,
      workspaceRoot: "/Users/gwilliams/general",
      isScratch: true,
    });

    // Default host online without General yet creates scratch on default before falling back.
    expect(
      planGeneralNewThread({
        candidates: [macGeneral],
        threads: [],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([serverEnv, macEnv]),
        canCreateScratchOn: (envId) => envId === serverEnv || envId === macEnv,
      }),
    ).toEqual({ kind: "open-scratch", environmentId: serverEnv });

    // Default host offline and reachable fallback host has no scratch project yet: open scratch on fallback.
    expect(
      planGeneralNewThread({
        candidates: [serverGeneral],
        threads: [],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([macEnv]),
        canCreateScratchOn: (envId) => envId === macEnv,
      }),
    ).toEqual({ kind: "open-scratch", environmentId: macEnv });

    // Default host offline and fallback host has an existing active General project: reuse it.
    expect(
      planGeneralNewThread({
        candidates: [serverGeneral, macGeneral],
        threads: [],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([macEnv]),
        canCreateScratchOn: (envId) => envId === macEnv,
      }),
    ).toEqual({ kind: "project", project: macGeneral });

    // Default host online with an active PM lead skips the PM-led host and picks the non-lead host.
    const serverLeadId = ThreadId.make("lead-srv");
    const ledServerGeneral = { ...serverGeneral, leadThreadId: serverLeadId };
    const activeLeadThread = makeThreadFixture({
      id: serverLeadId,
      environmentId: serverEnv,
      projectId: ledServerGeneral.id,
      title: "Server General PM",
    });
    expect(
      planGeneralNewThread({
        candidates: [ledServerGeneral, macGeneral],
        threads: [activeLeadThread],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([serverEnv, macEnv]),
        canCreateScratchOn: () => true,
      }),
    ).toEqual({ kind: "project", project: macGeneral });

    // Do not call open-scratch on a host whose active General project is PM-led.
    expect(
      planGeneralNewThread({
        candidates: [ledServerGeneral],
        threads: [activeLeadThread],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: serverEnv,
        connectedEnvironmentIds: new Set([serverEnv]),
        canCreateScratchOn: () => true,
      }),
    ).toBeNull();

    // No reachable host can open or create scratch.
    expect(
      planGeneralNewThread({
        candidates: [serverGeneral],
        threads: [],
        defaultEnvironmentId: serverEnv,
        primaryEnvironmentId: macEnv,
        connectedEnvironmentIds: new Set([macEnv]),
        canCreateScratchOn: () => false,
      }),
    ).toBeNull();
  });
});
