import { Link } from "@tanstack/react-router";
import { operationsCoveredCount } from "@t3tools/client-runtime/operations-dashboard/presentation";
import type { OperationsCoverageState, OperationsSummary } from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";

const progress = [
  ["pending", msg("Pending"), "bg-muted-foreground"],
  ["running", msg("Running"), "bg-primary"],
  ["reviewing", msg("Reviewing"), "bg-info"],
  ["blocked", msg("Blocked"), "bg-destructive"],
  ["doneInWindow", msg("Done in window"), "bg-success"],
] as const;
const checks = [
  ["passing", msg("Passing")],
  ["failing", msg("Failing")],
  ["pending", msg("Pending")],
  ["unknown", msg("Unknown")],
] as const;
const leads = { active: msg("Active"), idle: msg("Idle"), unavailable: msg("Unknown") };
const panel = "min-w-0 rounded-lg border bg-card p-3 text-card-foreground";

function Totals({
  value,
  coverage,
}: {
  value: OperationsSummary["rollup"] | OperationsSummary["projects"][number];
  coverage: OperationsSummary["fieldCoverage"];
}) {
  const m = useMessages();
  const count = (value: number | null | undefined, field: OperationsCoverageState) =>
    operationsCoveredCount(value ?? null, field)?.toLocaleString() ??
    m(field === "not_covered" ? msg("Not covered") : msg("Unknown"));
  const metrics: readonly (readonly [string, string])[] = [
    ...("projectCount" in value
      ? [[msg("Projects in scope"), count(value.projectCount, coverage.projects)] as const]
      : []),
    [msg("Linked open PRs"), count(value.linkedOpenPrCount, coverage.linkedPrs)],
    [msg("Open decisions"), count(value.openDecisionCount, coverage.decisions)],
    [msg("Delivery issues"), count(value.deliveryIssueCount, coverage.decisions)],
  ];
  const progressCounts = progress.map(([key]) =>
    operationsCoveredCount(value.progress?.[key] ?? null, coverage.progress),
  );
  return (
    <>
      <dl className="grid grid-cols-2 gap-2 @2xl:grid-cols-4">
        {metrics.map(([label, amount]) => (
          <div className="min-w-0 rounded-md bg-muted/50 p-2 break-words" key={label}>
            <dt className="text-xs text-muted-foreground">{m(label)}</dt>
            <dd className="font-semibold tabular-nums">{amount}</dd>
          </div>
        ))}
      </dl>
      {progressCounts.every((amount) => amount !== null) &&
        progressCounts.some((amount) => amount > 0) && (
          <div aria-hidden="true" className="my-2 flex h-1.5 overflow-hidden rounded-full bg-muted">
            {progress.map(([key, , color], index) => (
              <span key={key} className={color} style={{ flexGrow: progressCounts[index] ?? 0 }} />
            ))}
          </div>
        )}
      <dl className="my-2 flex flex-wrap gap-x-3 gap-y-1 text-sm">
        {progress.map(([key, label]) => (
          <div key={key} className="flex flex-wrap gap-x-1">
            <dt className="text-muted-foreground">{m(label)}</dt>
            <dd>{count(value.progress?.[key], coverage.progress)}</dd>
          </div>
        ))}
      </dl>
      <h3 className="text-xs font-medium">
        <T>Linked PR checks</T>
      </h3>
      <dl className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
        {checks.map(([key, label]) => (
          <div key={key} className="flex flex-wrap gap-x-1">
            <dt className="text-muted-foreground">{m(label)}</dt>
            <dd>{count(value.linkedPrChecksSummary?.[key], coverage.linkedPrs)}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function Overview({ data }: { data: OperationsSummary }) {
  const m = useMessages();
  const { fieldCoverage, rollup, projects, truncated } = data;
  return (
    <section className="grid gap-3" aria-labelledby="operations-overview">
      <h2 id="operations-overview" className="text-base font-semibold">
        <T>Overview</T>
      </h2>
      <div className={panel}>
        <Totals value={rollup} coverage={fieldCoverage} />
      </div>
      {truncated && (
        <p role="status" className="text-sm text-muted-foreground">
          <T>The project list is incomplete. Select a project to see its overview.</T>
        </p>
      )}
      {rollup.projectCount === 0 && fieldCoverage.projects === "covered" && (
        <p className={panel}>
          <T>No projects in scope.</T>
        </p>
      )}
      <div className="grid gap-3 @3xl:grid-cols-2">
        {projects.map((row) => (
          <article key={row.projectId} className={panel}>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="min-w-0 font-semibold break-words">{row.shortName}</h3>
              <Button
                size="sm"
                variant="outline"

                render={
                  <Link
                    to="/settings/roles"
                    search={{ env: row.environmentId, scope: row.roleScope }}
                  />
                }
              >
                <T>Roles</T>
              </Button>
            </div>
            <Totals value={row} coverage={fieldCoverage} />
            <p className="mt-2 text-sm">
              {row.leadThreadId ? (
                <Button
                  variant="link"
                  size="sm"
                  render={
                    <Link
                      to="/$environmentId/$threadId"
                      params={buildThreadRouteParams({
                        environmentId: row.environmentId,
                        threadId: row.leadThreadId,
                      })}
                    />
                  }
                >
                  <T>PM thread</T>
                </Button>
              ) : (
                <T>PM thread unknown</T>
              )}
              {" · "}
              {m(row.leadStatus === null ? msg("Unknown") : leads[row.leadStatus])}
            </p>
            {row.leadDisagreement ? (
              <p className="text-sm text-warning-foreground">
                <T>PM thread sources disagree.</T>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                {fieldCoverage.leadHealth === "not_covered" ? (
                  <T>PM agreement not covered</T>
                ) : (
                  <T>PM agreement unknown</T>
                )}
              </p>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
