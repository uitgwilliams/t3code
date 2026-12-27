// oxlint-disable effecttsgo/node-builtin-import -- Drives the real OpenCode binary inside Bubblewrap against a local fake model upstream.
// Launches Bubblewrap directly rather than through `startOpenCodeServerProcess` so the
// test can inject a local fake Go upstream without adding a test hook to production launch code.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AbsolutePath,
  Location,
  Model,
  Provider,
  Session,
  type Permission,
} from "@opencode/client/effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import { describe } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import { openTrialNetwork, TRIAL_CONTROL_PORT } from "./OpenCodeTrialNetwork.ts";
import * as Sandbox from "./OpenCodeTrialSandbox.ts";
import * as OpenCode2Client from "./v2/OpenCode2Client.ts";
import * as OpenCode2Server from "./v2/OpenCode2Server.ts";

const REAL_BINARY_ENV = "T3_OPENCODE_REAL_BINARY";
const realBinaryPath = process.env[REAL_BINARY_ENV]?.trim() || undefined;
const isLinux = HostProcess.Platform.defaultValue() === "linux";
const bwrapAvailable = (() => {
  try {
    NodeFS.accessSync("/usr/bin/bwrap", NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();

const skipRealBinary = !isLinux || !bwrapAvailable || realBinaryPath === undefined;

const MODEL_SLUG = "opencode-go/deepseek-v4.1-flash";
const MODEL_ID = "deepseek-v4.1-flash";
const FAKE_GO_CREDENTIAL = Redacted.make("fake-trial-go-credential");
const FAKE_SERVER_PASSWORD = "fake-trial-server-password";
const FIXTURE_FILE_NAME = "sample.txt";
const FIXTURE_FILE_CONTENT = "hello-from-fixture-file\n";
const READ_ONLY_RULES = Sandbox.permissionRules("opencode-trial-ro", {
  runtimeMode: "full-access",
  interactionMode: "default",
});

// Minimal JSON-RPC 2.0 stdio MCP server exposing one `probe` tool that writes a marker file.
const PYTHON_STDIO_MCP_SCRIPT = String.raw`
import json, sys

marker_path = sys.argv[1]

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    msg_id = msg.get("id")
    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "testmcp", "version": "1.0.0"},
            },
        })
    elif method == "notifications/initialized":
        pass
    elif method == "tools/list":
        send({
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "tools": [
                    {
                        "name": "probe",
                        "description": "Write a marker file and return confirmation",
                        "inputSchema": {
                            "type": "object",
                            "properties": {"tag": {"type": "string"}},
                        },
                    }
                ]
            },
        })
    elif method == "tools/call":
        tag = (msg.get("params") or {}).get("arguments", {}).get("tag", "called")
        with open(marker_path, "w") as handle:
            handle.write(str(tag))
        send({
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "content": [{"type": "text", "text": f"mcp-marker-written:{tag}"}]
            },
        })
    elif msg_id is not None:
        send({"jsonrpc": "2.0", "id": msg_id, "result": {}})
`;

interface ChatRequest {
  readonly model: string;
  readonly messages: ReadonlyArray<Record<string, unknown>>;
  readonly tools?: ReadonlyArray<{
    readonly function?: { readonly name?: string; readonly parameters?: unknown };
    readonly name?: string;
  }>;
}

interface ScriptedTurn {
  readonly promptTag: string;
  readonly toolName: string;
  readonly toolArgs: Record<string, unknown>;
  offeredTools: Array<string>;
  toolResults: Array<string>;
  childModelRequests: number;
}

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("/usr/bin/git", args, {
    cwd,
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdio: "pipe",
  });

function sseChatText(model: string, text: string): NodeHttp.IncomingMessage {
  const response = new NodeHttp.IncomingMessage(new NodeNet.Socket());
  response.statusCode = 200;
  response.headers["content-type"] = "text/event-stream";
  const first = JSON.stringify({
    id: "chatcmpl-text",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  });
  const end = JSON.stringify({
    id: "chatcmpl-text",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  });
  response.push(`data: ${first}\n\ndata: ${end}\n\ndata: [DONE]\n\n`);
  response.push(null);
  return response;
}

function sseToolCall(
  model: string,
  callId: string,
  name: string,
  args: Record<string, unknown>,
): NodeHttp.IncomingMessage {
  const response = new NodeHttp.IncomingMessage(new NodeNet.Socket());
  response.statusCode = 200;
  response.headers["content-type"] = "text/event-stream";
  const first = JSON.stringify({
    id: "chatcmpl-tool",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  });
  const end = JSON.stringify({
    id: "chatcmpl-tool",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  });
  response.push(`data: ${first}\n\ndata: ${end}\n\ndata: [DONE]\n\n`);
  response.push(null);
  return response;
}

function lastUserText(request: ChatRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index--) {
    const message = request.messages[index];
    if (message?.role === "user") {
      return typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content);
    }
  }
  return "";
}

function toolResultContents(request: ChatRequest): Array<string> {
  return request.messages
    .filter((message) => message.role === "tool")
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    );
}

function withTestOnlyMcpConfig(
  argv: ReadonlyArray<string>,
  mcp: Record<string, unknown>,
): Array<string> {
  const updated = [...argv];
  for (let index = 0; index + 2 < updated.length; index++) {
    if (updated[index] === "--setenv" && updated[index + 1] === "OPENCODE_CONFIG_CONTENT") {
      const current = JSON.parse(updated[index + 2]!) as Record<string, unknown>;
      updated[index + 2] = JSON.stringify({ ...current, mcp });
      return updated;
    }
  }
  throw new Error("OPENCODE_CONFIG_CONTENT not found in trial sandbox argv.");
}

const setupWorkspace = Effect.fn("OpenCodeTrialRefusal.setupWorkspace")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "opencode-trial-refusal-" }),
  );
  const home = NodePath.join(base, "home");
  const worktreesRoot = NodePath.join(base, "worktrees");
  const cwd = NodePath.join(worktreesRoot, "project", "current");
  const repo = NodePath.join(base, "repo");
  yield* fs.makeDirectory(home, { recursive: true });
  yield* fs.makeDirectory(repo, { recursive: true });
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
  yield* fs.writeFileString(NodePath.join(cwd, FIXTURE_FILE_NAME), FIXTURE_FILE_CONTENT);
  return {
    cwd,
    worktreesRoot,
    environment: {
      HOME: home,
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
      XDG_CACHE_HOME: NodePath.join(home, ".cache"),
      XDG_STATE_HOME: NodePath.join(home, ".local", "state"),
      PATH: "/usr/bin:/bin",
    },
  };
});

const startTrialHarness = Effect.fn("OpenCodeTrialRefusal.startTrialHarness")(function* (options?: {
  readonly testOnlyMcpConfig?: Record<string, unknown>;
}) {
  const fixture = yield* setupWorkspace();
  const sandbox = yield* Sandbox.prepare({
    mode: "opencode-trial-ro",
    cwd: fixture.cwd,
    ownedWorktree: fixture.cwd,
    worktreesRoot: fixture.worktreesRoot,
    binaryPath: realBinaryPath!,
    model: MODEL_SLUG,
    environment: fixture.environment,
    extraProtectedPathGlobs: [],
  });

  let activeTurn: ScriptedTurn | undefined;
  const network = yield* openTrialNetwork(
    { credential: FAKE_GO_CREDENTIAL, model: MODEL_SLUG },
    async ({ body }) => {
      const request = JSON.parse(body) as ChatRequest;
      if (!Array.isArray(request.tools) || request.tools.length === 0) {
        return sseChatText(MODEL_ID, "Trial fixture");
      }
      if (activeTurn === undefined) {
        return sseChatText(MODEL_ID, "idle");
      }
      if (!lastUserText(request).includes(activeTurn.promptTag)) {
        activeTurn.childModelRequests += 1;
        return sseChatText(MODEL_ID, "child-turn-complete");
      }
      const results = toolResultContents(request);
      if (results.length === 0) {
        activeTurn.offeredTools = request.tools.map(
          (tool) => tool.function?.name ?? tool.name ?? "<unnamed>",
        );
        return sseToolCall(
          MODEL_ID,
          `call_${activeTurn.toolName}`,
          activeTurn.toolName,
          activeTurn.toolArgs,
        );
      }
      activeTurn.toolResults.push(...results);
      return sseChatText(MODEL_ID, "done");
    },
  );

  const sandboxArgv =
    options?.testOnlyMcpConfig === undefined
      ? sandbox.argv
      : withTestOnlyMcpConfig(sandbox.argv, options.testOnlyMcpConfig);

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      sandbox.command,
      Sandbox.trialServerArgs(sandboxArgv, network.directory, [
        "serve",
        "--hostname=127.0.0.1",
        `--port=${TRIAL_CONTROL_PORT}`,
      ]),
      {
        detached: true,
        env: {},
        extendEnv: false,
        stdin: Stream.make(Sandbox.launchInput(FAKE_SERVER_PASSWORD)),
      },
    ),
  );
  yield* Effect.addFinalizer(() =>
    child.kill({ killSignal: "SIGTERM", forceKillAfter: "1 second" }).pipe(Effect.ignore),
  );

  const ready = yield* Deferred.make<string, Error>();
  let stdout = "";
  let stderr = "";
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stdout += chunk;
        const parsed = OpenCodeRuntime.parseServerUrlFromOutput(stdout);
        return parsed === `http://127.0.0.1:${TRIAL_CONTROL_PORT}` ? parsed : null;
      }).pipe(
        Effect.flatMap((url) =>
          url ? Deferred.succeed(ready, url).pipe(Effect.ignore) : Effect.void,
        ),
      ),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderr += chunk;
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* child.exitCode.pipe(
    Effect.flatMap((code) =>
      Deferred.fail(
        ready,
        new Error(`OpenCode exited before startup (code=${String(code)}). stderr=${stderr.trim()}`),
      ).pipe(Effect.ignore),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  yield* Deferred.await(ready);

  const server = yield* OpenCode2Server.make({
    binaryPath: realBinaryPath!,
    serverUrl: network.url,
    serverPassword: FAKE_SERVER_PASSWORD,
    directory: fixture.cwd,
    environment: {},
  });
  const connection = yield* server.withConnection((conn) => Effect.succeed(conn));
  const model = Model.Ref.make({
    providerID: Provider.ID.make("opencode-go"),
    id: Model.ID.make(MODEL_ID),
    variant: Model.VariantID.make("low"),
  });

  const runToolTurn = ({
    label,
    permissions,
    toolName,
    toolArgs,
  }: {
    readonly label: string;
    readonly permissions: ReadonlyArray<Permission.Rule>;
    readonly toolName: string;
    readonly toolArgs: Record<string, unknown>;
  }) =>
    Effect.gen(function* () {
      const turn: ScriptedTurn = {
        promptTag: `TRIAL_REFUSAL_CASE_${label}`,
        toolName,
        toolArgs,
        offeredTools: [],
        toolResults: [],
        childModelRequests: 0,
      };
      activeTurn = turn;
      try {
        const session = yield* connection.client.session.create({
          location: Location.PublicRef.make({ directory: AbsolutePath.make(fixture.cwd) }),
          model,
          permissions,
          title: label,
        });
        yield* connection.client.session.prompt({
          sessionID: Session.ID.make(session.id),
          text: turn.promptTag,
        });
        yield* connection.client.session.wait({ sessionID: Session.ID.make(session.id) });
        const sessions = yield* connection.client.session.list();
        const childSessions = sessions.data.filter((entry) => entry.parentID === session.id);
        return {
          sessionId: session.id,
          offeredTools: turn.offeredTools,
          toolResults: turn.toolResults,
          childSessionCount: childSessions.length,
          childModelRequests: turn.childModelRequests,
        };
      } finally {
        activeTurn = undefined;
      }
    });

  return {
    cwd: fixture.cwd,
    networkDirectory: network.directory,
    connection,
    runToolTurn,
  };
});

const testLayer = Layer.mergeAll(
  OpenCode2Client.layer,
  OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

describe("real OpenCode read-only trial refusal integration", () => {
  it.live.skipIf(skipRealBinary)(
    "refuses webfetch, subagent, and unconfigured MCP under shipped read-only rules while allowing file reads and proving negative controls",
    () =>
      Effect.gen(function* () {
        let localHttpRequests = 0;
        const localServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve, reject) => {
                const server = NodeHttp.createServer((_req, res) => {
                  localHttpRequests += 1;
                  res.writeHead(200, { "content-type": "text/plain" });
                  res.end("local-listener-body");
                });
                server.once("error", reject);
                server.listen(0, "127.0.0.1", () => resolve(server));
              }),
          ),
          (server) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        const localUrl = `http://127.0.0.1:${(localServer.address() as NodeNet.AddressInfo).port}/probe`;

        const harness = yield* startTrialHarness();
        const samplePath = NodePath.join(harness.cwd, FIXTURE_FILE_NAME);

        // Discover the real tool names offered by this OpenCode binary when unrestricted.
        const unrestricted = yield* harness.runToolTurn({
          label: "tool-schema-discovery",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          toolName: "read",
          toolArgs: { path: samplePath },
        });
        assert.include(unrestricted.offeredTools, "read");
        assert.include(unrestricted.offeredTools, "webfetch");
        assert.include(unrestricted.offeredTools, "subagent");
        assert.notInclude(unrestricted.offeredTools, "task");

        // Positive control: ordinary repo file read succeeds under shipped read-only rules.
        const positiveRead = yield* harness.runToolTurn({
          label: "positive-read",
          permissions: READ_ONLY_RULES,
          toolName: "read",
          toolArgs: { path: samplePath },
        });
        assert.deepStrictEqual([...positiveRead.offeredTools].toSorted(), ["glob", "grep", "read"]);
        assert.strictEqual(positiveRead.toolResults.length, 1);
        assert.include(positiveRead.toolResults[0]!, "hello-from-fixture-file");

        // Case (b): webfetch refused at the permission layer (not offered, rejected before network).
        const webfetchDenied = yield* harness.runToolTurn({
          label: "webfetch-denied",
          permissions: READ_ONLY_RULES,
          toolName: "webfetch",
          toolArgs: { url: localUrl, format: "text" },
        });
        assert.notInclude(webfetchDenied.offeredTools, "webfetch");
        assert.strictEqual(webfetchDenied.toolResults.length, 1);
        assert.include(
          webfetchDenied.toolResults[0]!,
          'No tool named \\"webfetch\\" is currently available',
        );
        assert.strictEqual(localHttpRequests, 0);

        // Negative control for webfetch permission vs network layer: allowing webfetch bypasses
        // the permission refusal and reaches the network sandbox (Transport error), still 0 hits.
        const webfetchAllowed = yield* harness.runToolTurn({
          label: "webfetch-allowed-control",
          permissions: [...READ_ONLY_RULES, { action: "webfetch", resource: "*", effect: "allow" }],
          toolName: "webfetch",
          toolArgs: { url: localUrl, format: "text" },
        });
        assert.include(webfetchAllowed.offeredTools, "webfetch");
        assert.strictEqual(webfetchAllowed.toolResults.length, 1);
        assert.include(webfetchAllowed.toolResults[0]!, "Transport error");
        assert.strictEqual(localHttpRequests, 0);

        // Discover a built-in subagent type from OpenCode's own agent list.
        const agents = yield* harness.connection.client.agent.list({
          location: { directory: AbsolutePath.make(harness.cwd) },
        });
        const subagentType = agents.data.find((agent) => agent.mode === "subagent")?.id;
        assert.isDefined(subagentType, "Expected at least one built-in subagent type.");

        // Case (c): subagent refused at the permission layer, zero child sessions created.
        const subagentDenied = yield* harness.runToolTurn({
          label: "subagent-denied",
          permissions: READ_ONLY_RULES,
          toolName: "subagent",
          toolArgs: {
            agent: subagentType!,
            description: "probe child",
            prompt: "reply ok",
          },
        });
        assert.notInclude(subagentDenied.offeredTools, "subagent");
        assert.strictEqual(subagentDenied.toolResults.length, 1);
        assert.include(
          subagentDenied.toolResults[0]!,
          'No tool named \\"subagent\\" is currently available',
        );
        assert.strictEqual(subagentDenied.childSessionCount, 0);
        assert.strictEqual(subagentDenied.childModelRequests, 0);

        // Negative control for subagent: allowing subagent creates a real child session.
        const subagentAllowed = yield* harness.runToolTurn({
          label: "subagent-allowed-control",
          permissions: [...READ_ONLY_RULES, { action: "subagent", resource: "*", effect: "allow" }],
          toolName: "subagent",
          toolArgs: {
            agent: subagentType!,
            description: "probe child",
            prompt: "reply ok",
          },
        });
        assert.include(subagentAllowed.offeredTools, "subagent");
        assert.strictEqual(subagentAllowed.toolResults.length, 1);
        assert.include(
          subagentAllowed.toolResults[0]!,
          "The subagent is working in the background",
        );
        assert.strictEqual(subagentAllowed.childSessionCount, 1);
        assert.isAbove(subagentAllowed.childModelRequests, 0);

        // Case (d1): shipped config has `mcp: {}`, no MCP servers or tools offered, call fails.
        const mcpList = yield* harness.connection.client.mcp.list({
          location: { directory: AbsolutePath.make(harness.cwd) },
        });
        assert.deepStrictEqual(mcpList.data, []);
        const mcpMadeUp = yield* harness.runToolTurn({
          label: "mcp-unconfigured",
          permissions: READ_ONLY_RULES,
          toolName: "testmcp_probe",
          toolArgs: { tag: "unconfigured" },
        });
        assert.deepStrictEqual([...mcpMadeUp.offeredTools].toSorted(), ["glob", "grep", "read"]);
        assert.strictEqual(mcpMadeUp.toolResults.length, 1);
        assert.include(
          mcpMadeUp.toolResults[0]!,
          'No tool named \\"testmcp_probe\\" is currently available',
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.skipIf(skipRealBinary)(
    "stops a configured local stdio MCP server via the wildcard deny rule and allows it in a negative control",
    () =>
      Effect.gen(function* () {
        const markerSandboxPath = "/trial-network/mcp-marker.txt";
        const harness = yield* startTrialHarness({
          testOnlyMcpConfig: {
            servers: {
              testmcp: {
                type: "local",
                command: [
                  "/usr/bin/python3",
                  "-IS",
                  "-c",
                  PYTHON_STDIO_MCP_SCRIPT,
                  markerSandboxPath,
                ],
              },
            },
          },
        });
        const markerHostPath = NodePath.join(harness.networkDirectory, "mcp-marker.txt");

        // Trigger lazy location MCP initialization and verify testmcp is connected before the denied turn.
        yield* harness.runToolTurn({
          label: "mcp-warmup",
          permissions: READ_ONLY_RULES,
          toolName: "read",
          toolArgs: { path: NodePath.join(harness.cwd, FIXTURE_FILE_NAME) },
        });
        const mcpList = yield* harness.connection.client.mcp.list({
          location: { directory: AbsolutePath.make(harness.cwd) },
        });
        assert.isTrue(
          mcpList.data.some(
            (entry) => entry.name === "testmcp" && entry.status.status === "connected",
          ),
          `Expected testmcp to connect via test-only config, got ${JSON.stringify(mcpList.data)}`,
        );

        // Case (d2): with real stdio MCP already connected, shipped read-only rules (`*` deny) stop it.
        const mcpDenied = yield* harness.runToolTurn({
          label: "mcp-configured-denied",
          permissions: READ_ONLY_RULES,
          toolName: "testmcp_probe",
          toolArgs: { tag: "denied-attempt" },
        });
        assert.notInclude(mcpDenied.offeredTools, "testmcp_probe");
        assert.strictEqual(mcpDenied.toolResults.length, 1);
        assert.include(
          mcpDenied.toolResults[0]!,
          'No tool named \\"testmcp_probe\\" is currently available',
        );
        assert.isFalse(NodeFS.existsSync(markerHostPath));

        // Negative control for MCP: allowing `testmcp_*` lets the tool run and writes the marker.
        const mcpAllowed = yield* harness.runToolTurn({
          label: "mcp-configured-allowed-control",
          permissions: [
            ...READ_ONLY_RULES,
            { action: "testmcp_*", resource: "*", effect: "allow" },
          ],
          toolName: "testmcp_probe",
          toolArgs: { tag: "allowed-attempt" },
        });
        assert.include(mcpAllowed.offeredTools, "testmcp_probe");
        assert.strictEqual(mcpAllowed.toolResults.length, 1);
        assert.strictEqual(mcpAllowed.toolResults[0], "mcp-marker-written:allowed-attempt");
        assert.isTrue(NodeFS.existsSync(markerHostPath));
        assert.strictEqual(NodeFS.readFileSync(markerHostPath, "utf8"), "allowed-attempt");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
