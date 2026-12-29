import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket dispatch fixture.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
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
import type { DeskReservation } from "@t3tools/contracts/desk";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  layerRpcTestBase,
  layerUnusedRpcServices,
  unusedService,
} from "../testkit/WsRpcServices.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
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
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as EventStore from "./orchestration-v2/EventStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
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
        Layer.mock(AnalyticsService.AnalyticsService)({ watchOwners: () => Effect.void }),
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
      unusedService(OrchestrationEventStore.OrchestrationEventStore, {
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
        watchOwners: () => Effect.void,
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
          readonly requestId?: string;
          readonly values?: Array<{
            readonly _tag: string;
            readonly revision?: number;
            readonly attemptedAt?: string;
            readonly reason?: string;
          }>;
        };
        assert.strictEqual(msg._tag, "Chunk", JSON.stringify(msg));
        socket.send(JSON.stringify({ _tag: "Ack", requestId: msg.requestId ?? "1" }));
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
    assert.isAbove(hello2.revision!, hello1.revision!);
    assert.strictEqual(eventSubscriptions, 1);
    assert.strictEqual(activeEventSubscriptions, 1);

    // Both sockets share one OperationsFeed over WS RPC.
    for (const conn of [first, second]) {
      conn.socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "2",
          tag: WS_METHODS.operationsSubscribeFeed,
          headers: [],
          payload: {},
        }),
      );
    }
    const feed1 = yield* first.nextChunk;
    const feed2 = yield* second.nextChunk;
    assert.deepEqual(feed1, feed2);
    assert.strictEqual(feed1._tag, "failed");
    assert.strictEqual(feed1.reason, "not_available");

    // One event notifies both sockets with the same new revision.
    yield* Queue.offer(eventQueue, { type: "thread.created", payload: {} });
    yield* TestClock.adjust("2 seconds");
    const up1 = yield* first.nextChunk;
    const up2 = yield* second.nextChunk;
    assert.deepEqual(up1, up2);
    assert.strictEqual(up1._tag, "update");
    assert.isAbove(up1.revision!, hello1.revision!);

    // Closing socket 1 keeps watching for socket 2; closing socket 2 stops watching immediately.
    first.socket.terminate();
    yield* Queue.offer(eventQueue, { type: "run.updated", payload: {} });
    yield* TestClock.adjust("2 seconds");
    const up2After = yield* second.nextChunk;
    assert.strictEqual(up2After._tag, "update");
    assert.isAbove(up2After.revision!, up1.revision!);
    assert.strictEqual(activeEventSubscriptions, 1);

    second.socket.terminate();
    yield* Deferred.await(closed);
    assert.strictEqual(activeEventSubscriptions, 0);
  }).pipe(Effect.scoped),
);

// CA-1 WebSocket tests (A8, A9, A12): real Orchestrator behind Ws.layerOrchestrationDispatchWsRpc
const makeWsCardGuardEnv = () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project:ws-card-guard");
  const environmentId = EnvironmentId.make("env:ws-card-guard");
  const adapter = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  };
  const layerDatabase = Layer.fresh(SqlitePersistence.layerMemory).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "ws-card-guard" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerOrchestration = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const makeClientForSession = (session: EnvironmentAuth.AuthenticatedSession) =>
    Effect.gen(function* () {
      const orchestrationCtx = yield* Effect.context<
        Orchestrator.OrchestratorV2 | ThreadManagement.ThreadManagementService
      >();
      return yield* RpcTest.makeClient(dispatchRpcs).pipe(
        Effect.provide(
          Ws.layerOrchestrationDispatchWsRpc({
            currentSession: session,
            clientAnalyticsProps: {},
            directOwnerTransport: "direct_local",
          }).pipe(
            Layer.provideMerge(RpcAuthorization.layer(session.scopes)),
            Layer.provide(
              Layer.mergeAll(
                layerUnusedRpcServices,
                Layer.succeedContext(orchestrationCtx),
                Layer.mock(ServerEnvironment.ServerEnvironment)({
                  getEnvironmentId: Effect.succeed(environmentId),
                }),
                Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                  canAttestInput: () => Effect.succeed(true),
                }),
                Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
                  awaitCommandReady: Effect.void,
                  enqueueCommand: (effect) => effect,
                }),
                Layer.mock(AnalyticsService.AnalyticsService)({
                  record: () => Effect.succeed(false),
                }),
              ),
            ),
            Layer.provide(Layer.fresh(layerRpcTestBase)),
          ),
        ),
      );
    });
  return { instanceId, projectId, adapter, layerOrchestration, makeClientForSession };
};

it.effect(
  "A8/A12: WebSocket agent token cannot answer questions, dismiss cards, approve/decline approvals, or edit/cancel queued card answers",
  () => {
    const env = makeWsCardGuardEnv();
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:ws-a8");
      const sessionId = ProviderSessionId.make("session:ws-a8");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:ws-a8"),
        threadId,
        projectId: env.projectId,
        title: "WS Agent Guard",
        modelSelection: { instanceId: env.instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* projections.apply({
        id: EventId.make("ws-a8:session"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: env.adapter.driver,
          providerInstanceId: env.instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-5",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });

      const seedReq = (
        requestId: RuntimeRequestId,
        kind: "user_input" | "command",
        capability: "live" | "message",
      ) =>
        Effect.gen(function* () {
          const nodeId = NodeId.make(`node:${requestId}`);
          yield* projections.apply({
            id: EventId.make(`${requestId}:node`),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: nodeId,
              threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: kind === "user_input" ? "user_input_request" : "approval_request",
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
            id: EventId.make(`${requestId}:req`),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind,
              status: "pending",
              responseCapability:
                capability === "live"
                  ? { type: "live", providerSessionId: sessionId, supportsFeedback: true }
                  : { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* projections.apply({
            id: EventId.make(`${requestId}:item`),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload:
              kind === "user_input"
                ? {
                    id: TurnItemId.make(`item:${requestId}`),
                    threadId,
                    runId: null,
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
                    type: "user_input_request",
                    requestId,
                    questions: [
                      {
                        id: "q1",
                        header: "Q",
                        question: "Pick one?",
                        options: [{ label: "Yes", description: "Yes" }],
                      },
                    ],
                  }
                : {
                    id: TurnItemId.make(`item:${requestId}`),
                    threadId,
                    runId: null,
                    nodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "waiting",
                    title: "Run command",
                    startedAt: now,
                    completedAt: null,
                    updatedAt: now,
                    type: "approval_request",
                    requestId,
                    requestKind: "command",
                    prompt: "echo hi",
                  },
          });
        });

      const liveQ = RuntimeRequestId.make("req:ws-a8:live-q");
      const msgQ = RuntimeRequestId.make("req:ws-a8:msg-q");
      const approvalReq = RuntimeRequestId.make("req:ws-a8:approval");
      yield* seedReq(liveQ, "user_input", "live");
      yield* seedReq(msgQ, "user_input", "message");
      yield* seedReq(approvalReq, "command", "live");

      const agentClient = yield* env.makeClientForSession({
        sessionId: AuthSessionId.make("ws-agent-token"),
        subject: "agent-token",
        method: "bearer-access-token",
        scopes: [AuthOrchestrationOperateScope],
        provenance: { authKind: "agentToken", agentOriginated: true },
      });

      const beforeSeq = yield* events.latestApplicationSequence;
      for (const cmd of [
        {
          type: "runtime-request.respond" as const,
          commandId: CommandId.make("ws-a8:answer-live"),
          threadId,
          requestId: liveQ,
          answers: { q1: "Yes" },
        },
        {
          type: "runtime-request.respond" as const,
          commandId: CommandId.make("ws-a8:answer-msg"),
          threadId,
          requestId: msgQ,
          answers: { q1: "Yes" },
        },
        {
          type: "thread.user-input.dismiss" as const,
          commandId: CommandId.make("ws-a8:dismiss-msg"),
          threadId,
          requestId: msgQ,
        },
        {
          type: "runtime-request.respond" as const,
          commandId: CommandId.make("ws-a8:approve"),
          threadId,
          requestId: approvalReq,
          decision: "accept" as const,
        },
        {
          type: "runtime-request.respond" as const,
          commandId: CommandId.make("ws-a8:decline"),
          threadId,
          requestId: approvalReq,
          decision: "decline" as const,
        },
      ]) {
        const exit = yield* Effect.exit(agentClient[dispatchTag](cmd));
        assert.isTrue(Exit.isFailure(exit), `expected failure for ${cmd.commandId}`);
      }
      assert.equal((yield* projections.getRuntimeRequest(threadId, liveQ))?.status, "pending");
      assert.equal((yield* projections.getRuntimeRequest(threadId, msgQ))?.status, "pending");
      assert.equal(
        (yield* projections.getRuntimeRequest(threadId, approvalReq))?.status,
        "pending",
      );
      assert.equal(yield* events.latestApplicationSequence, beforeSeq);

      // A12 over WebSocket agentToken: queue a human card answer behind an active turn, then refuse agent edit/cancel
      const humanClient = yield* env.makeClientForSession({
        sessionId: AuthSessionId.make("ws-human-a12"),
        subject: "owner",
        method: "browser-session-cookie",
        scopes: [AuthOrchestrationOperateScope],
        provenance: ownerUiProvenance,
      });
      yield* humanClient[dispatchTag]({
        type: "message.dispatch",
        commandId: CommandId.make("ws-a12:busy"),
        threadId,
        messageId: MessageId.make("ws-a12:busy"),
        text: "Busy turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* humanClient[dispatchTag]({
        type: "runtime-request.respond",
        commandId: CommandId.make("ws-a12:human-answer"),
        threadId,
        requestId: msgQ,
        answers: { q1: "Yes" },
      });
      const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.find(
        (r) => r.status === "queued" && r.userMessageId === `async-answer:${msgQ}`,
      );
      assert.isDefined(queuedRun);

      const editExit = yield* Effect.exit(
        agentClient[dispatchTag]({
          type: "queued-run.edit",
          commandId: CommandId.make("ws-a12:agent-edit"),
          threadId,
          runId: queuedRun!.id,
          text: "Agent tamper",
        }),
      );
      const cancelExit = yield* Effect.exit(
        agentClient[dispatchTag]({
          type: "queued-run.cancel",
          commandId: CommandId.make("ws-a12:agent-cancel"),
          threadId,
          runId: queuedRun!.id,
        }),
      );
      if (!Exit.isFailure(editExit)) assert.fail("expected edit failure");
      assert.include(String(editExit.cause), "cannot be edited by an agent");
      if (!Exit.isFailure(cancelExit)) assert.fail("expected cancel failure");
      assert.include(String(cancelExit.cause), "cannot be cancelled by an agent");
      const afterProjection = yield* projections.getThreadProjection(threadId);
      assert.equal(afterProjection.runs.find((r) => r.id === queuedRun!.id)?.status, "queued");
      assert.equal(
        afterProjection.messages.find((m) => m.id === `async-answer:${msgQ}`)?.text,
        "Pick one?\nYes",
      );
    }).pipe(Effect.scoped, Effect.provide(env.layerOrchestration));
  },
);

it.effect(
  "A9: web, desktop, paired, connect, CLI-paired, and unknown-responder people answer, dismiss, and approve on any thread incl. children",
  () => {
    const env = makeWsCardGuardEnv();
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("thread:ws-a9:parent");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:ws-a9:parent"),
        threadId: parentId,
        projectId: env.projectId,
        title: "Parent A9",
        modelSelection: { instanceId: env.instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("msg:ws-a9:parent"),
        threadId: parentId,
        messageId: MessageId.make("msg:ws-a9:parent"),
        text: "Spawn child",
        attachments: [],
        modelSelection: { instanceId: env.instanceId, model: "gpt-5" },
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const parentRun = (yield* projections.getThreadProjection(parentId)).runs[0]!;
      const delegated = yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:ws-a9"),
        parentThreadId: parentId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Child work",
        title: "Child A9",
        modelSelection: { instanceId: env.instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const childId = delegated.storedEvents.find(({ event }) => event.type === "thread.created")!
        .event.threadId;

      const people: ReadonlyArray<{
        readonly name: string;
        readonly target: ThreadId;
        readonly session: EnvironmentAuth.AuthenticatedSession;
      }> = [
        {
          name: "web-ownerUi",
          target: parentId,
          session: {
            sessionId: AuthSessionId.make("a9-web"),
            subject: "owner",
            method: "browser-session-cookie",
            scopes: [AuthOrchestrationOperateScope],
            provenance: ownerUiProvenance,
          },
        },
        {
          name: "paired-iphone",
          target: childId,
          session: {
            sessionId: AuthSessionId.make("a9-paired"),
            subject: "one-time-token",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope],
            provenance: { authKind: "pairedDevice", agentOriginated: false },
          },
        },
        {
          name: "connect-device",
          target: parentId,
          session: {
            sessionId: AuthSessionId.make("a9-connect"),
            subject: "connect",
            method: "bearer-access-token",
            scopes: [AuthOrchestrationOperateScope],
            provenance: { authKind: "connectDevice", agentOriginated: false },
          },
        },
        {
          name: "cli-paired",
          target: childId,
          session: {
            sessionId: AuthSessionId.make("a9-cli"),
            subject: "one-time-token",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope],
            provenance: { authKind: "cliPairing", agentOriginated: null },
          },
        },
        {
          name: "unknown-legacy",
          target: childId,
          session: {
            sessionId: AuthSessionId.make("a9-unknown"),
            subject: "one-time-token",
            method: "bearer-access-token",
            scopes: [AuthOrchestrationOperateScope],
          },
        },
      ];

      for (const person of people) {
        const wsClient = yield* env.makeClientForSession(person.session);
        const sessionId = ProviderSessionId.make(`session:a9:${person.name}`);
        yield* projections.apply({
          id: EventId.make(`a9:sess:${person.name}`),
          type: "provider-session.attached",
          threadId: person.target,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver: env.adapter.driver,
            providerInstanceId: env.instanceId,
            status: "ready",
            cwd: "/repo",
            model: "gpt-5",
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        const seed = (
          requestId: RuntimeRequestId,
          kind: "user_input" | "command",
          capability: "live" | "message",
        ) =>
          Effect.gen(function* () {
            const nodeId = NodeId.make(`node:${requestId}`);
            yield* projections.apply({
              id: EventId.make(`${requestId}:req`),
              type: "runtime-request.updated",
              threadId: person.target,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind,
                status: "pending",
                responseCapability:
                  capability === "live"
                    ? { type: "live", providerSessionId: sessionId }
                    : { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            });
            yield* projections.apply({
              id: EventId.make(`${requestId}:item`),
              type: "turn-item.updated",
              threadId: person.target,
              occurredAt: now,
              payload:
                kind === "user_input"
                  ? {
                      id: TurnItemId.make(`item:${requestId}`),
                      threadId: person.target,
                      runId: null,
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
                      type: "user_input_request",
                      requestId,
                      questions: [
                        {
                          id: "q1",
                          header: "Q",
                          question: "Ok?",
                          options: [{ label: "Yes", description: "Yes" }],
                        },
                      ],
                    }
                  : {
                      id: TurnItemId.make(`item:${requestId}`),
                      threadId: person.target,
                      runId: null,
                      nodeId,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 1,
                      status: "waiting",
                      title: "Approve",
                      startedAt: now,
                      completedAt: null,
                      updatedAt: now,
                      type: "approval_request",
                      requestId,
                      requestKind: "command",
                      prompt: "echo ok",
                    },
            });
          });

        const qReq = RuntimeRequestId.make(`req:a9:${person.name}:q`);
        const dReq = RuntimeRequestId.make(`req:a9:${person.name}:d`);
        const aReq = RuntimeRequestId.make(`req:a9:${person.name}:a`);
        yield* seed(qReq, "user_input", "live");
        yield* seed(dReq, "user_input", "message");
        yield* seed(aReq, "command", "live");

        yield* wsClient[dispatchTag]({
          type: "runtime-request.respond",
          commandId: CommandId.make(`a9:${person.name}:answer`),
          threadId: person.target,
          requestId: qReq,
          answers: { q1: "Yes" },
        });
        yield* wsClient[dispatchTag]({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`a9:${person.name}:dismiss`),
          threadId: person.target,
          requestId: dReq,
        });
        yield* wsClient[dispatchTag]({
          type: "runtime-request.respond",
          commandId: CommandId.make(`a9:${person.name}:approve`),
          threadId: person.target,
          requestId: aReq,
          decision: "accept",
        });

        assert.equal(
          (yield* projections.getRuntimeRequest(person.target, qReq))?.status,
          "resolved",
        );
        assert.equal(
          (yield* projections.getRuntimeRequest(person.target, dReq))?.status,
          "resolved",
        );
        assert.equal(
          (yield* projections.getRuntimeRequest(person.target, aReq))?.status,
          "resolved",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(env.layerOrchestration));
  },
);
