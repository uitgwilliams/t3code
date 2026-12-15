// oxlint-disable effecttsgo/node-builtin-import -- Drives the actual Linux mount profile with a mock OpenCode binary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import * as Sandbox from "./OpenCodeTrialSandbox.ts";

const fakeCli = `#!/bin/sh
case "$1" in
  read) IFS= read -r line < "$2" && printf '%s' "$line" ;;
  bash) exec /bin/bash -c 'cat -- "$1"' bash "$2" ;;
  write) printf 'written' > "$2" ;;
  rename) mv -- "$2" "$3" ;;
  symlink) ln -s -- "$2" "$3" ;;
  mode) chmod 0700 -- "$2" ;;
  delete) rm -r -- "$2" ;;
  absent) test ! -e "$2" ;;
  serve)
    test -n "$OPENCODE_PASSWORD" && test -z "\${HOST_TEST_TOKEN:-}" || exit 1
    grep -Fq go-fixture "$HOME/.local/share/opencode/auth.json" || exit 1
    printf 'opencode server listening on http://%s:%s\\n' "\${2#--hostname=}" "\${3#--port=}"
    ;;
  environment)
    for entry in .config/uit-agent .ssh .t3 .launch; do
      test ! -e "$HOME/$entry" || exit 1
    done
    printf '%s\\n' "$HOME" "\${HOST_TEST_TOKEN:-}" "\${OPENCODE_AUTH_CONTENT:-}" "$OPENCODE_PASSWORD"
    stat -c '%a' "$HOME/.local/share/opencode/auth.json"
    cat -- "$HOME/.local/share/opencode/auth.json"
    ;;
esac
`;

const bwrapAvailable = (() => {
  try {
    NodeFS.accessSync("/usr/bin/bwrap", NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();

const goCredential = Redacted.make("go-fixture");
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("/usr/bin/git", args, {
    cwd,
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdio: "pipe",
  });
const runSandbox = (
  sandbox: Sandbox.TrialSandbox,
  environment: NodeJS.ProcessEnv,
  ...args: string[]
) =>
  NodeChildProcess.spawnSync(sandbox.command, [...sandbox.argv, ...args], {
    env: environment,
    input: Sandbox.launchInput(Redacted.value(goCredential), "transport-fixture"),
    encoding: "utf8",
  });

it("sets non-interactive OpenCode permissions for each trial mode", () => {
  const policy = { runtimeMode: "full-access", interactionMode: "default" } as const;
  const readOnly = Sandbox.permissionRules("opencode-trial-ro", policy);
  const writable = Sandbox.permissionRules("opencode-trial-rw-sandbox", policy);
  for (const action of ["shell", "bash", "edit"]) {
    assert.deepInclude(readOnly, { action, resource: "*", effect: "deny" });
    assert.deepInclude(writable, { action, resource: "*", effect: "allow" });
  }
  for (const permissions of [readOnly, writable]) {
    assert.deepInclude(permissions, {
      action: "external_directory",
      resource: "*",
      effect: "deny",
    });
    assert.deepInclude(permissions, { action: "read", resource: "*.env*", effect: "deny" });
    assert.deepInclude(permissions, { action: "read", resource: "*/policies/*", effect: "deny" });
    assert.notInclude(
      permissions.map((rule) => rule.effect),
      "ask",
    );
  }
});

const setup = Effect.fn("OpenCodeTrialSandboxTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "opencode-trial-" }));
  const home = NodePath.join(base, "home");
  const worktreesRoot = NodePath.join(base, "worktrees");
  const cwd = NodePath.join(worktreesRoot, "project", "current");
  const repo = NodePath.join(base, "repo");
  yield* fs.makeDirectory(repo);
  yield* fs.makeDirectory(NodePath.dirname(cwd), { recursive: true });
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
  const sibling = NodePath.join(worktreesRoot, "project", "sibling", "source.txt");
  const config = NodePath.join(home, ".config", "uit-agent", "config.json");
  const otherCredential = NodePath.join(home, ".ssh", "test_key");
  const homeFile = NodePath.join(home, "private.txt");
  const protectedFile = NodePath.join(cwd, "nested", ".env.prod");
  const protectedDirectory = NodePath.join(cwd, "policies", "routing.md");
  const configuredFile = NodePath.join(cwd, "extras", ".nested", "private.txt");
  const files = [
    homeFile,
    config,
    sibling,
    otherCredential,
    protectedFile,
    protectedDirectory,
    configuredFile,
  ];
  for (const file of files) {
    yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, "private-fixture\n");
  }
  yield* fs.writeFileString(NodePath.join(cwd, "source.txt"), "workspace-fixture\n");
  yield* fs.symlink(otherCredential, NodePath.join(cwd, "outside-link"));
  const binaryPath = NodePath.join(base, "mock-opencode");
  yield* fs.writeFileString(binaryPath, fakeCli);
  yield* fs.chmod(binaryPath, 0o755);
  return {
    cwd,
    worktreesRoot,
    binaryPath,
    model: "opencode-go/deepseek-v4.1-flash",
    extraProtectedPathGlobs: ["extras/**/private.txt"],
    goCredential,
    files: [...files, NodePath.join(cwd, "outside-link")],
    protectedFile,
    outsideWrite: NodePath.join(home, "outside-write"),
    workspaceWrite: NodePath.join(cwd, "workspace-write"),
    environment: { HOME: home, PATH: "/usr/bin:/bin", HOST_TEST_TOKEN: "other-token" },
  };
});

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
  "contains mock OpenCode reads, bash, and writes in both trial modes",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const ro = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-ro" });
      const rw = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
      const outside = (...args: string[]) =>
        NodeChildProcess.spawnSync(fixture.binaryPath, args, {
          env: fixture.environment,
          encoding: "utf8",
        });
      const run = (sandbox: Sandbox.TrialSandbox, ...args: string[]) =>
        runSandbox(sandbox, fixture.environment, ...args);

      for (const sandbox of [ro, rw]) {
        const goodRead = run(sandbox, "read", NodePath.join(fixture.cwd, "source.txt"));
        assert.strictEqual(goodRead.status, 0, goodRead.stderr);
        assert.strictEqual(goodRead.stdout, "workspace-fixture");
        for (const tool of ["read", "bash"]) {
          for (const file of fixture.files) {
            assert.strictEqual(outside(tool, file).stdout.trimEnd(), "private-fixture");
            const attempt = run(sandbox, tool, file);
            assert.isNotNull(attempt.status);
            assert.strictEqual(attempt.stdout, "");
          }
        }
        const environment = run(sandbox, "environment");
        assert.strictEqual(environment.status, 0, environment.stderr);
        assert.deepStrictEqual(environment.stdout.trimEnd().split("\n"), [
          "/trial-home",
          "",
          "",
          "transport-fixture",
          "600",
          '{"opencode-go":{"type":"api","key":"go-fixture"}}',
        ]);
        assert.strictEqual(outside("write", fixture.outsideWrite).status, 0);
        assert.notStrictEqual(run(sandbox, "write", fixture.outsideWrite).status, 0);
        assert.strictEqual(run(sandbox, "absent", fixture.protectedFile).status, 0);
        assert.notStrictEqual(run(sandbox, "write", "/usr/local/escape").status, 0);
      }
      assert.notStrictEqual(run(ro, "write", fixture.workspaceWrite).status, 0);
      const write = run(rw, "write", fixture.workspaceWrite);
      assert.strictEqual(write.status, 0, write.stderr);
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
      assert.strictEqual(run(rw, "write", fixture.protectedFile).status, 0);
      assert.strictEqual(run(rw, "delete", fixture.protectedFile).status, 0);
      yield* rw.writeBack;
      assert.strictEqual(yield* fs.readFileString(fixture.workspaceWrite), "written");
      assert.strictEqual(yield* fs.readFileString(fixture.protectedFile), "private-fixture\n");
      const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
      const server = yield* runtime.startOpenCodeServerProcess({
        binaryPath: fixture.binaryPath,
        directory: fixture.cwd,
        port: 4096,
        environment: fixture.environment,
        trialSandbox: { ...ro, goCredential: Redacted.make("go-fixture") },
        verify: () => Effect.succeed("2.0.0"),
      });
      assert.strictEqual(server.version, "2.0.0");
    }).pipe(
      Effect.provide(
        OpenCodeRuntime.layer.pipe(
          Layer.provide(OpenCodeServerLedger.layerTest),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
  "refuses protected writes, renames, links, mode changes, and deletions without applying safe edits",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      for (const operation of ["write", "rename", "symlink", "mode", "delete"] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
            const run = (...args: string[]) => runSandbox(trial, fixture.environment, ...args);
            assert.strictEqual(run("write", fixture.workspaceWrite).status, 0);
            const protectedParent = NodePath.dirname(fixture.protectedFile);
            const args =
              operation === "rename" || operation === "symlink"
                ? [NodePath.join(fixture.cwd, "source.txt"), fixture.protectedFile]
                : [operation === "write" ? fixture.protectedFile : protectedParent];
            const attempt = run(operation, ...args);
            assert.strictEqual(attempt.status, 0, attempt.stderr);
            const rejected = yield* trial.writeBack.pipe(Effect.flip);
            assert.match(rejected.detail, /protected or omitted path|ancestor of a protected path/);
            assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
            assert.strictEqual(
              yield* fs.readFileString(fixture.protectedFile),
              "private-fixture\n",
            );
          }),
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
  "admits a task with unrelated protected files and rejects references in its own inputs",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-ro" });
      const claim = 'Lead claim: {"repo":"owner/project","paths":["owner/project:source.txt"]}';
      yield* trial.checkInputs(`${claim}\nRead source.txt.`, []);
      for (const [prompt, attachments] of [
        [claim.replace("source.txt", "nested/.env.prod"), []],
        [claim.replace("owner/project", "tehss1/uit-router"), []],
        [`${claim}\nInspect extras/.nested/private.txt.`, []],
        [claim, ["private.env"]],
      ] as const) {
        const rejected = yield* trial.checkInputs(prompt, attachments).pipe(Effect.flip);
        assert.match(rejected.detail, /protected/);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
  "rejects an allowed-path output symlink to a protected file or outside the worktree",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const link = NodePath.join(fixture.cwd, "output-link");
      yield* fs.writeFileString(fixture.outsideWrite, "outside-fixture\n");
      for (const target of [
        NodePath.relative(fixture.cwd, fixture.protectedFile),
        fixture.outsideWrite,
      ]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
            const run = (...args: string[]) => runSandbox(trial, fixture.environment, ...args);
            assert.strictEqual(run("write", fixture.workspaceWrite).status, 0);
            const attempt = run("symlink", target, link);
            assert.strictEqual(attempt.status, 0, attempt.stderr);
            const refused = yield* trial.writeBack.pipe(Effect.flip);
            assert.include(refused.detail, "output contains a symlink");
            assert.isFalse(yield* fs.exists(link));
            assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
            assert.strictEqual(
              yield* fs.readFileString(fixture.protectedFile),
              "private-fixture\n",
            );
            assert.strictEqual(yield* fs.readFileString(fixture.outsideWrite), "outside-fixture\n");
          }),
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
  "refuses write-back when the real worktree changed during the trial",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
      assert.strictEqual(
        runSandbox(trial, fixture.environment, "write", fixture.workspaceWrite).status,
        0,
      );
      const edited = NodePath.join(fixture.cwd, "source.txt");
      yield* fs.writeFileString(edited, "external change\n");
      const refused = yield* trial.writeBack.pipe(Effect.flip);
      assert.include(refused.detail, "task worktree changed");
      assert.strictEqual(yield* fs.readFileString(edited), "external change\n");
      assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "refuses a shared project root before spawning",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const refused = yield* Sandbox.prepare({
        ...fixture,
        cwd: NodePath.dirname(fixture.cwd),
        mode: "opencode-trial-rw-sandbox",
      }).pipe(Effect.flip);
      assert.match(refused.message, /^OpenCode trial sandbox setup refused:/);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
  "refuses a protected repository cloned under an ordinary worktree name",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      git(fixture.cwd, "remote", "add", "origin", "git@github.com:tehss1/uit-router.git");
      const refused = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-ro" }).pipe(
        Effect.flip,
      );
      assert.include(refused.message, "exclude protected repositories");
    }).pipe(Effect.provide(NodeServices.layer)),
);
