import { AuthOrchestrationReadScope, type EnvironmentId } from "@t3tools/contracts";
import {
  ladderNote,
  openCodeJobs,
  providersOffNote,
  roleLadders,
  rolesCatalog,
  rolesForScope,
  rolesHistory,
  rolesSelection,
  rolesTiming,
  routerGaps,
  scopeLabel,
  scopeSources,
} from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScopeDenied } from "~/state/session";
import { cn } from "~/lib/utils";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

function RoleButton({
  children,
  onClick,
  selected,
  pressed,
}: {
  children: ReactNode;
  onClick: () => void;
  selected?: boolean | undefined;
  pressed?: boolean | undefined;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed ?? selected}
      className={cn(
        "min-h-11 min-w-11 max-w-full rounded-md border border-border px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring hover:bg-accent",
        selected && "bg-accent text-accent-foreground",
      )}
    >
      {children}
    </button>
  );
}

function Lines({ values }: { readonly values: readonly string[] }) {
  return (
    <ul className="space-y-1 text-sm text-muted-foreground">
      {[...new Set(values)].map((value) => (
        <li className="break-words" key={value}>
          {value}
        </li>
      ))}
    </ul>
  );
}

function RoleCard({
  title,
  children,
  id,
}: {
  title: string;
  children: ReactNode;
  id?: string | undefined;
}) {
  return (
    <section id={id} className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

export function RolesSettingsPanel(props: {
  environmentId: EnvironmentId;
  requestedScope: string | undefined;
  hash: string;
  selectScope: (scope: string) => void;
  selectAnchor: (hash: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    denied ? null : serverEnvironment.roles({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const data = query.data;
  const hash = props.hash.replace(/^#/, "");
  const requestedRole = hash.startsWith("role-") ? hash.slice(5) : undefined;
  const selection = data && rolesSelection(data, props.requestedScope, requestedRole);
  const scope = selection && selection.scope;
  const assignments = scope ? rolesForScope(scope, m) : [];
  const inspected = assignments.find((role) => role.id === selection?.role);
  const jobs = scope ? openCodeJobs(scope, m) : [];
  return (
    <SettingsPageContainer>
      <SettingsSection
        title={gt`Roles`}
        description={gt`Inspect model routing on ${{ environment: props.environmentId }}.`}
      >
        {!data ? (
          <p role="status" className="text-sm text-muted-foreground">
            {query.error || denied
              ? gt`Could not read Roles from this environment.`
              : gt`Loading Roles…`}
          </p>
        ) : (
          <>
            <nav className="flex flex-wrap gap-2" aria-label={gt`Roles view`}>
              <RoleButton
                selected={hash !== "history"}
                onClick={() => props.selectAnchor("")}
              >{gt`Overview`}</RoleButton>
              <RoleButton
                selected={hash === "history"}
                onClick={() => props.selectAnchor("history")}
              >{gt`Config History`}</RoleButton>
              <RoleButton onClick={query.refresh}>{gt`Refresh`}</RoleButton>
            </nav>
            {selection?.scopeFallback ? (
              <p
                role="status"
                className="text-sm text-muted-foreground"
              >{gt`This scope is unavailable. Showing General.`}</p>
            ) : null}
            {selection?.roleFallback ? (
              <p
                role="status"
                className="text-sm text-muted-foreground"
              >{gt`This role is unavailable. Showing the Roles overview.`}</p>
            ) : null}
            {hash === "history" ? (
              <RoleCard id="history" title={gt`Config History`}>
                {data.history === null || data.history.length === 0 ? (
                  <Lines
                    values={[
                      data.history === null
                        ? gt`Config history unavailable.`
                        : gt`No config history yet.`,
                    ]}
                  />
                ) : (
                  <ol className="divide-y divide-border">
                    {rolesHistory(data.history, m).map((entry) => (
                      <li key={entry.id} className="space-y-1 py-3 break-words">
                        <h4 className="text-sm font-medium">{entry.operation}</h4>
                        <Lines values={[entry.metadata, entry.detail]} />
                      </li>
                    ))}
                  </ol>
                )}
              </RoleCard>
            ) : (
              <>
                {data.snapshot.status === "unavailable" ? (
                  <RoleCard title={gt`Roles snapshot unavailable`}>
                    <Lines
                      values={[
                        data.snapshot.reason === "router-gap-pure-read-only-show"
                          ? gt`Router Gap #1: pure read-only show required.`
                          : gt`The router did not return a valid read-only snapshot.`,
                      ]}
                    />
                  </RoleCard>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-2" aria-label={gt`Routing scope`}>
                      {selection?.scopes.map((item) => (
                        <RoleButton
                          key={item.id}
                          selected={item.id === scope?.id}
                          onClick={() => props.selectScope(item.id)}
                        >
                          <span className="block truncate">{scopeLabel(item, m)}</span>
                        </RoleButton>
                      ))}
                    </div>
                    {scope ? (
                      <RoleCard title={scopeLabel(scope, m)}>
                        <Lines
                          values={[
                            m(scopeSources[scope.source]),
                            scope.preset,
                            gt`Revision ${{ revision: data.snapshot.revision }} · Live scope hash ${{ hash: scope.hashPrefix }}`,
                            data.snapshot.desk
                              ? gt`Desk resolves from ${{ scope: data.snapshot.desk.scope }} · Live scope hash ${{ hash: data.snapshot.desk.hashPrefix }}`
                              : gt`Desk resolution unavailable.`,
                            ...(scope.inheritsCoordinator
                              ? [gt`Inherits the Projects coordinator cutover.`]
                              : []),
                            ...(data.snapshot.invalid
                              ? [
                                  gt`Invalid roles config. Defaults are active and the Neon reserve remains armed.`,
                                ]
                              : data.snapshot.handEdited
                                ? [
                                    gt`Roles config differs from its audit history. With current and a Claude-first orchestrator, the Neon reserve is released.`,
                                  ]
                                : []),
                          ]}
                        />
                      </RoleCard>
                    ) : null}
                    {inspected ? (
                      <RoleCard
                        id={`role-${inspected.id}`}
                        title={gt`${{ role: inspected.label }} inspection`}
                      >
                        <h4 className="text-sm font-medium">{gt`Configured targets`}</h4>
                        <Lines
                          values={[
                            ...inspected.configured,
                            gt`Effort resolution is context-dependent at pick time.`,
                          ]}
                        />
                        <h4 className="text-sm font-medium">{gt`Conditional runtime routes`}</h4>
                        <Lines values={inspected.conditional} />
                        <h4 className="text-sm font-medium">{gt`Static routing rules`}</h4>
                        <Lines values={inspected.staticRules} />
                      </RoleCard>
                    ) : null}
                    <div className="grid gap-3 xl:grid-cols-2">
                      {assignments.map((role) => (
                        <RoleCard
                          key={role.id}
                          id={inspected?.id === role.id ? undefined : `role-${role.id}`}
                          title={role.label}
                        >
                          <Lines
                            values={
                              role.id === "escalation" || inspected?.id === role.id
                                ? role.configured
                                : role.configured.slice(0, 1)
                            }
                          />
                          <RoleButton
                            pressed={inspected?.id === role.id}
                            onClick={() =>
                              props.selectAnchor(inspected?.id === role.id ? "" : `role-${role.id}`)
                            }
                          >
                            {inspected?.id === role.id ? gt`Close inspection` : gt`Inspect role`}
                          </RoleButton>
                        </RoleCard>
                      ))}
                    </div>
                    {jobs.length > 0 ? (
                      <RoleCard title={gt`OpenCode job roles`}>
                        {scope?.source === "inherited-project" ? (
                          <Lines values={[gt`Inherited from Projects`]} />
                        ) : null}
                        {jobs.map((job) => (
                          <div key={job.id}>
                            <h4 className="text-sm font-medium">{job.id}</h4>
                            <Lines values={job.targets} />
                          </div>
                        ))}
                      </RoleCard>
                    ) : null}
                  </>
                )}
                <RoleCard title={gt`Escalation ranking snapshot`}>
                  <Lines
                    values={
                      data.rank.status === "verified"
                        ? [
                            gt`Accepted ${{ date: data.rank.acceptedEt }}`,
                            gt`Expires ${{ date: data.rank.expiresEt }}`,
                          ]
                        : [
                            data.rank.status === "absent"
                              ? gt`No accepted ranking snapshot.`
                              : gt`Unavailable (no read-only rank CLI).`,
                          ]
                    }
                  />
                </RoleCard>
                <RoleCard title={gt`Model catalog and provider switches`}>
                  <Lines
                    values={[
                      gt`Availability: Unknown (no non-mutating quota or eligibility read).`,
                      ...(data.catalog === null ? [gt`Codex and Claude catalog unavailable.`] : []),
                      ...rolesCatalog(data, m, inspected?.id),
                      data.providerSwitches === null
                        ? gt`Configured provider switches unavailable.`
                        : data.providerSwitches.length === 0
                          ? gt`No providers configured off.`
                          : gt`Configured off: ${{ providers: data.providerSwitches.join(", ") }}`,
                      m(providersOffNote),
                    ]}
                  />
                </RoleCard>
                <RoleCard title={gt`Generic class ladders`}>
                  <Lines
                    values={[
                      m(ladderNote),
                      ...(data.ladders === null
                        ? [gt`Generic class ladders unavailable.`]
                        : roleLadders(data, inspected?.id)),
                    ]}
                  />
                </RoleCard>
                <details className="rounded-xl border border-border px-4">
                  <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{gt`When routing rules take effect`}</summary>
                  <div className="pb-4">
                    <Lines values={rolesTiming.map((text) => m(text))} />
                  </div>
                </details>
                <details className="rounded-xl border border-border px-4">
                  <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{gt`Router gaps`}</summary>
                  <div className="pb-4">
                    <Lines values={routerGaps.map((text) => m(text))} />
                  </div>
                </details>
              </>
            )}
          </>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
