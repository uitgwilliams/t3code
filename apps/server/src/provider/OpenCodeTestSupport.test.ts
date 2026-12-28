// oxlint-disable effecttsgo/node-builtin-import -- Exercise Git, file metadata, and file replacement on Linux.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { describe, expect, vi } from "vite-plus/test";

import { readOpenCodeTestSupport } from "./OpenCodeTestSupport.ts";

const sha = (value: string | Buffer) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const nodeFixture = "synthetic executable";
const lockfile = Buffer.from([0x6c, 0x6f, 0x63, 0x6b, 0xff, 0x0d, 0x0a]);

function setup() {
  const temp = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.homedir()), ".test-support-"),
  );
  const { path: home } = temp;
  const dataRoot = NodePath.join(home, "data");
  const worktreesRoot = NodePath.join(home, "worktrees");
  const cwd = NodePath.join(worktreesRoot, "repo");
  const configDir = NodePath.join(home, ".config", "uit-agent");
  const settingsFile = NodePath.join(configDir, "opencode-test-support.json");
  const image = NodePath.join(home, "fixture-image");
  const manifestFile = NodePath.join(image, "manifest.json");
  const node = NodePath.join(image, "node", "bin", "node");
  for (const dir of [
    cwd,
    dataRoot,
    configDir,
    NodePath.dirname(node),
    NodePath.join(image, "node_modules"),
    NodePath.join(image, "packages/shared/node_modules"),
  ]) {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const settings = {
    schema: 1,
    testSupport: true,
    dependencyPath: image,
    dependencySha256: "",
    sourceRead: true,
    publicSourceRepo: "example/project",
  };
  const manifest = {
    schema: 1,
    platform: HostProcess.Platform.defaultValue(),
    arch: HostProcess.Architecture.defaultValue(),
    node: { path: "node/bin/node", version: process.versions.node, sha256: sha(nodeFixture) },
    lockfileSha256: sha(lockfile),
    nodeModules: [
      { path: "node_modules", sha256: sha("fixture root tree") },
      { path: "packages/shared/node_modules", sha256: sha("fixture workspace tree") },
    ],
  };
  const writeSettings = (value: unknown = settings) =>
    NodeFS.writeFileSync(settingsFile, JSON.stringify(value), { mode: 0o600 });
  const writeManifest = (value = JSON.stringify(manifest)) => {
    NodeFS.writeFileSync(manifestFile, value, { mode: 0o600 });
    settings.dependencySha256 = sha(value);
    writeSettings();
  };
  writeManifest();
  NodeFS.writeFileSync(node, nodeFixture, { mode: 0o700 });
  const lock = NodePath.join(cwd, "pnpm-lock.yaml");
  NodeFS.writeFileSync(lock, lockfile);
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      "/usr/bin/git",
      ["-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", ...args],
      {
        cwd,
        encoding: "utf8",
        env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      },
    ).trim();
  git("init", "-q");
  git("add", "pnpm-lock.yaml");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fixture");
  const input = { cwd, startCommit: git("rev-parse", "HEAD"), dataRoot, worktreesRoot };
  const log: string[] = [];
  const logger = Logger.make((entry) => {
    log.push(Logger.formatJson.log(entry));
  });
  const readEffect = (
    startCommit = input.startCommit,
    sourceCandidate?: (path: string) => boolean,
  ) =>
    readOpenCodeTestSupport({
      ...input,
      startCommit,
      ...(sourceCandidate && { sourceCandidate }),
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  return {
    settings,
    settingsFile,
    writeSettings,
    manifest,
    manifestFile,
    writeManifest,
    image,
    configDir,
    input,
    lock,
    node,
    git,
    log,
    read: readEffect,
    [Symbol.dispose]: () => temp.remove(),
  };
}

const publicContent = "export const answer = 42;\n";
function commitSource(f: ReturnType<typeof setup>) {
  NodeFS.writeFileSync(NodePath.join(f.input.cwd, "auth.ts"), publicContent);
  f.git("add", "auth.ts");
  f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Source");
  const revision = f.git("rev-parse", "HEAD");
  f.git("remote", "add", "origin", "https://github.com/example/project.git");
  f.git("update-ref", "refs/remotes/origin/main", revision);
  return revision;
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "OpenCode test support admission",
  () => {
    it.effect.each([
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ] as const)(
      "admits source reads %s and test support %s independently",
      ([sourceRead, testSupport]) =>
        Effect.gen(function* () {
          using f = setup();
          const revision = commitSource(f);
          f.writeSettings({ ...f.settings, sourceRead, testSupport });
          const result = yield* f.read(revision, () => true);
          expect(result.status).toBe(testSupport ? "verified" : "off");
          expect("sources" in result ? result.sources?.get("auth.ts")?.toString() : undefined).toBe(
            sourceRead ? publicContent : undefined,
          );
        }),
    );

    it.effect.each([
      ["settings-missing", (f) => NodeFS.unlinkSync(f.settingsFile)],
      ["settings-invalid", (f) => NodeFS.writeFileSync(f.settingsFile, "{")],
      ["settings-invalid", (f) => f.writeSettings({ ...f.settings, unexpected: true })],
      ["settings-invalid", (f) => f.writeSettings({ ...f.settings, schema: 2 })],
    ] satisfies ReadonlyArray<readonly [string, (f: ReturnType<typeof setup>) => void]>)(
      "turns both features off and logs %s",
      ([reason, change]) =>
        Effect.gen(function* () {
          using f = setup();
          const revision = commitSource(f);
          change(f);
          const result = yield* f
            .read(revision, () => true)
            .pipe(Effect.provideService(References.MinimumLogLevel, "Debug"));
          expect(result).toEqual({ status: "off", reason });
          expect(f.log.join("\n")).toContain(reason);
        }),
    );

    it.effect(
      "keeps source admission when the image fails, and logs a separate origin refusal",
      () =>
        Effect.gen(function* () {
          using f = setup();
          const revision = commitSource(f);
          f.writeSettings({ ...f.settings, dependencySha256: sha("different image") });
          const result = yield* f.read(revision, () => true);
          expect(result).toMatchObject({ status: "off", reason: "manifest-mismatch" });
          expect("sources" in result && result.sources?.has("auth.ts")).toBe(true);
          expect(f.log.join("\n")).toContain("manifest-mismatch");

          f.writeSettings();
          f.git("remote", "set-url", "origin", "https://github.com/example/private.git");
          const refused = yield* f.read(revision, () => true);
          expect(refused.status).toBe("verified");
          expect("sources" in refused ? refused.sources : undefined).toBeUndefined();
          expect(f.log.join("\n")).toContain("Source origin is unverified.");
        }),
    );
    it.effect(
      "returns mount paths using the start commit even after the working copy and HEAD change",
      () =>
        Effect.gen(function* () {
          using f = setup();
          NodeFS.writeFileSync(f.lock, "changed");
          f.git("add", "pnpm-lock.yaml");
          f.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "New head",
          );
          expect(yield* f.read()).toEqual({
            status: "verified",
            node: f.node,
            nodeModules: f.manifest.nodeModules.map(({ path }) => ({
              source: NodePath.join(f.image, path),
              target: path,
            })),
          });
          expect(yield* f.read(f.git("rev-parse", "HEAD"))).toEqual({
            status: "off",
            reason: "lockfile-mismatch",
          });
        }),
    );

    it.effect.each([
      ["disabled", (f) => f.writeSettings({ ...f.settings, testSupport: false })],
      ["settings-missing", (f) => NodeFS.unlinkSync(f.settingsFile)],
      ["settings-unsafe", (f) => NodeFS.chmodSync(f.settingsFile, 0o644)],
      ["settings-unsafe", (f) => NodeFS.writeFileSync(f.settingsFile, Buffer.alloc(64 * 1024 + 1))],
      ["settings-invalid", (f) => NodeFS.writeFileSync(f.settingsFile, "{")],
      ["settings-invalid", (f) => f.writeSettings({ ...f.settings, unexpected: "private-marker" })],
      [
        "settings-invalid",
        (f) =>
          NodeFS.writeFileSync(
            f.settingsFile,
            `{"schema":1,${JSON.stringify(f.settings).slice(1)}`,
          ),
      ],
      ["settings-unavailable", (f) => NodeFS.chmodSync(f.configDir, 0o770)],
      [
        "dependency-unsafe",
        (f) => f.writeSettings({ ...f.settings, dependencyPath: f.input.dataRoot }),
      ],
      [
        "dependency-unsafe",
        (f) => f.writeSettings({ ...f.settings, dependencyPath: f.input.worktreesRoot }),
      ],
      ["dependency-unsafe", (f) => f.writeSettings({ ...f.settings, dependencyPath: f.input.cwd })],
      [
        "dependency-unsafe",
        (f) =>
          f.writeSettings({
            ...f.settings,
            dependencyPath: NodePath.dirname(f.input.worktreesRoot),
          }),
      ],
      ["dependency-unsafe", (f) => f.writeSettings({ ...f.settings, dependencyPath: f.configDir })],
      ["dependency-unavailable", (f) => NodeFS.chmodSync(f.image, 0o770)],
      [
        "dependency-unavailable",
        (f) => {
          const workspace = NodePath.join(f.image, "packages/shared");
          NodeFS.renameSync(workspace, NodePath.join(NodePath.dirname(f.image), "outside"));
          NodeFS.symlinkSync(NodePath.join(NodePath.dirname(f.image), "outside"), workspace);
        },
      ],
      ["dependency-unavailable", (f) => NodeFS.rmdirSync(NodePath.join(f.image, "node_modules"))],
      ["manifest-unavailable", (f) => NodeFS.unlinkSync(f.manifestFile)],
      ["manifest-mismatch", (f) => NodeFS.appendFileSync(f.manifestFile, " ")],
      ["manifest-unsafe", (f) => f.writeManifest(" ".repeat(64 * 1024 + 1))],
      [
        "manifest-invalid",
        (f) => f.writeManifest(JSON.stringify({ ...f.manifest, unexpected: true })),
      ],
      [
        "manifest-invalid",
        (f) => {
          f.manifest.nodeModules.pop();
          f.manifest.nodeModules.push(f.manifest.nodeModules[0]!);
          f.writeManifest();
        },
      ],
      [
        "platform-mismatch",
        (f) => {
          f.manifest.arch = f.manifest.arch === "x64" ? "arm64" : "x64";
          f.writeManifest();
        },
      ],
      [
        "node-version-mismatch",
        (f) => {
          f.manifest.node.version = "0.0.0";
          f.writeManifest();
        },
      ],
      ["node-unavailable", (f) => NodeFS.unlinkSync(f.node)],
      ["node-unsafe", (f) => NodeFS.chmodSync(f.node, 0o600)],
      ["node-mismatch", (f) => NodeFS.writeFileSync(f.node, "replacement bytes")],
      [
        "lockfile-mismatch",
        (f) => {
          f.manifest.lockfileSha256 = sha("other lock");
          f.writeManifest();
        },
      ],
    ] satisfies ReadonlyArray<readonly [string, (f: ReturnType<typeof setup>) => void]>)(
      "returns %s as the only result and logs no private inputs",
      ([reason, change]) =>
        Effect.gen(function* () {
          using f = setup();
          change(f);
          expect(
            yield* f.read().pipe(Effect.provideService(References.MinimumLogLevel, "Debug")),
          ).toEqual({
            status: "off",
            reason,
          });
          expect(f.log).toHaveLength(1);
          expect(JSON.parse(f.log[0]!).level).toBe(
            reason === "disabled" || reason === "settings-missing" ? "DEBUG" : "WARN",
          );
          expect(f.log[0]).toContain(reason);
          expect(f.log[0]).not.toContain("private-marker");
          expect(f.log[0]).not.toContain(f.image);
          expect(f.log[0]).not.toContain(f.settings.dependencySha256);
        }),
    );

    it.effect(
      "refuses a tracked lockfile symlink, a missing lockfile, and an unavailable commit",
      () =>
        Effect.gen(function* () {
          using f = setup();
          expect(yield* f.read("a".repeat(40))).toEqual({
            status: "off",
            reason: "lockfile-unavailable",
          });
          f.git("rm", "pnpm-lock.yaml");
          f.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "Remove lockfile",
          );
          expect(yield* f.read(f.git("rev-parse", "HEAD"))).toEqual({
            status: "off",
            reason: "lockfile-unavailable",
          });
          NodeFS.symlinkSync("elsewhere.yaml", f.lock);
          f.git("add", "pnpm-lock.yaml");
          f.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "Symlink lockfile",
          );
          expect(yield* f.read(f.git("rev-parse", "HEAD"))).toEqual({
            status: "off",
            reason: "lockfile-unavailable",
          });
        }),
    );

    it.effect("reads the original lockfile even when Git has a replacement blob", () =>
      Effect.gen(function* () {
        using f = setup();
        const original = f.git("rev-parse", "HEAD:pnpm-lock.yaml");
        NodeFS.writeFileSync(f.lock, "replacement lockfile");
        const replacement = f.git("hash-object", "-w", "pnpm-lock.yaml");
        f.git("replace", original, replacement);
        expect(f.git("cat-file", "blob", original)).toBe("replacement lockfile");
        expect((yield* f.read()).status).toBe("verified");
      }),
    );

    it.effect("refuses a missing promisor blob without fetching it", () =>
      Effect.gen(function* () {
        using f = setup();
        const blob = f.git("rev-parse", "HEAD:pnpm-lock.yaml");
        const bare = NodePath.join(NodePath.dirname(f.image), "remote.git");
        f.git("clone", "--bare", "--no-hardlinks", ".", bare);
        f.git("remote", "add", "origin", `file://${bare}`);
        f.git("config", "remote.origin.promisor", "true");
        f.git("config", "remote.origin.partialclonefilter", "blob:none");
        const gitDir = NodePath.join(f.input.cwd, ".git");
        NodeFS.unlinkSync(NodePath.join(gitDir, "objects", blob.slice(0, 2), blob.slice(2)));
        const packs = () => NodeFS.readdirSync(NodePath.join(gitDir, "objects", "pack"));
        expect(yield* f.read()).toEqual({ status: "off", reason: "lockfile-unavailable" });
        expect(packs()).toEqual([]);
        f.git("cat-file", "-p", blob);
        expect(packs().some((name) => name.endsWith(".promisor"))).toBe(true);
      }),
    );

    it.effect("rejects a Node binary replaced after hashing", () =>
      Effect.gen(function* () {
        using f = setup();
        const { lstat } = NodeFS.promises;
        try {
          using _swap = vi.spyOn(NodeFS.promises, "lstat").mockImplementation(async (...args) => {
            if (String(args[0]) === f.manifestFile) {
              NodeFS.renameSync(f.node, `${f.node}.original`);
              NodeFS.writeFileSync(f.node, nodeFixture, { mode: 0o700 });
            }
            return lstat(...args);
          });
          NodeModule.syncBuiltinESMExports();
          expect(yield* f.read()).toEqual({ status: "off", reason: "node-unsafe" });
        } finally {
          NodeModule.syncBuiltinESMExports();
        }
      }),
    );

    it.effect("refuses an unsupported platform before reading settings", () =>
      Effect.gen(function* () {
        using f = setup();
        expect(yield* f.read().pipe(Effect.provideService(HostProcess.Platform, "darwin"))).toEqual(
          { status: "off", reason: "unsupported-host" },
        );
      }),
    );

    it.effect("rejects foreign ownership even when the file is regular and 0600", () =>
      Effect.gen(function* () {
        using f = setup();
        const { lstat } = NodeFS.promises;
        try {
          using _owner = vi.spyOn(NodeFS.promises, "lstat").mockImplementation(async (...args) => {
            const info = await lstat(...args);
            if (
              String(args[0]).endsWith("/opencode-test-support.json") &&
              typeof info.uid === "bigint"
            ) {
              return Object.assign(info, { uid: info.uid + 1n });
            }
            return info;
          });
          NodeModule.syncBuiltinESMExports();
          expect(yield* f.read()).toEqual({ status: "off", reason: "settings-unsafe" });
        } finally {
          NodeModule.syncBuiltinESMExports();
        }
      }),
    );

    it.effect("rejects a real replacement between the metadata check and read", () =>
      Effect.gen(function* () {
        using f = setup();
        const replacement = NodePath.join(f.configDir, "replacement.json");
        const { open } = NodeFS.promises;
        NodeFS.copyFileSync(f.settingsFile, replacement);
        try {
          using _replace = vi.spyOn(NodeFS.promises, "open").mockImplementation(async (...args) => {
            if (String(args[0]).endsWith("/opencode-test-support.json")) {
              await NodeFS.promises.rename(replacement, f.settingsFile);
            }
            return open(...args);
          });
          NodeModule.syncBuiltinESMExports();
          expect(yield* f.read()).toEqual({ status: "off", reason: "settings-changed" });
        } finally {
          NodeModule.syncBuiltinESMExports();
        }
      }),
    );
  },
);
