import type { OperationsQueryState } from "@t3tools/client-runtime/operations-dashboard/state";
import type {
  OperationsCapabilities,
  OperationsCoverageState,
} from "@t3tools/contracts/operations/common";
import type { EnvironmentPresentation } from "../../state/environments";

function supportsOverview(capability: OperationsCapabilities | undefined) {
  return capability?.read === true && capability.views.includes("overview");
}

export function supportsOperations(capability: OperationsCapabilities | undefined) {
  return supportsOverview(capability) || (capability?.read === true && capability.feed === true);
}

export function offersOperations(environment: EnvironmentPresentation) {
  return (
    environment.connection.phase === "connected" &&
    supportsOperations(environment.serverConfig?.environment.capabilities.operations)
  );
}

function readId(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readOperationsSearch(raw: Record<string, unknown>): {
  env?: string | undefined;
  project?: string | undefined;
  window?: "7d" | undefined;
} {
  return {
    env: readId(raw.env),
    project: readId(raw.project),
    window: raw.window === "7d" ? "7d" : undefined,
  };
}

export function freshnessOverride(
  status: OperationsQueryState<unknown>["status"],
  hasSources: boolean,
) {
  if (!hasSources) return "hidden";
  if (status === "error") return "stale";
  return status === "disconnected" ? "disconnected" : null;
}

export function leadThreadState(coverage: OperationsCoverageState, hasThread: boolean) {
  if (coverage === "unavailable" || coverage === "not_covered") return "unknown";
  if (hasThread) return "known";
  return coverage === "covered" ? "none" : "unknown";
}

export function progressCoverage(
  coverage: OperationsCoverageState,
  counts: readonly (number | null)[],
) {
  if (coverage === "unavailable" || coverage === "not_covered" || counts.includes(null))
    return "unknown";
  return coverage === "partial" ? "partial" : "complete";
}
