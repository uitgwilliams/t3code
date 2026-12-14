// oxlint-disable effecttsgo/node-builtin-import -- The authority pipe requires native open flags and inherited descriptors.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Context from "effect/Context";

const mkfifo = NodeUtil.promisify(NodeChildProcess.execFile);
const maxStdoutBytes = 256 * 1024;

export interface RoleRoutingWriterIdentity {
  readonly sessionId: string;
  readonly transportClass: "direct_local" | "direct_tailscale";
}

export const RoleRoutingWriterIdentity = Context.Reference<RoleRoutingWriterIdentity | undefined>(
  "t3/roleRouting/RoleRoutingWriterIdentity",
  { defaultValue: () => undefined },
);

export interface RoleRoutingWriteCommand {
  readonly operation: "set" | "preset" | "reset" | "rollback" | "accept-rank";
  readonly scope: string;
  readonly expect: number | string;
  readonly payload: unknown;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: Readonly<Record<string, unknown>>;
}

export interface RoleRoutingCommandOutput {
  readonly exitCode: number;
  readonly stdout: unknown;
}

export function runRouterWithStdin(
  file: string,
  args: readonly string[],
  payload: string,
  signal: AbortSignal,
  readFd?: number,
): Promise<RoleRoutingCommandOutput | null> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(file, args, {
      signal,
      stdio: ["pipe", "pipe", "ignore", ...(readFd === undefined ? [] : [readFd])],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxStdoutBytes) {
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.stdin?.on("error", () => {
      // The router may reject the request before draining stdin.
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      if (code === null || totalBytes > maxStdoutBytes) {
        resolve(null);
        return;
      }
      let stdout: unknown;
      try {
        stdout = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        stdout = null;
      }
      resolve({ exitCode: code, stdout });
    });
    child.stdin?.end(payload, "utf8");
  });
}

function canonical(value: unknown): string {
  // Match Router's sorted, ASCII-escaped Python JSON.
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : item,
  ).replace(
    /[\u007f-\uffff]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

const sha256 = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonical(value)).digest("hex");

export function createRoleRoutingWriter(file = "uit-roles", prefixArgs: readonly string[] = []) {
  const key = NodeCrypto.randomBytes(32);
  return async (
    command: RoleRoutingWriteCommand,
    identity: RoleRoutingWriterIdentity,
    signal: AbortSignal,
    nowMillis: number,
  ): Promise<RoleRoutingCommandOutput | null> => {
    const uid = process.getuid?.();
    if (uid === undefined || !NodeFS.constants.O_NOFOLLOW || !NodeFS.constants.O_NONBLOCK)
      return null;
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-roles-"));
    const path = NodePath.join(directory, "authority");
    let reader: NodeFSP.FileHandle | undefined;
    let writer: NodeFSP.FileHandle | undefined;
    let removed = false;
    try {
      const directoryInfo = await NodeFSP.lstat(directory);
      if (directoryInfo.uid !== uid || (directoryInfo.mode & 0o7777) !== 0o700) return null;
      await mkfifo("/usr/bin/mkfifo", ["-m", "0600", path], { signal });
      const flags = NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW;
      reader = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | flags);
      writer = await NodeFSP.open(path, NodeFS.constants.O_WRONLY | flags);
      const readInfo = await reader.stat();
      const writeInfo = await writer.stat();
      if (
        !readInfo.isFIFO() ||
        readInfo.uid !== uid ||
        (readInfo.mode & 0o7777) !== 0o600 ||
        readInfo.ino !== writeInfo.ino ||
        readInfo.dev !== writeInfo.dev
      )
        return null;
      await NodeFSP.unlink(path);
      await NodeFSP.rmdir(directory);
      removed = true;
      if ((await reader.stat()).nlink !== 0) return null;
      if ((await writer.write(key)).bytesWritten !== key.length) return null;
      await writer.close();
      writer = undefined;

      const binding = {
        operation: command.operation,
        payload_sha256: sha256(command.payload),
        scope: command.scope,
        expect: command.expect,
      };
      const now = Math.floor(nowMillis / 1000);
      const envelope = {
        ...binding,
        op_sha256: sha256(binding),
        human_actor: "owner",
        transport_class:
          identity.transportClass === "direct_local" ? "direct-local" : "direct-tailscale",
        session_id: identity.sessionId,
        nonce: NodeCrypto.randomUUID(),
        issued_at: now,
        expires_at: now + 15,
      };
      const mac = NodeCrypto.createHmac("sha256", key).update(canonical(envelope)).digest("hex");
      const payload = JSON.stringify({ ...command.stdin, guiAuthority: { ...envelope, mac } });
      return await runRouterWithStdin(
        file,
        [...prefixArgs, ...command.args, "--authority-fd", "3"],
        payload,
        signal,
        reader.fd,
      );
    } finally {
      await Promise.allSettled([reader?.close(), writer?.close()]);
      if (!removed) {
        await NodeFSP.unlink(path).catch(() => undefined);
        await NodeFSP.rmdir(directory).catch(() => undefined);
      }
    }
  };
}
