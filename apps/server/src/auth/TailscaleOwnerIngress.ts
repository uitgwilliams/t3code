// oxlint-disable effecttsgo/node-builtin-import -- Linux SO_PEERCRED FFI, O_NOFOLLOW fstat, Tailscale LocalAPI unix HTTP, and dedicated unix HTTP listener require Node APIs.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import { TailscaleOwnerIdentityAllowlist, TrimmedNonEmptyString } from "@t3tools/contracts";
import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerConfig from "../config.ts";
import { deriveAuthClientMetadata } from "./utils.ts";

const DEFAULT_TAILSCALE_LOCALAPI_SOCKET = "/run/tailscale/tailscaled.sock";
const ALLOWLIST_MAX_BYTES = 64 * 1024;
const WHOIS_MAX_BYTES = 256 * 1024;
const WHOIS_TIMEOUT_MS = 2_000;
const LINUX_SOL_SOCKET = 1;
const LINUX_SO_PEERCRED = 17;
const UCRED_BYTE_LENGTH = 12;

// Linux architectures where SOL_SOCKET = 1 and SO_PEERCRED = 17 (asm-generic/socket.h).
const LINUX_GENERIC_SOCKET_ARCHES = new Set<string>([
  "x64",
  "arm64",
  "ia32",
  "arm",
  "riscv64",
  "s390x",
  "loong64",
]);

const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface UnixPeerCredentials {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
}

export class PeerCredentialReader extends Context.Service<
  PeerCredentialReader,
  {
    readonly supported: boolean;
    readonly read: (socket: NodeNet.Socket) => UnixPeerCredentials | undefined;
  }
>()("t3/auth/TailscaleOwnerIngress/PeerCredentialReader") {}

export interface TailscaleWhoIsIdentity {
  readonly nodeId: string;
  readonly userLogin: string;
  readonly tags: ReadonlyArray<string>;
}

export class TailscaleWhoIsClient extends Context.Service<
  TailscaleWhoIsClient,
  {
    readonly lookup: (ipAddress: string) => Effect.Effect<TailscaleWhoIsIdentity | undefined>;
  }
>()("t3/auth/TailscaleOwnerIngress/TailscaleWhoIsClient") {}

export interface AllowlistFileSnapshot {
  readonly uid: number;
  readonly mode: number;
  readonly isFile: boolean;
  readonly content: string;
}

export type AllowlistReadOutcome =
  | { readonly status: "found"; readonly file: AllowlistFileSnapshot }
  | { readonly status: "missing" }
  | { readonly status: "rejected"; readonly reason: string };

export class TailscaleOwnerAllowlistReader extends Context.Service<
  TailscaleOwnerAllowlistReader,
  {
    readonly readFile: (path: string) => Effect.Effect<AllowlistReadOutcome>;
  }
>()("t3/auth/TailscaleOwnerIngress/TailscaleOwnerAllowlistReader") {}

export interface VerifiedTailscaleRequest {
  readonly ipAddress: string;
  readonly nodeId: string;
  readonly userLogin: string;
  readonly allowlistedOwner: boolean;
  readonly matchedLabel?: string;
}

export class TailscaleOwnerIngress extends Context.Service<
  TailscaleOwnerIngress,
  {
    readonly hasAllowlist: boolean;
    readonly peerCredentialsSupported: boolean;
    readonly acceptUnixSocket: (socket: NodeNet.Socket) => boolean;
    readonly isVerifiedUnixSocket: (socket: unknown) => boolean;
    readonly verifyRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<VerifiedTailscaleRequest | undefined>;
    readonly verifyAllowlistedOwner: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<VerifiedTailscaleRequest | undefined>;
  }
>()("t3/auth/TailscaleOwnerIngress") {}

type LinuxGetsockoptFn = (
  fd: number,
  level: number,
  optname: number,
  optval: { pid: number; uid: number; gid: number },
  optlen: [number],
) => number;

let cachedLinuxGetsockopt: LinuxGetsockoptFn | null | undefined;

function loadLinuxGetsockopt(): LinuxGetsockoptFn | null {
  if (cachedLinuxGetsockopt !== undefined) {
    return cachedLinuxGetsockopt;
  }
  try {
    const koffi = requireForFfi("koffi") as typeof import("koffi");
    const libc = koffi.load(null);
    const Ucred = koffi.struct({
      pid: "int32",
      uid: "uint32",
      gid: "uint32",
    });
    const fn = libc.func("getsockopt", "int", [
      "int",
      "int",
      "int",
      koffi.out(koffi.pointer(Ucred)),
      koffi.inout(koffi.pointer("uint32")),
    ]) as LinuxGetsockoptFn;
    cachedLinuxGetsockopt = fn;
    return fn;
  } catch {
    cachedLinuxGetsockopt = null;
    return null;
  }
}

const makePeerCredentialReader = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  if (platform !== "linux" || !LINUX_GENERIC_SOCKET_ARCHES.has(arch)) {
    return PeerCredentialReader.of({
      supported: false,
      read: () => undefined,
    });
  }
  const getsockopt = loadLinuxGetsockopt();
  if (getsockopt === null) {
    yield* Effect.logWarning(
      "Could not load libc getsockopt(SO_PEERCRED); Tailscale Unix socket ingress is disabled.",
    );
    return PeerCredentialReader.of({
      supported: false,
      read: () => undefined,
    });
  }
  return PeerCredentialReader.of({
    supported: true,
    read: (socket) => {
      const handle = (socket as { readonly _handle?: { readonly fd?: unknown } })._handle;
      const fd = typeof handle?.fd === "number" ? handle.fd : -1;
      if (!Number.isInteger(fd) || fd < 0) {
        return undefined;
      }
      const cred = { pid: 0, uid: 0, gid: 0 };
      const len: [number] = [UCRED_BYTE_LENGTH];
      try {
        const rc = getsockopt(fd, LINUX_SOL_SOCKET, LINUX_SO_PEERCRED, cred, len);
        if (rc !== 0 || len[0] !== UCRED_BYTE_LENGTH) {
          return undefined;
        }
        return { pid: cred.pid, uid: cred.uid, gid: cred.gid };
      } catch {
        return undefined;
      }
    },
  });
});

export const layerPeerCredentialReader = Layer.effect(
  PeerCredentialReader,
  makePeerCredentialReader,
);

const TailscaleWhoIsResponse = Schema.Struct({
  Node: Schema.Struct({
    StableID: TrimmedNonEmptyString,
    Tags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  }),
  UserProfile: Schema.Struct({
    LoginName: TrimmedNonEmptyString,
  }),
});
const decodeWhoIsResponse = Schema.decodeUnknownSync(Schema.fromJsonString(TailscaleWhoIsResponse));

const queryLocalApiWhoIs = (
  socketPath: string,
  ipAddress: string,
): Promise<TailscaleWhoIsIdentity | undefined> =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (value: TailscaleWhoIsIdentity | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = NodeHttp.request(
      {
        socketPath,
        path: `/localapi/v0/whois?addr=${encodeURIComponent(ipAddress)}`,
        method: "GET",
        headers: { Host: "local-tailscaled.sock" },
        timeout: WHOIS_TIMEOUT_MS,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(undefined);
          return;
        }
        const chunks: Array<Buffer> = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > WHOIS_MAX_BYTES) {
            res.destroy();
            finish(undefined);
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => finish(undefined));
        res.on("end", () => {
          try {
            const decoded = decodeWhoIsResponse(Buffer.concat(chunks).toString("utf8"));
            finish({
              nodeId: decoded.Node.StableID,
              userLogin: decoded.UserProfile.LoginName,
              tags: decoded.Node.Tags ?? [],
            });
          } catch {
            finish(undefined);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(undefined);
    });
    req.on("error", () => finish(undefined));
    req.end();
  });

const makeTailscaleWhoIsClient = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const socketPath = config.tailscaleLocalApiSocketPath ?? DEFAULT_TAILSCALE_LOCALAPI_SOCKET;
  const lookup = Effect.fn("TailscaleWhoIsClient.lookup")(function* (ipAddress: string) {
    if (NodeNet.isIP(ipAddress) === 0) {
      return undefined;
    }
    return yield* Effect.promise(() => queryLocalApiWhoIs(socketPath, ipAddress));
  });
  return TailscaleWhoIsClient.of({ lookup });
});

const layerTailscaleWhoIsClient = Layer.effect(TailscaleWhoIsClient, makeTailscaleWhoIsClient);

const readAllowlistFileNoFollow = async (path: string): Promise<AllowlistReadOutcome> => {
  const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
  let handle: NodeFS.promises.FileHandle | undefined;
  try {
    handle = await NodeFS.promises.open(path, NodeFS.constants.O_RDONLY | noFollow);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { status: "rejected", reason: "not-a-file" };
    }
    if (stat.size > ALLOWLIST_MAX_BYTES) {
      return { status: "rejected", reason: "too-large" };
    }
    const content = await handle.readFile({ encoding: "utf8" });
    return {
      status: "found",
      file: {
        uid: stat.uid,
        mode: stat.mode,
        isFile: true,
        content,
      },
    };
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    if (code === "ELOOP") {
      return { status: "rejected", reason: "symlink" };
    }
    return { status: "rejected", reason: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

export const layerTailscaleOwnerAllowlistReader = Layer.succeed(
  TailscaleOwnerAllowlistReader,
  TailscaleOwnerAllowlistReader.of({
    readFile: Effect.fn("TailscaleOwnerAllowlistReader.readFile")(function* (path: string) {
      return yield* Effect.promise(() => readAllowlistFileNoFollow(path));
    }),
  }),
);

const decodeAllowlistJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(TailscaleOwnerIdentityAllowlist),
);

interface NormalizedAllowlistEntry {
  readonly nodeId: string;
  readonly userLoginLower: string;
  readonly label?: string;
}

function readSocketFromRequest(request: HttpServerRequest.HttpServerRequest): unknown {
  const source = request.source;
  if (!source || typeof source !== "object") {
    return undefined;
  }
  const candidate = source as { readonly socket?: unknown };
  return candidate.socket;
}

function normalizeTailnetForwardedIp(headerValue: string | undefined): string | undefined {
  if (typeof headerValue !== "string") {
    return undefined;
  }
  const raw = headerValue.split(",").at(-1)?.trim();
  if (!raw || raw.length === 0) {
    return undefined;
  }
  const normalized = raw.startsWith("::ffff:") ? raw.slice("::ffff:".length) : raw;
  if (NodeNet.isIP(normalized) === 0) {
    return undefined;
  }
  return isSharedAddressSpaceHost(normalized) || isTailnetHost(normalized) ? normalized : undefined;
}

function hasDisallowedForwardingOrRelayHeaders(
  headers: HttpServerRequest.HttpServerRequest["headers"],
): boolean {
  return (
    headers["cf-ray"] !== undefined ||
    headers["cf-connecting-ip"] !== undefined ||
    headers["cf-visitor"] !== undefined ||
    headers.forwarded !== undefined ||
    headers.via !== undefined ||
    Object.keys(headers).some((name) => name.startsWith("x-t3-relay-"))
  );
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const peerCredentials = yield* PeerCredentialReader;
  const whoIsClient = yield* TailscaleWhoIsClient;
  const allowlistReader = yield* TailscaleOwnerAllowlistReader;

  let owners: ReadonlyArray<NormalizedAllowlistEntry> = [];
  const allowlistPath = config.ownerTailscaleIdentitiesPath?.trim();
  if (allowlistPath && allowlistPath.length > 0) {
    const outcome = yield* allowlistReader.readFile(allowlistPath);
    if (outcome.status === "rejected") {
      yield* Effect.logWarning("Ignoring Tailscale owner allowlist; failing closed.", {
        path: allowlistPath,
        reason: outcome.reason,
      });
    } else if (outcome.status === "found") {
      const { file } = outcome;
      if (platform === "win32") {
        yield* Effect.logWarning("Ignoring Tailscale owner allowlist; failing closed.", {
          path: allowlistPath,
          reason: "unsupported-platform",
        });
      } else if (!file.isFile) {
        yield* Effect.logWarning("Ignoring Tailscale owner allowlist; failing closed.", {
          path: allowlistPath,
          reason: "not-a-file",
        });
      } else if (file.uid !== 0) {
        yield* Effect.logWarning("Ignoring Tailscale owner allowlist; failing closed.", {
          path: allowlistPath,
          reason: "not-root-owned",
        });
      } else if ((file.mode & 0o022) !== 0) {
        yield* Effect.logWarning("Ignoring Tailscale owner allowlist; failing closed.", {
          path: allowlistPath,
          reason: "writable-by-group-or-other",
        });
      } else {
        const parsed = yield* decodeAllowlistJson(file.content).pipe(Effect.option);
        if (Option.isSome(parsed)) {
          owners = parsed.value.owners.map((entry) => ({
            nodeId: entry.nodeId,
            userLoginLower: entry.userLogin.toLowerCase(),
            ...(entry.label === undefined ? {} : { label: entry.label }),
          }));
          yield* Effect.logInfo("Loaded Tailscale owner allowlist.", {
            path: allowlistPath,
            count: owners.length,
          });
        } else {
          yield* Effect.logWarning("Ignoring Tailscale owner allowlist; failing closed.", {
            path: allowlistPath,
            reason: "invalid-format",
          });
        }
      }
    }
  }

  const hasAllowlist = owners.length > 0;
  const verifiedSockets = new WeakMap<object, UnixPeerCredentials>();

  const acceptUnixSocket = (socket: NodeNet.Socket): boolean => {
    if (!peerCredentials.supported) {
      return false;
    }
    const cred = peerCredentials.read(socket);
    if (cred === undefined || cred.uid !== 0) {
      return false;
    }
    verifiedSockets.set(socket, cred);
    return true;
  };

  const isVerifiedUnixSocket = (socket: unknown): boolean =>
    typeof socket === "object" && socket !== null && verifiedSockets.has(socket);

  const verifyRequest = Effect.fn("TailscaleOwnerIngress.verifyRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.fn.Return<VerifiedTailscaleRequest | undefined> {
    if (!hasAllowlist) {
      return undefined;
    }
    const socket = readSocketFromRequest(request);
    if (!isVerifiedUnixSocket(socket)) {
      return undefined;
    }
    const headers = request.headers;
    if (hasDisallowedForwardingOrRelayHeaders(headers)) {
      return undefined;
    }
    if (deriveAuthClientMetadata({ request }).deviceType === "bot") {
      return undefined;
    }
    const ipAddress = normalizeTailnetForwardedIp(headers["x-forwarded-for"]);
    if (ipAddress === undefined) {
      return undefined;
    }
    const whoIs = yield* whoIsClient.lookup(ipAddress);
    if (whoIs === undefined) {
      return undefined;
    }
    const loginLower = whoIs.userLogin.trim().toLowerCase();
    if (whoIs.tags.length > 0 || loginLower.length === 0 || loginLower === "tagged-devices") {
      return undefined;
    }
    const headerLogin = headers["tailscale-user-login"];
    if (headerLogin !== undefined) {
      const normalizedHeaderLogin = headerLogin.trim().toLowerCase();
      if (normalizedHeaderLogin.length === 0 || normalizedHeaderLogin !== loginLower) {
        return undefined;
      }
    }
    const matched = owners.find(
      (entry) => entry.nodeId === whoIs.nodeId && entry.userLoginLower === loginLower,
    );
    return {
      ipAddress,
      nodeId: whoIs.nodeId,
      userLogin: whoIs.userLogin,
      allowlistedOwner: matched !== undefined,
      ...(matched?.label === undefined ? {} : { matchedLabel: matched.label }),
    };
  });

  const verifyAllowlistedOwner = Effect.fn("TailscaleOwnerIngress.verifyAllowlistedOwner")(
    function* (
      request: HttpServerRequest.HttpServerRequest,
    ): Effect.fn.Return<VerifiedTailscaleRequest | undefined> {
      const verified = yield* verifyRequest(request);
      return verified?.allowlistedOwner === true ? verified : undefined;
    },
  );

  return TailscaleOwnerIngress.of({
    hasAllowlist,
    peerCredentialsSupported: peerCredentials.supported,
    acceptUnixSocket,
    isVerifiedUnixSocket,
    verifyRequest,
    verifyAllowlistedOwner,
  });
});

export const layerBase = Layer.effect(TailscaleOwnerIngress, make);

export const layer = layerBase.pipe(
  Layer.provide(layerPeerCredentialReader),
  Layer.provide(layerTailscaleWhoIsClient),
  Layer.provide(layerTailscaleOwnerAllowlistReader),
);

const removeStaleSocketIfSafe = async (socketPath: string): Promise<boolean> => {
  try {
    const stat = await NodeFS.promises.lstat(socketPath);
    if (!stat.isSocket()) {
      return false;
    }
    await NodeFS.promises.unlink(socketPath);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    return code === "ENOENT";
  }
};

/**
 * Starts a dedicated Unix-domain HTTP listener whose accepted connections are gated by kernel
 * `SO_PEERCRED` (`uid === 0`) before forwarding `request`, `checkContinue`, and `upgrade` events
 * onto the main Node HTTP server. Fails closed on unsupported platforms.
 */
export const attachTailscaleOwnerUnixServer = Effect.fn(
  "TailscaleOwnerIngress.attachTailscaleOwnerUnixServer",
)(function* (
  targetServer: NodeHttp.Server,
  socketPath: string,
  ingress: TailscaleOwnerIngress["Service"],
): Effect.fn.Return<NodeHttp.Server | undefined, never, Scope.Scope> {
  if (!ingress.peerCredentialsSupported) {
    yield* Effect.logWarning(
      "Tailscale owner Unix socket is unavailable on this platform; refusing to bind.",
      { socketPath },
    );
    return undefined;
  }

  const prepared = yield* Effect.promise(() => removeStaleSocketIfSafe(socketPath));
  if (!prepared) {
    yield* Effect.logWarning(
      "Refusing to bind Tailscale owner Unix socket over an existing non-socket path.",
      { socketPath },
    );
    return undefined;
  }

  const unixServer = NodeHttp.createServer();
  // Run before Node's HTTP connection listener so rejected peers are closed before parsing.
  unixServer.prependListener("connection", (socket: NodeNet.Socket) => {
    if (!ingress.acceptUnixSocket(socket)) {
      socket.destroy();
    }
  });
  unixServer.on("request", (req, res) => {
    if (!ingress.isVerifiedUnixSocket(req.socket)) {
      req.socket.destroy();
      return;
    }
    targetServer.emit("request", req, res);
  });
  unixServer.on("checkContinue", (req, res) => {
    if (!ingress.isVerifiedUnixSocket(req.socket)) {
      req.socket.destroy();
      return;
    }
    targetServer.emit("checkContinue", req, res);
  });
  unixServer.on("upgrade", (req, socket, head) => {
    if (!ingress.isVerifiedUnixSocket(socket)) {
      socket.destroy();
      return;
    }
    targetServer.emit("upgrade", req, socket, head);
  });

  const listening = yield* Effect.promise(
    () =>
      new Promise<boolean>((resolve) => {
        const onError = () => {
          unixServer.off("listening", onListening);
          resolve(false);
        };
        const onListening = () => {
          unixServer.off("error", onError);
          resolve(true);
        };
        unixServer.once("error", onError);
        unixServer.once("listening", onListening);
        unixServer.listen(socketPath);
      }),
  );

  if (!listening) {
    yield* Effect.logWarning("Failed to bind Tailscale owner Unix socket.", { socketPath });
    return undefined;
  }

  // Restrict filesystem access to the server user (and root/tailscaled); SO_PEERCRED remains authoritative.
  yield* Effect.promise(() => NodeFS.promises.chmod(socketPath, 0o600).catch(() => undefined));

  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          unixServer.close(() => {
            void removeStaleSocketIfSafe(socketPath).finally(() => resolve());
          });
        }),
    ),
  );

  yield* Effect.logInfo("Tailscale owner Unix socket listening.", { socketPath });
  return unixServer;
});
