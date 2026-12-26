import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  resolveWorkerLeadState,
  workerDelegationParentRef,
} from "@t3tools/client-runtime/state/threads";

import { appAtomRegistry } from "./atom-registry";
import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";

export function workerStillRoutesToLead(workerRef: ScopedThreadRef, leadRef: ScopedThreadRef) {
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(workerRef));
  const parentRef = workerDelegationParentRef(thread);
  const state = resolveWorkerLeadState(
    appAtomRegistry.get(environmentProjects.projectsAtom),
    parentRef ? appAtomRegistry.get(environmentThreadShells.threadShellAtom(parentRef)) : null,
    thread,
  );
  return (
    state.status === "live" &&
    state.lead.id === leadRef.threadId &&
    state.lead.environmentId === leadRef.environmentId
  );
}
