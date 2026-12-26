import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { isGeneralProject } from "../components/sidebar/generalFolder.logic";
import {
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroupingSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import {
  type EnvironmentPresentation,
  resolveDefaultEnvironmentId,
  useEnvironments,
  useKnownEnvironmentMachineKinds,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useClientSettings } from "./useSettings";

export function resolveLogicalProjectEnvironments(input: {
  readonly activeProject: EnvironmentProject | null;
  readonly generalDraft: boolean;
  readonly environments: ReadonlyArray<
    Pick<EnvironmentPresentation, "environmentId" | "label" | "connection" | "serverConfig"> &
      Partial<Pick<EnvironmentPresentation, "pinned">>
  >;
  readonly allProjects: ReadonlyArray<EnvironmentProject>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly projectGroupingSettings: ProjectGroupingSettings;
}): readonly EnvironmentOption[] {
  const {
    activeProject,
    generalDraft,
    environments,
    allProjects,
    primaryEnvironmentId,
    defaultEnvironmentId,
    projectGroupingSettings,
  } = input;
  if (!activeProject) return [];
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const envs: EnvironmentOption[] = [];
  const pushEnvironment = (environmentId: EnvironmentId, projectId: ProjectId | null) => {
    const environment = environmentById.get(environmentId) ?? null;
    envs.push({
      environmentId,
      projectId,
      label: environment?.label ?? environmentId,
      isPrimary: environmentId === primaryEnvironmentId,
      isDefault:
        defaultEnvironmentId !== null
          ? environmentId === defaultEnvironmentId
          : environmentId === primaryEnvironmentId,
      online: environment ? environment.connection.phase === "connected" : false,
      pinned: environment?.pinned === true,
      machine: resolveEnvironmentMachineKind(environment?.serverConfig ?? null),
    });
  };
  if (generalDraft) {
    for (const environment of environments) {
      const online = environment.connection.phase === "connected";
      const scratchRoot = availableScratchWorkspaceRoot(
        environment.connection.phase,
        environment.serverConfig,
      );
      const matchingProject =
        environment.environmentId === activeProject.environmentId
          ? activeProject
          : (allProjects.find(
              (p) =>
                p.environmentId === environment.environmentId &&
                (isScratchProject(p, scratchRoot) || (p.archivedAt == null && isGeneralProject(p))),
            ) ?? null);
      if (
        online &&
        scratchRoot === null &&
        matchingProject === null &&
        environment.environmentId !== activeProject.environmentId
      ) {
        continue;
      }
      pushEnvironment(environment.environmentId, matchingProject?.id ?? null);
    }
  } else {
    const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
    const seen = new Set<string>();
    for (const p of allProjects) {
      if (seen.has(p.environmentId)) continue;
      if (deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) !== logicalKey) continue;
      seen.add(p.environmentId);
      pushEnvironment(p.environmentId, p.id);
    }
  }
  envs.sort((a, b) => {
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    const aDefault = a.isDefault ?? a.isPrimary;
    const bDefault = b.isDefault ?? b.isPrimary;
    if (aDefault !== bDefault) return aDefault ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    const aOnline = a.online !== false;
    const bOnline = b.online !== false;
    if (aOnline !== bOnline) return aOnline ? -1 : 1;
    return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
  });
  return envs;
}

export function useLogicalProjectEnvironments(
  activeProject: EnvironmentProject | null,
  scratchDraft: boolean,
): readonly EnvironmentOption[] {
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useLocalEnvironmentId();
  const machineKindByEnvironmentId = useKnownEnvironmentMachineKinds();
  const configuredDefaultEnvironmentId = useClientSettings(
    (settings) => settings.defaultEnvironmentId,
  );
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const defaultEnvironmentId = resolveDefaultEnvironmentId({
    configuredEnvironmentId: configuredDefaultEnvironmentId,
    localEnvironmentId: primaryEnvironmentId ?? localEnvironmentId,
    connectedEnvironmentIds: environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
    machineKindByEnvironmentId,
    knownEnvironmentIds: environments.map((environment) => environment.environmentId),
  });
  return resolveLogicalProjectEnvironments({
    activeProject,
    generalDraft: scratchDraft,
    environments,
    allProjects,
    primaryEnvironmentId,
    defaultEnvironmentId,
    projectGroupingSettings,
  });
}
