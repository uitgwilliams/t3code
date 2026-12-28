// oxlint-disable effecttsgo/node-builtin-import -- Git plumbing returns raw blob bytes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/;
const sourcePath = /^(?:[\w+-][\w.+-]*\/)*[\w+-][\w.+-]*\.(?:ts|tsx|js|mjs|cjs)(?![\s\S])/;
const excludedPath = /\.env|\.(?:pem|key|crt|cer|p12|pfx)(?:\.|\/|$)/i;
export class SourceReadError extends Schema.TaggedError<SourceReadError>()("SourceReadError", {
  message: Schema.String,
}) {}
const fileExists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return false;
      throw cause;
    },
  );
export async function readPublicSource(input: {
  readonly cwd: string;
  readonly startCommit: string;
  readonly repo: string;
  readonly candidate: (path: string) => boolean;
  readonly home: string;
}) {
  const { cwd, startCommit, repo, candidate, home } = input;
  if (!oid.test(startCommit)) throw new SourceReadError({ message: "Invalid source revision." });
  const signal = AbortSignal.timeout(5_000);
  const gitArgs = ["-c", "core.fsmonitor=false", "-c", "core.commitGraph=false"];
  const run = async (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv, stdin = "") => {
    const pending = exec("/usr/bin/git", [...gitArgs, ...args], {
      cwd,
      env,
      encoding: "buffer",
      signal,
      maxBuffer: 16 * 1024 * 1024,
    });
    pending.child.stdin?.on("error", () => undefined).end(stdin);
    try {
      return (await pending).stdout;
    } catch (cause) {
      const reason = signal.aborted
        ? "timed out"
        : (cause as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ? "output limit exceeded"
          : "failed";
      throw new SourceReadError({ message: `Git ${args[0]} ${reason}.` });
    }
  };
  const context = {
    HOME: home,
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const gitEnvironment: NodeJS.ProcessEnv = { ...process.env, ...context };
  for (const name of [
    "GIT_CONFIG",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
  ])
    delete gitEnvironment[name];
  const metadata = (args: ReadonlyArray<string>) => run(args, gitEnvironment).then(String);
  const [url, mapping, main, common, index] = await Promise.all([
    metadata(["remote", "get-url", "--all", "origin"]),
    metadata(["config", "--get-all", "remote.origin.fetch"]),
    metadata(["show-ref", "--verify", "--hash", "refs/remotes/origin/main"]),
    metadata(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    metadata(["ls-files", "-z", "--cached"]),
  ]);
  const remote = `https://github.com/${repo}`;
  const mainCommit = main.trimEnd();
  if (
    (url !== `${remote}.git\n` && url !== `${remote}\n`) ||
    (mapping !== "+refs/heads/*:refs/remotes/origin/*\n" &&
      mapping !== "+refs/heads/main:refs/remotes/origin/main\n") ||
    !oid.test(mainCommit)
  )
    throw new SourceReadError({ message: "Source origin is unverified." });
  const objects = NodePath.join(common.slice(0, -1), "objects");
  if (await fileExists(NodePath.join(objects, "info", "alternates")))
    throw new SourceReadError({ message: "Source history uses alternate objects." });
  // Use the checkout's objects with an empty repository config, refs, and grafts.
  await using git = await NodeFSP.mkdtempDisposable(NodePath.join(NodeOS.tmpdir(), "t3-src-"));
  const clean = {
    ...context,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_DIR: git.path,
  };
  await run(
    [
      "init",
      "--bare",
      "--quiet",
      "--template=",
      `--object-format=${startCommit.length === 40 ? "sha1" : "sha256"}`,
    ],
    clean,
  );
  const env = { ...clean, GIT_OBJECT_DIRECTORY: objects };
  if (startCommit !== mainCommit)
    await run(["merge-base", "--is-ancestor", startCommit, mainCommit], env);
  const tree = await run(["ls-tree", "-rz", `${startCommit}^{commit}`], env);
  const tracked = new Set(index.split("\0"));
  const selected = new Map<string, string>();
  for (const entry of tree.toString("utf8").split("\0")) {
    const [, id, path] = /^100(?:644|755) blob ([a-f0-9]+)\t([^\n]+)(?![\s\S])/.exec(entry) ?? [];
    if (id === undefined || path === undefined) continue;
    if (sourcePath.test(path) && !excludedPath.test(path) && tracked.has(path) && candidate(path))
      selected.set(path, id);
  }
  if (selected.size > 2_048) throw new SourceReadError({ message: "Too many source files." });
  if (selected.size === 0) return new Map<string, Uint8Array>();
  const batch = await run(["cat-file", "--batch"], env, `${[...selected.values()].join("\n")}\n`);
  let offset = 0;
  const sources = new Map<string, Uint8Array>();
  for (const [path, id] of selected) {
    const end = batch.indexOf(0x0a, offset);
    const [actual, kind, size] = batch.toString("ascii", offset, end).split(" ");
    const length = Number(size);
    offset = end + 1 + length;
    if (
      end < 0 ||
      actual !== id ||
      kind !== "blob" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      batch[offset] !== 0x0a
    )
      throw new SourceReadError({ message: "Incomplete source blob." });
    sources.set(path, batch.subarray(end + 1, offset++));
  }
  if (offset !== batch.length) throw new SourceReadError({ message: "Unexpected source blobs." });
  return sources;
}
