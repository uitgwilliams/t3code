import type { ScopedThreadRef } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveWorkerLeadState,
  workerDelegationParentRef,
  type WorkerLeadState,
} from "@t3tools/client-runtime/state/threads";

import { appAtomRegistry } from "./atom-registry";
import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";
import { useProjects, useThreadShell } from "./entities";

export function useWorkerProjectLeadState(
  thread: EnvironmentThreadShell | null | undefined,
): WorkerLeadState<EnvironmentThreadShell> {
  const delegationParentRef = workerDelegationParentRef(thread);
  const delegationParent = useThreadShell(delegationParentRef);
  const projects = useProjects();
  return resolveWorkerLeadState(projects, delegationParent, thread);
}

export function readWorkerProjectLeadState(workerRef: ScopedThreadRef) {
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(workerRef));
  const parentRef = workerDelegationParentRef(thread);
  return resolveWorkerLeadState(
    appAtomRegistry.get(environmentProjects.projectsAtom),
    parentRef ? appAtomRegistry.get(environmentThreadShells.threadShellAtom(parentRef)) : null,
    thread,
  );
}

export function useWorkerProjectLead(
  thread: EnvironmentThreadShell | null | undefined,
): EnvironmentThreadShell | null {
  const state = useWorkerProjectLeadState(thread);
  return state.status === "live" ? state.lead : null;
}
