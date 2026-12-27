import { useAtomValue } from "@effect/atom-react";
import {
  isValidMonitorAlertLimit,
  MONITOR_ALERT_RULE_SPECS,
  monitorAlertManagedPath,
  monitorAlertSettingsDifferFromDefault,
  type MonitorAlertNumericLimit,
  type MonitorAlertRuleSpec,
} from "@t3tools/client-runtime/state/server";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { MonitorAlertRule } from "@t3tools/contracts/monitors";
import {
  DEFAULT_SERVER_SETTINGS,
  type MonitorAlertSettings as MonitorAlertSettingsConfig,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useId } from "react";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { commitNumberFieldOnEnter } from "../settings/commitNumberFieldOnEnter";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsInertControl } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Switch } from "../ui/switch";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

const RULE_COPY = {
  jobWaiting: [msg("A job waits too long"), msg("Checks every job in the queue.")],
  machineUnreachable: [
    msg("A machine is not reachable"),
    msg("Says so without calling it a failure."),
  ],
  controllerFailure: [
    msg("A CI controller stops or fails"),
    msg("Alerts at once when set to 0 min."),
  ],
  diskSpace: [msg("Low disk"), msg("Any disk on a watched machine.")],
  temperature: [msg("High temperature"), msg("Stays at or above the limit for the set time.")],
  memoryPressure: [msg("Memory pressure"), msg("When memory pressure reaches the limit.")],
  cpuPressure: [msg("CPU pressure"), msg("When CPU pressure reaches the limit.")],
} as const satisfies Record<MonitorAlertRule, readonly [string, string]>;

const LIMIT_UNIT: Readonly<Record<string, string>> = {
  minutes: msg("min"),
  freePercent: msg("% free"),
  celsius: msg("°C"),
  percent: msg("%"),
};

function AlertRuleRow({
  spec,
  current,
  lockReason,
  onPatch,
}: {
  readonly spec: MonitorAlertRuleSpec;
  readonly current: Record<string, unknown>;
  readonly lockReason: string | undefined;
  readonly onPatch: (patch: Record<string, unknown>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const titleId = useId();
  const [titleMsg, descMsg] = RULE_COPY[spec.rule];
  const title = m(titleMsg);
  const enabled = current.enabled === true;

  const controls = (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
      {spec.limits.map((limit: MonitorAlertNumericLimit) => {
        const raw = current[limit.field];
        const value = typeof raw === "number" ? raw : limit.defaultValue;
        const unit = m(LIMIT_UNIT[limit.field] ?? "");
        return (
          <div key={limit.field} className="flex items-center gap-1.5">
            <div className="w-18">
              <NumberField
                value={value}
                min={limit.min}
                max={limit.max}
                step={1}
                allowOutOfRange
                format={NO_GROUPING}
                size="sm"
                disabled={!enabled}
                onValueCommitted={(next) => {
                  if (isValidMonitorAlertLimit(next, limit) && next !== value) {
                    onPatch({ [limit.field]: next });
                  }
                }}
              >
                <NumberFieldGroup>
                  <NumberFieldInput
                    aria-label={gt`${{ title }}, limit in ${{ unit }}`}
                    onKeyDown={commitNumberFieldOnEnter}
                  />
                </NumberFieldGroup>
              </NumberField>
            </div>
            <span className="min-w-8 text-xs whitespace-nowrap text-muted-foreground">{unit}</span>
          </div>
        );
      })}
      <Switch
        checked={enabled}
        onCheckedChange={(checked) => onPatch({ enabled: checked })}
        aria-labelledby={titleId}
      />
    </div>
  );

  return (
    <div
      data-slot="settings-row"
      className="flex flex-wrap items-center justify-between gap-3 px-3 py-3"
    >
      <div className="min-w-32 flex-1 space-y-0.5">
        <h3 id={titleId} className="text-sm font-medium text-foreground">
          {title}
        </h3>
        <p className="text-xs text-muted-foreground">{m(descMsg)}</p>
        {lockReason ? <p className="text-xs text-muted-foreground">{lockReason}</p> : null}
      </div>
      {lockReason ? (
        <SettingsInertControl reason={lockReason} labelledBy={titleId} className="ml-auto">
          {controls}
        </SettingsInertControl>
      ) : (
        controls
      )}
    </div>
  );
}

export function MonitorAlertSettingsView({
  alertsSettings,
  connected,
  canWrite,
  policy,
  autoFocusBack = false,
  onPatch,
  onBack,
}: {
  readonly alertsSettings: MonitorAlertSettingsConfig | null;
  readonly connected: boolean;
  readonly canWrite: boolean;
  readonly policy: ManagedPolicySummary | undefined;
  readonly autoFocusBack?: boolean;
  readonly onPatch: (patch: ServerSettingsPatch) => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const defaults = DEFAULT_SERVER_SETTINGS.monitorAlerts;
  const lockReasonForRule = (rule: MonitorAlertRule): string | undefined => {
    if (policy !== undefined && isManagedSettingPath(policy, monitorAlertManagedPath(rule))) {
      return gt`Managed by ${{ organization: policy.organization }}.`;
    }
    if (!connected) return gt`Reconnect the server to change this setting.`;
    if (!canWrite) return gt`This connection lacks permission to change settings on this server.`;
    return undefined;
  };
  const writableSpecs = MONITOR_ALERT_RULE_SPECS.filter(
    (spec) => lockReasonForRule(spec.rule) === undefined,
  );
  const canReset =
    alertsSettings !== null &&
    writableSpecs.length > 0 &&
    monitorAlertSettingsDifferFromDefault(alertsSettings, defaults, writableSpecs);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Back to monitors`}
          autoFocus={autoFocusBack}
          onClick={onBack}
        >
          <ArrowLeftIcon />
        </Button>
        <h2 className="mr-auto text-sm font-semibold">
          <T>Alert settings</T>
        </h2>
        {canReset ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              onPatch({
                monitorAlerts: Object.fromEntries(
                  writableSpecs.map((spec) => [spec.rule, defaults[spec.rule]]),
                ),
              } as ServerSettingsPatch)
            }
          >
            <T context="verb, restores default alert limits">Reset</T>
          </Button>
        ) : null}
      </div>
      {alertsSettings === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Alert settings are unavailable on this server.</T>
        </p>
      ) : (
        <section className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T>Tell me when</T>
          </h3>
          <SettingsGroup>
            {MONITOR_ALERT_RULE_SPECS.map((spec) => (
              <AlertRuleRow
                key={spec.rule}
                spec={spec}
                current={alertsSettings[spec.rule] as Record<string, unknown>}
                lockReason={lockReasonForRule(spec.rule)}
                onPatch={(rulePatch) =>
                  onPatch({ monitorAlerts: { [spec.rule]: rulePatch } } as ServerSettingsPatch)
                }
              />
            ))}
          </SettingsGroup>
        </section>
      )}
      <p className="text-xs text-muted-foreground">
        <T>
          Each problem alerts once and can alert again after being clear for 10 min. Missing or
          stale readings never raise a limit alert. Checks still run with Monitors closed. Active
          alerts and snoozes reset when the server restarts.
        </T>
      </p>
    </div>
  );
}

export function MonitorAlertSettings({
  environmentId,
  connected,
  autoFocusBack = false,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly autoFocusBack?: boolean;
  readonly onBack: () => void;
}) {
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  return (
    <MonitorAlertSettingsView
      alertsSettings={serverSettings?.monitorAlerts ?? null}
      connected={connected}
      canWrite={canWrite}
      policy={policy}
      autoFocusBack={autoFocusBack}
      onPatch={updateSettings}
      onBack={onBack}
    />
  );
}
