import {
  type OperationsStreamEvent,
  type OperationsSubscribeInput,
  type OperationsSummary,
  type OperationsSummaryInput,
  type OperationsViewInput,
  type OperationsViewResult,
  OperationsSourceId,
  type SourceFreshnessEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  candidateLimit,
  projectLimit,
  selectOverviewProjects,
} from "./projections/overviewProjection.ts";

export class OperationsService extends Context.Service<
  OperationsService,
  {
    readonly getSummary: (input: OperationsSummaryInput) => Effect.Effect<OperationsSummary>;
    readonly getView: (input: OperationsViewInput) => Effect.Effect<OperationsViewResult>;
    readonly subscribe: (input: OperationsSubscribeInput) => Stream.Stream<OperationsStreamEvent>;
  }
>()("t3/operations/OperationsService") {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const unknownTotals = {
  progress: null,
  linkedOpenPrCount: null,
  linkedPrChecksSummary: null,
  openDecisionCount: null,
  deliveryIssueCount: null,
};

function sources(attempt: string | null, succeeded: boolean): OperationsSummary["sources"] {
  return OperationsSourceId.literals.map((sourceId): SourceFreshnessEntry => {
    if (sourceId === "t3_projections") {
      return {
        sourceId,
        availability: attempt === null || succeeded ? "available" : "error",
        state: succeeded ? "fresh" : "unavailable",
        coverage: succeeded ? "partial" : "unavailable",
        lastSuccessAt: succeeded ? attempt : null,
        lastAttemptAt: attempt,
        consecutiveFailures: attempt !== null && !succeeded ? 1 : 0,
        ...(attempt !== null && !succeeded ? { lastErrorCode: "projection_read_failed" } : {}),
      };
    }
    return {
      sourceId,
      availability:
        sourceId === "merge_gate" || sourceId === "router_feed"
          ? "disabled_pending_contract"
          : "not_configured_on_environment",
      state: "unavailable",
      coverage: "not_covered",
      lastSuccessAt: null,
      lastAttemptAt: null,
      consecutiveFailures: 0,
    };
  });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const revision = 0;
  const selectProjects = selectOverviewProjects(sql);

  const getSummary = Effect.fn("OperationsService.getSummary")(function* (
    input: OperationsSummaryInput,
  ) {
    const environmentId = yield* environment.getEnvironmentId;
    const attempt = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* selectProjects(input).pipe(Effect.orElseSucceed(() => null));
    const projects: Array<OperationsSummary["projects"][number]> = [];
    const summary: OperationsSummary = {
      revision,
      sources: sources(attempt, rows !== null),
      projects,
      truncated: true,
      rollup: { projectCount: null, ...unknownTotals },
      fieldCoverage: {
        projects: rows === null ? "unavailable" : "partial",
        leadThreadId: rows === null ? "unavailable" : "covered",
        rolesAndMembers: "not_covered",
        repos: "not_covered",
        leadHealth: "not_covered",
        progress: "not_covered",
        linkedPrs: "not_covered",
        decisions: "not_covered",
        ci: "not_covered",
      },
    };

    // Leave room for the RPC envelope and the Overview discriminator.
    let bytes = Buffer.byteLength(encodeJson(summary)) + 1024;
    const eligible = (rows ?? [])
      .slice(0, candidateLimit)
      .flatMap(({ shortName, ...row }) => (shortName === null ? [] : [{ ...row, shortName }]));
    for (const row of eligible.slice(0, projectLimit)) {
      const project = {
        ...row,
        shortName: row.shortName.slice(0, 160).toWellFormed(),
        environmentId,
        roleScope: "general",
        memberProjectIds: null,
        repos: null,
        leadStatus: null,
        leadDisagreement: null,
        ...unknownTotals,
        ciState: "not_covered",
      } as const;
      bytes += Buffer.byteLength(encodeJson(project)) + 1;
      if (bytes > 32 * 1024) break;
      projects.push(project);
    }
    const complete =
      rows !== null && rows.length <= candidateLimit && eligible.length === projects.length;
    return {
      ...summary,
      truncated: rows !== null && !complete,
      rollup: { ...summary.rollup, projectCount: complete ? projects.length : null },
      fieldCoverage: {
        ...summary.fieldCoverage,
        projects: complete ? ("covered" as const) : summary.fieldCoverage.projects,
      },
    };
  });

  const getView = Effect.fn("OperationsService.getView")(function* (
    input: OperationsViewInput,
  ): Effect.fn.Return<OperationsViewResult> {
    if (input.view !== "overview") {
      return {
        revision,
        _tag: "unavailable",
        view: input.view,
        reason: "not_implemented",
        sources: sources(null, false),
      };
    }
    const summary = yield* getSummary(input);
    return summary.fieldCoverage.projects === "unavailable"
      ? {
          revision,
          _tag: "unavailable",
          view: input.view,
          reason: "source_unavailable",
          sources: summary.sources,
        }
      : { _tag: "overview", ...summary };
  });

  const subscribe = (input: OperationsSubscribeInput) =>
    Stream.fromEffect(
      getSummary(input).pipe(
        Effect.map((summary): OperationsStreamEvent => ({
          revision,
          _tag: "hello",
          sources: summary.sources,
          viewCounts: { overview: summary.rollup.projectCount },
        })),
      ),
    );

  return OperationsService.of({ getSummary, getView, subscribe });
});

export const layer = Layer.effect(OperationsService, make);
