import { Link } from "@tanstack/react-router";
import { operationsCoveredCount } from "@t3tools/client-runtime/operations-dashboard/presentation";
import type { OperationsCoverageState } from "@t3tools/contracts/operations/common";
import type { OperationsSummary } from "@t3tools/contracts/operations/m1";
import { msg, useGT, useMessages } from "gt-react";
import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";
import { leadThreadState, progressCoverage } from "./overview.logic";

const progress = [
  ["pending", msg("Pending"), "bg-muted-foreground"],
  ["running", msg("Running"), "bg-primary"],
  ["reviewing", msg("Reviewing"), "bg-info"],
  ["blocked", msg("Blocked"), "bg-destructive"],
  ["doneInWindow", msg("Done"), "bg-success"],
] as const;
const checks = [
  ["passing", msg("Passing")],
  ["failing", msg("Failing")],
  ["pending", msg("Pending")],
  ["unknown", msg("Unknown")],
] as const;
const leads = { active: msg("Active"), idle: msg("Idle"), unavailable: msg("Unknown") };
const roleLink = (environmentId: Project["environmentId"], scope: Project["roleScope"]) => (
  <Link to="/settings/roles" search={{ env: environmentId, scope }} />
);
const panel = "min-w-0 rounded-lg border bg-card p-3 text-card-foreground";
type Project = OperationsSummary["projects"][number];
type Coverage = OperationsSummary["fieldCoverage"];

function OverviewCounts({
  value,
  coverage,
}: {
  value: OperationsSummary["rollup"] | Project;
  coverage: Coverage;
}) {
  const m = useMessages();
  const gt = useGT();
  const showBar = "projectId" in value;
  const progressCounts = progress.map(([key]) =>
    operationsCoveredCount(value.progress?.[key] ?? null, coverage.progress),
  );
  const checkCounts = checks.map(([key]) =>
    operationsCoveredCount(value.linkedPrChecksSummary?.[key] ?? null, coverage.linkedPrs),
  );
  const coverageState = progressCoverage(coverage.progress, progressCounts);
  const workCounts =
    coverageState !== "unknown"
      ? progress
          .map(([, label], i) => `${m(label)}\u00a0${progressCounts[i]?.toLocaleString()}`)
          .join(" · ")
      : gt`Work progress: ${{ status: countText(null, coverage.progress, m) }}`;
  const workLine =
    coverageState === "partial" ? `${workCounts} (${m(msg("Partial"))})` : workCounts;
  const checkLine = checkCounts.every((value) => value !== null)
    ? checks
        .map(([, label], i) => `${m(label)}\u00a0${checkCounts[i]?.toLocaleString()}`)
        .join(" · ")
    : countText(null, coverage.linkedPrs, m);
  const linked = countText(value.linkedOpenPrCount, coverage.linkedPrs, m);
  return (
    <>
      {showBar && coverageState !== "unknown" && (
        <div
          role="img"
          aria-label={workLine}
          className="flex h-1.5 overflow-hidden rounded-full bg-muted"
        >
          {progress.map(([key, , color], index) => (
            <span key={key} className={color} style={{ flexGrow: progressCounts[index] ?? 0 }} />
          ))}
        </div>
      )}
      <p>{[workLine, showBar && gt`Linked open PRs: ${{ linked }}`].filter(Boolean).join(" · ")}</p>
      <p>
        <strong className="text-foreground">{m(msg("Linked PR checks"))}</strong>
        {" · "}
        {checkLine}
      </p>
    </>
  );
}

function countText(
  value: number | null,
  coverage: OperationsCoverageState,
  m: ReturnType<typeof useMessages>,
) {
  return (
    operationsCoveredCount(value, coverage)?.toLocaleString() ??
    m(coverage === "not_covered" ? msg("Not covered") : msg("Unknown"))
  );
}

function ProjectCard({ row, coverage }: { row: Project; coverage: Coverage }) {
  const m = useMessages();
  const gt = useGT();
  const decisions = operationsCoveredCount(row.openDecisionCount, coverage.decisions);
  const issues = countText(row.deliveryIssueCount, coverage.decisions, m);
  const status = row.leadStatus === null ? m(msg("Unknown")) : m(leads[row.leadStatus]);
  const leadState = leadThreadState(coverage.leadThreadId, row.leadThreadId !== null);
  const thread = leadState === "known" &&
    row.leadThreadId && {
      environmentId: row.environmentId,
      threadId: row.leadThreadId,
    };
  const disagreement = row.leadDisagreement
    ? msg("PM thread sources disagree.")
    : coverage.leadHealth === "not_covered"
      ? msg("PM agreement not covered")
      : msg("PM agreement unknown");
  return (
    <article className={`${panel} grid content-start gap-1.5 text-xs text-muted-foreground`}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="text-sm font-semibold break-words text-foreground">{row.shortName}</h3>
        {row.repos?.length ? (
          <span className="min-w-0 wrap-anywhere">{row.repos.join(" · ")}</span>
        ) : null}
        {decisions !== null && decisions > 0 && (
          <Badge variant="warning">▲ {gt`Open decisions: ${{ count: decisions }}`}</Badge>
        )}
      </div>
      <OverviewCounts value={row} coverage={coverage} />
      <p>
        {[
          gt`Delivery issues: ${{ issues }}`,
          !decisions &&
            gt`Open decisions: ${{ count: countText(row.openDecisionCount, coverage.decisions, m) }}`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        {thread ? (
          <InlineButton
            touchTarget="padded"
            render={<Link to="/$environmentId/$threadId" params={thread} />}
          >
            {gt`PM thread · ${{ status }}`}
          </InlineButton>
        ) : (
          <span>{m(leadState === "none" ? msg("No PM thread") : msg("PM thread unknown"))}</span>
        )}
        <InlineButton touchTarget="padded" render={roleLink(row.environmentId, row.roleScope)}>
          {m(msg("Roles"))}
        </InlineButton>
      </div>
      <p className={row.leadDisagreement ? "text-warning-foreground" : undefined}>
        {m(disagreement)}
      </p>
    </article>
  );
}

export function Overview({ data }: { data: OperationsSummary }) {
  const m = useMessages();
  const gt = useGT();
  const { fieldCoverage, rollup, projects, truncated } = data;
  const decisions = operationsCoveredCount(rollup.openDecisionCount, fieldCoverage.decisions);
  const leadCount = projects.filter(({ leadThreadId }) => leadThreadId !== null).length;
  const pmThreads =
    leadThreadState(fieldCoverage.leadThreadId, leadCount > 0) === "unknown"
      ? m(msg("Unknown"))
      : leadCount;
  const running = rollup.progress?.running ?? null;
  const runningCount = countText(running, fieldCoverage.progress, m);
  const tiles = [
    {
      label: msg("Projects in scope"),
      amount: countText(rollup.projectCount, fieldCoverage.projects, m),
      detail: gt`PM threads shown: ${{ count: pmThreads }}`,
    },
    {
      label: msg("Running"),
      amount:
        progressCoverage(fieldCoverage.progress, [running]) === "partial"
          ? `${runningCount} (${m(msg("Partial"))})`
          : runningCount,
      detail: gt`Linked open PRs: ${{ linked: countText(rollup.linkedOpenPrCount, fieldCoverage.linkedPrs, m) }}`,
    },
    {
      label: msg("Open decisions"),
      amount: countText(rollup.openDecisionCount, fieldCoverage.decisions, m),
      detail: gt`Delivery issues: ${{ issues: countText(rollup.deliveryIssueCount, fieldCoverage.decisions, m) }}`,
      warning: decisions !== null && decisions > 0,
    },
  ];
  return (
    <section className="grid gap-3" aria-labelledby="operations-overview">
      <h2 id="operations-overview" className="text-base font-semibold">
        {m(msg("Overview"))}
      </h2>
      <dl className="grid grid-cols-2 gap-2 @min-[23rem]:grid-cols-3">
        {tiles.map(({ label, amount, detail, warning }) => (
          <div key={label} className={panel}>
            <dt className="text-xs text-muted-foreground">{m(label)}</dt>
            <dd
              className={`text-lg font-semibold tabular-nums ${warning ? "text-warning-foreground" : ""}`}
            >
              {amount}
            </dd>
            <dd className="text-xs text-muted-foreground">{detail}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-1 text-xs text-muted-foreground">
        <OverviewCounts value={rollup} coverage={fieldCoverage} />
      </div>
      {truncated && (
        <p role="status" className="text-sm text-muted-foreground">
          {m(msg("The project list is incomplete. Select a project to see its overview."))}
        </p>
      )}
      {rollup.projectCount === 0 && fieldCoverage.projects === "covered" && (
        <p className={panel}>{m(msg("No projects in scope."))}</p>
      )}
      <div className="grid gap-3 @3xl:grid-cols-2">
        {projects.map((row) => (
          <ProjectCard key={row.projectId} row={row} coverage={fieldCoverage} />
        ))}
      </div>
    </section>
  );
}
