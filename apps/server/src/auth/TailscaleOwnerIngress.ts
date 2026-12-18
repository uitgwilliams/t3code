// oxlint-disable effecttsgo/node-builtin-import -- Linux SO_PEERCRED FFI, O_NOFOLLOW fstat, Tailscale LocalAPI unix HTTP, and dedicated unix HTTP listener require Node APIs.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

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
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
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
    readonly remoteClientsAllowed: boolean;
    readonly peerCredentialsSupported: boolean;
    readonly acceptUnixSocket: (socket: NodeNet.Socket) => boolean;
    readonly isVerifiedUnixSocket: (socket: unknown) => boolean;
    readonly isVerifiedUnixRequest: (request: HttpServerRequest.HttpServerRequest) => boolean;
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
  peerCredentials: PeerCredentialReader["Service"],
  options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<TailscaleWhoIsIdentity | undefined> =>
  new Promise((resolve) => {
    if (!peerCredentials.supported || options?.signal?.aborted) {
      resolve(undefined);
      return;
    }

    const timeoutMs = options?.timeoutMs ?? WHOIS_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal =
      options?.signal !== undefined
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

    let settled = false;
    let peerAuthenticated = false;
    let req: NodeHttp.ClientRequest | undefined;

    const finish = (value: TailscaleWhoIsIdentity | undefined) => {
      if (settled) return;
      settled = true;
      combinedSignal.removeEventListener("abort", onAbort);
      resolve(value);
    };

    const onAbort = () => {
      req?.destroy();
      finish(undefined);
    };

    // One total deadline covering connect, headers, and full response body.
    combinedSignal.addEventListener("abort", onAbort, { once: true });

    req = NodeHttp.request(
      {
        socketPath,
        path: `/localapi/v0/whois?addr=${encodeURIComponent(ipAddress)}`,
        method: "GET",
        headers: { Host: "local-tailscaled.sock" },
        agent: false,
      },
      (res) => {
        if (!peerAuthenticated || res.statusCode !== 200) {
          res.destroy();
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
        res.on("aborted", () => finish(undefined));
        res.on("error", () => finish(undefined));
        res.on("close", () => {
          if (!res.complete) {
            finish(undefined);
          }
        });
        res.on("end", () => {
          if (!res.complete) {
            finish(undefined);
            return;
          }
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
    req.on("socket", (socket: NodeNet.Socket) => {
      const verifyPeer = () => {
        if (settled) return;
        const cred = peerCredentials.read(socket);
        if (cred === undefined || cred.uid !== 0) {
          socket.destroy(new Error("Untrusted Tailscale LocalAPI peer."));
          finish(undefined);
          return;
        }
        peerAuthenticated = true;
      };
      if (socket.connecting) {
        socket.prependOnceListener("connect", verifyPeer);
      } else {
        verifyPeer();
      }
    });
    req.on("error", () => finish(undefined));
    req.end();
  });

export const makeTailscaleWhoIsClientWithOptions = Effect.fn(
  "TailscaleOwnerIngress.makeTailscaleWhoIsClient",
)(function* (options?: { readonly timeoutMs?: number }) {
  const config = yield* ServerConfig.ServerConfig;
  const peerCredentials = yield* PeerCredentialReader;
  const socketPath = config.tailscaleLocalApiSocketPath ?? DEFAULT_TAILSCALE_LOCALAPI_SOCKET;
  const lookup = Effect.fn("TailscaleWhoIsClient.lookup")(function* (ipAddress: string) {
    if (!peerCredentials.supported || NodeNet.isIP(ipAddress) === 0) {
      return undefined;
    }
    return yield* Effect.promise((signal) =>
      queryLocalApiWhoIs(socketPath, ipAddress, peerCredentials, {
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        signal,
      }),
    );
  });
  return TailscaleWhoIsClient.of({ lookup });
});

export const layerTailscaleWhoIsClient = Layer.effect(
  TailscaleWhoIsClient,
  makeTailscaleWhoIsClientWithOptions(),
);

const errorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code)
    : "";

const readAllowlistFileNoFollow = async (
  inputPath: string,
  platform: NodeJS.Platform,
): Promise<AllowlistReadOutcome> => {
  if (inputPath.length === 0 || inputPath.includes("\0")) {
    return { status: "rejected", reason: "invalid-path" };
  }
  const rawSegments = inputPath.split(/[\\/]+/);
  if (rawSegments.includes("..")) {
    return { status: "rejected", reason: "invalid-path" };
  }

  const absolutePath = NodePath.isAbsolute(inputPath)
    ? inputPath
    : NodePath.join(process.cwd(), inputPath);
  const normalizedPath = NodePath.normalize(absolutePath);
  const parsedRoot = NodePath.parse(normalizedPath).root;
  const relativeParts = normalizedPath
    .slice(parsedRoot.length)
    .split(NodePath.sep)
    .filter((part) => part.length > 0 && part !== ".");

  if (relativeParts.length === 0) {
    return { status: "rejected", reason: "not-a-file" };
  }

  // Walk every path component with lstat so symlinked ancestor directories are rejected too.
  let currentPrefix = parsedRoot;
  for (let index = 0; index < relativeParts.length; index += 1) {
    currentPrefix = NodePath.join(currentPrefix, relativeParts[index]!);
    try {
      const st = await NodeFS.promises.lstat(currentPrefix);
      if (st.isSymbolicLink()) {
        return { status: "rejected", reason: "symlink" };
      }
      if (index < relativeParts.length - 1 && !st.isDirectory()) {
        return { status: "rejected", reason: "not-a-directory" };
      }
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") {
        return { status: "missing" };
      }
      if (code === "EACCES" || code === "EPERM") {
        return { status: "rejected", reason: "permission-denied" };
      }
      if (code === "ENOTDIR") {
        return { status: "rejected", reason: "not-a-directory" };
      }
      return { status: "rejected", reason: "unreadable" };
    }
  }

  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NONBLOCK ?? 0) |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    ((NodeFS.constants as { readonly O_CLOEXEC?: number }).O_CLOEXEC ?? 0);

  let handle: NodeFS.promises.FileHandle | undefined;
  try {
    handle = await NodeFS.promises.open(normalizedPath, openFlags);

    // On Linux, confirm the kernel's resolved path for the opened fd matches the walked path
    // so an ancestor symlink swap between lstat and open cannot slip through.
    if (platform === "linux") {
      try {
        const fdPath = await NodeFS.promises.readlink(`/proc/self/fd/${handle.fd}`);
        if (fdPath !== normalizedPath) {
          return { status: "rejected", reason: "symlink" };
        }
      } catch {
        // If /proc is unavailable, fall back to the lstat + O_NOFOLLOW checks above.
      }
    }

    // Validate file type, ownership, permissions, and size on the opened fd before reading bytes.
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { status: "rejected", reason: "not-a-file" };
    }
    if (platform !== "win32") {
      if (stat.uid !== 0) {
        return { status: "rejected", reason: "not-root-owned" };
      }
      if ((stat.mode & 0o022) !== 0) {
        return { status: "rejected", reason: "writable-by-group-or-other" };
      }
    }
    if (stat.size > ALLOWLIST_MAX_BYTES) {
      return { status: "rejected", reason: "too-large" };
    }

    const buffer = Buffer.allocUnsafe(ALLOWLIST_MAX_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, null);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
      if (totalRead > ALLOWLIST_MAX_BYTES) {
        return { status: "rejected", reason: "too-large" };
      }
    }
    const content = buffer.subarray(0, totalRead).toString("utf8");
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
    const code = errorCode(error);
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    if (code === "ELOOP") {
      return { status: "rejected", reason: "symlink" };
    }
    if (code === "EACCES" || code === "EPERM") {
      return { status: "rejected", reason: "permission-denied" };
    }
    if (code === "ENXIO") {
      return { status: "rejected", reason: "not-a-file" };
    }
    return { status: "rejected", reason: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

export const layerTailscaleOwnerAllowlistReader = Layer.effect(
  TailscaleOwnerAllowlistReader,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    return TailscaleOwnerAllowlistReader.of({
      readFile: Effect.fn("TailscaleOwnerAllowlistReader.readFile")(function* (path: string) {
        return yield* Effect.promise(() => readAllowlistFileNoFollow(path, platform));
      }),
    });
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
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const platform = yield* HostProcess.Platform;
  const peerCredentials = yield* PeerCredentialReader;
  const whoIsClient = yield* TailscaleWhoIsClient;
  const allowlistReader = yield* TailscaleOwnerAllowlistReader;
  const remoteClientsAllowed = ManagedLimits.allowsRemoteClients(managedPolicy);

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
  const verifiedRequestCache = new WeakMap<object, VerifiedTailscaleRequest | undefined>();

  const acceptUnixSocket = (socket: NodeNet.Socket): boolean => {
    if (!remoteClientsAllowed || !peerCredentials.supported) {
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
    remoteClientsAllowed &&
    typeof socket === "object" &&
    socket !== null &&
    verifiedSockets.has(socket);

  const isVerifiedUnixRequest = (request: HttpServerRequest.HttpServerRequest): boolean =>
    isVerifiedUnixSocket(readSocketFromRequest(request));

  const verifyRequest = Effect.fn("TailscaleOwnerIngress.verifyRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.fn.Return<VerifiedTailscaleRequest | undefined> {
    if (!remoteClientsAllowed || !hasAllowlist) {
      return undefined;
    }
    const socket = readSocketFromRequest(request);
    if (!isVerifiedUnixSocket(socket)) {
      return undefined;
    }
    const cacheKey: object =
      typeof request.source === "object" && request.source !== null ? request.source : request;
    if (verifiedRequestCache.has(cacheKey)) {
      return verifiedRequestCache.get(cacheKey);
    }
    const finishAndCache = (
      result: VerifiedTailscaleRequest | undefined,
    ): VerifiedTailscaleRequest | undefined => {
      verifiedRequestCache.set(cacheKey, result);
      return result;
    };
    const headers = request.headers;
    if (hasDisallowedForwardingOrRelayHeaders(headers)) {
      return finishAndCache(undefined);
    }
    if (deriveAuthClientMetadata({ request }).deviceType === "bot") {
      return finishAndCache(undefined);
    }
    const ipAddress = normalizeTailnetForwardedIp(headers["x-forwarded-for"]);
    if (ipAddress === undefined) {
      return finishAndCache(undefined);
    }
    const whoIs = yield* whoIsClient.lookup(ipAddress);
    if (whoIs === undefined) {
      return finishAndCache(undefined);
    }
    const loginLower = whoIs.userLogin.trim().toLowerCase();
    if (whoIs.tags.length > 0 || loginLower.length === 0 || loginLower === "tagged-devices") {
      return finishAndCache(undefined);
    }
    const headerLogin = headers["tailscale-user-login"];
    if (headerLogin !== undefined) {
      const normalizedHeaderLogin = headerLogin.trim().toLowerCase();
      if (normalizedHeaderLogin.length === 0 || normalizedHeaderLogin !== loginLower) {
        return finishAndCache(undefined);
      }
    }
    const matched = owners.find(
      (entry) => entry.nodeId === whoIs.nodeId && entry.userLoginLower === loginLower,
    );
    return finishAndCache({
      ipAddress,
      nodeId: whoIs.nodeId,
      userLogin: whoIs.userLogin,
      allowlistedOwner: matched !== undefined,
      ...(matched?.label === undefined ? {} : { matchedLabel: matched.label }),
    });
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
    remoteClientsAllowed,
    peerCredentialsSupported: peerCredentials.supported,
    acceptUnixSocket,
    isVerifiedUnixSocket,
    isVerifiedUnixRequest,
    verifyRequest,
    verifyAllowlistedOwner,
  });
});

export const layerBase = Layer.effect(TailscaleOwnerIngress, make);

export const layer = layerBase.pipe(
  Layer.provide(layerTailscaleWhoIsClient),
  Layer.provide(layerPeerCredentialReader),
  Layer.provide(layerTailscaleOwnerAllowlistReader),
);

interface BoundSocketIdentity {
  readonly dev: number;
  readonly ino: number;
}

const SOCKET_PROBE_TIMEOUT_MS = 250;
let nextUnixSocketStagingId = 0;

const probeUnixSocketState = (socketPath: string): Promise<"in-use" | "stale" | "missing"> =>
  new Promise((resolve) => {
    const timeoutSignal = AbortSignal.timeout(SOCKET_PROBE_TIMEOUT_MS);
    let settled = false;
    const onTimeout = () => finish("in-use");
    const finish = (state: "in-use" | "stale" | "missing") => {
      if (settled) return;
      settled = true;
      timeoutSignal.removeEventListener("abort", onTimeout);
      probe.destroy();
      resolve(state);
    };

    const probe = NodeNet.createConnection(socketPath);
    timeoutSignal.addEventListener("abort", onTimeout, { once: true });

    probe.once("connect", () => finish("in-use"));
    probe.once("error", (error) => {
      const code = errorCode(error);
      if (code === "ECONNREFUSED") {
        finish("stale");
        return;
      }
      if (code === "ENOENT") {
        finish("missing");
        return;
      }
      // Fail safe on EACCES/EAGAIN/etc.: never unlink a socket we cannot prove is stale.
      finish("in-use");
    });
  });

const prepareUnixSocketPath = async (
  socketPath: string,
): Promise<"ready" | "not-socket" | "in-use"> => {
  try {
    const stat = await NodeFS.promises.lstat(socketPath);
    if (!stat.isSocket()) {
      return "not-socket";
    }
    const state = await probeUnixSocketState(socketPath);
    if (state === "missing") {
      return "ready";
    }
    if (state === "in-use") {
      return "in-use";
    }
    await NodeFS.promises.unlink(socketPath);
    return "ready";
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "ready" : "not-socket";
  }
};

const removeBoundSocketIfSameIdentity = async (
  socketPath: string,
  expected: BoundSocketIdentity | undefined,
): Promise<void> => {
  if (expected === undefined) {
    return;
  }
  try {
    const stat = await NodeFS.promises.lstat(socketPath);
    if (stat.isSocket() && stat.dev === expected.dev && stat.ino === expected.ino) {
      await NodeFS.promises.unlink(socketPath);
    }
  } catch {
    // Already removed or inaccessible.
  }
};

/**
 * Starts a dedicated Unix-domain HTTP listener whose accepted connections are gated by kernel
 * `SO_PEERCRED` (`uid === 0`) before forwarding `request`, `checkContinue`, and `upgrade` events
 * onto the main Node HTTP server. Fails closed on unsupported platforms, disallowing managed
 * policies, missing/unusable allowlists, or live existing listeners.
 */
export const attachTailscaleOwnerUnixServer = Effect.fn(
  "TailscaleOwnerIngress.attachTailscaleOwnerUnixServer",
)(function* (
  targetServer: NodeHttp.Server,
  socketPath: string,
  ingress: TailscaleOwnerIngress["Service"],
): Effect.fn.Return<NodeHttp.Server | undefined, never, Scope.Scope> {
  if (!ingress.remoteClientsAllowed) {
    yield* Effect.logWarning(
      "Managed policy does not allow remote clients; refusing to bind Tailscale owner Unix socket.",
      { socketPath },
    );
    return undefined;
  }

  if (!ingress.hasAllowlist) {
    yield* Effect.logWarning(
      "Tailscale owner allowlist is missing or unusable; refusing to bind Tailscale owner Unix socket.",
      { socketPath },
    );
    return undefined;
  }

  if (!ingress.peerCredentialsSupported) {
    yield* Effect.logWarning(
      "Tailscale owner Unix socket is unavailable on this platform; refusing to bind.",
      { socketPath },
    );
    return undefined;
  }

  const prepared = yield* Effect.promise(() => prepareUnixSocketPath(socketPath));
  if (prepared !== "ready") {
    yield* Effect.logWarning(
      prepared === "in-use"
        ? "Refusing to replace an active Tailscale owner Unix socket listener."
        : "Refusing to bind Tailscale owner Unix socket over an existing non-socket path.",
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

  const dir = NodePath.dirname(socketPath);
  const base = NodePath.basename(socketPath);
  nextUnixSocketStagingId += 1;
  const stagingSuffix = `${process.pid.toString(36)}-${nextUnixSocketStagingId.toString(36)}`;
  const stagingPath = NodePath.join(dir, `.${base}.${stagingSuffix}`);
  // Bind via a temporary sibling path when within sun_path bounds so chmod 0600 happens before
  // publishing, link() refuses racing listeners atomically, and libuv's uv_pipe_close() cannot
  // unlink a replacement socket at socketPath.
  const useStagedBind = Buffer.byteLength(stagingPath) < 100;
  const bindPath = useStagedBind ? stagingPath : socketPath;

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
        unixServer.listen(bindPath);
      }),
  );

  if (!listening) {
    yield* Effect.logWarning("Failed to bind Tailscale owner Unix socket.", { socketPath });
    return undefined;
  }

  // Restrict filesystem access to the server user (and root/tailscaled); SO_PEERCRED remains authoritative.
  yield* Effect.promise(() => NodeFS.promises.chmod(bindPath, 0o600).catch(() => undefined));

  const boundIdentity = yield* Effect.promise(() =>
    NodeFS.promises
      .lstat(bindPath)
      .then((stat): BoundSocketIdentity | undefined =>
        stat.isSocket() ? { dev: stat.dev, ino: stat.ino } : undefined,
      )
      .catch(() => undefined),
  );

  if (useStagedBind) {
    const published = yield* Effect.promise(async () => {
      try {
        await NodeFS.promises.link(stagingPath, socketPath);
        await NodeFS.promises.unlink(stagingPath).catch(() => undefined);
        return true;
      } catch {
        await NodeFS.promises.unlink(stagingPath).catch(() => undefined);
        return false;
      }
    });
    if (!published) {
      yield* Effect.promise(
        () => new Promise<void>((resolve) => unixServer.close(() => resolve())),
      );
      yield* Effect.logWarning(
        "Refusing to replace an active Tailscale owner Unix socket listener.",
        { socketPath },
      );
      return undefined;
    }
  }

  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          unixServer.close(() => {
            void removeBoundSocketIfSameIdentity(socketPath, boundIdentity).finally(() =>
              resolve(),
            );
          });
        }),
    ),
  );

  yield* Effect.logInfo("Tailscale owner Unix socket listening.", { socketPath });
  return unixServer;
});
