// oxlint-disable effecttsgo/node-builtin-import -- Exercises trialGit and prepareWorktree against a real temporary Git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";

import { prepareWorktree, trialSetupErrorDetail } from "./OpenCodeTrialWorktree.ts";

const isLinux = HostProcess.Platform.defaultValue() === "linux";
const mvExchangeAvailable =
  isLinux &&
  NodeChildProcess.spawnSync("/usr/bin/mv", ["--help"], { encoding: "utf8" }).stdout?.includes(
    "--exchange",
  );
const captureWarnings = (warnings: unknown[]) =>
  Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      }),
    ],
    { mergeWithExisting: false },
  );
const cleanupWarning = ["Could not clean up OpenCode trial scratch."];

async function readonlyDirectory(path: string) {
  await NodeFSP.mkdir(path);
  await NodeFSP.writeFile(NodePath.join(path, "file"), "fixture");
  await NodeFSP.chmod(path, 0o555);
}

async function restoreDirectory(path: string) {
  try {
    await NodeFSP.chmod(path, 0o755);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("/usr/bin/git", args, {
    cwd,
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdio: "pipe",
  });

const makeTempGitWorktree = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "opencode-trial-worktree-" }),
    );
    const repo = NodePath.join(base, "repo");
    const cwd = NodePath.join(base, "worktree");
    yield* fs.makeDirectory(repo);
    git(repo, "init", "--quiet", "--initial-branch=main");
    git(
      repo,
      "-c",
      "user.name=Trial Test",
      "-c",
      "user.email=trial@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "fixture",
    );
    git(repo, "worktree", "add", "--quiet", "--detach", cwd);
    return { fs, repo, cwd, configPath: NodePath.join(repo, ".git", "config") };
  });

const refusedChanges = [
  { action: "add", path: "PACKAGE.JSON", kind: "package file" },
  { action: "edit", path: "pkg/PNPM-LOCK.YAML", kind: "package file" },
  { action: "delete", path: ".VITE-HOOKS/task.txt", kind: "build or test system path" },
  { action: "rename in", path: "infra/TASK-CACHE/task.txt", kind: "build or test system path" },
  { action: "rename out", path: "pkg/TestKit/task.txt", kind: "build or test system path" },
  { action: "edit", path: "pkg/build.CONFIG.ts", kind: "build or test system path" },
  { action: "chmod", path: "pkg/TestKit", kind: "build or test system path" },
  { action: "mkdir", path: "pkg/TestKit", kind: "build or test system path" },
  { action: "rmdir", path: "pkg/TestKit", kind: "build or test system path" },
  { action: "replace directory with file", path: "pkg/TestKit", kind: "build or test system path" },
  {
    action: "replace directory with link",
    path: "infra/task-cache",
    kind: "build or test system path",
  },
  { action: "symlink", path: "pkg/package.json", kind: "package file" },
  ...[
    "pkg/TestHarness.ts",
    "pkg/ProviderContractHarness.ts",
    "tsconfig.server.json",
    ".pnpmfile.cjs",
    ".task-cache.json",
    "native/Cargo.toml",
    "native/Cargo.lock",
    "android/gradle.properties",
    "shardWeights.json",
    "knip.json",
    "pkg/.oxlintrc.json",
    "pkg/.oxfmtrc.json",
    "android/gradlew.bat",
    "android/gradle/wrapper/gradle-wrapper.properties",
    "ios/Podfile",
    "pkg/browserSetup.ts",
    "android/build.gradle",
    "android/build.gradle.kts",
    "pkg/bootstrap.sh",
    "testing.ts",
    "pkg/TESTING.TS",
    "TESTING.TSX",
    "pkg/testing.tsx",
    "eas.json",
    "apps/mobile/EAS.JSON",
    "BUILD.RS",
    "native/build.rs",
    "apps/web/VITE/plugins/entry.ts",
  ].map((path) => ({ action: "add" as const, path, kind: "build or test system path" })),
  { action: "mkdir", path: "apps/web/vite", kind: "build or test system path" },
  { action: "mkdir", path: "packages/provider-opencode/src/server", kind: "trial safety file" },
  {
    action: "edit",
    path: "packages/provider-opencode/SRC/SERVER/nested/worker.ts",
    kind: "trial safety file",
  },
  {
    action: "rename out",
    path: "packages/provider-opencode/src/server/worker.ts",
    kind: "trial safety file",
  },
  {
    action: "delete",
    path: "packages/provider-opencode/src/server/fixture.ts",
    kind: "trial safety file",
  },
  {
    action: "mkdir",
    path: "apps/server/src/mcp/OrchestratorMcpService.ts",
    kind: "trial safety file",
  },
  ...[
    "OpenCodeTrial.ts",
    "pkg/OPENCODETRIAL.spec.ts",
    "OPENCODETEST",
    "pkg/OpenCodeTestHarness",
    "apps/server/src/mcp/OrchestratorMcpService.ts",
    "apps/server/src/orchestration-v2/CheckpointCaptureService.ts",
    "apps/server/src/orchestration-v2/CheckpointRollbackService.ts",
    "apps/server/src/orchestration-v2/CommandPolicy.ts",
    "apps/server/src/orchestration-v2/Orchestrator.ts",
    "apps/server/src/orchestration-v2/ProjectionStore.ts",
    "apps/server/src/orchestration-v2/ProviderContinuationService.ts",
    "apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts",
    "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
    "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
    "apps/server/src/orchestration-v2/RestartContinuation.ts",
    "apps/server/src/orchestration-v2/RunExecutionService.ts",
    "apps/server/src/orchestration-v2/ThreadLaunchService.ts",
    "apps/server/src/provider/ProviderHostLive.ts",
    "apps/server/src/provider/OpenCodeSourceRead.test.ts",
    "packages/contracts/src/providerPolicy.ts",
    "packages/contracts/src/orchestrationV2.ts",
    "packages/contracts/src/orchestratorMcp.ts",
    "packages/provider-core/src/server/IdAllocator.ts",
    "packages/provider-core/src/server/ProviderAdapter.ts",
    "packages/provider-core/src/server/ProviderHost.ts",
    "packages/provider-core/src/server/failure.ts",
    "apps/server/src/mcp/OrchestratorMcpService.test.ts",
    "apps/server/src/orchestration-v2/CheckpointCaptureService.test.ts",
    "apps/server/src/orchestration-v2/ProjectionRecovery.test.ts",
    "apps/server/src/orchestration-v2/ProviderContinuationService.test.ts",
    "apps/server/src/orchestration-v2/ProviderTurnStartWorkspace.test.ts",
    "apps/server/src/orchestration-v2/ThreadLaunchService.test.ts",
    "apps/server/src/orchestration-v2/Adapters/OpenCode2Adapter.test.ts",
    "packages/provider-core/src/server/failure.test.ts",
    "PACKAGES/CONTRACTS/SRC/PROVIDERPOLICY.TS",
  ].map((path) => ({ action: "add" as const, path, kind: "trial safety file" })),
] as const;
for (const { action, path, kind } of refusedChanges) {
  it.live.skipIf(!mvExchangeAvailable)(
    `refuses ${action} of ${path} and discards the whole write-back`,
    () =>
      Effect.gen(function* () {
        const { fs, cwd } = yield* makeTempGitWorktree();
        const live = NodePath.join(cwd, path);
        const ordinary = "ordinary.txt";
        yield* fs.writeFileString(NodePath.join(cwd, ordinary), "live");
        yield* fs.makeDirectory(NodePath.dirname(live), { recursive: true });
        const directory =
          action === "chmod" ||
          action === "rmdir" ||
          action === "replace directory with file" ||
          action === "replace directory with link";
        const absent =
          action === "add" || action === "rename in" || action === "mkdir" || action === "symlink";
        if (directory) yield* fs.makeDirectory(live, { mode: 0o755 });
        else if (!absent) yield* fs.writeFileString(live, "original");
        const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
        const copy = NodePath.join(trial.directory, path);
        const ordinaryCopy = NodePath.join(trial.directory, ordinary);
        yield* fs.writeFileString(ordinaryCopy, "trial");
        switch (action) {
          case "add":
          case "edit":
            yield* fs.writeFileString(copy, "trial");
            break;
          case "delete":
          case "rmdir":
            yield* fs.remove(copy);
            break;
          case "rename in":
            yield* fs.rename(ordinaryCopy, copy);
            break;
          case "rename out":
            yield* fs.rename(copy, NodePath.join(trial.directory, "renamed.txt"));
            break;
          case "chmod":
            yield* fs.chmod(copy, 0o700);
            break;
          case "mkdir":
            yield* fs.makeDirectory(copy);
            break;
          case "replace directory with file":
            yield* fs.remove(copy);
            yield* fs.writeFileString(copy, "trial");
            break;
          case "replace directory with link":
            yield* fs.remove(copy);
            yield* fs.symlink(ordinary, copy);
            break;
          case "symlink":
            yield* fs.symlink(ordinary, copy);
            break;
        }
        const result = yield* trial
          .writeBack(Effect.void, undefined, new Set([ordinary, path, "renamed.txt"]))
          .pipe(Effect.result);
        if (result._tag !== "Failure") assert.fail(`unexpectedly copied back ${path}`);
        assert.include(result.failure.detail, JSON.stringify(path));
        assert.include(result.failure.detail, kind);
        assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, ordinary)), "live");
        assert.isFalse(yield* fs.exists(NodePath.join(cwd, "renamed.txt")));
        if (directory) {
          const info = yield* fs.stat(live);
          assert.strictEqual(info.type, "Directory");
          assert.strictEqual(Number(info.mode) & 0o777, 0o755);
        } else if (absent) assert.isFalse(yield* fs.exists(live));
        else assert.strictEqual(yield* fs.readFileString(live), "original");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.live.skipIf(!mvExchangeAvailable)(
  "copies ordinary source, tests and docs alongside an unchanged manifest",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      const files = [
        "apps/server/src/feature.test.ts",
        "apps/web/src/components/feature.test.tsx",
        "apps/server/src/config.ts",
        "packages/contracts/src/providerSetup.ts",
        "packages/client-runtime/src/worktreeSetup.ts",
        "apps/web/src/components/Feature.tsx",
        "docs/build.md",
        "apps/web/src/vite.ts",
        "apps/web/viteother/x.ts",
        "packages/provider-opencode/src/serverother.ts",
        "apps/server/src/testing.test.ts",
        "Orchestrator.pr-watch-followup.test.ts",
        "apps/server/src/usage/UsageService.test.ts",
        "ScheduledTaskService.ts",
        "pkg/testing.ts/entry.ts",
        "pkg/OpenCodeTrial/entry.ts",
      ];
      yield* fs.writeFileString(NodePath.join(cwd, "package.json"), "{}");
      const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
      for (const file of files) {
        const copy = NodePath.join(trial.directory, file);
        yield* fs.makeDirectory(NodePath.dirname(copy), { recursive: true });
        yield* fs.writeFileString(copy, file);
      }
      yield* trial.writeBack(Effect.void, undefined, new Set(files));
      for (const file of files)
        assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, file)), file);
      assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, "package.json")), "{}");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!mvExchangeAvailable)(
  "publishes claimed edits, additions, deletions and renames from the validated copy",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      yield* fs.makeDirectory(NodePath.join(cwd, "old"));
      for (const file of ["edit.txt", "old/delete.txt", "from.txt"])
        yield* fs.writeFileString(NodePath.join(cwd, file), file);
      const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
      const copy = (file: string) => NodePath.join(trial.directory, file);
      yield* fs.writeFileString(copy("edit.txt"), "edited");
      yield* fs.remove(copy("old"), { recursive: true });
      yield* fs.makeDirectory(copy("new/deep"), { recursive: true });
      yield* fs.writeFileString(copy("new/deep/add.txt"), "added");
      yield* fs.rename(copy("from.txt"), copy("to.txt"));
      yield* trial.writeBack(
        fs
          .writeFileString(copy("late.txt"), "too late to enter the staged snapshot")
          .pipe(Effect.orDie),
        undefined,
        new Set(["edit.txt", "old/delete.txt", "new/deep/add.txt", "from.txt", "to.txt"]),
      );
      assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, "edit.txt")), "edited");
      assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, "new/deep/add.txt")), "added");
      assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, "to.txt")), "from.txt");
      for (const file of ["old", "from.txt", "late.txt"])
        assert.isFalse(yield* fs.exists(NodePath.join(cwd, file)), file);
    }).pipe(Effect.provide(NodeServices.layer)),
);

const signIn = "apps/web/src/components/onboarding/DesktopSignInStep.tsx";
const permissions = "packages/contracts/src/clientRpcPermissions.ts";
const renamedPermissions = "packages/contracts/src/renamedPermissions.ts";

const claimCases = [
  { action: "edit", path: signIn },
  { action: "edit", path: permissions },
  { action: "add", path: "pkg/nested/.npmrc" },
  { action: "rename", path: permissions },
  { action: "rename", path: permissions, claimed: [renamedPermissions] },
  { action: "rename", path: renamedPermissions, claimed: [permissions] },
  { action: "add", path: "case.txt", claimed: ["Case.txt"] },
  { action: "case-only rename", path: "original.txt", claimed: ["Original.txt", "original.txt"] },
  { action: "mkdir", path: "empty" },
  { action: "rmdir", path: "existing/empty" },
  { action: "chmod", path: "existing", claimed: ["existing/file.txt"] },
  { action: "directory to file", path: "existing", claimed: ["existing", "existing/file.txt"] },
  {
    action: "file to directory",
    path: "Original.txt",
    claimed: ["Original.txt", "Original.txt/file.txt"],
  },
  { action: "symlink", path: "linked.txt" },
  { action: "hard link", path: "linked.txt" },
];

it.live.skipIf(!mvExchangeAvailable)("bounds the quoted path in a write-trial refusal", () =>
  Effect.gen(function* () {
    const { fs, cwd } = yield* makeTempGitWorktree();
    const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
    const path = `file-\n\t"${"\u0001".repeat(100)}.txt`;
    yield* fs.writeFileString(NodePath.join(trial.directory, path), "unclaimed change");
    const result = yield* trial.writeBack(Effect.void, undefined, new Set()).pipe(Effect.result);
    assert(result._tag === "Failure");
    const quoted = result.failure.detail.match(/(".*") outside the admitted claim/)?.[1];
    assert(quoted !== undefined);
    assert.isAtMost(quoted.length, 200);
    assert.match(quoted, /\\n\\t\\"\\u0001/);
    assert.notMatch(quoted, /\p{Cc}/u);
    assert.match(JSON.parse(quoted) as string, /… \[truncated\]$/);
    assert.isFalse(yield* fs.exists(NodePath.join(cwd, path)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const { action, path, claimed } of claimCases) {
  it.live.skipIf(!mvExchangeAvailable)(
    `refuses ${action} at ${path} with claim ${claimed?.join(", ") ?? "none"}`,
    () =>
      Effect.gen(function* () {
        const { fs, cwd, repo } = yield* makeTempGitWorktree();
        for (const dir of [
          NodePath.dirname(signIn),
          NodePath.dirname(permissions),
          "existing/empty",
        ])
          yield* fs.makeDirectory(NodePath.join(cwd, dir), { recursive: true });
        const files = [signIn, permissions, "Original.txt", "existing/file.txt", "claimed.txt"];
        for (const file of files) yield* fs.writeFileString(NodePath.join(cwd, file), file);
        git(cwd, "add", ".");
        const inode = (yield* Effect.promise(() => NodeFSP.stat(cwd, { bigint: true }))).ino;
        const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
        const copy = (file: string) => NodePath.join(trial.directory, file);
        yield* fs.writeFileString(copy("claimed.txt"), "trial");
        switch (action) {
          case "add":
            yield* fs.makeDirectory(NodePath.dirname(copy(path)), { recursive: true });
            yield* fs.writeFileString(copy(path), "trial");
            break;
          case "edit":
            yield* fs.writeFileString(copy(path), "trial");
            break;
          case "rename":
            yield* fs.rename(copy(permissions), copy(renamedPermissions));
            break;
          case "case-only rename":
            yield* fs.rename(copy("Original.txt"), copy(path));
            break;
          case "mkdir":
            yield* fs.makeDirectory(copy(path));
            break;
          case "rmdir":
            yield* fs.remove(copy(path));
            break;
          case "chmod":
            yield* fs.chmod(copy(path), 0o700);
            break;
          case "directory to file":
            yield* fs.remove(copy(path), { recursive: true });
            yield* fs.writeFileString(copy(path), "trial");
            break;
          case "file to directory":
            yield* fs.remove(copy(path));
            yield* fs.makeDirectory(copy(path));
            yield* fs.writeFileString(copy(`${path}/file.txt`), "trial");
            break;
          case "symlink":
            yield* fs.symlink("claimed.txt", copy(path));
            break;
          case "hard link":
            yield* fs.writeFileString(NodePath.join(repo, "fixture.txt"), "fixture");
            yield* Effect.promise(() =>
              NodeFSP.link(NodePath.join(repo, "fixture.txt"), copy(path)),
            );
            break;
        }
        let published = false;
        const result = yield* trial
          .writeBack(
            Effect.sync(() => {
              published = true;
            }),
            undefined,
            new Set(["claimed.txt", ...(claimed ?? [])]),
          )
          .pipe(Effect.result);
        assert(result._tag === "Failure", `Unexpectedly accepted ${action} at ${path}`);
        assert.include(result.failure.detail, JSON.stringify(path));
        assert.isFalse(published);
        assert.strictEqual(
          (yield* Effect.promise(() => NodeFSP.stat(cwd, { bigint: true }))).ino,
          inode,
        );
        assert.strictEqual(git(cwd, "diff", "--name-only").toString(), "");
        assert.strictEqual(git(cwd, "ls-files", "--others", "--exclude-standard").toString(), "");
        assert.isTrue(yield* fs.exists(NodePath.join(cwd, "existing/empty")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.live.skipIf(!mvExchangeAvailable)(
  "leaves the write-back guard inactive for read-only trials",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      const file = "OpenCodeTrialControl.ts";
      const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: false });
      yield* fs.writeFileString(NodePath.join(trial.directory, file), "trial");
      yield* trial.writeBack(Effect.void);
      assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, file)), "trial");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!mvExchangeAvailable)(
  "refuses a trial copy with content under a dependency mount",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
      const modules = NodePath.join(trial.directory, "node_modules");
      yield* fs.makeDirectory(modules);
      yield* fs.writeFileString(NodePath.join(modules, "unexpected"), "fixture");
      yield* fs.writeFileString(NodePath.join(trial.directory, "change"), "fixture");
      const result = yield* trial
        .writeBack(Effect.void, ["node_modules"], new Set(["change"]))
        .pipe(Effect.flip);
      assert.include(result.detail, "protected or omitted path");
      assert.isFalse(yield* fs.exists(NodePath.join(cwd, "node_modules")));
      assert.isFalse(yield* fs.exists(NodePath.join(cwd, "change")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!mvExchangeAvailable)(
  "still refuses tooling changes alongside an empty dependency mount",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
      yield* fs.makeDirectory(NodePath.join(trial.directory, "node_modules"));
      yield* fs.writeFileString(NodePath.join(trial.directory, "package.json"), "{}");
      const result = yield* trial
        .writeBack(Effect.void, ["node_modules"], new Set(["package.json"]))
        .pipe(Effect.flip);
      assert.include(result.detail, "package file");
      assert.isFalse(yield* fs.exists(NodePath.join(cwd, "node_modules")));
      assert.isFalse(yield* fs.exists(NodePath.join(cwd, "package.json")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("surfaces Node ERR_* and POSIX codes in trialSetupErrorDetail without leaking system messages", () => {
  const fallback = "Could not validate the OpenCode trial worktree";
  const maxBufferError = Object.assign(
    new Error("stdout maxBuffer length exceeded in /sensitive/path"),
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
  );
  assert.strictEqual(
    trialSetupErrorDetail(maxBufferError, fallback),
    `${fallback} (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)`,
  );
  assert.strictEqual(
    trialSetupErrorDetail(
      Object.assign(new Error("ENOENT: /sensitive/path"), { code: "ENOENT" }),
      fallback,
    ),
    `${fallback} (ENOENT)`,
  );
  assert.strictEqual(
    trialSetupErrorDetail(Object.assign(new Error("git failed"), { code: 128 }), fallback),
    `${fallback} (128)`,
  );
  assert.strictEqual(
    trialSetupErrorDetail(
      Object.assign(new Error("bad code"), { code: "ERR_/sensitive/path" }),
      fallback,
    ),
    fallback,
  );
  assert.strictEqual(
    trialSetupErrorDetail(new Error("Plain validation error."), fallback),
    "Plain validation error.",
  );
  assert.strictEqual(trialSetupErrorDetail("non-error", fallback), fallback);
});

it.live.skipIf(!isLinux || process.getuid?.() === 0)(
  "removes read-only trial copies without following links or changing live modes",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      const live = NodePath.join(cwd, "readonly");
      const outside = NodePath.join(NodePath.dirname(cwd), "outside");
      let copy = "";
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [live, outside, copy],
          (path) => Effect.promise(() => restoreDirectory(path)),
          {
            discard: true,
          },
        ),
      );
      yield* Effect.promise(() => readonlyDirectory(live));
      yield* Effect.promise(() => readonlyDirectory(outside));
      const root = yield* Effect.gen(function* () {
        const trial = yield* prepareWorktree({
          cwd,
          protectedPath: () => false,
          writable: false,
        });
        copy = NodePath.join(trial.directory, "readonly");
        assert.strictEqual((yield* Effect.promise(() => NodeFSP.stat(copy))).mode & 0o777, 0o555);
        yield* fs.symlink(outside, NodePath.join(trial.directory, "outside-link"));
        yield* fs.link(
          NodePath.join(outside, "file"),
          NodePath.join(trial.directory, "outside-file"),
        );
        return NodePath.dirname(trial.directory);
      }).pipe(Effect.scoped);
      assert.isFalse(yield* fs.exists(root));
      assert.strictEqual((yield* Effect.promise(() => NodeFSP.stat(live))).mode & 0o777, 0o555);
      assert.strictEqual((yield* Effect.promise(() => NodeFSP.stat(outside))).mode & 0o777, 0o555);
      assert.strictEqual(yield* fs.readFileString(NodePath.join(outside, "file")), "fixture");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!isLinux)("removes scratch entries with non-UTF-8 names without warning", () =>
  Effect.gen(function* () {
    const { fs, cwd } = yield* makeTempGitWorktree();
    const warnings: unknown[] = [];
    const root = yield* Effect.gen(function* () {
      const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: false });
      const file = Buffer.concat([Buffer.from(`${trial.directory}/file-`), Buffer.from([0xff])]);
      const directory = Buffer.concat([
        Buffer.from(`${trial.directory}/directory-`),
        Buffer.from([0xfe]),
      ]);
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(file, "fixture");
        await NodeFSP.mkdir(directory);
        await NodeFSP.writeFile(Buffer.concat([directory, Buffer.from("/nested")]), "fixture");
      });
      return NodePath.dirname(trial.directory);
    }).pipe(Effect.scoped, Effect.provide(captureWarnings(warnings)));
    const rootExists = yield* fs.exists(root);
    assert.deepStrictEqual({ rootExists, warnings }, { rootExists: false, warnings: [] });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!mvExchangeAvailable || process.getuid?.() === 0)(
  "removes read-only write-back scratch before the trial scope closes",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      const live = NodePath.join(cwd, "readonly");
      yield* Effect.addFinalizer(() => Effect.promise(() => restoreDirectory(live)));
      yield* Effect.promise(() => readonlyDirectory(live));
      yield* Effect.gen(function* () {
        const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: true });
        const root = NodePath.dirname(trial.directory);
        const copy = NodePath.join(trial.directory, "readonly");
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Effect.promise(() => restoreDirectory(copy));
            const remnants = yield* fs.readDirectory(root);
            for (const name of remnants.filter((entry) => entry.startsWith("writeback-"))) {
              yield* Effect.promise(() =>
                restoreDirectory(NodePath.join(root, name, "staged", "readonly")),
              );
            }
          }).pipe(Effect.orDie),
        );
        yield* fs.writeFileString(NodePath.join(trial.directory, "edit.txt"), "written back");
        yield* trial.writeBack(Effect.void, undefined, new Set(["edit.txt"]));
        assert.deepStrictEqual(yield* fs.readDirectory(root), ["copy"]);
        assert.strictEqual(
          yield* fs.readFileString(NodePath.join(cwd, "edit.txt")),
          "written back",
        );
        assert.strictEqual((yield* Effect.promise(() => NodeFSP.stat(live))).mode & 0o777, 0o555);
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!isLinux)("leaves a moved and replaced scratch root alone and warns once", () =>
  Effect.gen(function* () {
    const { fs, cwd } = yield* makeTempGitWorktree();
    const warnings: unknown[] = [];
    const { root, moved } = yield* Effect.gen(function* () {
      const trial = yield* prepareWorktree({ cwd, protectedPath: () => false, writable: false });
      const root = NodePath.dirname(trial.directory);
      const moved = root + "-moved";
      yield* fs.rename(root, moved);
      yield* fs.makeDirectory(root);
      yield* fs.writeFileString(NodePath.join(root, "replacement"), "keep");
      return { root, moved };
    }).pipe(Effect.scoped, Effect.provide(captureWarnings(warnings)));
    assert.strictEqual(yield* fs.readFileString(NodePath.join(root, "replacement")), "keep");
    assert.isTrue(yield* fs.exists(NodePath.join(moved, "copy")));
    assert.deepStrictEqual(warnings, [cleanupWarning]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!isLinux || process.getuid?.() === 0)(
  "reports a removal failure once without changing the trial result",
  () =>
    Effect.gen(function* () {
      const { fs, cwd } = yield* makeTempGitWorktree();
      const parent = NodePath.dirname(cwd);
      const warnings: unknown[] = [];
      try {
        const result = yield* Effect.gen(function* () {
          const trial = yield* prepareWorktree({
            cwd,
            protectedPath: () => false,
            writable: false,
          });
          yield* Effect.promise(() => NodeFSP.chmod(parent, 0o555));
          return NodePath.dirname(trial.directory);
        }).pipe(Effect.scoped, Effect.provide(captureWarnings(warnings)));
        assert.isTrue(yield* fs.exists(result));
        assert.deepStrictEqual(warnings, [cleanupWarning]);
      } finally {
        yield* Effect.promise(() => restoreDirectory(parent));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "validates a read-only trial worktree when Git config listing exceeds multi-megabyte buffers",
  () =>
    Effect.gen(function* () {
      const { fs, cwd, configPath } = yield* makeTempGitWorktree();
      yield* fs.writeFileString(NodePath.join(cwd, "source.txt"), "workspace-fixture\n");

      const includedConfig = NodePath.join(cwd, "included.gitconfig");
      yield* fs.writeFileString(includedConfig, "[user]\n\tname = Included Fixture\n");

      const existingConfig = yield* fs.readFileString(configPath);
      const branchSections = Array.from(
        { length: 35_000 },
        (_, index) =>
          `[branch "trial-branch-${String(index).padStart(5, "0")}"]\n\tremote = origin\n\tmerge = refs/heads/trial-branch-${String(index).padStart(5, "0")}\n`,
      ).join("");
      yield* fs.writeFileString(
        configPath,
        `${existingConfig}\n${branchSections}[include]\n\tpath = ${includedConfig}\n`,
      );

      const trial = yield* prepareWorktree({
        cwd,
        protectedPath: () => false,
        writable: false,
      });
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(trial.directory, "source.txt")),
        "workspace-fixture\n",
      );
      assert.isTrue(trial.isOmitted("included.gitconfig"));
      assert.isFalse(yield* fs.exists(NodePath.join(trial.directory, "included.gitconfig")));

      yield* fs.writeFileString(
        includedConfig,
        '[user]\n\tname = Included Fixture\n[filter "fixture"]\n\tclean = fixture-command\n',
      );
      const refusal = yield* prepareWorktree({
        cwd,
        protectedPath: () => false,
        writable: false,
      }).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(refusal.reason, "git-command-driver");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "rejects Git config fields that exceed 64 KiB in UTF-8 bytes even under 64 Ki characters",
  () =>
    Effect.gen(function* () {
      const { fs, cwd, configPath } = yield* makeTempGitWorktree();
      const existingConfig = yield* fs.readFileString(configPath);
      yield* fs.writeFileString(
        configPath,
        `${existingConfig}\n[branch "${"é".repeat(40_000)}"]\n\tremote = origin\n`,
      );

      const failure = yield* prepareWorktree({
        cwd,
        protectedPath: () => false,
        writable: false,
      }).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(
        failure.detail,
        "Could not validate the OpenCode trial worktree (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
