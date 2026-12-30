// oxlint-disable effecttsgo/node-builtin-import -- Uses local Unix sockets and a real, redirected TLS peer.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import * as Redacted from "effect/Redacted";
import { expect, it, vi } from "vite-plus/test";

import { startOpenCodePrivateProxy } from "./OpenCodePrivateProxy.ts";

const cert = NodeFS.readFileSync(
  new URL("../../../../apps/server/src/peer/fixtures/localhost-cert.pem", import.meta.url),
);
const key = NodeFS.readFileSync(
  new URL("../../../../apps/server/src/peer/fixtures/localhost-key.pem", import.meta.url),
);
const context = NodeTls.createSecureContext({ cert, key });
const credential = "synthetic-credential";
const rawRequest = '"original input"';
const rawReply = "original reply";
const cleanRequest = '{"text":"ok"}';
const cleanReply = "data: [DONE]\n\n";
const refusal = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const success = successFrame(cleanReply);
const expiry = Date.UTC(2027, 0, 2);
const addresses = [
  { family: 4, address: "127.0.0.1" },
  { family: 6, address: "::1" },
  { family: 6, address: "2606:4700:4700::1111" },
  { family: 4, address: "8.8.8.8" },
];
const limits = {
  requests: 5,
  requestBytes: 128,
  replyBytes: 128,
  requestMs: 5_000,
  requestBodyMs: 2_000,
  headerBytes: 1_024,
  connections: 8,
};

type Input = Parameters<typeof startOpenCodePrivateProxy>[0];

function successFrame(body: string) {
  return (
    `HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n` +
    body
  );
}

function events(...chunks: unknown[]) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + cleanReply;
}

function requestFrame(body = rawRequest, extra = "") {
  return (
    "POST /v1/chat/completions HTTP/1.1\r\nHost: sandbox\r\nContent-Length: " +
    Buffer.byteLength(body) +
    "\r\n" +
    extra +
    "\r\n" +
    body
  );
}

function replyFrame(body = rawReply, extra = "") {
  return (
    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: " +
    Buffer.byteLength(body) +
    "\r\nX-Provider-Private: synthetic-header\r\n" +
    extra +
    "\r\n" +
    body
  );
}

async function fixture(
  scope: AsyncDisposableStack,
  options: Partial<Omit<Input, "limits">> & { limits?: Partial<Input["limits"]> } = {},
) {
  vi.useFakeTimers({
    now: expiry - 10_000,
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  scope.defer(() => {
    vi.useRealTimers();
  });

  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oc-proxy-"));
  scope.defer(() => NodeFSP.rm(directory, { recursive: true, force: true }));
  const socketPath = NodePath.join(directory, "proxy.sock");
  const stopPath = NodePath.join(directory, "STOP");
  const publishStop = () => NodeFS.writeFileSync(stopPath, "", { mode: 0o600 });
  const fileAllows = () => {
    try {
      NodeFS.lstatSync(stopPath);
      return false;
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "ENOENT";
    }
  };

  const arrivals = new Map<number, PromiseWithResolvers<string>>();
  function arrival(index: number) {
    let entry = arrivals.get(index);
    if (!entry) {
      entry = Promise.withResolvers();
      arrivals.set(index, entry);
    }
    return entry;
  }

  const providerSockets = new Set<NodeNet.Socket>();
  const providerClosed = Promise.withResolvers<void>();
  const providerSecure = Promise.withResolvers<NodeTls.TLSSocket>();
  let negotiate: (complete: () => void) => void = (complete) => complete();
  let answer: (socket: NodeTls.TLSSocket) => void = (socket) => socket.end(replyFrame());
  let providerRequests = 0;
  let providerBytes = 0;
  const provider = NodeTls.createServer(
    {
      cert,
      key,
      SNICallback: (_name, callback) => negotiate(() => callback(null, context)),
    },
    (socket) => {
      providerSecure.resolve(socket);
      let received = "";
      let delivered = false;
      socket.on("error", () => socket.destroy());
      socket.on("data", (chunk: Buffer) => {
        providerBytes += chunk.byteLength;
        received += chunk.toString();
        if (delivered) return;
        const split = received.indexOf("\r\n\r\n");
        if (split < 0) return;
        const length = Number(/\r\ncontent-length: (\d+)/i.exec(received.slice(0, split))?.[1]);
        if (received.length - split - 4 < length) return;
        delivered = true;
        arrival(providerRequests++).resolve(received);
        answer(socket);
      });
    },
  );
  provider.on("connection", (socket) => {
    providerSockets.add(socket);
    socket.on("close", () => {
      providerSockets.delete(socket);
      providerClosed.resolve();
    });
  });
  provider.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(provider, "listening");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("missing stand-in");
  scope.defer(() => {
    for (const socket of providerSockets) socket.destroy();
    return new Promise<void>((resolve) => provider.close(() => resolve()));
  });

  const requireNative = NodeModule.createRequire(import.meta.url);
  const dns: {
    lookup(host: string, options: { all: true }): Promise<typeof addresses>;
  } = requireNative("node:dns/promises");
  const tcp: { connect(options: NodeNet.TcpNetConnectOpts): NodeNet.Socket } =
    requireNative("node:net");
  const tls: {
    connect(options: NodeTls.ConnectionOptions): NodeTls.TLSSocket;
  } = requireNative("node:tls");
  const https: {
    request(options: NodeHttps.RequestOptions): NodeHttp.ClientRequest;
  } = requireNative("node:https");
  const http: typeof NodeHttp = requireNative("node:http");
  const realTlsConnect = tls.connect;
  const requestHttps = https.request;
  const connectTls = (settings: NodeTls.ConnectionOptions, servername = "localhost") =>
    realTlsConnect({ ...settings, ca: cert, servername });
  scope.defer(NodeModule.syncBuiltinESMExports);
  const egress = {
    lookup: scope.use(vi.spyOn(dns, "lookup").mockResolvedValue(addresses)),
    connect: scope.use(
      vi
        .spyOn(tcp, "connect")
        .mockImplementation(() =>
          new NodeNet.Socket().connect({ host: "127.0.0.1", port: address.port }),
        ),
    ),
    tls: scope.use(vi.spyOn(tls, "connect").mockImplementation((settings) => connectTls(settings))),
    request: scope.use(vi.spyOn(https, "request")),
  };
  const createServer = scope.use(vi.spyOn(http, "createServer"));
  NodeModule.syncBuiltinESMExports();
  expect(NodeDnsPromises.lookup).toBe(egress.lookup);
  expect(NodeNet.connect).toBe(egress.connect);
  expect(NodeTls.connect).toBe(egress.tls);

  const checkRequest = vi.fn<Input["checkRequest"]>(() => ({
    ok: true,
    body: Buffer.from(cleanRequest),
  }));
  const checkReply = vi.fn<Input["checkReply"]>(() => ({
    ok: true,
    body: Buffer.from(cleanReply),
  }));
  const scan = vi.fn<Input["scanText"]>(() => true);
  const allowed = vi.fn<Input["stillAllowed"]>(async () => fileAllows());
  const gate = vi.fn<Input["mayProceedNow"]>(fileAllows);
  const { limits: overrides, ...input } = options;
  const proxy = await startOpenCodePrivateProxy({
    socketPath,
    expiresAt: expiry,
    credential: Redacted.make(credential),
    checkRequest,
    checkReply,
    scanText: scan,
    stillAllowed: allowed,
    mayProceedNow: gate,
    ...input,
    limits: { ...limits, ...overrides },
  });
  scope.defer(proxy.close);
  const server: NodeHttp.Server | undefined = createServer.mock.results[0]?.value;
  if (!server) throw new Error("missing proxy listener");

  async function client(bytesToRead = Infinity) {
    const socket = NodeNet.createConnection(socketPath);
    scope.defer(() => {
      socket.destroy();
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const received = Promise.withResolvers<number>();
    const done = Promise.withResolvers<string>();
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      bytes += chunk.byteLength;
      if (bytes >= bytesToRead) received.resolve(bytes);
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      received.resolve(bytes);
      done.resolve(Buffer.concat(chunks).toString());
    });
    await NodeEvents.EventEmitter.once(socket, "connect");
    return { socket, received: received.promise, done: done.promise };
  }

  async function send(frame = requestFrame()) {
    const peer = await client();
    peer.socket.write(frame);
    return peer.done;
  }

  return {
    proxy,
    server,
    egress,
    requestHttps,
    checkRequest,
    checkReply,
    scan,
    allowed,
    gate,
    client,
    send,
    publishStop,
    fileAllows,
    providerBytes: () => providerBytes,
    arrived: (index = 0) => arrival(index).promise,
    providerClosed: providerClosed.promise,
    providerSecure: providerSecure.promise,
    setAnswer: (reply: typeof answer) => {
      answer = reply;
    },
    holdTls: (hold: typeof negotiate) => {
      negotiate = hold;
    },
    port: address.port,
    connectTls,
  };
}

it("passes only rebuilt payloads on two sequential requests over separately pinned TLS sockets", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  for (const index of [0, 1]) {
    const request = f.send(requestFrame(rawRequest, "X-Sandbox-Private: synthetic-header\r\n"));
    const upstream = await f.arrived(index);
    expect(upstream).toBe(
      "POST /inference/go/openai/v1/chat/completions HTTP/1.1\r\n" +
        "host: opencode.ai\r\nauthorization: Bearer " +
        credential +
        "\r\n" +
        "accept: text/event-stream\r\ncontent-type: application/json\r\n" +
        `content-length: ${cleanRequest.length}\r\nconnection: close\r\n\r\n` +
        cleanRequest,
    );
    expect(await request).toBe(success);
  }
  const scanOrder = [[rawRequest], [cleanRequest], ["text"], ["ok"]];
  expect(f.scan.mock.calls).toEqual([...scanOrder, ...scanOrder]);
  expect(f.checkReply.mock.calls.map(([body]) => Buffer.from(body).toString())).toEqual([
    rawReply,
    rawReply,
  ]);
  expect(f.egress.connect.mock.calls).toEqual([
    [{ host: "8.8.8.8", family: 4, port: 443 }],
    [{ host: "8.8.8.8", family: 4, port: 443 }],
  ]);
  expect(f.egress.tls).toHaveBeenCalledWith(
    expect.objectContaining({
      host: "8.8.8.8",
      servername: "opencode.ai",
      rejectUnauthorized: true,
    }),
  );
  expect(f.proxy.report()).toEqual({
    cause: undefined,
    requests: 2,
    requestBytes: rawRequest.length * 2,
    replyBytes: rawReply.length * 2,
  });
});

it.each([
  [
    "escaped name",
    String.raw`{"text":"\u0073ynthetic-name"}`,
    '{"text":"synthetic-name"}',
    "synthetic-name",
  ],
  [
    "escaped slash",
    String.raw`{"text":"\/workspace\/marker"}`,
    '{"text":"/workspace/marker"}',
    "/workspace/marker",
  ],
  [
    "Windows path",
    rawRequest,
    JSON.stringify({ text: String.raw`C:\Workspace\marker` }),
    String.raw`C:\Workspace\marker`,
  ],
  ["decoded key", rawRequest, String.raw`{"\u006darked":0}`, "marked"],
  ["rebuilt text", rawRequest, cleanRequest, cleanRequest],
] as const)("refuses a blocked %s in a request", async (_kind, raw, rebuilt, blocked) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.checkRequest.mockReturnValue({ ok: true, body: Buffer.from(rebuilt) });
  f.scan.mockImplementation((text) => !text.includes(blocked));
  expect(await f.send(requestFrame(raw))).toBe(refusal);
  expect(f.proxy.report().cause).toBe("request-refused");
  expect(f.egress.lookup).not.toHaveBeenCalled();
});

it.each([
  ["raw text", JSON.stringify(credential), cleanRequest, credential],
  ["rebuilt text", rawRequest, JSON.stringify(credential), credential],
  ["escaped name", rawRequest, String.raw`{"text":"\u0073ynthetic-credential"}`, credential],
  [
    "escaped slash",
    rawRequest,
    String.raw`{"text":"synthetic\/credential"}`,
    "synthetic/credential",
  ],
  [
    "Windows path",
    rawRequest,
    JSON.stringify(String.raw`C:\Workspace\marker`),
    String.raw`C:\Workspace\marker`,
  ],
  ["decoded key", rawRequest, String.raw`{"\u0073ynthetic-credential":true}`, credential],
] as const)("refuses a credential in request %s", async (_kind, raw, rebuilt, secret) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { credential: Redacted.make(secret) });
  f.checkRequest.mockReturnValue({ ok: true, body: Buffer.from(rebuilt) });
  expect(await f.send(requestFrame(raw))).toBe(refusal);
  expect(f.proxy.report().cause).toBe("request-refused");
  expect(f.egress.lookup).not.toHaveBeenCalled();
});

it.each([
  ["UTF-8", Buffer.from([0xff])],
  ["JSON", Buffer.from("{")],
] as const)("refuses invalid rebuilt request %s", async (_kind, body) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.checkRequest.mockReturnValue({ ok: true, body });
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("request-refused");
  expect(f.egress.lookup).not.toHaveBeenCalled();
});

it("sends the scanned copy even if the checker buffer changes", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  const body = Buffer.from(cleanRequest);
  f.checkRequest.mockReturnValue({ ok: true, body });
  f.scan.mockImplementation((text) => {
    if (text === cleanRequest) body.fill(0);
    return true;
  });
  expect(await f.send()).toBe(success);
  expect(body).toEqual(Buffer.alloc(cleanRequest.length));
  expect(await f.arrived()).toContain(cleanRequest);
});

it("hands bytes to the attached TLS socket inside end()", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  const observed = Promise.withResolvers<void>();
  f.egress.request.mockImplementationOnce((options) => {
    const request = f.requestHttps(options);
    const realEnd = request.end.bind(request);
    vi.spyOn(request, "end").mockImplementationOnce((body) => {
      const socket = request.socket;
      if (!socket) throw new Error("missing TLS socket");
      expect(socket).toBe(f.egress.tls.mock.results[0]?.value);
      using write = vi.spyOn(socket, "write");
      const result = realEnd(body);
      expect(write.mock.calls.length).toBeGreaterThan(0);
      observed.resolve();
      return result;
    });
    return request;
  });
  expect(await f.send()).toBe(success);
  await observed.promise;
});

it("requires a fresh policy decision on the verified socket before writing", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.allowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await f.send()).toBe(refusal);
  await f.providerClosed;
  expect(f.providerBytes()).toBe(0);
  expect(f.proxy.report().cause).toBe("stopped");
});

it("refuses an unsolicited HTTP reply before sending any request bytes", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  const held = holdSend(f, "before-write");
  const request = f.send();
  const release = await held;
  const peer = await f.providerSecure;
  const upstream = f.egress.request.mock.results[0]?.value;
  if (!upstream) throw new Error("missing provider request");
  const unsolicited = NodeEvents.EventEmitter.once(upstream, "response");
  peer.write(replyFrame());
  await unsolicited;
  expect(f.proxy.report().cause).toBe("provider-failed");
  expect(await request).toBe(refusal);
  release();
  await f.providerClosed;
  expect(f.providerBytes()).toBe(0);
  expect(f.checkReply).not.toHaveBeenCalled();
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

function holdSend(
  f: Fixture,
  phase: "checked" | "lookup" | "connect" | "handshake" | "before-write",
) {
  const held = Promise.withResolvers<() => void>();
  const check = () => {
    const permit = Promise.withResolvers<boolean>();
    held.resolve(() => permit.resolve(true));
    return permit.promise;
  };
  switch (phase) {
    case "checked":
      f.allowed.mockImplementationOnce(check);
      break;
    case "lookup":
      f.egress.lookup.mockImplementationOnce(() => {
        const result = Promise.withResolvers<typeof addresses>();
        held.resolve(() => result.resolve(addresses));
        return result.promise;
      });
      break;
    case "connect":
      f.egress.connect.mockImplementationOnce(() => {
        return new NodeNet.Socket().connect({
          host: "stand-in.invalid",
          port: f.port,
          autoSelectFamily: false,
          lookup: (_host, _options, callback) => {
            held.resolve(() => callback(null, "127.0.0.1", 4));
          },
        });
      });
      break;
    case "handshake":
      f.holdTls(held.resolve);
      break;
    case "before-write":
      f.allowed.mockResolvedValueOnce(true).mockImplementationOnce(check);
      break;
  }
  return held.promise;
}

it.each(["checked", "lookup", "connect", "handshake", "before-write"] as const)(
  "a STOP file published during %s prevents all request bytes",
  async (phase) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    f.allowed.mockResolvedValue(true);
    const held = holdSend(f, phase);
    const request = f.send();
    const release = await held;
    f.publishStop();
    release();
    expect(await request).toBe(refusal);
    if (phase !== "checked" && phase !== "lookup") await f.providerClosed;
    expect(f.providerBytes()).toBe(0);
    expect(f.proxy.report().cause).toBe("stopped");
    expect(await f.send()).toBe(refusal);
    expect(f.egress.lookup).toHaveBeenCalledTimes(phase === "checked" ? 0 : 1);
    expect(f.egress.connect).toHaveBeenCalledTimes(
      phase === "checked" || phase === "lookup" ? 0 : 1,
    );
    expect(f.egress.tls).toHaveBeenCalledTimes(
      phase === "handshake" || phase === "before-write" ? 1 : 0,
    );
  },
);

it.each(["checked", "lookup", "connect", "handshake", "before-write"] as const)(
  "a host stop during %s prevents all request bytes",
  async (phase) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    const held = holdSend(f, phase);
    const request = f.send();
    const release = await held;
    f.proxy.stop();
    const provider = f.egress.tls.mock.results[0]?.value ?? f.egress.connect.mock.results[0]?.value;
    if (provider !== undefined) expect(provider.destroyed).toBe(true);
    release();
    expect(await request).toBe(refusal);
    if (phase === "handshake" || phase === "before-write") await f.providerClosed;
    expect(f.providerBytes()).toBe(0);
    expect(f.proxy.report().cause).toBe("stopped");
    const connections = f.egress.connect.mock.calls.length;
    if (phase === "checked") expect(f.egress.lookup).not.toHaveBeenCalled();
    if (phase === "lookup") expect(connections).toBe(0);
    expect(await f.send()).toBe(refusal);
    expect(f.egress.connect).toHaveBeenCalledTimes(connections);
  },
);

it("checks the host latch again if the synchronous file lookup reenters stop", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  const writes = vi.fn();
  f.egress.request.mockImplementationOnce((options) => {
    const request = f.requestHttps(options);
    const end = request.end.bind(request);
    vi.spyOn(request, "end").mockImplementation((body) => {
      writes();
      return end(body);
    });
    return request;
  });
  f.gate.mockImplementation(() => {
    if (f.egress.request.mock.calls.length === 0) return true;
    f.proxy.stop();
    return true;
  });
  expect(await f.send()).toBe(refusal);
  await f.providerClosed;
  expect(writes).not.toHaveBeenCalled();
  expect(f.providerBytes()).toBe(0);
});

it("checks the host latch again just before releasing the reply", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  const releases = vi.fn();
  f.server.once("request", (_request, response) => {
    const end = response.end.bind(response);
    scope.use(
      vi.spyOn(response, "end").mockImplementation((body) => {
        releases();
        return end(body);
      }),
    );
  });
  f.gate.mockImplementation(() => {
    if (f.checkReply.mock.calls.length === 0) return true;
    f.proxy.stop();
    return true;
  });
  expect(await f.send()).toBe(refusal);
  expect(releases).not.toHaveBeenCalled();
});

it.each(["host stop", "file stop"] as const)(
  "%s during the reply check's release hold returns a fixed refusal",
  async (kind) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    const checked = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<boolean>();
    f.allowed
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(() => {
        checked.resolve();
        return permission.promise;
      });
    const request = f.send();
    await checked.promise;
    expect(f.checkReply).toHaveBeenCalledOnce();
    if (kind === "host stop") f.proxy.stop();
    else f.publishStop();
    permission.resolve(true);
    expect(await request).toBe(refusal);
    expect(f.proxy.report().cause).toBe("stopped");
  },
);

it("treats publication just after the send check as a later stop", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.gate.mockImplementation(() => {
    if (f.egress.request.mock.calls.length === 0) return true;
    const allowed = f.fileAllows();
    f.publishStop();
    return allowed;
  });
  expect(await f.send()).toBe(refusal);
  expect(await f.arrived()).toContain(cleanRequest);
  expect(f.proxy.report().cause).toBe("stopped");
  expect(await f.send()).toBe(refusal);
  expect(f.egress.connect).toHaveBeenCalledOnce();
});

it("treats publication just after the release check as a later stop", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.gate.mockImplementation(() => {
    if (f.checkReply.mock.calls.length === 0) return true;
    const allowed = f.fileAllows();
    f.publishStop();
    return allowed;
  });
  expect(await f.send()).toBe(success);
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("stopped");
  expect(f.egress.connect).toHaveBeenCalledOnce();
});

it.each(["host", "file", "policy"] as const)(
  "a %s stop destroys a slow reply and releases none of it",
  async (kind) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    f.setAnswer((socket) =>
      socket.write(
        replyFrame("").replace("Content-Length: 0", "Content-Length: 64") + "partial marker",
      ),
    );
    const request = f.send();
    await f.arrived();
    if (kind === "host") {
      f.proxy.stop();
    } else {
      if (kind === "file") {
        f.allowed.mockResolvedValue(true);
        f.publishStop();
      } else f.allowed.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(249);
      expect(f.proxy.report().cause).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(f.proxy.report().cause).toBe("stopped");
    await f.providerClosed;
    expect(await request).toBe(refusal);
    expect(f.checkReply).not.toHaveBeenCalled();
  },
);

it.each(["false", "throw"] as const)(
  "the synchronous check can %s without leaking details",
  async (kind) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    f.gate.mockImplementationOnce(() => {
      if (kind === "throw") throw new Error("synthetic marker " + credential);
      return false;
    });
    expect(await f.send()).toBe(refusal);
    expect(f.egress.lookup).not.toHaveBeenCalled();
    expect(f.proxy.report().cause).toBe("stopped");
  },
);

it.each(["first", "later", "release"] as const)(
  "fails closed when the %s policy check denies, throws, or hangs",
  async (phase) => {
    for (const kind of ["false", "throw", "hang"] as const) {
      await using scope = new AsyncDisposableStack();
      const f = await fixture(scope);
      if (phase === "later") expect(await f.send()).toBe(success);
      if (phase === "release") f.allowed.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      const entered = Promise.withResolvers<void>();
      f.allowed.mockImplementationOnce(async () => {
        entered.resolve();
        if (kind === "throw") throw new Error("synthetic policy marker " + credential);
        if (kind === "hang") return Promise.withResolvers<boolean>().promise;
        return false;
      });
      const request = f.send();
      await entered.promise;
      if (kind === "hang") {
        const calls = f.allowed.mock.calls.length;
        await vi.advanceTimersByTimeAsync(999);
        expect(f.allowed).toHaveBeenCalledTimes(calls);
        expect(f.proxy.report().cause).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(await request).toBe(refusal);
      expect(f.proxy.report().cause).toBe("stopped");
      expect(f.egress.connect).toHaveBeenCalledTimes(phase === "first" ? 0 : 1);
    }
  },
);

it.each(["simultaneous", "racing-stop"] as const)(
  "refuses %s requests with the first lasting cause",
  async (kind) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    const held = holdSend(f, "before-write");
    const first = f.send();
    const release = await held;
    const second = await f.client();
    second.socket.write(requestFrame());
    if (kind === "racing-stop") f.proxy.stop();
    expect(await second.done).toBe(refusal);
    expect(await first).toBe(refusal);
    release();
    await f.providerClosed;
    expect(f.providerBytes()).toBe(0);
    f.proxy.stop();
    expect(f.proxy.report().cause).toBe(kind === "simultaneous" ? "limit" : "stopped");
    expect(await f.send()).toBe(refusal);
  },
);

it("expires at the exact instant while idle and ignores backward wall-clock changes", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  vi.setSystemTime(expiry - 100_000);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(f.proxy.report().cause).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.proxy.report().cause).toBe("expired");
  expect(await f.send()).toBe(refusal);
  expect(f.egress.lookup).not.toHaveBeenCalled();
});

it("expires during a reply and destroys the provider socket", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { expiresAt: expiry - 9_500 });
  f.setAnswer((socket) =>
    socket.write(
      "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 64\r\n\r\npartial",
    ),
  );
  const request = f.send();
  await f.arrived();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.proxy.report().cause).toBe("expired");
  await f.providerClosed;
  expect(await request).toBe(refusal);
});

it("notices a forward wall-clock jump before an incoming request", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  vi.setSystemTime(expiry);
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("expired");
  expect(f.egress.lookup).not.toHaveBeenCalled();
});

it("notices a forward wall-clock jump while idle", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  vi.setSystemTime(expiry);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.proxy.report().cause).toBe("expired");
});

it.each(["poll", "request timer"] as const)(
  "the %s honors forward expiry while awaiting a reply",
  async (timer) => {
    await using scope = new AsyncDisposableStack();
    const requestMs = timer === "poll" ? 500 : 200;
    const f = await fixture(scope, { limits: { requestMs } });
    f.setAnswer(() => {});
    const request = f.send();
    await f.arrived();
    vi.setSystemTime(expiry);
    await vi.advanceTimersByTimeAsync(timer === "poll" ? 250 : requestMs);
    expect(f.proxy.report().cause).toBe("expired");
    await f.providerClosed;
    expect(await request).toBe(refusal);
  },
);

it.each(["file check", "policy check"] as const)(
  "stops when the poll's %s throws",
  async (check) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    f.setAnswer(() => {});
    const request = f.send();
    await f.arrived();
    (check === "file check" ? f.gate : f.allowed).mockImplementationOnce(() => {
      throw new Error("synthetic poll marker");
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(f.proxy.report().cause).toBe("stopped");
    expect(await request).toBe(refusal);
    await f.providerClosed;
  },
);

it.each(["poll", "deadline timer"] as const)(
  "stops after an unexpected %s failure",
  async (timer) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    f.setAnswer(() => {});
    const request = timer === "poll" ? f.send() : undefined;
    if (request) await f.arrived();
    using _clock = vi.spyOn(Date, "now").mockImplementationOnce(() => {
      throw new Error("synthetic clock failure");
    });
    await vi.advanceTimersByTimeAsync(timer === "poll" ? 250 : 1_000);
    expect(f.proxy.report().cause).toBe("stopped");
    if (request) expect(await request).toBe(refusal);
  },
);

it.each([
  "host stop",
  "expiry",
  "requestMs",
  "STOP file",
  "second request",
  "sandbox close",
] as const)("%s interrupts a paused sandbox reply before finish", async (condition) => {
  await using scope = new AsyncDisposableStack();
  const payload = events({ content: "x".repeat(4 * 1024 * 1024) });
  const f = await fixture(scope, {
    expiresAt: condition === "expiry" ? expiry - 9_500 : expiry,
    limits: { replyBytes: payload.length, requestMs: 500 },
  });
  f.checkReply.mockReturnValue({ ok: true, body: Buffer.from(payload) });
  const writing = Promise.withResolvers<NodeHttp.ServerResponse>();
  f.server.once("request", (_request, response) => {
    const end = response.end.bind(response);
    scope.use(
      vi.spyOn(response, "end").mockImplementationOnce((body) => {
        const result = end(body);
        writing.resolve(response);
        return result;
      }),
    );
  });
  const peer = await f.client();
  peer.socket.pause();
  peer.socket.write(requestFrame());
  const response = await writing.promise;
  expect(response.writableFinished).toBe(false);
  if (condition === "sandbox close") {
    const closed = NodeEvents.EventEmitter.once(response, "close");
    peer.socket.destroy();
    await closed;
    expect(f.proxy.report().cause).toBe("closed");
    expect(await f.send()).toBe(refusal);
    return;
  }
  if (condition === "host stop") f.proxy.stop();
  else if (condition === "STOP file") {
    f.publishStop();
    await vi.advanceTimersByTimeAsync(250);
  } else if (condition === "second request") {
    const second = await f.send();
    expect(second.slice(0, refusal.length)).toBe(refusal);
    expect(f.egress.request).toHaveBeenCalledOnce();
  } else await vi.advanceTimersByTimeAsync(500);

  const cause =
    condition === "expiry"
      ? "expired"
      : condition === "requestMs" || condition === "second request"
        ? "limit"
        : "stopped";
  expect(f.proxy.report().cause).toBe(cause);
  peer.socket.resume();
  const partial = await peer.done;
  expect(partial.startsWith("HTTP/1.1 200 OK\r\n")).toBe(true);
  expect(partial).not.toContain(refusal);
  expect(partial.length).toBeLessThan(payload.length / 2);
  expect(await f.send()).toBe(refusal);
});

it("accepts back-to-back sandbox requests as soon as the last byte is read", async () => {
  await using scope = new AsyncDisposableStack();
  const bodies = [
    Buffer.from(cleanReply),
    Buffer.from(events({ content: "x".repeat(2 * 1024 * 1024) })),
  ];
  const wireLengths = bodies.map((body) => successFrame(body.toString()).length);
  const exchanges = 40;
  const f = await fixture(scope, {
    limits: { requests: exchanges, replyBytes: bodies[1]!.length },
  });
  for (let index = 0; index < exchanges; index++) {
    const variant = index % bodies.length;
    f.checkReply.mockReturnValueOnce({ ok: true, body: bodies[variant]! });
    const peer = await f.client(wireLengths[variant]);
    peer.socket.write(requestFrame());
    expect(await peer.received).toBe(wireLengths[variant]);
  }
  expect(f.proxy.report()).toMatchObject({ cause: undefined, requests: exchanges });
  expect(f.egress.request).toHaveBeenCalledTimes(exchanges);
});

it.each([
  ["method", requestFrame().replace("POST", "GET")],
  ["path", requestFrame().replace("/chat/completions", "/responses")],
  ["query", requestFrame().replace("/completions", "/completions?mode=other")],
  ["absolute target", requestFrame().replace("/v1/", "http://sandbox/v1/")],
  ["HTTP version", requestFrame().replace("HTTP/1.1", "HTTP/1.0")],
  ["missing Host", requestFrame().replace("Host: sandbox\r\n", "")],
  ["duplicate Host", requestFrame(rawRequest, "host: other\r\n")],
  ["missing length", requestFrame().replace("Content-Length: 16\r\n", "")],
  ["repeated length", requestFrame(rawRequest, "content-length: 16\r\n")],
  ["conflicting length", requestFrame(rawRequest, "Content-Length: 17\r\n")],
  ["list length", requestFrame().replace("Length: 16", "Length: 16, 16")],
  ["combined framing", requestFrame(rawRequest, "Transfer-Encoding: chunked\r\n")],
  ["chunked request", requestFrame().replace("Content-Length: 16", "Transfer-Encoding: chunked")],
  ["transfer negotiation", requestFrame(rawRequest, "TE: trailers\r\n")],
  ["trailer", requestFrame(rawRequest, "Trailer: X-Trailer\r\n")],
  ["proxy connection", requestFrame(rawRequest, "Proxy-Connection: keep-alive\r\n")],
  ["connection extension", requestFrame(rawRequest, "Connection: keep-alive, x-extra\r\n")],
  ["compression", requestFrame(rawRequest, "Content-Encoding: gzip\r\n")],
  ["expect continue", requestFrame(rawRequest, "Expect: 100-continue\r\n")],
  ["unknown expectation", requestFrame(rawRequest, "Expect: something-else\r\n")],
  ["upgrade", requestFrame(rawRequest, "Connection: upgrade\r\nUpgrade: websocket\r\n")],
  ["connect", "CONNECT sandbox:443 HTTP/1.1\r\nHost: sandbox\r\n\r\n"],
] as const)("refuses the sandbox %s before provider contact", async (_kind, frame) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  expect(await f.send(frame)).toBe(refusal);
  expect(f.proxy.report().cause).toBe("request-refused");
  expect(f.egress.lookup).not.toHaveBeenCalled();
  expect(f.checkRequest).not.toHaveBeenCalled();
  expect(await f.send()).toBe(refusal);
});

it.each([
  [
    "redirect",
    "HTTP/1.1 302 Found\r\nLocation: https://example.invalid/\r\nContent-Length: 0\r\n\r\n",
    "provider-failed",
  ],
  ["rate limit", "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n", "provider-failed"],
  [
    "server error",
    "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
    "provider-failed",
  ],
  ["informational", "HTTP/1.1 103 Early Hints\r\n\r\n" + replyFrame(), "provider-failed"],
  ["compressed", replyFrame(rawReply, "Content-Encoding: gzip\r\n"), "reply-refused"],
  [
    "incorrect media type",
    replyFrame().replace("text/event-stream", "application/json"),
    "reply-refused",
  ],
  [
    "repeated media type",
    replyFrame(rawReply, "Content-Type: text/event-stream\r\n"),
    "reply-refused",
  ],
  ["cut-off fixed length", replyFrame().slice(0, -1), "provider-failed"],
  [
    "cut-off chunked",
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream\r\n\r\n4\r\npart\r\n",
    "provider-failed",
  ],
  ["close-delimited", replyFrame().replace("Content-Length: 14\r\n", ""), "reply-refused"],
  [
    "trailer",
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream\r\n\r\n4\r\npart\r\n0\r\nX-Trailer: marker\r\n\r\n",
    "reply-refused",
  ],
] as const)(
  "refuses the provider's %s reply without forwarding headers, status, or fragments",
  async (_kind, frame, cause) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    f.setAnswer((socket) => socket.end(frame));
    expect(await f.send()).toBe(refusal);
    await f.providerClosed;
    expect(f.proxy.report().cause).toBe(cause);
    expect(f.checkReply).not.toHaveBeenCalled();
    expect(await f.send()).toBe(refusal);
    expect(f.egress.connect).toHaveBeenCalledOnce();
  },
);

function chunkedReply(body: string) {
  return (
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream; charset=UTF-8\r\n\r\n" +
    body.length.toString(16) +
    "\r\n" +
    body +
    "\r\n0\r\n\r\n"
  );
}

it("allows chunked provider framing at the reply byte ceiling", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { replyBytes: rawReply.length } });
  f.setAnswer((socket) => socket.end(chunkedReply(rawReply)));
  expect(await f.send()).toBe(success);
  expect(f.proxy.report().replyBytes).toBe(rawReply.length);
});

it("stops on a streamed reply one byte over the ceiling", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { replyBytes: rawReply.length } });
  f.setAnswer((socket) => socket.end(chunkedReply(rawReply + "!")));
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report()).toMatchObject({ cause: "limit", replyBytes: rawReply.length + 1 });
  expect(f.checkReply).not.toHaveBeenCalled();
});

it("stops on a declared reply above the ceiling before invoking the checker", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { replyBytes: rawReply.length - 1 } });
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("limit");
  expect(f.checkReply).not.toHaveBeenCalled();
});

it("enforces request bytes and request count at the limit and one over", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { requestBytes: rawRequest.length, requests: 1 } });
  expect(await f.send()).toBe(success);
  expect(f.proxy.report().requests).toBe(1);
  expect(f.proxy.report().requestBytes).toBe(rawRequest.length);
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("limit");
  expect(f.egress.connect).toHaveBeenCalledOnce();
});

it("stops a request one byte over its ceiling before the checker or provider", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { requestBytes: rawRequest.length } });
  expect(await f.send(requestFrame(rawRequest + "!"))).toBe(refusal);
  expect(f.proxy.report().cause).toBe("limit");
  expect(f.checkRequest).not.toHaveBeenCalled();
  expect(f.egress.lookup).not.toHaveBeenCalled();
});

it.each(["request", "reply"] as const)("applies the byte limit to the rebuilt %s", async (side) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, {
    limits: { requestBytes: rawRequest.length, replyBytes: rawReply.length },
  });
  const bytes = Buffer.alloc((side === "request" ? rawRequest.length : rawReply.length) + 1);
  (side === "request" ? f.checkRequest : f.checkReply).mockReturnValue({ ok: true, body: bytes });
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("limit");
  expect(f.egress.connect).toHaveBeenCalledTimes(side === "request" ? 0 : 1);
});

it("closes idle connections at the configured open-connection limit plus one", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { connections: 2 } });
  const first = await f.client();
  const second = await f.client();
  expect(f.proxy.report().cause).toBeUndefined();
  const excess = await f.client();
  expect(await Promise.all([first.done, second.done, excess.done])).toEqual([
    refusal,
    refusal,
    refusal,
  ]);
  expect(f.proxy.report().cause).toBe("limit");
  expect(f.egress.lookup).not.toHaveBeenCalled();
});

it.each([187, 188])(
  "enforces the HTTP parser header boundary with %i filler bytes",
  async (size) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope, { limits: { headerBytes: 256 } });
    const result = await f.send(
      requestFrame(rawRequest, "Connection: close\r\nX-Fill: " + "x".repeat(size) + "\r\n"),
    );
    expect(result).toBe(size === 187 ? success : refusal);
    expect(f.proxy.report().cause).toBe(size === 187 ? undefined : "limit");
  },
);

it("applies the header cap upstream as well", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { headerBytes: 256 } });
  f.setAnswer((socket) => socket.end(replyFrame(rawReply, "X-Large: " + "x".repeat(256) + "\r\n")));
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("limit");
  expect(f.checkReply).not.toHaveBeenCalled();
});

it.each([249, 250])("enforces body receive time at %i ms", async (elapsed) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { requestBodyMs: 250 } });
  const headers = NodeEvents.EventEmitter.once(f.server, "request");
  const peer = await f.client();
  peer.socket.write(requestFrame().slice(0, -1));
  await headers;
  await vi.advanceTimersByTimeAsync(elapsed);
  if (elapsed === 249) peer.socket.write(rawRequest.slice(-1));
  expect(await peer.done).toBe(elapsed === 249 ? success : refusal);
  expect(f.proxy.report().cause).toBe(elapsed === 249 ? undefined : "limit");
  expect(f.egress.connect).toHaveBeenCalledTimes(elapsed === 249 ? 1 : 0);
});

it.each([499, 500])("enforces the whole-exchange time at %i ms", async (elapsed) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { requestMs: 500 } });
  const reply = Promise.withResolvers<NodeTls.TLSSocket>();
  f.setAnswer(reply.resolve);
  const request = f.send();
  const socket = await reply.promise;
  await vi.advanceTimersByTimeAsync(elapsed);
  if (elapsed === 499) socket.end(replyFrame());
  expect(await request).toBe(elapsed === 499 ? success : refusal);
  expect(f.proxy.report().cause).toBe(elapsed === 499 ? undefined : "limit");
});

it("rejects an address list without a public destination before connecting", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.egress.lookup.mockResolvedValueOnce(addresses.slice(0, 2));
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("provider-failed");
  expect(f.egress.connect).not.toHaveBeenCalled();
});

it.each(["::ffff:8.8.8.8", "0000:0:0:0:0:FFFF:0808:0808"])(
  "rejects the IPv4-mapped IPv6 DNS answer %s before connecting",
  async (address) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    f.egress.lookup.mockResolvedValueOnce([{ family: 6, address }]);
    expect(await f.send()).toBe(refusal);
    expect(f.proxy.report().cause).toBe("provider-failed");
    expect(f.egress.connect).not.toHaveBeenCalled();
  },
);

it("refuses a wrong-name TLS certificate before handing over any request", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.egress.tls.mockImplementationOnce((settings) => f.connectTls(settings, "wrong.invalid"));
  expect(await f.send()).toBe(refusal);
  await f.providerClosed;
  expect(f.proxy.report().cause).toBe("provider-failed");
  expect(f.providerBytes()).toBe(0);
  expect(f.egress.request).not.toHaveBeenCalled();
});

it.each(["request", "scan", "reply"] as const)(
  "suppresses markers and credential in %s refusal",
  async (side) => {
    await using scope = new AsyncDisposableStack();
    const f = await fixture(scope);
    const marker = "synthetic-refusal-marker";
    const message = marker + credential;
    using stderr = vi.spyOn(process.stderr, "write");
    using stdout = vi.spyOn(process.stdout, "write");
    if (side === "request")
      f.checkRequest.mockImplementation(() => {
        throw new Error(message);
      });
    if (side === "scan") f.scan.mockReturnValue(false);
    if (side === "reply") {
      f.setAnswer((socket) => socket.end(replyFrame(message)));
      f.checkReply.mockReturnValue({ ok: false, reason: "reply-refused" });
    }
    const output = await f.send(
      requestFrame(side === "reply" ? rawRequest : JSON.stringify(marker)),
    );
    expect(output).toBe(refusal);
    expect(f.proxy.report().cause).toBe(side === "reply" ? "reply-refused" : "request-refused");
    expect(f.egress.connect).toHaveBeenCalledTimes(side === "reply" ? 1 : 0);
    const publicData = JSON.stringify([
      output,
      f.proxy.report(),
      stdout.mock.calls.map(([chunk]) => String(chunk)),
      stderr.mock.calls.map(([chunk]) => String(chunk)),
    ]);
    expect(publicData).not.toContain(marker);
    expect(publicData).not.toContain(credential);
  },
);

it("closes idempotently and keeps the first stop reason", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  const peer = await f.client();
  await Promise.all([f.proxy.close(), f.proxy.close()]);
  expect(await peer.done).toBe(refusal);
  f.proxy.stop();
  expect(f.proxy.report().cause).toBe("closed");
});

it("refuses a provider reply that reflects the credential in its rebuilt body", async () => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope);
  f.setAnswer((socket) => socket.end(replyFrame("synthetic echo " + credential)));
  f.checkReply.mockImplementation((body) => ({ ok: true, body }));
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("reply-refused");
});

function delta(value: unknown) {
  return { choices: [{ delta: value }] };
}

function toolCall(index: number, args: string) {
  return { index, function: { arguments: args } };
}

it.each([
  [
    "two content events",
    events(delta({ content: "synthetic-" }), delta({ content: "credential" })),
  ],
  ["many content events", events(...Array.from(credential, (content) => delta({ content })))],
  [
    "reasoning text",
    events(delta({ reasoning_content: "synthetic" }), delta({ reasoning_content: "-credential" })),
  ],
  [
    "tool arguments",
    events(
      delta({ tool_calls: [toolCall(0, "synthetic-")] }),
      delta({ tool_calls: [toolCall(0, "credential")] }),
    ),
  ],
  [
    "interleaved tool calls",
    events(
      delta({ tool_calls: [toolCall(0, "synthetic-"), toolCall(1, "other")] }),
      delta({ tool_calls: [toolCall(1, " text"), toolCall(0, "credential")] }),
    ),
  ],
  [
    "interleaved choices",
    events(
      { choices: [{ index: 1, delta: { content: "synthetic-" } }] },
      {
        choices: [
          { index: 0, delta: { content: "other" } },
          { index: 1, delta: { content: "credential" } },
        ],
      },
    ),
  ],
  [
    "an escaped string",
    events(delta({ content: credential })).replace("synthetic", String.raw`\u0073ynthetic`),
  ],
  [
    "an escaped key",
    events({ [credential]: true }).replace("synthetic", String.raw`\u0073ynthetic`),
  ],
  ["a broken event", 'data: {"delta":\n\n' + cleanReply],
] as const)("refuses a rebuilt reply with %s", async (_kind, body) => {
  await using scope = new AsyncDisposableStack();
  const f = await fixture(scope, { limits: { replyBytes: body.length } });
  f.checkReply.mockReturnValue({ ok: true, body: Buffer.from(body) });
  expect(await f.send()).toBe(refusal);
  expect(f.proxy.report().cause).toBe("reply-refused");
});

it("passes a long reply and keeps separate fields and parallel calls distinct", async () => {
  await using scope = new AsyncDisposableStack();
  const body = events(
    delta({ content: "synthetic-", tool_calls: [toolCall(0, "synthetic-")] }),
    delta({ reasoning_content: "credential", tool_calls: [toolCall(1, "credential")] }),
    ...Array.from({ length: 2_000 }, () => delta({ content: "normal text " })),
  );
  const f = await fixture(scope, { limits: { replyBytes: body.length } });
  f.checkReply.mockReturnValue({ ok: true, body: Buffer.from(body) });
  expect(await f.send()).toBe(successFrame(body));
  expect(f.proxy.report().cause).toBeUndefined();
});
