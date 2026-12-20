// oxlint-disable effecttsgo/node-builtin-import -- Drives the actual Linux mount profile with a mock OpenCode binary.
import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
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
import { openTrialNetwork, trialGoBaseUrl } from "./OpenCodeTrialNetwork.ts";
import { prepareWorktree, trialGit } from "./OpenCodeTrialWorktree.ts";
import type { Permission } from "@opencode/client/effect";
import { OpenCodeTrialSandboxMode, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";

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
      yield* rw.writeBack;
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
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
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

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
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

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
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

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !mvExchangeAvailable)(
  "rechecks Git command drivers before write-back",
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
      const included = NodePath.join(fixture.worktreesRoot, "settings");
      git(fixture.cwd, "config", "include.path", included);
      yield* fs.writeFileString(included, '[filter "fixture"]\n\tclean = fixture-command\n');
      const lateRefusal = yield* trial.writeBack.pipe(Effect.flip);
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
        const refusal = yield* trial.writeBack.pipe(Effect.flip);
        assert.strictEqual(refusal.reason, "git-command-driver", `write-back ${setting}`);
        assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
        git(fixture.cwd, "config", "--unset", setting);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !mvExchangeAvailable)(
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

      // Nested bare repository created by the trial.
      const bareRepo = NodePath.join(trial.directory, "nested", "bare-repo");
      yield* fs.makeDirectory(NodePath.join(bareRepo, "objects"), { recursive: true });
      yield* fs.makeDirectory(NodePath.join(bareRepo, "refs"), { recursive: true });
      yield* fs.writeFileString(NodePath.join(bareRepo, "HEAD"), "ref: refs/heads/main\n");
      const bareRefusal = yield* trial.writeBack.pipe(Effect.flip);
      assert.strictEqual(bareRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "nested", "bare-repo")));
      yield* fs.remove(bareRepo, { recursive: true });

      // Nested .git directory created by the trial even without extra protectedPath rules.
      const nestedGit = NodePath.join(trial.directory, "nested", ".git");
      yield* fs.makeDirectory(nestedGit, { recursive: true });
      yield* fs.writeFileString(NodePath.join(nestedGit, "HEAD"), "ref: refs/heads/main\n");
      const nestedGitRefusal = yield* trial.writeBack.pipe(Effect.flip);
      assert.strictEqual(nestedGitRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "nested", ".git")));
      yield* fs.remove(nestedGit, { recursive: true });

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
      const completedBareRefusal = yield* trial2.writeBack.pipe(Effect.flip);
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
      const modifiedBareRefusal = yield* trial3.writeBack.pipe(Effect.flip);
      assert.strictEqual(modifiedBareRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit3.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(existingBare, "config")));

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
      const symlinkHeadRefusal = yield* trial4.writeBack.pipe(Effect.flip);
      assert.strictEqual(symlinkHeadRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit4.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(symlinkHeadBare, "objects")));

      // Preserved omitted-directory objects/reftable completed into a bare repo by the trial.
      const omittedBare = NodePath.join(fixture.cwd, "nested", "omitted-bare");
      yield* fs.makeDirectory(NodePath.join(omittedBare, "objects"), { recursive: true });
      yield* fs.makeDirectory(NodePath.join(omittedBare, "reftable"), { recursive: true });
      const trial5 = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: (relative) =>
          relative === "nested/omitted-bare/objects" || relative === "nested/omitted-bare/reftable",
        writable: true,
      });
      yield* fs.writeFileString(NodePath.join(trial5.directory, "edit5.txt"), "trial edit");
      yield* fs.writeFileString(
        NodePath.join(trial5.directory, "nested", "omitted-bare", "HEAD"),
        "ref: refs/heads/main\n",
      );
      const omittedBareRefusal = yield* trial5.writeBack.pipe(Effect.flip);
      assert.strictEqual(omittedBareRefusal.reason, "nested-git-dir");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit5.txt")));
      assert.isFalse(yield* fs.exists(NodePath.join(omittedBare, "HEAD")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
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
            for (const [op, path] of [
              ["write", fixture.workspaceWrite],
              [operation, destination],
            ] as const) {
              const write = runSandbox(trial, fixture.environment, op, path);
              assert.strictEqual(write.status, 0, write.stderr);
            }
            const failure = yield* trial.writeBack.pipe(Effect.flip);
            assert.include(failure.detail, detail);
            assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
            assert.isFalse(yield* fs.exists(destination));
          }),
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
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

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !bwrapAvailable)(
  "omits hard-linked node_modules and extra-protected dirs while still refusing copied or output hard links",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const storeFile = NodePath.join(NodePath.dirname(fixture.worktreesRoot), "pnpm-store-file");
      yield* fs.writeFileString(storeFile, "store-fixture\n");

      const nodeModulesFile = NodePath.join(
        fixture.cwd,
        "node_modules",
        ".pnpm",
        "pkg",
        "index.js",
      );
      yield* fs.makeDirectory(NodePath.dirname(nodeModulesFile), { recursive: true });
      NodeFS.linkSync(storeFile, nodeModulesFile);

      const extraProtectedFile = NodePath.join(fixture.cwd, "extra-secret", "nested", "key.txt");
      yield* fs.makeDirectory(NodePath.dirname(extraProtectedFile), { recursive: true });
      NodeFS.linkSync(storeFile, extraProtectedFile);

      const extraFixture = {
        ...fixture,
        extraProtectedPathGlobs: [...fixture.extraProtectedPathGlobs, "extra-secret"],
      };

      const ro = yield* Sandbox.prepare({ ...extraFixture, mode: "opencode-trial-ro" });
      const rw = yield* Sandbox.prepare({ ...extraFixture, mode: "opencode-trial-rw-sandbox" });
      for (const sandbox of [ro, rw]) {
        assert.strictEqual(
          runSandbox(sandbox, fixture.environment, "absent", nodeModulesFile).status,
          0,
        );
        assert.strictEqual(
          runSandbox(sandbox, fixture.environment, "absent", extraProtectedFile).status,
          0,
        );
      }

      // Write-back of a new file inside node_modules is refused without applying safe edits.
      const injectedNodeModules = NodePath.join(fixture.cwd, "node_modules", "injected.js");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const trial = yield* Sandbox.prepare({
            ...extraFixture,
            mode: "opencode-trial-rw-sandbox",
          });
          assert.strictEqual(
            runSandbox(trial, fixture.environment, "write", fixture.workspaceWrite).status,
            0,
          );
          const mkdirAndWrite = NodeChildProcess.spawnSync(
            trial.command,
            [
              ...trial.argv,
              "--remount-ro",
              "/",
              "--",
              "/bin/sh",
              "-ec",
              'mkdir -p -- "$1" && printf injected > "$2"',
              "sh",
              NodePath.dirname(injectedNodeModules),
              injectedNodeModules,
            ],
            { env: fixture.environment, input: "", encoding: "utf8" },
          );
          assert.strictEqual(mkdirAndWrite.status, 0, mkdirAndWrite.stderr);
          const refused = yield* trial.writeBack.pipe(Effect.flip);
          assert.include(refused.detail, "protected or omitted path");
          assert.isFalse(yield* fs.exists(fixture.workspaceWrite));
          assert.isFalse(yield* fs.exists(injectedNodeModules));
        }),
      );

      // Write-back of a hard link created in trial output is still refused.
      const outputHardLink = NodePath.join(fixture.cwd, "hard-linked-output.txt");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const trial = yield* Sandbox.prepare({
            ...extraFixture,
            mode: "opencode-trial-rw-sandbox",
          });
          assert.strictEqual(
            runSandbox(
              trial,
              fixture.environment,
              "hardlink",
              NodePath.join(fixture.cwd, "source.txt"),
              outputHardLink,
            ).status,
            0,
          );
          const refused = yield* trial.writeBack.pipe(Effect.flip);
          assert.include(refused.detail, "hard link or special file");
          assert.isFalse(yield* fs.exists(outputHardLink));
        }),
      );

      // Normal rw write-back succeeds and preserves the hard-linked omitted directories.
      assert.strictEqual(
        runSandbox(rw, fixture.environment, "write", fixture.workspaceWrite).status,
        0,
      );
      yield* rw.writeBack;
      assert.strictEqual(yield* fs.readFileString(fixture.workspaceWrite), "written");
      assert.strictEqual(yield* fs.readFileString(nodeModulesFile), "store-fixture\n");
      assert.strictEqual(yield* fs.readFileString(extraProtectedFile), "store-fixture\n");
      const secondWrite = NodePath.join(fixture.cwd, "workspace-write-2");
      assert.strictEqual(runSandbox(rw, fixture.environment, "write", secondWrite).status, 0);
      yield* rw.writeBack;
      assert.strictEqual(yield* fs.readFileString(secondWrite), "written");
      assert.strictEqual(yield* fs.readFileString(nodeModulesFile), "store-fixture\n");

      // A hard link in a copied (non-omitted) path still aborts preparation.
      const copiedHardLink = NodePath.join(fixture.cwd, "copied-hardlink.txt");
      NodeFS.linkSync(storeFile, copiedHardLink);
      const copiedFailure = yield* Sandbox.prepare({
        ...extraFixture,
        mode: "opencode-trial-ro",
      }).pipe(Effect.flip);
      assert.include(copiedFailure.detail, "hard link or special file");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux" || !mvExchangeAvailable)(
  "preserves or fails closed without data loss on concurrent atomic saves in omitted dirs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* setup();
      const storeFile = NodePath.join(NodePath.dirname(fixture.worktreesRoot), "concurrent-store");
      yield* fs.writeFileString(storeFile, "initial-store\n");

      const nodeModulesFile = NodePath.join(
        fixture.cwd,
        "node_modules",
        ".pnpm",
        "pkg",
        "index.js",
      );
      yield* fs.makeDirectory(NodePath.dirname(nodeModulesFile), { recursive: true });
      NodeFS.linkSync(storeFile, nodeModulesFile);

      const extraProtectedFile = NodePath.join(fixture.cwd, "extra-secret", "nested", "key.txt");
      const extraDirectFile = NodePath.join(fixture.cwd, "extra-secret", "direct.txt");
      yield* fs.makeDirectory(NodePath.dirname(extraProtectedFile), { recursive: true });
      NodeFS.linkSync(storeFile, extraProtectedFile);
      yield* fs.writeFileString(extraDirectFile, "initial-direct\n");

      const atomicSave = (target: string, content: string) => {
        const temp = `${target}.tmp`;
        NodeFS.writeFileSync(temp, content);
        NodeFS.renameSync(temp, target);
      };

      let armStagingSave = false;
      let stagingChecks = 0;
      let stagingSaveRan = false;

      const trial = yield* prepareWorktree({
        cwd: fixture.cwd,
        protectedPath: (relative) => {
          const isExtra = relative === "extra-secret" || relative.startsWith("extra-secret/");
          if (armStagingSave && relative === "extra-secret") {
            stagingChecks++;
            if (stagingChecks === 2) {
              stagingSaveRan = true;
              atomicSave(nodeModulesFile, "concurrent-staging-nm\n");
              atomicSave(extraProtectedFile, "concurrent-staging-secret\n");
            }
          }
          return isExtra;
        },
        writable: true,
      });

      // Concurrent atomic saves inside nested omitted subdirs during the trial.
      yield* fs.writeFileString(NodePath.join(trial.directory, "edit1.txt"), "trial-edit-1");
      atomicSave(nodeModulesFile, "concurrent-trial-nm\n");
      atomicSave(extraProtectedFile, "concurrent-trial-secret\n");
      const firstExit = yield* Effect.exit(trial.writeBack);
      assert.strictEqual(yield* fs.readFileString(nodeModulesFile), "concurrent-trial-nm\n");
      assert.strictEqual(yield* fs.readFileString(extraProtectedFile), "concurrent-trial-secret\n");
      if (firstExit._tag === "Success") {
        assert.strictEqual(
          yield* fs.readFileString(NodePath.join(fixture.cwd, "edit1.txt")),
          "trial-edit-1",
        );
      } else {
        assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit1.txt")));
      }

      // Concurrent atomic saves inside nested omitted subdirs during write-back staging.
      yield* fs.writeFileString(NodePath.join(trial.directory, "edit2.txt"), "trial-edit-2");
      armStagingSave = true;
      const secondExit = yield* Effect.exit(trial.writeBack);
      armStagingSave = false;
      assert.isTrue(stagingSaveRan);
      assert.strictEqual(yield* fs.readFileString(nodeModulesFile), "concurrent-staging-nm\n");
      assert.strictEqual(
        yield* fs.readFileString(extraProtectedFile),
        "concurrent-staging-secret\n",
      );
      if (secondExit._tag === "Success") {
        assert.strictEqual(
          yield* fs.readFileString(NodePath.join(fixture.cwd, "edit2.txt")),
          "trial-edit-2",
        );
      } else {
        assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit2.txt")));
      }

      // Concurrent atomic save directly in the root of an omitted dir fails closed without data loss.
      yield* fs.writeFileString(NodePath.join(trial.directory, "edit3.txt"), "trial-edit-3");
      atomicSave(extraDirectFile, "concurrent-direct-secret\n");
      const directRefusal = yield* trial.writeBack.pipe(Effect.flip);
      assert.include(directRefusal.detail, "task worktree changed");
      assert.strictEqual(yield* fs.readFileString(extraDirectFile), "concurrent-direct-secret\n");
      assert.isFalse(yield* fs.exists(NodePath.join(fixture.cwd, "edit3.txt")));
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
      assert.include(refused.message, "delegate task's own worktree");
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
