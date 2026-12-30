import { RoleRoutingScopeId } from "@t3tools/contracts/roleRouting";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OperationsFeedEvent } from "@t3tools/contracts/operations/feed";
import type {
  OperationsStreamEvent,
  OperationsSummary,
  OperationsViewResult,
} from "@t3tools/contracts/operations/m1";
import {
  type OperationsSubscribeInput,
  type OperationsSummaryInput,
  type OperationsViewInput,
  OperationsSourceId,
  type SourceFreshnessEntry,
} from "@t3tools/contracts/operations/common";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { makeOperationsFeed } from "./OperationsFeed.ts";
import { loadOperationsData } from "./OperationsLoader.ts";
import * as OperationsRefreshHub from "./OperationsRefreshHub.ts";
import { makeSharedReads } from "./OperationsSharedReads.ts";
import * as OperationsSources from "./OperationsSources.ts";
import { toKanbanBoard } from "./uitLeadSource.ts";
import {
  blockerPosition,
  blockersProjection,
  isLegacyBlockerPosition,
} from "./projections/blockersProjection.ts";
import {
  workerDropAt,
  workerPosition,
  workersProjection,
} from "./projections/workersProjection.ts";
import { pendingCardsProjection } from "./projections/pendingCardsProjection.ts";
import { kanbanProjection } from "./projections/kanbanProjection.ts";
import { overviewTotals, unknownTotals } from "./projections/overviewTotals.ts";
import { cardPosition } from "./projections/workItemBucketing.ts";
import {
  columns,
  comparePosition,
  decodeViewCursor,
  encodedBytes,
  fitViewRows,
  summaryBudget,
  viewPage,
  viewRequestHash,
} from "./viewBudget.ts";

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
    readonly subscribeFeed: () => Stream.Stream<OperationsFeedEvent>;
  }
>()("t3/operations/OperationsService") {}

const baseSources = OperationsSourceId.literals.map((sourceId): SourceFreshnessEntry => ({
  sourceId,
  state: "unavailable",
  coverage: "not_covered",
  lastSuccessAt: null,
  lastAttemptAt: null,
  consecutiveFailures: 0,
  availability:
    sourceId === "merge_gate" || sourceId === "router_feed"
      ? "disabled_pending_contract"
      : "not_configured_on_environment",
}));
const isRoleScope = Schema.is(RoleRoutingScopeId);
const roleScope = (id: ProjectId) => {
  const scope = `project:${id}`;
  return isRoleScope(scope) ? scope : "general";
};

type BoardResult = Effect.Success<
  ReturnType<OperationsSources.OperationsSources["Service"]["observeBoard"]>
>;

type RegistryResult = Effect.Success<
  ReturnType<OperationsSources.OperationsSources["Service"]["projects"]>
>;

function boardsCovered(
  registry: RegistryResult,
  boards: ReadonlyMap<ProjectId, BoardResult>,
  projectId?: ProjectId,
): boolean {
  if (registry.kind === "not_configured") return true;
  if (registry.kind === "failure") return false;
  if (projectId !== undefined) {
    if (!registry.projects.has(projectId)) return true;
    const entry = boards.get(projectId);
    return entry != null && "board" in entry;
  }
  for (const { projectId: id } of registry.projects.values()) {
    const entry = boards.get(id);
    if (entry == null || !("board" in entry)) return false;
  }
  return true;
}

function boardFreshness(
  registry: RegistryResult,
  boards: ReadonlyMap<ProjectId, BoardResult>,
): Partial<SourceFreshnessEntry> {
  if (registry.kind === "not_configured") return {};
  const results = [...boards.values()];
  const observed = results.filter((entry) => entry !== null && entry.kind !== "not_configured");
  const usable = observed.filter((entry) => "board" in entry);
  const complete =
    results.length === usable.length &&
    usable.every(
      ({ board, kind }) => kind === "current" && (!board.active || board.coverage === "covered"),
    );
  const latest = observed.toSorted((a, b) => b.lastAttemptAt.localeCompare(a.lastAttemptAt))[0];
  const lastSuccessAt =
    usable
      .map((entry) => entry.lastSuccessAt)
      .sort()
      .at(-1) ?? null;
  return {
    availability:
      registry.kind === "failure" || (latest?.kind === "unavailable" && !usable.length)
        ? "error"
        : "available",
    state:
      complete && results.length && registry.kind === "registered"
        ? "fresh"
        : usable.length
          ? "stale"
          : "unavailable",
    coverage:
      registry.kind === "failure"
        ? "unavailable"
        : !results.length
          ? "not_covered"
          : complete
            ? "covered"
            : usable.length
              ? "partial"
              : "unavailable",
    lastAttemptAt: latest?.lastAttemptAt ?? null,
    lastSuccessAt,
    consecutiveFailures:
      latest?.kind === "unavailable" && latest.code === "unregistered_project"
        ? 0
        : (latest?.consecutiveFailures ?? 0),
    ...(registry.kind === "failure"
      ? { lastErrorCode: registry.code }
      : latest && "code" in latest
        ? { lastErrorCode: latest.code }
        : {}),
  };
}

const readScopeKey = (
  environmentId: EnvironmentId,
  focus: ProjectId | undefined,
  window: "24h" | "7d",
  registry: string,
) => JSON.stringify([environmentId, focus, window, registry]);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const host = yield* OperationsSources.OperationsSources;
  const hub = yield* OperationsRefreshHub.OperationsRefreshHub;
  const feed = yield* makeOperationsFeed(
    host.readFeed ?? (() => Effect.succeed({ kind: "failed", reason: "not_available" } as const)),
  );
  const selectProjects = selectOverviewProjects(sql);

  const load = Effect.fn("OperationsService.read")(function* (
    environmentId: EnvironmentId,
    revision: number,
    window: "24h" | "7d",
    registry: RegistryResult,
    focus: ProjectId | undefined,
    owner: (id: ProjectId) => ProjectId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const attempt = DateTime.formatIso(DateTime.makeUnsafe(now));
    const windowMs = (window === "7d" ? 7 : 1) * 86_400_000;
    const cutoff = now - windowMs;
    const members = new Map<ProjectId, ProjectId[]>();
    if (registry.kind === "registered") {
      for (const [member, project] of registry.members) {
        const id = project.projectId;
        const ids = members.get(id) ?? [];
        ids.push(ProjectId.make(member));
        members.set(id, ids);
      }
    }
    const boards = new Map<ProjectId, BoardResult>();
    if (registry.kind === "registered") {
      const tracked = new Set(OperationsSources.trackedBoardProjects(registry.projects));
      for (const { projectId } of registry.projects.values()) {
        boards.set(
          projectId,
          tracked.has(projectId)
            ? yield* host.observeBoard(environmentId, projectId, focus === projectId)
            : null,
        );
      }
    }
    const boardResults = [...boards].flatMap(([id, result]) =>
      result && "board" in result ? [{ id, board: result.board, at: result.lastSuccessAt }] : [],
    );
    const snapshots = boardResults.map(({ board }) => toKanbanBoard(board, environmentId));
    const claims = snapshots.flatMap((board) => board.claims);
    const data = yield* loadOperationsData({
      environmentId,
      now,
      cutoff,
      claims,
      ...(focus !== undefined && { projectIds: [focus, ...(members.get(focus) ?? [])] }),
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orElseSucceed(() => null),
    );
    const threads = data?.threads.map((thread) => ({
      ...thread,
      owningProjectId: owner(thread.projectId),
    }));
    const decisions =
      data && threads
        ? yield* pendingCardsProjection({
            ...data,
            environmentId,
            now,
            threads: threads.map((thread) => ({ ...thread, projectId: thread.owningProjectId })),
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
        : null;
    const relayComplete = data?.relayCandidatesComplete && decisions?.relayCoverageComplete;
    const complete = data?.coverage === "covered" && relayComplete;
    const work =
      data && decisions && threads
        ? kanbanProjection({
            ...data,
            threads,
            cutoff,
            projectId: focus,
            board: snapshots.length
              ? { claims, stale: snapshots.flatMap((board) => board.stale) }
              : null,
            decisions: new Map([[environmentId, decisions]]),
          })
        : null;
    let timerHint: Parameters<typeof hub.observeTimerHint>[0] | null = null;
    if (data && decisions && work) {
      const bound = new Set(claims.map((c) => c.workerThreadId));
      const keep = new Set<string>([
        ...decisions.blockersByThread.keys(),
        ...data.requests.map((r) => r.threadId),
        ...data.turnItems.filter((i) => i.waitsOnUser).map((i) => i.threadId),
        ...data.linkedPrs
          .filter((p) => !p.link.snapshot || p.link.snapshot.state === "open")
          .map((p) => p.threadId),
      ]);
      const active = new Set(["pending", "queued", "preparing", "starting", "running", "waiting"]);
      const failed = new Set(["failed", "interrupted", "rolled_back"]);
      let earliest = work.earliestCompletedAtMs;
      for (const t of data.threads) {
        if (bound.has(t.threadId)) continue;
        const st = t.runs.find((r) => active.has(r.status))?.status ?? t.runs[0]?.status;
        if (
          !t.archivedAt &&
          (keep.has(t.threadId) ||
            (t.runlessStatus != null && active.has(t.runlessStatus)) ||
            (st != null && (active.has(st) || ((!t.settled || !t.settledAt) && failed.has(st)))))
        )
          continue;
        const at = Math.max(
          Date.parse(t.updatedAt),
          t.settledAt ? Date.parse(t.settledAt) : Number.NEGATIVE_INFINITY,
        );
        if (Number.isFinite(at) && at >= cutoff)
          earliest = earliest === null ? at : Math.min(earliest, at);
      }
      let workersDrop = Infinity;
      for (const worker of work.workers) {
        const drop = workerDropAt(worker);
        if (now < drop && drop < workersDrop) workersDrop = drop;
      }
      timerHint = {
        focus,
        ...(focus !== undefined && { memberProjectIds: members.get(focus) ?? [] }),
        window,
        expiry: decisions.nextExpiryAtMs,
        drop: earliest === null ? null : earliest + windowMs + 1,
        workersDrop: Number.isFinite(workersDrop) ? workersDrop : null,
      };
    }
    const sources = baseSources.map((entry): SourceFreshnessEntry => {
      const { sourceId } = entry;
      if (sourceId === "uit_lead_boards") return { ...entry, ...boardFreshness(registry, boards) };
      if (sourceId !== "t3_projections" && sourceId !== "t3_linked_prs") return entry;
      return {
        ...entry,
        availability: data ? "available" : "error",
        state: data ? "fresh" : "unavailable",
        coverage: !data
          ? "unavailable"
          : sourceId === "t3_projections"
            ? complete
              ? "covered"
              : "partial"
            : data.coverage === "covered"
              ? "linked_only"
              : "partial",
        lastAttemptAt: attempt,
        lastSuccessAt: data ? attempt : null,
        consecutiveFailures: data ? 0 : 1,
        ...(!data && { lastErrorCode: "projection_read_failed" }),
      };
    });
    return {
      revision,
      data,
      threads,
      decisions,
      work,
      environmentId,
      now,
      focus,
      registry,
      members,
      owner,
      sources,
      boardResults,
      boards,
      timerHint,
      boardsCovered: (projectId?: ProjectId) => boardsCovered(registry, boards, projectId),
      claims,
      complete,
      relayComplete,
    };
  });

  type Read = Effect.Success<ReturnType<typeof load>>;
  const sharedRead = yield* makeSharedReads<Read>(
    hub,
    ({ timerHint }) =>
      Math.min(
        timerHint?.expiry ?? Infinity,
        timerHint?.drop ?? Infinity,
        timerHint?.workersDrop ?? Infinity,
      ),
    (result, now) => {
      if (!result.data || result.registry.kind === "failure") return false;
      for (const [id, observed] of result.boards) {
        if (
          observed?.kind !== "current" ||
          host.peekBoard?.(result.environmentId, id, result.focus === id, now) !== observed
        )
          return false;
      }
      return true;
    },
  );
  const read = Effect.fn("OperationsService.readShared")(function* (
    input: OperationsSummaryInput,
    environmentId: EnvironmentId,
  ) {
    const revision = hub.currentRevision();
    const registry = yield* host.projects();
    if (registry.kind === "failure") yield* hub.observeRegistryFailure;
    const owner = (id: ProjectId) =>
      registry.kind === "registered" ? (registry.members.get(id)?.projectId ?? id) : id;
    const focus = input.projectId === undefined ? undefined : owner(input.projectId);
    const window = input.window ?? "24h";
    const signature = OperationsRefreshHub.registrySignature(registry);
    const key = readScopeKey(environmentId, focus, window, signature);
    const observation = load(environmentId, revision, window, registry, focus, owner);
    const result =
      registry.kind === "failure"
        ? yield* observation
        : yield* sharedRead(key, revision, observation);
    if (result.timerHint) yield* hub.observeTimerHint(result.timerHint);
    return result;
  });
  const summarize = Effect.fn("OperationsService.summarize")(function* (result: Read) {
    const { revision, data, threads, decisions, work, environmentId, focus, registry, sources } =
      result;
    const rows = yield* selectProjects(focus === undefined ? {} : { projectId: focus }).pipe(
      Effect.orElseSucceed(() => null),
    );
    const facts =
      data && threads && decisions && work
        ? overviewTotals({ ...data, threads }, work, decisions, result.claims, result.boardsCovered)
        : () => unknownTotals;
    const rollup = facts(focus);
    const projects: Array<OperationsSummary["projects"][number]> = [];
    const boardCoverage = sources.find(({ sourceId }) => sourceId === "uit_lead_boards")!.coverage;
    const summary: OperationsSummary = {
      revision,
      sources,
      projects,
      truncated: true,
      rollup: { projectCount: null, ...rollup },
      fieldCoverage: {
        projects: rows === null ? "unavailable" : "partial",
        leadThreadId: rows === null ? "unavailable" : "covered",
        rolesAndMembers:
          registry.kind === "registered"
            ? "covered"
            : registry.kind === "failure"
              ? "unavailable"
              : "not_covered",
        repos: "not_covered",
        leadHealth: boardCoverage,
        progress: !work
          ? "unavailable"
          : rollup.progress === null ||
              !result.complete ||
              work.droppedUnresolvedWorkItems > 0 ||
              (boardCoverage !== "covered" && boardCoverage !== "not_covered")
            ? "partial"
            : "covered",
        linkedPrs: !data
          ? "unavailable"
          : rollup.linkedOpenPrCount === null
            ? "partial"
            : "linked_only",
        decisions: !data
          ? "unavailable"
          : rollup.openDecisionCount === null
            ? "partial"
            : "covered",
        ci: "not_covered",
      },
    };
    let bytes = encodedBytes(summary) + 16;
    const eligible = (rows ?? [])
      .slice(0, candidateLimit)
      .filter((row) => row.shortName !== null && result.owner(row.projectId) === row.projectId);
    const boardById = new Map(result.boardResults.map(({ id, board }) => [id, board]));
    for (const row of eligible.slice(0, projectLimit)) {
      const board = boardById.get(row.projectId);
      const registered =
        registry.kind === "registered" ? registry.projects.get(row.projectId) : undefined;
      const project = {
        ...row,
        environmentId,
        shortName: (registered?.shortName ?? row.shortName ?? "").slice(0, 160).toWellFormed(),
        roleScope: registered ? roleScope(row.projectId) : "general",
        memberProjectIds: registered ? (result.members.get(row.projectId) ?? []) : null,
        repos: null,
        leadDisagreement: null,
        ciState: "not_covered",
        leadStatus: board ? (board.active ? "active" : "idle") : registered ? "unavailable" : null,
        ...facts(row.projectId),
      } as const;
      bytes += encodedBytes(project) + 1;
      if (bytes > summaryBudget) break;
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

  const getSummary = Effect.fn("OperationsService.getSummary")((input: OperationsSummaryInput) =>
    Effect.flatMap(environment.getEnvironmentId, (environmentId) =>
      Effect.flatMap(read(input, environmentId), summarize),
    ),
  );

  const getView = Effect.fn("OperationsService.getView")(function* (
    input: OperationsViewInput,
  ): Effect.fn.Return<OperationsViewResult> {
    const { view } = input;
    const environmentId = yield* environment.getEnvironmentId;
    const requestHash = viewRequestHash(environmentId, input);
    const cursor =
      input.cursor === undefined ? null : decodeViewCursor(input.cursor, requestHash, view);
    if (
      input.cursor !== undefined &&
      (cursor === null || (cursor.list === "blockers" && isLegacyBlockerPosition(cursor.position)))
    ) {
      return {
        _tag: "cursorMismatch",
        view,
        revision: hub.currentRevision(),
        sources: baseSources,
      };
    }
    if (!["overview", "kanban", "workers", "blockers"].includes(view)) {
      return {
        revision: hub.currentRevision(),
        _tag: "unavailable",
        view,
        reason: "not_implemented",
        sources: baseSources.map((entry): SourceFreshnessEntry =>
          entry.sourceId === "t3_projections"
            ? { ...entry, availability: "available", coverage: "unavailable" }
            : entry,
        ),
      };
    }
    const result = yield* read(input, environmentId);
    const { revision, work, sources, data, now } = result;
    const unavailable = {
      revision,
      _tag: "unavailable",
      view,
      reason: "source_unavailable",
      sources,
    } as const;
    if (!work || !data) return unavailable;
    const observation = { revision, sources };
    const count = (n: number) => (result.complete && result.boardsCovered() ? n : null);
    if (view === "overview") {
      const summary = yield* summarize(result);
      return summary.fieldCoverage.projects === "unavailable"
        ? unavailable
        : { _tag: view, ...summary };
    }
    if (view === "kanban") {
      type Card = ReturnType<typeof work.page>["items"][number];
      const columnList = (column: (typeof columns)[number]) => {
        const { items, totalCount } = work.page(column, 0, Number.POSITIVE_INFINITY);
        return {
          list: column,
          candidates: items,
          position: cardPosition,
          limit: 25,
          page: viewPage<Card>(count(totalCount)),
        };
      };
      if (cursor && cursor.list !== "workers" && cursor.list !== "blockers") {
        const { page, ...list } = columnList(cursor.list);
        const output = {
          _tag: "kanbanColumn",
          column: cursor.list,
          ...observation,
          ...page,
        } as const;
        fitViewRows(output, [{ ...list, page: output }], requestHash, cursor);
        return output;
      }
      const lists = columns.map(columnList);
      const pages = Object.fromEntries(lists.map(({ list, page }) => [list, page])) as Record<
        (typeof columns)[number],
        ReturnType<typeof viewPage<Card>>
      >;
      const output = { _tag: view, ...observation, columns: pages } as const;
      fitViewRows(output, lists, requestHash);
      return output;
    }
    if (view === "workers") {
      const candidates = workersProjection(work, now);
      const page = viewPage<(typeof candidates)[number]>(
        data.coverage === "covered" ? candidates.length : null,
      );
      const output = { _tag: view, ...observation, ...page } as const;
      fitViewRows(
        output,
        [{ list: view, position: workerPosition, candidates, page: output }],
        requestHash,
        cursor,
      );
      return output;
    }
    const candidates = blockersProjection(work, result.relayComplete);
    for (const { id, board, at } of result.boardResults) {
      if (
        (result.focus !== undefined && id !== result.focus) ||
        !board.active ||
        !(board.leadDisagreement || board.scheduleHolderMissing || board.rotateLead.rotate)
      )
        continue;
      candidates.push({
        id: `lead_health:${id}`,
        environmentId,
        projectId: id,
        severity: "high",
        kind: "lead_health",
        coverage: board.coverage,
        title: "Lead health",
        reasonCode: "lead_sync_drift",
        remedyCode: "reconcile_claim",
        observedAt: at,
        target: { kind: "roles", environmentId, roleScope: roleScope(id) },
      });
    }
    candidates.sort((left, right) =>
      comparePosition(blockerPosition(left), blockerPosition(right)),
    );
    const page = viewPage<(typeof candidates)[number]>(count(candidates.length));
    const output = { _tag: "blockers", ...observation, ...page } as const;
    fitViewRows(
      output,
      [{ list: "blockers", position: blockerPosition, candidates, page: output }],
      requestHash,
      cursor,
    );
    return output;
  });

  const subscribe = (input: OperationsSubscribeInput) => {
    const hello = getSummary(input).pipe(
      Effect.map((summary): Extract<OperationsStreamEvent, { readonly _tag: "hello" }> => ({
        revision: summary.revision,
        _tag: "hello",
        sources: summary.sources,
        viewCounts: { overview: summary.rollup.projectCount },
      })),
    );
    return input.updates === true ? hub.subscribe(input, hello) : Stream.fromEffect(hello);
  };

  return OperationsService.of({
    getSummary,
    getView,
    subscribe,
    subscribeFeed: () => feed.subscribe,
  });
});

export const layer = Layer.effect(OperationsService, make);
