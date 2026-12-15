// oxlint-disable effecttsgo/node-builtin-import -- Linux directory FDs and rename exchange keep sandbox output away from the live worktree until validation passes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

type Entry =
  | { readonly kind: "directory"; readonly mode: number }
  | { readonly kind: "file"; readonly mode: number; readonly hash: string }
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
  },
) {
  override get message() {
    return this.detail;
  }
}

const workspaceError = (cause: unknown) =>
  new TrialWorkspaceError({
    detail:
      cause instanceof Error ? cause.message : "Could not validate the OpenCode trial worktree.",
  });

async function snapshot(
  root: string,
  options: {
    readonly destination?: string;
    readonly omit?: (relative: string) => boolean;
    readonly reject?: (relative: string) => boolean;
    readonly omitLinks?: boolean;
    readonly secret?: Buffer;
  } = {},
): Promise<Tree> {
  const entries = new Map<string, Entry>();

  async function visit(source: string, relative: string, copy: boolean): Promise<void> {
    if (relative && options.reject?.(relative)) {
      throw new Error("OpenCode trial output contains a protected or omitted path.");
    }
    const expected = await NodeFSP.lstat(source, { bigint: true });
    const destination =
      copy && options.destination !== undefined && !options.omit?.(relative)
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
      await using output =
        destination !== undefined ? await NodeFSP.open(destination, "wx", 0o600) : undefined;
      const hash = NodeCrypto.createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const secret = options.secret;
      let tail: Buffer = Buffer.alloc(0);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        if (secret && secret.length > 0) {
          const joined = Buffer.concat([tail, chunk]);
          if (joined.includes(secret))
            throw new Error("OpenCode trial output contains its Go credential.");
          tail = joined.subarray(Math.max(0, joined.length - secret.length + 1));
        }
        hash.update(chunk);
        await output?.writeFile(chunk);
      }
      entries.set(relative, { kind: "file", mode, hash: hash.digest("hex") });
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
  return (
    right.kind !== "link" &&
    left.kind === right.kind &&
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
    if (entry.kind !== "link") await NodeFSP.chmod(NodePath.join(root, path), entry.mode);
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
  readonly isOmitted: (relative: string) => boolean;
  readonly writeBack: Effect.Effect<void, TrialWorkspaceError>;
}

export const prepareWorktree = Effect.fn("OpenCodeTrialWorktree.prepare")(function* (input: {
  readonly cwd: string;
  readonly protectedPath: (relative: string) => boolean;
  readonly goCredential: Redacted.Redacted<string>;
  readonly writable: boolean;
}) {
  const root = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(input.cwd), ".opencode-trial-")),
      catch: workspaceError,
    }),
    (path) =>
      Effect.promise(() =>
        NodeFSP.rm(path, { recursive: true, force: true }).catch(() => undefined),
      ),
  );

  const workspace = yield* Effect.tryPromise({
    try: async (): Promise<DetachedWorktree> => {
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
      const source = await snapshot(input.cwd, {
        destination: directory,
        omit: (path) => path !== "" && input.protectedPath(path),
        omitLinks: true,
      });
      const omitted = new Set(
        Array.from(source)
          .filter(
            ([path, entry]) => path !== "" && (input.protectedPath(path) || entry.kind === "link"),
          )
          .map(([path]) => path),
      );
      const isOmitted = (relative: string): boolean => {
        for (let path = relative; path !== "." && path !== ""; path = NodePath.dirname(path)) {
          if (omitted.has(path) || input.protectedPath(path)) return true;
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
            try {
              const result = NodePath.join(scratch, "result");
              const staged = NodePath.join(scratch, "staged");
              const output = await snapshot(directory, {
                destination: result,
                reject: isOmitted,
                secret: Buffer.from(Redacted.value(input.goCredential)),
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
                ...output,
                ...Array.from(baseline).filter(([path]) => isOmitted(path)),
              ]);
              await setModes(staged, next);
              if (!sameTree(baseline, await snapshot(input.cwd))) {
                throw new Error("The task worktree changed while trial output was being staged.");
              }
              await exchange(staged, input.cwd);
              baseline = next;
              visible = output;
            } finally {
              await NodeFSP.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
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
