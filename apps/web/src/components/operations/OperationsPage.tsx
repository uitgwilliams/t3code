import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Link, getRouteApi } from "@tanstack/react-router";
import { createOperationsDashboardAtoms } from "@t3tools/client-runtime/operations-dashboard/state";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, msg } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useSyncExternalStore } from "react";
import { isElectron } from "../../env";
import { connectionAtomRuntime } from "../../connection/runtime";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { environmentProjects } from "../../state/projects";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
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
    <label className="grid min-w-0 max-w-56 gap-1 text-xs text-muted-foreground">
      {label}
      <Select
        items={options}
        value={value}
        onValueChange={(next) => next !== null && onChange(next)}
      >
        <SelectTrigger aria-label={label}>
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

type OperationsQueryProps = {
  atom: ReturnType<typeof operationsSummary>;
  environmentId: EnvironmentId;
};

export function VisibleOperationsQuery(props: OperationsQueryProps) {
  return (
    useSyncExternalStore(subscribeDocumentActivity, visible, visible) && (
      <OperationsQuery {...props} />
    )
  );
}

function OperationsQuery({ atom, environmentId }: OperationsQueryProps) {
  const m = useMessages();
  const gt = useGT();
  const { status, data, lastSuccessAt } = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const message = states[status];
  const stale = status === "disconnected" || status === "error" || status === "loading";
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <OperationsFreshness sources={data?.sources ?? []} connected={status !== "disconnected"} />
        <Button
          variant="outline"
          size="sm"
          onClick={refresh}
          disabled={status !== "ready" && status !== "error"}
        >
          <RefreshCwIcon />
          <T>Refresh</T>
        </Button>
        <Button
          variant="outline"
          size="sm"
          render={<Link to="/settings/roles" search={{ env: environmentId }} />}
        >
          <T>Roles</T>
        </Button>
      </div>
      {message && (
        <div role="status" className="rounded-lg border bg-muted/30 p-3 text-sm">
          {m(message)}{" "}
          {stale &&
            lastSuccessAt !== null &&
            gt`Showing the last successful snapshot from ${operationsTime(lastSuccessAt)}.`}
          {status === "error" && (
            <Button variant="link" size="sm" onClick={refresh}>
              <T>Retry</T>
            </Button>
          )}
        </div>
      )}
      {data && <Overview data={data} />}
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
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <h1 className="text-base font-semibold">
          <T>Operations</T>
        </h1>
      </WorkspacePageHeader>
      <div className="mx-auto grid w-full max-w-7xl gap-4 p-3 @xl:p-6">
        {selected && (
          <p className="text-sm break-words text-muted-foreground">{gt`${selected.label} · Read-only`}</p>
        )}
        {id === undefined ? (
          <p role="status">{m(states[isReady ? "unsupported" : "connecting"])}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <Filter
                label={gt`Environment`}
                value={id}
                options={supported.map((entry) => ({
                  value: entry.environmentId,
                  label: entry.label,
                }))}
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
                  setSearch({ env: id, project: project || undefined, window })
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
                    env: id,
                    project: projectId,
                    window: value === "7d" ? "7d" : undefined,
                  })
                }
              />
            </div>
            {lostEnv && (
              <p role="status">
                <T>The selected environment is unavailable. Showing another environment.</T>
              </p>
            )}
            {project && !projectId && (
              <p role="status">
                <T>The selected project is unavailable. Showing all projects.</T>
              </p>
            )}
            <VisibleOperationsQuery
              key={id}
              environmentId={id}
              atom={operationsSummary({
                environmentId: id,
                input: { window: window ?? "24h", ...(projectId && { projectId }) },
              })}
            />
          </>
        )}
      </div>
    </SidebarInset>
  );
}
