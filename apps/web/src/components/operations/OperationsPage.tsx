import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Link, getRouteApi } from "@tanstack/react-router";
import { createOperationsDashboardAtoms } from "@t3tools/client-runtime/operations-dashboard/state";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, msg } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";
import { isElectron } from "../../env";
import { connectionAtomRuntime } from "../../connection/runtime";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { environmentProjects } from "../../state/projects";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { SidebarInset } from "../ui/sidebar";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { OperationsFreshness, operationsTime } from "./OperationsFreshness";
import { Overview } from "./Overview";
import { readOperationsSearch, supportsOverview } from "./overview.logic";

const route = getRouteApi("/_chat/operations");
const { operationsSummary } = createOperationsDashboardAtoms(connectionAtomRuntime);
const visible = () => getDocumentActivity().visible;
const states = {
  connecting: msg("Connecting to the environment…"),
  disconnected: msg("The environment is disconnected."),
  denied: msg("You do not have access to Operations on this environment."),
  unsupported: msg("Operations is unavailable on this environment."),
  loading: msg("Loading the overview…"),
  ready: null,
  error: msg("The overview could not be refreshed."),
};

function Filter({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs text-muted-foreground @max-md:flex-col @max-md:items-start">
      {label}
      <Select
        items={options}
        value={value}
        onValueChange={(next) => next !== null && onChange(next)}
      >
        <SelectTrigger aria-label={label} size="sm" className="w-auto max-w-52">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </label>
  );
}

function OperationsHeader({ label, children }: { label?: string; children?: ReactNode }) {
  const gt = useGT();
  return (
    <header
      className={cn(
        "flex min-h-(--workspace-topbar-height) shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b py-2 pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        isElectron && "drag-region wco:pr-(--workspace-native-controls-inset)",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <h1 className="text-lg font-semibold">{gt`Operations`}</h1>
        {label && (
          <p className="text-xs break-words text-muted-foreground">{gt`${{ label }} · Read-only`}</p>
        )}
      </div>
      {children}
    </header>
  );
}

type OperationsQueryProps = {
  atom: ReturnType<typeof operationsSummary>;
  environmentId: EnvironmentId;
  label?: string;
  children?: ReactNode;
};

export function VisibleOperationsQuery(props: OperationsQueryProps) {
  const shown = useSyncExternalStore(subscribeDocumentActivity, visible, visible);
  return shown ? <OperationsQuery {...props} /> : null;
}

function OperationsQuery({ atom, environmentId, label, children }: OperationsQueryProps) {
  const m = useMessages();
  const gt = useGT();
  const { status, data, lastSuccessAt } = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const message = states[status];
  const lastGood = data && operationsTime(lastSuccessAt);
  return (
    <>
      <OperationsHeader {...(label && { label })}>
        <div className="flex flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
          <Button
            variant="outline"
            size="sm"
            render={<Link to="/settings/roles" search={{ env: environmentId }} />}
          >
            {m(msg("Roles"))}
          </Button>
          <OperationsFreshness
            sources={data?.sources ?? []}
            connected={status !== "disconnected"}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={refresh}
            disabled={status !== "ready" && status !== "error"}
          >
            <T>Refresh</T>
          </Button>
        </div>
      </OperationsHeader>
      <div className="mx-auto grid w-full max-w-7xl gap-3 p-3 @xl:px-6">
        {children}
        {message && (
          <div role="status" className="rounded-lg border bg-muted/30 p-3 text-sm">
            {m(message)}{" "}
            {lastGood && gt`Showing the last successful snapshot from ${{ lastGood }}.`}
            {status === "error" && (
              <Button variant="link" size="sm" onClick={refresh}>
                <T>Retry</T>
              </Button>
            )}
          </div>
        )}
        {data && <Overview data={data} />}
      </div>
    </>
  );
}

export function OperationsPage() {
  const gt = useGT();
  const m = useMessages();
  const { env, project, window } = route.useSearch();
  const navigate = route.useNavigate();
  const { environments, isReady } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const projectsByEnvironment = useAtomValue(environmentProjects.projectsAtom);
  const supported = environments.filter(
    (entry) =>
      entry.entry.enabled &&
      supportsOverview(entry.serverConfig?.environment.capabilities.operations),
  );
  const requested = supported.find((entry) => entry.environmentId === env);
  const selected =
    requested ?? supported.find((entry) => entry.environmentId === primary) ?? supported[0];
  const id = selected?.environmentId;
  const projects = projectsByEnvironment.filter((entry) => entry.environmentId === id);
  const projectId = projects.find((entry) => entry.id === project)?.id;
  const lostEnv = env !== undefined && id !== undefined && id !== env;
  const setSearch = (search: ReturnType<typeof readOperationsSearch>) => void navigate({ search });
  return (
    <SidebarInset className="@container h-dvh overflow-y-auto scrollbar-gutter-both">
      {selected === undefined ? (
        <>
          <OperationsHeader />
          <p className="p-3" role="status">
            {m(states[isReady ? "unsupported" : "connecting"])}
          </p>
        </>
      ) : (
        <VisibleOperationsQuery
          key={selected.environmentId}
          label={selected.label}
          environmentId={selected.environmentId}
          atom={operationsSummary({
            environmentId: selected.environmentId,
            input: { window: window ?? "24h", ...(projectId && { projectId }) },
          })}
        >
          <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
            <Filter
              label={gt`Environment`}
              value={selected.environmentId}
              options={supported.map(({ environmentId: value, label }) => ({ value, label }))}
              onChange={(env) =>
                setSearch({
                  env,
                  window,
                  project: projectsByEnvironment.find(
                    (entry) => entry.environmentId === env && entry.id === projectId,
                  )?.id,
                })
              }
            />
            <Filter
              label={gt`Project`}
              value={projectId ?? ""}
              options={[
                { value: "", label: gt`All projects` },
                ...projects.map((entry) => ({ value: entry.id, label: entry.title })),
              ]}
              onChange={(project) =>
                setSearch({ env: selected.environmentId, project: project || undefined, window })
              }
            />
            <Filter
              label={gt`Time window`}
              value={window ?? "24h"}
              options={[
                { value: "24h", label: gt`Last 24 hours` },
                { value: "7d", label: gt`Last 7 days` },
              ]}
              onChange={(value) =>
                setSearch({
                  env: selected.environmentId,
                  project: projectId,
                  window: value === "7d" ? "7d" : undefined,
                })
              }
            />
          </div>
          {lostEnv && (
            <p role="status">{gt`The selected environment is unavailable. Showing another environment.`}</p>
          )}
          {project && !projectId && (
            <p role="status">{gt`The selected project is unavailable. Showing all projects.`}</p>
          )}
        </VisibleOperationsQuery>
      )}
    </SidebarInset>
  );
}
