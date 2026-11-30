import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, MonitorConfig, MonitorOptions } from "@t3tools/contracts";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useRef, useState } from "react";
import { T, useGT } from "gt-react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

export function MonitorSettings() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  return (
    <SettingsPageContainer>
      {environment?.serverConfig?.environment.capabilities.systemMonitor &&
      scope.kind !== "project" &&
      scope.kind !== "checkout" ? (
        <ConnectedSettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : (
        <SettingsSection id="system-monitor" title={gt("System monitor")}>
          <p className="p-4 text-muted-foreground text-sm">
            <T>Choose a supporting environment to configure monitoring.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}
function ConnectedSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const state = useAtomValue(serverEnvironment.monitorOptions({ environmentId, input: {} }));
  const allowed = useAtomValue(serverEnvironment.monitorSave.permissionAtom(environmentId));
  const save = useAtomCommand(serverEnvironment.monitorSave);
  return state._tag === "Success" ? (
    <MonitorForm
      options={state.value}
      allowed={allowed && state.value.owner}
      onSave={async (input) => (await save({ environmentId, input }))._tag === "Success"}
    />
  ) : (
    <SettingsSection id="system-monitor" title={gt("System monitor")}>
      <p className="p-4 text-muted-foreground text-sm">
        {state._tag === "Failure" ? <T>Monitor settings unavailable</T> : <T>Loading…</T>}
      </p>
    </SettingsSection>
  );
}
export function MonitorForm({
  options,
  allowed,
  onSave,
}: {
  options: typeof MonitorOptions.Type;
  allowed: boolean;
  onSave: (config: MonitorConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const [stream, setStream] = useState({ config: options.config, revision: 0 });
  const [submission, setSubmission] = useState<{
    config: MonitorConfig;
    revision: number;
    failed: boolean;
  } | null>(null);
  const queue = useRef(Promise.resolve());
  if (stream.config !== options.config) {
    setStream({ config: options.config, revision: stream.revision + 1 });
  }
  const config =
    submission && !submission.failed && submission.revision === stream.revision
      ? submission.config
      : options.config;

  function commit(operation: (base: MonitorConfig) => MonitorConfig) {
    const next = operation(config);
    if (JSON.stringify(next) === JSON.stringify(config)) return;

    const submitted = { config: next, revision: stream.revision, failed: false };
    setSubmission(submitted);
    queue.current = queue.current.then(async () => {
      const ok = await onSave(next).catch(() => false);
      if (!ok) {
        setSubmission((current) =>
          current === submitted ? { ...submitted, failed: true } : current,
        );
      }
    });
  }

  const choices = [
    ...config.hosts,
    ...[null, ...options.aliases]
      .filter((alias) => !config.hosts.some((host) => host.alias === alias))
      .map((alias) => ({ alias, name: alias ?? options.hostname })),
  ];

  function move(alias: string | null, direction: number) {
    commit((base) => {
      const index = base.hosts.findIndex((host) => host.alias === alias);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= base.hosts.length) return base;

      const hosts = [...base.hosts];
      [hosts[index], hosts[target]] = [hosts[target]!, hosts[index]!];
      return { ...base, hosts };
    });
  }
  return (
    <>
      <SettingsSection id="system-monitor" title={gt("System monitor")}>
        <SettingsRow
          title={gt("Enable system monitor")}
          description={gt("Show machine load and the CI queue in the sidebar footer.")}
          status={allowed ? undefined : gt("Changing monitor settings needs terminal access here.")}
          control={
            <Switch
              aria-label={gt("Enable system monitor")}
              checked={config.enabled}
              disabled={!allowed}
              onCheckedChange={(enabled) => commit((base) => ({ ...base, enabled }))}
            />
          }
        />
      </SettingsSection>
      <SettingsSection id="system-monitor-hosts" title={gt("Machines")}>
        {choices.map((h, i) => {
          const selected = i < config.hosts.length;
          const label = h.alias ?? gt("This server");
          return (
            <SettingsRow
              key={h.alias ?? ""}
              title={
                <label className="flex items-center gap-2.5">
                  <Checkbox
                    aria-label={label}
                    checked={selected}
                    disabled={!allowed}
                    onCheckedChange={(checked) =>
                      commit((base) => ({
                        ...base,
                        hosts: checked
                          ? [...base.hosts, { alias: h.alias, name: h.name.slice(0, 80) }]
                          : base.hosts.filter((host) => host.alias !== h.alias),
                      }))
                    }
                  />
                  {label}
                </label>
              }
              description={h.alias === null ? options.hostname : undefined}
              control={
                selected ? (
                  <div className="flex items-center gap-1">
                    <MonitorNameInput
                      label={gt("Display name for {host}", {
                        host: h.alias ?? options.hostname,
                      })}
                      name={h.name}
                      disabled={!allowed}
                      onRename={(text) => {
                        const name = text.trim()
                          ? text
                          : (h.alias ?? options.hostname).slice(0, 80);
                        commit((base) => ({
                          ...base,
                          hosts: base.hosts.map((host) =>
                            host.alias === h.alias ? { ...host, name } : host,
                          ),
                        }));
                      }}
                    />
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt("Move {host} up", { host: h.name })}
                      disabled={!allowed || i === 0}
                      onClick={() => move(h.alias, -1)}
                    >
                      <ArrowUpIcon />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt("Move {host} down", { host: h.name })}
                      disabled={!allowed || i + 1 === config.hosts.length}
                      onClick={() => move(h.alias, 1)}
                    >
                      <ArrowDownIcon />
                    </Button>
                  </div>
                ) : undefined
              }
            />
          );
        })}
        <p className="px-4 py-3 text-muted-foreground text-xs">
          <T>Machines come from the Host entries in this server&apos;s SSH config.</T>
        </p>
      </SettingsSection>
      {submission?.failed && (
        <p role="alert" className="px-4 text-destructive text-sm">
          <T>Could not save monitor settings. Check the selected hosts.</T>
        </p>
      )}
    </>
  );
}

function MonitorNameInput({
  label,
  name,
  disabled,
  onRename,
}: {
  label: string;
  name: string;
  disabled: boolean;
  onRename: (name: string) => void;
}) {
  const [edit, setEdit] = useState<{ original: string; text: string } | null>(null);
  return (
    <Input
      aria-label={label}
      className="w-44"
      size="sm"
      value={edit?.text ?? name}
      maxLength={80}
      disabled={disabled}
      onChange={(event) =>
        setEdit({ original: edit?.original ?? name, text: event.currentTarget.value })
      }
      onBlur={() => {
        if (!edit) return;
        setEdit(null);
        if (edit.text !== edit.original) onRename(edit.text);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}
