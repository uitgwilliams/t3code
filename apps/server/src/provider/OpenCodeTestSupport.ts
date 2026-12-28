// oxlint-disable effecttsgo/node-builtin-import -- Pin Linux filesystem objects and hash raw Git blobs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { parseDeskJson } from "../desk/DeskJson.ts";
import { readPublicSource, SourceReadError } from "./OpenCodeSourceRead.ts";

const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const relativePath = Schema.String.check(
  Schema.isPattern(/^(?:(?!\.{1,2}(?:\/|$))[\w.@+-]+\/){0,7}(?!\.{1,2}$)[\w.@+-]+$/),
);
const modulesPath = Schema.String.check(
  Schema.isPattern(/^(?:(?!\.{1,2}\/|node_modules\/)[\w.@+-]+\/){0,7}node_modules$/),
);
const settings = Schema.Struct({
  schema: Schema.Literal(1),
  testSupport: Schema.Boolean,
  dependencyPath: Schema.String,
  dependencySha256: sha256,
  sourceRead: Schema.optionalKey(Schema.Boolean),
  publicSourceRepo: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/))),
});
const manifest = Schema.Struct({
  schema: Schema.Literal(1),
  platform: Schema.String,
  arch: Schema.String,
  node: Schema.Struct({ path: relativePath, version: Schema.String, sha256 }),
  lockfileSha256: sha256,
  nodeModules: Schema.NonEmptyArray(Schema.Struct({ path: modulesPath, sha256 })),
});
const decodeSettings = Schema.decodeUnknownSync(settings);
const decodeManifest = Schema.decodeUnknownSync(manifest);
const isSourceReadError = Schema.is(SourceReadError);

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = NodeFS.constants;
const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const jsonLimit = 64 * 1024;
const nodeLimit = 512 * 1024 * 1024;
const hash = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const id = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const stable = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats) =>
  id(a, b) && a.ctimeNs === b.ctimeNs && a.size === b.size;
const stat = (path: string) => NodeFSP.lstat(path, { bigint: true });
const childPath = (dir: NodeFSP.FileHandle, name: string) => `/proc/self/fd/${dir.fd}/${name}`;
const contains = (root: string, path: string) =>
  root === "/" || root === path || path.startsWith(`${root}/`);
const protectedOwner = (info: NodeFS.BigIntStats, uid: bigint) =>
  (info.uid === uid || info.uid === 0n) && (info.mode & 0o022n) === 0n;

const off = <const Reason extends string>(reason: Reason) => ({ status: "off", reason }) as const;
const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

async function readPinned<A>(
  path: string,
  accept: (info: NodeFS.BigIntStats) => boolean,
  read: (file: NodeFSP.FileHandle, size: number) => Promise<A>,
) {
  const before = await stat(path);
  if (!before.isFile() || !accept(before)) return { status: "unsafe" } as const;
  await using file = await NodeFSP.open(path, flags);
  if (!stable(before, await file.stat({ bigint: true }))) return { status: "changed" } as const;
  const value = await read(file, Number(before.size));
  if (!stable(before, await file.stat({ bigint: true })) || !stable(before, await stat(path)))
    return { status: "changed" } as const;
  return { status: "read", value, before } as const;
}

async function readJson(file: NodeFSP.FileHandle, size: number) {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (bytesRead === 0) throw new Error();
    offset += bytesRead;
  }
  return bytes;
}

async function hashNode(file: NodeFSP.FileHandle, size: number) {
  const digest = NodeCrypto.createHash("sha256");
  for await (const chunk of file.createReadStream({ end: size - 1, autoClose: false }))
    digest.update(chunk);
  return digest.digest("hex");
}

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
async function hashLockfile(cwd: string, commit: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return undefined;
  const options = {
    cwd,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "buffer",
  } as const;
  const tree = await exec(
    "/usr/bin/git",
    ["ls-tree", "-z", `${commit}^{commit}`, "--", "pnpm-lock.yaml"],
    options,
  );
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\tpnpm-lock\.yaml\0$/.exec(
    tree.stdout.toString(),
  )?.[1];
  if (blob === undefined) return undefined;
  return hash((await exec("/usr/bin/git", ["cat-file", "blob", blob], options)).stdout);
}

interface AdmissionInput {
  readonly cwd: string;
  readonly startCommit: string;
  readonly worktreesRoot: string;
  readonly dataRoot: string;
  readonly sourceCandidate?: (path: string) => boolean;
}

async function verify(
  input: AdmissionInput,
  home: string,
  uid: bigint,
  arch: string,
  sourceFailure: (reason: string) => void,
) {
  let sources: Awaited<ReturnType<typeof readPublicSource>> | undefined;
  const sourceFiles = () => (sources === undefined ? {} : { sources });
  const off = (reason: string) => ({ status: "off" as const, reason, ...sourceFiles() });
  await using opened = new AsyncDisposableStack();
  const directories = new Map<string, NodeFSP.FileHandle>();
  const pin = async (path: string): Promise<NodeFSP.FileHandle> => {
    const existing = directories.get(path);
    if (existing !== undefined) return existing;
    const native =
      path === "/" ? path : childPath(await pin(NodePath.dirname(path)), NodePath.basename(path));
    const directory = opened.use(await NodeFSP.open(native, flags | O_DIRECTORY));
    if (!protectedOwner(await directory.stat({ bigint: true }), uid)) throw new Error();
    directories.set(path, directory);
    return directory;
  };
  const current = async (path: string, file: NodeFSP.FileHandle) => {
    const visible = await stat(path);
    return id(await file.stat({ bigint: true }), visible) && protectedOwner(visible, uid);
  };

  const configDir = NodePath.join(home, ".config", "uit-agent");
  let failure:
    | `${"settings" | "dependency" | "manifest" | "node" | "lockfile"}-unavailable`
    | "settings-invalid"
    | "manifest-invalid" = "settings-unavailable";
  try {
    const parent = await pin(configDir);
    const configName = "opencode-test-support.json";
    const file = await readPinned(
      childPath(parent, configName),
      (info) => info.uid === uid && (info.mode & 0o7777n) === 0o600n && info.size <= jsonLimit,
      readJson,
    );
    if (file.status !== "read")
      return off(file.status === "changed" ? "settings-changed" : "settings-unsafe");
    for (const [path, directory] of directories)
      if (!(await current(path, directory))) return off("settings-changed");
    if (!stable(file.before, await stat(NodePath.join(configDir, configName))))
      return off("settings-changed");
    failure = "settings-invalid";
    const config = decodeSettings(parseDeskJson(file.value), { onExcessProperty: "error" });
    if (config.sourceRead && input.sourceCandidate && !config.publicSourceRepo)
      sourceFailure("public-repository-missing");
    if (config.sourceRead && config.publicSourceRepo && input.sourceCandidate) {
      sources = await readPublicSource({
        ...input,
        home,
        repo: config.publicSourceRepo,
        candidate: input.sourceCandidate,
      }).catch((cause) => {
        sourceFailure(isSourceReadError(cause) ? cause.message : "source-unavailable");
        return undefined;
      });
    }
    if (!config.testSupport) return off("disabled");

    failure = "dependency-unavailable";
    const root = config.dependencyPath;
    if (
      !NodePath.isAbsolute(root) ||
      root.endsWith("/") ||
      NodePath.normalize(root) !== root ||
      /\p{Cc}/u.test(root)
    )
      return off("dependency-unsafe");
    const excluded = await Promise.all(
      [configDir, input.worktreesRoot, input.dataRoot].map((path) => NodeFSP.realpath(path)),
    );
    if (excluded.some((path) => contains(path, root) || contains(root, path)))
      return off("dependency-unsafe");
    const image = await pin(root);

    failure = "manifest-unavailable";
    const index = await readPinned(
      childPath(image, "manifest.json"),
      (info) => protectedOwner(info, uid) && info.size <= jsonLimit,
      readJson,
    );
    if (index.status !== "read") return off("manifest-unsafe");
    if (hash(index.value) !== config.dependencySha256) return off("manifest-mismatch");
    failure = "manifest-invalid";
    const contents = decodeManifest(parseDeskJson(index.value), { onExcessProperty: "error" });
    if (contents.platform !== "linux" || contents.arch !== arch) return off("platform-mismatch");
    if (contents.node.version !== process.versions.node) return off("node-version-mismatch");
    const modules = contents.nodeModules.map(({ path }) => path);
    if (
      modules.length > 128 ||
      new Set(modules).size !== modules.length ||
      !modules.includes("node_modules")
    )
      return off("manifest-invalid");

    failure = "node-unavailable";
    const node = NodePath.join(root, contents.node.path);
    const executable = await readPinned(
      childPath(await pin(NodePath.dirname(node)), NodePath.basename(node)),
      (info) =>
        protectedOwner(info, uid) &&
        (info.mode & 0o111n) !== 0n &&
        info.size > 0n &&
        info.size <= nodeLimit,
      hashNode,
    );
    if (executable.status !== "read") return off("node-unsafe");
    if (contents.node.sha256 !== executable.value) return off("node-mismatch");

    failure = "lockfile-unavailable";
    const actual = await hashLockfile(input.cwd, input.startCommit);
    if (actual === undefined) return off("lockfile-unavailable");
    if (actual !== contents.lockfileSha256) return off("lockfile-mismatch");

    failure = "dependency-unavailable";
    // Preparation verifies the tree digests. Rehashing them here would add cost without pinning their contents.
    const nodeModules = [];
    for (const target of modules) {
      const source = NodePath.join(root, target);
      await pin(source);
      nodeModules.push({ source, target });
    }
    for (const [path, directory] of directories)
      if (!(await current(path, directory))) return off("dependency-unsafe");
    if (!stable(index.before, await stat(NodePath.join(root, "manifest.json"))))
      return off("manifest-unsafe");
    if (!stable(executable.before, await stat(node))) return off("node-unsafe");
    return { status: "verified", node, nodeModules, ...sourceFiles() } as const;
  } catch (error) {
    if (failure === "settings-unavailable" && isMissing(error)) return off("settings-missing");
    return off(failure);
  }
}

export const readOpenCodeTestSupport = Effect.fn("OpenCodeTestSupport.read")(function* (
  input: AdmissionInput,
) {
  const uid = yield* HostProcess.UserId;
  if ((yield* HostProcess.Platform) !== "linux" || uid === undefined) {
    yield* Effect.logWarning("OpenCode test support is off.", { reason: "unsupported-host" });
    return off("unsupported-host");
  }
  const home = yield* HostProcess.HomeDirectory;
  const arch = yield* HostProcess.Architecture;
  let sourceReason: string | undefined;
  const result = yield* Effect.tryPromise({
    try: () =>
      verify(input, home, BigInt(uid), arch, (reason) => {
        sourceReason = reason;
      }),
    catch: () => off("dependency-unavailable"),
  }).pipe(Effect.catch(Effect.succeed));
  if (sourceReason !== undefined)
    yield* Effect.logWarning("OpenCode source reads are off.", { reason: sourceReason });
  if (result.status === "off") {
    const log =
      result.reason === "disabled" || result.reason === "settings-missing"
        ? Effect.logDebug
        : Effect.logWarning;
    yield* log("OpenCode test support is off.", { reason: result.reason });
  }
  return result;
});
