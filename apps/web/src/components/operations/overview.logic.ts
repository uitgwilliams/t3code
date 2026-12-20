import type { OperationsCapabilities } from "@t3tools/contracts";
import type { EnvironmentPresentation } from "../../state/environments";

export function supportsOverview(capability: OperationsCapabilities | undefined) {
  return capability?.read === true && capability.views.includes("overview");
}

export function offersOperations(environment: EnvironmentPresentation) {
  return (
    environment.connection.phase === "connected" &&
    supportsOverview(environment.serverConfig?.environment.capabilities.operations)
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
