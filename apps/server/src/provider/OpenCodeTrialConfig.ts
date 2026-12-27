// oxlint-disable effecttsgo/node-builtin-import -- Pin private Router config directories with no-follow file descriptors.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { parseDeskJson } from "../desk/DeskJson.ts";

const LIMIT = 64 * 1024;
let lastFailure: string | undefined;

export const readOpenCodeTrialConfig = Effect.fn("ProviderHost.readOpenCodeTrialConfig")(
  function* () {
    const home = yield* HostProcess.HomeDirectory;
    const uid = yield* HostProcess.UserId;
    if ((yield* HostProcess.Platform) !== "linux" || uid === undefined) return null;
    const result = yield* Effect.promise(async () => {
      let failure: "missing" | "unreadable" | "changed-during-read" | "malformed" = "missing";
      const descriptors = new AsyncDisposableStack();
      const safeFlags =
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
      let parent = home;
      let visiblePath = home;
      const parents: Array<{ path: string; info: NodeFS.BigIntStats }> = [];
      try {
        for (const name of [".config", "uit-agent"]) {
          const directory = await NodeFSP.open(
            NodePath.join(parent, name),
            safeFlags | NodeFS.constants.O_DIRECTORY,
          );
          descriptors.use(directory);
          const info = await directory.stat({ bigint: true });
          if (info.uid !== BigInt(uid) || (info.mode & 0o022n) !== 0n) return "unsafe-file";
          visiblePath = NodePath.join(visiblePath, name);
          parents.push({ path: visiblePath, info });
          parent = `/proc/self/fd/${directory.fd}`;
        }
        const file = descriptors.use(
          await NodeFSP.open(NodePath.join(parent, "opencode-trials.json"), safeFlags),
        );
        failure = "unreadable";
        const before = await file.stat({ bigint: true });
        if (
          !before.isFile() ||
          before.uid !== BigInt(uid) ||
          (before.mode & 0o7777n) !== 0o600n ||
          before.size > LIMIT
        ) {
          return "unsafe-file";
        }
        const bytes = new Uint8Array(Number(before.size) + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        const after = await file.stat({ bigint: true });
        if (BigInt(offset) !== before.size || before.ctimeNs !== after.ctimeNs)
          return "changed-during-read";
        failure = "changed-during-read";
        for (const entry of [
          ...parents,
          { path: NodePath.join(visiblePath, "opencode-trials.json"), info: after },
        ]) {
          const current = await NodeFSP.lstat(entry.path, { bigint: true });
          if (
            entry.info.dev !== current.dev ||
            entry.info.ino !== current.ino ||
            entry.info.ctimeNs !== current.ctimeNs
          )
            return "changed-during-read";
        }
        failure = "malformed";
        return parseDeskJson(bytes.subarray(0, offset));
      } catch (error) {
        if (failure === "malformed") return failure;
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
          return failure === "missing" ? null : failure;
        return "unreadable";
      } finally {
        await descriptors.disposeAsync().catch(() => undefined);
      }
    });
    if (result === null) return null;
    const previousFailure = lastFailure;
    lastFailure = typeof result === "string" ? result : undefined;
    if (typeof result === "string" && result !== previousFailure)
      yield* Effect.logWarning(`OpenCode trial config refused (${result}).`);
    return typeof result === "string" ? null : result;
  },
);
