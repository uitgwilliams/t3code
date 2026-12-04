import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import {
  updateClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";
import {
  type EnvironmentPresentation,
  resolveDefaultEnvironmentId,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const AUTO_VALUE = "action:auto";
const environmentValue = (id: EnvironmentId) => `env:${id}`;

export function DefaultEnvironmentSetting({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const configuredEnvironmentId = useClientSettings((settings) => settings.defaultEnvironmentId);
  const settingsHydrated = useClientSettingsHydrated();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useLocalEnvironmentId();

  if (environments.length < 2 && configuredEnvironmentId === null) {
    return null;
  }

  const connectedEnvironmentIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const fallbackEnvironmentId = resolveDefaultEnvironmentId({
    configuredEnvironmentId: null,
    localEnvironmentId: primaryEnvironmentId ?? localEnvironmentId,
    connectedEnvironmentIds,
    knownEnvironmentIds: environments.map((environment) => environment.environmentId),
  });
  const fallbackEnvironment =
    fallbackEnvironmentId === null
      ? null
      : (environments.find((environment) => environment.environmentId === fallbackEnvironmentId) ??
        null);
  const autoLabel = fallbackEnvironment
    ? gt("Automatic ({host})", { host: fallbackEnvironment.label })
    : gt("Automatic", { $context: "default host setting" });

  const configuredPresent =
    configuredEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === configuredEnvironmentId);
  const selectedValue = configuredPresent ? environmentValue(configuredEnvironmentId) : AUTO_VALUE;

  const items = [
    { value: AUTO_VALUE, label: autoLabel },
    ...environments.map((environment) => ({
      value: environmentValue(environment.environmentId),
      label: environment.label,
    })),
  ];

  const { id, title } = searchableSetting("default-host");
  return (
    <SettingsSection title={title} hideTitle>
      <SettingsRow
        id={id}
        title={title}
        description={gt(
          "Used by default for new General threads. Threads on this host omit the host icon in the sidebar.",
        )}
        control={
          <Select
            items={items}
            value={selectedValue}
            disabled={!settingsHydrated}
            onValueChange={(value) => {
              if (value === null) return;
              if (value === AUTO_VALUE) {
                updateClientSettings({ defaultEnvironmentId: null });
              } else if (value.startsWith("env:")) {
                updateClientSettings({
                  defaultEnvironmentId: value.slice(4) as EnvironmentId,
                });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={title}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={AUTO_VALUE}>{autoLabel}</SelectItem>
              {environments.map((environment) => (
                <SelectItem
                  key={environment.environmentId}
                  value={environmentValue(environment.environmentId)}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                      className="size-3.5 shrink-0"
                    />
                    <span className="min-w-0 truncate">{environment.label}</span>
                    {environment.connection.phase !== "connected" ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        <T>Offline</T>
                      </span>
                    ) : null}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
