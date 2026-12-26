import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import {
  type GeneralNewThreadPlan,
  isGeneralProject,
  planGeneralNewThread,
} from "../components/sidebar/generalFolder.logic";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import { startScratchThread } from "../hooks/useScratchProject";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject } from "../state/entities";
import { resolveDefaultEnvironmentId } from "../state/environments";
import {
  environmentPresentations,
  environmentSummaries,
  knownEnvironmentMachineKindsAtom,
} from "../state/presentation";
import { localEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import {
  type ThreadActionProjectContext,
  resolveThreadActionProjectRef,
} from "./chatThreadActions";

const generalNewThreadInputsAtom = Atom.make((get) => {
  const candidates = get(environmentProjects.projectsAtom).filter(isGeneralProject);
  // The full shell list includes PM threads hidden by the navigation tag filter.
  const threads = candidates.some((project) => project.leadThreadId != null)
    ? get(environmentThreadShells.threadShellsAtom)
    : [];
  const serverConfigs = get(environmentPresentations.serverConfigsAtom);
  return {
    candidates,
    threads,
    connectedEnvironmentIds: new Set(get(environmentSummaries.connectedEnvironmentIdsAtom)),
    canCreateScratchOn: (environmentId: EnvironmentId) =>
      serverConfigs.get(environmentId)?.scratchWorkspaceRoot != null,
  };
}).pipe(Atom.withLabel("web-general-new-thread-inputs"));

const generalNewThreadPlanAtom = Atom.family((configuredEnvironmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    const defaultEnvironmentId = resolveDefaultEnvironmentId({
      configuredEnvironmentId,
      localEnvironmentId: get(localEnvironmentIdAtom),
      connectedEnvironmentIds: get(environmentSummaries.connectedEnvironmentIdsAtom),
      knownEnvironmentIds: get(environmentSummaries.identitiesAtom).map(
        (entry) => entry.environmentId,
      ),
      machineKindByEnvironmentId: get(knownEnvironmentMachineKindsAtom),
    });
    return planGeneralNewThread({
      ...get(generalNewThreadInputsAtom),
      defaultEnvironmentId,
      primaryEnvironmentId: get(primaryEnvironmentIdAtom),
    });
  }).pipe(Atom.withLabel("web-general-new-thread-plan")),
);

const generalNewThreadOnEnvironmentPlanAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const inputs = get(generalNewThreadInputsAtom);
    if (!inputs.connectedEnvironmentIds.has(environmentId)) return null;
    return planGeneralNewThread({
      ...inputs,
      candidates: inputs.candidates.filter((project) => project.environmentId === environmentId),
      defaultEnvironmentId: environmentId,
      connectedEnvironmentIds: new Set([environmentId]),
    });
  }).pipe(Atom.withLabel(`web-general-new-thread-on-environment:${environmentId}`)),
);

const generalNewThreadEnvironmentIdsAtom = Atom.make((get) => {
  const next = get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (id) => get(generalNewThreadOnEnvironmentPlanAtom(id)) !== null,
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-general-new-thread-environment-ids"));

export function useCanStartGeneralNewThreadOnEnvironment(enabled: boolean) {
  const environmentIds = useAtomValue(
    enabled ? generalNewThreadEnvironmentIdsAtom : emptyEnvironmentIdsAtom,
  );
  return (environmentId: EnvironmentId) => environmentIds.includes(environmentId);
}

const emptyEnvironmentIdsAtom = Atom.make<readonly EnvironmentId[]>([]);

const canStartGeneralNewThreadAtom = Atom.family((configuredEnvironmentId: EnvironmentId | null) =>
  generalNewThreadPlanAtom(configuredEnvironmentId).pipe(Atom.map((plan) => plan !== null)),
);
const generalNewThreadDisabledAtom = Atom.make(false);

export function useCanStartGeneralNewThread(enabled = true): boolean {
  const configuredEnvironmentId = useClientSettings((settings) => settings.defaultEnvironmentId);
  return useAtomValue(
    enabled ? canStartGeneralNewThreadAtom(configuredEnvironmentId) : generalNewThreadDisabledAtom,
  );
}

async function startGeneralNewThreadFromPlan(
  plan: GeneralNewThreadPlan<{ environmentId: EnvironmentId; id: ProjectId }> | null,
  handleNewThread: NewThreadHandler,
): Promise<boolean> {
  if (plan === null) return false;
  if (plan.kind === "open-scratch") {
    await startScratchThread(appAtomRegistry, plan.environmentId, handleNewThread);
  } else {
    await handleNewThread(scopeProjectRef(plan.project.environmentId, plan.project.id));
  }
  return true;
}

export function startGeneralNewThread(handleNewThread: NewThreadHandler): Promise<boolean> {
  return startGeneralNewThreadFromPlan(
    appAtomRegistry.get(generalNewThreadPlanAtom(getClientSettings().defaultEnvironmentId)),
    handleNewThread,
  );
}

export function startGeneralNewThreadOnEnvironment(
  environmentId: EnvironmentId,
  handleNewThread: NewThreadHandler,
): Promise<boolean> {
  return startGeneralNewThreadFromPlan(
    appAtomRegistry.get(generalNewThreadOnEnvironmentPlanAtom(environmentId)),
    handleNewThread,
  );
}

export async function startNewThreadInProject(
  projectRef: ScopedProjectRef | null,
  handleNewThread: NewThreadHandler,
): Promise<boolean> {
  if (projectRef === null) return false;
  const project = readProject(projectRef);
  if (project !== null && isGeneralProject(project)) return startGeneralNewThread(handleNewThread);
  await handleNewThread(projectRef);
  return true;
}

export function startNewThreadFromContext(
  context: ThreadActionProjectContext & { readonly handleNewThread: NewThreadHandler },
): Promise<boolean> {
  return startNewThreadInProject(resolveThreadActionProjectRef(context), context.handleNewThread);
}
