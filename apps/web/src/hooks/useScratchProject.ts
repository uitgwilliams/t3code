import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { useContext } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  type EnvironmentPresentation,
  resolveDefaultEnvironmentId,
  useEnvironments,
  useKnownEnvironmentMachineKinds,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";
import { useClientSettings } from "./useSettings";

async function reportScratchFailure(error: unknown, title?: string) {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: title ?? m(msg("Could not start without a project")),
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

type ScratchEnvironment = Pick<EnvironmentPresentation, "connection" | "serverConfig"> & {
  readonly environmentId: EnvironmentId;
};

export function createScratchProjectActions(input: {
  readonly environments: () => Iterable<ScratchEnvironment>;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly defaultEnvironmentId?: () => EnvironmentId | null;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly handleNewThread: NewThreadHandler;
}) {
  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    let environment: ScratchEnvironment | undefined;
    for (const entry of input.environments()) {
      if (entry.environmentId === environmentId) environment = entry;
    }
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  // The default host wins (falling back to primary, then the current host) so General starts there.
  const scratchEnvironmentId = (fallback: EnvironmentId | null): EnvironmentId | null => {
    const preferred = input.defaultEnvironmentId?.() ?? null;
    if (preferred !== null && scratchWorkspaceRootFor(preferred) !== null) return preferred;
    const primary = input.primaryEnvironmentId();
    if (primary !== null && scratchWorkspaceRootFor(primary) !== null) return primary;
    if (fallback !== null && scratchWorkspaceRootFor(fallback) !== null) return fallback;
    const offering = [...input.environments()].filter(
      (entry) => scratchWorkspaceRootFor(entry.environmentId) !== null,
    );
    return offering.length === 1 ? (offering[0]?.environmentId ?? null) : null;
  };

  return {
    scratchWorkspaceRootFor,
    scratchEnvironmentId,
    openScratchProject: (environmentId: EnvironmentId, failureTitle?: string) =>
      openScratchProject(input.registry, environmentId, failureTitle),
    startScratchThread: (environmentId: EnvironmentId) =>
      startScratchThread(input.registry, environmentId, input.handleNewThread),
  };
}

async function openScratchProject(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  failureTitle?: string,
): Promise<EnvironmentProject | null> {
  const command = projectEnvironment.openScratch;
  const result = await runAtomCommand(
    registry,
    command,
    { environmentId, input: {} },
    { label: command.label, reportFailure: false, reportDefect: true },
  );
  if (result._tag === "Success") return result.value;
  if (!isAtomCommandInterrupted(result)) {
    await reportScratchFailure(squashAtomCommandFailure(result), failureTitle);
  }
  return null;
}

export async function startScratchThread(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  handleNewThread: NewThreadHandler,
) {
  const project = await openScratchProject(registry, environmentId);
  if (project) {
    await handleNewThread(scopeProjectRef(project.environmentId, project.id)).catch(
      (error: unknown) => reportScratchFailure(error),
    );
  }
}

export function useScratchProject() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useLocalEnvironmentId();
  const machineKindByEnvironmentId = useKnownEnvironmentMachineKinds();
  const configuredDefaultEnvironmentId = useClientSettings(
    (settings) => settings.defaultEnvironmentId,
  );
  const defaultEnvironmentId = resolveDefaultEnvironmentId({
    configuredEnvironmentId: configuredDefaultEnvironmentId,
    localEnvironmentId: primaryEnvironmentId ?? localEnvironmentId,
    connectedEnvironmentIds: environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
    machineKindByEnvironmentId,
    knownEnvironmentIds: environments.map((environment) => environment.environmentId),
  });
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primaryEnvironmentId,
    defaultEnvironmentId: () => defaultEnvironmentId,
    registry,
    handleNewThread,
  });
}
