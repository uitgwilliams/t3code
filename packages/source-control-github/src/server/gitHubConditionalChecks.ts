import * as Clock from "effect/Clock";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import type { PullRequestChecks } from "@t3tools/contracts/pullRequest";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import type { GitHubPullRequestDetail } from "./gitHubPullRequestJson.ts";
import type { GitHubPullRequestApiError } from "./GitHubPullRequestApi.ts";
import type { ProviderRepositoryRef } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

const HeadSchema = Schema.Struct({
  head: Schema.Struct({
    sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
    // Null once the fork a pull request came from has been deleted.
    repo: Schema.NullOr(Schema.Struct({ id: PositiveInt })),
  }),
  base: Schema.Struct({ repo: Schema.Struct({ id: PositiveInt }) }),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeHead = Schema.decodeEffect(Schema.fromJsonString(HeadSchema));

function validTimestamp(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

class ChecksUnavailable extends Schema.TaggedError<ChecksUnavailable>()("ChecksUnavailable", {}) {}

const WorkflowRunSchema = Schema.Struct({
  pull_requests: Schema.optional(Schema.Array(Schema.Struct({ number: Schema.Int }))),
  id: Schema.Int,
  workflow_id: Schema.optional(PositiveInt),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeWorkflowRun = Schema.decodeEffect(Schema.fromJsonString(WorkflowRunSchema));
const decodeWorkflowRuns = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ workflow_runs: Schema.Array(WorkflowRunSchema) })),
);

export type KnownWorkflowRun = typeof WorkflowRunSchema.Type;

export const KnownWorkflowRuns = Context.Reference<{
  readonly headSha: string;
  readonly runs: ReadonlyArray<KnownWorkflowRun>;
} | null>("@t3tools/source-control-github/server/gitHubConditionalChecks/KnownWorkflowRuns", {
  defaultValue: () => null,
});

type Validator = {
  etag: string | undefined;
  next: boolean;
  workflowRuns?: Option.Option<ReadonlyArray<KnownWorkflowRun>>;
};

const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

const decodeSuccessfulRuns = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ workflow_runs: Schema.Array(WorkflowRunSchema) })),
);
const decodeJobs = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jobs: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          conclusion: Schema.NullOr(Schema.String),
          started_at: Schema.NullOr(Schema.String),
          completed_at: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
);

function runIdFor(input: ProviderRepositoryRef, check: PullRequestChecks["checks"][number]) {
  if (check.url === null) return undefined;
  const url = URL.parse(check.url);
  const match = /^\/([^/]+\/[^/]+)\/actions\/runs\/([0-9]+)\/job\/[0-9]+$/.exec(
    url?.pathname ?? "",
  );
  if (
    url?.hostname !== input.host ||
    match?.[1]?.toLowerCase() !== input.repository.toLowerCase()
  ) {
    return undefined;
  }
  return match[2];
}

const makeCheckEstimates = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const workflowIdsByRun = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const [, host = "", repository = "", runId = ""] = key.split("\0");
        const response = yield* api.rest({
          host,
          path: `repos/${repository}/actions/runs/${runId}`,
          operation: "readCheckEstimates",
        });
        const run = yield* decodeWorkflowRun(response.body);
        if (String(run.id) !== runId || run.workflow_id === undefined) {
          return yield* new ChecksUnavailable();
        }
        return run.workflow_id;
      }),
    { capacity: 256, timeToLive: (exit) => (Exit.isSuccess(exit) ? "24 hours" : "1 minute") },
  );
  const histories = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const [, host = "", repository = "", workflowId = ""] = key.split("\0");
        const root = `repos/${repository}/actions`;
        const get = (path: string) =>
          api.rest({ host, path: `${root}/${path}`, operation: "readCheckEstimates" });
        const history = yield* get(`workflows/${workflowId}/runs?status=success&per_page=1`);
        const { workflow_runs } = yield* decodeSuccessfulRuns(history.body);
        const previous = workflow_runs[0];
        if (previous === undefined) return [];
        const jobs = yield* get(`runs/${previous.id}/jobs?filter=latest&per_page=100`);
        return (yield* decodeJobs(jobs.body)).jobs;
      }),
    // Estimates are optional, so a failing lookup backs off instead of retrying every refresh.
    { capacity: 128, timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 hour" : "1 minute") },
  );
  const scope = yield* Effect.scope;
  const workers = Semaphore.makeUnsafe(8);
  const estimate = Effect.fn("GitHubPullRequestApi.estimateChecks")(function* (
    input: ProviderRepositoryRef,
    checks: PullRequestChecks["checks"],
    runIds: ReadonlyArray<string | undefined>,
    runs: ReadonlyArray<KnownWorkflowRun> | null,
    fingerprint: string,
    cachedOnly: boolean,
  ) {
    const read = <A, E, R>(cache: Cache.Cache<string, A, E, R>, key: string) =>
      cachedOnly ? Cache.getSuccess(cache, key) : Effect.option(Cache.get(cache, key));
    const cacheKeyPrefix = `${fingerprint}\0${input.host}\0${input.repository}\0`;
    const workflowByRun = new Map(runs?.map((run) => [String(run.id), run.workflow_id]));
    if (runs === null) {
      const fetched = yield* Effect.forEach(
        new Set(runIds.filter((id) => id !== undefined)),
        (id) =>
          read(workflowIdsByRun, `${cacheKeyPrefix}${id}`).pipe(
            Effect.map((workflowId) => [id, workflowId] as const),
          ),
        { concurrency: 3 },
      );
      for (const [id, workflowId] of fetched) {
        if (Option.isSome(workflowId)) workflowByRun.set(id, workflowId.value);
      }
    }
    const workflowIds = runIds.map((id) => workflowByRun.get(id ?? ""));
    const uniqueWorkflowIds = new Set(workflowIds.filter((id) => id !== undefined));
    const historyByWorkflow = new Map(
      yield* Effect.forEach(
        uniqueWorkflowIds,
        (id) =>
          read(histories, `${cacheKeyPrefix}${id}`).pipe(
            Effect.map((jobs) => [id, Option.getOrElse(jobs, () => [])] as const),
          ),
        { concurrency: 3 },
      ),
    );
    return checks.map((check, index) => {
      const id = workflowIds[index];
      if (id === undefined) return check;
      const job = historyByWorkflow
        .get(id)
        ?.find((job) => job.name === check.name && job.conclusion === "success");
      const duration =
        job?.started_at && job.completed_at
          ? Date.parse(job.completed_at) - Date.parse(job.started_at)
          : 0;
      return duration > 0 ? { ...check, estimatedDurationMs: duration } : check;
    });
  });
  return Effect.fn("GitHubPullRequestApi.addCheckEstimates")(function* (
    input: ProviderRepositoryRef,
    checks: PullRequestChecks["checks"],
    runs: ReadonlyArray<KnownWorkflowRun> | null,
  ) {
    const runIds = checks.map((check) => runIdFor(input, check));
    // While any Actions job is unfinished, every Actions job gets an estimate so progress can
    // weigh finished workflows too.
    if (!runIds.some((id, index) => id !== undefined && checks[index]?.status === "pending")) {
      return checks;
    }

    const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
    const resolved = yield* Ref.make(Option.fromNullishOr(pinned));
    const enrich = (credential: NonNullable<typeof pinned>, cachedOnly: boolean) =>
      estimate(input, checks, runIds, runs, credential.credentialFingerprint, cachedOnly).pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, credential),
      );
    // The request can stop waiting while the service still owns the history lookup.
    const worker = yield* workers
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const credential =
            pinned ??
            (yield* api.credential(input.host).pipe(
              Effect.map((held) => ({
                host: input.host,
                token: held.token,
                credentialFingerprint: held.fingerprint,
                ...(held.source === undefined ? {} : { source: held.source }),
              })),
            ));
          yield* Ref.set(resolved, Option.some(credential));
          return yield* enrich(credential, false);
        }).pipe(
          Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed(checks) }),
          Effect.orElseSucceed(() => checks),
        ),
      )
      .pipe(Effect.forkIn(scope));
    return yield* Fiber.join(worker).pipe(
      Effect.map((result) => Option.getOrElse(result, () => checks)),
      // One slow workflow history should not hide estimates that are already cached. The fallback
      // reuses the worker's credential so it never starts (and abandons) a sign-in refresh.
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () =>
          Ref.get(resolved).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeed(checks),
                onSome: (credential) => enrich(credential, true),
              }),
            ),
            Effect.orElseSucceed(() => checks),
          ),
      }),
    );
  });
});

export const makeChecksRevalidator = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const addCheckEstimates = yield* makeCheckEstimates;
  const entries = yield* Cache.makeWith(
    (_key: string) =>
      Effect.sync(() => ({
        gate: Semaphore.makeUnsafe(1),
        validators: new Map<string, Validator>(),
        head: null as typeof HeadSchema.Type | null,
        cached: null as {
          value: PullRequestChecks;
          runs: ReadonlyArray<KnownWorkflowRun> | null;
        } | null,
        readAt: 0,
        supported: true,
      })),
    { capacity: 128, timeToLive: () => "30 minutes" },
  );
  return (
    input: ProviderRepositoryRef & { readonly number: number },
    read: Effect.Effect<
      Pick<GitHubPullRequestDetail, "state" | "checks" | "headSha"> & {
        readonly updatedAt?: string;
        readonly workflowApprovalsRequired?: number;
      },
      GitHubPullRequestApiError
    >,
  ) =>
    Effect.gen(function* () {
      const credential = yield* GitHubRequestPolicy.PinnedGitHubCredential;
      if (credential === null) {
        const value = yield* read;
        const checks = yield* addCheckEstimates(input, value.checks, null);
        return { ...value, checks };
      }
      const fallback = read.pipe(Effect.map((value) => ({ value, runs: null })));
      const key = `${credential.credentialFingerprint}\0${input.host}\0${input.repository}\0${input.number}`;
      const entry = yield* Cache.get(entries, key);
      const { value, runs } = yield* entry.gate.withPermit(
        Effect.gen(function* () {
          if (!entry.supported) return yield* fallback;
          const fail = (status: number) =>
            new GitHubRequestPolicy.GitHubApiResponseError({
              host: input.host,
              operation: "revalidateChecks",
              status,
            });
          const get = Effect.fn("gitHubConditionalChecks.get")(function* (
            endpoint: string,
            kind?: "head" | "runs",
          ) {
            const previous = entry.validators.get(endpoint);
            const response = yield* api
              .rest({
                host: input.host,
                operation: "revalidateChecks",
                path: endpoint,
                ...(previous?.etag ? { ifNoneMatch: previous.etag } : {}),
              })
              .pipe(
                Effect.catchTags({
                  GitHubApiNotFoundError: () =>
                    Effect.sync(() => {
                      entry.supported = false;
                      return null;
                    }),
                  GitHubApiResponseError: (error) =>
                    Effect.sync(() => {
                      entry.supported &&= !UNSUPPORTED_STATUSES.has(error.status);
                      return null;
                    }),
                }),
              );
            if (response === null) {
              entry.cached = null;
              return null;
            }
            if (response.status === 304 && previous) return previous.next;
            if (response.status !== 200 || response.truncated) {
              return yield* fail(response.status);
            }
            entry.cached = null;
            if (kind === "head") {
              const decoded = yield* decodeHead(response.body).pipe(
                Effect.mapError(() => fail(response.status)),
              );
              if (entry.head?.head.sha !== decoded.head.sha) entry.validators.clear();
              entry.head = decoded;
            }
            const validator: Validator = {
              etag: response.headers["etag"]?.trim(),
              next: /rel="next"/.test(response.headers["link"] ?? ""),
              ...(kind === "runs"
                ? {
                    workflowRuns: Option.map(
                      decodeWorkflowRuns(response.body),
                      (decoded) => decoded.workflow_runs,
                    ),
                  }
                : {}),
            };
            entry.validators.set(endpoint, validator);
            return validator.next;
          });
          const root = `repos/${input.repository}`;
          if ((yield* get(`${root}/pulls/${input.number}`, "head")) === null)
            return yield* fallback;
          const head = entry.head;
          if (head === null) return yield* fail(200);
          const runsEndpoint = `${root}/actions/runs?head_sha=${head.head.sha}&event=pull_request`;
          const endpoints = [
            `${root}/commits/${head.head.sha}/check-runs?filter=all`,
            `${root}/commits/${head.head.sha}/status`,
            runsEndpoint,
          ];
          const runPages: Array<string> = [];
          // Each endpoint has its own cursor; only pages within one endpoint depend on each other.
          // An unavailable endpoint interrupts the others so the fallback read starts at once.
          const available = yield* Effect.forEach(
            endpoints,
            Effect.fn("gitHubConditionalChecks.revalidateEndpoint")(function* (endpoint) {
              for (let page = 1; ; page++) {
                if (page > 100) return yield* fail(200);
                const paged = `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
                const next = yield* get(paged, endpoint === runsEndpoint ? "runs" : undefined);
                if (next === null) return yield* new ChecksUnavailable();
                if (endpoint === runsEndpoint) runPages.push(paged);
                if (!next) return;
              }
            }),
            { concurrency: 3, discard: true },
          ).pipe(
            Effect.as(true),
            Effect.catchTags({ ChecksUnavailable: () => Effect.succeed(false) }),
          );
          if (!available) return yield* fallback;
          const now = yield* Clock.currentTimeMillis;
          if (entry.cached !== null && now - entry.readAt < 5 * 60_000) return entry.cached;
          const pages = runPages.map(
            (endpoint) => entry.validators.get(endpoint)?.workflowRuns ?? Option.none(),
          );
          const known = pages.every(Option.isSome)
            ? {
                headSha: head.head.sha,
                runs: pages.flatMap((page) => (Option.isSome(page) ? page.value : [])),
              }
            : null;
          const fresh = yield* read.pipe(Effect.provideService(KnownWorkflowRuns, known));
          const headSha = fresh.headSha ?? head.head.sha;
          const updatedAt = validTimestamp(fresh.updatedAt) ?? validTimestamp(head.updated_at);
          const value: PullRequestChecks = {
            state: fresh.state,
            checks: fresh.checks,
            ...(headSha ? { headSha } : {}),
            ...(updatedAt ? { updatedAt } : {}),
            ...(fresh.workflowApprovalsRequired === undefined
              ? {}
              : { workflowApprovalsRequired: fresh.workflowApprovalsRequired }),
          };
          const result = { value, runs: known?.runs ?? null };
          entry.cached =
            fresh.workflowApprovalsRequired !== undefined && fresh.headSha === head.head.sha
              ? result
              : null;
          entry.readAt = now;
          return result;
        }),
      );
      const checks = yield* addCheckEstimates(input, value.checks, runs);
      return { ...value, checks };
    });
});
