// oxlint-disable-next-line effecttsgo/node-builtin-import -- Shared with the standalone launcher, which has no Effect runtime.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Shared with the standalone launcher, which has no Effect runtime.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Shared with the standalone launcher, which has no Effect runtime.
import * as NodePath from "node:path";

export const databaseGenerationLockPath = (resolvedPath: string) =>
  NodePath.join(NodePath.dirname(resolvedPath), "database-generation-owner.sqlite");

const generationPath = (resolvedPath: string) => `${resolvedPath}.generation`;

export function readDatabaseGeneration(resolvedPath: string) {
  return NodeFSP.readFile(generationPath(resolvedPath), "utf8").catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });
}

// Publish before swapping so interrupted maintenance still fences earlier update backups.
export async function advanceDatabaseGeneration(resolvedPath: string) {
  const path = generationPath(resolvedPath);
  const next = NodeCrypto.randomUUID();
  const staged = `${path}.${next}`;
  try {
    const file = await NodeFSP.open(staged, "wx", 0o600);
    try {
      await file.writeFile(next);
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.rename(staged, path);
    const parent = await NodeFSP.open(NodePath.dirname(path), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await NodeFSP.rm(staged, { force: true });
  }
}

// This lock lives beside the resolved database and survives replacement of its main inode.
export async function tryAcquireSqliteLock(lockPath: string, busyTimeoutMs = 0) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(lockPath, { timeout: busyTimeoutMs });
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (cause) {
    db.close();
    if (
      cause instanceof Error &&
      "errcode" in cause &&
      typeof cause.errcode === "number" &&
      (cause.errcode & 0xff) === 5
    ) {
      return undefined;
    }
    throw cause;
  }
}
