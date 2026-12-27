import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OperationsViewResult } from "@t3tools/contracts/operations/m1";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import type * as Effect from "effect/Effect";

import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import type { pendingCardsProjection } from "./pendingCardsProjection.ts";
import { bucketWorkItems, pullRequestKey } from "./workItemBucketing.ts";

type Worker = Extract<OperationsViewResult, { readonly _tag: "workers" }>["items"][number];
type WorkItem = Parameters<typeof bucketWorkItems>[0][number];
type LinkedPr = NonNullable<WorkItem["linkedPrs"]>[number];
type Run = {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
  readonly createdAt: string;
  readonly updatedAt?: string;
};
type Thread = Pick<
  Worker,
  | "environmentId"
  | "projectId"
  | "threadId"
  | "provider"
  | "parentThreadId"
  | "model"
  | "effort"
  | "branch"
> & {
  readonly owningProjectId: ProjectId;
  readonly title: string | null;
  readonly deletedAt: string | null;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
  readonly isProjectLead?: boolean;
  readonly settledAt?: string | null;
  readonly settled?: boolean;
  readonly runs: readonly Run[];
  readonly runlessStatus?: "pending" | "running" | "waiting" | null;
};
type Claim = Pick<Worker, "environmentId" | "model" | "effort" | "branch"> & {
  readonly provider?: Worker["provider"];
  readonly owningProjectId: ProjectId;
  readonly taskId: string;
  readonly pickId: string;
  readonly status: string;
  readonly repo: string;
  readonly pr: string | number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workerThreadId: ThreadId | null;
  readonly runId: RunId | null;
  readonly paths?: readonly string[];
};
type DecisionEvidence = Pick<EffectResult, "blockersByThread" | "relayCoverageComplete"> &
  Partial<Pick<EffectResult, "pending">>;
type EffectResult = Effect.Success<ReturnType<typeof pendingCardsProjection>>;
// Only the linked snapshot and the observed watch head are needed by the projection.
type Link = Pick<ThreadPullRequestLink, "host" | "repository" | "number" | "url" | "source"> & {
  readonly snapshot?:
    | (Pick<
        NonNullable<ThreadPullRequestLink["snapshot"]>,
        "state" | "title" | "isDraft" | "syncedAt"
      > &
        Partial<
          Pick<NonNullable<ThreadPullRequestLink["snapshot"]>, "reviewDecision" | "checksState">
        >)
    | null;
  readonly watch?: Pick<NonNullable<ThreadPullRequestLink["watch"]>, "headSha">;
};

const scoped = (environmentId: EnvironmentId, key: string) => JSON.stringify([environmentId, key]);
const pickKey = (claim: Pick<Claim, "environmentId" | "owningProjectId" | "taskId" | "pickId">) =>
  `claim:${claim.environmentId}:${claim.owningProjectId}:${claim.taskId}:${claim.pickId}`;
const taskKey = (claim: Claim) =>
  JSON.stringify([claim.environmentId, claim.owningProjectId, claim.taskId]);
const activeClaim = (claim: Claim) => ["claimed", "running", "needs-input"].includes(claim.status);
const activeRun = (run: Run) =>
  ["preparing", "starting", "running", "waiting"].includes(run.status);
const failedRun = (run: Run) => ["failed", "interrupted", "rolled_back"].includes(run.status);
const time = (value: string | null) => {
  const result = Date.parse(value ?? "");
  return Number.isFinite(result) ? result : Number.NEGATIVE_INFINITY;
};

function newest<T>(
  values: readonly T[],
  date: (value: T) => string,
  eligible?: (value: T) => boolean,
) {
  let result: T | undefined;
  for (const value of values) {
    if (
      (!eligible || eligible(value)) &&
      (result === undefined || time(date(value)) > time(date(result)))
    ) {
      result = value;
    }
  }
  return result;
}

function currentThreadRun(runs: readonly Run[]) {
  return newest(runs, (run) => run.createdAt, activeRun) ?? newest(runs, (run) => run.createdAt);
}

export function claimPullRequestKey(claim: Pick<Claim, "pr" | "repo">) {
  if (claim.pr === null) return undefined;
  const value = String(claim.pr).trim();
  if (/^#?[1-9]\d*$/.test(value)) {
    const number = Number(value.replace(/^#/, ""));
    if (!Number.isSafeInteger(number)) return null;
    const repo = claim.repo.trim();
    const remote =
      parseGitRemoteRepository(repo) ??
      (/^[^/:\s]+\.[^/:\s]+\//.test(repo) ? parseGitRemoteRepository(`https://${repo}`) : null);
    if (remote) return pullRequestKey({ host: remote.host, repository: remote.path, number });
    return /^[\w.-]+\/[\w.-]+$/.test(repo)
      ? pullRequestKey({ host: "github.com", repository: repo, number })
      : null;
  }
  const link = sourceControlDefinitions.parseChangeRequestUrl(value)?.link;
  return link ? pullRequestKey(link) : null;
}

type LinkedEvidence = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly link: Link;
};

export function indexPullRequestEvidence(links: readonly LinkedEvidence[]) {
  const byKey = new Map<string, LinkedEvidence>();
  for (const row of links) {
    if (row.link.source === "stack-dismissed") continue;
    const key = scoped(row.environmentId, pullRequestKey(row.link));
    const previous = byKey.get(key);
    const observed = time(row.link.snapshot?.syncedAt ?? null);
    const prior = time(previous?.link.snapshot?.syncedAt ?? null);
    const snapshotRank =
      Number(row.link.snapshot !== null) - Number(previous?.link.snapshot != null);
    if (
      !previous ||
      snapshotRank > 0 ||
      (snapshotRank === 0 &&
        (observed > prior ||
          (observed === prior &&
            (row.threadId < previous.threadId ||
              (row.threadId === previous.threadId &&
                JSON.stringify(row.link) < JSON.stringify(previous.link))))))
    ) {
      byKey.set(key, row);
    }
  }
  return (environmentId: EnvironmentId, key: string) => byKey.get(scoped(environmentId, key));
}

function projectPullRequest(link: Link, snapshot = link.snapshot): LinkedPr {
  const headSha = link.watch?.headSha ?? null;
  return {
    host: link.host,
    repository: link.repository,
    number: link.number,
    url: link.url,
    title: snapshot?.title ?? null,
    state: snapshot?.state ?? null,
    isDraft: snapshot?.isDraft ?? null,
    syncedAt: snapshot?.syncedAt ?? null,
    checksState: snapshot?.checksState ?? null,
    reviewDecision: snapshot?.reviewDecision ?? null,
    lastObservedHeadSha: headSha,
    headVerification: headSha === null ? "unknown" : "last_observed",
    headObservedAt: headSha === null ? null : (link.snapshot?.syncedAt ?? null),
  };
}

export function kanbanProjection(input: {
  readonly threads: readonly Thread[];
  readonly linkedPrs: readonly LinkedEvidence[] | null;
  readonly board: {
    readonly claims: readonly Claim[];
    readonly stale: readonly Pick<
      Claim,
      "environmentId" | "owningProjectId" | "taskId" | "pickId"
    >[];
  } | null;
  readonly decisions?: ReadonlyMap<EnvironmentId, DecisionEvidence>;
  readonly cutoff: number;
  readonly projectId?: ProjectId | undefined;
}) {
  const pendingThreads = new Set(
    Array.from(input.decisions?.values() ?? []).flatMap(({ pending }) =>
      (pending ?? []).map(({ environmentId, threadId }) => scoped(environmentId, threadId)),
    ),
  );
  const threadPrs = new Map<string, LinkedPr[]>();
  const evidence = indexPullRequestEvidence(input.linkedPrs ?? []);
  for (const { environmentId, threadId, link } of input.linkedPrs ?? []) {
    if (link.source === "stack-dismissed") continue;
    const snapshot = evidence(environmentId, pullRequestKey(link))?.link.snapshot ?? null;
    const threadKey = scoped(environmentId, threadId);
    const links = threadPrs.get(threadKey) ?? [];
    links.push(projectPullRequest(link, snapshot));
    threadPrs.set(threadKey, links);
  }

  const threads = new Map(
    input.threads.map((thread) => [scoped(thread.environmentId, thread.threadId), thread]),
  );
  const claims = input.board?.claims ?? [];
  const stale = new Set(input.board?.stale.map(pickKey));
  const activePicks = new Map<string, Claim>();
  const successorPicks = new Map<string, Claim>();
  const activeCounts = new Map<string, number>();
  const bindings = new Map<string, Claim[]>();
  for (const claim of claims) {
    const key = taskKey(claim);
    for (const index of [activePicks, successorPicks]) {
      if (!activeClaim(claim) && (index === activePicks || claim.status !== "done")) continue;
      const previous = index.get(key);
      if (!previous || time(claim.createdAt) > time(previous.createdAt)) index.set(key, claim);
    }
    if (activeClaim(claim)) activeCounts.set(key, (activeCounts.get(key) ?? 0) + 1);
    if (claim.workerThreadId !== null) {
      const key = scoped(claim.environmentId, claim.workerThreadId);
      const bound = bindings.get(key) ?? [];
      bound.push(claim);
      bindings.set(key, bound);
    }
  }
  const threadWork = new Map<
    string,
    {
      run: Run | undefined;
      runlessStatus: "starting" | "running" | "waiting" | null;
      claim: Claim | undefined;
    }
  >();
  const workers: Worker[] = [];
  const items: WorkItem[] = [];

  for (const [key, thread] of threads) {
    const run = currentThreadRun(thread.runs);
    const activeRunId = run && activeRun(run) ? run.runId : null;
    const runless = run
      ? null
      : thread.runlessStatus === "pending"
        ? "starting"
        : (thread.runlessStatus ?? null);
    const pendingBlocker = input.decisions
      ?.get(thread.environmentId)
      ?.blockersByThread.get(thread.threadId);
    const ownPrs = threadPrs.get(key);
    const bound = bindings.get(key) ?? [];
    const workerClaim =
      newest(
        bound,
        (claim) => claim.createdAt,
        (claim) => claim.runId === run?.runId,
      ) ?? newest(bound, (claim) => claim.createdAt);
    threadWork.set(key, { run, runlessStatus: runless, claim: workerClaim });
    const title = thread.title?.trim() || "";
    const threadRef = { environmentId: thread.environmentId, threadId: thread.threadId };
    const metadata = {
      ...(thread.model === undefined ? {} : { model: thread.model }),
      ...(thread.effort === undefined ? {} : { effort: thread.effort }),
      ...(thread.branch === undefined ? {} : { branch: thread.branch }),
    };
    if ((run || runless) && !thread.deletedAt && !thread.archivedAt) {
      workers.push({
        ...threadRef,
        ...metadata,
        projectId: thread.owningProjectId,
        title: (title || thread.threadId.slice(0, 12)).slice(0, 160).toWellFormed(),
        ...(thread.parentThreadId && { parentThreadId: thread.parentThreadId }),
        activeRunId,
        role: thread.isProjectLead ? "project_lead" : thread.parentThreadId ? "subagent" : "thread",
        provider: thread.provider,
        status: run?.status ?? (runless || "unknown"),
        startedAt: run?.createdAt ?? null,
        lastActivityAt: run?.updatedAt ?? thread.updatedAt,
        ...(workerClaim && { taskId: workerClaim.taskId, pickId: workerClaim.pickId }),
        pathsCount: workerClaim?.paths?.length ?? null,
        isRunlessNative: Boolean(runless),
      });
    }
    if (bound.length === 0 && (run || runless || ownPrs?.length || pendingBlocker)) {
      const settledFailure =
        run !== undefined &&
        failedRun(run) &&
        (thread.settled ?? thread.settledAt != null) &&
        !pendingBlocker &&
        !pendingThreads.has(key);
      const { environmentId, owningProjectId, projectId } = thread;
      items.push({
        card: {
          ...metadata,
          environmentId,
          projectId: owningProjectId,
          ...(owningProjectId !== projectId && { memberProjectId: projectId }),
          cardKey: `thread:${environmentId}:${owningProjectId}:${thread.threadId}`,
          title,
          threadRef,
          provider: thread.provider,
          activeRunId,
          updatedAt: (settledFailure ? thread.settledAt : null) ?? thread.updatedAt,
          source: run || runless ? "t3_projections" : "t3_linked_prs",
        },
        fallbackTitle: thread.threadId.slice(0, 12),
        claimStatus: null,
        runStatus: settledFailure ? "completed" : (run?.status ?? (runless || null)),
        ...(settledFailure && { settledAt: thread.settledAt ?? null }),
        linkedPrs: ownPrs ?? (input.linkedPrs === null ? null : []),
        deleted: thread.deletedAt !== null,
        archived: thread.archivedAt !== null,
        ...(pendingBlocker && { pendingBlocker }),
      });
    }
  }

  for (const claim of claims) {
    const { environmentId, owningProjectId, workerThreadId, taskId, pickId } = claim;
    const key = workerThreadId === null ? null : scoped(environmentId, workerThreadId);
    const thread = key === null ? undefined : threads.get(key);
    const task = taskKey(claim);
    const successor = successorPicks.get(task);
    const activeSuccessor = activePicks.get(task);
    const newer = (pick: Claim | undefined) =>
      pick !== undefined && time(pick.createdAt) > time(claim.createdAt);
    const work = key === null ? undefined : threadWork.get(key);
    const ownsCurrentRun = work?.claim === claim;
    const run = ownsCurrentRun
      ? work.run
      : thread?.runs.find((entry) => entry.runId === claim.runId);
    const failedRunHasSuccessor = run !== undefined && failedRun(run) && newer(successor);
    const currentRun = run && activeRun(run) ? run.runId : null;
    const finished = claim.status === "done" || claim.status === "released";
    const runUpdatedAt = run?.updatedAt;
    const pendingBlocker =
      workerThreadId === null
        ? undefined
        : input.decisions?.get(environmentId)?.blockersByThread.get(workerThreadId);
    const prKey = claimPullRequestKey(claim);
    const claimLink = prKey ? evidence(environmentId, prKey)?.link : undefined;
    const claimPr = claimLink ? projectPullRequest(claimLink) : undefined;
    const ownPrs = key === null ? [] : (threadPrs.get(key) ?? []);
    const provider = thread?.provider ?? claim.provider;
    const model = thread?.model ?? claim.model;
    const effort = thread?.effort ?? claim.effort;
    items.push({
      card: {
        environmentId,
        projectId: owningProjectId,
        taskId,
        pickId,
        ...(thread &&
          thread.projectId !== owningProjectId && { memberProjectId: thread.projectId }),
        cardKey: pickKey(claim),
        title: thread?.title?.trim() || "",
        source: "uit_lead_boards",
        updatedAt: claim.updatedAt,
        ...(provider && { provider }),
        ...(model && { model }),
        ...(effort && { effort }),
        ...(claim.branch && { branch: claim.branch }),
        ...(thread && {
          threadRef: { environmentId, threadId: thread.threadId },
          activeRunId: currentRun,
        }),
      },
      fallbackTitle: claim.branch || taskId,
      claimStatus: claim.status,
      failedRunHasSuccessor,
      runStatus:
        run?.status ??
        (ownsCurrentRun && work.runlessStatus
          ? work.runlessStatus
          : thread && claim.status === "running"
            ? undefined
            : null),
      ...(finished &&
        ownsCurrentRun &&
        runUpdatedAt !== undefined &&
        time(runUpdatedAt) > time(claim.updatedAt) && { settledAt: runUpdatedAt }),
      ...(prKey !== undefined && { claimPrKey: prKey }),
      linkedPrs: claimPr ? [...ownPrs, claimPr] : input.linkedPrs === null ? null : ownPrs,
      deleted: Boolean(thread?.deletedAt),
      archived: Boolean(thread?.archivedAt),
      superseded:
        finished &&
        newer(activeSuccessor) &&
        !(
          ownsCurrentRun &&
          (currentRun !== null || work.runlessStatus !== null || pendingBlocker !== undefined)
        ),
      ...(stale.has(pickKey(claim)) && {
        staleClaim:
          (activeCounts.get(task) ?? 0) > 1 ? "stale_claim_parallel_unreleased" : "stale_claim",
      }),
      ...(pendingBlocker && { pendingBlocker }),
    });
  }

  const { projectId } = input;
  return {
    ...bucketWorkItems(
      projectId === undefined ? items : items.filter(({ card }) => card.projectId === projectId),
      input.cutoff,
    ),
    workers:
      projectId === undefined
        ? workers
        : workers.filter((worker) => worker.projectId === projectId),
    decisions: input.decisions,
    pullRequestEvidence: evidence,
  };
}
