// oxlint-disable effecttsgo/node-builtin-import -- Create offline Git histories and inspect byte buffers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";
import { readPublicSource } from "./OpenCodeSourceRead.ts";

const repo = "example/project";
const url = `https://github.com/${repo}.git`;
const raw = Buffer.from([0xff, 0x0a, 0x00, 0x0d]);

function fixture() {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "source-fixture-"));
  const home = temp.path;
  const cwd = NodePath.join(home, "repo");
  NodeFS.mkdirSync(cwd);
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd, env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" },
    ).trim();
  const write = (path: string, bytes: Uint8Array = raw) =>
    NodeFS.writeFileSync(NodePath.join(cwd, path), bytes);
  git("init", "-q", "-b", "main");
  NodeFS.mkdirSync(NodePath.join(cwd, ".hidden"));
  for (const path of [
    "auth.ts",
    "auth.tsx",
    "auth.js",
    "auth.mjs",
    "auth.cjs",
    "auth.json",
    ".auth.ts",
    ".hidden/auth.ts",
    "auth.env.ts",
    "auth.pem.ts",
    "auth.key.ts",
    "auth.crt",
  ])
    write(path);
  write("auth.ts\n", Buffer.from("different path"));
  NodeFS.symlinkSync("auth.ts", NodePath.join(cwd, "auth-link.ts"));
  git("add", ".");
  git("commit", "-qm", "Fixture");
  const startCommit = git("rev-parse", "HEAD");
  git("remote", "add", "origin", url);
  git("update-ref", "refs/remotes/origin/main", startCommit);
  const read = (overrides: Partial<Parameters<typeof readPublicSource>[0]> = {}) =>
    readPublicSource({ cwd, startCommit, repo, candidate: () => true, home, ...overrides });
  return { cwd, home, git, write, read, startCommit, [Symbol.dispose]: () => temp.remove() };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "source reads from a verified origin",
  () => {
    it("returns literal blob bytes for tracked regular source names only", async () => {
      using f = fixture();
      f.git("rm", "--cached", "auth.js");
      f.write("untracked-auth.ts");
      const result = await f.read({ candidate: (path) => path !== "auth.cjs" });
      expect([...result.keys()]).toEqual(["auth.mjs", "auth.ts", "auth.tsx"]);
      expect([...result.values()]).toEqual([raw, raw, raw]);
    });

    it("honors origin rewrites from included repository config", async () => {
      using f = fixture();
      NodeFS.writeFileSync(
        NodePath.join(f.home, "rewrites"),
        `
      [url "https://github.com/example/private.git"]
        insteadOf = ${url}
    `,
      );
      // Git resolves a relative include from the containing config's directory.
      f.git("config", "include.path", "../../rewrites");
      await expect(f.read()).rejects.toThrow("Source origin is unverified.");
    });

    it.each([
      [
        "foreign origin",
        (f) => f.git("remote", "set-url", "origin", "https://github.com/example/private.git"),
      ],
      ["multiple URLs", (f) => f.git("remote", "set-url", "--add", "origin", url)],
      [
        "other fetch mapping",
        (f) => f.git("config", "remote.origin.fetch", "refs/heads/*:refs/remotes/origin/*"),
      ],
      ["missing ref", (f) => f.git("update-ref", "-d", "refs/remotes/origin/main")],
    ] satisfies ReadonlyArray<readonly [string, (f: ReturnType<typeof fixture>) => unknown]>)(
      "refuses %s",
      async (_label, change) => {
        using f = fixture();
        change(f);
        await expect(f.read()).rejects.toThrow();
      },
    );

    it("ignores an index change, filter, replace ref and graft in ancestry and object reads", async () => {
      using f = fixture();
      const changed = Buffer.from("worktree and index");
      f.write("auth.ts", changed);
      f.git("add", "auth.ts");
      f.write(".gitattributes", Buffer.from("auth.ts filter=fixture\n"));
      f.git("config", "filter.fixture.smudge", "false");
      const alternateBlob = f.git("rev-parse", ":auth.ts");
      f.git("replace", f.git("rev-parse", "HEAD:auth.ts"), alternateBlob);
      expect((await f.read()).get("auth.ts")).toEqual(raw);
      f.git("commit", "-qm", "Private follow-up");
      const followup = f.git("rev-parse", "HEAD");
      NodeFS.writeFileSync(
        NodePath.join(f.cwd, ".git/info/grafts"),
        `${f.startCommit} ${followup}\n`,
      );
      await expect(f.read({ startCommit: followup })).rejects.toThrow("merge-base");
    });

    it("refuses a missing blob object", async () => {
      using f = fixture();
      const blob = f.git("rev-parse", "HEAD:auth.ts");
      NodeFS.unlinkSync(NodePath.join(f.cwd, ".git/objects", blob.slice(0, 2), blob.slice(2)));
      await expect(f.read()).rejects.toThrow("Incomplete source blob.");
    });

    it("checks a shallow clone's known tip and fails closed on missing history", async () => {
      using f = fixture();
      f.write("auth.ts", Buffer.from("new tip"));
      f.git("add", "auth.ts");
      f.git("commit", "-qm", "New tip");
      const cwd = NodePath.join(f.home, "shallow");
      f.git("clone", "-q", "--depth=1", `file://${f.cwd}`, cwd);
      f.git("-C", cwd, "remote", "set-url", "origin", url);
      expect(
        (await f.read({ cwd, startCommit: f.git("rev-parse", "HEAD") })).get("auth.ts"),
      ).toEqual(Buffer.from("new tip"));
      await expect(f.read({ cwd })).rejects.toThrow("merge-base");
    });

    it("refuses a real checkout backed by alternate objects", async () => {
      using f = fixture();
      const cwd = NodePath.join(f.home, "alternates");
      f.git("clone", "-q", "--shared", f.cwd, cwd);
      f.git("-C", cwd, "remote", "set-url", "origin", url);
      await expect(f.read({ cwd })).rejects.toThrow("alternate objects");
    });

    it("rejects a batch exceeding the source byte limit", async () => {
      using f = fixture();
      f.write("auth.ts", Buffer.alloc(16 * 1024 * 1024, 0x61));
      f.git("add", "auth.ts");
      f.git("commit", "-qm", "Large public blob");
      const startCommit = f.git("rev-parse", "HEAD");
      f.git("update-ref", "refs/remotes/origin/main", startCommit);
      await expect(f.read({ startCommit })).rejects.toThrow("output limit exceeded");
    });
  },
);
