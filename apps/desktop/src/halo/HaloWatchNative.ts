// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The native child transport owns the socketpair and its handshake and exit deadlines.
import * as NodeChildProcess from "node:child_process";
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeTimers from "node:timers";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";

import { HaloWatchNativeResult, type HaloWatchNativeOperation } from "@t3tools/contracts/ipc";
import type { DesktopEnvironment } from "../app/DesktopEnvironment.ts";

const APP_IDENTIFIER = "com.uitgwilliams.g3code";
const HELPER_NAME = "t3-halo-watch";
const MAX_REPLY_BYTES = 32 * 1024;
const MAX_PENDING = 4;
const decodeResult = Schema.decodeUnknownSync(HaloWatchNativeResult);
const run = NodeUtil.promisify(NodeChildProcess.execFile);
const unavailable = { status: "unavailable" } as const;

export function canConfigureHaloWatch(
  environment: Pick<DesktopEnvironment["Service"], "platform" | "isPackaged" | "isDevelopment">,
  enabled: boolean,
) {
  return (
    enabled === true &&
    environment.platform === "darwin" &&
    environment.isPackaged &&
    !environment.isDevelopment
  );
}

// The kernel only hands fd 3 to the executable we spawn. Refuse installations where
// the running user could replace that executable, its pin, or the bundled ASAR after verification.
async function assertProtected(fs: typeof NodeFS, path: string, type: "file" | "directory") {
  const stat = await fs.promises.lstat(path);
  if (
    stat.uid !== 0 ||
    (stat.mode & 0o022) !== 0 ||
    (type === "file" ? !stat.isFile() : !stat.isDirectory())
  )
    throw new Error("Unprotected Halo Watch installation");
  try {
    await fs.promises.access(path, fs.constants.W_OK);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EROFS")
    )
      return;
    throw error;
  }
  throw new Error("Writable Halo Watch installation");
}

async function assertProtectedClientAssets(fs: typeof NodeFS, resourcesPath: string) {
  let directory = resourcesPath;
  for (const part of ["app.asar.unpacked", "apps", "server", "dist", "client"]) {
    directory = NodePath.join(directory, part);
    try {
      await assertProtected(fs, directory, "directory");
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return;
      }
      throw error;
    }
  }
  const scan = async (folder: string) => {
    for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
      const child = NodePath.join(folder, entry.name);
      if (entry.isDirectory()) {
        await assertProtected(fs, child, "directory");
        await scan(child);
      } else {
        await assertProtected(fs, child, "file");
      }
    }
  };
  await scan(directory);
}

export async function verifyHaloWatchInstallation(
  environment: Pick<DesktopEnvironment["Service"], "resourcesPath" | "appRoot" | "clientAssetsDir">,
  execPath: string,
) {
  const { resourcesPath, appRoot, clientAssetsDir } = environment;
  const contents = NodePath.dirname(resourcesPath);
  const app = NodePath.dirname(contents);
  const executables = NodePath.join(contents, "MacOS");
  const asar = NodePath.join(resourcesPath, "app.asar");
  const helper = NodePath.join(executables, HELPER_NAME);
  const pin = NodePath.join(resourcesPath, "halo-watch-signing-certificate");
  if (
    !app.endsWith(".app") ||
    contents !== NodePath.join(app, "Contents") ||
    resourcesPath !== NodePath.join(contents, "Resources") ||
    NodePath.dirname(execPath) !== executables ||
    appRoot !== asar ||
    clientAssetsDir !== NodePath.join(asar, "apps/server/dist/client")
  ) {
    return undefined;
  }
  try {
    const fs = await import("node:original-fs");
    for (let directory = resourcesPath; ; directory = NodePath.dirname(directory)) {
      await assertProtected(fs, directory, "directory");
      if (directory === NodePath.dirname(directory)) break;
    }
    await Promise.all([
      assertProtected(fs, executables, "directory"),
      assertProtected(fs, execPath, "file"),
      assertProtected(fs, asar, "file"),
      assertProtected(fs, helper, "file"),
      assertProtected(fs, pin, "file"),
      assertProtectedClientAssets(fs, resourcesPath),
    ]);
    if ((await fs.promises.stat(pin)).size !== 40) return undefined;
    const certificate = await fs.promises.readFile(pin, "ascii");
    if (!/^[A-F0-9]{40}$/.test(certificate)) return undefined;
    await Promise.all(
      [
        [app, APP_IDENTIFIER],
        [helper, APP_IDENTIFIER + ".halo-watch"],
      ].map(([file, identifier]) =>
        run(
          "/usr/bin/codesign",
          [
            "--verify",
            "--strict",
            "--all-architectures",
            "--test-requirement",
            'identifier "' + identifier + '" and certificate leaf = H"' + certificate + '"',
            file!,
          ],
          { env: {}, timeout: 8_000 },
        ),
      ),
    );
    return helper;
  } catch {
    return undefined;
  }
}

export function openNativeHaloWatch(executable: string) {
  const child = NodeChildProcess.spawn(executable, [], {
    cwd: "/",
    env: {},
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  const channel = child.stdio[3];
  if (!(channel instanceof NodeStream.Duplex)) {
    child.on("error", () => {});
    child.kill("SIGKILL");
    throw new Error("Halo Watch socket unavailable");
  }

  const ready = Promise.withResolvers<boolean>();
  const exited = Promise.withResolvers<void>();
  let authenticated = false;
  let closed = false;
  let serial = 0;
  let buffered = Buffer.alloc(0);
  const pending = new Map<
    number,
    {
      readonly operation: HaloWatchNativeOperation;
      readonly finish: (result: HaloWatchNativeResult) => void;
    }
  >();

  const end = () => {
    if (closed) return;
    closed = true;
    ready.resolve(false);
    for (const request of pending.values()) request.finish(unavailable);
    pending.clear();
    buffered = Buffer.alloc(0);
    channel.destroy();
  };
  const fail = () => {
    end();
    child.kill("SIGKILL");
  };

  const handshakeTimer = NodeTimers.setTimeout(fail, 4_000);
  handshakeTimer.unref();
  child.once("close", () => {
    NodeTimers.clearTimeout(handshakeTimer);
    end();
    exited.resolve();
  });
  child.on("error", end);
  channel.on("end", fail);
  channel.on("error", fail);
  channel.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      if (buffered.length + chunk.length > MAX_REPLY_BYTES) throw new Error();
      buffered = Buffer.concat([buffered, chunk]);
      for (let newline = buffered.indexOf(10); newline >= 0; newline = buffered.indexOf(10)) {
        const line = buffered.subarray(0, newline);
        buffered = buffered.subarray(newline + 1);
        if (!authenticated) {
          if (line.toString() !== '{"ready":1}') throw new Error();
          authenticated = true;
          NodeTimers.clearTimeout(handshakeTimer);
          ready.resolve(true);
          continue;
        }
        const frame: unknown = JSON.parse(line.toString("utf8"));
        if (
          typeof frame !== "object" ||
          frame === null ||
          Object.keys(frame).length !== 2 ||
          !("serial" in frame) ||
          typeof frame.serial !== "number" ||
          !("result" in frame)
        ) {
          throw new Error();
        }
        const request = pending.get(frame.serial);
        if (!request) throw new Error();
        const result = decodeResult(frame.result);
        if (
          result.status === "ticket" &&
          (request.operation.operation !== "readTicket" ||
            result.ticket.id !== request.operation.ticketId)
        )
          throw new Error();
        pending.delete(frame.serial);
        request.finish(result);
      }
    } catch {
      fail();
    }
  });

  return {
    ready: ready.promise,
    isClosed: () => closed,
    request: async (operation: HaloWatchNativeOperation): Promise<HaloWatchNativeResult> => {
      if (!(await ready.promise) || closed || pending.size >= MAX_PENDING) return unavailable;
      return new Promise((resolve) => {
        const id = ++serial;
        const timeout = NodeTimers.setTimeout(fail, 25_000);
        timeout.unref();
        pending.set(id, {
          operation,
          finish: (result) => {
            NodeTimers.clearTimeout(timeout);
            resolve(result);
          },
        });
        channel.write(JSON.stringify({ serial: id, ...operation }) + "\n");
      });
    },
    stop: async () => {
      NodeTimers.clearTimeout(handshakeTimer);
      end();
      const killTimer = NodeTimers.setTimeout(() => child.kill("SIGKILL"), 1_000);
      killTimer.unref();
      try {
        await exited.promise;
      } finally {
        NodeTimers.clearTimeout(killTimer);
      }
    },
  };
}
