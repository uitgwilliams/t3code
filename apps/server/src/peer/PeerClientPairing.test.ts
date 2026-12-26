import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRelayConfigureScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type AuthMcpClientAccess,
  AuthClientSessionOrigin,
  type AuthClientSessionProvenance,
} from "@t3tools/contracts/auth";
import {
  ThreadId,
  AuthSessionId,
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";
import * as Toolkit from "effect/ai/Toolkit";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  type ServedPeer,
  servePeer,
} from "./PeerLinks.testkit.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as RpcTest from "effect/rpc/RpcTest";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as DeskRelay from "../desk/DeskRelay.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as Ws from "../ws.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkClientPairing: true,
  linkPairingForLink: true,
});
const NoTools = Toolkit.make();

const serveBox = (descriptor: ExecutionEnvironmentDescriptor = box) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
  );

/** The laptop: its links, its own clients, and what answers a client asking to pair with a link. */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
  const authContext = yield* Layer.build(layerEnvironmentAuth("t3-peer-link-here-auth-"));
  const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
  const pairing = yield* PeerClientPairing.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    pairing: Context.get(pairing, PeerClientPairing.PeerClientPairing),
    /** A client paired with the laptop, such as a phone. */
    client: (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
      auth.issueSession({ scopes, label: "Phone" }),
  };
});

const metadata = { deviceType: "mobile" as const };

/** Pairs a client of the box as a person opening its thread from the laptop would. */
const openFromLaptop = Effect.fnUntraced(function* (
  a: Effect.Success<typeof makeLaptop>,
  b: ServedPeer,
  provenance: AuthClientSessionProvenance | undefined,
) {
  const result = yield* a.pairing.request(
    { environmentId: box.environmentId },
    {
      sessionId: AuthSessionId.make("laptop-client"),
      scopes: [AuthOrchestrationOperateScope],
      ...(provenance === undefined ? {} : { provenance }),
    },
  );
  if (result.type !== "credential") return yield* Effect.die(result);
  const issued = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
    result.credential,
    undefined,
    metadata,
  );
  return yield* b.auth.authenticateHttpRequest({
    cookies: {},
    headers: { authorization: `Bearer ${issued.access_token}` },
  } as never);
});

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:linked-answers");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
};

/** The box's orchestrator, with no provider process behind it. */
const layerBoxOrchestration = () => {
  const database = Layer.fresh(SqlitePersistence.layerMemory).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provide(database)),
    ProjectionStore.layer.pipe(Layer.provide(database), Layer.provide(NodeCrypto.layer)),
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provideMerge(
      Layer.merge(
        ProviderReplayHarness.layerWithRegistry(
          { name: "linked-answers" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: database, runEffectWorker: false },
        ),
        ServerSettings.layerTest(),
      ),
    ),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(stores))),
    Layer.provideMerge(stores),
  );
};

/** The box's real dispatch RPC, as `session` reaches it over its WebSocket. */
const dispatchAs = Effect.fnUntraced(function* (
  b: ServedPeer,
  session: EnvironmentAuth.AuthenticatedSession,
) {
  const orchestration = yield* Effect.context<
    Orchestrator.OrchestratorV2 | ThreadManagement.ThreadManagementService
  >();
  const client = yield* RpcTest.makeClient(Ws.OrchestrationDispatchWsRpcGroup).pipe(
    Effect.provide(
      Ws.layerOrchestrationDispatchWsRpc({
        currentSession: session,
        clientAnalyticsProps: {},
        directOwnerTransport: "direct_local",
      }).pipe(
        Layer.provideMerge(RpcAuthorization.layer(session.scopes)),
        Layer.provideMerge(
          RpcInstrumentation.makeRpcInstrumentationLayer({
            userAgent: undefined,
            surface: undefined,
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeedContext(orchestration),
            Layer.succeed(EnvironmentAuth.EnvironmentAuth, b.auth),
            // What the dispatch path reads of each. The last three are not called by these commands.
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(box.environmentId),
            } as never),
            Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
              awaitCommandReady: Effect.void,
              enqueueCommand: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
            } as never),
            Layer.succeed(AnalyticsService.AnalyticsService, {
              record: () => Effect.succeed(false),
            } as never),
            Layer.succeed(DeskRelay.DeskRelay, {} as never),
            Layer.succeed(ThreadLaunchService.ThreadLaunchService, {} as never),
            Layer.succeed(DocumentText.DocumentText, {} as never),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-linked-answers-" }),
            ServerSettings.layerTest(),
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    ),
  );
  return client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
});

/** A thread on the box waiting on a live question, two message questions and two approvals. */
const seedCards = Effect.fnUntraced(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:linked:${name}`);
  const providerSessionId = ProviderSessionId.make(`session:linked:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId,
    title: name,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* projections.apply({
    id: EventId.make(`${name}:session`),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: providerSessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: "gpt-5",
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  const seed = Effect.fnUntraced(function* (
    key: string,
    kind: "user_input" | "command",
    capability: "live" | "message",
  ) {
    const requestId = RuntimeRequestId.make(`req:${name}:${key}`);
    const nodeId = NodeId.make(`node:${name}:${key}`);
    yield* projections.apply({
      id: EventId.make(`${requestId}:request`),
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
          capability === "live" ? { type: "live", providerSessionId } : { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const item = {
      id: TurnItemId.make(`item:${name}:${key}`),
      threadId,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      requestId,
    };
    yield* projections.apply({
      id: EventId.make(`${requestId}:item`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload:
        kind === "user_input"
          ? {
              ...item,
              type: "user_input_request",
              questions: [
                {
                  id: "q1",
                  header: "Q",
                  question: "Ok?",
                  options: [{ label: "Yes", description: "Yes" }],
                },
              ],
            }
          : { ...item, type: "approval_request", requestKind: "command", prompt: "echo ok" },
    });
    return { threadId, requestId, commandId: CommandId.make(`answer:${requestId}`) };
  });
  const respond = "runtime-request.respond" as const;
  const answers = { q1: "Yes" };
  return [
    { ...(yield* seed("live", "user_input", "live")), type: respond, answers },
    { ...(yield* seed("message", "user_input", "message")), type: respond, answers },
    {
      ...(yield* seed("dismiss", "user_input", "message")),
      type: "thread.user-input.dismiss" as const,
    },
    {
      ...(yield* seed("approve", "command", "live")),
      type: respond,
      decision: "accept" as const,
    },
    {
      ...(yield* seed("decline", "command", "live")),
      type: respond,
      decision: "decline" as const,
    },
  ];
});

const provenanceOf = (
  authKind: AuthClientSessionProvenance["authKind"],
  agentOriginated: boolean | null,
  rootAuthKind?: AuthClientSessionProvenance["authKind"],
): AuthClientSessionProvenance => ({
  authKind,
  agentOriginated,
  ...(rootAuthKind === undefined ? {} : { rootAuthKind }),
});

/** A device paired from a session with `provenance`, as the laptop would record it. */
const pairedFrom = (provenance?: AuthClientSessionProvenance) =>
  EnvironmentAuth.pairedClientProvenance({
    sessionId: AuthSessionId.make("parent"),
    ...(provenance === undefined ? {} : { provenance }),
  });

/** Sessions whose recorded origin shows a person. */
const people: ReadonlyArray<readonly [string, AuthClientSessionProvenance]> = [
  ["desktop-owner", { ...provenanceOf("ownerUi", false, "ownerUi"), ownerAncestryVerified: true }],
  ["cli-paired", EnvironmentAuth.cliPairingProvenance],
  ["cli-paired-no-root", provenanceOf("cliPairing", null)],
  ["connected-device", provenanceOf("connectDevice", false)],
];

/** How the session on the laptop was made, and whether the box treats it as an agent's. */
const laptopSessions: ReadonlyArray<{
  readonly name: string;
  readonly provenance?: AuthClientSessionProvenance;
  readonly agent: boolean;
}> = [
  ...people.flatMap(([name, provenance]) => [
    { name, provenance, agent: false },
    { name: `paired-from-${name}`, provenance: pairedFrom(provenance), agent: false },
  ]),
  // An agent's token from before origins were recorded looks like these.
  { name: "no-provenance", agent: true },
  { name: "paired-from-no-provenance", provenance: pairedFrom(), agent: true },
  { name: "paired-device-no-root", provenance: provenanceOf("pairedDevice", null), agent: true },
  { name: "mcp-unlabelled", provenance: provenanceOf("mcpClient", null), agent: true },
  {
    name: "paired-from-mcp-unlabelled",
    provenance: pairedFrom(provenanceOf("mcpClient", null)),
    agent: true,
  },
  { name: "agent-token", provenance: provenanceOf("agentToken", true), agent: true },
  { name: "mcp-client", provenance: provenanceOf("mcpClient", true), agent: true },
  { name: "paired-by-agent", provenance: provenanceOf("pairedDevice", true), agent: true },
  { name: "cli-labelled-agent", provenance: provenanceOf("cliPairing", true), agent: true },
];

/** Sends every card action as `session`, and checks that each is taken or refused. */
const answerCards = Effect.fnUntraced(function* (
  b: ServedPeer,
  session: EnvironmentAuth.AuthenticatedSession,
  name: string,
  agent: boolean,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const dispatch = yield* dispatchAs(b, session);
  for (const command of yield* seedCards(name)) {
    const exit = yield* Effect.exit(dispatch(command));
    expect([command.commandId, Exit.isSuccess(exit)]).toEqual([command.commandId, !agent]);
    if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("Refused: the ");
    const after = yield* projections.getRuntimeRequest(command.threadId, command.requestId);
    expect(after?.status === "pending").toBe(agent);
    expect(after?.authenticatedEvidence?.status ?? "unverified").toBe("unverified");
    const responder = after?.answerProvenance?.responder;
    expect(responder ?? {}).not.toHaveProperty("linkedClientNotKnownAgent");
    // A saved answer says it is not known to be an agent's, never that it is a person's.
    if (responder !== undefined) expect(responder.agentOriginated).toBeNull();
    else expect(command.commandId.includes(":live") && !agent).toBe(false);
  }
});

it.effect("a person who opens a linked thread answers its cards; an agent does not", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");

      for (const { name, provenance, agent } of laptopSessions) {
        const session = yield* openFromLaptop(a, b, provenance);
        yield* answerCards(b, session, name, agent);
        // Stored as an agent's either way, so it is never a person and never the owner.
        expect([name, session.provenance?.linkedClientNotKnownAgent]).toEqual([
          name,
          agent ? undefined : true,
        ]);
        expect(session.provenance).toMatchObject({
          agentOriginated: true,
          rootAuthKind: "mcpClient",
          ownerAncestryVerified: false,
        });
        expect(EnvironmentAuth.verifiedOwnerAuthKind(session.provenance)).toBeUndefined();
      }
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, layerBoxOrchestration()))),
);

/** The stored provenance as a version from before the new field reads it. */
const decodeOlderProvenance = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      authKind: AuthClientSessionOrigin,
      agentOriginated: Schema.NullOr(Schema.Boolean),
      rootAuthKind: Schema.optionalKey(AuthClientSessionOrigin),
      ownerAncestryVerified: Schema.optionalKey(Schema.Boolean),
      pairedBy: Schema.optionalKey(
        Schema.Struct({ sessionId: AuthSessionId, authKind: AuthClientSessionOrigin }),
      ),
    }),
  ),
);

it.effect("an older version reads a linked person's stored session as an agent's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");

      const result = yield* a.pairing.request(
        { environmentId: box.environmentId },
        {
          sessionId: AuthSessionId.make("laptop-client"),
          scopes: [AuthOrchestrationOperateScope],
          provenance: EnvironmentAuth.cliPairingProvenance,
        },
      );
      if (result.type !== "credential") return yield* Effect.die(result);
      const grants = yield* b.sql<{ readonly provenance: string }>`
        SELECT client_provenance_json AS "provenance" FROM auth_pairing_links
        WHERE credential = ${result.credential}
      `;
      const issued = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
        result.credential,
        undefined,
        metadata,
      );
      const session = yield* b.auth.authenticateHttpRequest({
        cookies: {},
        headers: { authorization: `Bearer ${issued.access_token}` },
      } as never);
      const sessions = yield* b.sql<{ readonly provenance: string }>`
        SELECT client_provenance_json AS "provenance" FROM auth_sessions
        WHERE session_id = ${session.sessionId}
      `;
      expect([grants.length, sessions.length]).toEqual([1, 1]);
      for (const { provenance } of [...grants, ...sessions]) {
        expect(decodeOlderProvenance(provenance)).toMatchObject({
          agentOriginated: true,
          rootAuthKind: "mcpClient",
        });
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("nothing paired from a linked person's session answers cards", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const linked = yield* openFromLaptop(a, b, EnvironmentAuth.cliPairingProvenance);

      // A device the linked session pairs on the box.
      const pairing = yield* b.auth.issuePairingCredential({}, linked);
      const issued = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
        pairing.credential,
        undefined,
        metadata,
      );
      const paired = yield* b.auth.authenticateHttpRequest({
        cookies: {},
        headers: { authorization: `Bearer ${issued.access_token}` },
      } as never);
      // The box asking a third server for the linked session: the same request, made from its
      // stored provenance.
      const secondHop = yield* openFromLaptop(a, b, linked.provenance);

      for (const [name, session] of [
        ["paired-on-box", paired],
        ["second-hop", secondHop],
      ] as const) {
        expect(session.provenance?.agentOriginated).toBe(true);
        expect(session.provenance).not.toHaveProperty("linkedClientNotKnownAgent");
        yield* answerCards(b, session, name, true);
      }
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, layerBoxOrchestration()))),
);

/** Sends the box's pairing route `body` over the link, and answers the status and reply. */
const postPairing = (b: ServedPeer, bearer: string, body: object) =>
  HttpClient.execute(
    HttpClientRequest.post(`${b.url}/api/peer-link/client-pairing`).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${bearer}` }),
      HttpClientRequest.bodyJsonUnsafe(body),
    ),
  ).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.json, (json) => ({ status: response.status, json })),
    ),
    Effect.provide(FetchHttpClient.layer),
  );

it.effect("a link that says nothing about its client gets an agent's session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const linkToken = yield* linkTokenOf(a);
      const body = { scopes: [AuthOrchestrationOperateScope], clientLabel: "Phone" };

      // A field this version does not know is ignored, as an older box ignores this one.
      const older = yield* postPairing(b, linkToken, {
        ...body,
        fromANewerVersion: false,
        linkedClientNotKnownAgent: true,
      });
      expect(older.status).toBe(200);
      const issued = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
        (older.json as { credential: string }).credential,
        undefined,
        metadata,
      );
      const session = yield* b.auth.authenticateHttpRequest({
        cookies: {},
        headers: { authorization: `Bearer ${issued.access_token}` },
      } as never);
      expect(session.provenance?.agentOriginated).toBe(true);
      expect(session.provenance).not.toHaveProperty("linkedClientNotKnownAgent");

      const malformed = yield* postPairing(b, linkToken, { ...body, agentOriginated: "no" }).pipe(
        Effect.map(({ status }) => status),
        Effect.orElseSucceed(() => "no JSON reply"),
      );
      expect(malformed).not.toBe(200);
      expect((yield* b.auth.listPairingLinks()).length).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Asks the box's route directly, as anything holding `bearer` could, and answers its status. */
const askBox = (b: ServedPeer, bearer: string | undefined, headers: Record<string, string> = {}) =>
  HttpClient.execute(
    HttpClientRequest.post(`${b.url}/api/peer-link/client-pairing`).pipe(
      HttpClientRequest.setHeaders({
        ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        ...headers,
      }),
      HttpClientRequest.setBody(
        HttpBody.text(
          JSON.stringify({ scopes: AuthStandardClientScopes, clientLabel: "Phone" }),
          "application/json",
        ),
      ),
    ),
  ).pipe(
    Effect.map((response) => response.status),
    Effect.provide(FetchHttpClient.layer),
  );

const linkTokenOf = (a: Effect.Success<typeof makeLaptop>) =>
  a.links.resolve(box.environmentId).pipe(Effect.map((resolved) => resolved.token));

it.effect(
  "a full-access link gets a client one pairing, with no more than the client holds here",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "full-access");
        // Holds less than a pairing code grants, and one scope no pairing code grants.
        const held = [
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthAccessWriteScope,
          AuthRelayConfigureScope,
        ];
        const phone = yield* a.client(held);

        const result = yield* a.pairing.request({ environmentId: box.environmentId }, phone);
        if (result.type !== "credential") return yield* Effect.die(result);
        expect(result).toMatchObject({
          environmentId: box.environmentId,
          label: "Box",
          urls: [b.url],
        });
        // The box's Connections says where the pairing came from, and can revoke it.
        expect(yield* b.auth.listPairingLinks()).toMatchObject([{ label: "Phone · via Laptop" }]);

        const session = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
          result.credential,
          undefined,
          metadata,
        );
        expect(new Set(session.scope.split(" "))).toEqual(
          new Set([
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthAccessWriteScope,
          ]),
        );
        expect(session.scope).not.toContain(AuthTerminalOperateScope);
        const again = yield* b.auth
          .exchangeBootstrapCredentialForAccessToken(result.credential, undefined, metadata)
          .pipe(Effect.flip);
        expect(again._tag).toBe("ServerAuthInvalidCredentialError");

        // One the client never redeems is gone within minutes.
        const unused = yield* a.pairing.request({ environmentId: box.environmentId }, phone);
        if (unused.type !== "credential") return yield* Effect.die(unused);
        yield* TestClock.adjust("3 minutes");
        const late = yield* b.auth
          .exchangeBootstrapCredentialForAccessToken(unused.credential, undefined, metadata)
          .pipe(Effect.flip);
        expect(late._tag).toBe("ServerAuthInvalidCredentialError");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["auto"] as const)(
  "a %s link cannot pair a client, even when the linking environment is bypassed",
  (access: AuthMcpClientAccess) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, access);
        const phone = yield* a.client(AuthStandardClientScopes);

        expect(yield* a.pairing.request({ environmentId: box.environmentId }, phone)).toEqual({
          type: "unsupported",
          reason: "link_access",
          environmentId: box.environmentId,
          label: "Box",
          urls: [b.url],
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        expect(yield* askBox(b, yield* linkTokenOf(a))).toBe(403);
        expect(yield* b.auth.listPairingLinks()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("only a full-access link's own session reaches the box's pairing route", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const linkToken = yield* linkTokenOf(a);

      // An outside agent approved at full access is not a link.
      const agent = yield* b.auth.issueMcpClientSession({
        label: "Outside agent",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      expect(yield* askBox(b, agent.token)).toBe(403);

      // An agent's thread credential, which a link-started agent holds too, is not a session.
      const registry = yield* McpSessionRegistry.layer.pipe(
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(box.environmentId),
            getDescriptor: Effect.succeed(box),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.build,
      );
      const thread = yield* Context.get(registry, McpSessionRegistry.McpSessionRegistry).issue({
        threadId: ThreadId.make("thread:box-link-started"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      expect(yield* askBox(b, thread.config.authorizationHeader.slice("Bearer ".length))).toBe(401);

      // The box's own administrator client pairs devices from Connections, not from here.
      const owner = yield* b.auth.issueSession({ scopes: AuthStandardClientScopes });
      expect(yield* askBox(b, owner.token)).toBe(401);
      expect(yield* askBox(b, undefined)).toBe(401);
      // A page in a browser never holds a link's token.
      expect(yield* askBox(b, linkToken, { origin: "https://example.com" })).toBe(403);
      expect(yield* b.auth.listPairingLinks()).toEqual([]);

      expect(yield* askBox(b, linkToken)).toBe(200);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked environment from before link pairing is never asked for one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(
        descriptorOf("environment-box", "Box", { linkClientPairing: true }),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const phone = yield* a.client([AuthAccessWriteScope]);

      // It would read the request as a client's and hand back a client pairing.
      expect(
        yield* a.pairing.requestForLink(
          { environmentId: box.environmentId, access: "auto" },
          phone,
        ),
      ).toMatchObject({ type: "unsupported", reason: "version" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
