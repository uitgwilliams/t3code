import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";

// Git Bash, which runs Claude Code's Bash tool on Windows, prints `C:\x` as `/c/x`.
const GIT_BASH_DRIVE_PATTERN = /^\/([a-zA-Z])(?:\/|$)/;

let warned = false;
const warnOnce = (message: string, detail?: object) => {
  if (warned) return Effect.logDebug(message, detail);
  warned = true;
  return Effect.logWarning(message, detail);
};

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
      maxOutputBytes: 8 * 1024,
      outputMode: "truncate",
      timeout: "5 seconds",
    })
    .pipe(Effect.result);
  if (result._tag === "Failure") {
    const error = result.failure;
    const reason =
      error._tag === "ProcessSpawnError" && PlatformError.isPlatformError(error.cause)
        ? error.cause.reason._tag
        : undefined;
    const log = reason === "NotFound" ? Effect.logDebug : warnOnce;
    yield* log("wslpath failed", { error: error.message, reason });
    return requestedPath;
  }
  const { stdout, stderr, stdoutTruncated, stderrTruncated, code } = result.success;
  const linuxPath = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (code === 0 && !stdoutTruncated && linuxPath.startsWith("/")) return linuxPath;
  if (code !== 0) {
    yield* warnOnce("wslpath exited unsuccessfully", {
      exitCode: code,
      detail: stderrTruncated
        ? "(stderr truncated)"
        : stderr
            .replaceAll("\\", "/")
            .replaceAll(requestedPath.replaceAll("\\", "/"), "<path>")
            .trim()
            .slice(0, 512),
    });
  } else {
    yield* warnOnce("wslpath did not return a complete absolute path");
  }
  return requestedPath;
});

// Whether `toHostDrivePath` can reach a drive path's file: on Linux, only when its translator
// maps a drive root, whatever the kernel calls itself.
export const opensWindowsDrivePaths = Effect.fn("opensWindowsDrivePaths")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return true;
  if (platform !== "linux") return false;
  return (yield* toHostDrivePath("C:\\")).startsWith("/");
});
