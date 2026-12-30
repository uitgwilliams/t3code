// oxlint-disable effecttsgo/node-builtin-import -- Exercise real offline Git and filesystem boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it, vi } from "vite-plus/test";
import { exportOpenCodePrivateFiles } from "./OpenCodePrivateExport.ts";

const refusal = "private-check-failed";
const label = "src/Label.ts";
const labelBytes = Buffer.from("export const label = 'café';\r\n");

function fixture() {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "private-export-"));
  const cwd = NodePath.join(temp.path, "repo");
  const destination = NodePath.join(temp.path, "work");
  NodeFS.mkdirSync(cwd);
  NodeFS.mkdirSync(destination, { mode: 0o700 });
  const gitInput = (input: string | Buffer, ...args: string[]) =>
    NodeChildProcess.execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Example", "-c", "user.email=example@example.invalid", ...args],
      {
        cwd,
        env: {
          HOME: temp.path,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        input,
        encoding: "utf8",
      },
    ).trim();
  const git = (...args: string[]) => gitInput("", ...args);
  const write = (path: string, bytes: string | Buffer) => {
    const file = NodePath.join(cwd, path);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, bytes);
  };
  git("init", "--quiet", "--template=", "--object-format=sha1", "-b", "main");
  write(label, labelBytes);
  const commit = () => {
    git("add", "--all");
    git("commit", "-qm", "Example");
    return git("rev-parse", "HEAD");
  };
  const initial = commit();
  type Input = Parameters<typeof exportOpenCodePrivateFiles>[0];
  const run = (baseCommit: string, changes?: Partial<Input>) =>
    exportOpenCodePrivateFiles({
      cwd,
      destination,
      baseCommit,
      roots: ["src"],
      endings: [".ts", ".tsx"],
      claims: [label],
      ...changes,
    });
  const rejects = async (baseCommit = initial, changes?: Partial<Input>) => {
    await expect(run(baseCommit, changes)).rejects.toStrictEqual(new Error(refusal));
    expect(NodeFS.readdirSync(destination)).toEqual([]);
  };
  return {
    path: temp.path,
    cwd,
    destination,
    git,
    gitInput,
    initial,
    write,
    commit,
    run,
    rejects,
    [Symbol.dispose]: () => temp.remove(),
  };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("private base export", () => {
  it("exports only the allowed base bytes with a manifest and private modes", async () => {
    using f = fixture();
    const nested = "src/ui/View.tsx";
    f.write(nested, "view");
    NodeFS.chmodSync(NodePath.join(f.cwd, nested), 0o755);
    f.write("src/Panel.ts", "");
    f.write("src/Screen.js", "outside endings");
    f.write("srcold/Screen.ts", "outside root");
    f.write("src/spec2.ts", "hard block");
    f.write("src/.hidden/Draft.ts", "hard block");
    f.write("src/node_modules/Package.ts", "hard block");
    const base = f.commit();
    const labelId = f.git("rev-parse", base + ":" + label);
    const viewId = f.git("rev-parse", base + ":" + nested);
    expect(f.git("ls-tree", base, nested)).toMatch(/^100755 blob /);
    f.write(label, "unstaged change");
    f.write(nested, "index and worktree change");
    f.git("add", nested);
    f.write("src/New.ts", "untracked");
    const entries = await f.run(base, { claims: [label, nested] });
    expect(entries).toEqual([
      {
        path: label,
        objectId: labelId,
        sha256: NodeCrypto.createHash("sha256").update(labelBytes).digest("hex"),
        claimed: true,
      },
      {
        path: "src/Panel.ts",
        objectId: f.git("rev-parse", base + ":src/Panel.ts"),
        sha256: NodeCrypto.createHash("sha256").digest("hex"),
        claimed: false,
      },
      {
        path: nested,
        objectId: viewId,
        sha256: NodeCrypto.createHash("sha256").update("view").digest("hex"),
        claimed: true,
      },
    ]);
    expect(NodeFS.readdirSync(f.destination)).toEqual(["src"]);
    expect(NodeFS.readdirSync(NodePath.join(f.destination, "src"))).toEqual([
      "Label.ts",
      "Panel.ts",
      "ui",
    ]);
    expect(NodeFS.readFileSync(NodePath.join(f.destination, label))).toEqual(labelBytes);
    expect(NodeFS.readFileSync(NodePath.join(f.destination, nested), "utf8")).toBe("view");
    expect(NodeFS.statSync(NodePath.join(f.destination, nested)).mode & 0o7777).toBe(0o600);
    expect(NodeFS.statSync(NodePath.join(f.destination, "src/ui")).mode & 0o7777).toBe(0o700);
  });

  it("reads packed objects in a linked checkout", async () => {
    using f = fixture();
    const linked = NodePath.join(f.path, "linked");
    f.git("worktree", "add", "--quiet", "--detach", linked, f.initial);
    f.git("repack", "-ad");
    expect(NodeFS.readdirSync(NodePath.join(f.cwd, ".git/objects")).sort()).toEqual([
      "info",
      "pack",
    ]);
    expect(await f.run(f.initial, { cwd: linked })).toHaveLength(1);
  });

  it("reads only loose objects with no pack directory", async () => {
    using f = fixture();
    NodeFS.rmdirSync(NodePath.join(f.cwd, ".git/objects/pack"));
    expect(await f.run(f.initial)).toHaveLength(1);
  });

  it.each(["commondir", "pack directory", "loose directory", "pack files", "loose file"])(
    "refuses a symlink at the %s",
    async (kind) => {
      using f = fixture();
      const gitDir = NodePath.join(f.cwd, ".git");
      const objects = NodePath.join(gitDir, "objects");
      const moveAndLink = (path: string) => {
        const target = NodePath.join(f.path, NodePath.basename(path));
        NodeFS.renameSync(path, target);
        NodeFS.symlinkSync(target, path);
      };
      if (kind === "commondir") {
        const link = NodePath.join(f.path, "common");
        NodeFS.symlinkSync(gitDir, link);
        NodeFS.writeFileSync(NodePath.join(gitDir, "commondir"), link + "\n");
      } else if (kind === "pack directory" || kind === "pack files") {
        f.git("repack", "-ad");
        const pack = NodePath.join(objects, "pack");
        if (kind === "pack directory") moveAndLink(pack);
        else for (const name of NodeFS.readdirSync(pack)) moveAndLink(NodePath.join(pack, name));
      } else {
        const fanout = NodePath.join(objects, f.initial.slice(0, 2));
        moveAndLink(
          kind === "loose directory" ? fanout : NodePath.join(fanout, f.initial.slice(2)),
        );
      }
      await f.rejects();
    },
  );

  it.each([
    [
      "capitalized words",
      ["src/DOCs.ts", "src/APILOGs.ts", "src/XMLSPEC.ts", "src/DOcs.ts", "src/DOCs/Guide.ts"],
    ],
    [
      "non-ASCII names",
      [
        "src/F\u0130XTURE.ts",
        "src/te\u017Ft.ts",
        "src/\uFB01xture.ts",
        "src/t\u200Best.ts",
        "src/te\u0301st.ts",
        "src/t\u0435st.ts",
        "src/node\u200B_modules/Pkg.ts",
        "src/Caf\u00e9.ts",
        "src/Cafe\u0301.ts",
      ],
    ],
  ] as const)("omits %s and refuses claims on them", async (_kind, paths) => {
    using f = fixture();
    for (const path of paths) f.write(path, "blocked");
    const base = f.commit();
    for (const path of paths) await f.rejects(base, { claims: [path] });
    expect((await f.run(base)).map((entry) => entry.path)).toEqual([label]);
  });

  it("skips a 200,000-file tree outside the roots and enforces the tree budget inside them", async () => {
    using f = fixture();
    const blob = f.git("rev-parse", f.initial + ":" + label);
    const record = "100644 blob " + blob + "\t" + "a".repeat(60);
    const unrelated = f.gitInput(
      Array.from({ length: 200_000 }, (_, index) => record + index + ".txt\n").join(""),
      "mktree",
    );
    const src = f.git("rev-parse", f.initial + ":src");
    const root = f.gitInput(
      "040000 tree " + src + "\tsrc\n040000 tree " + unrelated + "\tunrelated\n",
      "mktree",
    );
    const base = f.git("commit-tree", root, "-m", "Example");
    await f.rejects(base, { roots: ["src", "unrelated"] });
    expect((await f.run(base)).map((entry) => entry.path)).toEqual([label]);
  });

  it.each(["inside", "outside"])("omits non-UTF-8 names %s the allowed root", async (scope) => {
    using f = fixture();
    const blob = f.git("rev-parse", f.initial + ":" + label);
    const record = "100644 blob " + blob + "\t";
    const child = f.gitInput(
      Buffer.concat([
        Buffer.from(`${record}Label.ts\0${record}`),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(".ts\0"),
      ]),
      "mktree",
      "-z",
    );
    const src = scope === "inside" ? child : f.git("rev-parse", f.initial + ":src");
    const root = f.gitInput(
      "040000 tree " + src + "\tsrc\n040000 tree " + child + "\tother\n",
      "mktree",
    );
    expect(
      (await f.run(f.git("commit-tree", root, "-m", "Example"))).map((entry) => entry.path),
    ).toEqual([label]);
  });

  it("walks ancestors of a nested root and selects only files below it", async () => {
    using f = fixture();
    const path = "src/ui/View.ts";
    f.write(path, "view");
    expect(
      (await f.run(f.commit(), { roots: ["src/ui"], claims: [path] })).map((entry) => entry.path),
    ).toEqual([path]);
  });

  it.each([
    ["symlink", "src/Link.ts"],
    ["submodule", "src/Module.ts"],
  ] as const)("omits an unclaimed %s and refuses claims at and below it", async (kind, path) => {
    using f = fixture();
    if (kind === "symlink") {
      NodeFS.symlinkSync("Label.ts", NodePath.join(f.cwd, path));
      f.git("add", path);
    } else {
      f.git("update-index", "--add", "--cacheinfo", "160000," + f.initial + "," + path);
    }
    const base = f.git("commit-tree", f.git("write-tree"), "-m", "Example");
    await f.rejects(base, { claims: [path] });
    await f.rejects(base, { claims: [path + "/Inside.ts"] });
    expect((await f.run(base)).map((entry) => entry.path)).toEqual([label]);
  });

  it.each([
    [
      "LFS pointer",
      "version https://git-lfs.github.com/spec/v1\n" +
        "oid sha256:" +
        "a".repeat(64) +
        "\nsize 7\n",
    ],
    ["invalid UTF-8", Buffer.from([0xc0, 0xaf])],
    ["NUL byte", "text\0text"],
  ] as const)("refuses even an unclaimed %s", async (_kind, content) => {
    using f = fixture();
    f.write("src/Aside.ts", content);
    await f.rejects(f.commit());
  });

  it.each([
    ["case", "src/Title.ts", "src/title.ts"],
    ["parent directory case", "src/Panel/Left.ts", "src/panel/Right.ts"],
    ["file and directory", "src/box.ts", "src/BOX.ts/Inside.ts"],
  ] as const)("refuses a %s collision", async (_kind, first, second) => {
    using f = fixture();
    f.write(first, "first");
    f.write(second, "second");
    await f.rejects(f.commit());
  });

  it("refuses a raw tree with an exact file and folder name in common", async () => {
    using f = fixture();
    const objectId = f.git("rev-parse", f.initial + ":" + label);
    const child = f.gitInput("100644 blob " + objectId + "\tLabel.ts\n", "mktree");
    const tree = f.gitInput(
      Buffer.concat([
        Buffer.from("100644 Label.ts\0"),
        Buffer.from(objectId, "hex"),
        Buffer.from("40000 Label.ts\0"),
        Buffer.from(child, "hex"),
      ]),
      "hash-object",
      "-w",
      "-t",
      "tree",
      "--stdin",
      "--literally",
    );
    const root = f.gitInput("040000 tree " + tree + "\tsrc\n", "mktree");
    NodeFS.utimesSync(f.destination, 1, 1);
    const before = NodeFS.statSync(f.destination, { bigint: true }).mtimeNs;
    await f.rejects(f.git("commit-tree", root, "-m", "Example"));
    expect(NodeFS.statSync(f.destination, { bigint: true }).mtimeNs).toBe(before);
  });

  it("refuses missing or disallowed claims and a non-commit base", async () => {
    using f = fixture();
    f.write("src/Keyboard.ts", "blocked");
    f.write("src/Panel.js", "wrong ending");
    f.write("srcold/Panel.ts", "wrong root");
    const base = f.commit();
    for (const path of ["src/Missing.ts", "src/Keyboard.ts", "src/Panel.js", "srcold/Panel.ts"]) {
      await f.rejects(base, { claims: [label, path] });
    }
    await f.rejects(f.git("rev-parse", base + ":" + label));
    await f.rejects(base + "\n");
    await f.rejects(base.slice(0, 39));
    await f.rejects("a".repeat(40));
  });

  it("accepts 1 and 20 distinct claims and refuses 0, 21 and duplicates", async () => {
    using f = fixture();
    const claims = Array.from({ length: 21 }, (_, index) => "src/Panel" + index + ".ts");
    for (const path of claims) f.write(path, "panel");
    const base = f.commit();
    await f.rejects(base, { claims: [] });
    await f.rejects(base, { claims });
    await f.rejects(base, { claims: [label, label] });
    expect(
      (await f.run(base, { claims: claims.slice(1) })).filter((entry) => entry.claimed),
    ).toHaveLength(20);
  });

  it("accepts 512 files and refuses 513", async () => {
    using f = fixture();
    for (let index = 1; index < 512; index++) f.write("src/Panel" + index + ".ts", "panel");
    const atLimit = f.commit();
    f.write("src/Extra.ts", "extra");
    await f.rejects(f.commit());
    expect(await f.run(atLimit)).toHaveLength(512);
  });

  it("accepts 256 KiB in a file and refuses one byte over", async () => {
    using f = fixture();
    f.write(label, "a".repeat(256 * 1024));
    const atLimit = f.commit();
    f.write(label, "a".repeat(256 * 1024 + 1));
    await f.rejects(f.commit());
    expect(await f.run(atLimit)).toHaveLength(1);
    expect(NodeFS.statSync(NodePath.join(f.destination, label)).size).toBe(256 * 1024);
  });

  it("refuses a blob over the Git output budget", async () => {
    using f = fixture();
    f.write(label, Buffer.alloc(15 * 1024 * 1024, 0x61));
    await f.rejects(f.commit());
  });

  it("accepts 8 MiB of exported content and counts repeated blobs toward the cap", async () => {
    using f = fixture();
    const bytes = "a".repeat(256 * 1024);
    f.write(label, bytes);
    for (let index = 1; index < 32; index++) f.write("src/Panel" + index + ".ts", bytes);
    const atLimit = f.commit();
    f.write("src/Extra.ts", "a");
    await f.rejects(f.commit());
    expect(await f.run(atLimit)).toHaveLength(32);
  });

  it("accepts a 512-byte path and refuses a 513-byte path", async () => {
    using f = fixture();
    const stem = "src/" + "a".repeat(240) + "/" + "a".repeat(240) + "/";
    const path = stem + "b".repeat(23) + ".ts";
    expect(Buffer.byteLength(path)).toBe(512);
    f.write(path, "panel");
    const atLimit = f.commit();
    f.write(stem + "b".repeat(24) + ".ts", "panel");
    await f.rejects(f.commit());
    expect(await f.run(atLimit, { claims: [path] })).toHaveLength(2);
  });

  it("ignores replace refs, smudge filters, repository config and ambient Git config", async () => {
    using f = fixture();
    f.write(".gitattributes", "*.ts filter=example\n");
    const base = f.commit();
    const original = f.git("rev-parse", base + ":" + label);
    const other = f.gitInput("xyz", "hash-object", "-w", "--stdin");
    f.git("replace", original, other);
    expect(f.git("cat-file", "blob", original)).toBe("xyz");
    f.git("config", "filter.example.smudge", "printf filtered");
    f.git("config", "filter.example.required", "true");
    f.git("config", "core.fsmonitor", "false");
    expect(f.git("cat-file", "--filters", "--path=" + label, original)).toBe("filtered");
    NodeFS.appendFileSync(NodePath.join(f.cwd, ".git/config"), "\n[bad config\n");
    try {
      vi.stubEnv("GIT_CONFIG_PARAMETERS", "invalid");
      const [entry] = await f.run(base);
      expect(entry?.objectId).toBe(original);
      expect(NodeFS.readFileSync(NodePath.join(f.destination, label))).toEqual(labelBytes);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a repository configured to read alternate objects", async () => {
    using f = fixture();
    using other = fixture();
    f.write(".git/objects/info/alternates", NodePath.join(other.cwd, ".git/objects") + "\n");
    await f.rejects();
  });

  it.each(["blob", "tree", "commit"] as const)(
    "refuses a %s with substituted loose object bytes",
    async (kind) => {
      using f = fixture();
      let original = f.initial;
      let replacement: string;
      if (kind === "blob") {
        original = f.git("rev-parse", f.initial + ":" + label);
        replacement = f.gitInput("other", "hash-object", "-w", "--stdin");
      } else {
        if (kind === "tree") original = f.git("rev-parse", f.initial + "^{tree}");
        f.write(label, "other");
        const next = f.commit();
        replacement = kind === "tree" ? f.git("rev-parse", next + "^{tree}") : next;
      }
      const loose = (id: string) =>
        NodePath.join(f.cwd, ".git/objects", id.slice(0, 2), id.slice(2));
      NodeFS.chmodSync(loose(original), 0o600);
      NodeFS.copyFileSync(loose(replacement), loose(original));
      await f.rejects();
    },
  );

  it("refuses nonempty, symlink, missing and wrong-mode destinations", async () => {
    using f = fixture();
    const link = NodePath.join(f.path, "link");
    await f.rejects(f.initial, { destination: NodePath.relative(process.cwd(), f.destination) });
    NodeFS.symlinkSync(f.destination, link);
    await f.rejects(f.initial, { destination: link + "/" });
    await f.rejects(f.initial, { destination: NodePath.join(f.path, "missing") });
    NodeFS.chmodSync(f.destination, 0o750);
    await f.rejects();
    NodeFS.chmodSync(f.destination, 0o700);
    const original = NodePath.join(f.destination, "existing");
    NodeFS.writeFileSync(original, "original");
    await expect(f.run(f.initial)).rejects.toStrictEqual(new Error(refusal));
    expect(NodeFS.readFileSync(original, "utf8")).toBe("original");
    expect(NodeFS.readdirSync(f.destination)).toEqual(["existing"]);
  });

  it("cleans up a partial export and hides filesystem errors", async () => {
    using f = fixture();
    const unwriteable = "src/" + "z".repeat(256) + ".ts";
    const objectId = f.git("rev-parse", f.initial + ":" + label);
    f.git("update-index", "--add", "--cacheinfo", "100644," + objectId + "," + unwriteable);
    const tree = f.git("write-tree");
    const base = f.git("commit-tree", tree, "-m", "Example");
    await expect(f.run(base)).rejects.toMatchObject({ message: refusal, stack: undefined });
    expect(NodeFS.readdirSync(f.destination)).toEqual([]);
  });

  it("refuses a destination owned by another user", async () => {
    using f = fixture();
    const uid = process.getuid!();
    using _uid = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    await f.rejects();
  });

  it("allows only one export into a destination shared by overlapping calls", async () => {
    using f = fixture();
    f.write("lib/Panel.ts", "panel");
    const base = f.commit();
    const results = await Promise.allSettled([
      f.run(base),
      f.run(base, { roots: ["lib"], claims: ["lib/Panel.ts"] }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(NodeFS.readdirSync(f.destination)).toHaveLength(1);
  });
});
