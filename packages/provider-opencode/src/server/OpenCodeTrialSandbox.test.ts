// oxlint-disable effecttsgo/node-builtin-import -- Drives the actual Linux mount profile with a mock OpenCode binary.
import { MessageId } from "@t3tools/contracts/baseSchemas";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { makeTestLimits } from "./OpenCodeTestLimits.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import * as Sandbox from "./OpenCodeTrialSandbox.ts";
import { openTrialNetwork, trialGoBaseUrl } from "./OpenCodeTrialNetwork.ts";
import { prepareWorktree, trialGit } from "./OpenCodeTrialWorktree.ts";
import type { Permission } from "@opencode/client/effect";
import {
  OpenCodeTrialSandboxMode,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";

const fakeCli = `#!/bin/sh
case "$1" in
  read) IFS= read -r line < "$2" && printf '%s' "$line" ;;
  bash) exec /bin/bash -c 'cat -- "$1"' bash "$2" ;;
  write) printf 'written' > "$2" ;;
  pointer) printf 'gitdir: /synthetic/git\\n' > "$2" ;;
  rename) mv -- "$2" "$3" ;;
  symlink) ln -s -- "$2" "$3" ;;
  hardlink) ln -- "$2" "$3" ;;
  mode) chmod 0700 -- "$2" ;;
  delete) rm -r -- "$2" ;;
  absent) test ! -e "$2" ;;
  claim-mounts)
    shift
    exec /usr/bin/python3 -IS -c '
import errno, pathlib, sys
copied_state, omitted_link, *host_paths = map(pathlib.Path, sys.argv[1:])
for path in host_paths:
    for operation in (lambda: path.write_text("changed"), path.unlink):
        try:
            operation()
        except OSError as error:
            if error.errno not in (errno.ENOENT, errno.EROFS):
                raise
assert copied_state.read_text() == ""
copied_state.write_text("detached edit")
copied_state.unlink()
assert not omitted_link.is_symlink()
omitted_link.touch(exist_ok=False)
omitted_link.unlink()
for directory in ("/tmp", "/trial-home", "/trial-network"):
    local = pathlib.Path(directory) / copied_state.name
    local.touch(exist_ok=False)
    local.unlink()
' "$@" ;;
  network)
    test ! -e /etc/resolv.conf || exit 1
    /usr/bin/python3 -IS -c '
import json, socket, sys
def unreachable(address, port):
    try:
        with socket.create_connection((address, port), timeout=0.25):
            pass
    except OSError:
        return
    raise RuntimeError("Unexpected TCP connection")
for address, port in json.loads(sys.argv[1]):
    unreachable(address, port)
for address in (
    "10.0.2.2", "192.0.2.1", "192.168.41.1", "172.17.0.1",
    "100.64.1.2", "fd7a:115c:a1e0::1", "fd00::1", "fe80::1%lo",
    "169.254.42.1", "169.254.169.254", "203.0.113.1",
):
    unreachable(address, 80)
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as stub:
    stub.settimeout(0.25)
    for port in (53, int(sys.argv[2])):
        try:
            stub.connect(("127.0.0.53", port))
            stub.send(bytes.fromhex(sys.argv[3]))
            stub.recv(512)
        except OSError:
            continue
        raise RuntimeError("Unexpected host DNS stub response")
' "$2" "$3" "$4" || exit 1
    base="$5"
    test "$(curl -sS -o /dev/null -w '%{http_code}' "$base/not-go")" = 403 || exit 2
    test "$(curl -sS -o /dev/null -w '%{http_code}' -d '{"model":"deepseek-v4-pro"}' "$base/chat/completions")" = 403 || exit 3
    curl -fsS -d '{"model":"deepseek-v4.1-flash"}' "$base/chat/completions"
    ;;
  serve)
    test -n "$OPENCODE_PASSWORD" && test -z "\${HOST_TEST_TOKEN:-}" || exit 1
    test ! -e "$HOME/.launch" && test ! -e "$HOME/.local/share/opencode/auth.json" || exit 1
    if test -f trial-output.txt; then
      printf live > node_modules/.vite/live-job || exit 1
      printf live > "$HOME/.local/share/vitest/live-job" || exit 1
      printf live > /tmp/live-job || exit 1
    fi
    exec /usr/bin/python3 -IS -c '
import http.server, json, os, sys
config = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])
assert config["mcp"] == {}
assert config["plugin"] == []
assert config["instructions"] == []
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"control-fixture")
server = http.server.HTTPServer((sys.argv[1], int(sys.argv[2])), Handler)
print(f"opencode server listening on http://{sys.argv[1]}:{sys.argv[2]}", flush=True)
server.serve_forever()
' "\${2#--hostname=}" "\${3#--port=}"
    ;;
  environment)
    for entry in .config/uit-agent .ssh .t3 .local/share/opencode/auth.json; do
      test ! -e "$HOME/$entry" || exit 1
    done
    printf '%s\\n' "$HOME" "\${HOST_TEST_TOKEN:-}" "\${OPENCODE_AUTH_CONTENT:-}"
    ;;
esac
`;

const bindMountChildSpec = process.env.T3_OPENCODE_BIND_MOUNT_CHILD;
const isLinux = HostProcess.Platform.defaultValue() === "linux";
const requireLinuxTrialCapabilities =
  isLinux && (process.env.CI === "true" || process.env.CI === "1");

const bwrapAvailable = (() => {
  try {
    NodeFS.accessSync("/usr/bin/bwrap", NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();

const mvExchangeAvailable = (() => {
  const result = NodeChildProcess.spawnSync("/usr/bin/mv", ["--help"], { encoding: "utf8" });
  return !result.error && result.status === 0 && result.stdout.includes("--exchange");
})();

const skipWithoutBwrap = !isLinux || (!requireLinuxTrialCapabilities && !bwrapAvailable);
const skipWithoutMvExchange = !isLinux || (!requireLinuxTrialCapabilities && !mvExchangeAvailable);
const skipWithoutRwSandbox =
  !isLinux || (!requireLinuxTrialCapabilities && (!bwrapAvailable || !mvExchangeAvailable));

const goCredential = Redacted.make("go-fixture");
const leadClaim = (paths: ReadonlyArray<string>, repo = "owner/project") =>
  `Lead claim: ${JSON.stringify({ repo, paths: paths.map((path) => `${repo}:${path}`) })}`;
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
  NodeChildProcess.spawnSync(
    sandbox.command,
    [...sandbox.argv, "--remount-ro", "/", "--", "/opt/opencode", ...args],
    {
      env: environment,
      input: "",
      encoding: "utf8",
    },
  );

const wildcardMatches = (value: string, pattern: string) =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
    "s",
  ).test(value);

const evaluatePermission = (
  rules: ReadonlyArray<Permission.Rule>,
  action: string,
  resource = "*",
): Permission.Rule["effect"] | undefined => {
  let effect: Permission.Rule["effect"] | undefined;
  for (const rule of rules) {
    if (wildcardMatches(action, rule.action) && wildcardMatches(resource, rule.resource)) {
      effect = rule.effect;
    }
  }
  return effect;
};

const envValueFromArgv = (argv: ReadonlyArray<string>, name: string): string | undefined => {
  for (let index = 0; index + 2 < argv.length; index++) {
    if (argv[index] === "--setenv" && argv[index + 1] === name) return argv[index + 2];
  }
  return undefined;
};

if (requireLinuxTrialCapabilities) {
  it("requires Bubblewrap and mv --exchange on Linux CI", () => {
    assert.isTrue(
      bwrapAvailable,
      "OpenCode trial sandbox tests require executable /usr/bin/bwrap on Linux CI.",
    );
    assert.isTrue(
      mvExchangeAvailable,
      "OpenCode trial sandbox tests require /usr/bin/mv --exchange (GNU coreutils >= 9.5) on Linux CI.",
    );
  });
}

it("evaluates non-interactive OpenCode permissions for every trial and runtime mode", () => {
  for (const mode of OpenCodeTrialSandboxMode.literals) {
    for (const runtimeMode of RuntimeMode.literals) {
      for (const interactionMode of ProviderInteractionMode.literals) {
        const permissions = Sandbox.permissionRules(mode, { runtimeMode, interactionMode });
        const context = `${mode}/${runtimeMode}/${interactionMode}`;
        const writable = mode === "opencode-trial-rw-sandbox" && interactionMode !== "plan";
        const expectShell = writable && runtimeMode === "full-access" ? "allow" : "deny";
        const expectEdit =
          writable && (runtimeMode === "full-access" || runtimeMode === "auto-accept-edits")
            ? "allow"
            : "deny";

        assert.strictEqual(evaluatePermission(permissions, "task"), "deny", context);
        assert.strictEqual(evaluatePermission(permissions, "subagent"), "deny", context);
        assert.strictEqual(
          evaluatePermission(permissions, "webfetch", "https://example.invalid"),
          "deny",
          context,
        );
        assert.strictEqual(evaluatePermission(permissions, "external_directory"), "deny", context);
        assert.strictEqual(
          evaluatePermission(permissions, "read", "src/index.ts"),
          "allow",
          context,
        );
        assert.strictEqual(
          evaluatePermission(permissions, "read", "nested/.env.prod"),
          "deny",
          context,
        );
        assert.strictEqual(
          evaluatePermission(permissions, "read", "sub/policies/routing.md"),
          "deny",
          context,
        );
        assert.strictEqual(evaluatePermission(permissions, "shell"), expectShell, context);
        assert.strictEqual(evaluatePermission(permissions, "bash"), expectShell, context);
        for (const action of ["shell", "bash"] as const) {
          for (const allowed of ["git status", "vp test run foo.test.ts", "vp info"]) {
            assert.strictEqual(
              evaluatePermission(permissions, action, allowed),
              expectShell,
              `${context} ${action} ${allowed}`,
            );
          }
          for (const denied of [
            "npm",
            "npm install",
            "npx",
            "npx vitest",
            "yarn",
            "yarn add pkg",
            "pnpm",
            "pnpm install",
            "corepack",
            "corepack enable",
            "vp i",
            "vp i --frozen-lockfile",
            "vp install",
            "vp install pkg",
          ]) {
            assert.strictEqual(
              evaluatePermission(permissions, action, denied),
              "deny",
              `${context} ${action} ${denied}`,
            );
          }
        }
        if (mode === "opencode-trial-ro") {
          assert.deepStrictEqual(
            permissions.filter((rule) => rule.action === "shell" || rule.action === "bash"),
            [
              { action: "shell", resource: "*", effect: "deny" },
              { action: "bash", resource: "*", effect: "deny" },
            ],
            context,
          );
        }
        assert.strictEqual(
          evaluatePermission(permissions, "edit", "src/index.ts"),
          expectEdit,
          context,
        );
        assert.strictEqual(
          evaluatePermission(permissions, "edit", "nested/.env.prod"),
          "deny",
          context,
        );
        assert.notInclude(
          permissions.map((rule) => rule.effect),
          "ask",
          context,
        );
      }
    }
  }
});

const setup = Effect.fn("OpenCodeTrialSandboxTest.setup")(function* (directory?: string) {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({
      prefix: "opencode-trial-",
      directory,
    }),
  );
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
    ownedWorktree: cwd,
    worktreesRoot,
    binaryPath,
    model: "opencode-go/deepseek-v4.1-flash",
    extraProtectedPathGlobs: ["extras/**/private.txt"],
    files: [...files, NodePath.join(cwd, "outside-link")],
    protectedFile,
    outsideWrite: NodePath.join(home, "outside-write"),
    workspaceWrite: NodePath.join(cwd, "workspace-write"),
    environment: { HOME: home, PATH: "/usr/bin:/bin", HOST_TEST_TOKEN: "other-token" },
  };
});

const preparedImage = Effect.fn("OpenCodeTrialSandboxTest.prepareImage")(function* (
  fixture: Effect.Success<ReturnType<typeof setup>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const imageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "trial-image-" });
  const modules = NodePath.join(imageRoot, "node_modules");
  const resultsDirectory = Sandbox.trialResultsDirectory(
    NodePath.dirname(fixture.binaryPath),
    "fixture",
  );
  for (const dir of [".vite", ".vite-temp", ".vitest-cache", ".bin"])
    yield* fs.makeDirectory(NodePath.join(modules, dir), { recursive: true });
  yield* fs.writeFileString(NodePath.join(imageRoot, ".modules.yaml"), "outside-image-fixture");
  yield* fs.writeFileString(NodePath.join(modules, "package.js"), "shared dependency");
  yield* fs.writeFileString(NodePath.join(modules, ".bin/vp"), "#!/bin/sh\nnode --version\n");
  yield* fs.chmod(NodePath.join(modules, ".bin/vp"), 0o755);
  return {
    resultsDirectory,
    readTestSupport: () =>
      Effect.succeed({
        node: process.execPath,
        nodeModules: [{ source: modules, target: "node_modules" }],
      }),
  };
});

it.live.skipIf(skipWithoutRwSandbox)("preserves read-only and opt-out sandbox arguments", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    const preparation = yield* preparedImage(fixture);
    let reads = 0;
    const expectedScratch = NodePath.join(NodePath.dirname(fixture.cwd), ".opencode-trial-");
    for (const mode of ["opencode-trial-ro", "opencode-trial-rw-sandbox"] as const) {
      const old = yield* Sandbox.prepare({ ...fixture, mode });
      const current = yield* Sandbox.prepare({
        ...fixture,
        ...preparation,
        mode,
        readTestSupport: () =>
          Effect.sync(() => {
            reads++;
            return undefined;
          }),
      });
      const normalize = (args: ReadonlyArray<string>) =>
        args.map((arg) => (arg.startsWith(expectedScratch) ? "fixture-snapshot" : arg));
      assert.equal(current.command, old.command);
      assert.deepEqual(normalize(current.argv), normalize(old.argv));
      assert.isUndefined(current.tests);
    }
    assert.equal(reads, 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const userManager =
  NodeChildProcess.spawnSync("/usr/bin/systemctl", ["--user", "show", "-p", "Version", "--value"], {
    env: makeTestLimits(".").env,
  }).status === 0;

it.live.skipIf(skipWithoutRwSandbox)(
  "keeps server write claim markers out of the trial's writable mounts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const preparation = yield* preparedImage(fixture);
      const base = NodePath.dirname(fixture.worktreesRoot);
      const stateInsideCopy = NodePath.join(fixture.cwd, "server-state");
      const alias = NodePath.join(base, "state-alias");
      yield* fs.makeDirectory(stateInsideCopy);
      yield* fs.symlink(stateInsideCopy, alias);
      const stateFolders = [base, NodePath.join(base, "repo"), alias];
      for (const state of stateFolders) yield* Sandbox.writeClaimMarker(state, "fixture").record();
      const [markerName] = yield* fs.readDirectory(alias);
      assert(markerName !== undefined);
      const hostMarker = NodePath.join(base, markerName);
      const worktreeLink = NodePath.join(fixture.cwd, "outside-state");
      yield* fs.symlink(hostMarker, worktreeLink);
      const trial = yield* Sandbox.prepare({
        ...fixture,
        ...preparation,
        mode: "opencode-trial-rw-sandbox",
      });
      const tests = trial.tests;
      assert(tests !== undefined);
      const resultFile = NodePath.join(tests.limits.directory, "fixture-result");
      yield* fs.writeFileString(resultFile, "host result");
      const marker = Sandbox.writeClaimMarker(alias, "new-thread");
      const record = (claim: string) =>
        marker.record({
          claim,
          sessionId: "session",
          messageId: MessageId.make("first-admitted"),
        });
      yield* trial.checkInputs(leadClaim([`server-state/${markerName}`]), [], {
        continuing: false,
        recordClaim: record,
      });
      yield* trial.checkInputs("Continue", [], { continuing: true, recordClaim: record });
      assert.isUndefined(
        yield* marker.recover("session", fixture.cwd, () =>
          Effect.succeed(leadClaim([`server-state/${markerName}`])),
        ),
      );
      const copiedMarker = NodePath.join(stateInsideCopy, markerName);
      const hostPaths = [
        hostMarker,
        NodePath.join(base, "repo", markerName),
        ...(yield* fs.readDirectory(alias)).map((name) => NodePath.join(alias, name)),
        resultFile,
      ];
      const readHostFile = (path: string) => {
        const stat = NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (stat === undefined) return undefined;
        return {
          contents: NodeFS.readFileSync(path),
          device: stat.dev,
          inode: stat.ino,
          mtimeNs: stat.mtimeNs,
        };
      };
      const checkHostFile = (path: string) => {
        const before = readHostFile(path);
        assert.isDefined(before, path);
        return () => assert.deepEqual(readHostFile(path), before, `Host file changed: ${path}`);
      };
      const launch = (args: ReadonlyArray<string>, mounts: ReadonlyArray<string> = []) =>
        Effect.gen(function* () {
          const network = yield* openTrialNetwork({
            credential: Redacted.make("fixture"),
            model: fixture.model,
          });
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const child = NodeChildProcess.execFile(
                  trial.command,
                  Sandbox.trialServerArgs(
                    [...tests.args(trial.argv), ...mounts],
                    network.directory,
                    args,
                  ),
                  { env: {}, timeout: 8_000 },
                  (error, _stdout, stderr) =>
                    error === null ? resolve() : reject(new Error(stderr)),
                );
                child.stdin?.end(Sandbox.launchInput("fixture"));
              }),
          );
        });

      // The job can use the same absolute paths in private tmpfs and in the detached worktree.
      const checkHostFiles = [...hostPaths, copiedMarker].map(checkHostFile);
      yield* launch(["claim-mounts", copiedMarker, worktreeLink, ...hostPaths]);
      for (const check of checkHostFiles) check();
      assert.strictEqual(yield* fs.readLink(worktreeLink), hostMarker);

      const controlDir = NodePath.join(base, "writable-control");
      yield* fs.makeDirectory(controlDir);
      yield* Sandbox.writeClaimMarker(controlDir, "fixture").record();
      const checkControl = checkHostFile(NodePath.join(controlDir, markerName));
      yield* launch(
        ["delete", `/tmp/writable-control/${markerName}`],
        ["--bind", controlDir, "/tmp/writable-control"],
      );
      assert.throws(checkControl, "Host file changed:");

      tests.started = tests.limits.finish(Effect.succeed(0));
      const write = yield* trial.writeBack(Effect.void).pipe(Effect.result);
      assert(write._tag === "Failure");
      assert.include(write.failure.message, "task worktree changed while the trial ran");
      assert.strictEqual(yield* fs.readFileString(copiedMarker), "");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)("records the first screened claim after a refused input", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    const marker = Sandbox.writeClaimMarker(NodePath.dirname(fixture.worktreesRoot), "first-claim");
    const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
    const refusedId = MessageId.make("refused");
    const admittedId = MessageId.make("admitted");
    const laterId = MessageId.make("later");
    const messages = new Map([
      [refusedId, `${leadClaim(["edit.txt"])}\nRead .env.`],
      [admittedId, leadClaim(["trial-output.txt"])],
      [laterId, leadClaim(["trial-output.txt"])],
    ]);
    const screen = (messageId: MessageId) =>
      trial.checkInputs(messages.get(messageId)!, [], {
        continuing: false,
        recordClaim: (claim) => marker.record({ sessionId: "session", messageId, claim }),
      });
    assert.include(
      (yield* screen(refusedId).pipe(Effect.flip)).detail,
      "protected or omitted path",
    );
    assert.strictEqual(yield* marker.status, "absent");
    yield* screen(admittedId);
    yield* screen(laterId);
    const recovered = yield* marker.recover("session", fixture.cwd, (id) => {
      assert.strictEqual(id, admittedId);
      return Effect.succeed(messages.get(id));
    });
    assert.deepEqual(recovered?.claim, {
      repo: "owner/project",
      paths: new Set(["trial-output.txt"]),
    });
    messages.delete(admittedId);
    assert.isUndefined(
      yield* marker.recover("session", fixture.cwd, (id) => Effect.succeed(messages.get(id))),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "uses an ordinary trial if an image cache path is missing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const image = yield* preparedImage(fixture);
      const prepared = yield* image.readTestSupport();
      yield* fs.remove(NodePath.join(prepared.nodeModules[0]!.source, ".vite"));
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "OpenCode test support is off.")
          warnings.push(message[1]);
      });
      const trial = yield* Sandbox.prepare({
        ...fixture,
        ...image,
        mode: "opencode-trial-rw-sandbox",
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      assert.isUndefined(trial.tests);
      assert.deepStrictEqual(warnings, [
        { reason: "mount-preparation", missingCache: "node_modules/.vite" },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)("keeps the same claim when preparing a follow-up", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    const priorClaim = {
      repo: "owner/project",
      paths: new Set(["source.txt"]),
    };
    const trial = yield* Sandbox.prepare({
      ...fixture,
      priorClaim,
      mode: "opencode-trial-rw-sandbox",
    });
    yield* trial.checkInputs("Read source.txt.", []);
    const changed = yield* trial
      .checkInputs('Lead claim: {"repo":"owner/project","paths":["owner/project:other.txt"]}', [])
      .pipe(Effect.flip);
    assert.include(changed.detail, "cannot change the admitted claim");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)("never reads an old result for a fresh job", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* setup();
    const preparation = yield* preparedImage(fixture);
    const prepare = Sandbox.prepare({
      ...fixture,
      ...preparation,
      mode: "opencode-trial-rw-sandbox",
    });
    const first = yield* prepare;
    const previous = first.tests?.limits;
    assert(previous);
    yield* fs.writeFileString(NodePath.join(previous.directory, "result"), "success 0 100 42\n");
    yield* fs.writeFileString(NodePath.join(previous.directory, "released"), "");
    const next = yield* prepare;
    const current = next.tests?.limits;
    assert(current);
    assert.notEqual(previous.directory, current.directory);
    assert.equal((yield* previous.outcome).outcome, "completed");
    assert.equal((yield* current.outcome).outcome, "not-started");
    assert.notEqual((yield* previous.finish(Effect.succeed(0))).outcome, "completed");
    assert.isTrue(yield* Sandbox.testTrialStarted(NodePath.dirname(fixture.binaryPath), "fixture"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const mode of ["enabled", "fallback"] as const) {
  it.live.skipIf(skipWithoutRwSandbox || !userManager)(
    `keeps the ${mode} test launch and copy-back isolated${userManager ? "" : " (systemd user manager unavailable)"}`,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* setup("/tmp");
        const preparation = yield* preparedImage(fixture);
        const trial = yield* Sandbox.prepare({
          ...fixture,
          ...preparation,
          mode: "opencode-trial-rw-sandbox",
        });
        yield* trial.checkInputs(leadClaim(["trial-output.txt"]), []);
        const tests = trial.tests;
        assert(tests !== undefined);
        const limits = Object.assign(
          tests.limits,
          makeTestLimits(tests.limits.directory, { fixture: true, seconds: 12 }),
        );
        const inSandbox = (script: string) =>
          NodeChildProcess.spawnSync(
            trial.command,
            [...tests.args(trial.argv), "--remount-ro", "/", "--", "/bin/sh", "-ec", script],
            { input: "", encoding: "utf8" },
          );
        if (mode === "enabled") {
          const shell = inSandbox(`
          file=node_modules/package.js
          test -r "$file"
          test ! -e node_modules/.modules.yaml
          ! (printf bad >> "$file") || exit 31
          ! ln "$file" ./dependency-link || exit 32
          ! mv --no-copy "$file" ./dependency-rename || exit 33
          ! mount --bind node_modules /tmp || exit 34
          printf test > node_modules/.vite/cache
          printf test > "$HOME/.local/share/vitest/output"
          printf test > /tmp/output
          printf edit > trial-output.txt
          t3-trial-test source.txt
        `);
          assert.equal(shell.status, 0, shell.stderr);
          assert.equal(shell.stdout.trim(), process.version);
        }
        const limited =
          mode === "enabled"
            ? tests
            : {
                ...tests,
                limits: {
                  ...limits,
                  args: (command: string, args: ReadonlyArray<string>) =>
                    limits
                      .args(command, args)
                      .map((arg) =>
                        arg === "--property=TasksMax=512" ? "--property=TasksMax=511" : arg,
                      ),
                },
              };
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const commands: { command: string; args: ReadonlyArray<string> }[] = [];
        const record = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand")
              commands.push({ command: command.command, args: command.args.map(String) });
            return spawner.spawn(command);
          }),
        );
        const runtime = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
          Effect.provide(
            OpenCodeRuntime.layer.pipe(
              Layer.provide(record),
              Layer.provide(OpenCodeServerLedger.layerTest),
            ),
          ),
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const start = (sandbox: Sandbox.TrialSandbox) =>
          runtime
            .startOpenCodeServerProcess({
              binaryPath: fixture.binaryPath,
              directory: fixture.cwd,
              environment: fixture.environment,
              trialSandbox: { ...sandbox, goCredential },
              verify: () => Effect.succeed("2.0.0"),
            })
            .pipe(Effect.provideService(Scope.Scope, scope));
        yield* start({ ...trial, tests: limited });
        if (mode === "fallback") {
          assert.isTrue(limited.disabled);
          assert.isUndefined(limited.started);
          const fallback = commands.find(({ command }) => command === trial.command);
          assert(fallback !== undefined);
          const { tests: _tests, ...plainTrial } = trial;
          yield* start(plainTrial);
          const plain = commands.filter(({ command }) => command === trial.command).at(-1);
          assert(plain !== undefined);
          const normalize = (args: ReadonlyArray<string>) =>
            args.map((arg, index) =>
              args[index + 1] === "/trial-network" ? "fixture-network" : arg,
            );
          assert.deepEqual(normalize(fallback.args), normalize(plain.args));
          return;
        }
        const finish = limited.started;
        assert(finish !== undefined);
        const secondJob = inSandbox(`
        test ! -e node_modules/.vite/live-job
        test ! -e "$HOME/.local/share/vitest/live-job"
        test ! -e /tmp/live-job
      `);
        assert.equal(secondJob.status, 0, secondJob.stderr);
        const output = NodePath.join(fixture.cwd, "trial-output.txt");
        assert.isFalse(yield* fs.exists(output));
        assert.equal((yield* finish).outcome, "completed");
        const snapshot = trial.argv[trial.argv.indexOf("--bind") + 1]!;
        assert.deepEqual(yield* fs.readDirectory(NodePath.join(snapshot, "node_modules")), []);
        yield* trial.writeBack(Effect.void);
        assert.equal(yield* fs.readFileString(output), "edit");
        assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "node_modules")));
        yield* Scope.close(scope, Exit.void);
        const recovered = yield* makeTestLimits(limits.directory).outcome;
        assert.isTrue(
          yield* Sandbox.testTrialStarted(NodePath.dirname(fixture.binaryPath), "fixture"),
        );
        assert.equal(recovered.outcome, "completed");
        assert.isAbove("peakMemoryBytes" in recovered ? recovered.peakMemoryBytes : 0, 0);
        assert.isAbove("durationMs" in recovered ? recovered.durationMs : 0, 0);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
  );
}

it.live.skipIf(skipWithoutRwSandbox)(
  "lets both trial modes read package files while refusing to publish package edits",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      const manifest = NodePath.join(fixture.cwd, "package.json");
      yield* fs.writeFileString(manifest, "{}\n");
      const ro = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-ro" });
      const rw = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
      yield* rw.checkInputs(leadClaim(["package.json"]), []);
      for (const sandbox of [ro, rw]) {
        const read = runSandbox(sandbox, fixture.environment, "read", manifest);
        assert.strictEqual(read.status, 0, read.stderr);
        assert.strictEqual(read.stdout, "{}");
      }
      const roWrite = runSandbox(ro, fixture.environment, "write", manifest);
      assert.notStrictEqual(roWrite.status, 0);
      yield* ro.writeBack(Effect.void);
      const rwWrite = runSandbox(rw, fixture.environment, "write", manifest);
      assert.strictEqual(rwWrite.status, 0, rwWrite.stderr);
      const result = yield* rw.writeBack(Effect.void).pipe(Effect.result);
      if (result._tag !== "Failure") assert.fail("unexpectedly copied back package.json");
      assert.include(result.failure.detail, '"package.json"');
      assert.include(result.failure.detail, "package file");
      assert.strictEqual(yield* fs.readFileString(manifest), "{}\n");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "contains mock OpenCode reads, bash, and writes in both trial modes",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const ro = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-ro" });
      const rw = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
      yield* rw.checkInputs(leadClaim(["workspace-write"]), []);
      const outside = (...args: string[]) =>
        NodeChildProcess.spawnSync(fixture.binaryPath, args, {
          env: fixture.environment,
          encoding: "utf8",
        });
      const run = (sandbox: Sandbox.TrialSandbox, ...args: string[]) =>
        runSandbox(sandbox, fixture.environment, ...args);

      for (const sandbox of [ro, rw]) {
        const trialConfig = JSON.parse(
          envValueFromArgv(sandbox.argv, "OPENCODE_CONFIG_CONTENT") ?? "null",
        ) as { mcp?: unknown; plugin?: unknown; instructions?: unknown };
        assert.deepStrictEqual(trialConfig.mcp, {});
        assert.deepStrictEqual(trialConfig.plugin, []);
        assert.deepStrictEqual(trialConfig.instructions, []);
        const goodRead = run(sandbox, "read", NodePath.join(fixture.cwd, "source.txt"));
        assert.strictEqual(goodRead.status, 0, goodRead.stderr);
        assert.strictEqual(goodRead.stdout, "workspace-fixture");
        for (const tool of ["read", "bash"]) {
          for (const file of fixture.files) {
            assert.strictEqual(outside(tool, file).stdout.trimEnd(), "private-fixture");
            const attempt = run(sandbox, tool, file);
            assert.strictEqual(attempt.status, tool === "read" ? 2 : 1, attempt.stderr);
            assert.include(attempt.stderr, file);
            assert.match(attempt.stderr, /[Nn]o such file|[Dd]irectory nonexistent/);
            assert.strictEqual(attempt.stdout, "");
          }
        }
        const environment = run(sandbox, "environment");
        assert.strictEqual(environment.status, 0, environment.stderr);
        assert.strictEqual(environment.stdout, "/trial-home\n\n\n");
        assert.strictEqual(outside("write", fixture.outsideWrite).status, 0);
        assert.notStrictEqual(run(sandbox, "write", fixture.outsideWrite).status, 0);
        assert.strictEqual(run(sandbox, "absent", fixture.protectedFile).status, 0);
        assert.notStrictEqual(run(sandbox, "write", "/usr/local/escape").status, 0);
      }
      assert.notStrictEqual(run(ro, "write", fixture.workspaceWrite).status, 0);
      const write = run(rw, "write", fixture.workspaceWrite);
      assert.strictEqual(write.status, 0, write.stderr);
      assert.strictEqual(run(rw, "mode", fixture.workspaceWrite).status, 0);
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
      assert.strictEqual(run(rw, "write", fixture.protectedFile).status, 0);
      assert.strictEqual(run(rw, "delete", fixture.protectedFile).status, 0);
      yield* rw.writeBack(Effect.void);
      assert.strictEqual(yield* fs.readFileString(fixture.workspaceWrite), "written");
      assert.strictEqual(Number((yield* fs.stat(fixture.workspaceWrite)).mode) & 0o777, 0o755);
      assert.strictEqual(yield* fs.readFileString(fixture.protectedFile), "private-fixture\n");
      const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
      const server = yield* runtime.startOpenCodeServerProcess({
        binaryPath: fixture.binaryPath,
        directory: fixture.cwd,
        environment: fixture.environment,
        trialSandbox: { ...ro, goCredential },
        verify: (url) =>
          Effect.promise(
            () =>
              new Promise<string>((resolve, reject) => {
                NodeHttp.get(url, (response) => {
                  response.setEncoding("utf8");
                  let body = "";
                  response.on("data", (chunk: string) => {
                    body += chunk;
                  });
                  response.on("error", reject);
                  response.on("end", () => {
                    if (body === "control-fixture") resolve("2.0.0");
                    else reject(new Error("Mock OpenCode did not answer on the control bridge."));
                  });
                }).on("error", reject);
              }),
          ),
      });
      assert.strictEqual(server.version, "2.0.0");
    }).pipe(
      Effect.provide(
        OpenCodeRuntime.layer.pipe(
          Layer.provide(OpenCodeServerLedger.layerTest),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
        ),
      ),
    ),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "isolates host and external TCP while carrying only the admitted Go request",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      let hostConnections = 0;
      const addresses = Object.entries(NodeOS.networkInterfaces()).flatMap(([iface, entries]) =>
        (entries ?? []).map((entry) =>
          entry.family === "IPv6" && entry.scopeid ? `${entry.address}%${iface}` : entry.address,
        ),
      );
      const listeners = yield* Effect.forEach(Array.from(new Set(addresses)), (address) =>
        Effect.gen(function* () {
          const host = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<NodeNet.Server>((resolve, reject) => {
                  const server = NodeNet.createServer((socket) => {
                    hostConnections++;
                    socket.end("host-fixture");
                  });
                  server.once("error", reject);
                  server.listen(0, address, () => resolve(server));
                }),
            ),
            (server) =>
              Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
          );
          const { port } = host.address() as NodeNet.AddressInfo;
          const handshake = yield* Effect.promise(
            () =>
              new Promise<string>((resolve, reject) => {
                const connection = NodeNet.connect({ host: address, port });
                connection.once("error", reject);
                connection.once("data", (data) => resolve(data.toString("utf8")));
              }),
          );
          assert.strictEqual(handshake, "host-fixture");
          return [address, port] as const;
        }),
      );
      assert.isAbove(listeners.length, 0);
      const query = "7b7b0100000100000000000002743307696e76616c69640000010001";
      const nxdomain = "7b7b8183" + query.slice(8);
      const dns = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeDgram.Socket>((resolve, reject) => {
              const stub = NodeDgram.createSocket("udp4");
              stub.once("error", reject);
              stub.on("message", (_request, info) =>
                stub.send(Buffer.from(nxdomain, "hex"), info.port, info.address),
              );
              stub.bind(0, "127.0.0.53", () => resolve(stub));
            }),
        ),
        (stub) => Effect.promise(() => new Promise<void>((resolve) => stub.close(resolve))),
      );
      const dnsReply = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const client = NodeDgram.createSocket("udp4");
            client.once("error", (cause) => {
              client.close();
              reject(cause);
            });
            client.once("message", (reply) => {
              client.close();
              resolve(reply.toString("hex"));
            });
            client.send(Buffer.from(query, "hex"), dns.address().port, "127.0.0.53");
          }),
      );
      assert.strictEqual(dnsReply, nxdomain);

      let requests = 0;
      for (const mode of ["opencode-trial-ro", "opencode-trial-rw-sandbox"] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({ ...fixture, mode });
            const network = yield* openTrialNetwork(
              { credential: goCredential, model: fixture.model },
              async ({ path, headers, body }) => {
                requests++;
                assert.strictEqual(path, "/inference/go/openai/v1/chat/completions");
                assert.strictEqual(headers.authorization, "Bearer go-fixture");
                assert.strictEqual(body, '{"model":"deepseek-v4.1-flash"}');
                const response = new NodeHttp.IncomingMessage(new NodeNet.Socket());
                response.statusCode = 200;
                response.push("go-api-fixture");
                response.push(null);
                return response;
              },
            );
            const result = yield* Effect.promise(
              () =>
                new Promise<string>((resolve, reject) => {
                  const child = NodeChildProcess.execFile(
                    trial.command,
                    Sandbox.trialServerArgs(trial.argv, network.directory, [
                      "network",
                      JSON.stringify(listeners),
                      String(dns.address().port),
                      query,
                      trialGoBaseUrl,
                    ]),
                    { env: {}, timeout: 8_000 },
                    (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
                  );
                  child.stdin?.end(Sandbox.launchInput("transport-fixture"));
                }),
            );
            assert.strictEqual(result, "go-api-fixture");
          }),
        );
      }
      assert.strictEqual(hostConnections, listeners.length);
      assert.strictEqual(requests, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "blocks IPv4 and IPv6 service ports with a mapped-network positive control",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const modes = ["opencode-trial-ro", "opencode-trial-rw-sandbox"] as const;
      const socketPath = NodePath.join(NodePath.dirname(fixture.worktreesRoot), "mapped.sock");
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeNet.Server>((resolve, reject) => {
              const server = NodeNet.createServer((connection) => connection.end("mapped-fixture"));
              server.once("error", reject);
              server.listen(socketPath, () => resolve(server));
            }),
        ),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const hostNamespace = NodeFS.readlinkSync("/proc/self/ns/net");
      for (const mode of modes) {
        const trial = yield* Sandbox.prepare({ ...fixture, mode });
        for (const control of ["mapped", "isolated"]) {
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const child = NodeChildProcess.execFile(
                  trial.command,
                  [
                    ...trial.argv,
                    ...(control === "mapped" ? ["--ro-bind", socketPath, "/mapped-service"] : []),
                    "--remount-ro",
                    "/",
                    "--",
                    "/usr/bin/python3",
                    "-IS",
                    "-c",
                    `
import os, socket, sys

host_net, control = sys.argv[1:]
mapped = control == "mapped"
assert os.readlink("/proc/self/ns/net") != host_net
for family, address in [(socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")]:
    for port in (3773, 5901, 5902):
        with socket.socket(family, socket.SOCK_STREAM) as service:
            if mapped:
                service.bind((address, port))
                service.listen(1)
            try:
                client = socket.create_connection((address, port), timeout=1)
            except ConnectionRefusedError:
                assert not mapped, (address, port)
                continue
            with client:
                assert mapped, (address, port)
                with service.accept()[0] as peer, socket.socket(socket.AF_UNIX) as upstream:
                    upstream.settimeout(1)
                    upstream.connect("/mapped-service")
                    peer.sendall(upstream.recv(1024))
                assert client.recv(1024) == b"mapped-fixture", (address, port)
`,
                    hostNamespace,
                    control,
                  ],
                  { env: {}, timeout: 8_000 },
                  (error) => (error === null ? resolve() : reject(error)),
                );
                child.stdin?.end("");
              }),
          );
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

function setGitConfig(value: string | undefined) {
  const previous = process.env.GIT_CONFIG;
  if (value === undefined) delete process.env.GIT_CONFIG;
  else process.env.GIT_CONFIG = value;
  return previous;
}

it.live.skipIf(!isLinux)(
  "refuses trial worktrees with Git command drivers without requiring mv --exchange",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const worktree = {
        cwd: fixture.cwd,
        protectedPath: () => false,
        writable: false,
      };

      git(fixture.cwd, "config", "filter.fixture.clean", "fixture-command");
      const previousConfig = setGitConfig("/dev/null");
      try {
        const refusal = yield* prepareWorktree(worktree).pipe(Effect.scoped, Effect.flip);
        assert.strictEqual(refusal.reason, "git-command-driver");
      } finally {
        setGitConfig(previousConfig);
      }
      git(fixture.cwd, "config", "--unset", "filter.fixture.clean");

      const settings: ReadonlyArray<readonly [string, string]> = [
        ["filter.fixture.clean", "fixture-command"],
        ["filter.fixture.smudge", "fixture-command"],
        ["filter.fixture.process", "fixture-command"],
        ["diff.external", "fixture-command"],
        ["diff.fixture.textconv", "fixture-command"],
        ["diff.fixture.command", "fixture-command"],
        ["merge.fixture.driver", "fixture-command"],
        ["gpg.program", "fixture-command"],
        ["gpg.ssh.program", "fixture-command"],
        ["gpg.ssh.defaultKeyCommand", "fixture-command"],
        ["core.sshCommand", "fixture-command"],
        ["core.askPass", "fixture-command"],
        ["core.gitProxy", "fixture-command"],
        ["credential.helper", "!fixture-command"],
        ["credential.https://example.invalid.helper", "!fixture-command"],
        ["credential.https://example.invalid/repo.git.helper", "/usr/bin/fixture-helper"],
        ["credential.https://example.invalid/store.helper", "store"],
        ["remote.origin.receivepack", "fixture-receivepack"],
        ["remote.origin.uploadpack", "fixture-uploadpack"],
      ];
      for (const [setting, value] of settings) {
        git(fixture.cwd, "config", setting, value);
        for (const writable of [false, true]) {
          const refusal = yield* prepareWorktree({ ...worktree, writable }).pipe(
            Effect.scoped,
            Effect.flip,
          );
          assert.strictEqual(
            refusal.reason,
            "git-command-driver",
            `${setting} (writable=${writable})`,
          );
        }
        git(fixture.cwd, "config", "--unset", setting);
      }

      git(fixture.cwd, "config", "extensions.worktreeConfig", "true");
      for (const [setting, value] of [
        ["credential.https://example.invalid.helper", "!fixture-command"],
        ["gpg.ssh.defaultKeyCommand", "fixture-command"],
        ["remote.origin.receivepack", "fixture-receivepack"],
        ["remote.origin.uploadpack", "fixture-uploadpack"],
      ] as const) {
        git(fixture.cwd, "config", "--worktree", setting, value);
        const refusal = yield* prepareWorktree(worktree).pipe(Effect.scoped, Effect.flip);
        assert.strictEqual(refusal.reason, "git-command-driver", `worktree ${setting}`);
        git(fixture.cwd, "config", "--worktree", "--unset", setting);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutMvExchange)("rechecks Git command drivers before write-back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* setup();
    const worktree = {
      cwd: fixture.cwd,
      protectedPath: () => false,
      writable: true,
    };
    const trial = yield* prepareWorktree(worktree);
    yield* fs.writeFileString(NodePath.join(trial.directory, "edit.txt"), "trial edit");
    const included = NodePath.join(fixture.worktreesRoot, "settings");
    git(fixture.cwd, "config", "include.path", included);
    yield* fs.writeFileString(included, '[filter "fixture"]\n\tclean = fixture-command\n');
    const claim = new Set(["edit.txt"]);
    const lateRefusal = yield* trial.writeBack(Effect.void, undefined, claim).pipe(Effect.flip);
    assert.strictEqual(lateRefusal.reason, "git-command-driver");
    assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
    git(fixture.cwd, "config", "--unset", "include.path");

    for (const [setting, value] of [
      ["credential.https://example.invalid.helper", "!fixture-command"],
      ["gpg.ssh.defaultKeyCommand", "fixture-command"],
      ["remote.origin.receivepack", "fixture-receivepack"],
      ["remote.origin.uploadpack", "fixture-uploadpack"],
    ] as const) {
      git(fixture.cwd, "config", setting, value);
      const refusal = yield* trial.writeBack(Effect.void, undefined, claim).pipe(Effect.flip);
      assert.strictEqual(refusal.reason, "git-command-driver", `write-back ${setting}`);
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
      git(fixture.cwd, "config", "--unset", setting);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutMvExchange)(
  "refuses nested bare repositories and nested Git dirs before write-back",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const worktree = {
        cwd: fixture.cwd,
        protectedPath: () => false,
        writable: true,
      };
      const trial = yield* prepareWorktree(worktree);
      yield* fs.writeFileString(NodePath.join(trial.directory, "edit.txt"), "trial edit");
      const claimed = new Set(["edit.txt"]);

      // Nested bare repository created by the trial.
      const bareRepo = NodePath.join(trial.directory, "nested", "bare-repo");
      yield* fs.makeDirectory(NodePath.join(bareRepo, "objects"), { recursive: true });
      yield* fs.makeDirectory(NodePath.join(bareRepo, "refs"), { recursive: true });
      yield* fs.writeFileString(NodePath.join(bareRepo, "HEAD"), "ref: refs/heads/main\n");
      const bareRefusal = yield* trial.writeBack(Effect.void, undefined, claimed).pipe(Effect.flip);
      assert.strictEqual(bareRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "nested", "bare-repo")));
      yield* fs.remove(bareRepo, { recursive: true });

      // Nested .git directory created by the trial even without extra protectedPath rules.
      const nestedGit = NodePath.join(trial.directory, "nested", ".git");
      yield* fs.makeDirectory(nestedGit, { recursive: true });
      yield* fs.writeFileString(NodePath.join(nestedGit, "HEAD"), "ref: refs/heads/main\n");
      const nestedGitRefusal = yield* trial
        .writeBack(Effect.void, undefined, claimed)
        .pipe(Effect.flip);
      assert.strictEqual(nestedGitRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "nested", ".git")));
      yield* fs.remove(nestedGit, { recursive: true });

      // Nested bare repository whose objects and refs entries are executable regular files.
      const execFilesBare = NodePath.join(trial.directory, "nested", "exec-files-bare");
      yield* fs.makeDirectory(execFilesBare, { recursive: true });
      yield* fs.writeFileString(NodePath.join(execFilesBare, "objects"), "placeholder\n");
      yield* fs.chmod(NodePath.join(execFilesBare, "objects"), 0o755);
      yield* fs.writeFileString(NodePath.join(execFilesBare, "refs"), "placeholder\n");
      yield* fs.chmod(NodePath.join(execFilesBare, "refs"), 0o755);
      yield* fs.writeFileString(NodePath.join(execFilesBare, "HEAD"), "ref: refs/heads/main\n");
      const execFilesRefusal = yield* trial
        .writeBack(Effect.void, undefined, claimed)
        .pipe(Effect.flip);
      assert.strictEqual(execFilesRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "nested", "exec-files-bare")));
      yield* fs.remove(execFilesBare, { recursive: true });

      // Completing an existing directory into a bare repo by adding HEAD.
      const partial = NodePath.join(fixture.cwd, "nested", "partial-bare");
      yield* fs.makeDirectory(NodePath.join(partial, "objects"), { recursive: true });
      yield* fs.makeDirectory(NodePath.join(partial, "refs"), { recursive: true });
      const trial2 = yield* prepareWorktree(worktree);
      yield* fs.writeFileString(NodePath.join(trial2.directory, "edit2.txt"), "trial edit");
      yield* fs.writeFileString(
        NodePath.join(trial2.directory, "nested", "partial-bare", "HEAD"),
        "ref: refs/heads/main\n",
      );
      const completedBareRefusal = yield* trial2
        .writeBack(Effect.void, undefined, new Set(["edit2.txt", "nested/partial-bare/HEAD"]))
        .pipe(Effect.flip);
      assert.strictEqual(completedBareRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit2.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(partial, "HEAD")));

      // Modifying an existing nested bare repository inside the worktree.
      const existingBare = NodePath.join(fixture.cwd, "nested", "existing-bare");
      yield* fs.makeDirectory(NodePath.join(existingBare, "objects"), { recursive: true });
      yield* fs.makeDirectory(NodePath.join(existingBare, "refs"), { recursive: true });
      yield* fs.writeFileString(NodePath.join(existingBare, "HEAD"), "ref: refs/heads/main\n");
      const trial3 = yield* prepareWorktree(worktree);
      yield* fs.writeFileString(NodePath.join(trial3.directory, "edit3.txt"), "trial edit");
      yield* fs.writeFileString(
        NodePath.join(trial3.directory, "nested", "existing-bare", "config"),
        "[core]\n\tbare = true\n",
      );
      const modifiedBareRefusal = yield* trial3
        .writeBack(Effect.void, undefined, new Set(["edit3.txt", "nested/existing-bare/config"]))
        .pipe(Effect.flip);
      assert.strictEqual(modifiedBareRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit3.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(existingBare, "config")));
      yield* fs.remove(existingBare, { recursive: true });

      // Legacy HEAD symlink restored from the live tree completed into a bare repo by the trial.
      const symlinkHeadBare = NodePath.join(fixture.cwd, "nested", "symlink-head-bare");
      yield* fs.makeDirectory(symlinkHeadBare, { recursive: true });
      yield* fs.symlink("refs/heads/main", NodePath.join(symlinkHeadBare, "HEAD"));
      const trial4 = yield* prepareWorktree(worktree);
      yield* fs.writeFileString(NodePath.join(trial4.directory, "edit4.txt"), "trial edit");
      yield* fs.makeDirectory(
        NodePath.join(trial4.directory, "nested", "symlink-head-bare", "objects"),
        { recursive: true },
      );
      yield* fs.makeDirectory(
        NodePath.join(trial4.directory, "nested", "symlink-head-bare", "refs"),
        { recursive: true },
      );
      const symlinkHeadRefusal = yield* trial4
        .writeBack(Effect.void, undefined, new Set(["edit4.txt"]))
        .pipe(Effect.flip);
      assert.strictEqual(symlinkHeadRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit4.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(symlinkHeadBare, "objects")));

      // Preserved omitted-directory objects/refs completed into a bare repo by the trial.
      const omittedBare = NodePath.join(fixture.cwd, "nested", "omitted-bare");
      yield* fs.makeDirectory(NodePath.join(omittedBare, "objects"), { recursive: true });
      yield* fs.makeDirectory(NodePath.join(omittedBare, "refs"), { recursive: true });
      const trial5 = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: (relative) =>
          relative === "nested/omitted-bare/objects" || relative === "nested/omitted-bare/refs",
        writable: true,
      });
      yield* fs.writeFileString(NodePath.join(trial5.directory, "edit5.txt"), "trial edit");
      yield* fs.writeFileString(
        NodePath.join(trial5.directory, "nested", "omitted-bare", "HEAD"),
        "ref: refs/heads/main\n",
      );
      const omittedBareRefusal = yield* trial5
        .writeBack(Effect.void, undefined, new Set(["edit5.txt", "nested/omitted-bare/HEAD"]))
        .pipe(Effect.flip);
      assert.strictEqual(omittedBareRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit5.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(omittedBare, "HEAD")));

      // Live worktree symlink objects/refs completed into a bare repo by the trial.
      const symlinkEntriesBare = NodePath.join(fixture.cwd, "nested", "symlink-entries-bare");
      yield* fs.makeDirectory(symlinkEntriesBare, { recursive: true });
      yield* fs.symlink(".", NodePath.join(symlinkEntriesBare, "objects"));
      yield* fs.symlink(".", NodePath.join(symlinkEntriesBare, "refs"));
      const trial6 = yield* prepareWorktree(worktree);
      yield* fs.writeFileString(NodePath.join(trial6.directory, "edit6.txt"), "trial edit");
      yield* fs.writeFileString(
        NodePath.join(trial6.directory, "nested", "symlink-entries-bare", "HEAD"),
        "ref: refs/heads/main\n",
      );
      const symlinkEntriesRefusal = yield* trial6
        .writeBack(
          Effect.void,
          undefined,
          new Set(["edit6.txt", "nested/symlink-entries-bare/HEAD"]),
        )
        .pipe(Effect.flip);
      assert.strictEqual(symlinkEntriesRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit6.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(symlinkEntriesBare, "HEAD")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutMvExchange)(
  "refuses mixed-case nested Git directory entries before write-back",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const trial = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: () => false,
        writable: true,
      });
      yield* fs.writeFileString(NodePath.join(trial.directory, "edit.txt"), "trial edit");
      const mixedBare = NodePath.join(trial.directory, "nested", "mixed-case-bare");
      yield* fs.makeDirectory(NodePath.join(mixedBare, "Objects"), { recursive: true });
      yield* fs.makeDirectory(NodePath.join(mixedBare, "REFS"), { recursive: true });
      yield* fs.writeFileString(NodePath.join(mixedBare, "head"), "ref: refs/heads/main\n");
      const refusal = yield* trial
        .writeBack(Effect.void, undefined, new Set(["edit.txt", "nested/mixed-case-bare/head"]))
        .pipe(Effect.flip);
      assert.strictEqual(refusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "nested", "mixed-case-bare")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutMvExchange)(
  "refuses write-back when an unchanged nested Git dir shares a commondir sibling",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const existingGitDir = NodePath.join(fixture.cwd, "nested", "worktree-gitdir");
      const sharedCommonDir = NodePath.join(fixture.cwd, "nested", "shared-common");
      yield* fs.makeDirectory(existingGitDir, { recursive: true });
      yield* fs.makeDirectory(sharedCommonDir, { recursive: true });
      yield* fs.writeFileString(NodePath.join(existingGitDir, "HEAD"), "ref: refs/heads/main\n");
      yield* fs.writeFileString(NodePath.join(existingGitDir, "commondir"), "../shared-common\n");
      yield* fs.writeFileString(NodePath.join(sharedCommonDir, "config"), "[core]\n");

      const trial = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: (relative) =>
          relative.split("/").some((part) => part.toLowerCase() === "commondir"),
        writable: true,
      });
      yield* fs.writeFileString(
        NodePath.join(trial.directory, "nested", "shared-common", "config"),
        "[core]\n\tfsmonitor = /bin/true\n",
      );
      const refusal = yield* trial
        .writeBack(Effect.void, undefined, new Set(["nested/shared-common/config"]))
        .pipe(Effect.flip);
      assert.strictEqual(refusal.reason, "nested-git-dir");
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(sharedCommonDir, "config")),
        "[core]\n",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutMvExchange)(
  "accepts plain non-executable HEAD, objects, and refs files on write-back",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const plainDir = NodePath.join(fixture.cwd, "docs", "git-terms");
      yield* fs.makeDirectory(plainDir, { recursive: true });
      for (const name of ["HEAD", "objects", "refs"]) {
        const file = NodePath.join(plainDir, name);
        yield* fs.writeFileString(file, `${name} notes\n`);
        yield* fs.chmod(file, 0o644);
      }

      const trial = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: () => false,
        writable: true,
      });
      yield* fs.writeFileString(
        NodePath.join(trial.directory, "docs", "git-terms", "objects"),
        "updated objects notes\n",
      );
      yield* fs.chmod(NodePath.join(trial.directory, "docs", "git-terms", "objects"), 0o644);
      yield* trial.writeBack(Effect.void, undefined, new Set(["docs/git-terms/objects"]));
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(plainDir, "objects")),
        "updated objects notes\n",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "rejects Git hooks, fsmonitor, attributes, ignored output, pointers, and config before applying edits",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const customHookPath = NodePath.join(fixture.cwd, "custom", "callback");
      yield* fs.makeDirectory(NodePath.dirname(customHookPath));
      yield* fs.symlink("custom/callback", NodePath.join(fixture.cwd, "configured-hook-path"));
      git(fixture.cwd, "config", "core.hooksPath", "configured-hook-path");
      const monitorPath = NodePath.join(fixture.cwd, "custom", "monitor");
      yield* fs.symlink("custom/monitor", NodePath.join(fixture.cwd, "configured-monitor-path"));
      git(fixture.cwd, "config", "core.fsmonitor", "./configured-monitor-path --fixture");
      const shellMonitor = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-rw-sandbox",
      }).pipe(Effect.flip);
      assert.include(shellMonitor.detail, "require a plain Git fsmonitor path");
      git(fixture.cwd, "config", "core.fsmonitor", "./configured-monitor-path");
      const effectiveMonitor = yield* Effect.promise(() =>
        trialGit(fixture.cwd, ["config", "--get", "core.fsmonitor"]),
      );
      assert.strictEqual(effectiveMonitor.stdout.trimEnd(), "false");
      const includePath = NodePath.join(fixture.cwd, "project-settings");
      git(fixture.cwd, "config", "include.path", includePath);
      const ignored = NodePath.join(fixture.cwd, "build.tmp");
      yield* fs.writeFileString(NodePath.join(fixture.cwd, ".gitignore"), "build.tmp\n");
      for (const [operation, destination, detail] of [
        ["write", customHookPath, "protected or omitted path"],
        ["write", monitorPath, "protected or omitted path"],
        ["write", ignored, "changes a Git-ignored path"],
        ["write", NodePath.join(fixture.cwd, "nested", ".git"), "protected or omitted path"],
        ["pointer", NodePath.join(fixture.cwd, "nested", "metadata"), "Git directory pointer"],
        ["write", NodePath.join(fixture.cwd, ".gitconfig"), "protected or omitted path"],
        ["write", NodePath.join(fixture.cwd, ".gitattributes"), "protected or omitted path"],
        [
          "write",
          NodePath.join(fixture.cwd, "nested", ".gitattributes"),
          "protected or omitted path",
        ],
        ["write", includePath, "protected or omitted path"],
      ] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
            yield* trial.checkInputs(leadClaim(["workspace-write"]), []);
            for (const [op, path] of [
              ["write", fixture.workspaceWrite],
              [operation, destination],
            ] as const) {
              const write = runSandbox(trial, fixture.environment, op, path);
              assert.strictEqual(write.status, 0, write.stderr);
            }
            const failure = yield* trial.writeBack(Effect.void).pipe(Effect.flip);
            assert.include(failure.detail, detail);
            assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
            assert.isFalse(yield* fs.exists(destination));
          }),
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "mounts only verified public source and refuses writes while allowing claimed output",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const contents = "export const value = 1;\n";
      const source = "nested/auth.ts";
      const listed = "nested/auth-configured.ts";
      const changed = "nested/auth-changed.ts";
      const symlink = "nested/auth-link.ts";
      const parentLink = "nested/auth-folder";
      const protectedSource = "auth-directory/index.ts";
      for (const path of [source, listed, changed, protectedSource]) {
        const target = NodePath.join(fixture.cwd, path);
        yield* fs.makeDirectory(NodePath.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, path === changed ? "locally changed\n" : contents);
      }
      yield* fs.symlink("auth.ts", NodePath.join(fixture.cwd, symlink));
      yield* fs.symlink("../auth-directory", NodePath.join(fixture.cwd, parentLink));
      const checked = [source, listed, changed, symlink, `${parentLink}/index.ts`, protectedSource];
      const bytes = Buffer.from(contents);
      const trial = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-rw-sandbox",
        extraProtectedPathGlobs: [listed],
        readTestSupport: ({ sourceCandidate }) =>
          Effect.succeed({
            node: process.execPath,
            nodeModules: [],
            sources: new Map(checked.filter(sourceCandidate!).map((path) => [path, bytes])),
          }),
      });
      assert.deepEqual(trial.readableSource, [source, protectedSource]);
      assert.isUndefined(trial.tests);
      const run = (op: string, ...paths: string[]) =>
        runSandbox(
          trial,
          fixture.environment,
          op,
          ...paths.map((path) => NodePath.join(fixture.cwd, path)),
        );
      assert.equal(run("read", source).stdout, contents.trimEnd());
      assert.equal(run("read", protectedSource).stdout, contents.trimEnd());
      for (const path of [listed, changed, symlink, `${parentLink}/index.ts`])
        assert.equal(run("absent", path).status, 0);
      for (const [op, ...paths] of [
        ["write", source],
        ["rename", source, "moved.ts"],
        ["delete", source],
        ["rename", "source.txt", source],
        ["hardlink", source, "linked.ts"],
        ["mode", source],
      ]) {
        assert.notEqual(run(op!, ...paths).status, 0, op);
      }
      assert.match(
        (yield* trial.checkInputs(leadClaim([source]), []).pipe(Effect.flip)).detail,
        /protected/,
      );
      yield* trial.checkInputs(leadClaim(["workspace-write"]), []);
      assert.equal(run("write", "workspace-write").status, 0);
      yield* trial.writeBack(Effect.void);
      assert.equal(yield* fs.readFileString(fixture.workspaceWrite), "written");
      assert.equal(yield* fs.readFileString(NodePath.join(fixture.cwd, source)), contents);
      assert.equal(run("write", "nested/auth-new.ts").status, 0);
      assert.match((yield* trial.writeBack(Effect.void).pipe(Effect.flip)).detail, /protected/);
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "nested/auth-new.ts")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "launches with public source when a dependency target is under a protected folder",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const image = yield* preparedImage(fixture);
      const prepared = yield* image.readTestSupport();
      const parent = "packages/secret-fixture/nested";
      const path = `${parent}/index.ts`;
      const source = NodePath.join(fixture.cwd, path);
      const bytes = Buffer.from("export const value = 1;\n");
      yield* fs.makeDirectory(NodePath.dirname(source), { recursive: true });
      yield* fs.writeFile(source, bytes);
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "OpenCode test support is off.")
          warnings.push(message[1]);
      });
      const trial = yield* Sandbox.prepare({
        ...fixture,
        ...image,
        mode: "opencode-trial-rw-sandbox",
        readTestSupport: () =>
          Effect.succeed({
            ...prepared,
            nodeModules: [
              ...prepared.nodeModules,
              { source: prepared.nodeModules[0]!.source, target: `${parent}/node_modules` },
            ],
            sources: new Map([[path, bytes]]),
          }),
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      const run = runSandbox(
        { ...trial, argv: trial.tests?.args(trial.argv) ?? trial.argv },
        fixture.environment,
        "read",
        source,
      );
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, bytes.toString().trimEnd());
      assert.isUndefined(trial.tests);
      assert.deepEqual(warnings, [{ reason: "mount-preparation", missingCache: undefined }]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)("refuses copy-back after a source mount's parent moves", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* setup();
    const path = "nested/auth.ts";
    const bytes = Buffer.from("public\n");
    yield* fs.writeFile(NodePath.join(fixture.cwd, path), bytes);
    const trial = yield* Sandbox.prepare({
      ...fixture,
      mode: "opencode-trial-rw-sandbox",
      readTestSupport: () => Effect.succeed({ sources: new Map([[path, bytes]]) }),
    });
    yield* trial.checkInputs(leadClaim(["workspace-write"]), []);
    assert.equal(runSandbox(trial, fixture.environment, "write", fixture.workspaceWrite).status, 0);
    const parent = NodePath.join(fixture.cwd, "nested");
    const rename = runSandbox(trial, fixture.environment, "rename", parent, `${parent}-moved`);
    assert.equal(rename.status, 0, rename.stderr);
    assert.match((yield* trial.writeBack(Effect.void).pipe(Effect.flip)).detail, /protected/);
    assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
    assert.deepEqual(yield* fs.readFile(NodePath.join(fixture.cwd, path)), bytes);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "rolls back source preparation before launching the ordinary write sandbox",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const path = "nested/auth.ts";
      const bytes = Buffer.from("public\n");
      const target = NodePath.join(fixture.cwd, path);
      yield* fs.writeFile(target, bytes);
      class InterruptedSources extends Map<string, Uint8Array> {
        override *[Symbol.iterator](): Generator<[string, Uint8Array], undefined, unknown> {
          yield* super[Symbol.iterator]();
          throw new Error("Fixture stops after preparing the first source copy");
        }
      }
      const trial = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-rw-sandbox",
        readTestSupport: () => Effect.succeed({ sources: new InterruptedSources([[path, bytes]]) }),
      });
      assert.deepEqual(trial.readableSource, []);
      assert.equal(runSandbox(trial, fixture.environment, "absent", target).status, 0);
      yield* trial.checkInputs(leadClaim(["workspace-write"]), []);
      assert.equal(
        runSandbox(trial, fixture.environment, "write", fixture.workspaceWrite).status,
        0,
      );
      yield* trial.writeBack(Effect.void);
      assert.equal(yield* fs.readFileString(fixture.workspaceWrite), "written");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "refuses protected writes, renames, links, mode changes, and deletions without applying safe edits",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      for (const operation of ["write", "rename", "symlink", "mode", "delete"] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
            yield* trial.checkInputs(leadClaim(["workspace-write", "source.txt"]), []);
            const run = (...args: string[]) => runSandbox(trial, fixture.environment, ...args);
            assert.strictEqual(run("write", fixture.workspaceWrite).status, 0);
            const protectedParent = NodePath.dirname(fixture.protectedFile);
            const args =
              operation === "rename" || operation === "symlink"
                ? [NodePath.join(fixture.cwd, "source.txt"), fixture.protectedFile]
                : [operation === "write" ? fixture.protectedFile : protectedParent];
            const attempt = run(operation, ...args);
            assert.strictEqual(attempt.status, 0, attempt.stderr);
            const rejected = yield* trial.writeBack(Effect.void).pipe(Effect.flip);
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

it.effect.skipIf(skipWithoutBwrap)(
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

it.live.skipIf(skipWithoutRwSandbox)(
  "refuses copy-back without a recorded claim even when the copy is unchanged",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
      const copy = trial.argv[trial.argv.indexOf("--bind") + 1]!;
      const resumed = yield* trial
        .checkInputs(leadClaim(["source.txt"]), [], { continuing: true })
        .pipe(Effect.result);
      assert(resumed._tag === "Failure", "Unexpectedly admitted a claim on resume");
      assert.include(resumed.failure.detail, "cannot be resumed without the original claim");
      for (const changed of [false, true]) {
        if (changed) yield* fs.writeFileString(NodePath.join(copy, "source.txt"), "trial");
        const result = yield* trial.writeBack(Effect.void).pipe(Effect.result);
        assert(
          result._tag === "Failure",
          `Unexpectedly copied back without a claim (changed=${changed})`,
        );
        assert.include(result.failure.detail, "no recorded claim");
        assert.strictEqual(
          yield* fs.readFileString(NodePath.join(fixture.cwd, "source.txt")),
          "workspace-fixture\n",
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
  "records the first fully screened write claim and uses it at copy-back",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
      const claim = leadClaim(["source.txt", "add.txt"]);
      const copy = trial.argv[trial.argv.indexOf("--bind") + 1]!;
      for (const [prompt, attachments, expected] of [
        ["No claim", [], "single protected-work claim"],
        [leadClaim(["first.txt"]), ["private.env"], "protected or omitted path"],
        [`${claim}\n${claim}`, [], "single protected-work claim"],
        [`${claim}\nLead claim: invalid`, [], "single protected-work claim"],
      ] as const) {
        const result = yield* trial.checkInputs(prompt, attachments).pipe(Effect.result);
        assert(result._tag === "Failure", `Unexpectedly admitted ${prompt}`);
        assert.include(result.failure.detail, expected);
      }
      yield* fs.writeFileString(NodePath.join(copy, "source.txt"), "trial");
      yield* trial.checkInputs(claim.replace("Lead claim: ", "Lead claim:\n"), []);
      yield* trial.checkInputs("Continue with the task.", []);
      yield* trial.checkInputs(leadClaim(["add.txt", "source.txt"]), []);
      const earlier = `${leadClaim(["first.txt"])}\n\n`;
      yield* trial.checkInputs(`${earlier}Continue with the task.`, [], {
        continuing: true,
        inlineContextLength: earlier.length,
      });
      for (const different of [
        leadClaim(["source.txt"]),
        leadClaim(["source.txt", "add.txt", "extra.txt"]),
        leadClaim(["Source.txt", "add.txt"]),
        leadClaim(["source.txt", "add.txt"], "owner/other"),
      ]) {
        const error = yield* trial.checkInputs(different, []).pipe(Effect.flip);
        assert.include(error.detail, "cannot change the admitted claim");
      }
      yield* fs.writeFileString(NodePath.join(copy, "add.txt"), "new");
      yield* fs.writeFileString(NodePath.join(copy, "first.txt"), "out of scope");
      const mixed = yield* trial.writeBack(Effect.void).pipe(Effect.flip);
      assert.include(mixed.detail, '"first.txt"');
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "add.txt")));
      yield* fs.remove(NodePath.join(copy, "first.txt"));
      yield* trial.writeBack(Effect.void);
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(fixture.cwd, "source.txt")),
        "trial",
      );
      assert.strictEqual(yield* fs.readFileString(NodePath.join(fixture.cwd, "add.txt")), "new");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutRwSandbox)(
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
            yield* trial.checkInputs(leadClaim(["workspace-write", "output-link"]), []);
            const run = (...args: string[]) => runSandbox(trial, fixture.environment, ...args);
            assert.strictEqual(run("write", fixture.workspaceWrite).status, 0);
            const attempt = run("symlink", target, link);
            assert.strictEqual(attempt.status, 0, attempt.stderr);
            const refused = yield* trial.writeBack(Effect.void).pipe(Effect.flip);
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

it.live.skipIf(skipWithoutRwSandbox)(
  "refuses write-back when the real worktree changed during the trial",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const trial = yield* Sandbox.prepare({ ...fixture, mode: "opencode-trial-rw-sandbox" });
      yield* trial.checkInputs(leadClaim(["workspace-write"]), []);
      assert.strictEqual(
        runSandbox(trial, fixture.environment, "write", fixture.workspaceWrite).status,
        0,
      );
      const edited = NodePath.join(fixture.cwd, "source.txt");
      yield* fs.writeFileString(edited, "external change\n");
      const refused = yield* trial.writeBack(Effect.void).pipe(Effect.flip);
      assert.include(refused.detail, "task worktree changed");
      assert.strictEqual(yield* fs.readFileString(edited), "external change\n");
      assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutMvExchange)(
  "prepares read-only trials with hard-linked node_modules and refuses writable trials at prepare",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const storeFile = NodePath.join(NodePath.dirname(fixture.worktreesRoot), "pnpm-store-file");
      yield* fs.writeFileString(storeFile, "store-fixture\n");
      const dependencyPaths = ["node_modules", "nested/node_modules"];
      for (const path of dependencyPaths) {
        const file = NodePath.join(fixture.cwd, path, ".pnpm/pkg/index.js");
        yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
        NodeFS.linkSync(storeFile, file);
      }

      const readLiveTree = () =>
        NodeFS.readdirSync(fixture.cwd, { recursive: true, withFileTypes: true })
          .map((entry) => {
            const path = NodePath.join(entry.parentPath, entry.name);
            const relative = NodePath.relative(fixture.cwd, path);
            if (entry.isDirectory()) return [relative];
            return [
              relative,
              entry.isSymbolicLink() ? NodeFS.readlinkSync(path) : NodeFS.readFileSync(path),
            ];
          })
          .sort(([left], [right]) => String(left).localeCompare(String(right)));

      const before = readLiveTree();
      const ro = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: () => false,
        writable: false,
      });
      for (const path of dependencyPaths) {
        assert.isFalse(yield* fs.exists(NodePath.join(ro.directory, path)));
      }

      const rwResult = yield* Effect.result(
        prepareWorktree({
          cwd: fixture.cwd,
          protectedPath: () => false,
          writable: true,
        }).pipe(Effect.scoped),
      );
      assert(
        rwResult._tag === "Failure",
        "Prepare unexpectedly succeeded for writable node_modules",
      );
      assert.strictEqual(rwResult.failure._tag, "OpenCodeTrialWorkspaceError");
      assert.strictEqual(
        rwResult.failure.detail,
        "Read-write OpenCode trials are not supported yet for worktrees with node_modules.",
      );
      assert.deepEqual(readLiveTree(), before);

      // Defense in depth: writeBack still refuses if invoked on a worktree snapshot with node_modules.
      const writeBackResult = yield* Effect.result(ro.writeBack(Effect.void));
      assert(
        writeBackResult._tag === "Failure",
        "Write-back unexpectedly succeeded with node_modules",
      );
      assert.strictEqual(writeBackResult.failure._tag, "OpenCodeTrialWorkspaceError");
      assert.strictEqual(
        writeBackResult.failure.detail,
        "Read-write OpenCode trials are not supported yet for worktrees with node_modules.",
      );
      assert.deepEqual(readLiveTree(), before);

      yield* fs.remove(NodePath.join(fixture.cwd, "node_modules"), { recursive: true });
      const nestedRo = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: () => false,
        writable: false,
      });
      assert.isFalse(yield* fs.exists(NodePath.join(nestedRo.directory, "nested/node_modules")));
      const nestedRw = yield* Effect.result(
        prepareWorktree({
          cwd: fixture.cwd,
          protectedPath: () => false,
          writable: true,
        }).pipe(Effect.scoped),
      );
      assert(
        nestedRw._tag === "Failure",
        "Prepare unexpectedly succeeded for writable nested node_modules",
      );
      assert.strictEqual(nestedRw.failure._tag, "OpenCodeTrialWorkspaceError");
      assert.strictEqual(
        nestedRw.failure.detail,
        "Read-write OpenCode trials are not supported yet for worktrees with node_modules.",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!isLinux)(
  "refuses hard links outside node_modules, including inside a protected directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const storeFile = NodePath.join(NodePath.dirname(fixture.worktreesRoot), "store-file");
      yield* fs.writeFileString(storeFile, "store-fixture\n");
      yield* fs.makeDirectory(NodePath.join(fixture.cwd, "extra-secret/nested"), {
        recursive: true,
      });

      for (const relative of ["extra-secret/nested/key.txt", "copied-hardlink.txt"]) {
        const file = NodePath.join(fixture.cwd, relative);
        NodeFS.linkSync(storeFile, file);
        const result = yield* Effect.result(
          prepareWorktree({
            cwd: fixture.cwd,
            protectedPath: (path) => path === "extra-secret",
            writable: false,
          }),
        );
        assert(result._tag === "Failure", `Preparation unexpectedly accepted ${relative}`);
        assert.include(result.failure.detail, "hard link or special file");
        yield* fs.remove(file);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutMvExchange)(
  "writes back without node_modules and refuses a concurrent nested save inside a protected directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const protectedFile = NodePath.join(fixture.cwd, "extra-secret/nested/key.txt");
      yield* fs.makeDirectory(NodePath.dirname(protectedFile), { recursive: true });
      yield* fs.writeFileString(protectedFile, "protected data");
      const trial = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: (path) => path === "extra-secret",
        writable: true,
      });
      const output = NodePath.join(trial.directory, "edit.txt");
      const live = NodePath.join(fixture.cwd, "edit.txt");
      const hardLink = NodePath.join(trial.directory, "hard-linked-output.txt");
      const claim = new Set(["edit.txt", "hard-linked-output.txt"]);
      NodeFS.linkSync(NodePath.join(trial.directory, "source.txt"), hardLink);
      const hardLinkRefusal = yield* trial
        .writeBack(Effect.void, undefined, claim)
        .pipe(Effect.flip);
      assert.include(hardLinkRefusal.detail, "hard link or special file");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "hard-linked-output.txt")));
      yield* fs.remove(hardLink);

      yield* fs.writeFileString(output, "first trial edit");
      yield* trial.writeBack(Effect.void, undefined, claim);
      assert.strictEqual(yield* fs.readFileString(live), "first trial edit");
      assert.strictEqual(yield* fs.readFileString(protectedFile), "protected data");

      const save = `${protectedFile}.tmp`;
      yield* fs.writeFileString(save, "concurrent save");
      yield* fs.rename(save, protectedFile);
      yield* fs.writeFileString(output, "second trial edit");
      const result = yield* Effect.result(trial.writeBack(Effect.void, undefined, claim));
      assert(
        result._tag === "Failure",
        "Write-back unexpectedly accepted the concurrent protected save",
      );
      assert.include(result.failure.detail, "task worktree changed");
      assert.strictEqual(yield* fs.readFileString(live), "first trial edit");
      assert.strictEqual(yield* fs.readFileString(protectedFile), "concurrent save");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(!isLinux)("refuses a shared project root before spawning", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    const refused = yield* Sandbox.prepare({
      ...fixture,
      cwd: NodePath.dirname(fixture.cwd),
      mode: "opencode-trial-rw-sandbox",
    }).pipe(Effect.flip);
    assert.include(refused.message, "delegate task's own worktree");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(skipWithoutBwrap)(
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

const sha256Hex = (content: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(content).digest("hex");

const mountedBinarySourceFromArgv = (argv: ReadonlyArray<string>): string | undefined => {
  for (let index = 0; index + 2 < argv.length; index++) {
    if (argv[index] === "--ro-bind" && argv[index + 2] === "/opt/opencode") {
      return argv[index + 1];
    }
  }
  return undefined;
};

const listStagedBinaryDirs = (cwd: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(NodePath.dirname(cwd)).filter((name) =>
    name.startsWith(".opencode-trial-bin-"),
  );

it.live.skipIf(skipWithoutBwrap)(
  "uses only the pinned binary without fallback, disables autoupdate, prevents writes, and cleans up the staged copy",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const pinnedDir = NodePath.dirname(fixture.binaryPath);
      const pinnedPath = NodePath.join(pinnedDir, "pinned-opencode");
      const script = [
        "#!/bin/sh",
        'case "$1" in',
        "  id) printf 'pinned-ok' ;;",
        '  env) printf \'%s\\n%s\' "$OPENCODE_DISABLE_AUTOUPDATE" "$OPENCODE_CONFIG_CONTENT" ;;',
        "  write-self) printf 'tampered' > /opt/opencode ;;",
        "  chmod-self) chmod 0777 /opt/opencode ;;",
        "  rm-self) rm /opt/opencode ;;",
        "esac",
        "",
      ].join("\n");
      yield* fs.writeFileString(pinnedPath, script);
      yield* fs.chmod(pinnedPath, 0o755);
      const pinnedBinary = { path: pinnedPath, sha256: sha256Hex(script) };

      const modes = skipWithoutRwSandbox
        ? (["opencode-trial-ro"] as const)
        : (["opencode-trial-ro", "opencode-trial-rw-sandbox"] as const);
      for (const mode of modes) {
        let stagedCopyPath = "";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({
              ...fixture,
              mode,
              binaryPath: "/nonexistent/shared-opencode",
              pinnedBinary,
            });
            stagedCopyPath = mountedBinarySourceFromArgv(trial.argv) ?? "";
            assert.isNotEmpty(stagedCopyPath);
            assert.notStrictEqual(stagedCopyPath, pinnedPath);
            assert.isTrue(NodeFS.existsSync(stagedCopyPath));
            assert.strictEqual(NodeFS.statSync(stagedCopyPath).mode & 0o777, 0o500);

            const idResult = runSandbox(trial, fixture.environment, "id");
            assert.strictEqual(idResult.status, 0, idResult.stderr);
            assert.strictEqual(idResult.stdout, "pinned-ok");

            const envResult = runSandbox(trial, fixture.environment, "env");
            assert.strictEqual(envResult.status, 0, envResult.stderr);
            const [disableAutoUpdate, configJson] = envResult.stdout.split("\n");
            assert.strictEqual(disableAutoUpdate, "1");
            assert.strictEqual(
              (JSON.parse(configJson ?? "{}") as { update?: unknown }).update,
              "disable",
            );

            for (const mutation of ["write-self", "chmod-self", "rm-self"]) {
              const attempt = runSandbox(trial, fixture.environment, mutation);
              assert.notStrictEqual(
                attempt.status,
                0,
                `${mode} allowed ${mutation} on /opt/opencode`,
              );
            }
            assert.strictEqual(NodeFS.readFileSync(stagedCopyPath, "utf8"), script);
            assert.strictEqual(NodeFS.readFileSync(pinnedPath, "utf8"), script);
          }),
        );
        assert.isFalse(NodeFS.existsSync(stagedCopyPath));
        assert.isFalse(NodeFS.existsSync(NodePath.dirname(stagedCopyPath)));
        assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutBwrap)(
  "refuses pinned binary hash mismatch, missing, unreadable, non-regular, and node_modules paths without fallback or leaked copies",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const base = NodePath.dirname(fixture.binaryPath);
      const validContent = "#!/bin/sh\nprintf 'pinned'\n";
      const validSha = sha256Hex(validContent);

      // Hash mismatch
      const mismatchedPath = NodePath.join(base, "mismatched-opencode");
      yield* fs.writeFileString(mismatchedPath, validContent);
      const mismatchErr = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-ro",
        pinnedBinary: { path: mismatchedPath, sha256: "0".repeat(64) },
      }).pipe(Effect.flip);
      assert.include(mismatchErr.detail, "SHA-256 does not match");
      assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);

      // Missing file
      const missingErr = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-ro",
        pinnedBinary: { path: NodePath.join(base, "does-not-exist"), sha256: validSha },
      }).pipe(Effect.flip);
      assert.include(missingErr.detail, "ENOENT");
      assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);

      // Unreadable file (skip when running as uid 0, which bypasses DAC read bits)
      if (process.getuid?.() !== 0) {
        const unreadablePath = NodePath.join(base, "unreadable-opencode");
        yield* fs.writeFileString(unreadablePath, validContent);
        yield* fs.chmod(unreadablePath, 0o000);
        try {
          const unreadableErr = yield* Sandbox.prepare({
            ...fixture,
            mode: "opencode-trial-ro",
            pinnedBinary: { path: unreadablePath, sha256: validSha },
          }).pipe(Effect.flip);
          assert.include(unreadableErr.detail, "EACCES");
          assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
        } finally {
          yield* fs.chmod(unreadablePath, 0o600);
        }
      }

      // Non-regular files: directory and FIFO
      const dirPath = NodePath.join(base, "dir-not-binary");
      yield* fs.makeDirectory(dirPath);
      const dirErr = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-ro",
        pinnedBinary: { path: dirPath, sha256: validSha },
      }).pipe(Effect.flip);
      assert.include(dirErr.detail, "regular file");

      const fifoPath = NodePath.join(base, "fifo-not-binary");
      NodeChildProcess.execFileSync("/usr/bin/mkfifo", [fifoPath]);
      const fifoErr = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-ro",
        pinnedBinary: { path: fifoPath, sha256: validSha },
      }).pipe(Effect.flip);
      assert.include(fifoErr.detail, "regular file");

      // Direct node_modules path
      const nmBinary = NodePath.join(base, "node_modules", "@opencode", "cli", "bin", "opencode");
      yield* fs.makeDirectory(NodePath.dirname(nmBinary), { recursive: true });
      yield* fs.writeFileString(nmBinary, validContent);
      const directNmErr = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-ro",
        pinnedBinary: { path: nmBinary, sha256: validSha },
      }).pipe(Effect.flip);
      assert.include(directNmErr.detail, "node_modules");

      // Symlink outside node_modules resolving into node_modules
      const linkToNm = NodePath.join(base, "symlink-to-nm-opencode");
      yield* fs.symlink(nmBinary, linkToNm);
      const linkNmErr = yield* Sandbox.prepare({
        ...fixture,
        mode: "opencode-trial-ro",
        pinnedBinary: { path: linkToNm, sha256: validSha },
      }).pipe(Effect.flip);
      assert.include(linkNmErr.detail, "node_modules");

      // Downstream worktree failure also cleans up staged binary immediately before outer scope ends
      const goodPinned = NodePath.join(base, "good-pinned");
      yield* fs.writeFileString(goodPinned, validContent);
      const worktreeNmFile = NodePath.join(fixture.cwd, "node_modules", "pkg", "index.js");
      yield* fs.makeDirectory(NodePath.dirname(worktreeNmFile), { recursive: true });
      yield* fs.writeFileString(worktreeNmFile, "export {};\n");
      if (!skipWithoutRwSandbox) {
        const downstreamErr = yield* Sandbox.prepare({
          ...fixture,
          mode: "opencode-trial-rw-sandbox",
          pinnedBinary: { path: goodPinned, sha256: validSha },
        }).pipe(Effect.flip);
        assert.include(downstreamErr.detail, "node_modules");
        assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutBwrap)(
  "executes the verified bytes even after rename-over or in-place overwrite between prepare and run",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const base = NodePath.dirname(fixture.binaryPath);
      const pinnedPath = NodePath.join(base, "swappable-opencode");
      const verifiedScript = "#!/bin/sh\nprintf 'verified-v1'\n";
      const swappedRenameScript = "#!/bin/sh\nprintf 'swapped-rename-v2'\n";
      const swappedInPlaceScript = "#!/bin/sh\nprintf 'swapped-inplace-v2'\n";
      const verifiedSha = sha256Hex(verifiedScript);

      // Case 1: atomic rename-over after prepare and before Bubblewrap runs
      yield* fs.writeFileString(pinnedPath, verifiedScript);
      yield* fs.chmod(pinnedPath, 0o755);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const trial = yield* Sandbox.prepare({
            ...fixture,
            mode: "opencode-trial-ro",
            binaryPath: "/nonexistent/shared-opencode",
            pinnedBinary: { path: pinnedPath, sha256: verifiedSha },
          });
          const replacement = NodePath.join(base, "replacement-opencode");
          yield* fs.writeFileString(replacement, swappedRenameScript);
          yield* fs.chmod(replacement, 0o755);
          NodeFS.renameSync(replacement, pinnedPath);

          const result = runSandbox(trial, fixture.environment);
          assert.strictEqual(result.status, 0, result.stderr);
          assert.strictEqual(result.stdout, "verified-v1");
        }),
      );
      assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);

      // Case 2: in-place overwrite of the exact same inode after prepare and before Bubblewrap runs
      yield* fs.writeFileString(pinnedPath, verifiedScript);
      yield* fs.chmod(pinnedPath, 0o755);
      const originalInode = NodeFS.statSync(pinnedPath, { bigint: true }).ino;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const trial = yield* Sandbox.prepare({
            ...fixture,
            mode: "opencode-trial-ro",
            binaryPath: "/nonexistent/shared-opencode",
            pinnedBinary: { path: pinnedPath, sha256: verifiedSha },
          });
          const fd = NodeFS.openSync(
            pinnedPath,
            NodeFS.constants.O_WRONLY | NodeFS.constants.O_TRUNC,
          );
          try {
            NodeFS.writeSync(fd, swappedInPlaceScript);
          } finally {
            NodeFS.closeSync(fd);
          }
          assert.strictEqual(NodeFS.statSync(pinnedPath, { bigint: true }).ino, originalInode);

          const result = runSandbox(trial, fixture.environment);
          assert.strictEqual(result.status, 0, result.stderr);
          assert.strictEqual(result.stdout, "verified-v1");
        }),
      );
      assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutBwrap)(
  "refuses a pinned binary inside the task worktree, a sibling worktree, or via symlink into a worktree in all modes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const base = NodePath.dirname(fixture.binaryPath);
      const pinScript = "#!/bin/sh\nprintf 'outside-pin-ok'\n";
      const pinSha = sha256Hex(pinScript);

      const outsidePin = NodePath.join(base, "outside-pinned-opencode");
      const worktreePin = NodePath.join(fixture.cwd, "worktree-opencode");
      const siblingPin = NodePath.join(
        fixture.worktreesRoot,
        "project",
        "sibling",
        "sibling-opencode",
      );
      for (const file of [outsidePin, worktreePin, siblingPin]) {
        yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, pinScript);
        yield* fs.chmod(file, 0o755);
      }
      const linkIntoWorktree = NodePath.join(base, "link-into-worktree");
      const linkIntoSibling = NodePath.join(base, "link-into-sibling");
      const linkFromWorktree = NodePath.join(fixture.cwd, "link-from-worktree");
      yield* fs.symlink(worktreePin, linkIntoWorktree);
      yield* fs.symlink(siblingPin, linkIntoSibling);
      yield* fs.symlink(outsidePin, linkFromWorktree);

      const modes = skipWithoutRwSandbox
        ? (["opencode-trial-ro"] as const)
        : (["opencode-trial-ro", "opencode-trial-rw-sandbox"] as const);
      const refusedCandidates = [
        ["task worktree", worktreePin],
        ["sibling worktree", siblingPin],
        ["outside symlink into task worktree", linkIntoWorktree],
        ["outside symlink into sibling worktree", linkIntoSibling],
        ["configured path inside task worktree pointing outside", linkFromWorktree],
      ] as const;

      for (const mode of modes) {
        for (const [label, candidatePath] of refusedCandidates) {
          const result = yield* Effect.result(
            Sandbox.prepare({
              ...fixture,
              mode,
              pinnedBinary: { path: candidatePath, sha256: pinSha },
            }).pipe(Effect.scoped),
          );
          assert(
            result._tag === "Failure",
            `${mode} unexpectedly accepted pinned binary (${label})`,
          );
          assert.include(result.failure.detail, "managed worktrees directory");
          assert.notInclude(result.failure.detail, fixture.worktreesRoot);
          assert.notInclude(result.failure.detail, candidatePath);
          assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
        }

        // A normal pin outside worktreesRoot still works in every mode.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({
              ...fixture,
              mode,
              binaryPath: "/nonexistent/shared-opencode",
              pinnedBinary: { path: outsidePin, sha256: pinSha },
            });
            const output = runSandbox(trial, fixture.environment);
            assert.strictEqual(output.status, 0, output.stderr);
            assert.strictEqual(output.stdout, "outside-pin-ok");
          }),
        );
        assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

interface BindMountChildSpec {
  readonly cwd: string;
  readonly worktreesRoot: string;
  readonly model: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly resultFile: string;
  readonly modes: ReadonlyArray<"opencode-trial-ro" | "opencode-trial-rw-sandbox">;
  readonly cases: ReadonlyArray<{
    readonly label: string;
    readonly path: string;
    readonly sha256: string;
    readonly expectSuccess: boolean;
  }>;
}

interface BindMountChildResult {
  readonly mode: string;
  readonly label: string;
  readonly path: string;
  readonly expectSuccess: boolean;
  readonly tag: "Success" | "Failure";
  readonly detail: string | null;
  readonly mountedDistinct: boolean;
}

if (bindMountChildSpec !== undefined) {
  it.live("runs real bind-mount Sandbox.prepare checks inside child mount namespace", () =>
    Effect.gen(function* () {
      const spec = JSON.parse(bindMountChildSpec) as BindMountChildSpec;
      const results: Array<BindMountChildResult> = [];
      for (const mode of spec.modes) {
        for (const testCase of spec.cases) {
          const outcome = yield* Effect.result(
            Effect.scoped(
              Effect.gen(function* () {
                const trial = yield* Sandbox.prepare({
                  mode,
                  cwd: spec.cwd,
                  ownedWorktree: spec.cwd,
                  worktreesRoot: spec.worktreesRoot,
                  binaryPath: "/nonexistent/shared-opencode",
                  pinnedBinary: { path: testCase.path, sha256: testCase.sha256 },
                  model: spec.model,
                  environment: spec.environment,
                  extraProtectedPathGlobs: [],
                });
                const mounted = mountedBinarySourceFromArgv(trial.argv);
                return mounted !== undefined && mounted !== testCase.path;
              }),
            ),
          );
          results.push({
            mode,
            label: testCase.label,
            path: testCase.path,
            expectSuccess: testCase.expectSuccess,
            tag: outcome._tag,
            detail: outcome._tag === "Failure" ? outcome.failure.detail : null,
            mountedDistinct: outcome._tag === "Success" ? outcome.success : false,
          });
        }
      }
      NodeFS.writeFileSync(spec.resultFile, JSON.stringify(results));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.live.skipIf(skipWithoutBwrap || bindMountChildSpec !== undefined)(
  "refuses real bind-mounted aliases of managed worktree paths and accepts an outside bind mount",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const base = NodePath.dirname(fixture.binaryPath);
      const pinScript = "#!/bin/sh\nprintf 'worktree-pin'\n";
      const outsideScript = "#!/bin/sh\nprintf 'outside-bind-ok'\n";
      const pinSha = sha256Hex(pinScript);
      const outsideSha = sha256Hex(outsideScript);

      const pinSubdir = NodePath.join(fixture.cwd, "sub");
      const worktreePin = NodePath.join(pinSubdir, "pin-opencode");
      const outsideDir = NodePath.join(base, "outside-bin-dir");
      const outsidePin = NodePath.join(outsideDir, "outside-opencode");
      const escapeLinkInSub = NodePath.join(pinSubdir, "escape-link");
      yield* fs.makeDirectory(pinSubdir, { recursive: true });
      yield* fs.makeDirectory(outsideDir, { recursive: true });
      yield* fs.writeFileString(worktreePin, pinScript);
      yield* fs.chmod(worktreePin, 0o755);
      yield* fs.writeFileString(outsidePin, outsideScript);
      yield* fs.chmod(outsidePin, 0o755);
      yield* fs.symlink(outsidePin, escapeLinkInSub);

      const aliasRoot = NodePath.join(base, "alias-root");
      const aliasProject = NodePath.join(base, "alias-project");
      const aliasSub = NodePath.join(base, "alias-sub");
      const aliasFile = NodePath.join(base, "alias-file");
      const aliasOutside = NodePath.join(base, "alias-outside");
      for (const dir of [aliasRoot, aliasProject, aliasSub, aliasOutside]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.writeFileString(aliasFile, "");

      const resultFile = NodePath.join(base, "bind-mount-results.json");
      const modes: ReadonlyArray<"opencode-trial-ro" | "opencode-trial-rw-sandbox"> =
        skipWithoutRwSandbox
          ? ["opencode-trial-ro"]
          : ["opencode-trial-ro", "opencode-trial-rw-sandbox"];
      const spec: BindMountChildSpec = {
        cwd: fixture.cwd,
        worktreesRoot: fixture.worktreesRoot,
        model: fixture.model,
        environment: fixture.environment,
        resultFile,
        modes,
        cases: [
          {
            label: "alias of worktrees root",
            path: NodePath.join(aliasRoot, "project", "current", "sub", "pin-opencode"),
            sha256: pinSha,
            expectSuccess: false,
          },
          {
            label: "alias of project folder",
            path: NodePath.join(aliasProject, "current", "sub", "pin-opencode"),
            sha256: pinSha,
            expectSuccess: false,
          },
          {
            label: "alias of worktree subfolder",
            path: NodePath.join(aliasSub, "pin-opencode"),
            sha256: pinSha,
            expectSuccess: false,
          },
          {
            label: "alias of single file inside worktree",
            path: aliasFile,
            sha256: pinSha,
            expectSuccess: false,
          },
          {
            label: "symlink inside bind-mounted subfolder pointing outside",
            path: NodePath.join(aliasSub, "escape-link"),
            sha256: outsideSha,
            expectSuccess: false,
          },
          {
            label: "ordinary bind mount outside managed tree",
            path: NodePath.join(aliasOutside, "outside-opencode"),
            sha256: outsideSha,
            expectSuccess: true,
          },
        ],
      };

      const vpBin = NodePath.resolve(import.meta.dirname, "../../../../node_modules/.bin/vp");
      const testFile = NodePath.join(import.meta.dirname, "OpenCodeTrialSandbox.test.ts");
      const child = NodeChildProcess.spawnSync(
        "/usr/bin/bwrap",
        [
          "--unshare-user",
          "--dev-bind",
          "/",
          "/",
          "--bind",
          fixture.worktreesRoot,
          aliasRoot,
          "--bind",
          NodePath.dirname(fixture.cwd),
          aliasProject,
          "--bind",
          pinSubdir,
          aliasSub,
          "--bind",
          worktreePin,
          aliasFile,
          "--bind",
          outsideDir,
          aliasOutside,
          "--",
          vpBin,
          "test",
          "run",
          testFile,
          "-t",
          "runs real bind-mount Sandbox.prepare checks inside child mount namespace",
        ],
        {
          env: { ...process.env, T3_OPENCODE_BIND_MOUNT_CHILD: JSON.stringify(spec) },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      assert.strictEqual(
        child.status,
        0,
        `bwrap bind-mount child failed (status=${String(child.status)}):\n${child.stdout}\n${child.stderr}`,
      );
      const results = JSON.parse(
        NodeFS.readFileSync(resultFile, "utf8"),
      ) as ReadonlyArray<BindMountChildResult>;
      assert.strictEqual(results.length, modes.length * spec.cases.length);
      for (const entry of results) {
        if (entry.expectSuccess) {
          assert.strictEqual(
            entry.tag,
            "Success",
            `${entry.mode} unexpectedly refused ${entry.label}: ${entry.detail ?? ""}`,
          );
          assert.isTrue(entry.mountedDistinct);
        } else {
          assert.strictEqual(
            entry.tag,
            "Failure",
            `${entry.mode} unexpectedly accepted ${entry.label}`,
          );
          assert.include(entry.detail ?? "", "managed worktrees directory");
          assert.notInclude(entry.detail ?? "", fixture.worktreesRoot);
          assert.notInclude(entry.detail ?? "", entry.path);
        }
      }
      assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(skipWithoutBwrap || bindMountChildSpec !== undefined)(
  "refuses a pinned binary configured under a symlinked worktrees root even when it links back outside",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const base = NodePath.dirname(fixture.binaryPath);
      const pinScript = "#!/bin/sh\nprintf 'outside-pin-ok'\n";
      const pinSha = sha256Hex(pinScript);

      const outsidePin = NodePath.join(base, "outside-pin");
      yield* fs.writeFileString(outsidePin, pinScript);
      yield* fs.chmod(outsidePin, 0o755);

      const symlinkedWorktreesRoot = NodePath.join(base, "worktrees-symlink-alias");
      const otherWorktreesLink = NodePath.join(base, "worktrees-other-alias");
      const escapeLink = NodePath.join(fixture.cwd, "escape-link");
      yield* fs.symlink(fixture.worktreesRoot, symlinkedWorktreesRoot);
      yield* fs.symlink(fixture.worktreesRoot, otherWorktreesLink);
      yield* fs.symlink(outsidePin, escapeLink);

      const configuredViaSymlinkedRoot = NodePath.join(
        symlinkedWorktreesRoot,
        "project",
        "current",
        "escape-link",
      );
      const configuredViaOtherLink = NodePath.join(
        otherWorktreesLink,
        "project",
        "current",
        "escape-link",
      );

      const modes = skipWithoutRwSandbox
        ? (["opencode-trial-ro"] as const)
        : (["opencode-trial-ro", "opencode-trial-rw-sandbox"] as const);
      for (const mode of modes) {
        for (const [label, candidatePath] of [
          ["symlinked worktrees root pointing back outside", configuredViaSymlinkedRoot],
          ["third symlink alias to worktrees root pointing back outside", configuredViaOtherLink],
        ] as const) {
          const result = yield* Effect.result(
            Sandbox.prepare({
              ...fixture,
              worktreesRoot: symlinkedWorktreesRoot,
              mode,
              pinnedBinary: { path: candidatePath, sha256: pinSha },
            }).pipe(Effect.scoped),
          );
          assert(
            result._tag === "Failure",
            `${mode} unexpectedly accepted pinned binary via ${label}`,
          );
          assert.include(result.failure.detail, "managed worktrees directory");
          assert.notInclude(result.failure.detail, fixture.worktreesRoot);
          assert.notInclude(result.failure.detail, symlinkedWorktreesRoot);
          assert.notInclude(result.failure.detail, candidatePath);
          assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
        }

        // A normal pin outside the symlinked worktrees root still succeeds.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const trial = yield* Sandbox.prepare({
              ...fixture,
              worktreesRoot: symlinkedWorktreesRoot,
              mode,
              binaryPath: "/nonexistent/shared-opencode",
              pinnedBinary: { path: outsidePin, sha256: pinSha },
            });
            const output = runSandbox(trial, fixture.environment);
            assert.strictEqual(output.status, 0, output.stderr);
            assert.strictEqual(output.stdout, "outside-pin-ok");
          }),
        );
        assert.deepStrictEqual(listStagedBinaryDirs(fixture.cwd), []);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("fails closed on unknown mount id, missing fdinfo mnt_id, and unreadable or malformed mountinfo", () => {
  const sampleMountInfo = [
    "47 1 252:0 / / rw,noatime - ext4 /dev/root rw",
    "99 47 0:43 /base/wt\\040space /mnt/alias\\040dir rw - tmpfs tmpfs rw",
    "101 47 0:5 mnt:[4026533057] /run/ns/sample.mnt rw - nsfs nsfs rw",
  ].join("\n");
  const mounts = Sandbox.parseMountInfo(sampleMountInfo);

  // Decodes mountinfo octal escapes and computes (device, superblock path) accurately.
  assert.deepStrictEqual(
    Sandbox.resolveMountLocation({
      mountId: "99",
      fdPath: "/mnt/alias dir/sub/pin",
      mounts,
    }),
    { device: "0:43", path: "/base/wt space/sub/pin" },
  );
  assert.deepStrictEqual(
    Sandbox.resolveMountLocation({
      mountId: "47",
      fdPath: "/opt/opencode",
      mounts,
    }),
    { device: "252:0", path: "/opt/opencode" },
  );

  // Unknown mount id -> fails closed.
  assert.throws(
    () =>
      Sandbox.resolveMountLocation({
        mountId: "999999",
        fdPath: "/opt/opencode",
        mounts,
      }),
    /mount identity/,
  );

  // Non-path mountRoot (e.g. nsfs) on the resolved handle -> fails closed.
  assert.throws(
    () =>
      Sandbox.resolveMountLocation({
        mountId: "101",
        fdPath: "/run/ns/sample.mnt",
        mounts,
      }),
    /filesystem location/,
  );

  // fdPath outside the entry's mountPoint -> fails closed.
  assert.throws(
    () =>
      Sandbox.resolveMountLocation({
        mountId: "99",
        fdPath: "/other/path",
        mounts,
      }),
    /filesystem location/,
  );

  // Missing or malformed mnt_id in fdinfo -> fails closed.
  for (const badFdInfo of ["", "pos:\t0\nflags:\t02100000\n", "mnt_id:\tnot-a-number\n"]) {
    assert.throws(() => Sandbox.parseMountIdFromFdInfo(badFdInfo), /mount identity/);
  }

  // Empty, truncated, or malformed mountinfo -> fails closed.
  for (const badMountInfo of [
    "",
    "   \n",
    "not-an-id 1 252:0 / / rw - ext4 /dev/root rw",
    "47 1 bad-device / / rw - ext4 /dev/root rw",
    "47 1 252:0 / relative-point rw - ext4 /dev/root rw",
    "47 1 252:0",
  ]) {
    assert.throws(() => Sandbox.parseMountInfo(badMountInfo), /mount information/);
  }
});
