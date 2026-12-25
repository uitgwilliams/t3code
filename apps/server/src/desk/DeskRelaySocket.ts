import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
// oxlint-disable effecttsgo/node-builtin-import -- Node owns Unix socket bind and inode-checked publication.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { deskSha256, parseDeskJson } from "./DeskJson.ts";

type DispatchResult = { readonly result: unknown } | { readonly error: string };
const fileName = "desk-relay-rpc.json";
const MAX_FRAME = 65_536;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

async function privateDirectory(path: string, uid: number, create: boolean) {
  try {
    if (create)
      await NodeFSP.mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    const stat = await NodeFSP.lstat(path);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o7777) === 0o700;
  } catch {
    return false;
  }
}

export async function startDeskRelaySocket(options: {
  readonly stateDir: string;
  readonly runtimeDir: string | undefined;
  readonly environmentId: string;
  readonly serverInstanceId: string;
  readonly dispatch: (request: Record<string, unknown>) => Promise<DispatchResult>;
}) {
  const uid = process.getuid?.();
  if (uid === undefined || !(await privateDirectory(options.stateDir, uid, false))) {
    throw new Error("Desk relay state directory is unavailable.");
  }
  const stateDir = await NodeFSP.realpath(options.stateDir);
  const descriptorPath = NodePath.join(stateDir, fileName);
  const authToken = NodeCrypto.randomBytes(32).toString("hex");
  const idHash = deskSha256(stateDir).slice(0, 24);
  const hashedName = `desk-relay-${idHash}.sock`;
  const maxPath = HostProcess.Platform.defaultValue() === "darwin" ? 103 : 107;
  const xdg = options.runtimeDir;
  const choices = [
    ...(xdg && NodePath.isAbsolute(xdg) && (await privateDirectory(xdg, uid, false))
      ? [[NodePath.join(xdg, "t3code"), hashedName] as const]
      : []),
    [NodePath.join(stateDir, "run"), "desk-relay.sock"] as const,
    [`/tmp/t3code-${uid}`, hashedName] as const,
  ];
  let socketPath: string | undefined;
  let bindPath: string | undefined;
  for (const [directory, name] of choices) {
    const published = NodePath.join(directory, name);
    const temporary = NodePath.join(directory, `.dr-${NodeCrypto.randomBytes(8).toString("hex")}`);
    if (Buffer.byteLength(published) > maxPath || Buffer.byteLength(temporary) > maxPath) continue;
    if (!(await privateDirectory(directory, uid, true))) continue;
    socketPath = published;
    bindPath = temporary;
    break;
  }
  if (socketPath === undefined || bindPath === undefined)
    throw new Error("Desk relay socket path is unavailable.");

  const active = new Set<NodeNet.Socket>();
  const secret = Buffer.from(authToken, "hex");
  const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
    active.add(socket);
    // oxlint-disable-next-line effecttsgo/global-timers -- Node socket callbacks own this deadline.
    const deadline = setTimeout(() => socket.destroy(), 4500);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      active.delete(socket);
      clearTimeout(deadline);
    });
    let buffer = Buffer.alloc(0);
    let handled = false;
    socket.on("end", () => {
      if (!handled) socket.destroy();
    });
    const respond = (id: string, reply: DispatchResult) => {
      if (socket.destroyed) return;
      const frame =
        "error" in reply
          ? { version: 1, id, ok: false, error: { code: reply.error, message: reply.error } }
          : { version: 1, id, ok: true, result: reply.result };
      const encoded = JSON.stringify(frame) + "\n";
      if (Buffer.byteLength(encoded) > MAX_FRAME) socket.destroy();
      else socket.end(encoded);
    };
    socket.on("data", (chunk: Buffer) => {
      if (handled || buffer.length + chunk.length > MAX_FRAME) {
        socket.destroy();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if (newline === -1) return;
      handled = true;
      if (newline !== buffer.length - 1) {
        socket.destroy();
        return;
      }
      let request: Record<string, unknown>;
      try {
        request = parseDeskJson(buffer.subarray(0, newline));
      } catch {
        socket.destroy();
        return;
      }
      const id = typeof request.id === "string" && uuid.test(request.id) ? request.id : "invalid";
      if (
        typeof request.authToken !== "string" ||
        !/^[a-f0-9]{64}$/.test(request.authToken) ||
        !NodeCrypto.timingSafeEqual(secret, Buffer.from(request.authToken, "hex")) ||
        request.environmentId !== options.environmentId
      ) {
        respond(id, { error: "unauthorized" });
        return;
      }
      if (
        request.version !== 1 ||
        id === "invalid" ||
        !Object.keys(request).every((key) =>
          ["version", "id", "authToken", "environmentId", "method", "params"].includes(key),
        )
      ) {
        respond(id, { error: "invalid_request" });
        return;
      }
      void options.dispatch({ method: request.method, params: request.params }).then(
        (reply) => respond(id, reply),
        () => respond(id, { error: "storage_error" }),
      );
    });
  });
  let socketStat: Awaited<ReturnType<typeof NodeFSP.lstat>> | undefined;
  let descriptorStat: Awaited<ReturnType<typeof NodeFSP.lstat>> | undefined;
  const tempDescriptor = NodePath.join(
    stateDir,
    `.desk-relay-${NodeCrypto.randomBytes(12).toString("hex")}.json`,
  );

  const unlinkIfSame = async (path: string, expected: typeof socketStat) => {
    if (expected === undefined) return;
    await NodeFSP.lstat(path)
      .then(async (actual) => {
        if (actual.dev === expected.dev && actual.ino === expected.ino) await NodeFSP.unlink(path);
      })
      .catch(() => {});
  };
  const close = async () => {
    await unlinkIfSame(descriptorPath, descriptorStat);
    await unlinkIfSame(socketPath, socketStat);
    for (const socket of active) socket.destroy();
    secret.fill(0);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlinkIfSame(bindPath, socketStat);
    await unlinkIfSame(tempDescriptor, descriptorStat);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(bindPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    socketStat = await NodeFSP.lstat(bindPath);
    await NodeFSP.chmod(bindPath, 0o600);
    await NodeFSP.rename(bindPath, socketPath);
    const published = await NodeFSP.lstat(socketPath);
    if (
      !published.isSocket() ||
      published.uid !== uid ||
      published.ino !== socketStat.ino ||
      published.dev !== socketStat.dev ||
      (published.mode & 0o7777) !== 0o600
    ) {
      throw new Error("Desk relay socket is not private.");
    }
    const temporary = await NodeFSP.open(tempDescriptor, "wx", 0o600);
    try {
      descriptorStat = await temporary.stat();
      await temporary.chmod(0o600);
      await temporary.writeFile(
        JSON.stringify({
          version: 1,
          socketPath,
          environmentId: options.environmentId,
          pid: process.pid,
          serverInstanceId: options.serverInstanceId,
          authToken,
          startedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        }) + "\n",
      );
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    await NodeFSP.rename(tempDescriptor, descriptorPath);
    return { socketPath, authToken, close };
  } catch (error) {
    await close();
    throw error;
  }
}
