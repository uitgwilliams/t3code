import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT } from "gt-react";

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
import { showsDefaultHost, useSearchableSetting } from "./settingsSearch";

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

  const visibleEnvironments = environments.filter(
    (environment) =>
      environment.connection.phase !== "unsupported" ||
      environment.environmentId === configuredEnvironmentId,
  );

  if (!showsDefaultHost(visibleEnvironments.length, configuredEnvironmentId)) {
    return null;
  }

  const statusLabelFor = (environment: EnvironmentPresentation): string | null => {
    if (environment.connection.phase === "unsupported") {
      return gt`Client not supported`;
    }
    if (environment.entry.enabled === false) {
      return gt({ context: "environment switched off" })`Off`;
    }
    if (environment.connection.phase !== "connected") {
      return gt`Offline`;
    }
    return null;
  };

  const connectedEnvironmentIds = visibleEnvironments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const fallbackEnvironmentId = resolveDefaultEnvironmentId({
    configuredEnvironmentId: null,
    localEnvironmentId: primaryEnvironmentId ?? localEnvironmentId,
    connectedEnvironmentIds,
    machineKindByEnvironmentId: new Map(
      visibleEnvironments.flatMap(({ environmentId, serverConfig }) =>
        serverConfig == null ? [] : [[environmentId, resolveEnvironmentMachineKind(serverConfig)]],
      ),
    ),
  });
  const fallbackEnvironment =
    fallbackEnvironmentId === null
      ? null
      : (visibleEnvironments.find(
          (environment) => environment.environmentId === fallbackEnvironmentId,
        ) ?? null);
  const autoLabel = fallbackEnvironment
    ? gt`Automatic (${{ host: fallbackEnvironment.label }})`
    : gt({ context: "default host setting" })`Automatic`;

  const configuredPresent =
    configuredEnvironmentId !== null &&
    visibleEnvironments.some(
      (environment) => environment.environmentId === configuredEnvironmentId,
    );
  const selectedValue = configuredPresent ? environmentValue(configuredEnvironmentId) : AUTO_VALUE;

  const items = [
    { value: AUTO_VALUE, label: autoLabel },
    ...visibleEnvironments.map((environment) => ({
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
        description={gt`Used by default for new General threads. Automatic prefers a connected server over this device.`}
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
              <SelectValue>
                {(value: string) => {
                  if (value === AUTO_VALUE) return autoLabel;
                  const environment = visibleEnvironments.find(
                    (candidate) => environmentValue(candidate.environmentId) === value,
                  );
                  if (!environment) return autoLabel;
                  const statusLabel = statusLabelFor(environment);
                  return (
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 truncate">{environment.label}</span>
                      {statusLabel ? (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {statusLabel}
                        </span>
                      ) : null}
                    </span>
                  );
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={AUTO_VALUE}>{autoLabel}</SelectItem>
              {visibleEnvironments.map((environment) => {
                const statusLabel = statusLabelFor(environment);
                return (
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
                      {statusLabel ? (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {statusLabel}
                        </span>
                      ) : null}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
