import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { isGeneralProject, planGeneralNewThread } from "../components/sidebar/generalFolder.logic";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import { startScratchThread } from "../hooks/useScratchProject";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject } from "../state/entities";
import { resolveDefaultEnvironmentId } from "../state/environments";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { localEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import {
  type ThreadActionProjectContext,
  resolveThreadActionProjectRef,
} from "./chatThreadActions";

const generalNewThreadPlanAtom = Atom.family((configuredEnvironmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    const candidates = get(environmentProjects.projectsAtom).filter(isGeneralProject);
    const connectedEnvironmentIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
    const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
    const defaultEnvironmentId = resolveDefaultEnvironmentId({
      configuredEnvironmentId,
      localEnvironmentId: get(localEnvironmentIdAtom),
      connectedEnvironmentIds,
      knownEnvironmentIds: get(environmentSummaries.identitiesAtom).map(
        (entry) => entry.environmentId,
      ),
    });
    // The full shell list includes PM threads hidden by the navigation tag filter.
    const threads = candidates.some((project) => project.leadThreadId != null)
      ? get(environmentThreadShells.threadShellsAtom)
      : [];
    return planGeneralNewThread({
      candidates,
      threads,
      defaultEnvironmentId,
      primaryEnvironmentId,
      connectedEnvironmentIds: new Set(connectedEnvironmentIds),
      canCreateScratchOn: (environmentId) =>
        get(environmentPresentations.serverConfigsAtom).get(environmentId)?.scratchWorkspaceRoot !=
        null,
    });
  }).pipe(Atom.withLabel("web-general-new-thread-plan")),
);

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

export async function startGeneralNewThread(handleNewThread: NewThreadHandler): Promise<boolean> {
  const plan = appAtomRegistry.get(
    generalNewThreadPlanAtom(getClientSettings().defaultEnvironmentId),
  );
  if (plan === null) return false;
  if (plan.kind === "open-scratch") {
    await startScratchThread(appAtomRegistry, plan.environmentId, handleNewThread);
  } else {
    await handleNewThread(scopeProjectRef(plan.project.environmentId, plan.project.id));
  }
  return true;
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
