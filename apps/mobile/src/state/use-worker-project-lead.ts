import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveWorkerLead,
  workerDelegationParentRef,
} from "@t3tools/client-runtime/state/threads";

import { useProject, useThreadShell } from "./entities";

export function useWorkerProjectLead(
  thread: EnvironmentThreadShell | null | undefined,
): EnvironmentThreadShell | null {
  const delegationParentRef = workerDelegationParentRef(thread);
  const delegationParent = useThreadShell(delegationParentRef);
  const delegationParentProjectRef = delegationParent
    ? scopeProjectRef(delegationParent.environmentId, delegationParent.projectId)
    : null;
  const delegationParentProject = useProject(delegationParentProjectRef);
  return resolveWorkerLead(delegationParentProject, delegationParent, thread);
}
