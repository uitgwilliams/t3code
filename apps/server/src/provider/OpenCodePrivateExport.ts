// oxlint-disable effecttsgo/node-builtin-import -- Git plumbing uses raw bytes and writes anchored to open directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isAllowedPrivatePath } from "./OpenCodePrivatePaths.ts";

const MAX_FILES = 512;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_PATH_BYTES = 512;
const MAX_GIT_OUTPUT = 16 * 1024 * 1024;

const oid = /^[a-f0-9]{40}(?![\s\S])/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_WRONLY, O_CREAT, O_EXCL, O_NONBLOCK } =
  NodeFS.constants;
const directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const newFileFlags = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;
const refuse = () => new Error("private-check-failed");
const activeDestinations = new Set<string>();

type ExportInput = {
  readonly cwd: string;
  readonly baseCommit: string;
  readonly roots: ReadonlyArray<string>;
  readonly endings: ReadonlyArray<string>;
  readonly claims: ReadonlyArray<string>;
  readonly destination: string;
};

type ExportEntry = {
  readonly path: string;
  readonly objectId: string;
  readonly sha256: string;
  readonly claimed: boolean;
};

function fdChild(dir: NodeFSP.FileHandle, name: string) {
  return "/proc/self/fd/" + dir.fd + "/" + name;
}

function objectHash(kind: string, bytes: Uint8Array) {
  return NodeCrypto.createHash("sha1")
    .update(kind + " " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

async function exists(path: string) {
  try {
    await NodeFSP.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function readGitMarker(path: string) {
  await using marker = await NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  if (!(await marker.stat()).isFile()) throw refuse();
  const bytes = Buffer.alloc(4097);
  let length = 0;
  while (length < bytes.length) {
    const { bytesRead } = await marker.read(bytes, length, bytes.length - length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  if (length === bytes.length) throw refuse();
  const text = utf8.decode(bytes.subarray(0, length)).replace(/\r?\n$/, "");
  if (!text || /[\p{Cc}]/u.test(text)) throw refuse();
  return text;
}

async function objectDirectory(cwd: string) {
  let gitDir = NodePath.resolve(cwd, ".git");
  if (!(await NodeFSP.lstat(gitDir)).isDirectory()) {
    const marker = await readGitMarker(gitDir);
    if (!marker.startsWith("gitdir: ") || marker.length === 8) throw refuse();
    gitDir = NodePath.resolve(cwd, marker.slice(8));
  }
  if (!(await NodeFSP.lstat(gitDir)).isDirectory()) throw refuse();
  const commonMarker = NodePath.join(gitDir, "commondir");
  const common = (await exists(commonMarker))
    ? NodePath.resolve(gitDir, await readGitMarker(commonMarker))
    : gitDir;
  const objects = NodePath.join(common, "objects");
  if (
    !(await NodeFSP.lstat(objects)).isDirectory() ||
    (await exists(NodePath.join(objects, "info", "alternates")))
  )
    throw refuse();
  return objects;
}

function readBatch(
  batch: Buffer,
  ids: ReadonlyArray<string>,
  kind: "blob" | "commit",
  maxBytes: number,
) {
  let offset = 0;
  let totalBytes = 0;
  const objects = new Map<string, Buffer>();
  for (const id of ids) {
    const end = batch.indexOf(0x0a, offset);
    if (end < 0 || end - offset > 64) throw refuse();
    const [actual, type, size, extra] = batch.toString("latin1", offset, end).split(" ");
    if (
      actual !== id ||
      type !== kind ||
      !size ||
      !/^(?:0|[1-9][0-9]*)$/.test(size) ||
      extra !== undefined
    )
      throw refuse();
    const length = Number(size);
    const next = end + 1 + length;
    totalBytes += length;
    if (length > maxBytes || totalBytes > MAX_TOTAL_BYTES || batch[next] !== 0x0a) throw refuse();
    const bytes = batch.subarray(end + 1, next);
    if (objectHash(kind, bytes) !== id) throw refuse();
    objects.set(id, bytes);
    offset = next + 1;
  }
  if (offset !== batch.length) throw refuse();
  return objects;
}

function selectExport(tree: Buffer, rootId: string, input: ExportInput) {
  const trees = new Map<string, { id: string; records: Buffer[] }>([
    ["", { id: rootId, records: [] }],
  ]);
  const allPaths = new Set<string>();
  const selected = new Map<string, string>();
  const spellings = new Map<string, { path: string; directory: boolean }>();
  let offset = 0;

  // Verify the commit's tree by reconstructing its raw records in Git's order.
  while (offset < tree.length) {
    const end = tree.indexOf(0, offset);
    const tab = tree.indexOf(0x09, offset);
    if (end < 0 || tab < 0 || tab > end || tab - offset > 64) throw refuse();
    const header = /^(100644|100755|120000|040000|160000) (blob|tree|commit) ([a-f0-9]{40})$/.exec(
      tree.toString("latin1", offset, tab),
    );
    if (!header) throw refuse();
    const mode = header[1]!;
    const kind = header[2]!;
    const id = header[3]!;
    const directory = mode === "040000";
    if (kind !== (directory ? "tree" : mode === "160000" ? "commit" : "blob")) throw refuse();
    const path = utf8.decode(tree.subarray(tab + 1, end));
    offset = end + 1;
    const slash = path.lastIndexOf("/");
    const parent = trees.get(slash < 0 ? "" : path.slice(0, slash));
    const name = path.slice(slash + 1);
    if (!parent || !name || allPaths.has(path)) throw refuse();
    allPaths.add(path);
    parent.records.push(
      Buffer.concat([
        Buffer.from((directory ? "40000" : mode) + " " + name + "\0"),
        Buffer.from(id, "hex"),
      ]),
    );
    if (directory) trees.set(path, { id, records: [] });

    if (
      (mode !== "100644" && mode !== "100755") ||
      !isAllowedPrivatePath(path, input.roots, input.endings)
    )
      continue;
    if (Buffer.byteLength(path) > MAX_PATH_BYTES || selected.size === MAX_FILES) throw refuse();
    let prefix = "";
    const parts = path.split("/");
    for (const [index, part] of parts.entries()) {
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
      const isDirectory = index < parts.length - 1;
      const prior = spellings.get(key);
      if (prior && (prior.path !== prefix || prior.directory !== isDirectory)) throw refuse();
      spellings.set(key, { path: prefix, directory: isDirectory });
    }
    selected.set(path, id);
  }

  for (const { id, records } of trees.values()) {
    if (objectHash("tree", Buffer.concat(records)) !== id) throw refuse();
  }
  if (!input.claims.every((path) => selected.has(path))) throw refuse();
  return selected;
}

async function readBase(input: ExportInput) {
  const objects = await objectDirectory(input.cwd);
  await using git = await NodeFSP.mkdtempDisposable(NodePath.join(NodeOS.tmpdir(), "t3-export-"));
  const env = {
    HOME: git.path,
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_DIR: git.path,
  };
  const signal = AbortSignal.timeout(5_000);
  const run = async (args: ReadonlyArray<string>, stdin = "") => {
    const pending = exec(
      "/usr/bin/git",
      [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.commitGraph=false",
        "-c",
        "protocol.allow=never",
        ...args,
      ],
      {
        cwd: git.path,
        env,
        encoding: "buffer",
        signal,
        killSignal: "SIGKILL",
        maxBuffer: MAX_GIT_OUTPUT,
      },
    );
    pending.child.stdin?.on("error", () => undefined).end(stdin);
    return (await pending).stdout;
  };

  await run(["init", "--bare", "--quiet", "--template=", "--object-format=sha1"]);
  // Expose only object storage. The temporary repository owns objects/info.
  const localObjects = NodePath.join(git.path, "objects");
  await NodeFSP.rmdir(NodePath.join(localObjects, "pack"));
  for (const name of [
    "pack",
    ...(await NodeFSP.readdir(objects)).filter((name) => /^[a-f0-9]{2}$/.test(name)),
  ]) {
    await NodeFSP.symlink(NodePath.join(objects, name), NodePath.join(localObjects, name), "dir");
  }

  const commitBatch = await run(["cat-file", "--batch"], input.baseCommit + "\n");
  const commit = readBatch(commitBatch, [input.baseCommit], "commit", MAX_FILE_BYTES).get(
    input.baseCommit,
  );
  const treeHeader = commit?.toString("latin1", 0, 46);
  if (
    !treeHeader?.startsWith("tree ") ||
    treeHeader[45] !== "\n" ||
    !oid.test(treeHeader.slice(5, 45))
  )
    throw refuse();
  const rootId = treeHeader.slice(5, 45);
  const tree = await run(["ls-tree", "-rtz", rootId]);
  const selected = selectExport(tree, rootId, input);
  const ids = [...selected.values()];
  const batch = await run(["cat-file", "--batch"], ids.join("\n") + "\n");
  const blobs = readBatch(batch, ids, "blob", MAX_FILE_BYTES);

  return [...selected].map(([path, objectId]) => {
    const bytes = blobs.get(objectId)!;
    const text = utf8.decode(bytes);
    if (
      bytes.includes(0) ||
      /^\uFEFF?version https:\/\/(?:git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1(?:\r?\n|$)/.test(
        text,
      )
    )
      throw refuse();
    const entry: ExportEntry = {
      path,
      objectId,
      sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      claimed: input.claims.includes(path),
    };
    return { entry, bytes };
  });
}

async function writeExport(destination: string, files: Awaited<ReturnType<typeof readBase>>) {
  await using root = await NodeFSP.open(NodePath.resolve(destination), directoryFlags);
  const stat = await root.stat({ bigint: true });
  const identity = stat.dev + ":" + stat.ino;
  if (
    Number(stat.uid) !== process.getuid?.() ||
    (stat.mode & 0o7777n) !== 0o700n ||
    activeDestinations.has(identity)
  )
    throw refuse();

  const created: Array<{ path: string; directory: boolean }> = [];
  const directories = new Set<string>();

  async function write(
    parent: NodeFSP.FileHandle,
    parts: ReadonlyArray<string>,
    depth: number,
    bytes: Buffer,
  ): Promise<void> {
    const path = fdChild(parent, parts[depth]!);
    if (depth === parts.length - 1) {
      await using file = await NodeFSP.open(path, newFileFlags, 0o600);
      if (depth === 0) created.push({ path, directory: false });
      await file.chmod(0o600);
      await file.writeFile(bytes);
      return;
    }

    const key = parts.slice(0, depth + 1).join("/");
    if (!directories.has(key)) {
      await NodeFSP.mkdir(path, { mode: 0o700 });
      if (depth === 0) created.push({ path, directory: true });
      directories.add(key);
    }
    await using dir = await NodeFSP.open(path, directoryFlags);
    await dir.chmod(0o700);
    await write(dir, parts, depth + 1, bytes);
  }

  activeDestinations.add(identity);
  try {
    if ((await NodeFSP.readdir(fdChild(root, "."))).length !== 0) throw refuse();
    for (const { entry, bytes } of files) await write(root, entry.path.split("/"), 0, bytes);
  } catch (error) {
    await Promise.allSettled(
      created.map(({ path, directory }) => NodeFSP.rm(path, { recursive: directory, force: true })),
    );
    throw error;
  } finally {
    activeDestinations.delete(identity);
  }
}

export async function exportOpenCodePrivateFiles(
  input: ExportInput,
): Promise<ReadonlyArray<ExportEntry>> {
  try {
    if (
      !oid.test(input.baseCommit) ||
      input.claims.length < 1 ||
      input.claims.length > 20 ||
      new Set(input.claims).size !== input.claims.length
    )
      throw refuse();
    const files = await readBase(input);
    await writeExport(input.destination, files);
    return files.map(({ entry }) => entry);
  } catch {
    throw Object.assign(refuse(), { stack: undefined });
  }
}
