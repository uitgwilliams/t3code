// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise real Node HTTP and Unix sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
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
  type ManagedPolicyDocument,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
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
  readonly managedPolicy?: ManagedPolicyDocument;
}) => {
  const configLayer = makeServerConfigLayer({
    ownerTailscaleIdentitiesPath: ALLOWLIST_PATH,
    ...options?.config,
  });
  const managedPolicyLayer = ManagedPolicy.layerTest(options?.managedPolicy);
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
    Layer.provide(managedPolicyLayer),
  );
  const authLayer = Layer.effect(EnvironmentAuth.EnvironmentAuth, EnvironmentAuth.make).pipe(
    Layer.provideMerge(ingressLayer),
    Layer.provideMerge(PairingGrantStore.layer),
    Layer.provideMerge(SessionStore.layer),
    Layer.provideMerge(EnvironmentAuthPolicy.layer),
    Layer.provide(managedPolicyLayer),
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

const withStatOverrides = (
  stat: NodeFS.Stats,
  overrides: { readonly uid?: number; readonly perms?: number; readonly ino?: number },
): NodeFS.Stats =>
  Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as NodeFS.Stats, stat, {
    ...(overrides.uid === undefined ? {} : { uid: overrides.uid }),
    ...(overrides.perms === undefined ? {} : { mode: (stat.mode & ~0o7777) | overrides.perms }),
    ...(overrides.ino === undefined ? {} : { ino: overrides.ino }),
  });

const spyTrustedAncestorsUpTo = (trustedDir: string) => {
  const realLstat = NodeFS.promises.lstat.bind(NodeFS.promises);
  const normalizedDir = NodePath.normalize(trustedDir);
  return vi.spyOn(NodeFS.promises, "lstat").mockImplementation((async (p: NodeFS.PathLike) => {
    const st = await realLstat(p);
    const pathStr = NodePath.normalize(String(p));
    if (
      pathStr === normalizedDir ||
      normalizedDir.startsWith(pathStr === "/" ? "/" : `${pathStr}/`)
    ) {
      return withStatOverrides(st, { uid: 0, perms: 0o755 });
    }
    return st;
  }) as typeof NodeFS.promises.lstat);
};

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
      const platform = yield* HostProcess.Platform;
      if (platform !== "linux") {
        return;
      }
      const reader = yield* TailscaleOwnerIngress.TailscaleOwnerAllowlistReader;
      const rawDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-allowlist-")),
      );
      const dir = yield* Effect.promise(() => NodeFSP.realpath(rawDir));
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const realFile = NodePath.join(dir, "real.json");
      const linkFile = NodePath.join(dir, "link.json");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(realFile, VALID_ALLOWLIST_JSON, { mode: 0o644 }),
      );
      yield* Effect.promise(() => NodeFSP.symlink(realFile, linkFile));

      using _trustedPrefix = spyTrustedAncestorsUpTo(dir);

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

      // 2. Exchanging a CLI pairing token with DPoP over verified Tailscale ingress mints ownerUi
      //    even when Tailscale Serve rewrites Host to localhost and carries public host in X-Forwarded-Host.
      const dpopKey = makeDpopKey();
      const pairing = yield* serverAuth.issueStartupPairingCredential();
      const publicOrigin = "https://uit-gwserver.tail123b6.ts.net";
      const tokenUrl = `${publicOrigin}/oauth/token`;
      const now = yield* DateTime.now;
      const proof = dpopKey.sign({
        method: "POST",
        url: tokenUrl,
        token: pairing.credential,
        iat: Math.floor(now.epochMilliseconds / 1000),
      });
      const tokenReq = HttpServerRequest.fromWeb(
        Object.assign(
          new Request("http://localhost/oauth/token", {
            method: "POST",
            headers: {
              host: "localhost",
              "content-type": "application/x-www-form-urlencoded",
              dpop: proof,
              "x-forwarded-for": OWNER_TAILNET_IP,
              "x-forwarded-proto": "https",
              "x-forwarded-host": "uit-gwserver.tail123b6.ts.net",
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

      // 3. Authenticated DPoP HTTP call (websocket-ticket) and DPoP WebSocket upgrade also succeed with Serve's Host rewrite.
      const wsTicketProof = dpopKey.sign({
        method: "POST",
        url: `${publicOrigin}/api/auth/websocket-ticket`,
        token: tokenBody!.access_token,
        iat: Math.floor(now.epochMilliseconds / 1000),
      });
      const wsTicketReq = HttpServerRequest.fromWeb(
        Object.assign(
          new Request("http://localhost/api/auth/websocket-ticket", {
            method: "POST",
            headers: {
              host: "localhost",
              authorization: `DPoP ${tokenBody!.access_token}`,
              dpop: wsTicketProof,
              "x-forwarded-for": OWNER_TAILNET_IP,
              "x-forwarded-proto": "https",
              "x-forwarded-host": "uit-gwserver.tail123b6.ts.net",
              "tailscale-user-login": OWNER_LOGIN,
              "user-agent": "Mozilla/5.0 Electron/34.0.0",
            },
          }),
          { socket },
        ),
      );
      const wsTicketRes = yield* invokeRoute(wsTicketReq);
      expect(wsTicketRes.status).toBe(200);
      const wsTicketBody =
        wsTicketRes.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(wsTicketRes.body.body)) as { ticket: string })
          : undefined;
      expect(wsTicketBody?.ticket).toBeDefined();

      const wsUpgradeProof = dpopKey.sign({
        method: "GET",
        url: `${publicOrigin}/ws`,
        token: wsTicketBody!.ticket,
        iat: Math.floor(now.epochMilliseconds / 1000),
      });
      const wsUpgradeReq = HttpServerRequest.fromWeb(
        Object.assign(
          new Request(
            `http://localhost/ws?wsTicket=${encodeURIComponent(wsTicketBody!.ticket)}&dpop=${encodeURIComponent(wsUpgradeProof)}`,
            {
              method: "GET",
              headers: {
                host: "localhost",
                "x-forwarded-for": OWNER_TAILNET_IP,
                "x-forwarded-proto": "https",
                "x-forwarded-host": "uit-gwserver.tail123b6.ts.net",
                "tailscale-user-login": OWNER_LOGIN,
                "user-agent": "Mozilla/5.0 Electron/34.0.0",
              },
            },
          ),
          { socket },
        ),
      );
      const wsSession = yield* serverAuth.authenticateWebSocketUpgrade(wsUpgradeReq, "rpc");
      expect(wsSession.sessionId).toBe(dpopSession.sessionId);

      // 4. Loopback TCP MUST NOT honor X-Forwarded-Host for DPoP htu.
      const tcpPairing = yield* serverAuth.issueStartupPairingCredential();
      const tcpProof = dpopKey.sign({
        method: "POST",
        url: tokenUrl,
        token: tcpPairing.credential,
        iat: Math.floor(now.epochMilliseconds / 1000),
      });
      const tcpSpoofedReq = HttpServerRequest.fromWeb(
        Object.assign(
          new Request("http://localhost/oauth/token", {
            method: "POST",
            headers: {
              host: "localhost",
              "content-type": "application/x-www-form-urlencoded",
              dpop: tcpProof,
              "x-forwarded-for": OWNER_TAILNET_IP,
              "x-forwarded-proto": "https",
              "x-forwarded-host": "uit-gwserver.tail123b6.ts.net",
              "tailscale-user-login": OWNER_LOGIN,
              "user-agent": "Mozilla/5.0 Electron/34.0.0",
            },
            body: new URLSearchParams({
              grant_type: AuthTokenExchangeGrantType,
              subject_token: tcpPairing.credential,
              subject_token_type: AuthEnvironmentBootstrapTokenType,
              requested_token_type: AuthAccessTokenType,
            }).toString(),
          }),
          {
            remoteAddress: "127.0.0.1",
            socket: { remoteAddress: "127.0.0.1" },
          },
        ),
      );
      const tcpSpoofedRes = yield* invokeRoute(tcpSpoofedReq);
      expect(tcpSpoofedRes.status).toBe(401);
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

const LOCAL_ONLY_POLICY: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { clients: ["desktop", "local-browser"] },
};

it.effect(
  "refuses to bind unix listener or promote pairing sessions under a local-only managed policy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-policy-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const socketPath = NodePath.join(dir, "serve.sock");
        const targetServer = NodeHttp.createServer((_req, res) => res.end("ok"));

        // Must refuse to bind the unix listener under a local-only policy.
        const unixServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
          targetServer,
          socketPath,
          ingress,
        );
        expect(unixServer).toBeUndefined();

        // Ordinary browser & token pairing upgrades must not promote to ownerUi under local-only policy.
        const socket = dummySocket();
        expect(ingress.acceptUnixSocket(socket)).toBe(false);
        const request = makeMockUnixRequest({
          socket,
          headers: {
            "x-forwarded-for": OWNER_TAILNET_IP,
            "x-forwarded-proto": "https",
            "tailscale-user-login": OWNER_LOGIN,
            "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
          },
        });
        const startupBrowser = yield* serverAuth.issueStartupPairingCredential();
        const browserRes = yield* serverAuth.createBrowserSession(
          startupBrowser.credential,
          { deviceType: "desktop" },
          undefined,
          { request },
        );
        const browserSession = yield* sessions.verify(browserRes.sessionToken);
        expect(browserSession.provenance?.ownerAncestryVerified).toBe(false);

        const startupToken = yield* serverAuth.issueStartupPairingCredential();
        const tokenRes = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          startupToken.credential,
          undefined,
          { deviceType: "desktop" },
          { request },
        );
        const tokenSession = yield* sessions.verify(tokenRes.access_token);
        expect(tokenSession.provenance?.ownerAncestryVerified).toBe(false);
      }),
    ).pipe(Effect.provide(makeHarnessLayer({ managedPolicy: LOCAL_ONLY_POLICY }))),
);

it.effect("refuses to bind unix listener when allowlist is missing or unusable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-noallow-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const socketPath = NodePath.join(dir, "serve.sock");
      const targetServer = NodeHttp.createServer((_req, res) => res.end("ok"));

      expect(ingress.hasAllowlist).toBe(false);
      const unixServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
        targetServer,
        socketPath,
        ingress,
      );
      expect(unixServer).toBeUndefined();
    }),
  ).pipe(Effect.provide(makeHarnessLayer({ allowlist: { status: "missing" } }))),
);

it.effect(
  "revokes existing tailscale-owner and upgraded sessions when local-only managed policy rolls out",
  () =>
    Effect.gen(function* () {
      const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;

      const socket = dummySocket();
      expect(ingress.acceptUnixSocket(socket)).toBe(true);
      const request = makeMockUnixRequest({
        socket,
        headers: {
          "x-forwarded-for": OWNER_TAILNET_IP,
          "x-forwarded-proto": "https",
          "tailscale-user-login": OWNER_LOGIN,
          "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
        },
      });

      const directOwner = yield* serverAuth.createTailscaleOwnerBrowserSession(request, {
        deviceType: "desktop",
      });
      const directVerified = yield* sessions.verify(directOwner.sessionToken);

      const startupLink = yield* serverAuth.issueStartupPairingCredential();
      const upgraded = yield* serverAuth.createBrowserSession(
        startupLink.credential,
        { deviceType: "desktop" },
        undefined,
        { request },
      );
      const upgradedVerified = yield* sessions.verify(upgraded.sessionToken);

      const localStartup = yield* sessions.issue({
        subject: EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
        client: { deviceType: "desktop", ipAddress: "127.0.0.1" },
      });

      // Re-run EnvironmentAuth.make under a local-only policy (simulating policy rollout on restart).
      yield* EnvironmentAuth.make.pipe(Effect.provide(ManagedPolicy.layerTest(LOCAL_ONLY_POLICY)));

      const activeIds = (yield* sessions.listActive()).map((s) => s.sessionId);
      expect(activeIds).not.toContain(directVerified.sessionId);
      expect(activeIds).not.toContain(upgradedVerified.sessionId);
      expect(activeIds).toContain(localStartup.sessionId);
    }).pipe(Effect.provide(makeHarnessLayer())),
);

it.effect("rejects a non-root LocalAPI WhoIs socket peer via SO_PEERCRED", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform !== "linux" || process.getuid?.() === 0) {
        return;
      }
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-whois-peer-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const fakeLocalApiSocket = NodePath.join(dir, "fake-tailscaled.sock");
      const fakeServer = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            Node: { StableID: OWNER_NODE_ID, Tags: null },
            UserProfile: { LoginName: OWNER_LOGIN },
          }),
        );
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            fakeServer.once("error", reject);
            fakeServer.listen(fakeLocalApiSocket, () => resolve());
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => fakeServer.close(() => resolve()))),
      );

      const whoIs = yield* Effect.gen(function* () {
        const client = yield* TailscaleOwnerIngress.TailscaleWhoIsClient;
        return yield* client.lookup(OWNER_TAILNET_IP);
      }).pipe(
        Effect.provide(
          TailscaleOwnerIngress.layerTailscaleWhoIsClient.pipe(
            Layer.provide(TailscaleOwnerIngress.layerPeerCredentialReader),
            Layer.provide(
              makeServerConfigLayer({
                tailscaleLocalApiSocketPath: fakeLocalApiSocket,
              }),
            ),
          ),
        ),
      );
      expect(whoIs).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects a FIFO allowlist without stalling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform !== "linux") {
        return;
      }
      const reader = yield* TailscaleOwnerIngress.TailscaleOwnerAllowlistReader;
      const rawDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-allowlist-fifo-")),
      );
      const dir = yield* Effect.promise(() => NodeFSP.realpath(rawDir));
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const fifoPath = NodePath.join(dir, "allowlist.fifo");
      NodeChildProcess.execFileSync("mkfifo", [fifoPath]);

      using _trustedPrefix = spyTrustedAncestorsUpTo(dir);

      const fifoOutcome = yield* reader.readFile(fifoPath);
      expect(fifoOutcome).toEqual({ status: "rejected", reason: "not-a-file" });
    }),
  ).pipe(Effect.provide(TailscaleOwnerIngress.layerTailscaleOwnerAllowlistReader)),
);

it.effect(
  "rejects ancestor symlinks, permission-denied files, and non-root files in allowlist reader",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform !== "linux") {
          return;
        }
        const reader = yield* TailscaleOwnerIngress.TailscaleOwnerAllowlistReader;
        const rawDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-allowlist-hard-")),
        );
        const dir = yield* Effect.promise(() => NodeFSP.realpath(rawDir));
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        // 1. Ancestor symlink must be rejected.
        const realSubdir = NodePath.join(dir, "real-sub");
        const linkSubdir = NodePath.join(dir, "link-sub");
        yield* Effect.promise(() => NodeFSP.mkdir(realSubdir, { mode: 0o755 }));
        const nestedFile = NodePath.join(realSubdir, "allowlist.json");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(nestedFile, VALID_ALLOWLIST_JSON, { mode: 0o644 }),
        );
        yield* Effect.promise(() => NodeFSP.symlink(realSubdir, linkSubdir));

        using _trustedPrefix = spyTrustedAncestorsUpTo(dir);

        const ancestorSymlinkOutcome = yield* reader.readFile(
          NodePath.join(linkSubdir, "allowlist.json"),
        );
        expect(ancestorSymlinkOutcome).toEqual({ status: "rejected", reason: "symlink" });

        // 2. Permission-denied file must be rejected cleanly (only meaningful when non-root).
        if (process.getuid?.() !== 0) {
          const unreadableFile = NodePath.join(dir, "unreadable.json");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(unreadableFile, VALID_ALLOWLIST_JSON, { mode: 0o000 }),
          );
          const permDeniedOutcome = yield* reader.readFile(unreadableFile);
          expect(permDeniedOutcome).toEqual({ status: "rejected", reason: "permission-denied" });
        }

        // 3. Non-root ancestor directory and regular non-root file must be rejected when non-root.
        if (process.getuid?.() !== 0) {
          const nonRootAncestorOutcome = yield* reader.readFile(nestedFile);
          expect(nonRootAncestorOutcome).toEqual({
            status: "rejected",
            reason: "ancestor-not-root-owned",
          });

          const nonRootFile = NodePath.join(dir, "non-root.json");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(nonRootFile, VALID_ALLOWLIST_JSON, { mode: 0o644 }),
          );
          const nonRootOutcome = yield* reader.readFile(nonRootFile);
          expect(nonRootOutcome).toEqual({ status: "rejected", reason: "not-root-owned" });
        }
      }),
    ).pipe(Effect.provide(TailscaleOwnerIngress.layerTailscaleOwnerAllowlistReader)),
);

it.effect(
  "does not expose raw Tailscale login or tailnet IP in session metadata, Connections listing, or workflow attribution",
  () =>
    Effect.gen(function* () {
      const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;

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

      // 1. Direct owner bootstrap with no allowlist label and no input label uses a neutral default.
      const direct = yield* serverAuth.createTailscaleOwnerBrowserSession(request, {
        deviceType: "desktop",
        os: "macOS",
        browser: "Chrome",
      });
      const directVerified = yield* sessions.verify(direct.sessionToken);

      // 2. Upgraded browser session from startup link.
      const startupBrowser = yield* serverAuth.issueStartupPairingCredential();
      yield* serverAuth.createBrowserSession(
        startupBrowser.credential,
        { deviceType: "desktop", os: "macOS", browser: "Chrome" },
        undefined,
        { request },
      );

      // 3. Upgraded access token from startup link.
      const startupToken = yield* serverAuth.issueStartupPairingCredential();
      yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        startupToken.credential,
        undefined,
        { deviceType: "desktop", os: "macOS" },
        { request },
      );

      const listed = yield* serverAuth.listClientSessions(directVerified.sessionId);
      expect(listed).toHaveLength(3);
      for (const item of listed) {
        expect(item.client.ipAddress).toBeUndefined();
        const workflowLabel = EnvironmentAuth.clientSessionLabel(item.client);
        expect(workflowLabel).not.toContain(OWNER_LOGIN);
        expect(workflowLabel).not.toContain(OWNER_TAILNET_IP);
      }
      const directListed = listed.find((s) => s.sessionId === directVerified.sessionId);
      expect(directListed?.client.label).toBe("Tailscale owner");
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain(OWNER_LOGIN);
      expect(serialized).not.toContain(OWNER_NODE_ID);
      expect(serialized).not.toContain(OWNER_TAILNET_IP);
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          allowlist: {
            status: "found",
            file: {
              uid: 0,
              mode: 0o100644,
              isFile: true,
              content: JSON.stringify({
                version: 1,
                owners: [{ nodeId: OWNER_NODE_ID, userLogin: OWNER_LOGIN }],
              }),
            },
          },
        }),
      ),
    ),
);

it.effect("performs at most one WhoIs lookup per request across repeated transport checks", () =>
  Effect.gen(function* () {
    let lookupCalls = 0;
    const countingWhoIsLayer = Layer.succeed(TailscaleOwnerIngress.TailscaleWhoIsClient, {
      lookup: (ip) =>
        Effect.sync(() => {
          lookupCalls += 1;
          return defaultWhoIs[ip];
        }),
    });
    const configLayer = makeServerConfigLayer({ ownerTailscaleIdentitiesPath: ALLOWLIST_PATH });
    const managedPolicyLayer = ManagedPolicy.layerTest();
    const ingressLayer = TailscaleOwnerIngress.layerBase.pipe(
      Layer.provide(
        makeAllowlistReader({
          status: "found",
          file: { uid: 0, mode: 0o100644, isFile: true, content: VALID_ALLOWLIST_JSON },
        }),
      ),
      Layer.provide(countingWhoIsLayer),
      Layer.provide(makePeerCredReader({ supported: true, uid: 0 })),
      Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provide(managedPolicyLayer),
    );
    const authLayer = Layer.effect(EnvironmentAuth.EnvironmentAuth, EnvironmentAuth.make).pipe(
      Layer.provideMerge(ingressLayer),
      Layer.provideMerge(PairingGrantStore.layer),
      Layer.provideMerge(SessionStore.layer),
      Layer.provideMerge(EnvironmentAuthPolicy.layer),
      Layer.provide(managedPolicyLayer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provideMerge(configLayer),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
    );

    yield* Effect.gen(function* () {
      const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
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
      expect(yield* serverAuth.resolveDirectOwnerTransport(request)).toBe("tailscale_verified");
      expect(yield* serverAuth.resolveAuthenticatedInputTransport(request)).toBe(
        "tailscale_verified",
      );
      expect((yield* ingress.verifyAllowlistedOwner(request))?.nodeId).toBe(OWNER_NODE_ID);
      expect(lookupCalls).toBe(1);
    }).pipe(Effect.provide(authLayer));
  }),
);

it.effect(
  "handles WhoIs non-200, malformed, truncated, and trickling-timeout responses cleanly",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-whois-errs-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const socketPath = NodePath.join(dir, "mock-localapi.sock");
        let mode: "ok" | "non-200" | "malformed" | "truncated" | "trickle" = "ok";

        const server = NodeHttp.createServer((_req, res) => {
          if (mode === "ok") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                Node: { StableID: OWNER_NODE_ID, Tags: null },
                UserProfile: { LoginName: OWNER_LOGIN },
              }),
            );
            return;
          }
          if (mode === "non-200") {
            res.writeHead(500);
            res.end("internal error");
            return;
          }
          if (mode === "malformed") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{not valid json");
            return;
          }
          if (mode === "truncated") {
            res.writeHead(200, {
              "content-type": "application/json",
              "content-length": "500",
            });
            res.write('{"Node":{"StableID":"nPartial"');
            res.socket?.destroy();
            return;
          }
          // Trickle chunks continuously to verify the single total deadline cancels it.
          res.writeHead(200, { "content-type": "application/json" });
          res.write(" ");
          // oxlint-disable-next-line effecttsgo/global-timers -- Fake HTTP server trickles chunks on a real socket to test total WhoIs deadline.
          const trickle = setInterval(() => {
            if (!res.destroyed) {
              res.write(" ");
            }
          }, 15);
          res.on("close", () => clearInterval(trickle));
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(socketPath, () => resolve());
            }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );

        const clientLayer = Layer.effect(
          TailscaleOwnerIngress.TailscaleWhoIsClient,
          TailscaleOwnerIngress.makeTailscaleWhoIsClientWithOptions({ timeoutMs: 80 }),
        ).pipe(
          Layer.provide(makePeerCredReader({ supported: true, uid: 0 })),
          Layer.provide(makeServerConfigLayer({ tailscaleLocalApiSocketPath: socketPath })),
        );

        yield* Effect.gen(function* () {
          const client = yield* TailscaleOwnerIngress.TailscaleWhoIsClient;

          mode = "ok";
          expect(yield* client.lookup(OWNER_TAILNET_IP)).toEqual({
            nodeId: OWNER_NODE_ID,
            userLogin: OWNER_LOGIN,
            tags: [],
          });

          mode = "non-200";
          expect(yield* client.lookup(OWNER_TAILNET_IP)).toBeUndefined();

          mode = "malformed";
          expect(yield* client.lookup(OWNER_TAILNET_IP)).toBeUndefined();

          mode = "truncated";
          expect(yield* client.lookup(OWNER_TAILNET_IP)).toBeUndefined();

          mode = "trickle";
          expect(yield* client.lookup(OWNER_TAILNET_IP)).toBeUndefined();
        }).pipe(Effect.provide(clientLayer));

        // Non-root mocked peer must be rejected even on non-Linux or when tests run as root.
        mode = "ok";
        const untrustedPeerLayer = Layer.effect(
          TailscaleOwnerIngress.TailscaleWhoIsClient,
          TailscaleOwnerIngress.makeTailscaleWhoIsClientWithOptions({ timeoutMs: 200 }),
        ).pipe(
          Layer.provide(makePeerCredReader({ supported: true, uid: 1000 })),
          Layer.provide(makeServerConfigLayer({ tailscaleLocalApiSocketPath: socketPath })),
        );
        const rejected = yield* Effect.flatMap(
          TailscaleOwnerIngress.TailscaleWhoIsClient,
          (client) => client.lookup(OWNER_TAILNET_IP),
        ).pipe(Effect.provide(untrustedPeerLayer));
        expect(rejected).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses to replace an active Unix listener and only unlinks the socket identity it bound",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-live-sock-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const liveSocketPath = NodePath.join(dir, "live.sock");

        // 1. Start a live listener and ensure attachTailscaleOwnerUnixServer refuses to clobber it.
        const existingServer = NodeHttp.createServer((_req, res) => {
          res.writeHead(200);
          res.end("existing");
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              existingServer.once("error", reject);
              existingServer.listen(liveSocketPath, () => resolve());
            }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(
            () => new Promise<void>((resolve) => existingServer.close(() => resolve())),
          ),
        );

        const secondTarget = NodeHttp.createServer((_req, res) => res.end("second"));
        const refused = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
          secondTarget,
          liveSocketPath,
          ingress,
        );
        expect(refused).toBeUndefined();

        // The original listener must still be alive and answering requests.
        const body = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              const req = NodeHttp.request({ socketPath: liveSocketPath, path: "/" }, (res) => {
                const chunks: Array<Buffer> = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
              });
              req.on("error", reject);
              req.end();
            }),
        );
        expect(body).toBe("existing");

        // 2. Shutdown cleanup must not unlink a replacement socket with a different inode.
        const replaceablePath = NodePath.join(dir, "replaceable.sock");
        const replacementServer = NodeHttp.createServer((_req, res) => res.end("replacement"));
        yield* Effect.addFinalizer(() =>
          Effect.promise(
            () => new Promise<void>((resolve) => replacementServer.close(() => resolve())),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
              secondTarget,
              replaceablePath,
              ingress,
            );
            expect(first).toBeDefined();

            // Replace the socket path with a new listener (new inode) before first's finalizer runs.
            yield* Effect.promise(() => NodeFSP.unlink(replaceablePath));
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve, reject) => {
                  replacementServer.once("error", reject);
                  replacementServer.listen(replaceablePath, () => resolve());
                }),
            );
          }),
        );

        // Replacement socket must still exist after the first instance's scope closed.
        const replacementStat = yield* Effect.promise(() => NodeFSP.lstat(replaceablePath));
        expect(replacementStat.isSocket()).toBe(true);
      }),
    ).pipe(Effect.provide(makeHarnessLayer({ peerCred: { supported: true, uid: 0 } }))),
);

it.effect(
  "enforces trusted root-owned non-writable ancestors and required procfs verification for allowlist reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform !== "linux") {
          return;
        }
        const reader = yield* TailscaleOwnerIngress.TailscaleOwnerAllowlistReader;

        // 0. Real world-writable /tmp ancestor is rejected without any mocks.
        const realTmpOutcome = yield* reader.readFile("/tmp/t3-untrusted-allowlist.json");
        expect(realTmpOutcome).toEqual({
          status: "rejected",
          reason: "ancestor-writable-by-group-or-other",
        });

        const rawDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-allowlist-trust-")),
        );
        const dir = yield* Effect.promise(() => NodeFSP.realpath(rawDir));
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const allowlistFile = NodePath.join(dir, "owner.json");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(allowlistFile, VALID_ALLOWLIST_JSON, { mode: 0o644 }),
        );

        const realLstat = NodeFS.promises.lstat.bind(NodeFS.promises);
        const realOpen = NodeFS.promises.open.bind(NodeFS.promises);
        const realReadlink = NodeFS.promises.readlink.bind(NodeFS.promises);

        let dirUid = 0;
        let dirPerms = 0o755;
        let failProcfs = false;
        let fdInoOffset = 0;

        using _lstatSpy = vi.spyOn(NodeFS.promises, "lstat").mockImplementation((async (
          p: NodeFS.PathLike,
        ) => {
          const st = await realLstat(p);
          const pathStr = String(p);
          if (pathStr === allowlistFile) {
            return withStatOverrides(st, { uid: 0, perms: 0o644 });
          }
          if (pathStr === dir) {
            return withStatOverrides(st, { uid: dirUid, perms: dirPerms });
          }
          if (allowlistFile.startsWith(pathStr === "/" ? "/" : `${pathStr}/`)) {
            return withStatOverrides(st, { uid: 0, perms: 0o755 });
          }
          return st;
        }) as typeof NodeFS.promises.lstat);

        using _openSpy = vi.spyOn(NodeFS.promises, "open").mockImplementation((async (
          p: NodeFS.PathLike,
          flags?: string | number,
        ) => {
          const handle = await realOpen(p, flags);
          if (String(p) !== allowlistFile) {
            return handle;
          }
          const realStat = handle.stat.bind(handle);
          handle.stat = (async () => {
            const st = await realStat();
            return withStatOverrides(st, {
              uid: 0,
              perms: 0o644,
              ino: st.ino + fdInoOffset,
            });
          }) as typeof handle.stat;
          return handle;
        }) as typeof NodeFS.promises.open);

        using _readlinkSpy = vi.spyOn(NodeFS.promises, "readlink").mockImplementation((async (
          p: NodeFS.PathLike,
        ) => {
          if (failProcfs && String(p).startsWith("/proc/self/fd/")) {
            throw Object.assign(new Error("ENOENT: no procfs"), { code: "ENOENT" });
          }
          return realReadlink(p);
        }) as typeof NodeFS.promises.readlink);

        // 1. Group-writable ancestor directory must be rejected.
        dirUid = 0;
        dirPerms = 0o775;
        failProcfs = false;
        fdInoOffset = 0;
        const groupWritableAncestor = yield* reader.readFile(allowlistFile);
        expect(groupWritableAncestor).toEqual({
          status: "rejected",
          reason: "ancestor-writable-by-group-or-other",
        });

        // 2. World-writable ancestor directory must be rejected.
        dirPerms = 0o777;
        const worldWritableAncestor = yield* reader.readFile(allowlistFile);
        expect(worldWritableAncestor).toEqual({
          status: "rejected",
          reason: "ancestor-writable-by-group-or-other",
        });

        // 3. Non-root-owned ancestor directory must be rejected.
        dirUid = 1000;
        dirPerms = 0o755;
        const nonRootAncestor = yield* reader.readFile(allowlistFile);
        expect(nonRootAncestor).toEqual({
          status: "rejected",
          reason: "ancestor-not-root-owned",
        });

        // 4. Missing/unavailable procfs verification must fail closed (reject).
        dirUid = 0;
        dirPerms = 0o755;
        failProcfs = true;
        const noProcfs = yield* reader.readFile(allowlistFile);
        expect(noProcfs).toEqual({
          status: "rejected",
          reason: "procfs-unavailable",
        });

        // 5. Opened fd dev/ino mismatch against final lstat must be rejected.
        failProcfs = false;
        fdInoOffset = 1;
        const inoMismatch = yield* reader.readFile(allowlistFile);
        expect(inoMismatch).toEqual({
          status: "rejected",
          reason: "path-changed",
        });

        // 6. Trusted root-owned non-writable ancestors + matching procfs + matching dev/ino succeeds.
        fdInoOffset = 0;
        const trusted = yield* reader.readFile(allowlistFile);
        expect(trusted.status).toBe("found");
      }),
    ).pipe(Effect.provide(TailscaleOwnerIngress.layerTailscaleOwnerAllowlistReader)),
);

it.effect(
  "refuses stale existing sockets untouched and refuses long socket paths without direct-bind fallback",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-stale-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        // 1. Create a genuine stale Unix socket inode (no live listener, ECONNREFUSED on connect).
        const transientPath = NodePath.join(dir, "tmp.sock");
        const stalePath = NodePath.join(dir, "stale.sock");
        const tmpServer = NodeNet.createServer();
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              tmpServer.once("error", reject);
              tmpServer.listen(transientPath, () => resolve());
            }),
        );
        yield* Effect.promise(() => NodeFSP.link(transientPath, stalePath));
        yield* Effect.promise(
          () => new Promise<void>((resolve) => tmpServer.close(() => resolve())),
        );
        const staleBefore = yield* Effect.promise(() => NodeFSP.lstat(stalePath));
        expect(staleBefore.isSocket()).toBe(true);

        const targetServer = NodeHttp.createServer((_req, res) => res.end("ok"));
        const staleResult = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
          targetServer,
          stalePath,
          ingress,
        );
        expect(staleResult).toBeUndefined();

        // The stale socket must remain untouched on disk (exact same dev/ino).
        const staleAfter = yield* Effect.promise(() => NodeFSP.lstat(stalePath));
        expect(staleAfter.isSocket()).toBe(true);
        expect(staleAfter.dev).toBe(staleBefore.dev);
        expect(staleAfter.ino).toBe(staleBefore.ino);

        // 2. Long socket path whose private staging path would exceed sun_path must be refused
        //    rather than falling back to a direct bind at the public path.
        const padLength = Math.max(1, 91 - Buffer.byteLength(dir));
        const longDir = NodePath.join(dir, "d".repeat(padLength));
        yield* Effect.promise(() => NodeFSP.mkdir(longDir, { recursive: true }));
        const longSocketPath = NodePath.join(longDir, "s.sock");
        expect(Buffer.byteLength(longSocketPath)).toBeLessThanOrEqual(103);

        const longResult = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
          targetServer,
          longSocketPath,
          ingress,
        );
        expect(longResult).toBeUndefined();
        const longExists = yield* Effect.promise(() =>
          NodeFSP.lstat(longSocketPath)
            .then(() => true)
            .catch(() => false),
        );
        expect(longExists).toBe(false);
      }),
    ).pipe(Effect.provide(makeHarnessLayer({ peerCred: { supported: true, uid: 0 } }))),
);

it.effect(
  "publishes the Unix socket only with verified mode 0600 and aborts without publishing on chmod failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ingress = yield* TailscaleOwnerIngress.TailscaleOwnerIngress;
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ts-mode-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const targetServer = NodeHttp.createServer((_req, res) => res.end("ok"));

        // 1. chmod(0600) failure must abort cleanly without publishing the public socket name.
        const failedSocketPath = NodePath.join(dir, "no-publish.sock");
        const realChmod = NodeFS.promises.chmod.bind(NodeFS.promises);
        {
          using _chmodSpy = vi
            .spyOn(NodeFS.promises, "chmod")
            .mockImplementation(async (p, mode) => {
              if (mode === 0o600) {
                throw Object.assign(new Error("EPERM: chmod denied"), { code: "EPERM" });
              }
              return realChmod(p, mode);
            });
          const failedServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
            targetServer,
            failedSocketPath,
            ingress,
          );
          expect(failedServer).toBeUndefined();
        }
        const failedExists = yield* Effect.promise(() =>
          NodeFSP.lstat(failedSocketPath)
            .then(() => true)
            .catch(() => false),
        );
        expect(failedExists).toBe(false);

        // 2. If chmod does not actually produce mode 0600, lstat verification aborts without publishing.
        const unverifiedSocketPath = NodePath.join(dir, "unverified-mode.sock");
        const realLstat = NodeFS.promises.lstat.bind(NodeFS.promises);
        {
          using _lstatSpy = vi.spyOn(NodeFS.promises, "lstat").mockImplementation((async (
            p: NodeFS.PathLike,
          ) => {
            const st = await realLstat(p);
            if (String(p).endsWith("/s") && st.isSocket()) {
              return withStatOverrides(st, { perms: 0o660 });
            }
            return st;
          }) as typeof NodeFS.promises.lstat);
          const unverifiedServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
            targetServer,
            unverifiedSocketPath,
            ingress,
          );
          expect(unverifiedServer).toBeUndefined();
        }
        const unverifiedExists = yield* Effect.promise(() =>
          NodeFSP.lstat(unverifiedSocketPath)
            .then(() => true)
            .catch(() => false),
        );
        expect(unverifiedExists).toBe(false);

        // 3. Successful publish produces a mode-0600 socket and leaves no staging directory behind.
        const okSocketPath = NodePath.join(dir, "serve.sock");
        const okServer = yield* TailscaleOwnerIngress.attachTailscaleOwnerUnixServer(
          targetServer,
          okSocketPath,
          ingress,
        );
        expect(okServer).toBeDefined();
        const publishedStat = yield* Effect.promise(() => NodeFSP.lstat(okSocketPath));
        expect(publishedStat.isSocket()).toBe(true);
        expect(publishedStat.mode & 0o777).toBe(0o600);
        const entries = yield* Effect.promise(() => NodeFSP.readdir(dir));
        expect(entries).toEqual(["serve.sock"]);
      }),
    ).pipe(Effect.provide(makeHarnessLayer({ peerCred: { supported: true, uid: 0 } }))),
);
