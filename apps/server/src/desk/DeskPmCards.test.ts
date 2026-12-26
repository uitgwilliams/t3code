import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind the real route to an isolated test socket.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2Command,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
  type UserInputResponder,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  layerRpcTestBase,
  layerUnusedRpcServices,
  unusedService,
} from "../../testkit/WsRpcServices.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { pairedClientProvenance, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RemoteOpenTargets from "../environment/RemoteOpenTargets.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as Ws from "../ws.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import {
  AnsweringClient,
  type AnsweringClientContext,
} from "../orchestration-v2/UserInputProvenance.ts";
import {
  projectDomainEventForWire,
  projectThreadProjectionForWire,
} from "../orchestration-v2/WireProjection.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { deskSha256 } from "./DeskJson.ts";
import { DeskPmCardSession, readDeskPmCards, type DeskPmCardCommand } from "./DeskPmCards.ts";

const decodeCommand = Schema.decodeUnknownEffect(OrchestrationV2Command);
const deskProjectId = ProjectId.make("configured-project");
const pmProjectId = ProjectId.make("managed-project");
const deskThreadId = ThreadId.make("desk");
const replacementId = ThreadId.make("desk-next");
const pmId = ThreadId.make("pm");
const unrelatedId = ThreadId.make("unregistered");
const requestId = RuntimeRequestId.make("question");
const nodeId = NodeId.make("question-node");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerSessionId = ProviderSessionId.make("provider-session");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const directSession: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner"),
  method: "browser-session-cookie",
  subject: "desktop-bootstrap",
  scopes: [AuthOrchestrationOperateScope],
  provenance: {
    authKind: "ownerUi",
    agentOriginated: false,
    rootAuthKind: "ownerUi",
    ownerAncestryVerified: true,
  },
};
const responder: AnsweringClientContext = {
  sessionId: directSession.sessionId,
  authKind: "ownerUi",
  agentOriginated: false,
};
const questions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
  {
    id: "color",
    header: "Color",
    question: "Which color?",
    allowCustomAnswer: false,
    required: true,
    options: [
      { value: "blue", label: "Blue", description: "Dark blue", preview: "Sample image" },
      { value: "red", label: "Red", description: "Dark red" },
    ],
  },
];
const fallback = {
  deskPmQuestionCardsEnabled: true,
  deskPmQuestionAnsweringEnabled: true,
  deskProjectId,
};

const layer = (
  enabled = true,
  wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape,
  answering = enabled,
) =>
  Layer.mergeAll(
    Sqlite.layerMemory,
    ProviderReplayHarness.layerWithRegistry(
      { name: "desk-pm-cards" },
      ProviderAdapterRegistry.layerFromAdapters([
        {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("No provider process needed"),
        } as Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0][number],
      ]),
      {
        databaseLayer: Sqlite.layerMemory,
        runEffectWorker: false,
        serverSettings: {
          ...fallback,
          deskPmQuestionCardsEnabled: enabled,
          deskPmQuestionAnsweringEnabled: answering,
        },
        ...(wrapProjectionStore === undefined ? {} : { wrapProjectionStore }),
      },
    ),
  );

const seed = Effect.fn("DeskPmCards.test.seed")(function* (options?: {
  readonly threadId?: ThreadId;
  readonly kind?: OrchestrationV2RuntimeRequest["kind"];
  readonly capability?: OrchestrationV2RuntimeRequest["responseCapability"];
  readonly shownQuestions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly storedQuestions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly virtualKind?: "secret_request" | "link_request";
  readonly parent?: ThreadId;
  readonly running?: boolean;
}) {
  const threadId = options?.threadId ?? pmId;
  const sql = yield* SqlClient.SqlClient;
  const graph = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const now = yield* DateTime.now;
  for (const [id, projectId] of [
    [deskThreadId, deskProjectId],
    [replacementId, deskProjectId],
    [pmId, pmProjectId],
    [unrelatedId, pmProjectId],
  ] as const) {
    yield* graph.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: id,
      projectId,
      title: "Same display title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  }
  for (const [id, lead] of [
    [deskProjectId, deskThreadId],
    [pmProjectId, pmId],
  ] as const) {
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id)
      VALUES (${id}, 'Synthetic project', '/fixture', '[]', 'now', 'now', ${lead})`;
  }
  if (options?.parent !== undefined) {
    const thread = yield* projections.getThread(threadId);
    yield* projections.apply({
      id: EventId.make("test-child-lineage"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        lineage: {
          parentThreadId: options.parent,
          relationshipToParent: "subagent",
          rootThreadId: options.parent,
        },
      },
    });
  }
  yield* projections.apply({
    id: EventId.make("session"),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/fixture",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  const capability = options?.capability ?? { type: "live", providerSessionId };
  let runId = null;
  if (options?.running === true) {
    const started = yield* graph.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("ask"),
      threadId,
      messageId: MessageId.make("ask"),
      attachments: [],
      text: "Ask a question",
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    });
    const run = started.storedEvents.find(({ event }) => event.type === "run.created")?.event;
    if (run?.type !== "run.created") return yield* Effect.die("Expected a running turn");
    runId = run.payload.id;
  }
  if (options?.virtualKind === undefined) {
    yield* projections.apply({
      id: EventId.make("runtime-request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: options?.kind ?? "user_input",
        status: "pending",
        responseCapability: capability,
        createdAt: now,
        resolvedAt: null,
      },
    });
  }
  yield* projections.apply({
    id: EventId.make("question-node"),
    type: "node.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("question-item"),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make("question-item"),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      ...(options?.virtualKind === "secret_request"
        ? { type: "secret_request", label: "Credentials", reason: "", secretStatus: "pending" }
        : options?.virtualKind === "link_request"
          ? { type: "link_request", reason: "", linkStatus: "pending" }
          : {
              type: "user_input_request",
              requestId,
              questions: options?.storedQuestions ?? questions,
              ...(capability.type === "message" ? { responseMode: "message" as const } : {}),
            }),
    },
  });
  const binding = {
    deskThreadId,
    cardDigest: deskSha256(
      stableStringify({ threadId, requestId, questions: options?.shownQuestions ?? questions }),
    ),
    expiresAt: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 86_400_000),
  };
  const answer = {
    type: "runtime-request.respond",
    commandId: CommandId.make("desk-answer"),
    threadId,
    requestId,
    answers: { color: "blue" },
    answerSources: { color: { source: "option", optionIds: ["blue"] } },
    createdBy: "user",
    creationSource: "web",
  } as const;
  const dispatch = (command: DeskPmCardCommand, session = directSession, answering = responder) =>
    graph
      .dispatch(command)
      .pipe(
        Effect.provideService(DeskPmCardSession, session),
        Effect.provideService(AnsweringClient, answering),
      );
  const snapshot = projections.getRuntimeRequest(threadId, requestId);
  const refuse = Effect.fn("DeskPmCards.test.refuse")(function* (
    program: ReturnType<typeof dispatch>,
    phrase: string,
    commandId = answer.commandId,
  ) {
    const sequence = yield* graph.getThreadEventSequence(threadId);
    const before = yield* snapshot;
    const queued = yield* outbox.listByCommandId(commandId);
    const result = yield* Effect.result(program);
    if (Result.isSuccess(result)) return assert.fail("The Desk submission unexpectedly committed");
    assert.include(userFacingDispatchErrorMessage(result.failure), phrase);
    assert.equal(yield* graph.getThreadEventSequence(threadId), sequence);
    assert.deepEqual(yield* snapshot, before);
    assert.deepEqual(yield* outbox.listByCommandId(commandId), queued);
  });
  return { answer, binding, dispatch, graph, outbox, projections, refuse, snapshot, sql, now };
});

it.effect("feature off refuses Desk and preserves ordinary PM answers", () =>
  Effect.gen(function* () {
    const { answer, binding, dispatch, refuse, snapshot } = yield* seed();
    assert.isFalse(DEFAULT_SERVER_SETTINGS.deskPmQuestionCardsEnabled);
    assert.isFalse(DEFAULT_SERVER_SETTINGS.deskPmQuestionAnsweringEnabled);
    yield* refuse(dispatch({ ...answer, deskBinding: binding }), "disabled");
    yield* dispatch(answer);
    assert.equal((yield* snapshot)?.status, "resolved");
    assert.isUndefined((yield* snapshot)?.answerProvenance?.viaDesk);
  }).pipe(Effect.provide(layer(false))),
);

it.effect("discovers only stored active project leads and reports session availability", () =>
  Effect.gen(function* () {
    const { sql } = yield* seed();
    assert.deepEqual(yield* readDeskPmCards(fallback, directSession), {
      enabled: true,
      answeringEnabled: true,
      deskThreadId,
      eligiblePmThreadIds: [pmId],
      canAnswer: true,
    });
    assert.isFalse((yield* readDeskPmCards(fallback)).canAnswer);
    yield* sql`UPDATE projection_projects SET archived_at = 'now' WHERE project_id = ${pmProjectId}`;
    assert.deepEqual((yield* readDeskPmCards(fallback, directSession)).eligiblePmThreadIds, []);
    assert.isNull((yield* readDeskPmCards({ ...fallback, deskProjectId: null })).deskThreadId);
  }).pipe(Effect.provide(layer())),
);

it.effect.each(["unregistered", "missing Desk", "wrong Desk"] as const)(
  "refuses wrong membership: %s",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* seed({ threadId: kind === "unregistered" ? unrelatedId : pmId });
      if (kind === "missing Desk") {
        yield* fixture.sql`UPDATE projection_projects SET lead_thread_id = NULL WHERE project_id = ${deskProjectId}`;
      }
      const binding = {
        ...fixture.binding,
        deskThreadId: kind === "wrong Desk" ? replacementId : deskThreadId,
      };
      yield* fixture.refuse(
        fixture.dispatch({ ...fixture.answer, deskBinding: binding }),
        kind === "unregistered" ? "no longer an active project lead" : "Desk is no longer active",
      );
    }).pipe(Effect.provide(layer())),
);

it.effect.each([
  {
    name: "question text",
    storedQuestions: [{ ...questions[0]!, question: "Different question?" }],
  },
  {
    name: "option text",
    storedQuestions: [
      {
        ...questions[0]!,
        options: [{ ...questions[0]!.options[0]!, label: "Navy" }, questions[0]!.options[1]!],
      },
    ],
  },
  {
    name: "option order",
    storedQuestions: [{ ...questions[0]!, options: [...questions[0]!.options].reverse() }],
  },
  { name: "initial answer", storedQuestions: [{ ...questions[0]!, initialAnswer: "red" }] },
] as const)("refuses changed $name", ({ storedQuestions }) =>
  Effect.gen(function* () {
    const f = yield* seed({ storedQuestions });
    yield* f.refuse(f.dispatch({ ...f.answer, deskBinding: f.binding }), "question has changed");
  }).pipe(Effect.provide(layer())),
);

it.effect.each(["expired", "forged expiry"] as const)("refuses %s", (mode) =>
  Effect.gen(function* () {
    const f = yield* seed();
    if (mode === "expired") yield* TestClock.adjust("24 hours");
    const expiresAt = mode === "expired" ? f.binding.expiresAt : f.now;
    yield* f.refuse(
      f.dispatch({ ...f.answer, deskBinding: { ...f.binding, expiresAt } }),
      mode === "expired" ? "has expired in Desk" : "Desk expiry has changed",
    );
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  { name: "agent", change: { agentOriginated: true } },
  { name: "MCP", change: { authKind: "mcpClient" } },
  { name: "agent token", change: { authKind: "agentToken" } },
  { name: "CLI pairing", change: { authKind: "cliPairing" } },
  { name: "Connect device", change: { authKind: "connectDevice" } },
  { name: "unknown", change: { authKind: "unknown" } },
  { name: "unknown agent origin", change: { agentOriginated: null } },
  { name: "future origin", change: { authKind: "future" as UserInputResponder["authKind"] } },
] as const)("refuses $name session provenance", ({ change }) =>
  Effect.gen(function* () {
    const f = yield* seed();
    const patched = { ...responder, ...change };
    const provenance = { ...directSession.provenance!, ...change } as NonNullable<
      AuthenticatedSession["provenance"]
    >;
    yield* f.refuse(
      f.dispatch(
        { ...f.answer, deskBinding: f.binding },
        { ...directSession, provenance },
        patched,
      ),
      "session cannot answer",
    );
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  "missing provenance",
  "relay header",
  "guest",
  "linked subject",
  "linked responder",
  "internal",
  "missing scope",
] as const)("refuses %s access", (mode) =>
  Effect.gen(function* () {
    const f = yield* seed();
    const { provenance: _provenance, ...bare } = directSession;
    const session =
      mode === "missing provenance"
        ? bare
        : mode === "relay header" || mode === "internal"
          ? undefined
          : mode === "guest"
            ? { ...directSession, subject: "guest:remote" }
            : mode === "linked subject"
              ? { ...directSession, subject: "mcp-approval:peer-link:remote" }
              : mode === "missing scope"
                ? { ...directSession, scopes: [] }
                : directSession;
    const answering =
      mode === "internal"
        ? undefined
        : mode === "linked responder"
          ? { ...responder, linked: { sessionId: "link" } }
          : responder;
    const forged = yield* decodeCommand({
      ...f.answer,
      deskBinding: f.binding,
      viaDesk: f.binding,
      answerProvenance: { viaDesk: f.binding },
      responder,
      authenticatedEvidence: { status: "verified" },
    });
    if (forged.type !== "runtime-request.respond")
      return assert.fail("Expected a runtime response");
    assert.notProperty(forged, "viaDesk");
    assert.notProperty(forged, "answerProvenance");
    yield* f.refuse(
      f.graph
        .dispatch(forged)
        .pipe(
          Effect.provideService(DeskPmCardSession, session),
          Effect.provideService(AnsweringClient, answering),
        ),
      "session cannot answer",
    );
  }).pipe(Effect.provide(layer())),
);

it.effect.each(["agentThread", "delegatedChild"] as const)(
  "refuses the CA-1 parent exception for %s only with Desk binding",
  (authKind) =>
    Effect.gen(function* () {
      const f = yield* seed({ parent: deskThreadId });
      const parent = {
        ...responder,
        authKind,
        agentOriginated: true,
        threadId: deskThreadId,
      } as const;
      yield* f.refuse(
        f.dispatch({ ...f.answer, deskBinding: f.binding }, directSession, parent),
        "session cannot answer",
      );
      yield* f.dispatch(f.answer, directSession, parent);
      assert.equal((yield* f.snapshot)?.status, "resolved");
      assert.isUndefined((yield* f.snapshot)?.answerProvenance?.viaDesk);
    }).pipe(Effect.provide(layer())),
);

it.effect.each([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
  "auth_refresh",
  "dynamic_tool_call",
  "not_resumable",
] as const)("requires the PM thread for %s", (kind) =>
  Effect.gen(function* () {
    const f = yield* seed(
      kind === "not_resumable"
        ? { capability: { type: "not_resumable", reason: "expired" } }
        : { kind },
    );
    yield* f.refuse(f.dispatch({ ...f.answer, deskBinding: f.binding }), "Open the PM thread");
  }).pipe(Effect.provide(layer())),
);

it.effect.each(["secret_request", "link_request"] as const)(
  "refuses separate %s turn items",
  (virtualKind) =>
    Effect.gen(function* () {
      const f = yield* seed({ virtualKind });
      yield* f.refuse(f.dispatch({ ...f.answer, deskBinding: f.binding }), "no longer pending");
    }).pipe(Effect.provide(layer())),
);

it.effect("stores Desk evidence for a live answer and strips it from wire streams", () =>
  Effect.gen(function* () {
    const f = yield* seed();
    const attempt = { ...f.answer, deskBinding: f.binding };
    const result = yield* f.dispatch(attempt);
    const { expiresAt: _expiresAt, ...viaDesk } = f.binding;
    const stored = yield* f.snapshot;
    assert.deepEqual(stored?.answerProvenance?.viaDesk, viaDesk);
    assert.equal(stored?.authenticatedEvidence?.status, "unverified");
    const event = result.storedEvents.find((row) => row.event.type === "runtime-request.updated");
    assert.isDefined(event);
    const projected = projectDomainEventForWire(event!.event);
    assert.notProperty(projected.payload, "answerProvenance");
    assert.notProperty(projected.payload, "authenticatedEvidence");
    const projection = yield* f.projections.getThreadProjection(pmId);
    const requests = projectThreadProjectionForWire(projection).runtimeRequests;
    assert.notProperty(requests[0], "answerProvenance");
    assert.notProperty(requests[0], "authenticatedEvidence");
    assert.lengthOf(yield* f.outbox.listByCommandId(attempt.commandId), 1);
  }).pipe(Effect.provide(layer())),
);

it.effect("guards and delivers a message-mode card answer", () =>
  Effect.gen(function* () {
    const f = yield* seed({ capability: { type: "message" } });
    yield* f.refuse(
      f.dispatch({ ...f.answer, deskBinding: { ...f.binding, cardDigest: "0".repeat(64) } }),
      "question has changed",
    );
    yield* f.dispatch({ ...f.answer, deskBinding: f.binding });
    assert.equal((yield* f.snapshot)?.answerProvenance?.viaDesk?.deskThreadId, deskThreadId);
    const projection = yield* f.projections.getThreadProjection(pmId);
    assert.lengthOf(
      projection.messages.filter(({ id }) => id === `async-answer:${requestId}`),
      1,
    );
  }).pipe(Effect.provide(layer())),
);

it.effect.each(["live", "message"] as const)("guards %s dismissal", (mode) =>
  Effect.gen(function* () {
    const f = yield* seed(mode === "message" ? { capability: { type: "message" } } : {});
    const dismiss = {
      type: "thread.user-input.dismiss",
      commandId: CommandId.make("dismiss"),
      requestId,
      threadId: pmId,
    } as const;
    if (mode === "live") {
      yield* f.refuse(
        f.dispatch({ ...dismiss, deskBinding: f.binding }),
        "Open the PM thread",
        dismiss.commandId,
      );
      return;
    }
    yield* f.refuse(
      f.dispatch({ ...dismiss, deskBinding: { ...f.binding, cardDigest: "0".repeat(64) } }),
      "question has changed",
      dismiss.commandId,
    );
    yield* f.dispatch({ ...dismiss, deskBinding: f.binding });
    assert.equal((yield* f.snapshot)?.status, "resolved");
    assert.isUndefined((yield* f.snapshot)?.answerProvenance?.viaDesk);
    yield* f.refuse(f.dispatch({ ...f.answer, deskBinding: f.binding }), "no longer pending");
  }).pipe(Effect.provide(layer())),
);

it.effect("stores and queues exactly one racing PM and Desk answer", () =>
  Effect.gen(function* () {
    const f = yield* seed();
    const pmAnswer = { ...f.answer, commandId: CommandId.make("pm-answer") };
    const results = yield* Effect.all(
      [
        Effect.result(f.dispatch({ ...f.answer, deskBinding: f.binding })),
        Effect.result(f.dispatch(pmAnswer)),
      ],
      { concurrency: 2 },
    );
    assert.lengthOf(results.filter(Result.isSuccess), 1);
    const queued = [
      ...(yield* f.outbox.listByCommandId(f.answer.commandId)),
      ...(yield* f.outbox.listByCommandId(pmAnswer.commandId)),
    ];
    assert.lengthOf(queued, 1);
    assert.equal((yield* f.snapshot)?.status, "resolved");
  }).pipe(Effect.provide(layer())),
);

it.effect("rejects a Desk rotation between planning and commit", () =>
  Effect.gen(function* () {
    const planning = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let reads = 0;
    yield* Effect.gen(function* () {
      const f = yield* seed();
      const response = yield* f
        .dispatch({ ...f.answer, deskBinding: f.binding })
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(planning);
      yield* f.sql`UPDATE g3_desk_generation_fence SET environment_id = ${EnvironmentId.make("env")},
        project_id = ${deskProjectId}, desk_generation = 1, active_thread_id = ${replacementId}, last_idempotency_key = 'first' WHERE id = 1`;
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(response);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result))
        assert.include(userFacingDispatchErrorMessage(result.failure), "Desk is no longer active");
      assert.equal((yield* f.snapshot)?.status, "pending");
      assert.deepEqual(yield* f.outbox.listByCommandId(f.answer.commandId), []);
    }).pipe(
      Effect.provide(
        layer(true, (store) => ({
          ...store,
          getRuntimeResponseContext: (...args) =>
            Effect.suspend(() =>
              ++reads === 2
                ? Deferred.succeed(planning, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(store.getRuntimeResponseContext(...args)),
                  )
                : store.getRuntimeResponseContext(...args),
            ),
        })),
      ),
    );
  }),
);

it.effect.each(["thread.stop", "thread.archive"] as const)(
  "refuses a stale submit after %s wins",
  (type) =>
    Effect.gen(function* () {
      const f = yield* seed({ running: type === "thread.stop" });
      yield* f.graph.dispatch({ type, threadId: pmId, commandId: CommandId.make(type) });
      if (type === "thread.stop") assert.equal((yield* f.snapshot)?.status, "pending");
      yield* f.refuse(
        f.dispatch({ ...f.answer, deskBinding: f.binding }),
        type === "thread.stop" ? "was stopped" : "no longer an active project lead",
      );
    }).pipe(Effect.provide(layer())),
);

it.effect("ignores injected Desk evidence on batch settle", () =>
  Effect.gen(function* () {
    const f = yield* seed({ capability: { type: "message" } });
    const settle = yield* decodeCommand({
      type: "thread.settle",
      threadId: pmId,
      commandId: CommandId.make("settle"),
      deskBinding: f.binding,
      viaDesk: f.binding,
    });
    assert.notProperty(settle, "deskBinding");
    assert.notProperty(settle, "viaDesk");
    yield* f.graph.dispatch(settle);
    assert.equal((yield* f.snapshot)?.status, "resolved");
    assert.isUndefined((yield* f.snapshot)?.answerProvenance?.viaDesk);
    yield* f.refuse(f.dispatch({ ...f.answer, deskBinding: f.binding }), "no longer pending");
  }).pipe(Effect.provide(layer())),
);

it.effect("refuses a Desk submission ID already used on the same PM thread", () =>
  Effect.gen(function* () {
    const f = yield* seed();
    const commandId = CommandId.make("existing-receipt");
    yield* f.graph.dispatch({
      type: "thread.metadata.update",
      threadId: pmId,
      commandId,
      title: "New project lead title",
    });
    yield* f.refuse(
      f.dispatch({ ...f.answer, commandId, deskBinding: f.binding }),
      "submission ID has already been used",
      commandId,
    );
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  { name: "cancel decision", decision: "cancel" as const, omitAnswer: false },
  { name: "missing answers", decision: undefined, omitAnswer: true },
])("refuses a Desk runtime response with $name", ({ decision, omitAnswer }) =>
  Effect.gen(function* () {
    const f = yield* seed();
    const { answers, ...base } = f.answer;
    yield* f.refuse(
      f.dispatch({
        ...base,
        deskBinding: f.binding,
        ...(omitAnswer ? {} : { answers }),
        ...(decision === undefined ? {} : { decision }),
      }),
      "Open the PM thread",
    );
  }).pipe(Effect.provide(layer())),
);

const pairedFrom = (issuer: AuthenticatedSession, issuedOverDirectTransport = true) => ({
  ...directSession,
  provenance: pairedClientProvenance(issuer, { issuedOverDirectTransport }),
});
const relayPaired = pairedFrom(directSession, false);
const pairOrigin = (authKind: "cliPairing" | "connectDevice" | "agentToken" | "mcpClient") =>
  pairedFrom({
    ...directSession,
    provenance: {
      authKind,
      agentOriginated: authKind === "agentToken" || authKind === "mcpClient",
    },
  });

it.effect.each([
  { name: "direct owner pairing", device: pairedFrom(directSession), allowed: true },
  { name: "relay pairing, first hop", device: relayPaired, allowed: false },
  { name: "relay pairing, second hop", device: pairedFrom(relayPaired), allowed: false },
  { name: "CLI pairing", device: pairOrigin("cliPairing"), allowed: false },
  { name: "Connect pairing", device: pairOrigin("connectDevice"), allowed: false },
  { name: "agent pairing", device: pairOrigin("agentToken"), allowed: false },
  { name: "linked machine pairing", device: pairOrigin("mcpClient"), allowed: false },
  {
    name: "legacy owner without verified ancestry",
    device: {
      ...directSession,
      provenance: { authKind: "ownerUi", agentOriginated: false },
    } as const,
    allowed: false,
  },
] as const)("requires verified ancestry for $name", ({ device, allowed }) =>
  Effect.gen(function* () {
    const f = yield* seed();
    const { canAnswer } = yield* readDeskPmCards(fallback, device);
    const command = { ...f.answer, deskBinding: f.binding };
    const response = yield* Effect.result(
      f.dispatch(command, device, { ...responder, ...device.provenance }),
    );
    assert.deepEqual(
      { canAnswer, accepted: Result.isSuccess(response) },
      { canAnswer: allowed, accepted: allowed },
    );
    if (Result.isFailure(response)) {
      assert.include(userFacingDispatchErrorMessage(response.failure), "session cannot answer");
      assert.equal((yield* f.snapshot)?.status, "pending");
      assert.deepEqual(yield* f.outbox.listByCommandId(command.commandId), []);
    }
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  { showing: false, answering: false },
  { showing: false, answering: true },
  { showing: true, answering: false },
  { showing: true, answering: true },
])("Desk display $showing and answering $answering", ({ showing, answering }) =>
  Effect.gen(function* () {
    const f = yield* seed();
    const config = yield* readDeskPmCards(
      {
        ...fallback,
        deskPmQuestionCardsEnabled: showing,
        deskPmQuestionAnsweringEnabled: answering,
      },
      directSession,
    );
    const command = { ...f.answer, deskBinding: f.binding };
    const allowed = showing && answering;
    if (allowed) yield* f.dispatch(command);
    else yield* f.refuse(f.dispatch(command), "disabled");
    assert.deepInclude(config, {
      enabled: showing,
      answeringEnabled: answering,
      canAnswer: allowed,
      deskThreadId: showing ? deskThreadId : null,
      eligiblePmThreadIds: showing ? [pmId] : [],
    });
  }).pipe(Effect.provide(layer(showing, undefined, answering))),
);

it.effect("refuses when answering is turned off after Desk answer planning starts", () =>
  Effect.gen(function* () {
    const planning = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const settings = yield* Deferred.make<ServerSettingsService["Service"]>();
    const original = ServerSettings.layerTest;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi
          .spyOn(ServerSettings, "layerTest")
          .mockImplementation((...args) =>
            original(...args).pipe(
              Layer.tap((context) =>
                Deferred.succeed(settings, Context.get(context, ServerSettingsService)),
              ),
            ),
          ),
      ),
      (mock) =>
        Effect.sync(() => {
          mock.mockRestore();
        }),
    );
    let reads = 0;
    yield* Effect.gen(function* () {
      const f = yield* seed();
      const service = yield* Deferred.await(settings);
      const response = yield* f
        .dispatch({ ...f.answer, deskBinding: f.binding })
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(planning);
      const patch = { deskPmQuestionAnsweringEnabled: false, deskPmQuestionCardsEnabled: true };
      yield* service.updateSettings(patch);
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(response);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result))
        assert.include(userFacingDispatchErrorMessage(result.failure), "disabled");
      assert.equal((yield* f.snapshot)?.status, "pending");
      assert.deepEqual(yield* f.outbox.listByCommandId(f.answer.commandId), []);
    }).pipe(
      Effect.provide(
        layer(true, (store) => ({
          ...store,
          getRuntimeResponseContext: (...args) =>
            Effect.suspend(() =>
              ++reads === 2
                ? Deferred.succeed(planning, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(store.getRuntimeResponseContext(...args)),
                  )
                : store.getRuntimeResponseContext(...args),
            ),
        })),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("refuses retry after a Desk answer committed and its reply was lost", () =>
  Effect.gen(function* () {
    const f = yield* seed();
    const command = { ...f.answer, deskBinding: f.binding };
    yield* f.dispatch(command);
    yield* f.refuse(f.dispatch(command), "This question is no longer pending.");
  }).pipe(Effect.provide(layer())),
);

const deskRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.serverGetConfig | typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
    > => tag !== WS_METHODS.serverGetConfig && tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  ),
);
const wsEnvironmentId = EnvironmentId.make("desk-ws-fixture");
const socketRequest = (socket: WebSocket, tag: string, payload: unknown) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve, reject) => {
        socket.once("message", (data) => resolve(data.toString()));
        socket.once("error", reject);
        socket.send(JSON.stringify({ _tag: "Request", id: tag, tag, headers: [], payload }));
      }),
  );

const deskSocket = Effect.fn("DeskPmCards.test.socket")(function* (
  headers: Record<string, string>,
  sql: SqlClient.SqlClient,
) {
  const graph = yield* Orchestrator.OrchestratorV2;
  const services = Layer.mergeAll(
    layerUnusedRpcServices,
    ServerSettingsService.layerTest(fallback),
    Layer.succeed(SqlClient.SqlClient, sql),
    unusedService(ServerRuntimeStartup.ServerRuntimeStartup, {
      awaitCommandReady: Effect.void,
      enqueueCommand: (effect) => effect,
    }),
    Layer.succeed(Orchestrator.OrchestratorV2, graph),
    unusedService(ThreadManagement.ThreadManagementService, { dispatch: graph.dispatch }),
    unusedService(EnvironmentAuth.EnvironmentAuth, {
      resolveDirectOwnerTransport: (request) =>
        Effect.succeed(EnvironmentAuth.directOwnerTransport(request)),
      resolveAuthenticatedInputTransport: (request) =>
        Effect.succeed(EnvironmentAuth.authenticatedInputTransport(request)),
      authenticateWebSocketUpgrade: () =>
        Effect.succeed({
          ...directSession,
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        }),
      canAttestInput: () => Effect.succeed(false),
      getDescriptor: () =>
        Effect.succeed({
          policy: "loopback-browser",
          bootstrapMethods: [],
          sessionMethods: [],
          sessionCookieName: "fixture",
        }),
    }),
    unusedService(SessionStore.SessionStore, {
      markConnected: () => Effect.void,
      markDisconnected: () => Effect.void,
      awaitInvalidation: () => Effect.never,
    }),
    unusedService(AnalyticsService.AnalyticsService, {
      watchOwners: () => Effect.void,
      status: Effect.succeed({ effectiveTier: "minimal", configuredTier: "minimal" }),
    }),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(wsEnvironmentId),
      getDescriptor: Effect.succeed({
        environmentId: wsEnvironmentId,
        label: "Fixture",
        platform: { os: "linux", arch: "x64" } as const,
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    unusedService(ProviderRegistry.ProviderRegistry, { getProviders: Effect.succeed([]) }),
    unusedService(ExternalLauncher.ExternalLauncher, {
      resolveAvailableEditors: () => Effect.succeed([]),
      resolveFileManagerRevealKind: () => Effect.undefined,
    }),
    unusedService(RemoteOpenTargets.RemoteOpenTargets, {
      resolveTargets: () => Effect.succeed([]),
    }),
    unusedService(DirectEndpoints.DirectEndpoints, { resolve: () => Effect.succeed([]) }),
    unusedService(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeedNone,
      namedProjectsRoot: "/fixture",
    }),
  );
  const route = Ws.makeWsRoute((connection) =>
    RpcServer.make(deskRpcs, Ws.WS_RPC_SERVER_OPTIONS).pipe(
      Effect.provide(
        Layer.mergeAll(
          connection.middleware,
          Ws.layerOrchestrationDispatchWsRpc({
            currentSession: connection.session,
            clientAnalyticsProps: connection.clientAnalyticsProps,
            directOwnerTransport: connection.directOwnerTransport,
          }),
          Ws.layerServerConfigWsRpc({
            currentSession: connection.session,
            settingsClient: connection.settingsClient,
            directOwnerTransport: connection.directOwnerTransport,
          }),
        ),
      ),
    ),
  );
  const context = yield* Layer.build(
    HttpRouter.serve(route, { disableListenLog: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
      ),
      Layer.provide(services),
      Layer.provide(Layer.fresh(layerRpcTestBase)),
    ),
  );
  const server = Context.get(context, HttpServer.HttpServer);
  const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
  const socket = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new WebSocket(
          `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
          { headers: { "user-agent": "Mozilla/5.0 Chrome/132.0", ...headers } },
        ),
    ),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
        socket.once("unexpected-response", (_req, response) =>
          reject(new Error(`Unexpected WebSocket status ${response.statusCode}`)),
        );
      }),
  );
  return socket;
});

it.live.each([
  { name: "direct", headers: {}, allowed: true },
  { name: "relay header", headers: { "x-t3-relay-route": "fixture" }, allowed: false },
  { name: "Cloudflare header", headers: { "cf-ray": "fixture" }, allowed: false },
  { name: "x-forwarded-for", headers: { "x-forwarded-for": "127.0.0.1" }, allowed: false },
  { name: "forwarded", headers: { forwarded: "for=127.0.0.1" }, allowed: false },
  { name: "via", headers: { via: "1.1 fixture" }, allowed: false },
] as const)(
  "applies $name transport to config and Desk dispatch on a real WebSocket",
  ({ headers, allowed }) =>
    Effect.gen(function* () {
      const f = yield* seed();
      const socket = yield* deskSocket(headers, f.sql);
      const config = yield* socketRequest(socket, WS_METHODS.serverGetConfig, {});
      const result = yield* socketRequest(socket, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        ...f.answer,
        deskBinding: { ...f.binding, expiresAt: DateTime.formatIso(f.binding.expiresAt) },
      });
      assert.include(config, `"canAnswer":${allowed}`, config);
      assert.include(
        result,
        allowed ? '"sequence":' : "This session cannot answer PM questions from Desk",
      );
      assert.equal((yield* f.snapshot)?.status, allowed ? "resolved" : "pending");
      assert.lengthOf(yield* f.outbox.listByCommandId(f.answer.commandId), allowed ? 1 : 0);
      assert.include(config, '"answeringEnabled":true');
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.live("loads config with Desk unavailable when the SQL client fails", () =>
  Effect.gen(function* () {
    const f = yield* seed();
    yield* f.sql`DROP TABLE g3_desk_generation_fence`;
    const socket = yield* deskSocket({}, f.sql);
    const config = yield* socketRequest(socket, WS_METHODS.serverGetConfig, {});
    assert.include(config, '"environment":', config);
    assert.include(config, '"deskThreadId":null');
    assert.include(config, '"eligiblePmThreadIds":[]');
    assert.include(config, '"canAnswer":false');
  }).pipe(Effect.scoped, Effect.provide(layer())),
);
