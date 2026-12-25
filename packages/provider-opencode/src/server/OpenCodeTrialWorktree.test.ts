// oxlint-disable effecttsgo/node-builtin-import -- Exercises trialGit and prepareWorktree against a real temporary Git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { prepareWorktree, trialSetupErrorDetail } from "./OpenCodeTrialWorktree.ts";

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
