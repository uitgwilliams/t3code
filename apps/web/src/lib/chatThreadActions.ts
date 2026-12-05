import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ScopedProjectRef,
} from "@t3tools/contracts";
import type { ComposerThreadDraftState, DraftThreadEnvMode } from "../composerDraftStore";
import {
  type GeneralLeadExclusionInput,
  isGeneralProject,
  planGeneralNewThread,
} from "../components/sidebar/generalFolder.logic";
import type { Project } from "../types";

type ComposerModelSelectionState = Pick<
  ComposerThreadDraftState,
  "activeProvider" | "modelSelectionByProvider" | "modelSelectionExplicit"
>;

interface ThreadContextLike {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}

interface NewThreadHandler {
  (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
    },
  ): Promise<unknown>;
}

export type GeneralThreadRouting = {
  readonly projects: ReadonlyArray<
    Pick<Project, "environmentId" | "id" | "title" | "isScratch" | "archivedAt" | "leadThreadId">
  >;
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly canCreateScratchOn?: ((environmentId: EnvironmentId) => boolean) | undefined;
  readonly startScratchThread?: ((environmentId: EnvironmentId) => Promise<unknown>) | undefined;
} & GeneralLeadExclusionInput;

export interface ChatThreadActionContext {
  readonly activeDraftThread: ThreadContextLike | null;
  readonly activeThread: ThreadContextLike | undefined;
  readonly defaultProjectRef: ScopedProjectRef | null;
  readonly handleNewThread: NewThreadHandler;
  readonly resolveProjectRef?:
    | ((projectRef: ScopedProjectRef) => ScopedProjectRef | null)
    | undefined;
  readonly generalRouting?: GeneralThreadRouting | undefined;
}

export function resolveNewDraftStartFromOrigin(input: {
  envMode: DraftThreadEnvMode;
  newWorktreesStartFromOrigin: boolean;
}): boolean {
  return input.envMode === "worktree" && input.newWorktreesStartFromOrigin;
}

export function resolveNewThreadModelSelectionOverride(input: {
  readonly projectDefaultSelection: ModelSelection | null;
  readonly carrySelection: ModelSelection | null;
  readonly carrySourceDraftId: string | null;
  readonly destinationDraftId: string;
}): ModelSelection | null {
  return (
    input.projectDefaultSelection ??
    (input.carrySourceDraftId === input.destinationDraftId ? null : input.carrySelection)
  );
}

export function hasExplicitComposerModelSelection(
  draft: ComposerModelSelectionState | null | undefined,
): boolean {
  const activeProvider = draft?.activeProvider;
  return (
    draft?.modelSelectionExplicit === true &&
    activeProvider !== null &&
    activeProvider !== undefined &&
    draft.modelSelectionByProvider[activeProvider] !== undefined
  );
}

export function threadHasStarted(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "itemCount" | "runtime"> | null | undefined,
): boolean {
  return Boolean(thread && (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime));
}

/**
 * A draft is seeded from sticky state, project defaults, prompt links, or a carried selection.
 * That seed is what an unstarted thread sends; once the thread has started, its own selection
 * wins unless the user picked a model or traits for it.
 */
export function draftModelSelectionApplies(
  draft: Pick<ComposerThreadDraftState, "modelSelectionExplicit"> | null | undefined,
  threadStarted: boolean,
): boolean {
  return !threadStarted || draft?.modelSelectionExplicit === true;
}

function resolveRawThreadActionProjectRef(
  context: ChatThreadActionContext,
): ScopedProjectRef | null {
  return context.activeThread
    ? scopeProjectRef(context.activeThread.environmentId, context.activeThread.projectId)
    : context.activeDraftThread
      ? scopeProjectRef(
          context.activeDraftThread.environmentId,
          context.activeDraftThread.projectId,
        )
      : context.defaultProjectRef;
}

function planGeneralTargetForProjectRef(
  projectRef: ScopedProjectRef,
  generalRouting: GeneralThreadRouting,
) {
  const activeProject = generalRouting.projects.find(
    (candidate) =>
      candidate.environmentId === projectRef.environmentId && candidate.id === projectRef.projectId,
  );
  if (!activeProject || !isGeneralProject(activeProject)) return null;
  return planGeneralNewThread({
    candidates: generalRouting.projects,
    defaultEnvironmentId: generalRouting.defaultEnvironmentId,
    primaryEnvironmentId: generalRouting.primaryEnvironmentId,
    connectedEnvironmentIds: generalRouting.connectedEnvironmentIds,
    ...(generalRouting.ledProjectKeys !== undefined
      ? { ledProjectKeys: generalRouting.ledProjectKeys }
      : { threads: generalRouting.threads }),
    ...(generalRouting.canCreateScratchOn
      ? { canCreateScratchOn: generalRouting.canCreateScratchOn }
      : {}),
  });
}

export function resolveThreadActionProjectRef(
  context: ChatThreadActionContext,
): ScopedProjectRef | null {
  const projectRef = resolveRawThreadActionProjectRef(context);
  if (projectRef === null) return null;
  if (context.generalRouting) {
    const plan = planGeneralTargetForProjectRef(projectRef, context.generalRouting);
    if (plan?.kind === "project") {
      return scopeProjectRef(plan.project.environmentId, plan.project.id);
    }
  }
  return context.resolveProjectRef ? context.resolveProjectRef(projectRef) : projectRef;
}

export async function startNewThreadFromContext(
  context: ChatThreadActionContext,
): Promise<boolean> {
  const rawProjectRef = resolveRawThreadActionProjectRef(context);
  if (!rawProjectRef) {
    return false;
  }

  if (context.generalRouting) {
    const plan = planGeneralTargetForProjectRef(rawProjectRef, context.generalRouting);
    if (plan?.kind === "open-scratch" && context.generalRouting.startScratchThread) {
      await context.generalRouting.startScratchThread(plan.environmentId);
      return true;
    }
    if (plan?.kind === "project") {
      await context.handleNewThread(scopeProjectRef(plan.project.environmentId, plan.project.id));
      return true;
    }
  }

  const projectRef = context.resolveProjectRef
    ? context.resolveProjectRef(rawProjectRef)
    : rawProjectRef;
  if (!projectRef) {
    return false;
  }

  await context.handleNewThread(projectRef);
  return true;
}
