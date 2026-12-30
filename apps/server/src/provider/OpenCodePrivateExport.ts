// oxlint-disable effecttsgo/node-builtin-import -- Git plumbing uses raw bytes and writes anchored to open directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isAllowedPrivatePath, passesPrivateNameBlock } from "./OpenCodePrivatePaths.ts";

const MAX_FILES = 512;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_PATH_BYTES = 512;
const MAX_TREE_BYTES = 16 * 1024 * 1024;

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
    !(await NodeFSP.lstat(common)).isDirectory() ||
    !(await NodeFSP.lstat(objects)).isDirectory() ||
    (await exists(NodePath.join(objects, "info", "alternates")))
  )
    throw refuse();
  return objects;
}

async function checkObjectFolder(path: string) {
  if (!(await NodeFSP.lstat(path)).isDirectory()) throw refuse();
  const entries = await NodeFSP.readdir(path, { withFileTypes: true });
  if (entries.some((entry) => entry.isSymbolicLink())) throw refuse();
}

function readBatch(
  batch: Buffer,
  ids: ReadonlyArray<string>,
  kind: "blob" | "commit" | "tree",
  maxTotalBytes: number,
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
    if (
      (kind !== "tree" && length > MAX_FILE_BYTES) ||
      totalBytes > maxTotalBytes ||
      batch[next] !== 0x0a
    )
      throw refuse();
    const bytes = batch.subarray(end + 1, next);
    if (objectHash(kind, bytes) !== id) throw refuse();
    objects.set(id, bytes);
    offset = next + 1;
  }
  if (offset !== batch.length) throw refuse();
  return { objects, totalBytes };
}

function* treeEntries(tree: Buffer) {
  const names = new Set<string>();
  let offset = 0;
  while (offset < tree.length) {
    const space = tree.indexOf(0x20, offset);
    if (space < 0 || space - offset > 6) throw refuse();
    const mode = tree.toString("latin1", offset, space);
    if (!/^(100644|100755|120000|40000|160000)$/.test(mode)) throw refuse();
    const end = tree.indexOf(0, space + 1);
    if (end < 0 || end + 21 > tree.length) throw refuse();
    const name = tree.toString("latin1", space + 1, end);
    if (!name || name.includes("/") || names.has(name)) throw refuse();
    names.add(name);
    offset = end + 21;
    yield { mode, name, id: tree.toString("hex", end + 1, offset) };
  }
}

async function selectExport(
  rootId: string,
  input: ExportInput,
  readTrees: (
    ids: ReadonlyArray<string>,
    maxBytes: number,
  ) => Promise<ReturnType<typeof readBatch>>,
) {
  const selected = new Map<string, string>();
  const spellings = new Map<string, string>();
  let level = [{ path: "", id: rootId }];
  let remainingBytes = MAX_TREE_BYTES;

  while (level.length > 0) {
    const { objects, totalBytes } = await readTrees(
      level.map(({ id }) => id),
      remainingBytes,
    );
    remainingBytes -= totalBytes;
    const next: typeof level = [];
    for (const parent of level) {
      for (const { mode, name, id } of treeEntries(objects.get(parent.id)!)) {
        const path = parent.path ? parent.path + "/" + name : name;
        if (mode === "40000") {
          if (
            input.roots.some(
              (root) =>
                root.length > 0 &&
                (path === root || root.startsWith(path + "/") || path.startsWith(root + "/")),
            ) &&
            passesPrivateNameBlock(path)
          ) {
            if (path.length > MAX_PATH_BYTES) throw refuse();
            next.push({ path, id });
          }
        } else if (
          (mode === "100644" || mode === "100755") &&
          isAllowedPrivatePath(path, input.roots, input.endings)
        ) {
          if (path.length > MAX_PATH_BYTES || selected.size === MAX_FILES) throw refuse();
          let prefix = "";
          for (const part of path.split("/")) {
            prefix = prefix ? prefix + "/" + part : part;
            const key = prefix.toLowerCase();
            const prior = spellings.get(key);
            if (prior !== undefined && prior !== prefix) throw refuse();
            spellings.set(key, prefix);
          }
          selected.set(path, id);
        }
      }
    }
    level = next;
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
  const deadline = performance.now() + 5_000;
  const signal = AbortSignal.timeout(5_000);
  const run = async (args: ReadonlyArray<string>, maxBuffer: number, stdin = "") => {
    if (performance.now() >= deadline) throw refuse();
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
        maxBuffer,
      },
    );
    pending.child.stdin?.on("error", () => undefined).end(stdin);
    return (await pending).stdout;
  };

  const readObjects = async (
    ids: ReadonlyArray<string>,
    kind: "blob" | "commit" | "tree",
    maxBytes: number,
  ) => {
    const batch = await run(
      ["cat-file", "--batch"],
      maxBytes + 66 * ids.length,
      ids.join("\n") + "\n",
    );
    const result = readBatch(batch, ids, kind, maxBytes);
    if (performance.now() >= deadline) throw refuse();
    return result;
  };

  await run(["init", "--bare", "--quiet", "--template=", "--object-format=sha1"], 4096);
  // A same-user process can swap folders after inspection, so verify object IDs against the bytes read.
  const localObjects = NodePath.join(git.path, "objects");
  for (const name of await NodeFSP.readdir(objects)) {
    if (name !== "pack" && !/^[a-f0-9]{2}$/.test(name)) continue;
    const path = NodePath.join(objects, name);
    const local = NodePath.join(localObjects, name);
    await checkObjectFolder(path);
    if (name === "pack") await NodeFSP.rmdir(local);
    await NodeFSP.symlink(path, local, "dir");
  }

  const { objects: commits } = await readObjects([input.baseCommit], "commit", MAX_FILE_BYTES);
  const commit = commits.get(input.baseCommit);
  const treeHeader = commit?.toString("latin1", 0, 46);
  if (
    !treeHeader?.startsWith("tree ") ||
    treeHeader[45] !== "\n" ||
    !oid.test(treeHeader.slice(5, 45))
  )
    throw refuse();
  const rootId = treeHeader.slice(5, 45);
  const selected = await selectExport(rootId, input, (ids, maxBytes) =>
    readObjects(ids, "tree", maxBytes),
  );
  const { objects: blobs } = await readObjects([...selected.values()], "blob", MAX_TOTAL_BYTES);

  return [...selected]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, objectId]) => {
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
      !NodePath.isAbsolute(input.destination) ||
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
