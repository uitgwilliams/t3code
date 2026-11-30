import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, MonitorConfig, MonitorOptions } from "@t3tools/contracts";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function MonitorSettings() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection id="system-monitor" title={gt("System monitor")}>
        {environment?.serverConfig?.environment.capabilities.systemMonitor &&
        scope.kind !== "project" &&
        scope.kind !== "checkout" ? (
          <ConnectedSettings
            key={environment.environmentId}
            environmentId={environment.environmentId}
          />
        ) : (
          <p className="p-4">
            <T>Choose a supporting environment to configure monitoring.</T>
          </p>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
function ConnectedSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const state = useAtomValue(serverEnvironment.monitorOptions({ environmentId, input: {} }));
  const allowed = useAtomValue(serverEnvironment.monitorSave.permissionAtom(environmentId));
  const save = useAtomCommand(serverEnvironment.monitorSave);
  return state._tag === "Success" ? (
    <MonitorForm
      key={JSON.stringify(state.value)}
      options={state.value}
      allowed={allowed && state.value.owner}
      onSave={async (input) => (await save({ environmentId, input }))._tag === "Success"}
    />
  ) : (
    <p className="p-4">
      {state._tag === "Failure" ? <T>Monitor settings unavailable</T> : <T>Loading…</T>}
    </p>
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
  const [draft, setDraft] = useState(options.config);
  const [pending, setPending] = useState(false),
    [failed, setFailed] = useState(false);
  const choices = [
    ...draft.hosts,
    ...[null, ...options.aliases]
      .filter((alias) => !draft.hosts.some((h) => h.alias === alias))
      .map((alias) => ({ alias, name: alias ?? options.hostname })),
  ];
  function move(index: number, direction: number) {
    const hosts = [...draft.hosts];
    [hosts[index], hosts[index + direction]] = [hosts[index + direction]!, hosts[index]!];
    setDraft({ ...draft, hosts });
  }
  return (
    <fieldset disabled={!allowed || pending} className="space-y-4 p-4 text-sm">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
        />
        <T>Enable system monitor</T>
      </label>
      {choices.map((h, i) => {
        const selected = i < draft.hosts.length;
        return (
          <div key={h.alias ?? ""} className="flex flex-wrap items-center gap-2">
            <label className="flex min-w-32 items-center gap-2">
              <input
                type="checkbox"
                checked={selected}
                onChange={() =>
                  setDraft({
                    ...draft,
                    hosts: selected
                      ? draft.hosts.filter((v) => v.alias !== h.alias)
                      : [...draft.hosts, h],
                  })
                }
              />
              {h.alias ?? gt("This server")}
            </label>
            {selected && (
              <>
                <Input
                  aria-label={gt("Display name for {host}", { host: h.alias ?? options.hostname })}
                  className="max-w-48"
                  value={h.name}
                  maxLength={80}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      hosts: draft.hosts.map((v, n) =>
                        n === i ? { ...v, name: e.target.value } : v,
                      ),
                    })
                  }
                />
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt("Move {host} up", { host: h.name })}
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                >
                  ↑
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt("Move {host} down", { host: h.name })}
                  disabled={i + 1 === draft.hosts.length}
                  onClick={() => move(i, 1)}
                >
                  ↓
                </Button>
              </>
            )}
          </div>
        );
      })}
      <Button
        disabled={
          !allowed ||
          pending ||
          draft.hosts.some((h) => !h.name.trim()) ||
          JSON.stringify(draft) === JSON.stringify(options.config)
        }
        onClick={async () => {
          setPending(true);
          const saved = await onSave(draft).catch(() => false);
          setFailed(!saved);
          setPending(false);
        }}
      >
        <T>Save changes</T>
      </Button>
      {!allowed && (
        <p>
          <T>Only the environment owner can change monitor settings.</T>
        </p>
      )}
      {failed && (
        <p role="alert">
          <T>Could not save monitor settings. Check the selected hosts.</T>
        </p>
      )}
    </fieldset>
  );
}
