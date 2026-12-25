// oxlint-disable effecttsgo/node-builtin-import -- The adapter bridges Linux Unix sockets and pins the Go TLS endpoint.
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import { isPublicFaviconHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const TRIAL_LOOPBACK = "127.0.0.1";
export const TRIAL_CONTROL_PORT = 19_098;
const GO_PORT = 19_099;
const GO_HOST = "opencode.ai";
const CONTROL_READY = "/ready";
const SOCKET_DIRECTORY = "/trial-network";
const GO_SOCKET = "go.sock";
const CONTROL_SOCKET = "control.sock";
const O_PATH = 0o10000000;
const MAX_REQUEST = 32 * 1024 * 1024;
const endpoints = new Map([
  ["/v1/chat/completions", "/inference/go/openai/v1/chat/completions"],
  ["/v1/responses", "/inference/go/openai/v1/responses"],
  ["/v1/messages", "/inference/go/anthropic/v1/messages"],
]);

export const trialGoBaseUrl = `http://${TRIAL_LOOPBACK}:${GO_PORT}/v1`;
export const trialNetworkDirectory = SOCKET_DIRECTORY;
export const trialNetworkPython = "/usr/bin/python3";

// The only sockets that cross the namespace are the dedicated Go and OpenCode control sockets.
export const trialNetworkBootstrap = String.raw`
import asyncio
import os
import sys

async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()
    writer.write_eof()

async def relay(reader, writer, connect):
    peer = None
    try:
        upstream, peer = await connect()
        await asyncio.gather(copy(reader, peer), copy(upstream, writer))
    except OSError:
        pass
    finally:
        if peer is not None:
            peer.close()
        writer.close()

async def main():
    control_path = "${SOCKET_DIRECTORY}/${CONTROL_SOCKET}"
    go_path = "${SOCKET_DIRECTORY}/${GO_SOCKET}"
    control = await asyncio.start_unix_server(
        lambda r, w: relay(r, w, lambda: asyncio.open_connection("${TRIAL_LOOPBACK}", ${TRIAL_CONTROL_PORT})),
        control_path,
    )
    go = await asyncio.start_server(
        lambda r, w: relay(r, w, lambda: asyncio.open_unix_connection(go_path)),
        "${TRIAL_LOOPBACK}", ${GO_PORT},
    )
    async with control, go:
        reader, writer = await asyncio.open_unix_connection(go_path)
        writer.write(b"HEAD ${CONTROL_READY} HTTP/1.1\r\nHost: trial\r\nConnection: close\r\n\r\n")
        await writer.drain()
        status = await asyncio.wait_for(reader.readline(), 5)
        writer.close()
        if not status.startswith(b"HTTP/1.1 204 "):
            raise RuntimeError("Trial control socket was not acknowledged")
        os.unlink(control_path)
        child = await asyncio.create_subprocess_exec(*sys.argv[1:])
        return await child.wait()

sys.exit(asyncio.run(main()))
`;

class TrialNetworkError extends Schema.TaggedError<TrialNetworkError>()(
  "OpenCodeTrialNetworkError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

type GoRequest = (input: {
  path: string;
  headers: NodeHttp.OutgoingHttpHeaders;
  body: string;
  signal: AbortSignal;
}) => Promise<NodeHttp.IncomingMessage>;

const requestGo: GoRequest = async ({ path, headers, body, signal }) => {
  const local = new Set(
    Object.values(NodeOS.networkInterfaces()).flatMap(
      (entries) => entries?.map(({ address }) => address) ?? [],
    ),
  );
  const records = await NodeDnsPromises.lookup(GO_HOST, { all: true });
  const addresses = records.filter(
    (entry) => isPublicFaviconHost(entry.address) && !local.has(entry.address),
  );
  const address = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  if (address === undefined) throw new Error("OpenCode Go has no public upstream address.");
  return new Promise((resolve, reject) => {
    const upstream = NodeHttps.request(
      {
        hostname: address.address,
        servername: GO_HOST,
        port: 443,
        path,
        method: "POST",
        headers: { ...headers, host: GO_HOST },
        agent: false,
        signal,
        rejectUnauthorized: true,
      },
      resolve,
    );
    upstream.on("error", reject);
    upstream.end(body);
  });
};

async function modelBody(request: NodeHttp.IncomingMessage, model: string) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    const chunk = Buffer.from(part);
    size += chunk.length;
    if (size > MAX_REQUEST) return undefined;
    chunks.push(chunk);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return typeof data === "object" && data !== null && "model" in data && data.model === model
    ? JSON.stringify(data)
    : undefined;
}

async function listen(server: NodeNet.Server, address: NodeNet.ListenOptions): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => {
      server.off("error", reject);
      // A closed or failed listener cannot route to a different destination.
      server.on("error", () => server.close());
      resolve();
    });
  });
}

async function startNetwork(
  input: {
    readonly model: string;
    readonly credential: Redacted.Redacted<string>;
    readonly port?: number;
  },
  upstream: GoRequest,
) {
  const directory = await NodeFSP.mkdtemp("/tmp/t3-oc-go-");
  const sockets = new Set<NodeNet.Socket>();
  const track = (socket: NodeNet.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  let control: Promise<NodeFSP.FileHandle> | undefined;
  let controlFd: number | undefined;
  const api = NodeNet.createServer({ allowHalfOpen: true }, (client) => {
    track(client);
    if (controlFd === undefined) {
      client.destroy();
      return;
    }
    const agent = NodeNet.connect({ path: `/proc/self/fd/${controlFd}`, allowHalfOpen: true });
    track(agent);
    client.on("close", () => agent.destroy());
    agent.on("close", () => client.destroy());
    client.pipe(agent);
    agent.pipe(client);
  });
  const sessionId = `ses_${NodeCrypto.randomUUID()}`;
  const go = NodeHttp.createServer((request, response) => {
    const handle = async () => {
      if (request.method === "HEAD" && request.url === CONTROL_READY && control === undefined) {
        // The trusted bootstrap waits here before starting OpenCode. Pin the socket inode for every later connect.
        control = NodeFSP.open(
          NodePath.join(directory, CONTROL_SOCKET),
          O_PATH | NodeFS.constants.O_NOFOLLOW,
        );
        const socket = await control;
        if (!(await socket.stat()).isSocket()) throw new Error("Invalid trial control socket.");
        controlFd = socket.fd;
        response.writeHead(204).end();
        return;
      }
      const path = request.method === "POST" ? endpoints.get(request.url ?? "") : undefined;
      if (path === undefined) {
        response.writeHead(403).end();
        return;
      }
      const body = await modelBody(request, input.model.replace(/^opencode-go\//, ""));
      if (body === undefined) {
        response.writeHead(403).end();
        return;
      }
      const cancel = new AbortController();
      response.on("close", () => cancel.abort());
      if (response.destroyed) return;
      const result = await upstream({
        path,
        body,
        headers: {
          authorization: `Bearer ${Redacted.value(input.credential)}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-opencode-session": sessionId,
          "anthropic-version": "2023-06-01",
        },
        signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(600_000)]),
      });
      const status = result.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        result.destroy();
        response.writeHead(status >= 400 ? status : 502).end();
        return;
      }
      response.writeHead(status, {
        "content-type": result.headers["content-type"] ?? "application/json",
      });
      await NodeStreamPromises.pipeline(result, response);
    };
    handle().catch(() => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
  });
  go.on("connection", track);
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      [api, go].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    await control?.then(
      (handle) => handle.close(),
      () => undefined,
    );
    await NodeFSP.rm(directory, { recursive: true, force: true });
  };
  try {
    await listen(go, { path: NodePath.join(directory, GO_SOCKET) });
    await listen(api, { host: TRIAL_LOOPBACK, port: input.port ?? 0 });
    const address = api.address();
    if (address === null || typeof address === "string") throw new Error("Missing trial API port.");
    return { directory, url: `http://${TRIAL_LOOPBACK}:${address.port}`, close };
  } catch (cause) {
    await close();
    throw cause;
  }
}

export const openTrialNetwork = Effect.fn("OpenCodeTrialNetwork.open")(function* (
  input: Parameters<typeof startNetwork>[0],
  upstream: GoRequest = requestGo,
) {
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startNetwork(input, upstream),
      catch: () => new TrialNetworkError({ detail: "Could not establish OpenCode trial network." }),
    }),
    (network) => Effect.promise(() => network.close().catch(() => undefined)),
  );
});
