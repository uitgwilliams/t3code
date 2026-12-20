import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket dispatch fixture.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  type DeskReservation,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { RpcMessage, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  layerRpcTestBase,
  layerUnusedRpcServices,
  unusedService,
} from "../testkit/WsRpcServices.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import { RoleRoutingService } from "./roleRouting/RoleRoutingService.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as DeskFence from "./desk/DeskFence.ts";
import { canonicalDeskJson, deskSha256 } from "./desk/DeskJson.ts";
import * as DeskProviderEvidence from "./desk/DeskProviderEvidence.ts";
import * as DeskRelay from "./desk/DeskRelay.ts";
import * as DeskReservationAuthority from "./desk/DeskReservationAuthority.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as Ws from "./ws.ts";
import { layerWsRpc, WS_RPC_SERVER_OPTIONS } from "./ws.ts";

const ownerUiProvenance = {
  authKind: "ownerUi",
  agentOriginated: false,
  rootAuthKind: "ownerUi",
  ownerAncestryVerified: true,
} as const;

const dispatchTag = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
const dispatchRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof dispatchTag> =>
      tag !== dispatchTag,
  ),
);

it.effect.each([true, false])(
  "gates repository workflow reads on orchestration read access (%s)",
  (allowed) =>
    Effect.gen(function* () {
      const scopes = allowed ? [AuthOrchestrationReadScope] : [AuthOrchestrationOperateScope];
      const reads: unknown[] = [];
      const replies = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
      const services = Layer.mergeAll(
        layerUnusedRpcServices,
        Layer.mock(PullRequestService.PullRequestService)({
          pollsChecks: () => false,
          repoWorkflowRuns: (input) =>
            Effect.sync(() => {
              reads.push(input);
              return { runs: [], observedAt: 1_000 };
            }),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" ? Queue.offer(replies, response.exit) : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("repo-workflows-test"),
              subject: "repo-workflows-test",
              method: "browser-session-cookie",
              scopes,
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );
      const payload = { host: "github.com", repository: "acme/web" };
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("repo-workflows"),
        tag: WS_METHODS.pullRequestsRepoWorkflowRuns,
        payload,
        headers: Headers.empty,
      });
      const reply = yield* Queue.take(replies);
      assert.deepEqual(reads, allowed ? [payload] : []);
      if (allowed) assert.deepEqual(reply, Exit.succeed({ runs: [], observedAt: 1_000 }));
      else assert.isTrue(Exit.isFailure(reply));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(Layer.fresh(layerRpcTestBase), unusedService(RoleRoutingService))),
    ),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "", armed: false },
  { subject: "one-time-token", extensions: "permessage-deflate", armed: true },
])(
  "dispatches raw requests and refuses unexpected desk fields only when armed (armed=$armed)",
  ({ subject, extensions, armed }) =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("synthetic-environment");
      const projectId = ProjectId.make("synthetic-project");
      const policy = () => null;
      const desk = yield* Layer.build(
        DeskRelay.layer({ environmentId, policy }).pipe(
          Layer.provideMerge(
            DeskReservationAuthority.layer({
              environmentId,
              serverInstanceId: "synthetic",
              policy,
            }),
          ),
          Layer.provideMerge(DeskFence.layer(environmentId)),
          Layer.provideMerge(DeskProviderEvidence.layer(environmentId, "synthetic")),
          Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: armed
                  ? { T3CODE_DESK_INTAKE: "1", T3CODE_DESK_INTAKE_PROJECT_ID: projectId }
                  : {},
              }),
            ),
          ),
        ),
      );
      const sql = Context.get(desk, SqlClient.SqlClient);
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
        VALUES ('synthetic-root', ${projectId}, 'synthetic', 'instance', 'full-access', 'default',
          '{"lineage":{"parentThreadId":null}}', 'now', 'now')
      `;
      yield* sql`
        UPDATE g3_desk_generation_fence SET environment_id = ${environmentId},
          project_id = ${projectId}, active_thread_id = 'synthetic-root', desk_generation = 1,
          last_idempotency_key = 'synthetic' WHERE id = 1
      `;
      const successful = { sequence: 1, storedEvents: [], replayed: true } as const;
      const dispatch = (command: { readonly type: string }) => {
        assert.equal(command.type, "thread.stop");
        assert.notProperty(command, "syntheticUnknownKey");
        return Effect.succeed(successful);
      };
      const services = Layer.mergeAll(
        layerUnusedRpcServices,
        Layer.succeed(DeskRelay.DeskRelay, Context.get(desk, DeskRelay.DeskRelay)),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          awaitCommandReady: Effect.void,
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({ dispatch }),
        Layer.mock(ThreadManagement.ThreadManagementService)({ dispatch }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          resolveDirectOwnerTransport: (request) =>
            Effect.succeed(EnvironmentAuth.directOwnerTransport(request)),
          resolveAuthenticatedInputTransport: (request) =>
            Effect.succeed(EnvironmentAuth.authenticatedInputTransport(request)),
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("compression-test"),
              subject,
              method: "bearer-access-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: ownerUiProvenance,
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "compression-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(AnalyticsService.AnalyticsService)({ recordOwners: () => Effect.void }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      );
      const route = Ws.makeWsRoute((connection) =>
        RpcServer.make(dispatchRpcs, WS_RPC_SERVER_OPTIONS).pipe(
          Effect.provide(
            Layer.merge(
              connection.middleware,
              Ws.layerOrchestrationDispatchWsRpc({
                currentSession: connection.session,
                clientAnalyticsProps: connection.clientAnalyticsProps,
                directOwnerTransport: connection.directOwnerTransport,
              }),
            ),
          ),
        ),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(route, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate: true },
            }),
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
              {
                origin: "t3code://app",
              },
            ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
            socket.once("unexpected-response", (_req, res) =>
              reject(new Error(`Unexpected WS response: ${res.statusCode}`)),
            );
          }),
      );
      assert.equal(socket.extensions, extensions);
      for (const extra of [false, true]) {
        const response = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              socket.once("message", (data) => resolve(data.toString()));
              socket.once("error", reject);
              socket.send(
                JSON.stringify({
                  _tag: "Request",
                  id: extra ? "2" : "1",
                  tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
                  headers: [],
                  payload: {
                    type: "thread.stop",
                    threadId: "synthetic-root",
                    commandId: extra ? "synthetic-extra" : "synthetic-clean",
                    shownDeskGeneration: 1,
                    ...(extra ? { syntheticUnknownKey: "syntheticUnknownValue" } : {}),
                  },
                }),
              );
            }),
        );
        assert.notInclude(response, "syntheticUnknownKey");
        assert.notInclude(response, "syntheticUnknownValue");
        if (armed && extra) assert.include(response, "desk_intake_refused");
        else assert.include(response, '"sequence":1');
      }
    }).pipe(Effect.scoped),
);

it.effect.each(["agent", "inactive"] as const)(
  "keeps WebSocket messages user-attributed for an $0 session",
  (kind) =>
    Effect.gen(function* () {
      const scopes = [AuthOrchestrationOperateScope];
      const client = yield* RpcTest.makeClient(dispatchRpcs).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-agent-session"),
              subject: "ws-agent-session",
              method: "bearer-access-token",
              scopes,
              provenance:
                kind === "agent"
                  ? { authKind: "agentToken", agentOriginated: true }
                  : ownerUiProvenance,
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
            undefined,
            "direct_local",
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                layerUnusedRpcServices,
                Layer.mock(ServerEnvironment.ServerEnvironment)({
                  getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-test")),
                }),
                Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                  canAttestInput: () => Effect.succeed(false),
                }),
                Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
                  enqueueCommand: (effect) => effect,
                }),
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  dispatch: (command) =>
                    Effect.gen(function* () {
                      assert.include(
                        ["message.dispatch", "thread.user-input.dismiss"],
                        command.type,
                      );
                      if (command.type === "message.dispatch")
                        assert.equal(command.createdBy, "user");
                      assert.isUndefined(yield* Orchestrator.DirectOwnerMessageContext);
                      assert.deepEqual(yield* Orchestrator.AuthenticatedInput, {
                        status: "unverified",
                        reason: kind === "agent" ? "agent-origin" : "session-inactive",
                        transportClass: "direct_local",
                      });
                      return { sequence: 1, storedEvents: [], replayed: true as const };
                    }),
                }),
              ),
            ),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );
      yield* client[dispatchTag]({
        type: "message.dispatch",
        commandId: CommandId.make("ws-agent-dispatch"),
        threadId: ThreadId.make("ws-agent-thread"),
        messageId: MessageId.make("ws-agent-message"),
        text: "Check attribution",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* client[dispatchTag]({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("ws-agent-dismiss"),
        threadId: ThreadId.make("ws-agent-thread"),
        requestId: "request:ws-agent" as never,
      });
    }).pipe(
      Effect.provide(Layer.merge(Layer.fresh(layerRpcTestBase), unusedService(RoleRoutingService))),
      Effect.scoped,
    ),
);

const deskRelayRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      | typeof WS_METHODS.deskRelayList
      | typeof WS_METHODS.deskRelayAckDisplayed
      | typeof WS_METHODS.deskRelayAnswer
      | typeof WS_METHODS.deskRelaySubscribe
    > =>
      tag !== WS_METHODS.deskRelayList &&
      tag !== WS_METHODS.deskRelayAckDisplayed &&
      tag !== WS_METHODS.deskRelayAnswer &&
      tag !== WS_METHODS.deskRelaySubscribe,
  ),
);

it.effect(
  "deskRelay RPCs authorize scopes, enforce human-only ack/answer, and stream desk-relay.updated",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("ws-desk-env");
      const deskProjectId = ProjectId.make("ws-desk-proj");
      const deskThreadId = ThreadId.make("ws-desk-thread");
      const pmProjectId = ProjectId.make("ws-pm-proj");
      const pmThreadId = ThreadId.make("ws-pm-thread");
      const ownerGeneration = "c".repeat(32);
      const policy = () => ({ allows: () => true, ownerGeneration: () => ownerGeneration });
      const deskServices = DeskRelay.layer({ environmentId, policy }).pipe(
        Layer.provideMerge(
          DeskReservationAuthority.layer({ environmentId, serverInstanceId: "ws-boot", policy }),
        ),
        Layer.provideMerge(DeskFence.layer(environmentId)),
        Layer.provideMerge(DeskProviderEvidence.layer(environmentId, "ws-boot")),
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      );
      const serverBrowser = yield* ServerBrowser.ServerBrowser;

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const authority = yield* DeskReservationAuthority.DeskReservationAuthority;
        const relay = yield* DeskRelay.DeskRelay;

        yield* sql`
          UPDATE g3_desk_generation_fence
          SET environment_id = ${environmentId}, project_id = ${deskProjectId},
              active_thread_id = ${deskThreadId}, desk_generation = 1,
              last_idempotency_key = 'ws-bootstrap', updated_at = '1970-01-01T00:00:00.000Z'
          WHERE id = 1
        `;
        for (const [proj, thread] of [
          [deskProjectId, deskThreadId],
          [pmProjectId, pmThreadId],
        ] as const) {
          yield* sql`
            INSERT INTO projection_projects
              (project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id)
            VALUES (${proj}, ${proj}, ${`/ws/${proj}`}, '[]', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', ${thread})
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
            VALUES (${thread}, ${proj}, ${thread}, 'instance', 'full-access', 'default', '{"lineage":{"parentThreadId":null}}', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z')
          `;
        }

        const reservation: Extract<DeskReservation, { cardKind: "relayed_question" }> = {
          schema: 1,
          handoffKey: "ws-relay-1",
          environmentId,
          projectId: pmProjectId,
          pmThreadId,
          ownerGeneration,
          deskThreadId,
          deskGeneration: 1,
          expiresAt: "1970-01-01T00:05:00.000Z",
          itemId: "ws-item-1",
          originId: "ws-origin-1",
          originRevision: 1,
          cardKind: "relayed_question",
          question: "Approve WS rollout?",
          allowedOptionIds: ["approve", "hold"],
          options: [
            { id: "approve", label: "Approve" },
            { id: "hold", label: "Hold" },
          ],
        };
        const grant = yield* authority.issue({
          operation: "create",
          reservationId: reservation.handoffKey,
          invocationId: "ws-inv-1",
          callerThreadId: pmThreadId,
          callerRole: "pm",
          envelopeSha256: deskSha256(canonicalDeskJson(reservation)),
          reservation,
        });
        yield* relay.create({
          handoffKey: reservation.handoffKey,
          invocationId: "ws-inv-1",
          credential: grant.credential,
          expectedCardKind: "relayed_question",
          caller: { kind: "thread", role: "pm", threadId: pmThreadId, projectId: pmProjectId },
        });
        yield* relay.attach({ handoffKey: reservation.handoffKey });

        const baseServices = Layer.mergeAll(
          layerUnusedRpcServices,
          Layer.succeed(DeskRelay.DeskRelay, relay),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        );

        const makeClient = (session: EnvironmentAuth.AuthenticatedSession) =>
          RpcTest.makeClient(deskRelayRpcs).pipe(
            Effect.provide(
              layerWsRpc(session, {}, serverBrowser, () => Effect.void, {
                secretReferences: true,
              }).pipe(
                Layer.provide(baseServices),
                Layer.merge(RpcAuthorization.layer(session.scopes)),
              ),
            ),
          );

        const humanClient = yield* makeClient({
          sessionId: AuthSessionId.make("ws-human-1"),
          subject: "desktop-bootstrap",
          method: "browser-session-cookie",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          provenance: { authKind: "ownerUi", agentOriginated: false },
        });
        const agentClient = yield* makeClient({
          sessionId: AuthSessionId.make("ws-agent-1"),
          subject: "cli-issued-session",
          method: "bearer-access-token",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          provenance: { authKind: "agentToken", agentOriginated: true },
        });
        const readOnlyClient = yield* makeClient({
          sessionId: AuthSessionId.make("ws-readonly-1"),
          subject: "desktop-bootstrap",
          method: "browser-session-cookie",
          scopes: [AuthOrchestrationReadScope],
          provenance: { authKind: "ownerUi", agentOriginated: false },
        });

        // Read-only client can list, but is blocked by RpcAuthorization on ackDisplayed & answer.
        const listed = yield* readOnlyClient[WS_METHODS.deskRelayList]({ deskThreadId });
        assert.deepEqual(
          listed.relays.map((entry) => entry.handoffKey),
          ["ws-relay-1"],
        );
        const readOnlyAnswerErr = yield* Effect.flip(
          readOnlyClient[WS_METHODS.deskRelayAnswer]({
            handoffKey: "ws-relay-1",
            commandId: CommandId.make("ws-cmd-ro"),
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: { kind: "relayed_question", optionId: "approve" },
          }),
        );
        assert.strictEqual(readOnlyAnswerErr._tag, "EnvironmentAuthorizationError");

        // Agent token with operate scope is rejected by the human-only guard with DeskRelayRpcError.
        const agentAckErr = yield* Effect.flip(
          agentClient[WS_METHODS.deskRelayAckDisplayed]({
            handoffKey: "ws-relay-1",
            deskThreadId,
            deskSurfaceGeneration: 1,
          }),
        );
        assert.strictEqual(agentAckErr._tag, "DeskRelayRpcError");
        if (agentAckErr._tag === "DeskRelayRpcError") {
          assert.strictEqual(agentAckErr.code, "human_caller_required");
        }

        const agentAnswerErr = yield* Effect.flip(
          agentClient[WS_METHODS.deskRelayAnswer]({
            handoffKey: "ws-relay-1",
            commandId: CommandId.make("ws-cmd-agent"),
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: { kind: "relayed_question", optionId: "approve" },
          }),
        );
        assert.strictEqual(agentAnswerErr._tag, "DeskRelayRpcError");
        if (agentAnswerErr._tag === "DeskRelayRpcError") {
          assert.strictEqual(agentAnswerErr.code, "human_caller_required");
        }

        // Verified human subscribes with replayCurrent, acks display, and answers over WS RPC.
        const streamQueue = yield* humanClient[WS_METHODS.deskRelaySubscribe]({
          deskThreadId,
          replayCurrent: true,
        }).pipe(Stream.toQueue({ capacity: "unbounded" }));
        const firstEvent = yield* Queue.take(streamQueue);
        assert.strictEqual(firstEvent.type, "desk-relay.updated");
        assert.strictEqual(firstEvent.relay.state, "attached_to_desk");
        assert.isNull(firstEvent.relay.clientAckedAt);

        const acked = yield* humanClient[WS_METHODS.deskRelayAckDisplayed]({
          handoffKey: "ws-relay-1",
          deskThreadId,
          deskSurfaceGeneration: 1,
        });
        assert.isFalse(acked.alreadyAcked);
        assert.isNotNull(acked.relay.clientAckedAt);
        const secondEvent = yield* Queue.take(streamQueue);
        assert.strictEqual(secondEvent.type, "desk-relay.updated");
        assert.strictEqual(secondEvent.relay.state, "attached_to_desk");
        assert.isNotNull(secondEvent.relay.clientAckedAt);

        const answered = yield* humanClient[WS_METHODS.deskRelayAnswer]({
          handoffKey: "ws-relay-1",
          commandId: CommandId.make("ws-cmd-human"),
          deskThreadId,
          deskGeneration: 1,
          originRevision: 1,
          answer: { kind: "relayed_question", optionId: "approve" },
        });
        assert.isFalse(answered.replayed);
        assert.strictEqual(answered.relay.state, "answer_committed");
        const thirdEvent = yield* Queue.take(streamQueue);
        assert.strictEqual(thirdEvent.type, "desk-relay.updated");
        assert.strictEqual(thirdEvent.relay.state, "answer_committed");
        assert.isNotNull(thirdEvent.relay.clientAckedAt);
      }).pipe(Effect.provide(deskServices));
    }).pipe(
      Effect.provide(Layer.merge(Layer.fresh(layerRpcTestBase), unusedService(RoleRoutingService))),
      Effect.scoped,
    ),
);

it.effect("shares one OperationsRefreshHub across two WebSocket connections", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("ws-ops-shared-env");
    const eventQueue = yield* Queue.unbounded<unknown>();
    let eventSubscriptions = 0;
    let activeEventSubscriptions = 0;
    const closed = yield* Deferred.make<void>();
    const db = yield* Layer.build(SqlitePersistence.layerMemory);
    const sql = Context.get(db, SqlClient.SqlClient);
    yield* sql`DROP TABLE projection_projects`;
    yield* sql`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY, title TEXT NOT NULL, lead_thread_id TEXT,
        deleted_at TEXT, archived_at TEXT, scripts_json TEXT
      )
    `;
    yield* sql`INSERT INTO projection_projects VALUES ('proj-ws', 'WS Project', NULL, NULL, NULL, NULL)`;

    const services = Layer.mergeAll(
      layerUnusedRpcServices,
      unusedService(RoleRoutingService),
      unusedService(VcsProcess.VcsProcess),
      Layer.succeed(SqlClient.SqlClient, sql),
      Layer.mock(ServerBrowser.ServerBrowser)({
        profileReporter: Effect.succeed(() => Effect.void),
      }),
      Layer.mock(DeskRelay.DeskRelay)({}),
      Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
        latestAgentSequence: () => Effect.succeed(0),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEventsFrom: (() =>
          Stream.unwrap(
            Effect.sync(() => {
              eventSubscriptions++;
              activeEventSubscriptions++;
              return Stream.fromQueue(eventQueue).pipe(
                Stream.ensuring(
                  Effect.sync(() => {
                    activeEventSubscriptions--;
                  }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
                ),
              );
            }),
          )) as Orchestrator.OrchestratorV2["Service"]["streamDomainEventsFrom"],
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        resolveDirectOwnerTransport: (request) =>
          Effect.succeed(EnvironmentAuth.directOwnerTransport(request)),
        resolveAuthenticatedInputTransport: (request) =>
          Effect.succeed(EnvironmentAuth.authenticatedInputTransport(request)),
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("ws-ops-session"),
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            scopes: [AuthOrchestrationReadScope],
            provenance: ownerUiProvenance,
          }),
      }),
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "ws-ops-test",
        legacyCookieName: undefined,
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
      Layer.mock(AnalyticsService.AnalyticsService)({
        record: () => Effect.succeed(true),
        recordOwners: () => Effect.void,
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    );

    const context = yield* Layer.build(
      HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
          }),
        ),
        Layer.provide(services),
        Layer.provide(Layer.fresh(layerRpcTestBase)),
      ),
    );
    const server = Context.get(context, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const openSocket = Effect.gen(function* () {
      const frames = yield* Queue.unbounded<unknown>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
              { origin: "t3code://app" },
            ),
        ),
        (ws) => Effect.sync(() => ws.terminate()),
      );
      socket.on("message", (data) => {
        Queue.offerUnsafe(frames, JSON.parse(data.toString()));
      });
      socket.on("close", (code, reason) => {
        Queue.offerUnsafe(frames, { _tag: "Closed", code, reason: reason.toString() });
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
            socket.once("unexpected-response", (_req, res) =>
              reject(new Error(`Unexpected WS response: ${res.statusCode}`)),
            );
          }),
      );
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: WS_METHODS.operationsSubscribe,
          headers: [],
          payload: { updates: true },
        }),
      );
      const nextChunk = Effect.gen(function* () {
        const msg = (yield* Queue.take(frames)) as {
          readonly _tag: string;
          readonly values?: Array<{ readonly _tag: string; readonly revision: number }>;
        };
        assert.strictEqual(msg._tag, "Chunk", JSON.stringify(msg));
        socket.send(JSON.stringify({ _tag: "Ack", requestId: "1" }));
        return msg.values![0]!;
      });
      return { socket, nextChunk };
    });

    const first = yield* openSocket;
    const hello1 = yield* first.nextChunk;
    assert.strictEqual(hello1._tag, "hello");

    const second = yield* openSocket;
    const hello2 = yield* second.nextChunk;
    assert.strictEqual(hello2._tag, "hello");
    assert.strictEqual(hello2.revision, hello1.revision);
    assert.strictEqual(eventSubscriptions, 1);
    assert.strictEqual(activeEventSubscriptions, 1);

    // One event notifies both sockets with the same new revision.
    yield* Queue.offer(eventQueue, { type: "thread.created", payload: {} });
    yield* TestClock.adjust("2 seconds");
    const up1 = yield* first.nextChunk;
    const up2 = yield* second.nextChunk;
    assert.deepEqual(up1, up2);
    assert.strictEqual(up1._tag, "update");
    assert.isAbove(up1.revision, hello1.revision);

    // Closing socket 1 keeps watching for socket 2; closing socket 2 stops watching immediately.
    first.socket.terminate();
    yield* Queue.offer(eventQueue, { type: "run.updated", payload: {} });
    yield* TestClock.adjust("2 seconds");
    const up2After = yield* second.nextChunk;
    assert.strictEqual(up2After._tag, "update");
    assert.isAbove(up2After.revision, up1.revision);
    assert.strictEqual(activeEventSubscriptions, 1);

    second.socket.terminate();
    yield* Deferred.await(closed);
    assert.strictEqual(activeEventSubscriptions, 0);
  }).pipe(Effect.scoped),
);
