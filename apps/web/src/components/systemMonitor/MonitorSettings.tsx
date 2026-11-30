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
  const [form, setForm] = useState({
    draft: options.config,
    seen: options.config,
    pending: 0,
    dirty: false,
    failed: false,
  });
  const sent = useRef(options.config);
  const edits = useRef(0);
  const commits = useRef(0);
  const queue = useRef(Promise.resolve());
  const { draft, failed } = form;
  if (JSON.stringify(options.config) !== JSON.stringify(form.seen)) {
    // Another client or our own save changed the server config; adopt it unless edits are in flight.
    const idle = form.pending === 0 && !form.dirty;
    setForm({ ...form, seen: options.config, draft: idle ? options.config : form.draft });
  }
  const setDraft = (next: MonitorConfig) => {
    edits.current++;
    setForm((s) => ({ ...s, draft: next, dirty: true }));
  };
  const commit = (edit: MonitorConfig) => {
    const next = {
      ...edit,
      hosts: edit.hosts.map((h) =>
        h.name.trim() ? h : { ...h, name: (h.alias ?? options.hostname).slice(0, 80) },
      ),
    };
    const same = JSON.stringify(next) === JSON.stringify(form.pending ? sent.current : form.seen);
    const ownEdit = ++edits.current;
    setForm((s) => ({ ...s, draft: next, dirty: false, pending: s.pending + (same ? 0 : 1) }));
    if (same) return queue.current;
    const ownCommit = ++commits.current;
    sent.current = next;
    queue.current = queue.current.then(async () => {
      const ok = await onSave(next).catch(() => false);
      const latest = commits.current === ownCommit;
      // Roll back only when nothing was edited after this save was submitted.
      const rollback = !ok && edits.current === ownEdit;
      setForm((s) => ({
        ...s,
        pending: s.pending - 1,
        failed: latest ? !ok : s.failed,
        draft: rollback ? s.seen : s.draft,
      }));
    });
    return queue.current;
  };
  const choices = [
    ...draft.hosts,
    ...[null, ...options.aliases]
      .filter((alias) => !draft.hosts.some((h) => h.alias === alias))
      .map((alias) => ({ alias, name: alias ?? options.hostname })),
  ];
  const move = (index: number, direction: number) => {
    const hosts = [...draft.hosts];
    [hosts[index], hosts[index + direction]] = [hosts[index + direction]!, hosts[index]!];
    return commit({ ...draft, hosts });
  };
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
              checked={draft.enabled}
              disabled={!allowed}
              onCheckedChange={(enabled) => commit({ ...draft, enabled })}
            />
          }
        />
      </SettingsSection>
      <SettingsSection id="system-monitor-hosts" title={gt("Machines")}>
        {choices.map((h, i) => {
          const selected = i < draft.hosts.length;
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
                    onCheckedChange={() =>
                      commit({
                        ...draft,
                        hosts: selected
                          ? draft.hosts.filter((v) => v.alias !== h.alias)
                          : [...draft.hosts, h],
                      })
                    }
                  />
                  {label}
                </label>
              }
              description={h.alias === null ? options.hostname : undefined}
              control={
                selected ? (
                  <div className="flex items-center gap-1">
                    <Input
                      aria-label={gt("Display name for {host}", {
                        host: h.alias ?? options.hostname,
                      })}
                      className="w-44"
                      size="sm"
                      value={h.name}
                      maxLength={80}
                      disabled={!allowed}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          hosts: draft.hosts.map((v, n) =>
                            n === i ? { ...v, name: e.target.value } : v,
                          ),
                        })
                      }
                      onBlur={() => commit(draft)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                    />
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt("Move {host} up", { host: h.name })}
                      disabled={!allowed || i === 0}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUpIcon />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt("Move {host} down", { host: h.name })}
                      disabled={!allowed || i + 1 === draft.hosts.length}
                      onClick={() => move(i, 1)}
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
      {failed && (
        <p role="alert" className="px-4 text-destructive text-sm">
          <T>Could not save monitor settings. Check the selected hosts.</T>
        </p>
      )}
    </>
  );
}
