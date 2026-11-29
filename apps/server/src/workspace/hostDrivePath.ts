import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";

// Git Bash, which runs Claude Code's Bash tool on Windows, prints `C:\x` as `/c/x`.
const GIT_BASH_DRIVE_PATTERN = /^\/([a-zA-Z])(?:\/|$)/;

// Maps a drive path written for the other side of a Windows host to this host's form.
// WSL mounts Windows drives under a configurable automount root, so only wslpath knows where.
// No WSL env check: servers started by systemd lack WSL_DISTRO_NAME, and off WSL the spawn just fails.
// Untraced: it runs for every chip path, and only drive paths on Linux spawn anything.
export const toHostDrivePath = Effect.fnUntraced(function* (requestedPath: string) {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    return requestedPath.replace(
      GIT_BASH_DRIVE_PATTERN,
      (_, drive: string) => `${drive.toUpperCase()}:/`,
    );
  }
  // spawn throws on a NUL byte instead of failing.
  if (!isWindowsDrivePath(requestedPath) || requestedPath.includes("\0")) return requestedPath;
  if (platform !== "linux") return requestedPath;
  const runner = yield* ProcessRunner.make();
  const result = yield* runner
    .run({
      command: "wslpath",
      args: ["-u", requestedPath],
      env: yield* HostProcess.Environment,
      timeout: "5 seconds",
    })
    .pipe(Effect.result);
  if (result._tag === "Failure") {
    const error = result.failure;
    const reason =
      error._tag === "ProcessSpawnError" && PlatformError.isPlatformError(error.cause)
        ? error.cause.reason._tag
        : undefined;
    const log = reason === "NotFound" ? Effect.logDebug : Effect.logWarning;
    yield* log("wslpath failed", { error: error.message, reason });
    return requestedPath;
  }
  const { stdout, stderr, code } = result.success;
  const linuxPath = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (code === 0 && linuxPath.startsWith("/")) return linuxPath;
  if (code !== 0) {
    yield* Effect.logWarning("wslpath exited unsuccessfully", {
      exitCode: code,
      detail: stderr.replaceAll(requestedPath, "<path>").trim().slice(0, 512),
    });
  } else {
    yield* Effect.logWarning("wslpath did not return an absolute path");
  }
  return requestedPath;
});
