import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

export type ProjectLeadAction = "make-project-lead" | "clear-project-lead";

export function projectLeadAction(
  thread: EnvironmentThreadShell,
  m: MessageResolver,
): ContextMenuItem<ProjectLeadAction>[] {
  const project = readProject(scopeProjectRef(thread.environmentId, thread.projectId));
  if (
    !project ||
    thread.archivedAt !== null ||
    thread.delegatedFrom !== null ||
    !isListedThreadLineage(thread.lineage)
  )
    return [];
  const disabled = !appAtomRegistry.get(
    projectEnvironment.update.permissionAtom(thread.environmentId),
  );
  return project.leadThreadId === thread.id
    ? [{ id: "clear-project-lead", label: m(msg("Clear project lead")), icon: "crown", disabled }]
    : [{ id: "make-project-lead", label: m(msg("Make project lead")), icon: "crown", disabled }];
}

export function useUpdateProjectLead() {
  const update = useOrchestrationCommand(projectEnvironment.update);
  return (thread: EnvironmentThreadShell, action: ProjectLeadAction) => {
    if (!appAtomRegistry.get(projectEnvironment.update.permissionAtom(thread.environmentId)))
      return;
    if (
      action === "clear-project-lead" &&
      readProject(scopeProjectRef(thread.environmentId, thread.projectId))?.leadThreadId !==
        thread.id
    )
      return;
    void update({
      environmentId: thread.environmentId,
      input: {
        projectId: thread.projectId,
        leadThreadId: action === "make-project-lead" ? thread.id : null,
      },
    });
  };
}
