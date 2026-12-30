// oxlint-disable effecttsgo/node-builtin-import -- Observe the real sandbox processes and signal a fixture over a Unix socket.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as OpenCode2Adapter from "@t3tools/provider-opencode/server/v2/adapter";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as OpenCode2Client from "@t3tools/provider-opencode/server/v2/OpenCode2Client";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import { makeTestLimits } from "../../../packages/provider-opencode/src/server/OpenCodeTestLimits.ts";
import * as Sandbox from "../../../packages/provider-opencode/src/server/OpenCodeTrialSandbox.ts";
import * as OrchestratorMcpService from "../src/mcp/OrchestratorMcpService.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../src/mcp/McpToolAccess.ts";
import * as OrchestratorHandlers from "../src/mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../src/mcp/toolkits/orchestrator/tools.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import { ClaudeProviderCapabilities } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as McpToolkitSupport from "../testkit/McpToolkitSupport.ts";

const trial: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "opencode-go/deepseek-v4.1-flash",
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" }],
};
const parentModel = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "fixture" };
const session = "ses_cancel_trial";
const shell = "sh_trial_background";
const model = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "default" };
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.optional(Schema.Unknown), title: Schema.optional(Schema.Unknown) }),
  ),
);

class TrialObservationError extends Schema.TaggedError<TrialObservationError>()(
  "TrialObservationError",
  { message: Schema.String, cause: Schema.optional(Schema.Unknown) },
) {}

const standIn = (freshFollowUp: boolean) => `#!/usr/bin/python3 -IS
import os, signal, socket, sys

with socket.socket(socket.AF_UNIX) as listener:
    listener.bind("control.sock")
    listener.listen(1)
    print(f"opencode server listening on http://{sys.argv[2].split('=')[1]}:{sys.argv[3].split('=')[1]}", flush=True)
    control, _ = listener.accept()
os.unlink("control.sock")
with control:
    with open("source.txt") as source:
        previous = source.read()
    with open("source.txt", "w") as source:
        source.write("trial again" if previous == "trial" else "trial")
    if not ${freshFollowUp ? "True" : "False"} or previous == "trial":
        with open("other.txt", "w") as source:
            source.write("also trial")
    ready, notify = os.pipe()
    detached = os.fork()
    if detached == 0:
        os.close(ready)
        control.close()
        os.setsid()
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        hold, keep_open = os.pipe()
        for fd in (notify, hold, keep_open):
            os.set_inheritable(fd, True)
        os.execl("/bin/sh", "sh", "-c",
                 f"printf 1 > /proc/self/fd/{notify}; read line < /proc/self/fd/{hold}")
    os.close(notify)
    assert os.read(ready, 1) == b"1"
    os.close(ready)
    control.sendall(f"{os.getpid()} {detached}\\n".encode())
    assert control.recv(1) == b"I"
    control.sendall(b"seen\\n")
while True:
    signal.pause()
`;

const observeJob = (directory: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      await using handle = await NodeFS.promises.open(directory);
      const socket = new NodeNet.Socket({ signal });
      const lines = NodeReadline.createInterface({ input: socket })[Symbol.asyncIterator]();
      socket.connect(`/proc/self/fd/${handle.fd}/control.sock`);
      const ready = await lines.next();
      if (ready.done)
        throw new TrialObservationError({ message: "Trial stand-in exited before editing" });
      return {
        pids: String(ready.value).split(" ").map(Number),
        close: () => socket.destroy(),
        interrupt: Effect.promise(async () => {
          socket.write("I");
          assert.strictEqual((await lines.next()).value, "seen");
        }),
      };
    },
    catch: (cause) =>
      new TrialObservationError({
        message: "Could not communicate with the trial stand-in",
        cause,
      }),
  });

const namespaceTree = (pid: number): ReadonlyArray<{ pid: number; innerPid: number }> => {
  let status: string;
  let children: string;
  try {
    status = NodeFS.readFileSync(`/proc/${pid}/status`, "utf8");
    children = NodeFS.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
  } catch (error) {
    if (Predicate.hasProperty(error, "code") && (error.code === "ENOENT" || error.code === "ESRCH"))
      return [];
    throw error;
  }
  const ids = /^NSpid:\s+([\d\t ]+)$/m.exec(status)?.[1]?.split(/\s+/);
  return [
    { pid, innerPid: Number(ids?.at(-1)) },
    ...children
      .split(/\s+/)
      .filter(Boolean)
      .flatMap((child) => namespaceTree(Number(child))),
  ];
};

const survivingProcesses = (pids: ReadonlyArray<number>, waitMs: number) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<ReadonlyArray<number>>((resolve, reject) => {
        NodeChildProcess.execFile(
          "/usr/bin/python3",
          [
            "-IS",
            "-c",
            `import os, select, sys
wait = select.poll()
pids = {}
for pid in map(int, sys.argv[2:]):
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        continue
    pids[fd] = pid
    wait.register(fd, select.POLLIN)
while pids:
    exited = wait.poll(int(sys.argv[1]))
    if not exited:
        break
    for fd, _ in exited:
        wait.unregister(fd)
        del pids[fd]
print(" ".join(map(str, pids.values())))`,
            String(waitMs),
            ...pids.map(String),
          ],
          { encoding: "utf8", timeout: 3_000, signal },
          (error, stdout) => {
            if (error) reject(error);
            else resolve(stdout.trim().split(/\s+/).filter(Boolean).map(Number));
          },
        );
      }),
    catch: (cause) =>
      new TrialObservationError({ message: "Could not observe the trial processes", cause }),
  });

const supportsTrial =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeFS.existsSync("/usr/bin/bwrap") &&
  NodeFS.existsSync("/usr/bin/python3") &&
  NodeChildProcess.execFileSync("/usr/bin/mv", ["--help"], { encoding: "utf8" }).includes(
    "--exchange",
  );

const cancelTrial = Effect.fn("OpenCodeTrialCancelStory.cancelTrial")(
  function* (
    scenario:
      | "ack"
      | "completion"
      | "unanswered"
      | "error"
      | "before"
      | "finishing"
      | "admitted"
      | "after"
      | "revoked"
      | "repeat"
      | "survivor"
      | "completed"
      | "idle-stop"
      | "fresh-same-claim"
      | "fresh-wider-claim"
      | "background-stop"
      | "background-cancel"
      | "background-failure"
      | "background-admitted"
      | "background-stream-loss"
      | "starting"
      | "missing-namespace"
      | "copy-back-error",
    testSupport?: "enabled" | "fallback",
    followUp?:
      | "next"
      | "idle-stop"
      | "startup-stop"
      | "attached-stop"
      | "fallback"
      | "missing-proof"
      | "partial-proof"
      | "unreadable-proof"
      | "restart"
      | "lost-results-after-restart"
      | "unknown-result",
    recovery?: {
      readonly boundary: "idle release" | "restart";
      readonly next?: "wake" | "plain" | "compact" | "different" | "overlap" | "wake opening";
      readonly claim:
        | "same"
        | "different"
        | "omitted"
        | "missing record"
        | "missing run"
        | "copied record"
        | "unreadable record"
        | "ambiguous record";
    },
  ) {
    const limited = testSupport === "enabled";
    const background =
      scenario.startsWith("background-") || scenario === "survivor" || scenario === "revoked";
    const admitted = scenario === "admitted" || scenario === "background-admitted";
    const freshFollowUp = scenario === "fresh-same-claim" || scenario === "fresh-wider-claim";
    const completed =
      ["completed", "idle-stop", "background-stop"].includes(scenario) || freshFollowUp;
    const claim = (paths: ReadonlyArray<string>) =>
      `Lead claim: ${JSON.stringify({ repo: "owner/project", paths })}`;
    const bothPaths = ["owner/project:source.txt", "owner/project:other.txt"];
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parentCwd = yield* checkpointWorkspace("trial-cancel-parent");
    const repo = yield* checkpointWorkspace("trial-cancel-child", {
      "source.txt": "original",
      "other.txt": "also original",
    });
    const projectId = ProjectId.make("project:trial-cancel");
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "trial-cancel-" }));
    const root = path.join(base, "worktrees");
    const cwd = path.join(root, "repo", "trial");
    const binary = path.join(base, "fixture");
    const missingInfoLauncher = path.join(base, "missing-info");
    const modules = path.join(base, "dependencies", "node_modules");
    if (testSupport)
      for (const name of [".vite", ".vite-temp", ".vitest-cache"])
        yield* fs.makeDirectory(path.join(modules, name), { recursive: true });
    yield* fs.makeDirectory(path.dirname(cwd), { recursive: true });
    yield* fs.writeFileString(binary, standIn(freshFollowUp));
    yield* fs.chmod(binary, 0o755);
    if (scenario === "missing-namespace") {
      yield* fs.writeFileString(
        missingInfoLauncher,
        `#!/usr/bin/python3 -IS
import subprocess, sys
assert sys.argv[1:3] == ["--info-fd", "3"]
sys.exit(subprocess.call(["/usr/bin/bwrap", *sys.argv[3:]]))
`,
      );
      yield* fs.chmod(missingInfoLauncher, 0o755);
    }
    NodeChildProcess.execFileSync("/usr/bin/git", ["worktree", "add", "--detach", cwd], {
      cwd: repo,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdio: "pipe",
    });
    const fixtureScope = yield* Effect.scope;
    const ready = yield* Deferred.make<Effect.Success<ReturnType<typeof observeJob>>>();
    const startPid = yield* Deferred.make<number>();
    const nextPid = yield* Deferred.make<number>();
    const nextStarting = yield* Deferred.make<ReadonlyArray<number>>();
    const reachedInterrupt = yield* Deferred.make<void>();
    const adapterInterrupted = yield* Deferred.make<void>();
    const confirmingExit = yield* Deferred.make<void>();
    const confirmedExit = yield* Deferred.make<void>();
    const confirmedAtInterruptReturn = yield* Deferred.make<boolean>();
    const atExchange = yield* Deferred.make<void>();
    const continueExchange = yield* Deferred.make<void>();
    const providerTerminal = yield* Deferred.make<string>();
    const sessionReleased = yield* Deferred.make<void>();
    const backgroundStarted = yield* Deferred.make<void>();
    const launchFailure = yield* Deferred.make<Error>();
    const verifying = yield* Deferred.make<void>();
    const finishVerifying = yield* Deferred.make<void>();
    const exitProbes = new Set<string>();
    const liveClock = yield* Clock.Clock;
    const clock = yield* TestClock.make();
    let observations: ReadonlyArray<number> = [];
    let terminalCount = 0;
    let jobPids: ReadonlyArray<number> = [];
    let promptCount = 0;
    let compactions = 0;
    let lastPromptLaunch = 0;
    let interruptCount = 0;
    let eventSubscriptions = 0;
    let shellStops = 0;
    let shellEnds = 0;
    let revoked = false;
    let launches = 0;
    let settingsReads = 0;
    let copy: string | undefined;
    let trialLaunch: Parameters<
      OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
    >[0]["trialSandbox"];
    let latestPid = 0;
    let terminal: ReadableStreamDefaultController<Uint8Array> | undefined;
    const nativeSession = () => (launches > 1 ? "ses_follow_up_trial" : session);
    const pauseFollowUp = Deferred.await(nextPid).pipe(
      Effect.flatMap((pid) =>
        Deferred.succeed(
          nextStarting,
          namespaceTree(pid).map((entry) => entry.pid),
        ),
      ),
      Effect.andThen(Effect.never),
    );
    const emit = (type: string, seq: number, data: Record<string, unknown> = {}) => {
      terminal?.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({
            id: `evt_trial_cancel_${seq}`,
            created: seq,
            type,
            data: {
              sessionID: nativeSession(),
              ...(type === "session.execution.interrupted" ? { reason: "user" } : {}),
              ...data,
            },
            durable: {
              aggregateID: nativeSession(),
              seq,
              version: type === "session.tool.success" ? 2 : 1,
            },
          })}\n\n`,
        ),
      );
    };
    const json = (body: unknown) => Response.json(body);
    const http = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const endpoint = url.pathname;
        const body =
          request.body._tag === "Uint8Array"
            ? decodeRequest(new TextDecoder().decode(request.body.body))
            : {};
        const info = {
          id: nativeSession(),
          title: typeof body.title === "string" ? body.title : "Trial",
          permissions: [],
          projectID: "global",
          model,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 1 },
          location: { directory: cwd },
        };
        let response: Response;
        switch (endpoint) {
          case "/api/info":
            if (followUp === "startup-stop" && launches === 2) return yield* pauseFollowUp;
            if (scenario === "missing-namespace" && jobPids.length === 0) {
              const pid = yield* Deferred.await(startPid);
              jobPids = namespaceTree(pid).map((entry) => entry.pid);
            }
            response = json({ version: "2.0.18", pid: 1, urls: [], paths: { tmp: "/tmp" } });
            break;
          case "/api/event":
            eventSubscriptions += 1;
            response = new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => {
                  terminal = controller;
                },
                cancel: () => {
                  terminal = undefined;
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
            break;
          case "/api/model":
          case "/api/agent":
            response = json({ location: { directory: cwd }, data: [] });
            break;
          case "/api/session":
          case `/api/session/${nativeSession()}`:
            response =
              request.method === "PATCH"
                ? new Response(null, { status: 204 })
                : json({ data: info });
            break;
          case `/api/session/${session}`:
            if (followUp === "attached-stop") return yield* pauseFollowUp;
            response = Response.json(
              {
                _tag: "SessionNotFoundError",
                sessionID: session,
                message: "Session not found",
              },
              { status: 404 },
            );
            break;
          case `/api/experimental/session/${nativeSession()}/instructions/entries/t3-code`:
            response = new Response(null, { status: 204 });
            break;
          case `/api/session/${nativeSession()}/compact`:
            compactions++;
            response = json({
              data: {
                id: body.id,
                sessionID: nativeSession(),
                time: { created: 1 },
                type: "compaction",
                payload: {},
                delivery: "steer",
              },
            });
            break;
          case `/api/session/${nativeSession()}/prompt`: {
            promptCount += 1;
            if (copy === undefined) return yield* Effect.die(new Error("Sandbox missing"));
            assert.isString(body.id);
            const firstPrompt = lastPromptLaunch !== launches;
            if (firstPrompt) {
              lastPromptLaunch = launches;
              const job = yield* observeJob(copy).pipe(Effect.orDie);
              yield* Scope.addFinalizer(fixtureScope, Effect.sync(job.close));
              yield* Deferred.succeed(ready, job);
            }
            const secondSession = recovery?.next !== undefined && launches === 2;
            emit("session.execution.started", firstPrompt ? 1 : promptCount * 10);
            if ((background || secondSession) && firstPrompt) {
              const tool = { id: "tool_shell", assistantMessageID: "msg_assistant" };
              emit("session.tool.input.started", 10, { ...tool, name: "shell" });
              emit("session.tool.called", 11, {
                ...tool,
                name: "shell",
                input: { command: "background fixture", background: true },
                executed: false,
              });
              emit("session.tool.success", 12, {
                ...tool,
                content: [{ type: "text", text: "Started" }],
                metadata: { shellID: shell },
                executed: false,
              });
            }
            response = json({
              data: {
                id: body.id,
                sessionID: nativeSession(),
                time: { created: 1 },
                type: "user",
                payload: { text: "edit source" },
                delivery: "steer",
              },
            });
            break;
          }
          case `/api/session/${nativeSession()}/interrupt`:
            interruptCount += 1;
            yield* Deferred.await(ready).pipe(Effect.flatMap((job) => job.interrupt));
            yield* Deferred.succeed(reachedInterrupt, undefined);
            if (scenario === "unanswered") return yield* Effect.never;
            if (scenario === "error") {
              response = new Response(null, { status: 500 });
              break;
            }
            emit(
              scenario === "completion"
                ? "session.execution.succeeded"
                : "session.execution.interrupted",
              background ? 13 : 2,
            );
            if (scenario === "completion") yield* Deferred.await(confirmingExit);
            response = json({ interrupted: true });
            break;
          case `/api/shell/${shell}/output`:
            response = json({
              location: { directory: cwd },
              data: { output: "started", cursor: 7, size: 7, truncated: false },
            });
            break;
          case `/api/shell/${shell}`:
            assert.strictEqual(request.method, "DELETE");
            shellStops += 1;
            yield* Deferred.await(ready).pipe(Effect.flatMap((job) => job.interrupt));
            response = new Response(null, { status: 204 });
            break;
          default:
            return yield* Effect.die(
              new Error(`Unexpected fixture request ${request.method} ${endpoint}`),
            );
        }
        return HttpClientResponse.fromWeb(request, response);
      }),
    );
    const client = yield* OpenCode2Client.make.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const runtime = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
      Effect.provide(OpenCodeRuntime.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: (file, encoding) =>
          Effect.sync(() => {
            if (scenario === "starting" && file.startsWith("/proc/")) exitProbes.add(file);
          }).pipe(Effect.andThen(fs.readFileString(file, encoding))),
      }),
      Effect.provideService(OpenCodeServerLedger.OpenCodeServerLedger, {
        track: ({ pid }) =>
          Effect.sync(() => {
            latestPid = pid;
          }).pipe(
            Effect.andThen(Deferred.succeed(launches === 2 ? nextPid : startPid, pid)),
            Effect.as(Effect.void),
          ),
      }),
    );
    const random = yield* SecureRandom.SecureRandom;
    const control = OpenCodeRuntime.controlTrialProcess(runtime);
    const makeServer = (sandbox: typeof trialLaunch, serverRuntime = control.runtime) =>
      OpenCode2Server.make({
        binaryPath: binary,
        directory: cwd,
        serverUrl: "",
        serverPassword: "",
        environment: {},
        ...(sandbox === undefined ? {} : { trialSandbox: sandbox }),
      }).pipe(
        Effect.provideService(OpenCode2Client.OpenCode2Client, client),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, serverRuntime),
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
    const adapterServices = yield* Layer.build(
      Layer.mergeAll(AdapterHarness.testLayer(), ProviderContinuationRequests.layer),
    );
    const host = Context.get(adapterServices, ProviderHost.ProviderHost);
    const ordinaryServer = yield* makeServer(undefined);
    const makeAdapter = () =>
      OpenCode2Adapter.make(
        trial.instanceId,
        (mode, policy, selectedModel, _level, trialKey, priorClaim) =>
          Effect.gen(function* () {
            launches++;
            const processControl =
              launches === 1 ? control : OpenCodeRuntime.controlTrialProcess(runtime);
            const sandbox = yield* Sandbox.prepare({
              mode,
              cwd: policy.cwd,
              ownedWorktree: policy.openCodeTrialWorktree,
              worktreesRoot: root,
              binaryPath: binary,
              model: selectedModel,
              environment: { PATH: "/usr/bin:/bin" },
              extraProtectedPathGlobs: [],
              ...(priorClaim === undefined ? {} : { priorClaim }),
              ...(testSupport
                ? {
                    resultsDirectory: Sandbox.trialResultsDirectory(base, trialKey),
                    readTestSupport: () =>
                      Effect.sync(() => {
                        settingsReads++;
                        return {
                          node: process.execPath,
                          nodeModules: [{ source: modules, target: "node_modules" }],
                        };
                      }),
                  }
                : {}),
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OpenCodeRuntime.OpenCodeRuntimeError({
                    operation: "trialSandbox",
                    detail: cause.detail,
                    cause,
                  }),
              ),
            );
            if (testSupport) {
              assert.isDefined(sandbox.tests);
              const tests = sandbox.tests!;
              const limits = makeTestLimits(tests.limits.directory, { fixture: true, seconds: 30 });
              Object.assign(tests.limits, limits, {
                args: (command: string, args: ReadonlyArray<string>) =>
                  limits
                    .args(command, args)
                    .map((arg) =>
                      (testSupport === "fallback" || (followUp === "fallback" && launches === 2)) &&
                      arg === "--property=TasksMax=512"
                        ? "--property=TasksMax=511"
                        : arg,
                    ),
                empty: scenario === "survivor" ? Effect.succeed(false) : limits.empty,
                finish: (exit: Effect.Effect<number>) =>
                  scenario === "finishing"
                    ? Deferred.succeed(atExchange, undefined).pipe(
                        Effect.andThen(Deferred.await(continueExchange)),
                        Effect.andThen(limits.finish(exit)),
                      )
                    : limits.finish(exit),
              });
            }
            copy = sandbox.argv[sandbox.argv.indexOf(cwd) - 1];
            trialLaunch = {
              ...sandbox,
              command: scenario === "missing-namespace" ? missingInfoLauncher : sandbox.command,
              goCredential: Redacted.make("fixture"),
            };
            const server = yield* makeServer(trialLaunch, processControl.runtime);
            return {
              server,
              sandbox: {
                ...sandbox,
                writeBack: <E>(admit: Effect.Effect<void, E>) =>
                  sandbox
                    .writeBack(
                      scenario === "before" || scenario === "revoked"
                        ? Deferred.succeed(atExchange, undefined).pipe(
                            Effect.andThen(Deferred.await(continueExchange)),
                            Effect.andThen(admit),
                          )
                        : admitted
                          ? admit.pipe(
                              Effect.andThen(Deferred.succeed(atExchange, undefined)),
                              Effect.andThen(Deferred.await(continueExchange)),
                            )
                          : admit,
                    )
                    .pipe(
                      Effect.andThen(
                        scenario === "after"
                          ? Deferred.succeed(atExchange, undefined).pipe(
                              Effect.andThen(Deferred.await(continueExchange)),
                            )
                          : Effect.void,
                      ),
                    ),
              },
              stop:
                scenario === "survivor" && !limited
                  ? Effect.succeed(false)
                  : Deferred.succeed(confirmingExit, undefined).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          if (scenario === "background-stream-loss") terminal?.close();
                        }),
                      ),
                      Effect.andThen(
                        limited && scenario === "ack"
                          ? Deferred.await(continueExchange)
                          : Effect.void,
                      ),
                      Effect.andThen(processControl.stop),
                      Effect.tap(() => Deferred.succeed(confirmedExit, undefined)),
                      Effect.provideService(Clock.Clock, liveClock),
                    ),
              checkAdmission: Effect.gen(function* () {
                if (revoked)
                  return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
                    operation: "trialSandbox",
                    detail: "The OpenCode trial kill switch is on.",
                  });
              }),
              enrolledProjects: [],
              allowGeneral: true,
            };
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
      ).pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, ordinaryServer),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          paths: { ...host.paths, stateDir: base },
        }),
        Effect.provide(adapterServices),
      );
    let replayAdapter = yield* makeAdapter();
    const trialAdapter = {
      ...replayAdapter,
      openSession: (input: Parameters<typeof replayAdapter.openSession>[0]) =>
        Effect.addFinalizer(() => Deferred.succeed(sessionReleased, undefined)).pipe(
          Effect.andThen(replayAdapter.openSession(input)),
          Effect.tapError((error) => Deferred.succeed(launchFailure, error)),
          Effect.map((active) => ({
            ...active,
            events: active.events.pipe(
              Stream.tap((event) =>
                Effect.gen(function* () {
                  if (
                    event.type === "provider_thread.updated" &&
                    event.providerThread.pendingBackgroundTasks?.some(
                      (task) => task.taskId === shell,
                    )
                  )
                    yield* Deferred.succeed(backgroundStarted, undefined);
                  if (
                    event.type === "turn_item.updated" &&
                    event.turnItem.type === "command_execution" &&
                    event.turnItem.nativeItemRef?.nativeId === shell &&
                    event.turnItem.completedAt !== null
                  )
                    shellEnds += 1;
                  if (event.type !== "turn.terminal") return;
                  terminalCount += 1;
                  observations = yield* survivingProcesses(jobPids, 0).pipe(Effect.orDie);
                  yield* Deferred.succeed(providerTerminal, event.status);
                }),
              ),
            ),
            interruptTurn: (input: Parameters<typeof active.interruptTurn>[0]) =>
              (scenario === "finishing"
                ? Effect.gen(function* () {
                    const result = yield* active
                      .interruptTurn(input)
                      .pipe(Effect.forkChild({ startImmediately: true }));
                    yield* Deferred.succeed(reachedInterrupt, undefined);
                    return yield* Fiber.join(result);
                  })
                : active.interruptTurn(input)
              ).pipe(
                Effect.provideService(Clock.Clock, scenario === "unanswered" ? clock : liveClock),
                Effect.tap(() =>
                  scenario === "completion"
                    ? Deferred.isDone(confirmedExit).pipe(
                        Effect.flatMap((done) =>
                          Deferred.succeed(confirmedAtInterruptReturn, done),
                        ),
                      )
                    : Effect.void,
                ),
                Effect.ensuring(Deferred.succeed(adapterInterrupted, undefined)),
              ),
          })),
        ),
    };
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const parentAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
      ...parentModel,
      driver: ProviderDriverKind.make("claudeAgent"),
      cwd: parentCwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const registry = ProviderAdapterRegistry.layerFromAdapters([parentAdapter, trialAdapter]);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const toolkit = yield* OrchestratorToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer)),
      );
      const parent = ThreadId.make("thread:trial-cancel-parent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parent,
        projectId,
        title: "Parent",
        modelSelection: parentModel,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: parentCwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parent,
        messageId: MessageId.make("message:trial-cancel-parent"),
        text:
          recovery?.claim === "copied record"
            ? `${claim(bothPaths)}\nDelegate an edit`
            : "Delegate an edit",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const parentRun = (yield* orchestrator.getThreadProjection(parent)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-trial"),
        parentThreadId: parent,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: freshFollowUp
          ? `${claim(["owner/project:source.txt"])}\nEdit source.txt.`
          : `${claim(bothPaths)}\nEdit source.txt and other.txt.`,
        modelSelection: trial,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        completionWake: "settled_only",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* orchestrator.getThreadProjection(parent)).subagents[0]!;
      const child = task.childThreadId!;
      const run = (yield* orchestrator.getThreadProjection(child)).runs[0]!;
      const send = (
        n: number,
        text = `${claim(bothPaths)}\nEdit source.txt again.`,
        wake = false,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`fix-round-${n}`),
          threadId: child,
          messageId: MessageId.make(`message:fix-round-${n}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          modelSelection: trial,
          createdBy: wake ? "agent" : "user",
          creationSource: wake ? "provider" : "web",
        });
      const claimMarkers = () =>
        fs
          .readDirectory(base)
          .pipe(
            Effect.map((entries) =>
              entries.filter((name) => name.startsWith("opencode-write-claim-")),
            ),
          );
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("trial-worktree"),
        threadId: child,
        worktreePath: cwd,
        branch: "trial",
      });
      yield* orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("release-trial"),
        threadId: child,
        runId: run.id,
      });
      yield* worker.drain();
      const before = yield* orchestrator.getThreadProjection(child);
      if (scenario === "missing-namespace") {
        const error = yield* Deferred.await(launchFailure);
        assert.instanceOf(error.cause, OpenCodeRuntime.OpenCodeRuntimeError);
        assert.strictEqual(error.cause.message, "Could not identify the trial PID namespace.");
        assert.strictEqual(promptCount, 0);
        assert.isAbove(jobPids.length, 1);
        assert.deepStrictEqual(yield* survivingProcesses(jobPids, 2_000), []);
        assert.isFalse(yield* control.stop);
        return;
      }
      assert.strictEqual(
        before.runs[0]?.status,
        "running",
        before.turnItems
          .flatMap((item) => (item.type === "error" ? [item.failure.message] : []))
          .join("\n"),
      );
      const { pids: innerPids } = yield* Deferred.await(ready);
      if (background) yield* Deferred.await(backgroundStarted);
      assert.strictEqual(innerPids.length, 2);
      assert.strictEqual(yield* fs.readFileString(path.join(copy!, "source.txt")), "trial");
      const firstPid = yield* Deferred.await(startPid);
      const launcherPid = testSupport === "fallback" ? latestPid : firstPid;
      if (testSupport === "fallback") {
        assert.notStrictEqual(launcherPid, firstPid);
        assert.isTrue(trialLaunch?.tests?.disabled);
        assert.isUndefined(trialLaunch?.tests?.started);
      }
      const group = limited
        ? (yield* fs.readFileString(
            path.join(trialLaunch!.tests!.limits.directory, "started"),
          )).split("\n")[1]!
        : undefined;
      const tree = group
        ? (yield* fs.readFileString(path.join(group, "cgroup.procs")))
            .trim()
            .split("\n")
            .flatMap((pid) => namespaceTree(Number(pid)))
        : namespaceTree(launcherPid);
      jobPids = [...new Set([launcherPid, ...tree.map(({ pid }) => pid)])];
      if (scenario === "starting" && trialLaunch) {
        const refused = yield* control.runtime
          .startOpenCodeServerProcess({
            binaryPath: binary,
            directory: cwd,
            environment: {},
            trialSandbox: { ...trialLaunch, command: path.join(base, "missing") },
          })
          .pipe(Effect.flip);
        assert.include(refused.detail, "Failed to spawn OpenCode server process");
      }
      const reconnect =
        scenario === "starting" && trialLaunch
          ? yield* control.runtime
              .startOpenCodeServerProcess({
                binaryPath: binary,
                directory: cwd,
                environment: {},
                trialSandbox: trialLaunch,
                verify: () =>
                  Deferred.succeed(verifying, undefined).pipe(
                    Effect.andThen(Deferred.await(finishVerifying)),
                    Effect.as("2.0.18"),
                  ),
              })
              .pipe(Effect.exit, Effect.forkScoped)
          : undefined;
      const exitPids = [launcherPid];
      if (reconnect) {
        yield* Deferred.await(verifying);
        assert.notStrictEqual(latestPid, launcherPid);
        const nextTree = namespaceTree(latestPid);
        jobPids = [...jobPids, ...nextTree.map(({ pid }) => pid)];
        for (const entries of [tree, nextTree]) {
          const init = entries.find(({ innerPid }) => innerPid === 1);
          assert.isDefined(init);
          exitPids.push(init!.pid);
        }
        exitPids.push(latestPid);
      }
      const roles = new Map([[launcherPid, "sandbox launcher"]]);
      for (const [index, name] of ["stand-in", "detached child"].entries()) {
        const process = tree.find(({ innerPid }) => innerPid === innerPids[index]);
        if (!process) assert.fail(`Missing live ${name}`);
        roles.set(process.pid, name);
      }

      const cancel = toolkit.handle("task_cancel", { taskId: task.id }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-local"),
          requestNamespace: "provider-session:trial-cancel",
          thread: {
            threadId: parent,
            providerSessionId: "provider-session:trial-cancel",
            providerInstanceId: parentModel.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        }),
      );
      const beforeCompletion = yield* eventSink.latestSequence({ threadId: child });
      if (scenario === "background-failure") {
        emit("session.execution.failed", 13, {
          error: { type: "provider", message: "The fixture failed." },
        });
      }
      if (scenario === "copy-back-error")
        yield* fs.writeFileString(path.join(cwd, "source.txt"), "host change");
      if (
        completed ||
        admitted ||
        ["before", "after", "revoked", "finishing", "copy-back-error"].includes(scenario)
      ) {
        emit("session.execution.succeeded", background ? 13 : 2);
        if (!completed && scenario !== "copy-back-error") {
          yield* Deferred.await(atExchange);
          if (limited && scenario !== "finishing")
            assert.deepEqual(yield* survivingProcesses(jobPids, 0), []);
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(child)).runs[0]?.status,
            "running",
          );
          if (admitted)
            assert.strictEqual(yield* fs.readFileString(path.join(cwd, "source.txt")), "original");
          if (limited && scenario === "revoked")
            assert.isFalse(
              yield* fs.exists(
                path.join(trialLaunch!.tests!.limits.directory, "copy-back-completed"),
              ),
            );
        }
      }
      if (scenario === "revoked") revoked = true;
      if (scenario === "background-stop") {
        yield* eventSink.stream({ threadId: child, afterSequence: beforeCompletion }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === run.id &&
              event.payload.status === "completed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        assert.isString((yield* orchestrator.getThreadProjection(child)).runs[0]?.checkpointId);
        for (const index of [1, 2]) {
          yield* orchestrator
            .dispatch({
              type: "run.interrupt",
              commandId: CommandId.make(`stop-background-${index}`),
              threadId: child,
              runId: run.id,
            })
            .pipe(
              Effect.catchIf(
                (error) => index === 2 && String(error.cause).includes("is not interruptible"),
                () => Effect.void,
              ),
            );
          yield* worker.drain();
        }
        assert.strictEqual(shellStops, 1);
      } else if (
        !completed &&
        !["revoked", "background-failure", "copy-back-error"].includes(scenario)
      ) {
        assert.deepInclude(yield* cancel, { status: "cancel_requested" });
        if (scenario === "repeat")
          assert.deepInclude(yield* cancel, { status: "cancel_requested" });
      }

      const drain = yield* worker.drain().pipe(Effect.forkScoped);
      if (scenario === "unanswered") {
        yield* Deferred.await(reachedInterrupt);
        yield* clock.adjust("11 seconds");
      }
      if (scenario === "before" || admitted || scenario === "after")
        yield* Deferred.await(adapterInterrupted);
      if (limited && (scenario === "ack" || scenario === "finishing")) {
        yield* Deferred.await(scenario === "ack" ? confirmingExit : reachedInterrupt);
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(child)).runs[0]?.status,
          "running",
        );
        assert.isFalse(yield* Deferred.isDone(providerTerminal));
        assert.isNotEmpty(yield* survivingProcesses(jobPids, 0));
      }
      yield* Deferred.succeed(continueExchange, undefined);
      yield* Fiber.join(drain);
      if (scenario === "completion")
        assert.isTrue(yield* Deferred.await(confirmedAtInterruptReturn));
      if (reconnect) {
        for (const pid of exitPids) assert.include([...exitProbes], `/proc/${pid}/stat`);
        yield* Deferred.succeed(finishVerifying, undefined);
        assert.isTrue((yield* Fiber.join(reconnect))._tag === "Failure");
      }
      const published = scenario === "after" || admitted || completed;
      const expectedStatus = published
        ? "completed"
        : ["survivor", "revoked", "background-failure", "copy-back-error"].includes(scenario)
          ? "failed"
          : "interrupted";
      if (completed || ["revoked", "background-failure", "copy-back-error"].includes(scenario)) {
        yield* eventSink.stream({ threadId: child, afterSequence: beforeCompletion }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === run.id &&
              event.payload.status === expectedStatus,
          ),
          Stream.runHead,
        );
        yield* worker.drain();
      }
      assert.strictEqual(
        yield* fs.readFileString(path.join(cwd, "source.txt")),
        published ? "trial" : scenario === "copy-back-error" ? "host change" : "original",
      );
      assert.strictEqual(
        yield* fs.readFileString(path.join(cwd, "other.txt")),
        published && !freshFollowUp ? "also trial" : "also original",
      );
      const after = yield* orchestrator.getThreadProjection(child);
      const terminalStatus = yield* Deferred.await(providerTerminal);
      if (scenario !== "after" && !admitted)
        assert.strictEqual(
          after.runs[0]?.status,
          expectedStatus,
          `Provider terminal: ${terminalStatus}. ${after.turnItems
            .flatMap((item) => (item.type === "error" ? [item.failure.message] : []))
            .join("\n")}`,
        );
      assert.strictEqual(terminalStatus, expectedStatus);
      if (limited && scenario !== "survivor") {
        assert.deepEqual(observations, [], "Processes still alive at the limited trial terminal");
        assert.isFalse(yield* fs.exists(path.join(cwd, "node_modules")));
      }
      assert.strictEqual(terminalCount, 1);
      assert.strictEqual(promptCount, 1);
      if (scenario === "repeat") assert.strictEqual(interruptCount, 1);
      if (scenario === "survivor") {
        if (!limited) assert.isNotEmpty(observations);
        assert.include(
          after.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.code] : [])),
          "opencode_trial_processes_survived",
        );
      } else if (
        !published &&
        !["revoked", "background-failure", "copy-back-error"].includes(scenario)
      ) {
        assert.deepStrictEqual(
          observations,
          [],
          "Processes still alive when the turn was reported interrupted",
        );
      }
      if (background) {
        if (admitted) assert.strictEqual(shellStops, 1);
        assert.deepStrictEqual(after.providerThreads[0]?.pendingBackgroundTasks, []);
        assert.strictEqual(shellEnds, 1);
        assert.deepEqual(
          after.turnItems
            .filter(
              (item) => item.type === "command_execution" && item.nativeItemRef?.nativeId === shell,
            )
            .map(({ status }) => status),
          ["interrupted"],
        );
      }
      const survivors = yield* survivingProcesses(jobPids, 2_000);
      assert.deepStrictEqual(
        survivors.map((pid) => roles.get(pid) ?? "sandbox namespace monitor"),
        [],
        "Processes still alive two seconds after cancellation settled",
      );
      if (background || freshFollowUp) {
        const released = yield* Deferred.await(sessionReleased).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.provideService(Clock.Clock, liveClock),
        );
        assert.isTrue(Option.isSome(released), "Trial session scope did not close");
        assert.isTrue(Option.isNone(yield* providerSessions.get(before.providerSessions[0]!.id)));
      }
      if (freshFollowUp) {
        const paths = ["owner/project:source.txt"];
        if (scenario === "fresh-wider-claim") paths.push("owner/project:other.txt");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("fresh-follow-up"),
          threadId: child,
          messageId: MessageId.make("message:fresh-follow-up"),
          text: `${claim(paths)}\nContinue editing.`,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          freshContext: true,
          createdBy: "user",
          creationSource: "web",
        });
        for (let attempt = 0; attempt < 5; attempt++) {
          const next = yield* worker.nextClaimableAt();
          if (Option.isNone(next)) break;
          yield* clock.setTime(DateTime.toEpochMillis(next.value));
          yield* worker.drain().pipe(Effect.provideService(Clock.Clock, clock));
          assert.strictEqual(promptCount, 1, "A fresh-context follow-up reached the provider");
        }
        const followUp = yield* orchestrator.getThreadProjection(child);
        assert.deepEqual(followUp.runs.map(({ status }) => status).sort(), ["completed", "failed"]);
        assert.include(
          followUp.turnItems.flatMap((item) =>
            item.type === "error" ? [item.failure.message] : [],
          ),
          Sandbox.missingClaimOnResume,
        );
        assert.isEmpty(followUp.providerSessions);
        assert.isTrue(Option.isNone(yield* providerSessions.get(before.providerSessions[0]!.id)));
        assert.strictEqual(yield* fs.readFileString(path.join(cwd, "other.txt")), "also original");
      }
      if (scenario === "background-stream-loss") assert.strictEqual(eventSubscriptions, 1);
      if (recovery !== undefined) {
        yield* Deferred.await(sessionReleased);
        assert.isTrue(Option.isNone(yield* providerSessions.get(before.providerSessions[0]!.id)));
        if (scenario === "idle-stop") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-idle-trial"),
            threadId: child,
          });
          yield* worker.drain();
        }
        if (recovery.boundary === "restart") replayAdapter = yield* makeAdapter();
        const [name] = yield* claimMarkers();
        assert(name !== undefined);
        const marker = path.join(base, name);
        if (recovery.claim === "missing record" || recovery.claim === "copied record") {
          const codec = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
          const record = yield* Schema.decodeEffect(codec)(yield* fs.readFileString(marker));
          const messageId =
            recovery.claim === "missing record" ? "missing" : "message:trial-cancel-parent";
          yield* fs.writeFileString(
            marker,
            yield* Schema.encodeEffect(codec)({ ...record, messageId }),
          );
        } else if (recovery.claim === "unreadable record") {
          yield* fs.remove(marker);
          yield* fs.makeDirectory(marker);
        } else if (recovery.claim === "ambiguous record" || recovery.claim === "missing run") {
          const saved = before.messages.find(({ id }) => id === run.userMessageId)!;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("updated-trial-claim"),
                threadId: child,
                runId: run.id,
                nodeId: run.rootNodeId!,
                providerInstanceId: trial.instanceId,
                occurredAt: yield* DateTime.now,
                type: "message.updated",
                payload:
                  recovery.claim === "missing run"
                    ? { ...saved, runId: RunId.make("run:missing") }
                    : { ...saved, text: `${saved.text}\n${claim(bothPaths)}` },
              },
            ],
          });
        }
        const paths =
          recovery.claim === "different" ? bothPaths.slice(0, 1) : bothPaths.toReversed();
        yield* send(
          1,
          recovery.claim === "omitted" || recovery.next === "wake opening"
            ? "Edit both files again."
            : `${claim(paths)}\nEdit both files again.`,
          recovery.next === "wake opening",
        );
        yield* worker.drain();
        const clean = scenario === "completed" || scenario === "idle-stop";
        const opens = clean && recovery.claim === "same" && recovery.next !== "wake opening";
        // Open refusals can use the normal retry budget.
        const drainRetry = Effect.gen(function* () {
          for (let attempt = 0; attempt < 5; attempt++) {
            const next = yield* worker.nextClaimableAt();
            if (Option.isNone(next)) break;
            yield* clock.setTime(DateTime.toEpochMillis(next.value));
            yield* worker.drain().pipe(Effect.provideService(Clock.Clock, clock));
          }
        });
        if (!opens) yield* drainRetry;
        const settled = yield* orchestrator.getThreadProjection(child);
        const errors = settled.turnItems.flatMap((item) =>
          item.type === "error" ? [item.failure.message] : [],
        );
        assert.strictEqual(
          settled.runs.at(-1)?.status,
          opens ? "running" : "failed",
          errors.join("\n"),
        );
        assert.strictEqual(promptCount, opens ? 2 : 1);
        if (!opens) {
          assert.isNotEmpty(errors);
          if (!clean || recovery.claim === "missing run") {
            assert.include(errors, Sandbox.missingClaimOnResume);
            assert.strictEqual(launches, 1);
          }
          if (recovery.next === "wake opening") {
            assert.include(errors, Sandbox.missingClaimOnResume);
            assert.strictEqual(launches, 1);
          }
          if (recovery.claim === "different") {
            const priorLaunches = launches;
            yield* send(2);
            yield* worker.drain();
            yield* drainRetry;
            const refused = yield* orchestrator.getThreadProjection(child);
            assert.deepEqual(
              refused.runs.map(({ status }) => status),
              ["completed", "failed", "failed"],
            );
            assert.strictEqual(launches, priorLaunches);
          }
          assert.strictEqual(
            yield* fs.readFileString(path.join(cwd, "source.txt")),
            published ? "trial" : scenario === "copy-back-error" ? "host change" : "original",
          );
          return;
        }
        if (recovery.next !== undefined) yield* Deferred.await(backgroundStarted);
        const prior = yield* eventSink.latestSequence({ threadId: child });
        emit("session.execution.succeeded", recovery.next === undefined ? 2 : 13);
        yield* eventSink.stream({ threadId: child, afterSequence: prior }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === settled.runs.at(-1)?.id &&
              event.payload.status === "completed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        assert.strictEqual(yield* fs.readFileString(path.join(cwd, "source.txt")), "trial again");
        if (recovery.next !== undefined) {
          const { next } = recovery;
          const afterOpening = yield* eventSink.latestSequence({ threadId: child });
          const message =
            next === "compact"
              ? "/compact"
              : next === "different"
                ? `${claim(bothPaths.slice(0, 1))}\nContinue.`
                : "Continue.";
          if (next === "overlap") {
            yield* Effect.all([send(2, message), send(3, message)], { concurrency: 2 });
          } else {
            yield* send(2, message, next === "wake");
          }
          yield* worker.drain();
          if (next === "wake") {
            yield* eventSink.stream({ threadId: child, afterSequence: afterOpening }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === 3 &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          }
          const result = yield* orchestrator.getThreadProjection(child);
          assert.deepEqual(
            result.runs.slice(2).map(({ status }) => status),
            next === "overlap"
              ? ["running", "queued"]
              : [next === "wake" ? "completed" : next === "different" ? "failed" : "running"],
          );
          assert.strictEqual(promptCount, next === "plain" || next === "overlap" ? 3 : 2);
          assert.strictEqual(compactions, next === "compact" ? 1 : 0);
          assert.strictEqual(launches, 2);
          assert.isTrue(Option.isSome(yield* providerSessions.get(before.providerSessions[0]!.id)));
          if (next === "overlap") {
            const afterSequence = yield* eventSink.latestSequence({ threadId: child });
            emit("session.execution.succeeded", 31);
            yield* eventSink.stream({ threadId: child, afterSequence }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.id === result.runs[2]?.id &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            yield* eventSink.stream({ threadId: child, afterSequence }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.id === result.runs[3]?.id &&
                  event.payload.status !== "queued",
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            const queued = yield* orchestrator.getThreadProjection(child);
            assert.deepEqual(
              queued.runs.slice(2).map(({ status }) => status),
              ["completed", "running"],
            );
            assert.strictEqual(promptCount, 4);
            assert.strictEqual(launches, 2);
          }
        }
        return;
      }
      const assertClosed = Effect.gen(function* () {
        for (const n of [1, 2]) {
          yield* send(n);
          yield* worker.drain();
          const state = yield* orchestrator.getThreadProjection(child);
          assert.strictEqual(state.runs.at(-1)?.status, "failed");
          assert.include(
            state.turnItems.findLast((item) => item.type === "error")?.failure.message,
            "cannot be resumed",
          );
        }
        assert.strictEqual(launches, 1);
        assert.strictEqual(promptCount, 1);
      });
      if (limited && ["ack", "revoked", "copy-back-error"].includes(scenario)) {
        yield* Deferred.await(sessionReleased);
        assert.isFalse(
          yield* fs.exists(path.join(trialLaunch!.tests!.limits.directory, "copy-back-completed")),
        );
        yield* assertClosed;
      }
      if (followUp === undefined) return;
      yield* Deferred.await(sessionReleased);
      const first = trialLaunch!.tests!.limits.directory;
      const firstResult = yield* fs.readFileString(path.join(first, "result"));
      if (
        followUp === "idle-stop" ||
        followUp === "missing-proof" ||
        followUp === "partial-proof" ||
        followUp === "unreadable-proof" ||
        followUp === "restart" ||
        followUp === "lost-results-after-restart" ||
        followUp === "unknown-result"
      ) {
        const proof = path.join(first, "copy-back-completed");
        assert.strictEqual(yield* fs.readFileString(proof), "completed\n");
        if (followUp === "idle-stop") {
          assert.deepInclude(yield* cancel, { status: "completed" });
          yield* worker.drain();
        } else if (followUp === "missing-proof") {
          yield* fs.remove(proof);
        } else if (followUp === "partial-proof") {
          yield* fs.writeFileString(proof, "complete");
        } else if (followUp === "unreadable-proof") {
          yield* fs.remove(proof);
          yield* fs.makeDirectory(proof);
        } else if (followUp === "restart" || followUp === "lost-results-after-restart") {
          if (followUp === "lost-results-after-restart")
            yield* fs.remove(first, { recursive: true });
          replayAdapter = yield* makeAdapter();
        } else {
          yield* fs.writeFileString(path.join(first, "result"), "partial");
        }
        yield* assertClosed;
        assert.strictEqual(yield* fs.readFileString(path.join(cwd, "source.txt")), "trial");
        return;
      }
      if (followUp === "startup-stop" || followUp === "attached-stop") {
        yield* Effect.all([send(1), send(2)], { concurrency: 2 });
        const pending = yield* worker.drain().pipe(Effect.forkScoped);
        const pids = yield* Deferred.await(nextStarting);
        assert.isNotEmpty(pids);
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-starting-round"),
          threadId: child,
        });
        yield* Fiber.join(pending);
        yield* worker.drain();
        assert.deepEqual(yield* survivingProcesses(pids, 0), []);
        const state = yield* orchestrator.getThreadProjection(child);
        assert.isTrue(state.runs.some((round) => round.status === "interrupted"));
        assert.strictEqual(launches, 2);
        assert.strictEqual(promptCount, 1);
        assert.strictEqual(yield* fs.readFileString(path.join(cwd, "source.txt")), "trial");
        return;
      }
      yield* send(1);
      yield* worker.drain();
      const state = yield* orchestrator.getThreadProjection(child);
      assert.strictEqual(
        state.runs.at(-1)?.status,
        "running",
        state.turnItems
          .flatMap((item) => (item.type === "error" ? [item.failure.message] : []))
          .join("\n"),
      );
      assert.strictEqual(promptCount, 2);
      assert.strictEqual(settingsReads, 2);
      assert.strictEqual(
        yield* fs.readFileString(path.join(first, "copy-back-completed")),
        "completed\n",
      );
      const next = trialLaunch!.tests!.limits.directory;
      assert.notEqual(next, first);
      assert.strictEqual(yield* fs.readFileString(path.join(copy!, "source.txt")), "trial again");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "source.txt")), "trial");
      const beforeNextCompletion = yield* eventSink.latestSequence({ threadId: child });
      emit("session.execution.succeeded", 2);
      yield* eventSink.stream({ threadId: child, afterSequence: beforeNextCompletion }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === state.runs.at(-1)?.id &&
            event.payload.status === "completed",
        ),
        Stream.runHead,
      );
      yield* worker.drain();
      if (followUp === "fallback") {
        assert.isTrue(trialLaunch?.tests?.disabled);
        assert.isFalse(yield* fs.exists(path.join(next, "copy-back-completed")));
      } else {
        assert.strictEqual(
          yield* fs.readFileString(path.join(next, "copy-back-completed")),
          "completed\n",
        );
      }
      assert.strictEqual(yield* fs.readFileString(path.join(first, "result")), firstResult);
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "source.txt")), "trial again");
    }).pipe(
      Effect.provide(
        OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              name: "trial-cancel",
              adapterRegistry: registry,
              openCodeProject: { id: projectId, workspaceRoot: repo },
            }),
          ),
        ),
      ),
    );
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live.skipIf(!supportsTrial)(
  "task_cancel reaps the trial process and its detached child without publishing",
  () => cancelTrial("ack"),
  15_000,
);
it.live.skipIf(!supportsTrial)(
  "a native completion delivered during task_cancel neither publishes nor keeps the trial alive",
  () => cancelTrial("completion"),
  15_000,
);

for (const [scenario, name] of [
  ["unanswered", "ends the job when OpenCode does not answer task_cancel"],
  ["error", "ends the job when OpenCode returns an error to task_cancel"],
  ["before", "cancels at exchange admission without publishing either file"],
  ["admitted", "publishes both files when task_cancel follows the last admission check"],
  ["after", "reports the child completed when task_cancel follows the atomic exchange"],
  ["revoked", "refuses publication when trial policy is revoked at exchange admission"],
  ["repeat", "settles the job once when task_cancel is requested twice"],
  ["survivor", "reports a distinct failure when the exit check detects a survivor"],
  ["completed", "publishes both files on normal completion"],
  ["fresh-same-claim", "refuses a finished trial's fresh-context follow-up with the same claim"],
  ["fresh-wider-claim", "refuses a finished trial's fresh-context follow-up with a wider claim"],
  ["background-stop", "run.interrupt stops a completed trial's background shell once"],
  ["background-cancel", "task_cancel clears a cancelled trial's background shell before release"],
  [
    "background-failure",
    "native failure clears the sealed trial's background shell before release",
  ],
  ["background-admitted", "task_cancel after admission stops the background shell and publishes"],
  ["background-stream-loss", "releases a sealed trial after losing its event stream"],
  ["starting", "also reaps a reconnect launched during the trial before verification finishes"],
  ["missing-namespace", "fails and reaps the sandbox when its PID namespace is unknown"],
] as const) {
  it.live.skipIf(!supportsTrial)(name, () => cancelTrial(scenario));
}

const userManager =
  NodeChildProcess.spawnSync("/usr/bin/systemctl", ["--user", "show", "-p", "Version", "--value"], {
    env: makeTestLimits(".").env,
  }).status === 0;

for (const scenario of [
  "ack",
  "finishing",
  "before",
  "admitted",
  "after",
  "survivor",
  "completed",
  "revoked",
  "copy-back-error",
] as const) {
  it.live.skipIf(!supportsTrial || !userManager)(
    `limited trial ${scenario}${userManager ? "" : " (systemd user manager unavailable)"}`,
    () => cancelTrial(scenario, "enabled"),
    15_000,
  );
}

it.live.skipIf(!supportsTrial || !userManager)(
  `unavailable limits preserve ordinary trial cancellation${userManager ? "" : " (systemd user manager unavailable)"}`,
  () => cancelTrial("ack", "fallback"),
  15_000,
);

for (const followUp of [
  "next",
  "idle-stop",
  "startup-stop",
  "attached-stop",
  "fallback",
  "missing-proof",
  "partial-proof",
  "unreadable-proof",
  "restart",
  "lost-results-after-restart",
  "unknown-result",
] as const) {
  it.live.skipIf(!supportsTrial || !userManager)(
    `handles ${followUp} after a clean limited trial`,
    () => cancelTrial("completed", "enabled", followUp),
  );
}

for (const boundary of ["idle release", "restart"] as const) {
  for (const scenario of [
    "ack",
    "before",
    "admitted",
    "after",
    "survivor",
    "copy-back-error",
    "background-failure",
    "background-stop",
    "revoked",
    "idle-stop",
  ] as const) {
    it.live.skipIf(!supportsTrial)(
      `checks write claim recovery after ${boundary} and ${scenario}`,
      () => cancelTrial(scenario, undefined, undefined, { boundary, claim: "same" }),
    );
  }
  for (const claim of [
    "same",
    "different",
    "omitted",
    "missing record",
    "missing run",
    "unreadable record",
    "ambiguous record",
  ] as const) {
    it.live.skipIf(!supportsTrial)(
      `recovers the first write claim after ${boundary}: ${claim}`,
      () => cancelTrial("completed", undefined, undefined, { boundary, claim }),
    );
  }
}
for (const next of ["wake", "plain", "compact", "different", "overlap", "wake opening"] as const) {
  it.live.skipIf(!supportsTrial)(`handles ${next} in write claim recovery`, () =>
    cancelTrial("completed", undefined, undefined, { boundary: "restart", claim: "same", next }),
  );
}
it.live.skipIf(!supportsTrial)("refuses to recover a matching claim from another thread", () =>
  cancelTrial("completed", undefined, undefined, { boundary: "restart", claim: "copied record" }),
);
