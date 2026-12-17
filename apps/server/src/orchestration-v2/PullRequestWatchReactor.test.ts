import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  IssueTrackerKind,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PullRequestComment,
  type PullRequestDetail,
  PullRequestOperationError,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by pull request watch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
  Layer.provide(layerDatabase),
);

const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver, enabled: true },
        },
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  FeatureFlags.layerTest(),
  layerProjectionReplayTest,
).pipe(Layer.provide(NodeCrypto.layer));

const layerWatchSource = (
  overrides: Partial<PullRequestWatchReactor.PullRequestWatchSource["Service"]> = {},
) =>
  Layer.succeed(PullRequestWatchReactor.PullRequestWatchSource, {
    detail: () => Effect.die("unused PullRequestWatchSource.detail"),
    activity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      }),
    threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
    watchFingerprint: () => Effect.succeed(null),
    invalidate: () => Effect.void,
    changes: () => Stream.never,
    ...overrides,
  });

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    checksAlwaysReport: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: input.projectId,
  projectTitle: "Watch wake",
  workspaceRoot: "/workspace/watch",
  repository: "pingdotgg/t3code",
  number: input.number,
  title: "Watched pull request",
  body: "",
  url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc1234def",
  baseBranch: "main",
  createdAt: input.at,
  updatedAt: input.at,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "lint", status: "failure", description: null, url: null }],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
});

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

it.layer(layerTest)("PullRequestWatchReactor", (it) => {
  it.effect("links an issue, syncs its snapshot, and unlinks it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-issue-links");
      const projectId = ProjectId.make("issue-link-project");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("issue-link-create"),
        threadId,
        projectId,
        title: "Issue links",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = {
        tracker: IssueTrackerKind.make("github"),
        host: "GitHub.com",
        scope: "Pingdotgg/T3code",
        key: "42",
      };
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-1"),
        threadId,
        ...key,
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links",
        source: "manual",
      });
      // A second link of the same issue, spelled differently, is a no-op.
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-2"),
        threadId,
        ...key,
        host: "github.com",
        scope: "pingdotgg/t3code",
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links, renamed",
        source: "agent",
      });
      yield* worker.drain();
      const linked = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        linked?.issues?.map(({ host, scope, key, source, title }) => ({
          host,
          scope,
          key,
          source,
          title,
        })),
        [
          {
            host: "github.com",
            scope: "Pingdotgg/T3code",
            key: "42",
            source: "manual",
            title: "Issue links",
          },
        ],
      );
      yield* orchestrator.dispatch({
        type: "thread.issue.unlink",
        commandId: CommandId.make("issue-unlink"),
        threadId,
        ...key,
      });
      yield* worker.drain();
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.issues, []);
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.issues, []);
    }),
  );

  it.effect("starts, records, and stops a pull request watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("runtime-pull-request-watch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-start"),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "agent" },
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "agent",
      );
      const started = yield* watchOf;
      assert.isDefined(started);
      if (started === undefined) return;

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pr-watch-legacy-relink"),
        threadId,
        linkedPullRequest: { projectId: ProjectId.make("pr-watch-project"), ...key, url },
      });
      assert.deepEqual(yield* watchOf, started);

      const recorded = { ...started, headSha: "abc123", failedChecks: ["lint"], wakes: 1 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });
      assert.deepEqual(yield* watchOf, recorded);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(yield* watchOf, recorded);

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-stop"),
        threadId,
        ...key,
        watching: false,
      });
      const late = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-watch-late-record"),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: { ...recorded, wakes: 2 },
          wake: {
            messageId: MessageId.make("pr-watch-late-wake"),
            text: "Update",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);

      // A client start sends no CI state, so the link's last sync seeds it.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-watch-ci-running"),
        threadId,
        ...key,
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-02T12:30:00.000Z",
          checksState: "pending",
        },
        stack: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-client-start"),
        threadId,
        ...key,
        watching: true,
      });
      assert.isTrue((yield* watchOf)?.checksPending);
    }),
  );

  it.effect("archiving ends watches, and an archived thread cannot start one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-archive");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-archive-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-archive-project"),
        title: "Archive watched PR",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = {
        type: "thread.pull-request.watch" as const,
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" as const },
      };
      const watched = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch !== undefined,
      );
      yield* orchestrator.dispatch({
        ...watch,
        commandId: CommandId.make("pr-watch-archive-start"),
      });
      assert.isTrue(yield* watched);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("pr-watch-archive"),
        threadId,
      });
      assert.isFalse(yield* watched);
      const refused = yield* orchestrator
        .dispatch({ ...watch, commandId: CommandId.make("pr-watch-archive-restart") })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");

      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("pr-watch-unarchive"),
        threadId,
      });
      assert.isFalse(yield* watched);
    }),
  );

  it.effect("wakes once when a watched pull request merges, naming the merge commit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-merged");
      const projectId = ProjectId.make("pr-watch-merged-project");
      yield* seedProject({
        projectId,
        title: "Watch merged",
        workspaceRoot: "/workspace/watch-merged",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-merged-create"),
        threadId,
        projectId,
        title: "Watch merged",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-merged-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      });
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 15,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  state: "merged" as const,
                  mergedAt: "2026-10-02T12:00:00.000Z",
                  mergeCommitSha: "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9",
                  mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
                }),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      yield* reactor.sweep;
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;

      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);
      const wakes = (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.filter(
        (message) => message.notification != null,
      );
      assert.deepEqual(
        wakes.map((message) => message.notification?.summary),
        ["#15: merged, stopped watching"],
      );
      assert.include(wakes[0]!.text, "merged into main by juliusmarminge as 3b2f958");
    }),
  );

  it.effect("baselines a new watch across restarts and reports later changes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-told");
      const projectId = ProjectId.make("pr-watch-told-project");
      yield* seedProject({
        projectId,
        title: "Watch told",
        workspaceRoot: "/workspace/watch-told",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-told-create"),
        threadId,
        projectId,
        title: "Watch told",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-told-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let headSha = "ad70160aaa";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha,
              checks: ["lint", "test"].map((name) => ({
                name,
                status: "success" as const,
                description: null,
                url: null,
                required: true,
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);
      const baseline = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(baseline?.headSha, headSha);
      assert.isTrue(baseline?.passed);
      assert.deepEqual(baseline?.passedChecks, ["lint", "test"]);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      headSha = "bbbbbbbbbb";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      yield* watch(false, "stop");
      yield* watch(true, "again");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      headSha = "cccccccccc";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed", "#12: checks passed"]);
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["pending", "action-required"] as const)("recovers %s watches", (initialStatus) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-owed-${initialStatus}`);
      const projectId = ProjectId.make(`pr-watch-owed-project-${initialStatus}`);
      yield* seedProject({
        projectId,
        title: "Watch owed",
        workspaceRoot: "/workspace/watch-owed",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-owed-create-${initialStatus}`),
        threadId,
        projectId,
        title: "Watch owed",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-owed-${initialStatus}-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let remainingStatus: "pending" | "action-required" | "success" = initialStatus;
      const approval = initialStatus === "action-required";
      const runUrl = "https://github.com/pingdotgg/t3code/actions/runs/123";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha: "ad70160aaa",
              checks: ["lint", "test"].map((name) => ({
                name,
                status: name === "test" ? remainingStatus : ("success" as const),
                description: null,
                url: name === "test" ? `${runUrl}/job/7` : null,
                required: name === "lint",
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [runUrl] : ["test"],
      );
      // The fresh reactor reloads the nonempty obligation from the persisted watch.
      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      // A new watch on the same pull request knows what the last one told, and that its checks
      // were still running. A finished answer may be an older head's, so it reads again.
      yield* watch(false, "stop");
      yield* watch(true, "again");
      assert.strictEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.checksPending,
        approval ? undefined : true,
      );
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [runUrl] : ["test"],
      );
      remainingStatus = "success";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.owedChecks,
        [],
      );
      yield* watch(false, "end");
    }),
  );

  // regression: #23701 a head no check runs on never woke the watch
  it.effect(
    "reads a watched pull request when the host reports a change, and wakes once per change",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-pull-request-watch-host-event");
        const projectId = ProjectId.make("pr-watch-host-event-project");
        yield* seedProject({
          projectId,
          title: "Watch host events",
          workspaceRoot: "/workspace/watch-host-event",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-host-event-create"),
          threadId,
          projectId,
          title: "Watch host events",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 15 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-start"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
        });

        let checks: PullRequestDetail["checks"] = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        let fingerprints = 0;
        const events = yield* Queue.unbounded<void>();
        const following = yield* Deferred.make<void>();
        const detailReads = yield* Queue.unbounded<void>();
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: () =>
              Queue.offer(detailReads, undefined).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 15,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha: "aaaaaaaaaa",
                  checks,
                }),
              ),
            activity: () =>
              Effect.succeed({
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              }),
            // A fresh fingerprint every time, so every pass reads the detail.
            watchFingerprint: () =>
              Effect.sync(() => ({ status: String(++fingerprints), remarks: "" })),
            invalidate: () => Effect.void,
            changes: () =>
              Stream.fromEffectDrain(Deferred.succeed(following, undefined)).pipe(
                Stream.concat(Stream.fromQueue(events)),
              ),
          }),
        );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) =>
            messages.filter(
              (message) => message.notification !== undefined && message.notification !== null,
            ),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* reactor.start();
        // The feed starts after the first sweep has read the pull request.
        yield* Deferred.await(following);
        yield* Queue.take(detailReads);

        checks = [
          { name: "lint", status: "failure", description: null, url: null, required: true },
        ];
        yield* Queue.offer(events, undefined);
        // The clock never moves, so no sweep can be the one that reads the failure.
        yield* Queue.take(detailReads);
        // Nothing new: this read must compare against the watch the last one recorded.
        yield* Queue.offer(events, undefined);
        yield* Queue.take(detailReads);
        // A sweep waits for the change read in flight.
        yield* reactor.sweep;
        yield* worker.drain();
        const woken = yield* wakes;
        assert.lengthOf(woken, 1);
        assert.include(woken[0]!.notification?.summary ?? "", "failed");

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-end"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  it.effect.each(["single page", "page failure"])("wakes a watched thread once: %s", (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-wake-${mode}`);
      const projectId = ProjectId.make(`pr-watch-wake-project-${mode}`);
      yield* seedProject({
        projectId,
        title: "Watch wake",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-wake-create-${mode}`),
        threadId,
        projectId,
        title: "Watch wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`pr-watch-wake-link-${mode}`),
        threadId,
        ...key,
        url,
        source: "agent",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`pr-watch-wake-start-${mode}`),
        threadId,
        ...key,
        watching: true,
      });

      const at = "2026-10-02T12:00:00.000Z";
      const detail = watchedPullRequestDetail({ projectId, number: key.number, at });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);
      const remark: PullRequestComment = {
        id: "review-1",
        kind: "review-comment",
        author: { login: "reviewer", name: null, avatarUrl: null },
        body: "One more thing.",
        createdAt: "2999-01-01T00:00:03.000Z",
        url: null,
        path: "src/index.ts",
        reviewState: null,
      };
      const firstTen = Array.from({ length: 10 }, (_, index) => ({
        ...remark,
        id: `old-${index}`,
        createdAt: "1900-01-01T00:00:00.000Z",
      }));
      const eleventh = {
        ...remark,
        id: "reply-11",
        body: "Eleventh reply.",
        createdAt: "2999-01-01T00:00:01.000Z",
      };
      const twelfth = {
        ...remark,
        id: "reply-12",
        body: "Twelfth reply.",
        createdAt: "2999-01-01T00:00:02.000Z",
      };
      const incomplete = mode !== "single page" && mode !== "paginated" && mode !== "hidden reply";
      let recovering = false;
      let pagesRead = 0;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () => Effect.succeed(detail),
              activity: () =>
                Effect.succeed({
                  comments:
                    mode === "single page"
                      ? [remark]
                      : [...firstTen, { ...remark, kind: "issue-comment" }],
                  commentCount: mode === "single page" ? 1 : 13,
                  commentsTruncated: mode !== "single page",
                  reviewThreadsTruncated: mode === "thread list truncated" && !recovering,
                  reviewThreads:
                    mode === "single page"
                      ? []
                      : [
                          {
                            id: "review-thread",
                            path: "src/index.ts",
                            line: 1,
                            side: "right",
                            isResolved: false,
                            isOutdated: false,
                            comments: firstTen,
                            commentCount: mode === "hidden reply" ? 13 : 12,
                            nextCommentsCursor: "after-10",
                          },
                        ],
                  commits: [],
                }),
              threadComments: (input) => {
                pagesRead += 1;
                assert.equal(input.threadId, "review-thread");
                if (input.cursor === "after-10") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                assert.equal(input.cursor, "after-11");
                if (!recovering && mode === "page failure") {
                  return Effect.fail(
                    new PullRequestOperationError({
                      operation: "threadComments",
                      detail: "Page unavailable",
                    }),
                  );
                }
                if (!recovering && mode === "repeated cursor") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                if (!recovering && mode === "missing comments") {
                  return Effect.succeed({ comments: [], nextCursor: null });
                }
                return Effect.succeed({
                  comments: [eleventh, twelfth],
                  nextCursor: null,
                  ...(mode === "hidden reply" ? { hiddenCount: 1 } : {}),
                });
              },
            }),
          ),
        ),
      );
      if (incomplete) {
        yield* reactor.sweep;
        const held = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.equal(held?.remarksThrough, initialWatch?.remarksThrough);
        assert.deepEqual(held?.remarkIds, initialWatch?.remarkIds);
        assert.deepEqual(held?.failedChecks, ["lint"]);
        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.deepEqual(messages, []);
        yield* TestClock.adjust("1 millis");
        recovering = true;
      }
      yield* reactor.sweep;
      const pagesBefore = pagesRead;
      yield* reactor.sweep;
      assert.equal(pagesRead, pagesBefore);

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) =>
          message.notification === undefined ? [] : [message.notification.summary],
        ),
        ["#7: new comments"],
      );
      if (mode !== "single page") {
        const wake = messages.at(-1);
        assert.include(wake?.text ?? "", "3 new comments");
        assert.include(wake?.text ?? "", "Eleventh reply.");
        assert.include(wake?.text ?? "", "Twelfth reply.");
      }
      const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(watch?.remarksThrough, remark.createdAt);
      assert.deepEqual(watch?.remarkIds, [remark.id]);
      assert.deepEqual(
        { headSha: watch?.headSha, failedChecks: watch?.failedChecks, wakes: watch?.wakes },
        { headSha: "abc1234def", failedChecks: ["lint"], wakes: 1 },
      );
    }),
  );

  const createWatchedThread = Effect.fnUntraced(function* (name: string, reopened = false) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`pr-wake-${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}-create`),
      threadId,
      projectId: ProjectId.make(`${threadId}-project`),
      title: "Watch wake",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`${threadId}-watch`),
      threadId,
      ...key,
      watching: true,
      link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
    });
    let watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
    assert.isDefined(watch);
    const snapshotSyncedAt = reopened
      ? DateTime.formatIso(yield* DateTime.now)
      : "2026-10-02T12:00:00.000Z";
    if (reopened) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`${threadId}-end-watch`),
        threadId,
        ...key,
        startedAt: watch.startedAt,
        watch: null,
      });
      yield* TestClock.adjust("1 millis");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-rewatch`),
        threadId,
        ...key,
        watching: true,
      });
      watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(watch);
    }
    return { threadId, key, watch, snapshotSyncedAt };
  });

  it.effect.each(["open", "merged", "closed", "closed notice", "reopened"] as const)(
    "revalidates a pull-request wake before idle dispatch: %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key, watch, snapshotSyncedAt } = yield* createWatchedThread(
          `idle-${mode}`,
          mode === "reopened",
        );
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`${threadId}-snapshot`),
          threadId,
          ...key,
          snapshot: {
            state: mode === "closed notice" || mode === "reopened" ? "closed" : mode,
            title: "Watched pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: snapshotSyncedAt,
          },
          stack: null,
        });
        const wakeMessageId = MessageId.make(`${threadId}-wake`);
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-wake`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: mode === "closed notice" ? null : { ...watch, headSha: "abc123", wakes: 1 },
          wake: {
            messageId: wakeMessageId,
            text: mode === "closed notice" ? "Closed, stopped watching" : "Checks failed",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary:
                mode === "closed notice" ? "#7: closed, stopped watching" : "#7: checks failed",
            },
          },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const deliverable = mode === "open" || mode === "closed notice" || mode === "reopened";
        assert.deepEqual(
          after.runs.map((run) => [run.userMessageId, run.status]),
          deliverable ? [[wakeMessageId, "starting"]] : [],
        );
        assert.deepEqual(
          after.messages.map((message) => message.id),
          deliverable ? [wakeMessageId] : [],
        );
      }),
  );

  it.effect.each([false, true] as const)(
    "immediate baseline wakes owner on already-green checks only when pr_watch_fast_wake is %s",
    (prWatchFastWake) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const suffix = prWatchFastWake ? "on" : "off";
        const projectId = ProjectId.make(`pr-watch-fast-baseline-project-${suffix}`);
        const seedThreadId = ThreadId.make(`pr-watch-fast-baseline-seed-${suffix}`);
        const ownerThreadId = ThreadId.make(`pr-watch-fast-baseline-owner-${suffix}`);
        yield* seedProject({
          projectId,
          title: "Fast baseline",
          workspaceRoot: `/workspace/fast-baseline-${suffix}`,
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        for (const [threadId, title] of [
          [seedThreadId, "Seed thread"],
          [ownerThreadId, "Owner thread"],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId,
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        }
        // Seed a quiet watch before start so awaiting its initial read proves the reactor's
        // event stream and initial sweep are both live before the owner watch starts.
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-fast-baseline-seed-watch-${suffix}`),
          threadId: seedThreadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 200,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/200", source: "agent" },
        });

        const reads = yield* Queue.unbounded<number>();
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FeatureFlags.layerTest({ prWatchFastWake }),
          layerWatchSource({
            detail: (ref) => {
              const detail = {
                ...watchedPullRequestDetail({
                  projectId: ref.projectId,
                  number: ref.number,
                  at: "2026-10-02T12:00:00.000Z",
                }),
                headSha: "green111111",
                checks: [
                  {
                    name: "ci",
                    status: "success" as const,
                    description: null,
                    url: null,
                    completedAt: "2026-10-02T12:00:00.000Z",
                  },
                ],
              };
              return ref.projectId === projectId
                ? Queue.offer(reads, ref.number).pipe(Effect.as(detail))
                : Effect.succeed(detail);
            },
          }),
        );

        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* reactor.start();
        assert.equal(yield* Queue.take(reads), 200);

        // Start the owner watch while the reactor is running; TestClock never advances.
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-fast-baseline-owner-watch-${suffix}`),
          threadId: ownerThreadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 201,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/201", source: "agent" },
        });
        assert.equal(yield* Queue.take(reads), 201);
        // Serialize behind the read pass in flight before reading projections.
        yield* reactor.sweep;
        yield* worker.drain();

        const wakes = (yield* orchestrator.getThreadRecords(ownerThreadId, [
          "messages",
        ])).messages.filter((message) => message.notification != null);
        const storedWatch = (yield* orchestrator.getThreadShell(ownerThreadId))?.pullRequests?.[0]
          ?.watch;
        if (prWatchFastWake) {
          assert.lengthOf(wakes, 1);
          assert.equal(wakes[0]!.notification?.summary, "#201: checks passed");
          assert.include(wakes[0]!.text, "Next stage: start-review");
        } else {
          assert.deepEqual(wakes, []);
          assert.isFalse(Object.hasOwn(storedWatch ?? {}, "fastWake"));
        }

        for (const [threadId, number] of [
          [seedThreadId, 200],
          [ownerThreadId, 201],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`pr-watch-fast-baseline-end-${suffix}-${number}`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: false,
          });
        }
      }),
  );

  it.effect(
    "delivers missed transitions across restarts, reports stale ready PRs as informational, and deduplicates restarts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("pr-watch-fast-missed-project");
        const threadId = ThreadId.make("pr-watch-fast-missed-thread");
        yield* seedProject({
          projectId,
          title: "Fast missed",
          workspaceRoot: "/workspace/fast-missed",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-fast-missed-create"),
          threadId,
          projectId,
          title: "Fast missed",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 202 };
        const setWatch = (watching: boolean, id: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`pr-watch-fast-missed-${id}`),
            threadId,
            ...key,
            watching,
            ...(watching
              ? { link: { url: "https://github.com/pingdotgg/t3code/pull/202", source: "agent" } }
              : {}),
          });
        yield* setWatch(true, "start");

        let state: PullRequestDetail["state"] = "open";
        let isDraft = true;
        let readyForReviewAt: string | undefined;
        let headSha = "aaa1111111";
        let updatedAt = "2026-10-02T12:00:00.000Z";
        let mergeCommitSha: string | undefined;
        let checks: PullRequestDetail["checks"] = [
          { name: "ci", status: "pending", description: null, url: null },
        ];
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FeatureFlags.layerTest({ prWatchFastWake: true }),
          layerWatchSource({
            detail: () =>
              Effect.sync(() => ({
                ...watchedPullRequestDetail({ projectId, number: 202, at: updatedAt }),
                state,
                isDraft,
                ...(readyForReviewAt !== undefined ? { readyForReviewAt } : {}),
                headSha,
                updatedAt,
                checks,
                ...(mergeCommitSha !== undefined
                  ? {
                      mergedAt: updatedAt,
                      mergeCommitSha,
                      mergedBy: { login: "reviewer", name: null, avatarUrl: null },
                    }
                  : {}),
              })),
          }),
        );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.filter((message) => message.notification != null),
        );

        // Baseline while draft with pending CI: no wake yet.
        const r1 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r1.sweep;
        yield* worker.drain();
        assert.deepEqual(yield* wakes, []);

        // Server restarts after PR moved draft -> ready with only a pre-ready passing check
        // and nothing pending: missed ready_for_review + informational stale notice, no CI action.
        isDraft = false;
        readyForReviewAt = "2026-10-02T12:30:00.000Z";
        updatedAt = "2026-10-02T12:30:00.000Z";
        checks = [
          {
            name: "ci",
            status: "success",
            description: null,
            url: null,
            completedAt: "2026-10-02T12:00:00.000Z",
          },
        ];
        const r2 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r2.sweep;
        yield* worker.drain();
        const afterReady = yield* wakes;
        assert.lengthOf(afterReady, 1);
        assert.include(afterReady[0]!.notification?.summary ?? "", "ready for review");
        assert.include(afterReady[0]!.text, "Informational:");
        assert.notInclude(afterReady[0]!.text, "Next stage:");

        // Restart again with unchanged PR state: must never re-deliver.
        const r3 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r3.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 1);

        // Fresh post-ready check finishes while server is down; restarted reactor delivers once.
        yield* TestClock.adjust("1 millis");
        checks = [
          {
            name: "ci",
            status: "success",
            description: null,
            url: null,
            completedAt: "2026-10-02T12:35:00.000Z",
          },
        ];
        const r4 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r4.sweep;
        yield* worker.drain();
        const afterPostReady = yield* wakes;
        assert.lengthOf(afterPostReady, 2);
        assert.equal(afterPostReady[1]!.notification?.summary, "#202: checks passed");
        assert.include(afterPostReady[1]!.text, "Next stage: start-review");

        // Another restart AND stop+rewatch on the same head must never re-deliver.
        const r5 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r5.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 2);
        yield* setWatch(false, "stop-for-dedup");
        yield* TestClock.adjust("1 millis");
        yield* setWatch(true, "rewatch-same-head");
        const r6 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r6.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 2);

        // Pushing a new head with green checks delivers once, then deduplicates across restart.
        headSha = "bbb2222222";
        updatedAt = "2026-10-02T12:40:00.000Z";
        checks = [
          {
            name: "ci",
            status: "success",
            description: null,
            url: null,
            completedAt: "2026-10-02T12:42:00.000Z",
          },
        ];
        yield* TestClock.adjust("10 minutes");
        yield* r6.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 3);
        const r7 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r7.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 3);

        // Merging wakes once, ends the watch, and does not re-deliver after restart.
        state = "merged";
        updatedAt = "2026-10-02T12:50:00.000Z";
        mergeCommitSha = "deadbeef0123456789";
        yield* TestClock.adjust("10 minutes");
        yield* r7.sweep;
        yield* worker.drain();
        const afterMerge = yield* wakes;
        assert.lengthOf(afterMerge, 4);
        assert.equal(afterMerge[3]!.notification?.summary, "#202: merged, stopped watching");
        assert.isUndefined(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch,
        );
        const r8 = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* r8.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 4);
      }),
  );

  it.effect(
    "wakes only watch-owning threads and keeps provider-native subagent restrictions under pr_watch_fast_wake",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("pr-watch-fast-owner-project");
        const ownerThreadId = ThreadId.make("pr-watch-fast-owner");
        const linkedOnlyThreadId = ThreadId.make("pr-watch-fast-linked-only");
        const parentThreadId = ThreadId.make("pr-watch-fast-delegated-parent");
        const delegatedChildId = ThreadId.make("pr-watch-fast-delegated-child");
        yield* seedProject({
          projectId,
          title: "Fast owner",
          workspaceRoot: "/workspace/fast-owner",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        for (const [threadId, title] of [
          [ownerThreadId, "Owner"],
          [linkedOnlyThreadId, "Linked only"],
          [parentThreadId, "Delegated parent"],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId,
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`${delegatedChildId}-create`),
          threadId: delegatedChildId,
          projectId,
          title: "Delegated PR owner",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-local"),
            threadId: parentThreadId,
            title: "Delegated parent",
            taskOwnedPullRequestWatches: true,
          },
        });

        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 203 };
        const url = "https://github.com/pingdotgg/t3code/pull/203";
        for (const threadId of [linkedOnlyThreadId, parentThreadId]) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`${threadId}-link`),
            threadId,
            ...key,
            url,
            source: "agent",
          });
        }
        for (const threadId of [ownerThreadId, delegatedChildId]) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-watch`),
            threadId,
            ...key,
            watching: true,
            link: { url, source: "agent" },
          });
        }

        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              FeatureFlags.layerTest({ prWatchFastWake: true }),
              layerWatchSource({
                detail: () =>
                  Effect.succeed({
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 203,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    headSha: "owner111111",
                    checks: [
                      {
                        name: "ci",
                        status: "success",
                        description: null,
                        url: null,
                        completedAt: "2026-10-02T12:00:00.000Z",
                      },
                    ],
                  }),
              }),
            ),
          ),
        );
        yield* reactor.sweep;
        yield* worker.drain();

        const wakeCount = (threadId: ThreadId) =>
          Effect.map(
            orchestrator.getThreadRecords(threadId, ["messages"]),
            ({ messages }) => messages.filter((message) => message.notification != null).length,
          );
        assert.equal(yield* wakeCount(ownerThreadId), 1);
        assert.equal(yield* wakeCount(delegatedChildId), 1);
        assert.equal(yield* wakeCount(linkedOnlyThreadId), 0);
        assert.equal(yield* wakeCount(parentThreadId), 0);

        for (const threadId of [ownerThreadId, delegatedChildId]) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-unwatch`),
            threadId,
            ...key,
            watching: false,
          });
        }
      }),
  );

  it.effect.each([false, true] as const)(
    "polls active-CI watches every 30s with TestClock only when pr_watch_fast_wake is %s",
    (prWatchFastWake) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const suffix = prWatchFastWake ? "on" : "off";
        const projectId = ProjectId.make(`pr-watch-fast-poll-project-${suffix}`);
        const activeThreadId = ThreadId.make(`pr-watch-fast-poll-active-${suffix}`);
        const quietThreadId = ThreadId.make(`pr-watch-fast-poll-quiet-${suffix}`);
        yield* seedProject({
          projectId,
          title: "Fast poll",
          workspaceRoot: `/workspace/fast-poll-${suffix}`,
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        for (const [threadId, number] of [
          [activeThreadId, 210],
          [quietThreadId, 211],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId,
            title: `Poll ${number}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-watch`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: true,
            link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
          });
        }

        let activeStatus: "pending" | "success" = "pending";
        const reads = yield* Queue.unbounded<number>();
        const following = yield* Queue.unbounded<number>();
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              FeatureFlags.layerTest({ prWatchFastWake }),
              layerWatchSource({
                detail: (ref) => {
                  const detail = {
                    ...watchedPullRequestDetail({
                      projectId: ref.projectId,
                      number: ref.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    headSha: ref.number === 210 ? "active11111" : "quiet111111",
                    checks: [
                      {
                        name: "ci",
                        status:
                          ref.projectId === projectId && ref.number === 210
                            ? activeStatus
                            : ("success" as const),
                        description: null,
                        url: null,
                      },
                    ],
                  };
                  return ref.projectId === projectId
                    ? Queue.offer(reads, ref.number).pipe(Effect.as(detail))
                    : Effect.succeed(detail);
                },
                changes: (ref) =>
                  ref.projectId === projectId
                    ? Stream.fromEffectDrain(Queue.offer(following, ref.number)).pipe(
                        Stream.concat(Stream.never),
                      )
                    : Stream.never,
              }),
            ),
          ),
        );

        yield* reactor.start();
        // Wait for the initial sweep + follow on both PRs.
        const initialReads = [yield* Queue.take(reads), yield* Queue.take(reads)].toSorted();
        assert.deepEqual(initialReads, [210, 211]);
        const initialFeeds = [
          yield* Queue.take(following),
          yield* Queue.take(following),
        ].toSorted();
        assert.deepEqual(initialFeeds, [210, 211]);

        // At +30s: only the active-CI PR is polled when fast-wake is on.
        yield* TestClock.adjust("30 seconds");
        if (prWatchFastWake) {
          assert.equal(yield* Queue.take(reads), 210);
          assert.deepEqual(yield* Queue.clear(reads), []);
        } else {
          assert.deepEqual(yield* Queue.clear(reads), []);
        }

        // At +60s: the active-CI PR finishes green and wakes directly when fast-wake is on.
        activeStatus = "success";
        yield* TestClock.adjust("30 seconds");
        if (prWatchFastWake) {
          assert.equal(yield* Queue.take(reads), 210);
          assert.deepEqual(yield* Queue.clear(reads), []);
        } else {
          assert.deepEqual(yield* Queue.clear(reads), []);
        }

        // At +90s: the active-CI PR is no longer pending, so neither PR polls on the 30s cadence.
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(yield* Queue.clear(reads), []);

        // At +120s: the standard 2-minute sweep polls the active-CI PR when flag was off (it stayed
        // inFlight from t=0) and runs the normal sweep cadence when flag is on.
        yield* TestClock.adjust("30 seconds");
        if (!prWatchFastWake) {
          assert.equal(yield* Queue.take(reads), 210);
        }
        yield* reactor.sweep;
        yield* worker.drain();

        const activeWakes = (yield* orchestrator.getThreadRecords(activeThreadId, [
          "messages",
        ])).messages.filter((message) => message.notification != null);
        assert.lengthOf(activeWakes, 1);
        assert.equal(activeWakes[0]!.notification?.summary, "#210: checks passed");

        for (const [threadId, number] of [
          [activeThreadId, 210],
          [quietThreadId, 211],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-unwatch`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: false,
          });
        }
      }),
  );

  it.effect(
    "delivers a stage-completing owner wake directly without waiting for slower reads in the same pass",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("pr-watch-fast-direct-project");
        const fastThreadId = ThreadId.make("pr-watch-fast-direct-fast");
        const slowThreadId = ThreadId.make("pr-watch-fast-direct-slow");
        yield* seedProject({
          projectId,
          title: "Fast direct",
          workspaceRoot: "/workspace/fast-direct",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        for (const [threadId, number] of [
          [fastThreadId, 220],
          [slowThreadId, 221],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId,
            title: `Direct ${number}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-watch`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: true,
            link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
          });
        }

        const slowStarted = yield* Deferred.make<void>();
        const releaseSlow = yield* Deferred.make<void>();
        const fastWoken = yield* Deferred.make<void>();
        yield* Effect.forkScoped(
          Stream.runForEach(orchestrator.streamDomainEventsFrom(0), (event) =>
            event.threadId === fastThreadId && event.type === "message.updated"
              ? Deferred.succeed(fastWoken, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        );

        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              FeatureFlags.layerTest({ prWatchFastWake: true }),
              layerWatchSource({
                detail: (ref) => {
                  if (ref.number === 221) {
                    return Deferred.succeed(slowStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseSlow)),
                      Effect.as({
                        ...watchedPullRequestDetail({
                          projectId,
                          number: 221,
                          at: "2026-10-02T12:00:00.000Z",
                        }),
                        headSha: "slow2211111",
                        checks: [{ name: "ci", status: "pending", description: null, url: null }],
                      }),
                    );
                  }
                  return Effect.succeed({
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 220,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    headSha: "fast2201111",
                    checks: [
                      {
                        name: "ci",
                        status: "success",
                        description: null,
                        url: null,
                        completedAt: "2026-10-02T12:00:00.000Z",
                      },
                    ],
                  });
                },
              }),
            ),
          ),
        );

        const sweepFiber = yield* Effect.forkScoped(reactor.sweep);
        yield* Deferred.await(slowStarted);
        // Thread 220's wake must land directly while PR 221's read is still blocked.
        yield* Deferred.await(fastWoken);
        const fastProjection = yield* orchestrator.getThreadProjection(fastThreadId);
        assert.lengthOf(fastProjection.messages, 1);
        assert.equal(fastProjection.messages[0]!.notification?.summary, "#220: checks passed");
        assert.include(fastProjection.messages[0]!.text, "Next stage: start-review");
        assert.equal(fastProjection.runs[0]?.status, "starting");

        yield* Deferred.succeed(releaseSlow, undefined);
        yield* Fiber.join(sweepFiber);

        for (const [threadId, number] of [
          [fastThreadId, 220],
          [slowThreadId, 221],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-unwatch`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: false,
          });
        }
      }),
  );

  it.effect(
    "preserves fastWake history across flag off -> on toggle so unchanged green does not re-wake",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("pr-watch-fast-toggle-project");
        const threadId = ThreadId.make("pr-watch-fast-toggle-thread");
        yield* seedProject({
          projectId,
          title: "Fast toggle",
          workspaceRoot: "/workspace/fast-toggle",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-fast-toggle-create"),
          threadId,
          projectId,
          title: "Fast toggle",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 230 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-fast-toggle-watch"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/230", source: "agent" },
        });
        const source = layerWatchSource({
          detail: () =>
            Effect.succeed({
              ...watchedPullRequestDetail({
                projectId,
                number: 230,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha: "toggle11111",
              checks: [
                {
                  name: "ci",
                  status: "success",
                  description: null,
                  url: null,
                  completedAt: "2026-10-02T12:00:00.000Z",
                },
              ],
            }),
        });
        const makeReactor = (prWatchFastWake: boolean) =>
          PullRequestWatchReactor.makeFromSource.pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                FeatureFlags.layerTest({ prWatchFastWake }),
                source,
              ),
            ),
          );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.filter((message) => message.notification != null),
        );

        const rOn1 = yield* makeReactor(true);
        yield* rOn1.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 1);

        // Turn flag off and sweep unchanged green PR.
        const rOff = yield* makeReactor(false);
        yield* rOff.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 1);

        // Re-enable flag and sweep unchanged green PR: must not re-wake.
        const rOn2 = yield* makeReactor(true);
        yield* rOn2.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 1);

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-fast-toggle-unwatch"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  it.effect(
    "batches all due active-CI PRs in one 30s pass so a slow host read does not delay later PRs",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("pr-watch-fast-batch-project");
        const slowThreadId = ThreadId.make("pr-watch-fast-batch-slow");
        const fastThreadId = ThreadId.make("pr-watch-fast-batch-fast");
        yield* seedProject({
          projectId,
          title: "Fast batch",
          workspaceRoot: "/workspace/fast-batch",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        for (const [threadId, number] of [
          [slowThreadId, 240],
          [fastThreadId, 241],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId,
            title: `Batch ${number}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-watch`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: true,
            link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
          });
        }

        let initialDone = false;
        const initialReads = yield* Queue.unbounded<number>();
        const pollFingerprints = new Set<number>();
        let firstDetailNumber: number | null = null;
        const firstDetailStarted = yield* Deferred.make<number>();
        const releaseFirstDetail = yield* Deferred.make<void>();
        const wokenThreads = yield* Queue.unbounded<ThreadId>();
        yield* Effect.forkScoped(
          Stream.runForEach(orchestrator.streamDomainEventsFrom(0), (event) =>
            (event.threadId === slowThreadId || event.threadId === fastThreadId) &&
            event.type === "message.updated"
              ? Queue.offer(wokenThreads, event.threadId).pipe(Effect.asVoid)
              : Effect.void,
          ),
        );

        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              FeatureFlags.layerTest({ prWatchFastWake: true }),
              layerWatchSource({
                watchFingerprint: (ref) => {
                  if (ref.projectId === projectId && initialDone) {
                    pollFingerprints.add(ref.number);
                  }
                  return Effect.succeed({
                    status: initialDone
                      ? `OPEN ready head-${ref.number} done`
                      : `OPEN ready head-${ref.number} pending`,
                    remarks: "0  0  0",
                    coversDetail: true,
                  });
                },
                detail: (ref) => {
                  if (ref.projectId !== projectId) {
                    return Effect.succeed(
                      watchedPullRequestDetail({
                        projectId: ref.projectId,
                        number: ref.number,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                    );
                  }
                  if (!initialDone) {
                    return Queue.offer(initialReads, ref.number).pipe(
                      Effect.as({
                        ...watchedPullRequestDetail({
                          projectId,
                          number: ref.number,
                          at: "2026-10-02T12:00:00.000Z",
                        }),
                        headSha: `head-${ref.number}`,
                        checks: [
                          { name: "ci", status: "pending" as const, description: null, url: null },
                        ],
                      }),
                    );
                  }
                  if (firstDetailNumber === null) {
                    firstDetailNumber = ref.number;
                    return Deferred.succeed(firstDetailStarted, ref.number).pipe(
                      Effect.andThen(Deferred.await(releaseFirstDetail)),
                      Effect.as({
                        ...watchedPullRequestDetail({
                          projectId,
                          number: ref.number,
                          at: "2026-10-02T12:00:30.000Z",
                        }),
                        headSha: `head-${ref.number}`,
                        checks: [
                          { name: "ci", status: "pending" as const, description: null, url: null },
                        ],
                      }),
                    );
                  }
                  return Effect.succeed({
                    ...watchedPullRequestDetail({
                      projectId,
                      number: ref.number,
                      at: "2026-10-02T12:00:30.000Z",
                    }),
                    headSha: `head-${ref.number}`,
                    checks: [
                      { name: "ci", status: "success" as const, description: null, url: null },
                    ],
                  });
                },
              }),
            ),
          ),
        );

        yield* reactor.start();
        assert.deepEqual(
          [yield* Queue.take(initialReads), yield* Queue.take(initialReads)].toSorted(),
          [240, 241],
        );
        initialDone = true;

        // At +30s both PRs are due in one pass: both fingerprints run together, and whichever PR
        // reads second wakes its owner while the first PR's slow host read is still blocked.
        yield* TestClock.adjust("30 seconds");
        const blockedNumber = yield* Deferred.await(firstDetailStarted);
        const wokenThread = yield* Queue.take(wokenThreads);
        assert.deepEqual([...pollFingerprints].toSorted(), [240, 241]);
        assert.equal(wokenThread, blockedNumber === 240 ? fastThreadId : slowThreadId);
        yield* Deferred.succeed(releaseFirstDetail, undefined);

        for (const [threadId, number] of [
          [slowThreadId, 240],
          [fastThreadId, 241],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-unwatch`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: false,
          });
        }
      }),
  );

  it.effect(
    "does not recommend safe-merge from a cached snapshot reviewDecision without head SHA verification",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("pr-watch-fast-review-project");
        const threadId = ThreadId.make("pr-watch-fast-review-thread");
        yield* seedProject({
          projectId,
          title: "Fast review",
          workspaceRoot: "/workspace/fast-review",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-fast-review-create"),
          threadId,
          projectId,
          title: "Fast review",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 250 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-fast-review-watch"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/250", source: "agent" },
        });
        // Cached snapshot carries reviewDecision="approved" from an earlier commit (no headSha).
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make("pr-watch-fast-review-sync"),
          threadId,
          ...key,
          snapshot: {
            state: "open",
            title: "PR 250",
            headBranch: "feat/review",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-10-02T11:00:00.000Z",
            syncedAt: "2026-10-02T11:00:00.000Z",
            reviewDecision: "approved",
          },
          stack: null,
        });

        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              FeatureFlags.layerTest({ prWatchFastWake: true }),
              layerWatchSource({
                detail: () =>
                  Effect.succeed({
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 250,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    isDraft: false,
                    headSha: "newhead9999",
                    checks: [
                      {
                        name: "ci",
                        status: "success",
                        description: null,
                        url: null,
                        completedAt: "2026-10-02T12:00:00.000Z",
                      },
                    ],
                  }),
              }),
            ),
          ),
        );
        yield* reactor.sweep;
        yield* worker.drain();

        const wakes = (yield* orchestrator.getThreadRecords(threadId, [
          "messages",
        ])).messages.filter((message) => message.notification != null);
        assert.lengthOf(wakes, 1);
        assert.notInclude(wakes[0]!.text, "safe-merge");
        assert.include(wakes[0]!.text, "Next stage: start-review");
        assert.include(wakes[0]!.text.toLowerCase(), "review state");
        assert.include(wakes[0]!.text.toLowerCase(), "pending");

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-fast-review-unwatch"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  it.effect(
    "reads detail and wakes owner immediately when a quiet draft PR's fingerprint moves draft -> ready",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("pr-watch-fast-draft-fp-project");
        const threadId = ThreadId.make("pr-watch-fast-draft-fp-thread");
        yield* seedProject({
          projectId,
          title: "Fast draft fp",
          workspaceRoot: "/workspace/fast-draft-fp",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-fast-draft-fp-create"),
          threadId,
          projectId,
          title: "Fast draft fp",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 255 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-fast-draft-fp-watch"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/255", source: "agent" },
        });

        let isDraft = true;
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              FeatureFlags.layerTest({ prWatchFastWake: true }),
              layerWatchSource({
                watchFingerprint: () =>
                  Effect.sync(() => ({
                    status: `OPEN ${isDraft ? "draft" : "ready"} MERGEABLE draftfp1111 SUCCESS:1  0`,
                    remarks: "0  0  0",
                    coversDetail: true,
                  })),
                detail: () =>
                  Effect.sync(() => ({
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 255,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    isDraft,
                    ...(!isDraft ? { readyForReviewAt: "2026-10-02T12:05:00.000Z" } : {}),
                    headSha: "draftfp1111",
                    checks: [
                      {
                        name: "ci",
                        status: "success" as const,
                        description: null,
                        url: null,
                        completedAt: "2026-10-02T12:00:00.000Z",
                      },
                    ],
                  })),
              }),
            ),
          ),
        );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.filter((message) => message.notification != null),
        );

        yield* reactor.sweep;
        yield* worker.drain();
        assert.lengthOf(yield* wakes, 1);

        // Quiet draft becomes ready with no new comments or checks; fingerprint changes so sweep reads detail now.
        isDraft = false;
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        yield* worker.drain();
        const afterReady = yield* wakes;
        assert.lengthOf(afterReady, 2);
        assert.include(afterReady[1]!.notification?.summary ?? "", "ready for review");

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-fast-draft-fp-unwatch"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  it.effect("flushes each unread baseline PR separately when pr_watch_fast_wake is off", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const realProjections = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("pr-watch-off-per-pr-flush-project");
      const threadId = ThreadId.make("pr-watch-off-per-pr-flush-thread");
      yield* seedProject({
        projectId,
        title: "Flag off per-PR flush",
        workspaceRoot: "/workspace/flag-off-per-pr-flush",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-off-per-pr-flush-create"),
        threadId,
        projectId,
        title: "Flag off per-PR flush",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const firstKey = { host: "github.com", repository: "pingdotgg/t3code", number: 260 };
      const secondKey = { host: "github.com", repository: "pingdotgg/t3code", number: 261 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-off-per-pr-flush-watch-1"),
        threadId,
        ...firstKey,
        watching: true,
        checksPending: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/260", source: "agent" },
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-off-per-pr-flush-watch-2"),
        threadId,
        ...secondKey,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/261", source: "agent" },
      });

      const initialSweepDone = yield* Deferred.make<void>();
      const secondReadStarted = yield* Deferred.make<void>();
      const releaseSecondRead = yield* Deferred.make<void>();
      let sweepCalls = 0;

      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            FeatureFlags.layerTest({ prWatchFastWake: false }),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              ...realProjections,
              getThreadsWithPullRequests: (targetThreadId?: ThreadId) => {
                sweepCalls += 1;
                if (sweepCalls === 1 && targetThreadId === undefined) {
                  return Deferred.succeed(initialSweepDone, undefined).pipe(Effect.as([]));
                }
                return realProjections.getThreadsWithPullRequests(targetThreadId);
              },
            }),
            layerWatchSource({
              detail: (ref) => {
                if (ref.number === 261) {
                  return Deferred.succeed(secondReadStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSecondRead)),
                    Effect.as({
                      ...watchedPullRequestDetail({
                        projectId: ref.projectId,
                        number: ref.number,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      headSha: "slow261head",
                      checks: [
                        { name: "ci", status: "pending" as const, description: null, url: null },
                      ],
                    }),
                  );
                }
                return Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId: ref.projectId,
                    number: ref.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha: "fast260head",
                  checks: [
                    { name: "ci", status: "success" as const, description: null, url: null },
                  ],
                });
              },
            }),
          ),
        ),
      );

      yield* reactor.start();
      yield* Deferred.await(initialSweepDone);

      // Emit a single thread.pull-request-synced event carrying both unread watches.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("pr-watch-off-per-pr-flush-sync-event"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 262,
        url: "https://github.com/pingdotgg/t3code/pull/262",
        source: "agent",
      });

      // Wait until the slow second read is in flight; the first watch must already have flushed its wake.
      yield* Deferred.await(secondReadStarted);
      const wakesWhileSecondBlocked = (yield* orchestrator.getThreadRecords(threadId, [
        "messages",
      ])).messages.filter((message) => message.notification != null);
      assert.lengthOf(wakesWhileSecondBlocked, 1);
      assert.equal(wakesWhileSecondBlocked[0]!.notification?.summary, "#260: checks passed");

      yield* Deferred.succeed(releaseSecondRead, undefined);
      yield* reactor.sweep;
      for (const key of [firstKey, secondKey]) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-off-per-pr-flush-unwatch-${key.number}`),
          threadId,
          ...key,
          watching: false,
        });
      }
    }),
  );
});
