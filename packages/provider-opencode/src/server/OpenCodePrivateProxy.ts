// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- This transport owns sockets and their deadlines outside the Effect runtime.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeTls from "node:tls";
import * as NodeUtil from "node:util";

import { isPublicFaviconHost } from "@t3tools/shared/hostClassification";
import * as Redacted from "effect/Redacted";

const providerHost = "opencode.ai";
const chatPath = "/v1/chat/completions";
const checkIntervalMs = 250;
const checkTimeoutMs = 1_000;
const maxTimerMs = 2 ** 31 - 1;
const refusal = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

type EndCause =
  | "limit"
  | "expired"
  | "stopped"
  | "request-refused"
  | "reply-refused"
  | "provider-failed"
  | "closed";

type PrivateWireResult =
  | { readonly ok: true; readonly body: Uint8Array }
  | { readonly ok: false; readonly reason: "request-refused" | "reply-refused" };
type CheckBody = (bytes: Uint8Array) => PrivateWireResult;

type ProxyInput = {
  readonly socketPath: string;
  readonly expiresAt: number;
  readonly credential: Redacted.Redacted<string>;
  readonly checkRequest: CheckBody;
  readonly checkReply: CheckBody;
  readonly scanText: (text: string) => boolean;
  readonly stillAllowed: (signal: AbortSignal) => Promise<boolean>;
  readonly mayProceedNow: () => boolean;
  readonly limits: {
    readonly requests: number;
    readonly requestBytes: number;
    readonly replyBytes: number;
    readonly requestMs: number;
    readonly requestBodyMs: number;
    readonly headerBytes: number;
    readonly connections: number;
  };
};

type Exchange = {
  readonly cancel: AbortController;
  readonly deadline: number;
  provider?: NodeNet.Socket;
  readonly poll: ReturnType<typeof setInterval>;
  readonly timer: ReturnType<typeof setTimeout>;
  check?: Promise<void>;
};

async function abortable<A>(work: Promise<A>, signal: AbortSignal): Promise<A> {
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(new Error("stopped"));
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function connected(socket: NodeNet.Socket, event: string, signal: AbortSignal) {
  const closed = new AbortController();
  const abort = () => closed.abort();
  socket.once("close", abort);
  try {
    await NodeEvents.EventEmitter.once(socket, event, {
      signal: AbortSignal.any([signal, closed.signal]),
    });
  } finally {
    socket.off("close", abort);
  }
}

async function providerAddress() {
  const local = new Set(
    Object.values(NodeOS.networkInterfaces()).flatMap(
      (entries) => entries?.map(({ address }) => address) ?? [],
    ),
  );
  const records = (await NodeDnsPromises.lookup(providerHost, { all: true })).filter(
    ({ address, family }) =>
      (family === 4 || family === 6) &&
      NodeNet.isIP(address) === family &&
      isPublicFaviconHost(address) &&
      !local.has(address),
  );
  const address = records.find((record) => record.family === 4) ?? records[0];
  if (!address) throw new Error("provider-failed");
  return address;
}

function requestLength(request: NodeHttp.IncomingMessage) {
  const headers = request.headersDistinct;
  const length = headers["content-length"];
  const connection = headers.connection;
  if (
    request.httpVersion !== "1.1" ||
    request.method !== "POST" ||
    request.url !== chatPath ||
    headers.host?.length !== 1 ||
    length?.length !== 1 ||
    !/^(0|[1-9][0-9]*)$/.test(length[0] ?? "") ||
    (connection !== undefined &&
      (connection.length !== 1 || !/^(close|keep-alive)$/i.test(connection[0] ?? ""))) ||
    [
      "content-encoding",
      "expect",
      "proxy-connection",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
    ].some((name) => headers[name] !== undefined)
  ) {
    return undefined;
  }
  return Number(length[0]);
}

function replyLength(reply: NodeHttp.IncomingMessage) {
  const headers = reply.headersDistinct;
  const contentType = headers["content-type"];
  const length = headers["content-length"];
  const encoding = headers["transfer-encoding"];
  if (
    reply.httpVersion !== "1.1" ||
    contentType?.length !== 1 ||
    !/^text\/event-stream(?:;\s*charset=utf-8)?$/i.test(contentType[0] ?? "") ||
    headers["content-encoding"] !== undefined ||
    headers.trailer !== undefined ||
    headers.upgrade !== undefined
  ) {
    return undefined;
  }
  if (length === undefined) {
    return encoding?.length === 1 && encoding[0]?.toLowerCase() === "chunked" ? null : undefined;
  }
  return encoding === undefined && length.length === 1 && /^(0|[1-9][0-9]*)$/.test(length[0] ?? "")
    ? Number(length[0])
    : undefined;
}

// A host stop and the socket writes share a synchronous turn. A STOP file created after the
// final synchronous file check can miss that write. Once observed, it stops future writes.
export async function startOpenCodePrivateProxy(input: ProxyInput) {
  const limits = { ...input.limits };
  let credential: string;
  let authorization: string;
  try {
    // Node's HTTP and stream debug logs can print raw packets and chunks.
    if (
      ["http", "https", "stream", "net", "tls"].some(
        (section) => NodeUtil.debuglog(section).enabled,
      )
    ) {
      throw new Error("closed");
    }
    if (
      !Number.isSafeInteger(input.expiresAt) ||
      [
        limits.requests,
        limits.requestBytes,
        limits.replyBytes,
        limits.requestMs,
        limits.requestBodyMs,
        limits.headerBytes,
        limits.connections,
      ].some((limit) => !Number.isInteger(limit) || limit < 1 || limit > maxTimerMs)
    ) {
      throw new Error("closed");
    }
    credential = Redacted.value(input.credential);
    if (credential.length === 0) throw new Error("closed");
    authorization = "Bearer " + credential;
    NodeHttp.validateHeaderValue("authorization", authorization);
  } catch {
    throw new Error("closed");
  }

  // Translate the absolute deadline once so later wall-clock changes cannot extend the job.
  const deadline = performance.now() + (input.expiresAt - Date.now());
  const sockets = new Map<NodeNet.Socket, ReturnType<typeof setTimeout>>();
  const answered = new WeakSet<NodeNet.Socket>();
  let cause: EndCause | undefined;
  let active: Exchange | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let requests = 0;
  let requestBytes = 0;
  let replyBytes = 0;

  function refuse(socket: NodeNet.Socket) {
    if (answered.has(socket) || !socket.writable || socket.destroyed) return;
    answered.add(socket);
    socket.end(refusal);
    socket.destroySoon();
  }

  function finish(exchange: Exchange) {
    active = undefined;
    clearInterval(exchange.poll);
    clearTimeout(exchange.timer);
    exchange.provider?.destroy();
    exchange.cancel.abort();
  }

  function stop(reason: EndCause) {
    if (cause !== undefined) return;
    cause = reason;
    clearTimeout(deadlineTimer);
    if (active !== undefined) finish(active);
    for (const socket of sockets.keys()) refuse(socket);
  }

  function open() {
    if (cause !== undefined) return false;
    const now = performance.now();
    if (now >= deadline) stop("expired");
    else if (active && now >= active.deadline) stop("limit");
    return cause === undefined;
  }

  function checkStopFile() {
    try {
      if (input.mayProceedNow() === true) return true;
    } catch {
      // A failed lookup has the same meaning as a present stop file.
    }
    stop("stopped");
    return false;
  }

  function checkPolicy(exchange: Exchange) {
    const signal = exchange.cancel.signal;
    const timer = setTimeout(() => stop("stopped"), checkTimeoutMs);
    const started = performance.now();
    const check = (async () => {
      try {
        const allowed = await abortable(
          Promise.resolve().then(() => {
            signal.throwIfAborted();
            return input.stillAllowed(signal);
          }),
          signal,
        );
        if (allowed !== true || performance.now() - started >= checkTimeoutMs) stop("stopped");
      } catch {
        if (!signal.aborted) stop("stopped");
      } finally {
        clearTimeout(timer);
        delete exchange.check;
      }
    })();
    exchange.check = check;
    return check;
  }

  async function freshPolicyCheck(exchange: Exchange) {
    if (exchange.check) await exchange.check;
    if (!open()) return false;
    await checkPolicy(exchange);
    return open();
  }

  function poll() {
    const exchange = active;
    if (!exchange || !open() || !checkStopFile() || exchange.check) return;
    void checkPolicy(exchange);
  }

  function armDeadline() {
    if (!open()) return;
    const delay = Math.min(maxTimerMs, Math.ceil(deadline - performance.now()));
    deadlineTimer = setTimeout(armDeadline, delay);
  }

  function trackProvider(exchange: Exchange, socket: NodeNet.Socket) {
    exchange.provider = socket;
    socket.on("error", () => socket.destroy());
  }

  async function requestProvider(exchange: Exchange, body: Buffer) {
    const signal = exchange.cancel.signal;
    const address = await abortable(providerAddress(), signal);
    if (!open()) return undefined;
    const tcp = NodeNet.connect({ host: address.address, family: address.family, port: 443 });
    trackProvider(exchange, tcp);
    await connected(tcp, "connect", signal);
    if (!open()) return undefined;
    const secure = NodeTls.connect({
      socket: tcp,
      host: address.address,
      servername: providerHost,
      rejectUnauthorized: true,
      ALPNProtocols: ["http/1.1"],
    });
    trackProvider(exchange, secure);
    await connected(secure, "secureConnect", signal);
    if (!open()) return undefined;
    if (!secure.authorized) throw new Error("provider-failed");

    const request = NodeHttps.request({
      hostname: providerHost,
      path: "/inference/go/openai" + chatPath,
      method: "POST",
      createConnection: () => secure,
      maxHeaderSize: limits.headerBytes,
      headers: {
        host: providerHost,
        authorization,
        accept: "text/event-stream",
        "content-type": "application/json",
        "content-length": body.byteLength,
        connection: "close",
      },
    });
    request.maxHeadersCount = 0;
    const result = Promise.withResolvers<NodeHttp.IncomingMessage>();
    let sent = false;
    let received = false;
    request.once("response", (reply) => {
      reply.on("error", () => stop("provider-failed"));
      if (!sent) return stop("provider-failed");
      received = true;
      result.resolve(reply);
    });
    request.on("error", (error) => {
      stop("code" in error && error.code === "HPE_HEADER_OVERFLOW" ? "limit" : "provider-failed");
    });
    request.on("close", () => {
      if (!received && open()) stop("provider-failed");
    });
    request.on("information", () => stop("provider-failed"));
    request.on("upgrade", () => stop("provider-failed"));

    await NodeEvents.EventEmitter.once(request, "socket", { signal });
    if (!(await freshPolicyCheck(exchange))) return undefined;
    if (request.socket !== secure || secure.destroyed || !secure.writable) {
      throw new Error("provider-failed");
    }
    // Node hands end(body) to the attached, verified socket in this turn. TLS and the kernel
    // may have already buffered handed-off bytes when a later stop destroys the connection.
    if (!open() || !checkStopFile() || !open()) return undefined;
    sent = true;
    request.end(body);
    return abortable(result.promise, signal);
  }

  async function handle(
    exchange: Exchange,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    length: number,
  ) {
    let stage: EndCause = "request-refused";
    const bodyDeadline = performance.now() + limits.requestBodyMs;
    const bodyTimer = setTimeout(() => stop("limit"), limits.requestBodyMs);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request.iterator({
        destroyOnReturn: false,
      }) as AsyncIterable<Buffer>) {
        size += chunk.byteLength;
        requestBytes += chunk.byteLength;
        if (size > length || size > limits.requestBytes) return stop("limit");
        chunks.push(chunk);
      }
      clearTimeout(bodyTimer);
      if (!open()) return;
      if (performance.now() >= bodyDeadline) return stop("limit");
      if (!request.complete || size !== length) return stop("request-refused");
      const bytes = Buffer.concat(chunks, size);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const checked = input.checkRequest(bytes);
      if (!checked.ok || input.scanText(text) !== true) {
        return stop("request-refused");
      }
      if (checked.body.byteLength > limits.requestBytes) return stop("limit");
      const body = Buffer.from(checked.body);
      if (!(await freshPolicyCheck(exchange))) return;
      stage = "provider-failed";
      const reply = await requestProvider(exchange, body);
      if (!reply || !open()) return;
      if (reply.statusCode !== 200) return stop("provider-failed");
      const expected = replyLength(reply);
      if (expected === undefined) return stop("reply-refused");
      if (expected !== null && expected > limits.replyBytes) return stop("limit");
      const parts: Buffer[] = [];
      let received = 0;
      for await (const chunk of reply as AsyncIterable<Buffer>) {
        received += chunk.byteLength;
        replyBytes += chunk.byteLength;
        if (received > limits.replyBytes) return stop("limit");
        parts.push(chunk);
      }
      if (!open()) return;
      if (!reply.complete || (expected !== null && received !== expected)) {
        return stop("provider-failed");
      }
      stage = "reply-refused";
      if (reply.rawTrailers.length > 0) return stop("reply-refused");
      const rebuilt = input.checkReply(Buffer.concat(parts, received));
      if (!rebuilt.ok) return stop("reply-refused");
      if (rebuilt.body.byteLength > limits.replyBytes) return stop("limit");
      const payload = Buffer.from(rebuilt.body);
      if (payload.includes(credential)) return stop("reply-refused");
      if (!(await freshPolicyCheck(exchange))) return;
      response.sendDate = false;
      response.setHeader("content-type", "text/event-stream");
      response.setHeader("content-length", payload.byteLength);
      response.setHeader("connection", "close");
      if (!open() || !checkStopFile() || !open()) return;
      response.end(payload);
      answered.add(request.socket);
      finish(exchange);
    } catch {
      stop(stage);
    } finally {
      clearTimeout(bodyTimer);
    }
  }

  const server = NodeHttp.createServer(
    {
      maxHeaderSize: limits.headerBytes,
      requireHostHeader: false,
    },
    (request, response) => {
      if (!open()) return refuse(request.socket);
      if (active || requests >= limits.requests) return stop("limit");
      const length = requestLength(request);
      if (length === undefined) return stop("request-refused");
      if (length > limits.requestBytes) return stop("limit");
      requests++;
      clearTimeout(sockets.get(request.socket));
      const exchange: Exchange = {
        cancel: new AbortController(),
        deadline: performance.now() + limits.requestMs,
        poll: setInterval(poll, checkIntervalMs),
        timer: setTimeout(() => {
          if (performance.now() >= deadline) stop("expired");
          else stop("limit");
        }, limits.requestMs),
      };
      active = exchange;
      response.on("close", () => {
        if (active === exchange) stop("closed");
      });
      void handle(exchange, request, response, length);
    },
  );
  server.maxHeadersCount = 0;
  server.on("connection", (socket) => {
    socket.on("error", () => socket.destroy());
    if (!open()) return refuse(socket);
    if (sockets.size >= limits.connections) {
      stop("limit");
      return refuse(socket);
    }
    const timer = setTimeout(() => stop("limit"), limits.requestBodyMs);
    sockets.set(socket, timer);
    socket.on("close", () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
  });
  server.on("clientError", (error, socket) => {
    stop("code" in error && error.code === "HPE_HEADER_OVERFLOW" ? "limit" : "request-refused");
    if (socket instanceof NodeNet.Socket) refuse(socket);
    else socket.destroy();
  });
  server.on("checkContinue", (request) => {
    stop("request-refused");
    refuse(request.socket);
  });
  server.on("checkExpectation", (request) => {
    stop("request-refused");
    refuse(request.socket);
  });
  server.on("connect", (request) => {
    stop("request-refused");
    refuse(request.socket);
  });
  server.on("upgrade", (request) => {
    stop("request-refused");
    refuse(request.socket);
  });
  server.on("error", () => stop("closed"));
  try {
    server.listen(input.socketPath);
    await NodeEvents.EventEmitter.once(server, "listening");
  } catch {
    stop("closed");
    throw new Error("closed");
  }

  armDeadline();
  let closing: Promise<void> | undefined;
  return {
    stop: () => stop("stopped"),
    report: () => ({ cause, requests, requestBytes, replyBytes }),
    close: () => {
      stop("closed");
      return (closing ??= new Promise<void>((resolve) => server.close(() => resolve())));
    },
  };
}
