import type { ScopedThreadRef } from "@t3tools/contracts";
import { isSlashCommandPrompt } from "@t3tools/shared/model";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";

export type ProjectLeadThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "title" | "archivedAt" | "deletedAt"
>;

export type ProjectLeadWorkerCandidate = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "title" | "archivedAt" | "deletedAt" | "delegatedFrom" | "lineage"
>;

export function projectLeadThreadKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
): string {
  return `${thread.environmentId}:${thread.id}`;
}

export function resolveProjectLead<
  T extends Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt" | "deletedAt"
  >,
>(
  project: Pick<EnvironmentProject, "id" | "environmentId" | "leadThreadId">,
  threads: readonly T[],
): T | undefined {
  if (project.leadThreadId == null) return undefined;
  return threads.find(
    (thread) =>
      thread.id === project.leadThreadId &&
      thread.environmentId === project.environmentId &&
      thread.projectId === project.id &&
      thread.archivedAt === null &&
      thread.deletedAt === null,
  );
}

/**
 * A project's `<Short> schedules` thread hosts scheduled tasks on the PM's behalf;
 * it is never treated as a delegated worker even if launched from the PM.
 */
export function isProjectLeadSchedulesHolder(leadTitle: string, threadTitle: string): boolean {
  const short = /^(.+?)\s+PM$/i.exec(leadTitle.trim())?.[1];
  if (!short) return false;
  return threadTitle.trim().toLowerCase() === `${short.toLowerCase()} schedules`;
}

export function isProjectLeadWorker(
  lead: Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">,
  thread: ProjectLeadWorkerCandidate,
): boolean {
  if (
    projectLeadThreadKey(lead) === projectLeadThreadKey(thread) ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    isProjectLeadSchedulesHolder(lead.title, thread.title)
  ) {
    return false;
  }
  if (thread.delegatedFrom != null) {
    return (
      thread.delegatedFrom.threadId === lead.id &&
      thread.delegatedFrom.environmentId === lead.environmentId
    );
  }
  return (
    thread.environmentId === lead.environmentId &&
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.parentThreadId === lead.id
  );
}

export function workerDelegationParentRef(
  thread:
    | Pick<EnvironmentThreadShell, "environmentId" | "delegatedFrom" | "lineage">
    | null
    | undefined,
): ScopedThreadRef | null {
  if (!thread) return null;
  if (thread.delegatedFrom != null) {
    return {
      environmentId: thread.delegatedFrom.environmentId,
      threadId: thread.delegatedFrom.threadId,
    };
  }
  if (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.parentThreadId !== null
  ) {
    return {
      environmentId: thread.environmentId,
      threadId: thread.lineage.parentThreadId,
    };
  }
  return null;
}

export function resolveWorkerLead<T extends ProjectLeadThread>(
  project: Pick<EnvironmentProject, "id" | "environmentId" | "leadThreadId"> | null | undefined,
  leadCandidate: T | null | undefined,
  thread: ProjectLeadWorkerCandidate | null | undefined,
): T | null {
  if (!project || !leadCandidate || !thread) return null;
  const lead = resolveProjectLead(project, [leadCandidate]);
  if (!lead) return null;
  return isProjectLeadWorker(lead, thread) ? lead : null;
}

export function appendLeadMessageReference(previousPrompt: string, reference: string): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt reference sent to the lead agent
  return `${previousPrompt ? `${previousPrompt}\n\n` : ""}Re: ${reference}\n`;
}

export function formatLeadRoutedMessage(reference: string, text: string): string {
  const trimmed = text.trim();
  const prefix = `Re: ${reference}`;
  if (!trimmed) return prefix;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}\n${trimmed}`;
}

const projectLeadUnlocks = new Map<string, symbol>();
const projectLeadUnlockListeners = new Set<() => void>();

function notifyProjectLeadUnlockListeners() {
  for (const listener of projectLeadUnlockListeners) {
    listener();
  }
}

export function getProjectLeadUnlockToken(threadKey: string): symbol | undefined {
  return projectLeadUnlocks.get(threadKey);
}

export function isProjectLeadUnlocked(threadKey: string): boolean {
  return projectLeadUnlocks.has(threadKey);
}

export function setProjectLeadUnlocked(threadKey: string, unlocked: boolean): void {
  if (unlocked) {
    projectLeadUnlocks.set(threadKey, Symbol());
    notifyProjectLeadUnlockListeners();
    return;
  }
  if (projectLeadUnlocks.delete(threadKey)) {
    notifyProjectLeadUnlockListeners();
  }
}

export function subscribeProjectLeadUnlocks(listener: () => void): () => void {
  projectLeadUnlockListeners.add(listener);
  return () => {
    projectLeadUnlockListeners.delete(listener);
  };
}

const DIRECT_PREFIX = /^!direct(\s|$)/;

export function prefixDirectMessage(text: string): string {
  return DIRECT_PREFIX.test(text) ? text : `!direct ${text}`;
}

export function directMessageForSubmission(
  text: string,
  threadKey: string,
  permission: symbol | undefined,
): string {
  return !isSlashCommandPrompt(text) &&
    permission !== undefined &&
    projectLeadUnlocks.get(threadKey) === permission
    ? prefixDirectMessage(text)
    : text;
}

export type WorkerSendRoute =
  | { readonly target: "worker"; readonly text: string }
  | { readonly target: "lead"; readonly text: string };

export function resolveWorkerSendRoute(input: {
  readonly text: string;
  readonly workerText?: string;
  readonly workerKey: string;
  readonly workerReference: string;
  readonly hasWorkerLead: boolean;
  readonly directPermission: symbol | undefined;
}): WorkerSendRoute {
  const workerText = input.workerText ?? input.text;
  if (!input.hasWorkerLead) {
    return { target: "worker", text: workerText };
  }
  const hasValidDirectUnlock =
    input.directPermission !== undefined &&
    projectLeadUnlocks.get(input.workerKey) === input.directPermission;
  if (hasValidDirectUnlock) {
    return {
      target: "worker",
      text:
        workerText.trim() !== "" && !isSlashCommandPrompt(workerText)
          ? prefixDirectMessage(workerText)
          : workerText,
    };
  }
  return {
    target: "lead",
    text: formatLeadRoutedMessage(input.workerReference, input.text),
  };
}
