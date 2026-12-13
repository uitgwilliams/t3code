import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type RoleRoutingView,
} from "@t3tools/contracts";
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
  expanded,
}: {
  children: ReactNode;
  onClick: () => void;
  selected?: boolean | undefined;
  expanded?: boolean | undefined;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      aria-expanded={expanded}
      className={cn(
        "min-h-11 min-w-11 max-w-full rounded-md border px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring",
        selected
          ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
          : "border-border hover:bg-accent",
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
  action,
  headerRef,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
  headerRef?: ((element: HTMLElement | null) => void) | undefined;
  id?: string | undefined;
}) {
  return (
    <section id={id} className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4">
      <header
        ref={headerRef}
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2"
      >
        <h3 className="text-sm font-semibold">{title}</h3>
        {action}
      </header>
      {children}
    </section>
  );
}

type RoleId = ReturnType<typeof rolesForScope>[number]["id"];

function ReferenceLadders({ data, role }: { data: RoleRoutingView; role?: RoleId }) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Lines
      values={[
        m(ladderNote),
        ...(data.ladders === null
          ? [gt`Generic class ladders unavailable.`]
          : roleLadders(data, role)),
      ]}
    />
  );
}

function CatalogDetails({ data, role }: { data: RoleRoutingView; role?: RoleId }) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Lines
      values={[
        gt`Availability: Unknown (no non-mutating quota or eligibility read).`,
        ...(data.catalog === null ? [gt`Codex and Claude catalog unavailable.`] : []),
        ...rolesCatalog(data, m, role),
        data.providerSwitches === null
          ? gt`Configured provider switches unavailable.`
          : data.providerSwitches.length === 0
            ? gt`No providers configured off.`
            : gt`Configured off: ${{ providers: data.providerSwitches.join(", ") }}`,
        m(providersOffNote),
      ]}
    />
  );
}

function revealInspection(header: HTMLElement | null) {
  header?.scrollIntoView({ block: "nearest" });
}

function RoleAssignmentCard({
  data,
  role,
  open,
  selectAnchor,
}: {
  data: RoleRoutingView;
  role: ReturnType<typeof rolesForScope>[number];
  open: boolean;
  selectAnchor: (hash: string) => void;
}) {
  const gt = useGT();
  const anchor = `role-${role.id}`;
  return (
    <div className={cn("min-w-0", open && "xl:col-span-2")}>
      <RoleCard
        id={anchor}
        title={open ? gt`${{ role: role.label }} inspection` : role.label}
        headerRef={open ? revealInspection : undefined}
        action={
          <RoleButton expanded={open} onClick={() => selectAnchor(open ? "" : anchor)}>
            {open ? gt`Close inspection` : gt`Inspect role`}
          </RoleButton>
        }
      >
        {open ? (
          <div className="grid gap-4 border-t border-border pt-3 xl:grid-cols-2">
            <div className="min-w-0 space-y-4">
              <section className="space-y-1">
                <h4 className="text-sm font-medium">{gt`Configured targets`}</h4>
                <Lines
                  values={[
                    ...role.configured,
                    gt`Effort resolution is context-dependent at pick time.`,
                  ]}
                />
              </section>
              <section className="space-y-1">
                <h4 className="text-sm font-medium">{gt`Generic class ladders`}</h4>
                <ReferenceLadders data={data} role={role.id} />
              </section>
            </div>
            <div className="min-w-0 space-y-4">
              <section className="space-y-1">
                <h4 className="text-sm font-medium">{gt`Conditional runtime routes`}</h4>
                <Lines values={role.conditional} />
              </section>
              <section className="space-y-2">
                <h4 className="text-sm font-medium">{gt`Model catalog and provider switches`}</h4>
                <CatalogDetails data={data} role={role.id} />
                <h5 className="text-sm font-medium">{gt`Static routing rules`}</h5>
                <Lines values={role.staticRules} />
              </section>
            </div>
          </div>
        ) : (
          <Lines values={role.summary} />
        )}
      </RoleCard>
    </div>
  );
}

export function RolesSettingsPanel(props: {
  environmentId: EnvironmentId;
  environmentLabel: string;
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
  const assignments = scope ? rolesForScope(scope, data?.catalog ?? null, m) : [];
  const jobs = scope ? openCodeJobs(scope, m) : [];
  return (
    <SettingsPageContainer>
      <SettingsSection
        id="roles"
        variant="plain"
        title={gt`Roles`}
        description={gt`Inspect model routing on ${{ environment: props.environmentLabel }}.`}
      >
        <div className="space-y-4 px-3 sm:px-4">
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
                  <aside className="space-y-2 rounded-xl border border-primary/25 bg-primary/6 px-4 py-3">
                    <h3 className="text-sm font-semibold">{gt`When routing rules take effect`}</h3>
                    <Lines values={rolesTiming.map((text) => m(text))} />
                  </aside>
                  {data.snapshot.status === "unavailable" ? (
                    <>
                      <RoleCard title={gt`Roles snapshot unavailable`}>
                        <Lines
                          values={[
                            data.snapshot.reason === "router-gap-pure-read-only-show"
                              ? gt`Router Gap #1: pure read-only show required.`
                              : gt`The router did not return a valid read-only snapshot.`,
                          ]}
                        />
                      </RoleCard>
                      <RoleCard title={gt`Model catalog and provider switches`}>
                        <CatalogDetails data={data} />
                      </RoleCard>
                      <RoleCard title={gt`Generic class ladders`}>
                        <ReferenceLadders data={data} />
                      </RoleCard>
                    </>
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
                      <div className="grid gap-3 xl:grid-cols-2">
                        {assignments.map((role) => (
                          <RoleAssignmentCard
                            key={role.id}
                            data={data}
                            role={role}
                            open={selection?.role === role.id}
                            selectAnchor={props.selectAnchor}
                          />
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
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
