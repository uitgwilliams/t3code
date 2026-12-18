// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise real Node HTTP and Unix sockets.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  AuthAccessTokenType,
  EnvironmentHttpApi,
  EnvironmentId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Ws from "../ws.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as AuthHttp from "./http.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./EnvironmentAuthPolicy.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as TailscaleOwnerIngress from "./TailscaleOwnerIngress.ts";

const OWNER_NODE_ID = "nOwnerMac123456";
const OWNER_LOGIN = "graham@example.com";
const OWNER_TAILNET_IP = "100.100.20.10";
const OTHER_NODE_ID = "nOtherDevice999";
const OTHER_TAILNET_IP = "100.100.20.99";
const SERVER_TAGGED_IP = "100.100.20.1";
const ALLOWLIST_PATH = "/etc/t3code/owner-tailscale-identities.json";

const VALID_ALLOWLIST_JSON = JSON.stringify({
  version: 1,
  owners: [
    {
      nodeId: OWNER_NODE_ID,
      userLogin: OWNER_LOGIN,
      label: "Graham MacBook Pro",
    },
  ],
});

const defaultWhoIs: Readonly<Record<string, TailscaleOwnerIngress.TailscaleWhoIsIdentity>> = {
  [OWNER_TAILNET_IP]: { nodeId: OWNER_NODE_ID, userLogin: OWNER_LOGIN, tags: [] },
  [OTHER_TAILNET_IP]: { nodeId: OTHER_NODE_ID, userLogin: OWNER_LOGIN, tags: [] },
  "100.100.20.55": { nodeId: OWNER_NODE_ID, userLogin: "attacker@example.com", tags: [] },
  [SERVER_TAGGED_IP]: {
    nodeId: "nServerTagged01",
    userLogin: "tagged-devices",
    tags: ["tag:server"],
  },
};

const makeAllowlistReader = (
  outcome: TailscaleOwnerIngress.AllowlistReadOutcome,
): Layer.Layer<TailscaleOwnerIngress.TailscaleOwnerAllowlistReader> =>
  Layer.succeed(TailscaleOwnerIngress.TailscaleOwnerAllowlistReader, {
    readFile: () => Effect.succeed(outcome),
  });

const makeWhoIsClient = (
  identities: Readonly<Record<string, TailscaleOwnerIngress.TailscaleWhoIsIdentity>> = defaultWhoIs,
): Layer.Layer<TailscaleOwnerIngress.TailscaleWhoIsClient> =>
  Layer.succeed(TailscaleOwnerIngress.TailscaleWhoIsClient, {
    lookup: (ip) => Effect.succeed(identities[ip]),
  });

const makePeerCredReader = (options: {
  readonly supported?: boolean;
  readonly uid?: number | undefined;
}): Layer.Layer<TailscaleOwnerIngress.PeerCredentialReader> =>
  Layer.succeed(TailscaleOwnerIngress.PeerCredentialReader, {
    supported: options.supported ?? true,
    read: () =>
      options.uid === undefined ? undefined : { pid: 4242, uid: options.uid, gid: options.uid },
  });

const makeServerConfigLayer = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ts-owner-test-" })));

const makeHarnessLayer = (options?: {
  readonly config?: Partial<ServerConfig.ServerConfig["Service"]>;
  readonly allowlist?: TailscaleOwnerIngress.AllowlistReadOutcome;
  readonly whoIs?: Readonly<Record<string, TailscaleOwnerIngress.TailscaleWhoIsIdentity>>;
  readonly peerCred?: { readonly supported?: boolean; readonly uid?: number | undefined };
  readonly platform?: NodeJS.Platform;
}) => {
  const configLayer = makeServerConfigLayer({
    ownerTailscaleIdentitiesPath: ALLOWLIST_PATH,
    ...options?.config,
  });
  const ingressLayer = TailscaleOwnerIngress.layerBase.pipe(
    Layer.provide(
      makeAllowlistReader(
        options?.allowlist ?? {
          status: "found",
          file: {
            uid: 0,
            mode: 0o100644,
            isFile: true,
            content: VALID_ALLOWLIST_JSON,
          },
        },
      ),
    ),
    Layer.provide(makeWhoIsClient(options?.whoIs)),
    Layer.provide(makePeerCredReader(options?.peerCred ?? { supported: true, uid: 0 })),
    Layer.provide(Layer.succeed(HostProcess.Platform, options?.platform ?? "linux")),
  );
  const authLayer = Layer.effect(EnvironmentAuth.EnvironmentAuth, EnvironmentAuth.make).pipe(
    Layer.provideMerge(ingressLayer),
    Layer.provideMerge(PairingGrantStore.layer),
    Layer.provideMerge(SessionStore.layer),
    Layer.provideMerge(EnvironmentAuthPolicy.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(configLayer),
  );
  return authLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  );
};

class TailscaleAuthTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.auth,
) {}

const makeAuthHttpRoutesLayer = () =>
  HttpApiBuilder.layer(TailscaleAuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
  );

const makeMockUnixRequest = (input: {
  readonly socket: NodeNet.Socket;
  readonly headers: Readonly<Record<string, string>>;
  readonly url?: string;
}) =>
  HttpServerRequest.fromWeb(
    Object.assign(
      new Request(input.url ?? "https://uit-gwserver.tail123b6.ts.net/api/auth/session", {
        headers: input.headers,
      }),
      { socket: input.socket },
    ),
  );

const makeLoopbackTcpRequest = (headers: Readonly<Record<string, string>>) =>
  HttpServerRequest.fromWeb(
    Object.assign(new Request("http://127.0.0.1:3773/api/auth/session", { headers }), {
      remoteAddress: "127.0.0.1",
      socket: { remoteAddress: "127.0.0.1" },
    }),
  );

const dummySocket = () => ({}) as unknown as NodeNet.Socket;

it.effect("verifies an allowlisted node+login over a uid-0 unix socket and mints ownerUi", () =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;

    expect(ingress.hasAllowlist).toBe(true);
    const socket = dummySocket();
    expect(ingress.acceptUnixSocket(socket)).toBe(true);

    const request = makeMockUnixRequest({
      socket,
      headers: {
        "x-forwarded-for": OWNER_TAILNET_IP,
        "x-forwarded-proto": "https",
        "tailscale-user-login": OWNER_LOGIN,
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0",
      },
    });

    const verified = yield* ingress.verifyAllowlistedOwner(request);
    expect(verified).toEqual({
      ipAddress: OWNER_TAILNET_IP,
      nodeId: OWNER_NODE_ID,
      userLogin: OWNER_LOGIN,
      allowlistedOwner: true,
      matchedLabel: "Graham MacBook Pro",
    });

    expect(yield* serverAuth.resolveAuthenticatedInputTransport(request)).toBe(
      "tailscale_verified",
    );

    const bootstrapped = yield* serverAuth.createTailscaleOwnerBrowserSession(request, {
      deviceType: "desktop",
      os: "macOS",
      browser: "Chrome",
    });
    const session = yield* sessions.verify(bootstrapped.sessionToken);
    expect(session.provenance).toEqual({
      authKind: "ownerUi",
      rootAuthKind: "ownerUi",
      ownerAncestryVerified: true,
      agentOriginated: false,
    });
    expect(EnvironmentAuth.verifiedOwnerAuthKind(session.provenance)).toBe("ownerUi");

    const inputContext = Ws.authenticatedInputContext(
      session,
      yield* serverAuth.resolveAuthenticatedInputTransport(request),
      EnvironmentId.make("headless-server"),
    );
    expect(inputContext.status).toBe("verified");
    if (inputContext.status === "verified") {
      expect(inputContext.authKind).toBe("ownerUi");
      expect(inputContext.transportClass).toBe("tailscale_verified");
    }

    // Pairing another device from this owner session over the verified ingress inherits ancestry.
    const pairing = yield* serverAuth.issuePairingCredential(
      { label: "Graham iPhone" },
      session,
      undefined,
      {
        issuedOverDirectTransport:
          (yield* serverAuth.resolveDirectOwnerTransport(request)) !== undefined,
      },
    );
    const pairedToken = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
      pairing.credential,
      undefined,
      { deviceType: "mobile", os: "iOS" },
    );
    const pairedSession = yield* sessions.verify(pairedToken.access_token);
    expect(pairedSession.provenance).toEqual({
      authKind: "pairedDevice",
      rootAuthKind: "ownerUi",
      ownerAncestryVerified: true,
      agentOriginated: false,
      pairedBy: { sessionId: session.sessionId, authKind: "ownerUi" },
    });
  }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect("keeps wrong node ID with right login unverified", () =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;

    const socket = dummySocket();
    expect(ingress.acceptUnixSocket(socket)).toBe(true);
    const request = makeMockUnixRequest({
      socket,
      headers: {
        "x-forwarded-for": OTHER_TAILNET_IP,
        "tailscale-user-login": OWNER_LOGIN,
        "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
      },
    });

    expect(yield* ingress.verifyAllowlistedOwner(request)).toBeUndefined();
    const denied = yield* serverAuth
      .createTailscaleOwnerBrowserSession(request, { deviceType: "desktop" })
      .pipe(Effect.flip);
    expect(denied._tag).toBe("ServerAuthInvalidCredentialError");

    // Redeeming a CLI pairing link from a non-allowlisted node must stay unverified cliPairing.
    const startupLink = yield* serverAuth.issueStartupPairingCredential();
    const exchanged = yield* serverAuth.createBrowserSession(
      startupLink.credential,
      { deviceType: "desktop" },
      undefined,
      { request },
    );
    const session = yield* sessions.verify(exchanged.sessionToken);
    expect(session.provenance?.ownerAncestryVerified).toBe(false);
    expect(
      Ws.authenticatedInputContext(
        session,
        yield* serverAuth.resolveAuthenticatedInputTransport(request),
        EnvironmentId.make("headless-server"),
      ).status,
    ).toBe("unverified");
  }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect("keeps right node ID with wrong login unverified", () =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;

    const socket = dummySocket();
    expect(ingress.acceptUnixSocket(socket)).toBe(true);
    const request = makeMockUnixRequest({
      socket,
      headers: {
        "x-forwarded-for": "100.100.20.55",
        "tailscale-user-login": "attacker@example.com",
        "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
      },
    });

    expect(yield* ingress.verifyAllowlistedOwner(request)).toBeUndefined();
    const denied = yield* serverAuth
      .createTailscaleOwnerBrowserSession(request, { deviceType: "desktop" })
      .pipe(Effect.flip);
    expect(denied._tag).toBe("ServerAuthInvalidCredentialError");

    const startupLink = yield* serverAuth.issueStartupPairingCredential();
    const exchanged = yield* serverAuth.createBrowserSession(
      startupLink.credential,
      { deviceType: "desktop" },
      undefined,
      { request },
    );
    const session = yield* sessions.verify(exchanged.sessionToken);
    expect(session.provenance?.ownerAncestryVerified).toBe(false);
    expect(
      Ws.authenticatedInputContext(
        session,
        yield* serverAuth.resolveAuthenticatedInputTransport(request),
        EnvironmentId.make("headless-server"),
      ).status,
    ).toBe("unverified");
  }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect("rejects forged or replayed Tailscale and X-Forwarded headers over loopback TCP", () =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;

    const forged = makeLoopbackTcpRequest({
      "x-forwarded-for": OWNER_TAILNET_IP,
      "x-forwarded-proto": "https",
      "tailscale-user-login": OWNER_LOGIN,
      "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
    });

    expect(yield* ingress.verifyRequest(forged)).toBeUndefined();
    expect(yield* ingress.verifyAllowlistedOwner(forged)).toBeUndefined();
    expect(EnvironmentAuth.authenticatedInputTransport(forged)).toBeUndefined();
    expect(yield* serverAuth.resolveAuthenticatedInputTransport(forged)).toBeUndefined();

    const denied = yield* serverAuth
      .createTailscaleOwnerBrowserSession(forged, { deviceType: "desktop" })
      .pipe(Effect.flip);
    expect(denied._tag).toBe("ServerAuthInvalidCredentialError");
  }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect("rejects tagged nodes, header/WhoIs mismatches, and CF/relay/via headers", () =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const socket = dummySocket();
    expect(ingress.acceptUnixSocket(socket)).toBe(true);

    // Server's own tagged node must be rejected even over uid-0 socket.
    const tagged = makeMockUnixRequest({
      socket,
      headers: { "x-forwarded-for": SERVER_TAGGED_IP, "user-agent": "Mozilla/5.0" },
    });
    expect(yield* ingress.verifyRequest(tagged)).toBeUndefined();

    // Header/WhoIs mismatch must fail closed.
    const mismatch = makeMockUnixRequest({
      socket,
      headers: {
        "x-forwarded-for": OWNER_TAILNET_IP,
        "tailscale-user-login": "someone-else@example.com",
        "user-agent": "Mozilla/5.0",
      },
    });
    expect(yield* ingress.verifyRequest(mismatch)).toBeUndefined();

    // Cloudflare / relay / via / forwarded headers must fail closed.
    for (const extra of [
      { "cf-ray": "abc" },
      { "x-t3-relay-delivery-id": "123" },
      { via: "1.1 proxy" },
      { forwarded: `for=${OWNER_TAILNET_IP}` },
    ]) {
      const proxied = makeMockUnixRequest({
        socket,
        headers: {
          "x-forwarded-for": OWNER_TAILNET_IP,
          "tailscale-user-login": OWNER_LOGIN,
          "user-agent": "Mozilla/5.0",
          ...extra,
        },
      });
      expect(yield* ingress.verifyRequest(proxied)).toBeUndefined();
    }
  }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect("rejects a same-UID (non-root) peer on the real Unix socket listener", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-sock-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const socketPath = NodePath.join(dir, "serve.sock");

      let receivedRequests = 0;
      const targetServer = NodeHttp.createServer((_req, res) => {
        receivedRequests += 1;
        res.writeHead(200);
        res.end("ok");
      });

      const unixServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
        targetServer,
        socketPath,
        ingress,
      );
      expect(unixServer).toBeDefined();

      // Non-root peer (uid 1000) must be destroyed immediately before HTTP parsing.
      const responseResult = yield* Effect.promise(
        () =>
          new Promise<"rejected" | "answered">((resolve) => {
            const req = NodeHttp.request(
              {
                socketPath,
                path: "/health",
                headers: {
                  "x-forwarded-for": OWNER_TAILNET_IP,
                  "tailscale-user-login": OWNER_LOGIN,
                },
              },
              () => resolve("answered"),
            );
            req.on("error", () => resolve("rejected"));
            req.end();
          }),
      );

      expect(responseResult).toBe("rejected");
      expect(receivedRequests).toBe(0);
    }),
  ).pipe(Effect.provide(makeHarnessLayer({ peerCred: { supported: true, uid: 1000 } }))),
);

it.effect(
  "accepts a uid-0 peer on the real Unix socket listener and marks its socket verified",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-sock-ok-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const socketPath = NodePath.join(dir, "serve.sock");

        let socketWasVerified = false;
        const targetServer = NodeHttp.createServer((req, res) => {
          socketWasVerified = ingress.isVerifiedUnixSocket(req.socket);
          res.writeHead(200);
          res.end("ok");
        });

        const unixServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
          targetServer,
          socketPath,
          ingress,
        );
        expect(unixServer).toBeDefined();

        const status = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const req = NodeHttp.request({ socketPath, path: "/health" }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
              });
              req.on("error", reject);
              req.end();
            }),
        );

        expect(status).toBe(200);
        expect(socketWasVerified).toBe(true);
      }),
    ).pipe(Effect.provide(makeHarnessLayer({ peerCred: { supported: true, uid: 0 } }))),
);

it.effect("fails closed and refuses to bind the Unix socket on non-Linux platforms", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
      expect(ingress.peerCredentialsSupported).toBe(false);
      const targetServer = NodeHttp.createServer((_req, res) => res.end("ok"));
      const unixServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
        targetServer,
        "/tmp/should-never-bind.sock",
        ingress,
      );
      expect(unixServer).toBeUndefined();
    }),
  ).pipe(
    Effect.provide(
      makeHarnessLayer({ platform: "darwin", peerCred: { supported: false, uid: undefined } }),
    ),
  ),
);

it.effect("reads real Linux SO_PEERCRED credentials on a Unix socket via koffi", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* TailscaleOwnerIngress.PeerCredentialReader;
      const platform = yield* HostProcess.Platform;
      if (platform !== "linux") {
        expect(reader.supported).toBe(false);
        return;
      }
      expect(reader.supported).toBe(true);
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-real-cred-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const socketPath = NodePath.join(dir, "cred.sock");
      const cred = yield* Effect.promise(
        () =>
          new Promise<TailscaleOwnerIngress.UnixPeerCredentials | undefined>((resolve, reject) => {
            const server = NodeNet.createServer((socket) => {
              const observed = reader.read(socket);
              socket.end();
              server.close(() => resolve(observed));
            });
            server.on("error", reject);
            server.listen(socketPath, () => {
              const client = NodeNet.createConnection(socketPath);
              client.on("error", reject);
            });
          }),
      );
      expect(cred).toEqual({
        pid: process.pid,
        uid: process.getuid?.(),
        gid: process.getgid?.(),
      });
    }),
  ).pipe(Effect.provide(TailscaleOwnerIngress.layerPeerCredentialReader)),
);

it.effect("rejects symlinks in the real allowlist file reader", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* TailscaleOwnerIngress.TailscaleOwnerAllowlistReader;
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-allowlist-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const realFile = NodePath.join(dir, "real.json");
      const linkFile = NodePath.join(dir, "link.json");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(realFile, VALID_ALLOWLIST_JSON, { mode: 0o644 }),
      );
      yield* Effect.promise(() => NodeFSP.symlink(realFile, linkFile));

      const symlinkOutcome = yield* reader.readFile(linkFile);
      expect(symlinkOutcome).toEqual({ status: "rejected", reason: "symlink" });

      const missingOutcome = yield* reader.readFile(NodePath.join(dir, "missing.json"));
      expect(missingOutcome).toEqual({ status: "missing" });
    }),
  ).pipe(Effect.provide(TailscaleOwnerIngress.layerTailscaleOwnerAllowlistReader)),
);

it.effect(
  "exposes POST /api/auth/tailscale-owner-session and upgrades DPoP pairing over verified ingress",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 17, 12, 0, 0));
      const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const httpApp = yield* HttpRouter.toHttpEffect(makeAuthHttpRoutesLayer());
      const invokeRoute = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.gen(function* () {
          let captured: Effect.Success<typeof httpApp> | undefined;
          yield* HttpEffect.toHandled(httpApp, (_req, response) =>
            Effect.sync(() => {
              captured = response;
            }),
          ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));
          return captured!;
        });

      const socket = dummySocket();
      expect(ingress.acceptUnixSocket(socket)).toBe(true);

      // 1. Direct Tailscale owner bootstrap sets a browser cookie session with ownerUi provenance.
      const bootstrapReq = HttpServerRequest.fromWeb(
        Object.assign(
          new Request("https://uit-gwserver.tail123b6.ts.net/api/auth/tailscale-owner-session", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": OWNER_TAILNET_IP,
              "x-forwarded-proto": "https",
              "x-forwarded-host": "uit-gwserver.tail123b6.ts.net",
              origin: "https://uit-gwserver.tail123b6.ts.net",
              "tailscale-user-login": OWNER_LOGIN,
              "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
            },
            body: JSON.stringify({}),
          }),
          { socket },
        ),
      );
      const bootstrapRes = yield* invokeRoute(bootstrapReq);
      expect(bootstrapRes.status).toBe(200);
      const sessionCookie = bootstrapRes.cookies.cookies.find(
        (cookie) => cookie.name === sessions.cookieName,
      );
      expect(sessionCookie?.value).toBeDefined();
      expect(sessionCookie?.options?.httpOnly).toBe(true);
      expect(sessionCookie?.options?.secure).toBe(true);
      const cookieSession = yield* sessions.verify(sessionCookie!.value);
      expect(cookieSession.provenance).toEqual({
        authKind: "ownerUi",
        rootAuthKind: "ownerUi",
        ownerAncestryVerified: true,
        agentOriginated: false,
      });

      // Cross-origin request is rejected even over a verified Unix socket.
      const crossOriginReq = HttpServerRequest.fromWeb(
        Object.assign(
          new Request("https://uit-gwserver.tail123b6.ts.net/api/auth/tailscale-owner-session", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": OWNER_TAILNET_IP,
              "x-forwarded-proto": "https",
              "x-forwarded-host": "uit-gwserver.tail123b6.ts.net",
              origin: "https://evil.example.test",
              "tailscale-user-login": OWNER_LOGIN,
              "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
            },
            body: JSON.stringify({}),
          }),
          { socket },
        ),
      );
      const crossOriginRes = yield* invokeRoute(crossOriginReq);
      expect(crossOriginRes.status).toBe(401);

      // 2. Exchanging a CLI pairing token with DPoP over verified Tailscale ingress mints ownerUi.
      const dpopKey = makeDpopKey();
      const pairing = yield* serverAuth.issueStartupPairingCredential();
      const tokenUrl = "https://uit-gwserver.tail123b6.ts.net/oauth/token";
      const now = yield* DateTime.now;
      const proof = dpopKey.sign({
        method: "POST",
        url: tokenUrl,
        token: pairing.credential,
        iat: Math.floor(now.epochMilliseconds / 1000),
      });
      const tokenReq = HttpServerRequest.fromWeb(
        Object.assign(
          new Request(tokenUrl, {
            method: "POST",
            headers: {
              host: "uit-gwserver.tail123b6.ts.net",
              "content-type": "application/x-www-form-urlencoded",
              dpop: proof,
              "x-forwarded-for": OWNER_TAILNET_IP,
              "x-forwarded-proto": "https",
              "tailscale-user-login": OWNER_LOGIN,
              "user-agent": "Mozilla/5.0 Electron/34.0.0",
            },
            body: new URLSearchParams({
              grant_type: AuthTokenExchangeGrantType,
              subject_token: pairing.credential,
              subject_token_type: AuthEnvironmentBootstrapTokenType,
              requested_token_type: AuthAccessTokenType,
            }).toString(),
          }),
          { socket },
        ),
      );
      const tokenRes = yield* invokeRoute(tokenReq);
      expect(tokenRes.status).toBe(200);
      const tokenBody =
        tokenRes.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(tokenRes.body.body)) as { access_token: string })
          : undefined;
      expect(tokenBody?.access_token).toBeDefined();
      const dpopSession = yield* sessions.verify(tokenBody!.access_token);
      expect(dpopSession.provenance).toEqual({
        authKind: "ownerUi",
        rootAuthKind: "ownerUi",
        ownerAncestryVerified: true,
        agentOriginated: false,
      });
    }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect.each([
  { name: "non-root owned", uid: 1000, mode: 0o100644 },
  { name: "group-writable", uid: 0, mode: 0o100664 },
  { name: "world-writable", uid: 0, mode: 0o100646 },
  { name: "group- and world-writable", uid: 0, mode: 0o100666 },
])("ignores an allowlist that is $name and fails closed", ({ uid, mode }) =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;

    expect(ingress.hasAllowlist).toBe(false);
    const socket = dummySocket();
    expect(ingress.acceptUnixSocket(socket)).toBe(true);
    const request = makeMockUnixRequest({
      socket,
      headers: {
        "x-forwarded-for": OWNER_TAILNET_IP,
        "tailscale-user-login": OWNER_LOGIN,
        "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
      },
    });
    expect(yield* ingress.verifyRequest(request)).toBeUndefined();
    expect(yield* ingress.verifyAllowlistedOwner(request)).toBeUndefined();
    const denied = yield* serverAuth
      .createTailscaleOwnerBrowserSession(request, { deviceType: "desktop" })
      .pipe(Effect.flip);
    expect(denied._tag).toBe("ServerAuthInvalidCredentialError");
  }).pipe(
    Effect.provide(
      makeHarnessLayer({
        allowlist: {
          status: "found",
          file: { uid, mode, isFile: true, content: VALID_ALLOWLIST_JSON },
        },
      }),
    ),
  ),
);

it.effect("enforces session expiry and revocation even over the verified Tailscale ingress", () =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;

    const socket = dummySocket();
    expect(ingress.acceptUnixSocket(socket)).toBe(true);
    const baseHeaders = {
      "x-forwarded-for": OWNER_TAILNET_IP,
      "x-forwarded-proto": "https",
      "tailscale-user-login": OWNER_LOGIN,
      "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
    };

    const bootstrapReq = makeMockUnixRequest({ socket, headers: baseHeaders });
    const first = yield* serverAuth.createTailscaleOwnerBrowserSession(bootstrapReq, {
      deviceType: "desktop",
    });
    const firstVerified = yield* sessions.verify(first.sessionToken);
    expect(yield* serverAuth.canAttestInput(firstVerified.sessionId)).toBe(true);

    // Revocation cuts off the session even when requests still come from the allowlisted peer.
    expect(yield* serverAuth.revokeSession(firstVerified.sessionId)).toBe(true);
    expect(yield* serverAuth.canAttestInput(firstVerified.sessionId)).toBe(false);
    const revokedReq = makeMockUnixRequest({
      socket,
      headers: {
        ...baseHeaders,
        cookie: `${sessions.cookieName}=${first.sessionToken}`,
      },
    });
    const revokedErr = yield* serverAuth.authenticateHttpRequest(revokedReq).pipe(Effect.flip);
    expect(revokedErr._tag).toBe("ServerAuthInvalidCredentialError");

    // Issue a second session and verify expiry via TestClock.
    const second = yield* serverAuth.createTailscaleOwnerBrowserSession(bootstrapReq, {
      deviceType: "desktop",
    });
    const secondVerified = yield* sessions.verify(second.sessionToken);
    expect(yield* serverAuth.canAttestInput(secondVerified.sessionId)).toBe(true);

    yield* TestClock.adjust(Duration.days(31));
    expect(yield* serverAuth.canAttestInput(secondVerified.sessionId)).toBe(false);
    const expiredReq = makeMockUnixRequest({
      socket,
      headers: {
        ...baseHeaders,
        cookie: `${sessions.cookieName}=${second.sessionToken}`,
      },
    });
    const expiredErr = yield* serverAuth.authenticateHttpRequest(expiredReq).pipe(Effect.flip);
    expect(expiredErr._tag).toBe("ServerAuthInvalidCredentialError");
  }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect("leaves behaviour unchanged when no allowlist is configured or file is absent", () =>
  Effect.gen(function* () {
    const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;

    expect(ingress.hasAllowlist).toBe(false);
    const loopbackReq = makeLoopbackTcpRequest({});
    expect(yield* serverAuth.resolveAuthenticatedInputTransport(loopbackReq)).toBe("direct_local");

    const forwardedLoopbackReq = makeLoopbackTcpRequest({
      "x-forwarded-for": OWNER_TAILNET_IP,
      "tailscale-user-login": OWNER_LOGIN,
    });
    expect(yield* serverAuth.resolveDirectOwnerTransport(forwardedLoopbackReq)).toBe(
      "direct_tailscale",
    );
    expect(yield* serverAuth.resolveAuthenticatedInputTransport(forwardedLoopbackReq)).toBe(
      undefined,
    );

    const denied = yield* serverAuth
      .createTailscaleOwnerBrowserSession(forwardedLoopbackReq, { deviceType: "desktop" })
      .pipe(Effect.flip);
    expect(denied._tag).toBe("ServerAuthInvalidCredentialError");
  }).pipe(
    Effect.provide(
      makeHarnessLayer({
        config: { ownerTailscaleIdentitiesPath: undefined },
        allowlist: { status: "missing" },
      }),
    ),
  ),
);
