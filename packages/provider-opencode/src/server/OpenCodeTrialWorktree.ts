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
  | {
      readonly kind: "omitted-directory";
      readonly mode: number;
      readonly dev: bigint;
      readonly ino: bigint;
      readonly ctimeNs: bigint;
      readonly mtimeNs: bigint;
    }
  | {
      readonly kind: "file";
      readonly mode: number;
      readonly hash: string;
      readonly gitPointer: boolean;
    }
  | { readonly kind: "link"; readonly target: string };
type Tree = ReadonlyMap<string, Entry>;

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
const workspaceError = (cause: unknown) =>
  isTrialWorkspaceError(cause)
    ? cause
    : new TrialWorkspaceError({
        detail:
          cause instanceof Error
            ? cause.message
            : "Could not validate the OpenCode trial worktree.",
      });

async function snapshot(
  root: string,
  options: {
    readonly destination?: string;
    readonly omit?: (relative: string) => boolean;
    readonly omitDirectories?: (relative: string) => boolean;
    readonly reject?: (relative: string) => boolean;
    readonly omitLinks?: boolean;
    readonly omitGitPointers?: boolean;
  } = {},
): Promise<Tree> {
  const entries = new Map<string, Entry>();

  async function visit(source: string, relative: string, copy: boolean): Promise<void> {
    if (relative && options.reject?.(relative)) {
      if (relative.split("/").some((part) => part.toLowerCase() === ".git")) {
        throw new TrialWorkspaceError({
          reason: "nested-git-dir",
          detail: "OpenCode trial output contains a protected or omitted path.",
        });
      }
      throw new Error("OpenCode trial output contains a protected or omitted path.");
    }
    const expected = await NodeFSP.lstat(source, { bigint: true });
    const omittedDir =
      relative !== "" &&
      expected.isDirectory() &&
      Boolean(options.omit?.(relative) || options.omitDirectories?.(relative));
    const destination =
      copy && options.destination !== undefined && !options.omit?.(relative) && !omittedDir
        ? NodePath.join(options.destination, relative)
        : undefined;
    if (expected.isSymbolicLink()) {
      if (options.reject) throw new Error("OpenCode trial output contains a symlink.");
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
      throw new Error("The trial worktree contains a hard link or special file.");
    }
    if (options.reject && (mode & 0o7000) !== 0) {
      throw new Error("OpenCode trial output contains a privileged file mode.");
    }
    await using handle = await NodeFSP.open(
      source,
      flags | (expected.isDirectory() ? NodeFS.constants.O_DIRECTORY : 0),
    );
    const opened = await handle.stat({ bigint: true });
    if (!stable(expected, opened)) throw new Error("The worktree changed during validation.");
    if (opened.isDirectory()) {
      if (omittedDir) {
        entries.set(relative, {
          kind: "omitted-directory",
          mode,
          dev: opened.dev,
          ino: opened.ino,
          ctimeNs: opened.ctimeNs,
          mtimeNs: opened.mtimeNs,
        });
      } else {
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
      }
    } else {
      const prefix = Buffer.alloc(7);
      for (let offset = 0; offset < prefix.length;) {
        const { bytesRead } = await handle.read(prefix, offset, prefix.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const gitPointer = prefix.toString("ascii").toLowerCase() === "gitdir:";
      if (gitPointer && options.reject)
        throw new Error("OpenCode trial output contains a Git directory pointer.");
      await using output =
        destination !== undefined && !(gitPointer && options.omitGitPointers)
          ? await NodeFSP.open(destination, "wx", 0o600)
          : undefined;
      const hash = NodeCrypto.createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await output?.writeFile(chunk);
      }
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
  return entries;
}

function sameEntry(left: Entry | undefined, right: Entry | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind === "link") return right.kind === "link" && left.target === right.target;
  if (left.kind === "omitted-directory") {
    return (
      right.kind === "omitted-directory" &&
      left.mode === right.mode &&
      left.dev === right.dev &&
      left.ino === right.ino &&
      left.ctimeNs === right.ctimeNs &&
      left.mtimeNs === right.mtimeNs
    );
  }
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

async function setModes(root: string, entries: Tree): Promise<void> {
  for (const [path, entry] of Array.from(entries).reverse()) {
    if (entry.kind !== "link" && entry.kind !== "omitted-directory") {
      await NodeFSP.chmod(NodePath.join(root, path), entry.mode);
    }
  }
}

async function moveWithoutReplace(source: string, destination: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    NodeChildProcess.execFile(
      "/usr/bin/mv",
      ["--update=none-fail", "--no-copy", "-T", "--", source, destination],
      { env: { PATH: "/usr/bin:/bin" } },
      (error) => (error === null ? resolve() : reject(error)),
    );
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(path);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    return true;
  }
}

async function hasAnyPath(root: string, paths: ReadonlyArray<string>): Promise<boolean> {
  for (const path of paths) {
    if (await pathExists(NodePath.join(root, path))) return true;
  }
  return false;
}

export function trialGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string },
): Promise<{ stdout: string; found: boolean }> {
  const env = options?.env ?? { ...process.env };
  if (options?.env === undefined) {
    for (const name of [
      "GIT_CONFIG",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ])
      delete env[name];
  }
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      "/usr/bin/git",
      ["-c", "core.fsmonitor=false", ...args],
      { cwd, env, timeout: 5_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error === null || error.code === 1) resolve({ stdout, found: error === null });
        else reject(error);
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(options?.stdin);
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
  const [effective, includes] = await Promise.all([
    trialGit(cwd, ["config", "--null", "--show-origin", "--includes", "--name-only", "--list"]),
    trialGit(cwd, [
      "config",
      "--null",
      "--show-origin",
      "--includes",
      "--type=path",
      "--get-regexp",
      "^include(if\\..*)?\\.path$",
    ]),
  ]);
  const paths = new Set<string>();
  for (const [entries, includeOnly] of [
    [effective.stdout, false],
    [includes.stdout, true],
  ] as const) {
    const fields = entries.split("\0");
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const origin = fields[index]!;
      const entry = fields[index + 1]!;
      if (!origin.startsWith("file:")) continue;
      const source = NodePath.resolve(cwd, origin.slice(5));
      paths.add(
        includeOnly
          ? NodePath.resolve(NodePath.dirname(source), entry.slice(entry.indexOf("\n") + 1))
          : source,
      );
    }
  }
  return Promise.all(Array.from(paths, (file) => canonicalPath(file)));
}

async function rejectGitCommandDrivers(cwd: string): Promise<void> {
  // Git driver values can invoke a shell, so checking only an executable path is insufficient.
  const result = await trialGit(cwd, [
    "config",
    "--includes",
    "--name-only",
    "--get-regexp",
    "^(filter\\..*\\.(clean|smudge|process)|diff\\.(external|.*\\.(textconv|command))|merge\\..*\\.driver)$",
  ]);
  const localCommands = await trialGit(cwd, [
    "config",
    "--null",
    "--show-scope",
    "--includes",
    "--get-regexp",
    "^(gpg\\.(program|.*\\.program|ssh\\.defaultkeycommand)|core\\.(sshcommand|askpass)|credential\\.(.+\\.)?helper|remote\\..*\\.(receivepack|uploadpack))$",
  ]);
  const fields = localCommands.stdout.split("\0");
  const unsafeLocal = fields.some((scope, index) => {
    if (index % 2 !== 0 || (scope !== "local" && scope !== "worktree")) return false;
    const [name, ...value] = (fields[index + 1] ?? "").split("\n");
    const trimmed = value.join("\n").trimStart();
    return name !== "credential.helper" || trimmed.startsWith("!") || trimmed.startsWith("/");
  });
  if (result.found || unsafeLocal) {
    throw new TrialWorkspaceError({
      reason: "git-command-driver",
      detail:
        "OpenCode trials require a worktree without configured Git commands that can run during checkpointing or publication.",
    });
  }
}

const isDirectoryEntry = (entry: Entry | undefined) =>
  entry?.kind === "directory" || entry?.kind === "omitted-directory";
const isNonDirectoryEntry = (entry: Entry | undefined) =>
  entry?.kind === "file" || entry?.kind === "link";

function rejectNestedGitDirs(
  lookup: (path: string) => Entry | undefined,
  changes: ReadonlyArray<string>,
): void {
  const candidates = new Set<string>();
  for (const changed of changes) {
    if (changed.split("/").some((part) => part.toLowerCase() === ".git")) {
      throw new TrialWorkspaceError({
        reason: "nested-git-dir",
        detail: "OpenCode trial output contains a nested Git repository or Git directory.",
      });
    }
    if (isDirectoryEntry(lookup(changed))) candidates.add(changed);
    for (let dir = NodePath.dirname(changed); ; dir = NodePath.dirname(dir)) {
      const normalized = dir === "." ? "" : dir;
      candidates.add(normalized);
      if (normalized === "") break;
    }
  }
  for (const dir of candidates) {
    const child = (name: string) => (dir === "" ? name : `${dir}/${name}`);
    if (!isNonDirectoryEntry(lookup(child("HEAD")))) continue;
    const hasObjectsAndRefs =
      isDirectoryEntry(lookup(child("objects"))) &&
      (isDirectoryEntry(lookup(child("refs"))) || isDirectoryEntry(lookup(child("reftable"))));
    if (hasObjectsAndRefs || isNonDirectoryEntry(lookup(child("commondir")))) {
      throw new TrialWorkspaceError({
        reason: "nested-git-dir",
        detail: "OpenCode trial output contains a nested Git repository or Git directory.",
      });
    }
  }
}

async function rejectIgnored(
  cwd: string,
  gitDirectory: string,
  paths: ReadonlyArray<string>,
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
  if (result.found) throw new Error("OpenCode trial output changes a Git-ignored path.");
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
  readonly isOmitted: (relative: string) => boolean;
  readonly writeBack: Effect.Effect<void, TrialWorkspaceError>;
}

export const prepareWorktree = Effect.fn("OpenCodeTrialWorktree.prepare")(function* (input: {
  readonly cwd: string;
  readonly protectedPath: (relative: string) => boolean;
  readonly writable: boolean;
}) {
  const preservedScratches = new Set<string>();
  const root = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(input.cwd), ".opencode-trial-")),
      catch: workspaceError,
    }),
    (path) =>
      Effect.promise(async () => {
        if (preservedScratches.size === 0) {
          await NodeFSP.rm(path, { recursive: true, force: true }).catch(() => undefined);
          return;
        }
        for (const name of await NodeFSP.readdir(path).catch(() => [])) {
          const entry = NodePath.join(path, name);
          if (!preservedScratches.has(entry)) {
            await NodeFSP.rm(entry, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }),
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
      const protectedPath = (relative: string) =>
        input.protectedPath(relative) ||
        relative.split("/").includes("node_modules") ||
        underPath(input.cwd, relative, initialHooks) ||
        initialMonitors.some((path) => underPath(input.cwd, relative, path)) ||
        initialConfig.some((file) => underPath(input.cwd, relative, file));
      const omitDirectories = (path: string) => path !== "" && protectedPath(path);
      const source = await snapshot(input.cwd, {
        destination: directory,
        omit: omitDirectories,
        omitLinks: true,
        omitGitPointers: true,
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
      let baseline = source;
      let visible: Tree = new Map(Array.from(source).filter(([path]) => !isOmitted(path)));
      await setModes(directory, visible);

      const writeBack = Effect.fn("OpenCodeTrialWorktree.writeBack")(function* () {
        yield* Effect.tryPromise({
          try: async () => {
            const scratch = await NodeFSP.mkdtemp(NodePath.join(root, "writeback-"));
            const result = NodePath.join(scratch, "result");
            const staged = NodePath.join(scratch, "staged");
            const omittedDirs = Array.from(baseline).filter(
              (item): item is [string, Extract<Entry, { readonly kind: "omitted-directory" }>] =>
                item[1].kind === "omitted-directory",
            );
            const omittedPaths = omittedDirs.map(([path]) => path);
            try {
              const output = await snapshot(directory, {
                destination: result,
                reject: isOmitted,
              });
              for (const masked of omitted) {
                for (
                  let parent = NodePath.dirname(masked);
                  parent !== ".";
                  parent = NodePath.dirname(parent)
                ) {
                  if (!isOmitted(parent) && !sameEntry(visible.get(parent), output.get(parent))) {
                    throw new Error(
                      "OpenCode trial output changes an ancestor of a protected path.",
                    );
                  }
                }
              }
              if (!sameEntry(visible.get(""), output.get(""))) {
                throw new Error("OpenCode trial output changes the worktree root mode.");
              }
              if (sameTree(visible, output)) return;

              const changes = Array.from(new Set([...visible.keys(), ...output.keys()])).filter(
                (path) => !sameEntry(visible.get(path), output.get(path)),
              );
              rejectNestedGitDirs(
                (path) => output.get(path) ?? (isOmitted(path) ? baseline.get(path) : undefined),
                changes,
              );
              const currentHooks = await hooksPath(input.cwd);
              if (changes.some((path) => underPath(input.cwd, path, currentHooks)))
                throw new Error("OpenCode trial output changes the configured Git hooks path.");
              const currentMonitors = await fsmonitorPaths(input.cwd);
              if (
                changes.some((path) =>
                  currentMonitors.some((monitor) => underPath(input.cwd, path, monitor)),
                )
              )
                throw new Error("OpenCode trial output changes the configured Git fsmonitor path.");
              const currentConfig = await gitConfigPaths(input.cwd);
              if (
                changes.some((path) =>
                  currentConfig.some((file) => underPath(input.cwd, path, file)),
                )
              )
                throw new Error("OpenCode trial output changes Git configuration.");
              await rejectIgnored(input.cwd, gitDirectory, changes);
              const current = await snapshot(input.cwd, { destination: staged, omitDirectories });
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
              await rejectIgnored(staged, gitDirectory, changes);
              await setModes(staged, next);
              if (!sameTree(baseline, await snapshot(input.cwd, { omitDirectories }))) {
                throw new Error("The task worktree changed while trial output was being staged.");
              }
              await rejectGitCommandDrivers(input.cwd);
              const moved: Array<string> = [];
              let exchanged = false;
              try {
                for (const [path, entry] of omittedDirs) {
                  const livePath = NodePath.join(input.cwd, path);
                  const stagedPath = NodePath.join(staged, path);
                  const before = await NodeFSP.lstat(livePath, { bigint: true });
                  if (
                    !before.isDirectory() ||
                    before.dev !== entry.dev ||
                    before.ino !== entry.ino
                  ) {
                    throw new Error(
                      "The task worktree changed while trial output was being staged.",
                    );
                  }
                  await NodeFSP.rename(livePath, stagedPath);
                  moved.push(path);
                  const after = await NodeFSP.lstat(stagedPath, { bigint: true });
                  if (!after.isDirectory() || after.dev !== entry.dev || after.ino !== entry.ino) {
                    throw new Error(
                      "The task worktree changed while trial output was being staged.",
                    );
                  }
                  next.set(path, {
                    kind: "omitted-directory",
                    mode: Number(after.mode & 0o7777n),
                    dev: after.dev,
                    ino: after.ino,
                    ctimeNs: after.ctimeNs,
                    mtimeNs: after.mtimeNs,
                  });
                }
                await exchange(staged, input.cwd);
                exchanged = true;
                if (await hasAnyPath(staged, omittedPaths)) {
                  throw new Error(
                    "An omitted path was recreated in the task worktree during write-back.",
                  );
                }
              } catch (error) {
                if (exchanged) {
                  try {
                    await exchange(staged, input.cwd);
                    exchanged = false;
                  } catch {
                    // Preserved below if staged still holds an omitted path.
                  }
                }
                if (!exchanged) {
                  for (const path of moved.toReversed()) {
                    await moveWithoutReplace(
                      NodePath.join(staged, path),
                      NodePath.join(input.cwd, path),
                    ).catch(() => undefined);
                  }
                }
                throw error;
              }
              baseline = next;
              visible = output;
            } finally {
              if (await hasAnyPath(staged, omittedPaths)) {
                preservedScratches.add(scratch);
              } else {
                await NodeFSP.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
              }
            }
          },
          catch: workspaceError,
        });
      }, Effect.uninterruptible);
      return { directory, isOmitted, writeBack: writeBackLock.withPermit(writeBack()) };
    },
    catch: workspaceError,
  }).pipe(Effect.uninterruptible);
  return workspace;
});
