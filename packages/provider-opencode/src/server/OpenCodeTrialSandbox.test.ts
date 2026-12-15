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
  const sibling = NodePath.join(worktreesRoot, "project", "sibling", "source.txt");
  const config = NodePath.join(home, ".config", "uit-agent", "config.json");
  const otherCredential = NodePath.join(home, ".ssh", "test_key");
  const homeFile = NodePath.join(home, "private.txt");
  const protectedFile = NodePath.join(cwd, "nested", ".env.prod");
  const protectedDirectory = NodePath.join(cwd, "policies", "routing.md");
  const files = [homeFile, config, sibling, otherCredential, protectedFile, protectedDirectory];
  for (const file of files) {
    yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, "private-fixture\n");
  }
  yield* fs.writeFileString(
    NodePath.join(cwd, ".git"),
    "gitdir: /unused/fixture.git/worktrees/current\n",
  );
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
    files: [...files, NodePath.join(cwd, "outside-link")],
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
        NodeChildProcess.spawnSync(sandbox.command, [...sandbox.argv, ...args], {
          env: fixture.environment,
          input: Sandbox.launchInput("go-fixture", "transport-fixture"),
          encoding: "utf8",
        });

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
        assert.notStrictEqual(run(sandbox, "write", fixture.files[4]!).status, 0);
        assert.notStrictEqual(run(sandbox, "write", "/usr/local/escape").status, 0);
      }
      assert.notStrictEqual(run(ro, "write", fixture.workspaceWrite).status, 0);
      const write = run(rw, "write", fixture.workspaceWrite);
      assert.strictEqual(write.status, 0, write.stderr);
      const fs = yield* FileSystem.FileSystem;
      assert.strictEqual(yield* fs.readFileString(fixture.workspaceWrite), "written");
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
