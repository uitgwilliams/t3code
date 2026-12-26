import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { MonitorMachine } from "@t3tools/contracts/monitors";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";

export function offersMonitors(support: boolean | undefined, canRead: boolean) {
  return support === true && canRead;
}

export function useMonitorsAccess() {
  const environmentId = usePrimaryEnvironmentId();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  return {
    environmentId: offersMonitors(
      presentation?.serverConfig?.environment.capabilities.monitors,
      canRead,
    )
      ? environmentId
      : null,
    connected: presentation?.connection.phase === "connected",
  };
}

/**
 * The server answered that Monitors is not to be had. A dropped connection, or a session that has
 * not answered yet, is not that.
 */
export function useMonitorsAccessLost(): boolean {
  const environmentId = usePrimaryEnvironmentId();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const denied = useEnvironmentScopeDenied(environmentId, AuthDiagnosticsReadScope);
  const config = presentation?.serverConfig;
  return denied || (config != null && config.environment.capabilities.monitors !== true);
}

export function useMainWindowMonitorsAvailable() {
  const { environmentId } = useMonitorsAccess();
  return useOwnerWindow() === window && environmentId !== null;
}

export function threadPanelTakesEdge(
  before: { isOpen: boolean; activeSurfaceId: string | null },
  after: { isOpen: boolean; activeSurfaceId: string | null },
  activated = false,
) {
  return (
    after.isOpen &&
    (activated || !before.isOpen || before.activeSurfaceId !== after.activeSurfaceId)
  );
}

export function monitorStatus(machine: MonitorMachine, connected: boolean) {
  return connected ? machine.status : "disconnected";
}

export function resolveMonitorTab(tab: string, machines: readonly Pick<MonitorMachine, "id">[]) {
  if (tab === "ci" || tab === "alert-settings") return tab;
  return machines.some(({ id }) => tab === `host:${id}`) ? tab : "overview";
}

export function monitorsDockBounds(viewport: number, workspace: number) {
  const overlay = viewport < 980 || workspace < 720;
  const max = Math.max(
    360,
    Math.min(Math.floor((viewport * 7) / 10), overlay ? viewport : workspace - 360),
  );
  return { overlay, full: viewport <= 760, max };
}
