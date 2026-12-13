import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { RolesSettingsPanel } from "../components/settings/RolesSettingsPanel";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useEnvironments } from "../state/environments";

function RolesRoute() {
  const gt = useGT();
  const { env, scope } = Route.useSearch();
  const { environment: selected } = useSettingsScope();
  const { environments } = useEnvironments();
  const environment =
    env === undefined ? selected : environments.find((entry) => entry.environmentId === env);
  const navigate = Route.useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const eligible = environments.filter(
    (entry) =>
      entry.connection.phase === "connected" &&
      entry.serverConfig?.environment.capabilities.roleRouting?.read === true,
  );
  if (
    !environment ||
    !eligible.some((entry) => entry.environmentId === environment.environmentId)
  ) {
    return (
      <SettingsScopeNotice
        target="environment"
        eligibleEnvironmentIds={eligible.map((entry) => entry.environmentId)}
      >
        {gt`Roles inspection is unavailable for this environment. Choose a connected environment that supports Roles.`}
      </SettingsScopeNotice>
    );
  }
  return (
    <RolesSettingsPanel
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      requestedScope={scope}
      hash={hash}
      selectScope={(scope) =>
        void navigate({
          search: (previous) => ({ ...previous, scope }),
          hash,
          resetScroll: false,
          hashScrollIntoView: false,
        })
      }
      selectAnchor={(hash) =>
        void navigate({ search: true, hash, resetScroll: false, hashScrollIntoView: false })
      }
    />
  );
}

export const Route = createFileRoute("/_chat/settings/roles")({
  validateSearch: (raw: Record<string, unknown>): { env?: string; scope?: string } => ({
    ...(typeof raw.env === "string" ? { env: raw.env } : {}),
    ...(typeof raw.scope === "string" ? { scope: raw.scope } : {}),
  }),
  component: RolesRoute,
});
