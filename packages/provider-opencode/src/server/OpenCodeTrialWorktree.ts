// oxlint-disable effecttsgo/node-builtin-import -- Linux directory FDs and rename exchange keep sandbox output away from the live worktree until validation passes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

type Entry =
  | { readonly kind: "directory"; readonly mode: number }
  | { readonly kind: "omitted-directory" }
  | {
      readonly kind: "file";
      readonly mode: number;
      readonly hash: string;
      readonly gitPointer: boolean;
    }
  | { readonly kind: "link"; readonly target: string };
type Tree = ReadonlyMap<string, Entry>;

const TRIAL_GIT_TIMEOUT_MS = 5_000;
const TRIAL_GIT_MAX_BUFFER = 64 * 1024;
const NODE_MODULES_RW_ERROR =
  "Read-write OpenCode trials are not supported yet for worktrees with node_modules.";
const packageFile =
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/;
const rootToolingPath =
  /^(?:\.github|\.vite-hooks|\.devcontainer|\.vscode|\.cargo|\.macroscope|patches|scripts|packaging|oxlint-plugin-t3code)$/;
const toolingDirectory =
  /^(?:scripts|patches|testkit|testutils|testing|test-utils|test-support|__mocks__|provider-testing|source-control-testing)$/;
const webVitePath = /^apps\/web\/vite(?:\/|$)/;
const toolingFiles = [
  /^(?:testing\.tsx?|eas\.json|build\.rs)$/,
  /\.(?:config|testkit|setup|fixture|test-support)\./,
  /(?:testharness|contractharness)\./,
  /^(?:tsconfig.*\.json|\.pnpmfile\.cjs|\.task-cache\.json|cargo\.toml|cargo\.lock|gradle\.properties|shardweights\.json)$/s,
  /^(?:knip\.json|\.oxlintrc|\.oxfmtrc|gradlew|gradle-wrapper\.|podfile|browsersetup\.)/,
  /\.(?:gradle(?:\.kts)?|sh)$/,
];
const trialSafetyPath = /^packages\/provider-opencode\/src\/server(?:\/|$)/;
const trialSafetyFile = /^(?:opencodetrial|opencodetest)/;
const trialSafetyFiles = new Set(
  [
    "apps/server/src/mcp/OrchestratorMcpService.ts",
    "apps/server/src/mcp/OrchestratorMcpService.test.ts",
    "apps/server/src/orchestration-v2/Adapters/OpenCode2Adapter.test.ts",
    "apps/server/src/orchestration-v2/CheckpointCaptureService.ts",
    "apps/server/src/orchestration-v2/CheckpointCaptureService.test.ts",
    "apps/server/src/orchestration-v2/CheckpointRollbackService.ts",
    "apps/server/src/orchestration-v2/CommandPolicy.ts",
    "apps/server/src/orchestration-v2/Orchestrator.ts",
    "apps/server/src/orchestration-v2/ProjectionRecovery.test.ts",
    "apps/server/src/orchestration-v2/ProjectionStore.ts",
    "apps/server/src/orchestration-v2/ProviderContinuationService.ts",
    "apps/server/src/orchestration-v2/ProviderContinuationService.test.ts",
    "apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts",
    "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
    "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
    "apps/server/src/orchestration-v2/ProviderTurnStartWorkspace.test.ts",
    "apps/server/src/orchestration-v2/RestartContinuation.ts",
    "apps/server/src/orchestration-v2/RunExecutionService.ts",
    "apps/server/src/orchestration-v2/ThreadLaunchService.ts",
    "apps/server/src/orchestration-v2/ThreadLaunchService.test.ts",
    "apps/server/src/provider/ProviderHostLive.ts",
    "apps/server/src/provider/OpenCodeSourceRead.ts",
    "apps/server/src/provider/OpenCodeSourceRead.test.ts",
    "packages/contracts/src/orchestrationV2.ts",
    "packages/contracts/src/orchestratorMcp.ts",
    "packages/contracts/src/providerPolicy.ts",
    "packages/provider-core/src/server/failure.ts",
    "packages/provider-core/src/server/failure.test.ts",
    "packages/provider-core/src/server/IdAllocator.ts",
    "packages/provider-core/src/server/ProviderAdapter.ts",
    "packages/provider-core/src/server/ProviderHost.ts",
  ].map((path) => path.toLowerCase()),
);
const flags = NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;
const writeBackLock = Semaphore.makeUnsafe(1);
const stable = (before: NodeFS.BigIntStats, after: NodeFS.BigIntStats) =>
  before.dev === after.dev && before.ino === after.ino && before.ctimeNs === after.ctimeNs;

export class TrialWorkspaceError extends Schema.TaggedError<TrialWorkspaceError>()(
  "OpenCodeTrialWorkspaceError",
  {
    detail: Schema.String,
    reason: Schema.optional(Schema.Literals(["git-command-driver", "nested-git-dir"])),
  },
) {
  override get message() {
    return this.detail;
  }
}

const isTrialWorkspaceError = Schema.is(TrialWorkspaceError);
export function trialSetupErrorDetail(cause: unknown, fallback: string): string {
  if (!(cause instanceof Error)) return fallback;
  // System errors can include absolute paths or raw Git stderr.
  if (!("code" in cause)) return cause.message;
  return typeof cause.code === "number" ||
    (typeof cause.code === "string" && /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/.test(cause.code))
    ? `${fallback} (${cause.code})`
    : fallback;
}

const workspaceError = (cause: unknown) =>
  isTrialWorkspaceError(cause)
    ? cause
    : new TrialWorkspaceError({
        detail: trialSetupErrorDetail(cause, "Could not validate the OpenCode trial worktree"),
      });

function quotedPath(path: string): string {
  const quoted = JSON.stringify(path);
  const limit = 200;
  if (quoted.length <= limit) return quoted;
  const suffix = '… [truncated]"';
  let prefix = '"';
  for (const character of path) {
    const escaped = JSON.stringify(character).slice(1, -1);
    if (prefix.length + escaped.length + suffix.length > limit) break;
    prefix += escaped;
  }
  return prefix + suffix;
}

const outputPath = (path: string, report: boolean) => (report ? ` (${quotedPath(path)})` : "");

function rejectToolingChange(path: string, directory: boolean, file: boolean): void {
  const lower = path.toLowerCase();
  const components = lower.split("/");
  const name = components.pop()!;
  let kind: string;
  if (
    trialSafetyPath.test(lower) ||
    trialSafetyFiles.has(lower) ||
    (file && trialSafetyFile.test(name))
  ) {
    kind = "trial safety file";
  } else if (file && packageFile.test(name)) {
    kind = "package file";
  } else if (
    rootToolingPath.test(components[0] ?? name) ||
    webVitePath.test(lower) ||
    lower.startsWith("infra/task-cache/") ||
    (directory && (lower === "infra/task-cache" || toolingDirectory.test(name))) ||
    components.some((part) => toolingDirectory.test(part)) ||
    (file && toolingFiles.some((pattern) => pattern.test(name)))
  ) {
    kind = "build or test system path";
  } else {
    return;
  }
  throw new TrialWorkspaceError({
    detail: `OpenCode trial output changes ${quotedPath(path)}, a ${kind}.`,
  });
}

async function snapshot(
  root: string,
  options: {
    readonly destination?: string;
    readonly omit?: (relative: string) => boolean;
    readonly omitNodeModules?: boolean;
    readonly reject?: (relative: string) => boolean;
    readonly rejectInvalidEntry?: (relative: string, directory: boolean) => void;
    readonly omitLinks?: boolean;
    readonly omitGitPointers?: boolean;
    readonly emptyMounts?: ReadonlySet<string>;
    readonly sourceMounts?: ReadonlyMap<string, { identity: NodeFS.BigIntStats; tree: Tree }>;
    readonly sourceRead?: {
      readonly candidates: ReadonlyMap<string, Uint8Array>;
      readonly matches: Set<string>;
    };
  } = {},
): Promise<Tree> {
  const entries = new Map<string, Entry>();
  let sourceMountsSeen = 0;
  const location = (path: string) => outputPath(path, options.rejectInvalidEntry !== undefined);

  async function visit(source: string, relative: string, copy: boolean): Promise<void> {
    const mounted = options.sourceMounts?.get(relative);
    if (mounted !== undefined) {
      if (
        !stable(mounted.identity, await NodeFSP.lstat(source, { bigint: true })) ||
        !sameTree(mounted.tree, await snapshot(source))
      )
        throw new Error("OpenCode trial output changes a protected source mount.");
      sourceMountsSeen++;
      return;
    }
    if (
      options.emptyMounts?.has(relative) &&
      (await NodeFSP.lstat(source)).isDirectory() &&
      (await NodeFSP.readdir(source)).length === 0
    )
      return;
    if (relative && options.reject?.(relative)) {
      if (relative.split("/").some((part) => part.toLowerCase() === ".git")) {
        throw new TrialWorkspaceError({
          reason: "nested-git-dir",
          detail: `OpenCode trial output contains a protected or omitted path${location(relative)}.`,
        });
      }
      throw new Error(
        `OpenCode trial output contains a protected or omitted path${location(relative)}.`,
      );
    }
    const expected = await NodeFSP.lstat(source, { bigint: true });
    const destination =
      copy && options.destination !== undefined && !options.omit?.(relative)
        ? NodePath.join(options.destination, relative)
        : undefined;
    if (expected.isSymbolicLink()) {
      if (options.reject && !options.omitLinks)
        throw new Error("OpenCode trial output contains a symlink.");
      const target = await NodeFSP.readlink(source);
      if (!stable(expected, await NodeFSP.lstat(source, { bigint: true }))) {
        throw new Error("A worktree symlink changed during validation.");
      }
      entries.set(relative, { kind: "link", target });
      if (destination !== undefined && !options.omitLinks)
        await NodeFSP.symlink(target, destination);
      return;
    }

    const mode = Number(expected.mode & 0o7777n);
    if (!expected.isDirectory() && (!expected.isFile() || expected.nlink !== 1n)) {
      options.rejectInvalidEntry?.(relative, false);
      throw new Error(
        `The trial worktree contains a hard link or special file${location(relative)}.`,
      );
    }
    if (options.reject && (mode & 0o7000) !== 0) {
      options.rejectInvalidEntry?.(relative, expected.isDirectory());
      throw new Error(
        `OpenCode trial output contains a privileged file mode${location(relative)}.`,
      );
    }
    await using handle = await NodeFSP.open(
      source,
      flags | (expected.isDirectory() ? NodeFS.constants.O_DIRECTORY : 0),
    );
    const opened = await handle.stat({ bigint: true });
    if (!stable(expected, opened)) throw new Error("The worktree changed during validation.");
    if (opened.isDirectory()) {
      if (options.omitNodeModules && NodePath.basename(relative) === "node_modules") {
        entries.set(relative, { kind: "omitted-directory" });
        return;
      }
      entries.set(relative, { kind: "directory", mode });
      if (destination !== undefined) await NodeFSP.mkdir(destination, { mode: 0o700 });
      const directory = fdPath(handle.fd);
      for (const name of (await NodeFSP.readdir(directory)).sort()) {
        await visit(
          NodePath.join(directory, name),
          NodePath.join(relative, name),
          destination !== undefined,
        );
      }
    } else {
      const prefix = Buffer.alloc(7);
      for (let offset = 0; offset < prefix.length;) {
        const { bytesRead } = await handle.read(prefix, offset, prefix.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const gitPointer = prefix.toString("ascii").toLowerCase() === "gitdir:";
      if (gitPointer && options.reject) {
        options.rejectInvalidEntry?.(relative, false);
        throw new Error(
          `OpenCode trial output contains a Git directory pointer${location(relative)}.`,
        );
      }
      await using output =
        destination !== undefined && !(gitPointer && options.omitGitPointers)
          ? await NodeFSP.open(destination, "wx", 0o600)
          : undefined;
      const hash = NodeCrypto.createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let candidate = options.sourceRead?.candidates.get(relative);
      let offset = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        if (candidate !== undefined) {
          if (!chunk.equals(candidate.subarray(offset, offset + bytesRead))) candidate = undefined;
          offset += bytesRead;
        }
        hash.update(chunk);
        await output?.writeFile(chunk);
      }
      if (candidate !== undefined && offset === candidate.length)
        options.sourceRead!.matches.add(relative);
      entries.set(relative, { kind: "file", mode, hash: hash.digest("hex"), gitPointer });
    }
    if (
      !stable(opened, await handle.stat({ bigint: true })) ||
      !stable(opened, await NodeFSP.lstat(source, { bigint: true }))
    ) {
      throw new Error("The worktree changed during validation.");
    }
  }

  await visit(root, "", options.destination !== undefined);
  if (options.sourceMounts && sourceMountsSeen !== options.sourceMounts.size)
    throw new Error("OpenCode trial output removes a protected source mount.");
  return entries;
}

function sameEntry(left: Entry | undefined, right: Entry | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind === "link") return right.kind === "link" && left.target === right.target;
  if (left.kind === "omitted-directory") return right.kind === "omitted-directory";
  return (
    right.kind === left.kind &&
    left.mode === right.mode &&
    (left.kind === "directory" || (right.kind === "file" && left.hash === right.hash))
  );
}

function sameTree(left: Tree, right: Tree): boolean {
  return (
    left.size === right.size &&
    Array.from(left).every(([path, entry]) => sameEntry(entry, right.get(path)))
  );
}

function rejectUnclaimedChanges(
  before: Tree,
  after: Tree,
  changes: ReadonlyArray<string>,
  claimed: ReadonlySet<string> | undefined,
): void {
  if (claimed === undefined) {
    const path = changes[0];
    throw new Error(
      path === undefined
        ? "OpenCode trial output has no recorded claim."
        : `OpenCode trial output has no recorded claim for ${quotedPath(path)}.`,
    );
  }
  const addedParents = new Set<string>();
  const removedParents = new Set<string>();
  const addedFiles: string[] = [];
  const removedFileNames = new Set<string>();
  const unclaimed = (path: string) =>
    new Error(`OpenCode trial output changes ${quotedPath(path)} outside the admitted claim.`);
  for (const path of changes) {
    const previous = before.get(path);
    const next = after.get(path);
    if (previous?.kind === "directory" || next?.kind === "directory") continue;
    if (!claimed.has(path)) throw unclaimed(path);
    if (previous && next) continue;
    if (previous === undefined) addedFiles.push(path);
    else removedFileNames.add(path.toLowerCase());
    const parents = previous === undefined ? addedParents : removedParents;
    for (let parent = NodePath.dirname(path); parent !== "."; parent = NodePath.dirname(parent)) {
      if (parents.has(parent)) break;
      parents.add(parent);
    }
  }
  for (const path of addedFiles) {
    if (removedFileNames.has(path.toLowerCase()))
      throw new Error(
        `OpenCode trial output changes the case of a filename at ${quotedPath(path)}.`,
      );
  }
  for (const path of changes) {
    const previous = before.get(path);
    const next = after.get(path);
    if (previous?.kind !== "directory" && next?.kind !== "directory") continue;
    if (previous === undefined && addedParents.has(path)) continue;
    if (next === undefined && removedParents.has(path)) continue;
    throw unclaimed(path);
  }
}

async function setModes(root: string, entries: Tree): Promise<void> {
  for (const [path, entry] of Array.from(entries).reverse()) {
    if (entry.kind !== "link" && entry.kind !== "omitted-directory") {
      await NodeFSP.chmod(NodePath.join(root, path), entry.mode);
    }
  }
}

function trialGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env !== undefined) return env;
  const cleaned = { ...process.env };
  for (const name of [
    "GIT_CONFIG",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ])
    delete cleaned[name];
  return cleaned;
}

export function trialGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string },
): Promise<{ stdout: string; found: boolean }> {
  const env = trialGitEnv(options?.env);
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      "/usr/bin/git",
      ["-c", "core.fsmonitor=false", ...args],
      { cwd, env, timeout: TRIAL_GIT_TIMEOUT_MS, maxBuffer: TRIAL_GIT_MAX_BUFFER },
      (error, stdout) => {
        if (error === null || error.code === 1) resolve({ stdout, found: error === null });
        else reject(error);
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(options?.stdin);
  });
}

function streamTrialGitNullPairs(
  cwd: string,
  args: ReadonlyArray<string>,
  onPair: (first: string, second: string) => void,
  options?: { readonly env?: NodeJS.ProcessEnv },
): Promise<{ found: boolean }> {
  const env = trialGitEnv(options?.env);
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("/usr/bin/git", ["-c", "core.fsmonitor=false", ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: TRIAL_GIT_TIMEOUT_MS,
    });
    let settled = false;
    let pendingChunks: Array<Buffer> = [];
    let pendingBytes = 0;
    let firstField: string | null = null;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      child.stdout?.destroy();
      child.kill("SIGTERM");
      reject(error);
    };

    child.on("error", fail);
    const stdout = child.stdout;
    if (stdout === null) {
      fail(new Error("Git process did not expose stdout."));
      return;
    }

    stdout.on("error", fail);
    stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      let start = 0;
      for (;;) {
        const delimiter = chunk.indexOf(0, start);
        if (delimiter === -1) {
          const remaining = chunk.subarray(start);
          if (remaining.length === 0) return;
          if (pendingBytes + remaining.length > TRIAL_GIT_MAX_BUFFER) {
            fail(
              Object.assign(new Error("Git output field exceeded maximum size."), {
                code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              }),
            );
            return;
          }
          pendingChunks.push(Buffer.from(remaining));
          pendingBytes += remaining.length;
          return;
        }
        const segmentLength = delimiter - start;
        if (pendingBytes + segmentLength > TRIAL_GIT_MAX_BUFFER) {
          fail(
            Object.assign(new Error("Git output field exceeded maximum size."), {
              code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            }),
          );
          return;
        }
        let field: string;
        if (pendingBytes === 0) {
          field = chunk.toString("utf8", start, delimiter);
        } else {
          if (segmentLength > 0) pendingChunks.push(chunk.subarray(start, delimiter));
          field = Buffer.concat(pendingChunks, pendingBytes + segmentLength).toString("utf8");
          pendingChunks = [];
          pendingBytes = 0;
        }
        if (firstField === null) {
          firstField = field;
        } else {
          const first = firstField;
          firstField = null;
          try {
            onPair(first, field);
          } catch (error) {
            fail(error);
            return;
          }
        }
        start = delimiter + 1;
      }
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (signal !== null) {
        reject(
          Object.assign(new Error(`Git exited with signal ${signal}.`), {
            code: null,
            signal,
          }),
        );
        return;
      }
      if (code !== 0 && code !== 1) {
        reject(
          Object.assign(new Error(`Git exited with code ${code ?? "unknown"}.`), {
            code: code ?? undefined,
          }),
        );
        return;
      }
      if (pendingBytes > 0 || firstField !== null) {
        reject(new Error("Git config output ended mid-record."));
        return;
      }
      resolve({ found: code === 0 });
    });
  });
}

async function hooksPath(cwd: string): Promise<string | null> {
  const result = await trialGit(cwd, ["config", "--null", "--path", "--get", "core.hooksPath"]);
  if (!result.found) return null;
  const [value] = result.stdout.split("\0");
  if (!value) throw new Error("OpenCode trial cannot validate an empty Git hooks path.");
  return canonicalPath(NodePath.resolve(cwd, value));
}

async function fsmonitorPaths(cwd: string): Promise<ReadonlyArray<string>> {
  // Read the original path alongside the command-line false override without enabling it.
  const result = await trialGit(cwd, ["config", "--null", "--get-all", "core.fsmonitor"]);
  const paths = result.stdout
    .split("\0")
    .filter((value) => value && !/^(?:true|false|yes|no|on|off)$/i.test(value));
  // Git can pass an fsmonitor value to a shell. Protect only unambiguous paths.
  if (paths.some((path) => /[|&;<>()$\x60\\'"\s*?\x5b#~=%]/.test(path))) {
    throw new Error("OpenCode trials require a plain Git fsmonitor path.");
  }
  return Promise.all(paths.map((path) => canonicalPath(NodePath.resolve(cwd, path))));
}

async function canonicalPath(path: string, links = 0): Promise<string> {
  try {
    return await NodeFSP.realpath(path);
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "ENOENT") throw cause;
  }
  if (links >= 40 || NodePath.dirname(path) === path)
    throw new Error("OpenCode trial could not resolve a Git metadata path.");
  const parent = await canonicalPath(NodePath.dirname(path), links);
  const candidate = NodePath.join(parent, NodePath.basename(path));
  try {
    return await canonicalPath(
      NodePath.resolve(parent, await NodeFSP.readlink(candidate)),
      links + 1,
    );
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      ["ENOENT", "EINVAL"].includes(String(cause.code))
    )
      return candidate;
    throw cause;
  }
}

function underPath(cwd: string, relative: string, protectedPath: string | null): boolean {
  if (protectedPath === null) return false;
  const absolute = NodePath.join(cwd, relative);
  return (
    absolute === protectedPath ||
    absolute.startsWith(protectedPath.endsWith("/") ? protectedPath : `${protectedPath}/`)
  );
}

async function gitConfigPaths(cwd: string): Promise<ReadonlyArray<string>> {
  const paths = new Set<string>();
  const seenOrigins = new Set<string>();
  await Promise.all([
    streamTrialGitNullPairs(
      cwd,
      ["config", "--null", "--show-origin", "--includes", "--name-only", "--list"],
      (origin) => {
        if (!origin.startsWith("file:") || seenOrigins.has(origin)) return;
        seenOrigins.add(origin);
        paths.add(NodePath.resolve(cwd, origin.slice(5)));
      },
    ),
    streamTrialGitNullPairs(
      cwd,
      [
        "config",
        "--null",
        "--show-origin",
        "--includes",
        "--type=path",
        "--get-regexp",
        "^include(if\\..*)?\\.path$",
      ],
      (origin, entry) => {
        if (!origin.startsWith("file:")) return;
        const source = NodePath.resolve(cwd, origin.slice(5));
        paths.add(NodePath.resolve(NodePath.dirname(source), entry.slice(entry.indexOf("\n") + 1)));
      },
    ),
  ]);
  return Promise.all(Array.from(paths, (file) => canonicalPath(file)));
}

async function rejectGitCommandDrivers(cwd: string): Promise<void> {
  // Git driver values can invoke a shell, so checking only an executable path is insufficient.
  let unsafeLocal = false;
  const [result] = await Promise.all([
    streamTrialGitNullPairs(
      cwd,
      [
        "config",
        "--null",
        "--show-scope",
        "--includes",
        "--name-only",
        "--get-regexp",
        "^(filter\\..*\\.(clean|smudge|process)|diff\\.(external|.*\\.(textconv|command))|merge\\..*\\.driver)$",
      ],
      () => undefined,
    ),
    streamTrialGitNullPairs(
      cwd,
      [
        "config",
        "--null",
        "--show-scope",
        "--includes",
        "--get-regexp",
        "^(gpg\\.(program|.*\\.program|ssh\\.defaultkeycommand)|core\\.(sshcommand|askpass|gitproxy)|credential\\.(.+\\.)?helper|remote\\..*\\.(receivepack|uploadpack))$",
      ],
      (scope, entry) => {
        if (unsafeLocal || (scope !== "local" && scope !== "worktree")) return;
        const [name, ...value] = entry.split("\n");
        const trimmed = value.join("\n").trimStart();
        if (name !== "credential.helper" || trimmed.startsWith("!") || trimmed.startsWith("/")) {
          unsafeLocal = true;
        }
      },
    ),
  ]);
  if (result.found || unsafeLocal) {
    throw new TrialWorkspaceError({
      reason: "git-command-driver",
      detail:
        "OpenCode trials require a worktree without configured Git commands that can run during checkpointing or publication.",
    });
  }
}

const isFileOrLink = (entry: Entry) => entry.kind === "file" || entry.kind === "link";
const isGitDirSubentry = (entry: Entry) =>
  entry.kind === "directory" ||
  entry.kind === "omitted-directory" ||
  entry.kind === "link" ||
  (entry.kind === "file" && (entry.mode & 0o111) !== 0);

function nestedGitDirError(path: string, reportPath: boolean) {
  return new TrialWorkspaceError({
    reason: "nested-git-dir",
    detail: `OpenCode trial output contains a nested Git repository or Git directory${outputPath(path || ".", reportPath)}.`,
  });
}

function rejectNestedGitDirs(
  output: Tree,
  baseline: Tree,
  isOmitted: (path: string) => boolean,
  changes: ReadonlyArray<string>,
  reportPath: boolean,
): void {
  for (const changed of changes) {
    if (changed.split("/").some((part) => part.toLowerCase() === ".git")) {
      throw nestedGitDirError(changed, reportPath);
    }
  }
  const shapes = new Map<string, number>();
  const record = (path: string, entry: Entry) => {
    if (path === "") return;
    const name = NodePath.basename(path).toLowerCase();
    let bit = 0;
    if (name === "head" && isFileOrLink(entry)) bit = 1;
    else if (name === "objects" && isGitDirSubentry(entry)) bit = 2;
    else if (name === "refs" && isGitDirSubentry(entry)) bit = 4;
    else if (name === "commondir" && isFileOrLink(entry)) bit = 8;
    if (bit === 0) return;
    const parent = NodePath.dirname(path);
    const dir = parent === "." ? "" : parent;
    const mask = (shapes.get(dir) ?? 0) | bit;
    if ((mask & 1) !== 0 && ((mask & 6) === 6 || (mask & 8) !== 0)) {
      throw nestedGitDirError(dir, reportPath);
    }
    shapes.set(dir, mask);
  };
  for (const [path, entry] of output) record(path, entry);
  for (const [path, entry] of baseline) {
    if (isOmitted(path)) record(path, entry);
  }
}

async function rejectIgnored(
  cwd: string,
  gitDirectory: string,
  paths: ReadonlyArray<string>,
  reportPath: boolean,
): Promise<void> {
  const result = await trialGit(
    cwd,
    [
      `--git-dir=${gitDirectory}`,
      `--work-tree=${cwd}`,
      "check-ignore",
      "--no-index",
      "-z",
      "--stdin",
    ],
    { stdin: paths.map((path) => `./${path}\0`).join("") },
  );
  if (result.found) {
    const path = result.stdout.split("\0", 1)[0]?.replace(/^\.\//, "");
    const location = path ? outputPath(path, reportPath) : "";
    throw new Error(`OpenCode trial output changes a Git-ignored path${location}.`);
  }
}

async function exchange(source: string, destination: string): Promise<void> {
  const candidate = await NodeFSP.lstat(source, { bigint: true });
  try {
    await new Promise<void>((resolve, reject) => {
      NodeChildProcess.execFile(
        "/usr/bin/mv",
        ["--exchange", "--no-copy", "-T", "--", source, destination],
        { env: { PATH: "/usr/bin:/bin" } },
        (error) => (error === null ? resolve() : reject(error)),
      );
    });
  } catch (error) {
    const current = await NodeFSP.lstat(destination, { bigint: true });
    if (candidate.dev !== current.dev || candidate.ino !== current.ino) throw error;
  }
}

interface DetachedWorktree {
  readonly directory: string;
  readonly readableSource: ReadonlyArray<string>;
  readonly sourceMounts: ReadonlyArray<string>;
  readonly sourceMountsFailed: boolean;
  readonly isOmitted: (relative: string) => boolean;
  readonly writeBack: <E>(
    checkAdmission: Effect.Effect<void, E>,
    emptyMounts?: ReadonlyArray<string>,
    claimedPaths?: ReadonlySet<string>,
  ) => Effect.Effect<void, TrialWorkspaceError | E>;
}

const openScratchEntry = (path: string | Buffer) =>
  NodeFSP.open(path, 0o10000000 | NodeFS.constants.O_NOFOLLOW); // Linux O_PATH
const mountId = async (fd: number) =>
  /^mnt_id:\s*(\d+)$/m.exec(await NodeFSP.readFile(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];

const createScratch = (prefix: string) =>
  Effect.tryPromise({
    try: async () => {
      const path = await NodeFSP.mkdtemp(prefix);
      try {
        return { path, handle: await openScratchEntry(path) };
      } catch (error) {
        await NodeFSP.rmdir(path).catch(() => undefined);
        throw error;
      }
    },
    catch: workspaceError,
  });

type Scratch = Effect.Success<ReturnType<typeof createScratch>>;
const removeScratch = ({ path, handle }: Scratch) =>
  Effect.tryPromise({
    try: async () => {
      await using original = handle;
      if ((await NodeFSP.readlink(fdPath(original.fd))) !== NodePath.resolve(path))
        throw new Error();
      const mount = await mountId(original.fd);
      const identity = await original.stat({ bigint: true });
      async function remove(
        entryPath: string | Buffer,
        expected?: NodeFS.BigIntStats,
      ): Promise<void> {
        await using entry = await openScratchEntry(entryPath);
        const stat = await entry.stat({ bigint: true });
        if (!mount || (await mountId(entry.fd)) !== mount || (expected && !stable(expected, stat)))
          throw new Error();
        if (!stat.isDirectory()) return NodeFSP.unlink(entryPath);
        const directory = fdPath(entry.fd);
        if ((stat.mode & 0o700n) !== 0o700n)
          await NodeFSP.chmod(directory, Number(stat.mode & 0o7777n) | 0o700);
        for (const name of await NodeFSP.readdir(directory, { encoding: "buffer" }))
          await remove(Buffer.concat([Buffer.from(`${directory}/`), name]));
        const after = await entry.stat({ bigint: true });
        if (!stable(after, await NodeFSP.lstat(entryPath, { bigint: true }))) throw new Error();
        await NodeFSP.rmdir(entryPath);
      }
      if (!identity.isDirectory()) throw new Error();
      await remove(path, identity);
    },
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.logWarning("Could not clean up OpenCode trial scratch.")));

export const prepareWorktree = Effect.fn("OpenCodeTrialWorktree.prepare")(function* (input: {
  readonly cwd: string;
  readonly protectedPath: (relative: string) => boolean;
  readonly writable: boolean;
  readonly sources?: ReadonlyMap<string, Uint8Array> | undefined;
}) {
  const { path: root } = yield* Effect.acquireRelease(
    createScratch(NodePath.join(NodePath.dirname(input.cwd), ".opencode-trial-")),
    removeScratch,
  );

  const workspace = yield* Effect.tryPromise({
    try: async (): Promise<DetachedWorktree> => {
      await rejectGitCommandDrivers(input.cwd);
      if (input.writable) {
        const left = NodePath.join(root, "exchange-left");
        const right = NodePath.join(root, "exchange-right");
        await NodeFSP.mkdir(left);
        await NodeFSP.mkdir(right);
        await exchange(left, right);
        await NodeFSP.rmdir(left);
        await NodeFSP.rmdir(right);
      }
      const directory = NodePath.join(root, "copy");
      const gitDirectory = (
        await trialGit(input.cwd, ["rev-parse", "--absolute-git-dir"])
      ).stdout.trimEnd();
      if (!NodePath.isAbsolute(gitDirectory))
        throw new Error("OpenCode trial could not resolve the Git directory.");
      const initialHooks = await hooksPath(input.cwd);
      if (underPath(input.cwd, "", initialHooks))
        throw new Error("The trial worktree is inside its Git hooks path.");
      const initialMonitors = await fsmonitorPaths(input.cwd);
      if (initialMonitors.some((path) => underPath(input.cwd, "", path)))
        throw new Error("The trial worktree is inside its Git fsmonitor path.");
      const initialConfig = await gitConfigPaths(input.cwd);
      const runtimeProtected = (relative: string) =>
        relative.split("/").includes("node_modules") ||
        underPath(input.cwd, relative, initialHooks) ||
        initialMonitors.some((path) => underPath(input.cwd, relative, path)) ||
        initialConfig.some((file) => underPath(input.cwd, relative, file));
      const protectedPath = (relative: string) =>
        input.protectedPath(relative) || runtimeProtected(relative);
      const matches = new Set<string>();
      const candidates = input.writable ? input.sources : undefined;
      const source = await snapshot(input.cwd, {
        destination: directory,
        omit: (path) => path !== "" && protectedPath(path),
        omitNodeModules: true,
        omitLinks: true,
        omitGitPointers: true,
        ...(candidates === undefined ? {} : { sourceRead: { candidates, matches } }),
      });
      const omitted = new Set(
        Array.from(source)
          .filter(
            ([path, entry]) =>
              path !== "" &&
              (protectedPath(path) ||
                entry.kind === "link" ||
                (entry.kind === "file" && entry.gitPointer)),
          )
          .map(([path]) => path),
      );
      const isOmitted = (relative: string): boolean => {
        for (let path = relative; path !== "." && path !== ""; path = NodePath.dirname(path)) {
          if (omitted.has(path) || protectedPath(path)) return true;
          if (path === NodePath.dirname(path)) return true;
        }
        return false;
      };
      const hasOmittedDirectory = Array.from(source.values()).some(
        (entry) => entry.kind === "omitted-directory",
      );
      if (input.writable && hasOmittedDirectory) {
        throw new TrialWorkspaceError({ detail: NODE_MODULES_RW_ERROR });
      }
      let baseline = source;
      let visible: Tree = new Map(Array.from(source).filter(([path]) => !isOmitted(path)));
      const readableSource: string[] = [];
      const mounts = new Map<string, { identity: NodeFS.BigIntStats; tree: Tree }>();
      const roots = new Set<string>();
      let sourceMountsFailed = false;
      try {
        for (const [path, bytes] of candidates ?? []) {
          const entry = source.get(path);
          if (
            entry?.kind !== "file" ||
            entry.gitPointer ||
            !isOmitted(path) ||
            runtimeProtected(path) ||
            !matches.has(path)
          )
            continue;
          let root = path;
          while (isOmitted(NodePath.dirname(root))) root = NodePath.dirname(root);
          roots.add(root);
          const target = NodePath.join(directory, path);
          await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true, mode: 0o700 });
          await NodeFSP.writeFile(target, bytes, { flag: "wx", mode: 0o400 });
          readableSource.push(path);
        }
        const mountBytes = [...roots].reduce(
          (total, path) => total + Buffer.byteLength(directory + input.cwd + path + path) + 16,
          0,
        );
        if (mountBytes > 512 * 1024) throw new Error("Public source mount argument limit.");
        for (const root of roots) {
          const target = NodePath.join(directory, root);
          mounts.set(root, {
            identity: await NodeFSP.lstat(target, { bigint: true }),
            tree: await snapshot(target),
          });
        }
      } catch {
        for (const root of roots)
          await NodeFSP.rm(NodePath.join(directory, root), { recursive: true, force: true });
        readableSource.length = 0;
        mounts.clear();
        sourceMountsFailed = true;
      }
      await setModes(directory, visible);

      const writeBack = Effect.fn("OpenCodeTrialWorktree.writeBack")(function* <E>(
        checkAdmission: Effect.Effect<void, E>,
        emptyMounts?: ReadonlyArray<string>,
        claimedPaths?: ReadonlySet<string>,
      ) {
        if (hasOmittedDirectory) {
          return yield* new TrialWorkspaceError({ detail: NODE_MODULES_RW_ERROR });
        }
        const stage = ({ path: scratch }: Scratch) =>
          Effect.tryPromise({
            try: async () => {
              const result = NodePath.join(scratch, "result");
              const staged = NodePath.join(scratch, "staged");
              const pathLocation = (path: string) => outputPath(path, input.writable);
              const output = await snapshot(directory, {
                destination: result,
                reject: isOmitted,
                ...(mounts.size === 0 ? {} : { sourceMounts: mounts }),
                omitLinks: input.writable,
                ...(input.writable
                  ? {
                      rejectInvalidEntry: (path: string, directory: boolean) =>
                        rejectToolingChange(
                          path,
                          directory || visible.get(path)?.kind === "directory",
                          !directory,
                        ),
                    }
                  : {}),
                ...(emptyMounts === undefined ? {} : { emptyMounts: new Set(emptyMounts) }),
              });
              for (const masked of omitted) {
                for (
                  let parent = NodePath.dirname(masked);
                  parent !== ".";
                  parent = NodePath.dirname(parent)
                ) {
                  if (!isOmitted(parent) && !sameEntry(visible.get(parent), output.get(parent))) {
                    throw new Error(
                      `OpenCode trial output changes an ancestor of a protected path${pathLocation(parent)}.`,
                    );
                  }
                }
              }
              if (!sameEntry(visible.get(""), output.get(""))) {
                throw new Error(
                  `OpenCode trial output changes the worktree root mode${pathLocation(".")}.`,
                );
              }
              if (sameTree(visible, output)) {
                if (input.writable) rejectUnclaimedChanges(visible, output, [], claimedPaths);
                return;
              }

              const changes = Array.from(new Set([...visible.keys(), ...output.keys()])).filter(
                (path) => !sameEntry(visible.get(path), output.get(path)),
              );
              if (input.writable) {
                for (const path of changes) {
                  const before = visible.get(path)?.kind;
                  const after = output.get(path)?.kind;
                  rejectToolingChange(
                    path,
                    before === "directory" || after === "directory",
                    (before !== undefined && before !== "directory") ||
                      (after !== undefined && after !== "directory"),
                  );
                }
                const link = changes.find((path) => output.get(path)?.kind === "link");
                if (link !== undefined)
                  throw new Error(`OpenCode trial output contains a symlink${pathLocation(link)}.`);
              }
              rejectNestedGitDirs(output, baseline, isOmitted, changes, input.writable);
              const currentHooks = await hooksPath(input.cwd);
              const changedHook = changes.find((path) => underPath(input.cwd, path, currentHooks));
              if (changedHook !== undefined)
                throw new Error(
                  `OpenCode trial output changes the configured Git hooks path${pathLocation(changedHook)}.`,
                );
              const currentMonitors = await fsmonitorPaths(input.cwd);
              const changedMonitor = changes.find((path) =>
                currentMonitors.some((monitor) => underPath(input.cwd, path, monitor)),
              );
              if (changedMonitor !== undefined)
                throw new Error(
                  `OpenCode trial output changes the configured Git fsmonitor path${pathLocation(changedMonitor)}.`,
                );
              const currentConfig = await gitConfigPaths(input.cwd);
              const changedConfig = changes.find((path) =>
                currentConfig.some((file) => underPath(input.cwd, path, file)),
              );
              if (changedConfig !== undefined)
                throw new Error(
                  `OpenCode trial output changes Git configuration${pathLocation(changedConfig)}.`,
                );
              await rejectIgnored(input.cwd, gitDirectory, changes, input.writable);
              const current = await snapshot(input.cwd, { destination: staged });
              if (!sameTree(baseline, current))
                throw new Error("The task worktree changed while the trial ran.");
              for (const [path, entry] of Array.from(visible).reverse()) {
                if (path !== "" && output.get(path)?.kind !== entry.kind) {
                  await NodeFSP.rm(NodePath.join(staged, path), { recursive: true });
                }
              }
              for (const [path, entry] of output) {
                if (path === "" || sameEntry(visible.get(path), entry)) continue;
                const destination = NodePath.join(staged, path);
                if (entry.kind === "directory")
                  await NodeFSP.mkdir(destination, { mode: 0o700, recursive: true });
                if (entry.kind === "file")
                  await NodeFSP.copyFile(NodePath.join(result, path), destination);
              }
              const next = new Map([
                ...Array.from(output, ([path, entry]): [string, Entry] => {
                  const previous = baseline.get(path);
                  if (previous && sameEntry(visible.get(path), entry)) return [path, previous];
                  if (entry.kind === "link" || entry.kind === "omitted-directory")
                    return [path, entry];
                  const mode =
                    entry.kind === "directory" || (entry.mode & 0o111) !== 0 ? 0o755 : 0o644;
                  return [path, { ...entry, mode }];
                }),
                ...Array.from(baseline).filter(([path]) => isOmitted(path)),
              ]);
              await rejectIgnored(staged, gitDirectory, changes, input.writable);
              await setModes(staged, next);
              if (!sameTree(baseline, await snapshot(input.cwd))) {
                throw new Error("The task worktree changed while trial output was being staged.");
              }
              await rejectGitCommandDrivers(input.cwd);
              // The staged files came from this snapshot, even if the trial kept writing to its copy.
              if (input.writable) rejectUnclaimedChanges(visible, output, changes, claimedPaths);
              return { staged, next, output };
            },
            catch: workspaceError,
          });
        yield* Effect.acquireUseRelease(
          createScratch(NodePath.join(root, "writeback-")),
          (scratch) =>
            Effect.gen(function* () {
              const ready = yield* stage(scratch);
              if (ready === undefined) return;
              yield* checkAdmission;
              // Revocation after the exchange starts cannot undo it.
              yield* Effect.tryPromise({
                try: async () => {
                  await exchange(ready.staged, input.cwd);
                  baseline = ready.next;
                  visible = ready.output;
                },
                catch: workspaceError,
              });
            }),
          removeScratch,
        );
      }, Effect.uninterruptible);
      return {
        directory,
        readableSource,
        sourceMounts: [...mounts.keys()],
        sourceMountsFailed,
        isOmitted,
        writeBack: (...args) => writeBackLock.withPermit(writeBack(...args)),
      };
    },
    catch: workspaceError,
  }).pipe(Effect.uninterruptible);
  return workspace;
});
