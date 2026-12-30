// oxlint-disable effecttsgo/node-builtin-import -- lays out fake opencode binaries with chmod and symlinks synchronously
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderSessionId,
  ThreadId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
} from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { OpenCodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderMaintenance from "@t3tools/provider-core/server/maintenanceResolver";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCode2Client from "./v2/OpenCode2ClientService.ts";
import { OpenCodeDriver, openCodeUpdateFor } from "./driver.ts";
import {
  OPENCODE_2_RESPONSES,
  OPENCODE_2_WORKSPACE_RESPONSES,
  replayOpenCodeServer,
} from "./probeResponses.fixture.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as HttpClientError from "effect/http/HttpClientError";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { OPENCODE_TRIAL_GO_API_KEY } from "./OpenCodeTrialConfig.ts";
import { appThread } from "@t3tools/provider-testing/adapterHarness";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { vi } from "vite-plus/test";

const serverStarts: Array<string> = [];
const reachedServer = (operation: string) =>
  Effect.sync(() => serverStarts.push(operation)).pipe(
    Effect.andThen(
      Effect.fail(
        new OpenCodeRuntime.OpenCodeRuntimeError({
          operation,
          detail: "reached a 1.x server path",
        }),
      ),
    ),
  );
const openCode2Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "opencode v2.0.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => reachedServer("connect"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const noHttp = HttpClient.make(() => Effect.die("A local binary must not be probed over HTTP"));

function isolateTrialProcessEnv(
  updates: Readonly<Record<string, string | undefined>>,
): ReadonlyMap<string, string | undefined> {
  const keys = new Set<string>([
    ...Object.keys(updates),
    ...Object.keys(process.env).filter(
      (key) => key.toUpperCase() === OPENCODE_TRIAL_GO_API_KEY || key.startsWith("OPENCODE_"),
    ),
  ]);
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    const next = updates[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  return saved;
}

function restoreTrialProcessEnv(saved: ReadonlyMap<string, string | undefined>): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const withIsolatedTrialHostEnv = Effect.fn("driverTest.withIsolatedTrialHostEnv")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-trial-refusal-" });
  const xdgData = NodePath.join(home, ".local", "share");
  const xdgConfig = NodePath.join(home, ".config");
  const xdgState = NodePath.join(home, ".local", "state");
  const xdgCache = NodePath.join(home, ".cache");
  yield* fs.makeDirectory(NodePath.join(xdgData, "opencode"), { recursive: true });
  yield* fs.writeFileString(
    NodePath.join(xdgData, "opencode", "auth.json"),
    JSON.stringify({ "opencode-go": { type: "api", key: "local-host-ordinary-fixture" } }),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      isolateTrialProcessEnv({
        HOME: home,
        USERPROFILE: home,
        XDG_DATA_HOME: xdgData,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: xdgCache,
        OPENCODE_AUTH_CONTENT: undefined,
        OPENCODE_API_KEY: undefined,
        OPENCODE_DB: ":memory:",
        OPENCODE_CONFIG_DIR: undefined,
        OPENCODE_CONFIG_CONTENT: undefined,
        [OPENCODE_TRIAL_GO_API_KEY]: undefined,
      }),
    ),
    (saved) => Effect.sync(() => restoreTrialProcessEnv(saved)),
  );
  return { home, xdgData, xdgConfig, xdgState };
});

const admittedTrialConfig = {
  schema: 1,
  enabled: true,
  killSwitch: false,
  trialEpoch: "2026-12-w1",
  enrolledProjects: [],
  allowGeneral: true,
  monthlyHeadroomStopPct: 85,
  peakWindowsEt: [],
  extraProtectedPathGlobs: [],
  arms: {
    flash: {
      model: "opencode-go/deepseek-v4.1-flash",
      enabled: true,
      categories: {
        mechanical: {
          enabled: true,
          variant: "low",
          retryVariant: null,
          assignmentMode: "live",
          sampleRate: 0.1,
          maxSameArmRetries: 0,
          dailyCap: 1,
        },
      },
    },
  },
};

const readOnlyTrialCategories = {
  "log-analysis": admittedTrialConfig.arms.flash.categories.mechanical,
};

const mixedTrialConfig = {
  ...admittedTrialConfig,
  arms: {
    flash: {
      ...admittedTrialConfig.arms.flash,
      categories: { ...readOnlyTrialCategories, ...admittedTrialConfig.arms.flash.categories },
    },
  },
};

it.effect.each([
  {
    name: "an external server is configured",
    serverUrl: "http://localhost:4096",
    reason: "require a locally owned OpenCode 2 server",
    data: null,
    loggedReason: null,
    trialKeyEnv: " ",
  },
  {
    name: "the config is unavailable",
    serverUrl: "",
    reason: "Router config does not admit this OpenCode trial model",
    data: null,
    loggedReason: "config-unavailable",
    trialKeyEnv: " ",
  },
  {
    name: "the config is invalid",
    serverUrl: "",
    reason: "Router config does not admit this OpenCode trial model",
    data: { unexpected: "private-fixture" },
    loggedReason: "invalid-config",
    trialKeyEnv: " ",
  },
  {
    name: "the requested level is unlisted",
    serverUrl: "",
    reason: "Router config does not admit this OpenCode trial level",
    data: admittedTrialConfig,
    loggedReason: "level-not-admitted",
    trialKeyEnv: "trial-credential-fixture",
    level: "unlisted-fixture",
  },
  {
    name: "the requested level is missing",
    serverUrl: "",
    reason: "Router config does not admit this OpenCode trial level",
    data: admittedTrialConfig,
    loggedReason: "level-not-admitted",
    trialKeyEnv: "trial-credential-fixture",
    level: null,
  },
  {
    name: "only a read category admits the requested write trial level",
    serverUrl: "",
    reason: "Router config does not admit this OpenCode trial mode",
    data: {
      ...admittedTrialConfig,
      arms: { flash: { ...admittedTrialConfig.arms.flash, categories: readOnlyTrialCategories } },
    },
    loggedReason: "mode-not-admitted",
    trialKeyEnv: "trial-credential-fixture",
    mode: "opencode-trial-rw-sandbox",
  },
  {
    name: "only the ordinary OpenCode Go credential is available",
    serverUrl: "",
    reason: "require a dedicated OpenCode Go API credential",
    data: admittedTrialConfig,
    loggedReason: null,
    trialKeyEnv: undefined,
  },
  {
    name: "sandbox preparation requires a task worktree",
    serverUrl: "",
    reason: "OpenCode trials require a Linux task worktree.",
    data: admittedTrialConfig,
    loggedReason: null,
    trialKeyEnv: "trial-credential-fixture",
    setupStage: "OpenCodeTrialSandboxError",
  },
])(
  "refuses an OpenCode trial before opening a server when $name",
  ({
    serverUrl,
    reason,
    data,
    loggedReason,
    trialKeyEnv,
    setupStage,
    level = "low",
    mode = "opencode-trial-ro",
  }) =>
    Effect.gen(function* () {
      const { home } = yield* withIsolatedTrialHostEnv();
      const host = yield* ProviderHost.ProviderHost;
      const instance = yield* create({ serverUrl }, noHttp, false, [
        {
          name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_AUTH_CONTENT"),
          value: '{"opencode-go":{"type":"api","key":"ordinary-fixture"}}',
          sensitive: true,
        },
        ...(trialKeyEnv === undefined
          ? []
          : [
              {
                name: ProviderInstanceEnvironmentVariableName.make(OPENCODE_TRIAL_GO_API_KEY),
                value: trialKeyEnv,
                sensitive: true,
              },
            ]),
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          readOpenCodeTrialConfig: Effect.succeed(data),
        }),
      );
      const refusalLogs: Array<unknown> = [];
      const setupWarnings: Array<unknown> = [];
      const startsBefore = serverStarts.length;
      const logger = Logger.make(({ message, logLevel }) => {
        if (
          logLevel === "Warn" &&
          Array.isArray(message) &&
          message[0] === "OpenCode trial setup failed."
        ) {
          setupWarnings.push(message[1]);
        }
        if (Array.isArray(message) && message[0] === "OpenCode trial admission refused.") {
          refusalLogs.push(message[1]);
        }
      });
      const error = yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("trial-thread"),
          providerSessionId: ProviderSessionId.make("trial-session"),
          modelSelection: {
            instanceId: instance.instanceId,
            model: "opencode-go/deepseek-v4.1-flash",
            options: [
              { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: mode },
              ...(level === null ? [] : [{ id: "variant", value: level }]),
            ],
          },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        })
        .pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.flip,
        );
      assert(error._tag === "ProviderAdapterOpenSessionError");
      assert(OpenCodeRuntime.isOpenCodeRuntimeError(error.cause));
      if (setupStage !== undefined) {
        assert.deepStrictEqual(
          {
            detail: error.cause.detail,
            message: error.cause.message,
            causeTag: (error.cause.cause as { _tag?: string } | undefined)?._tag,
            warnings: setupWarnings,
          },
          {
            detail: reason,
            message: reason,
            causeTag: setupStage,
            warnings: [{ stage: setupStage, reason }],
          },
        );
      } else {
        assert.include(error.cause.detail, reason);
        assert.deepStrictEqual(setupWarnings, []);
      }
      assert.deepStrictEqual(refusalLogs, loggedReason === null ? [] : [{ reason: loggedReason }]);
      assert.lengthOf(serverStarts, startsBefore);
    }).pipe(Effect.provide(layer)),
);

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

it.effect("refuses opencode-private-rw-v1 before starting any OpenCode process", () =>
  Effect.gen(function* () {
    const { home } = yield* withIsolatedTrialHostEnv();
    const host = yield* ProviderHost.ProviderHost;
    let runtimeCalls = 0;
    const fail = () =>
      Effect.sync(() => (runtimeCalls += 1)).pipe(Effect.andThen(Effect.die("no opencode")));
    const runtime = {
      runOpenCodeCommand: fail,
      startOpenCodeServerProcess: fail,
      connectToOpenCodeServer: fail,
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];
    const instance = yield* create({ serverUrl: "" }, noHttp, false, [
      {
        name: ProviderInstanceEnvironmentVariableName.make(OPENCODE_TRIAL_GO_API_KEY),
        value: "trial-credential-fixture",
        sensitive: true,
      },
    ]).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
      Effect.provideService(ProviderHost.ProviderHost, {
        ...host,
        readOpenCodeTrialConfig: Effect.succeed(admittedTrialConfig),
      }),
    );
    const error = yield* instance.orchestrationAdapter
      .openSession({
        threadId: ThreadId.make("private-thread"),
        providerSessionId: ProviderSessionId.make("private-session"),
        modelSelection: {
          instanceId: instance.instanceId,
          model: "opencode-go/deepseek-v4.1-flash",
          options: [
            { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-private-rw-v1" },
            { id: "variant", value: "high" },
          ],
        },
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
      })
      .pipe(Effect.provideService(HostProcess.HomeDirectory, home), Effect.flip);
    assert.strictEqual(error._tag, "ProviderAdapterOpenSessionError");
    assert(isProviderAdapterProtocolError(error.cause));
    assert.include(error.cause.detail, "supported mode");
    assert.strictEqual(runtimeCalls, 0);
  }).pipe(Effect.provide(layer)),
);

const bwrapAvailableForDriverTests = (() => {
  if (HostProcess.Platform.defaultValue() !== "linux") return false;
  try {
    NodeFS.accessSync("/usr/bin/bwrap", NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();

const makeFakeOpenCode2Http = () =>
  HttpClient.make((request) => {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/info") {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(OPENCODE_2_RESPONSES["/api/info"].body, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }
    if (pathname === "/api/event") {
      const sseStream = new ReadableStream<Uint8Array>({
        start() {
          // Keep each SSE connection open until cancelled when its scope closes.
        },
      });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(sseStream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      );
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
  });

const makeStubOpenCode2Runtime = (
  onStart?: (
    input: Parameters<OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]>[0],
  ) => void,
  onRunCommand?: (
    input: Parameters<OpenCodeRuntime.OpenCodeRuntime["Service"]["runOpenCodeCommand"]>[0],
  ) => void,
) =>
  ({
    runOpenCodeCommand: (
      input: Parameters<OpenCodeRuntime.OpenCodeRuntime["Service"]["runOpenCodeCommand"]>[0],
    ) => {
      onRunCommand?.(input);
      return Effect.succeed({ stdout: "opencode v2.3.1\n", stderr: "", code: 0 });
    },
    startOpenCodeServerProcess: (
      input: Parameters<
        OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
      >[0],
    ) =>
      Effect.gen(function* () {
        onStart?.(input);
        const url = "http://127.0.0.1:4096";
        const version = input.verify ? yield* input.verify(url) : "2.3.1";
        return {
          url,
          version,
          isRunning: Effect.succeed(true),
          exitCode: Effect.never,
        };
      }),
    connectToOpenCodeServer: () => reachedServer("connect"),
  }) as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.effect(
  "refuses trials on bad or partial binary config while ordinary OpenCode sessions keep working",
  () =>
    Effect.gen(function* () {
      const { home } = yield* withIsolatedTrialHostEnv();
      const host = yield* ProviderHost.ProviderHost;
      const starts: Array<{ readonly isTrial: boolean }> = [];
      const runtime = makeStubOpenCode2Runtime((input) => {
        starts.push({ isTrial: input.trialSandbox !== undefined });
      });
      const instance = yield* create({}, makeFakeOpenCode2Http(), true, [
        ...defaultEnvironment,
        {
          name: ProviderInstanceEnvironmentVariableName.make(OPENCODE_TRIAL_GO_API_KEY),
          value: "trial-credential-fixture",
          sensitive: true,
        },
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          readOpenCodeTrialConfig: Effect.succeed({
            ...admittedTrialConfig,
            binary: { path: "/opt/opencode" },
          }),
        }),
      );

      const refusalLogs: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "OpenCode trial admission refused.") {
          refusalLogs.push(message[1]);
        }
      });

      const trialError = yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("trial-bad-binary"),
          providerSessionId: ProviderSessionId.make("trial-bad-binary-session"),
          modelSelection: {
            instanceId: instance.instanceId,
            model: "opencode-go/deepseek-v4.1-flash",
            options: [
              { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-ro" },
              { id: "variant", value: "low" },
            ],
          },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        })
        .pipe(
          Effect.scoped,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.flip,
        );
      assert(trialError._tag === "ProviderAdapterOpenSessionError");
      assert(OpenCodeRuntime.isOpenCodeRuntimeError(trialError.cause));
      assert.include(trialError.cause.detail, "Router config does not admit");
      assert.deepStrictEqual(refusalLogs, [{ reason: "invalid-config" }]);
      assert.deepStrictEqual(starts, []);

      // Ordinary (non-trial) OpenCode session on the same driver instance succeeds unaffected.
      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("ordinary-thread"),
          providerSessionId: ProviderSessionId.make("ordinary-session"),
          modelSelection: {
            instanceId: instance.instanceId,
            model: "opencode/big-pickle",
          },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        })
        .pipe(Effect.scoped, Effect.provideService(HostProcess.HomeDirectory, home));
      assert.deepStrictEqual(starts, [{ isTrial: false }]);
    }).pipe(Effect.provide(layer)),
);

const setupDriverTrialWorktree = Effect.fn("driverTest.setupDriverTrialWorktree")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "opencode-driver-trial-" }),
  );
  const worktreesRoot = NodePath.join(base, "worktrees");
  const cwd = NodePath.join(worktreesRoot, "project", "current");
  const repo = NodePath.join(base, "repo");
  yield* fs.makeDirectory(repo, { recursive: true });
  yield* fs.makeDirectory(NodePath.dirname(cwd), { recursive: true });
  const gitEnv = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  NodeChildProcess.execFileSync("/usr/bin/git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: repo,
    env: gitEnv,
    stdio: "pipe",
  });
  NodeChildProcess.execFileSync(
    "/usr/bin/git",
    [
      "-c",
      "user.name=Trial Test",
      "-c",
      "user.email=trial@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "fixture",
    ],
    { cwd: repo, env: gitEnv, stdio: "pipe" },
  );
  NodeChildProcess.execFileSync("/usr/bin/git", ["worktree", "add", "--quiet", "--detach", cwd], {
    cwd: repo,
    env: gitEnv,
    stdio: "pipe",
  });
  yield* fs.writeFileString(NodePath.join(cwd, "source.txt"), "hello\n");
  const pinnedPath = NodePath.join(base, "pinned-opencode");
  const pinnedContent = "#!/bin/sh\nexit 0\n";
  yield* fs.writeFileString(pinnedPath, pinnedContent);
  yield* fs.chmod(pinnedPath, 0o755);
  const pinnedSha256 = NodeCrypto.createHash("sha256").update(pinnedContent).digest("hex");
  return { base, cwd, pinnedPath, pinnedSha256 };
});

const exchangeAvailable =
  bwrapAvailableForDriverTests &&
  NodeChildProcess.spawnSync("/usr/bin/mv", ["--help"], { encoding: "utf8" }).stdout?.includes(
    "--exchange",
  );

describe.skipIf(!exchangeAvailable)("OpenCode trial write-back", () => {
  it.effect.each([
    {
      name: "the kill switch is turned on",
      config: { ...admittedTrialConfig, killSwitch: true },
      reason: "kill-switch",
      detail: "The OpenCode trial kill switch is on.",
    },
    {
      name: "the admitted category is disabled",
      config: {
        ...admittedTrialConfig,
        arms: {
          flash: {
            ...admittedTrialConfig.arms.flash,
            categories: {
              mechanical: {
                ...admittedTrialConfig.arms.flash.categories.mechanical,
                enabled: false,
              },
            },
          },
        },
      },
      reason: "model-not-admitted",
      detail: "The Router config does not admit this OpenCode trial model.",
    },
    {
      name: "the settings file is removed",
      config: null,
      reason: "config-unavailable",
      detail:
        "The Router config does not admit this OpenCode trial model because the settings are unavailable.",
    },
    {
      name: "the write category is disabled while a read category stays live",
      initialConfig: mixedTrialConfig,
      config: {
        ...mixedTrialConfig,
        arms: {
          flash: {
            ...mixedTrialConfig.arms.flash,
            categories: {
              ...readOnlyTrialCategories,
              mechanical: {
                ...admittedTrialConfig.arms.flash.categories.mechanical,
                enabled: false,
              },
            },
          },
        },
      },
      reason: "mode-not-admitted",
      detail: "The Router config does not admit this OpenCode trial mode.",
    },
  ])("refuses staged trial output when $name", ({ config, reason, detail, initialConfig }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home } = yield* withIsolatedTrialHostEnv();
      const host = yield* ProviderHost.ProviderHost;
      const { base, cwd, pinnedPath, pinnedSha256 } = yield* setupDriverTrialWorktree();
      const settings = NodePath.join(base, "trial-settings.json");
      const binary = { path: pinnedPath, sha256: pinnedSha256 };
      yield* fs.writeFileString(
        settings,
        JSON.stringify({ ...(initialConfig ?? admittedTrialConfig), binary }),
      );
      const readSettings = fs.readFileString(settings).pipe(
        Effect.map((contents): unknown => JSON.parse(contents)),
        Effect.orElseSucceed(() => null),
      );
      const sessionID = "ses_trialwritebackfixture";
      const model = {
        providerID: "opencode-go",
        id: "deepseek-v4.1-flash",
        variant: "low",
      };
      let events: ReadableStreamDefaultController<Uint8Array> | undefined;
      const fallback = makeFakeOpenCode2Http();
      const http = HttpClient.make((request, url) => {
        switch (url.pathname) {
          case "/api/event":
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      events = controller;
                    },
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                ),
              ),
            );
          case "/api/session":
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  data: {
                    id: sessionID,
                    title: "Trial write-back",
                    permissions: [],
                    projectID: "global",
                    model,
                    cost: 0,
                    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                    time: { created: 1, updated: 1 },
                    location: { directory: cwd },
                  },
                }),
              ),
            );
          case `/api/session/${sessionID}/prompt`:
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  data: {
                    id: "msg_trialwritebackfixture",
                    sessionID,
                    time: { created: 1 },
                    type: "user",
                    payload: { text: "Apply the trial edit." },
                    delivery: "steer",
                  },
                }),
              ),
            );
          case `/api/experimental/session/${sessionID}/instructions/entries/t3-code`:
          case `/api/session/${sessionID}/model`:
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
            );
          default:
            return fallback.execute(request);
        }
      });
      let copy: string | undefined;
      const runtime = makeStubOpenCode2Runtime(({ trialSandbox }) => {
        const argv = trialSandbox?.argv;
        copy = argv?.[argv.indexOf("--bind") + 1];
      });
      const instance = yield* create({ binaryPath: pinnedPath }, http, true, [
        ...defaultEnvironment,
        {
          name: ProviderInstanceEnvironmentVariableName.make(OPENCODE_TRIAL_GO_API_KEY),
          value: "trial-credential-fixture",
          sensitive: true,
        },
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          paths: { ...host.paths, baseDir: base },
          readOpenCodeTrialConfig: readSettings,
        }),
      );
      const source = NodePath.join(cwd, "source.txt");
      yield* fs.chmod(source, 0o640);
      const tree = () =>
        Object.fromEntries(
          ["", ...NodeFS.readdirSync(cwd, { recursive: true, encoding: "utf8" })].map((name) => {
            const path = NodePath.join(cwd, name);
            const stat = NodeFS.lstatSync(path);
            return [
              name,
              { mode: stat.mode, bytes: stat.isFile() ? NodeFS.readFileSync(path) : null },
            ];
          }),
        );
      const baseline = tree();
      const refusals: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "OpenCode trial admission refused.")
          refusals.push(message[1]);
      });
      yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(instance.orchestrationAdapter, {
          modelSelection: {
            instanceId: instance.instanceId,
            model: `${model.providerID}/${model.id}`,
            options: [
              { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" },
              { id: "variant", value: model.variant },
            ],
          },
          runtimePolicy: { cwd, openCodeTrialWorktree: cwd, runtimeMode: "full-access" },
        });
        const thread = yield* harness.ensureThread();
        const turn = yield* thread.startTurn(
          'Lead claim: {"repo":"owner/project","paths":["source.txt"]}\nApply the trial edit.',
        );
        const privateCopy = copy;
        assert(privateCopy !== undefined && events !== undefined);
        yield* fs.writeFileString(NodePath.join(privateCopy, "source.txt"), "trial edit\n");
        yield* fs.chmod(NodePath.join(privateCopy, "source.txt"), 0o755);
        const native = NodeFS.promises;
        const { copyFile } = native;
        let stagingCopies = 0;
        using _sync = { [Symbol.dispose]: NodeModule.syncBuiltinESMExports };
        using _copy = vi.spyOn(native, "copyFile").mockImplementation(async (src, dest, mode) => {
          await copyFile(src, dest, mode);
          if (
            typeof dest === "string" &&
            NodePath.dirname(dest).startsWith(
              NodePath.join(NodePath.dirname(privateCopy), "writeback-"),
            ) &&
            dest.endsWith("/staged/source.txt")
          ) {
            stagingCopies++;
            if (config === null) await native.unlink(settings);
            else await native.writeFile(settings, JSON.stringify({ ...config, binary }));
          }
        });
        NodeModule.syncBuiltinESMExports();
        const terminalEvent = {
          id: "evt_trialwritebacksucceeded0000",
          created: 1,
          type: "session.execution.succeeded",
          data: { sessionID },
          durable: { aggregateID: sessionID, seq: 1, version: 1 },
        };
        events.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(terminalEvent)}\n\n`));
        const terminal = yield* turn.awaitTerminal();
        assert.strictEqual(stagingCopies, 1);
        assert.deepStrictEqual(
          { status: terminal.status, tree: tree() },
          { status: "failed", tree: baseline },
        );
        assert(terminal.status === "failed");
        assert.strictEqual(terminal.failure.message, detail);
        assert.deepStrictEqual(refusals, [{ reason }]);
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
    }).pipe(Effect.provide(layer)),
  );
});

it.effect.skipIf(!bwrapAvailableForDriverTests)(
  "refuses a trial when pinned binary verification fails or admission changes mid-session",
  () =>
    Effect.gen(function* () {
      const { home } = yield* withIsolatedTrialHostEnv();
      const host = yield* ProviderHost.ProviderHost;
      const fixture = yield* setupDriverTrialWorktree();
      const secretCredential = "super-secret-trial-go-credential-value";
      const validBinary = { path: fixture.pinnedPath, sha256: fixture.pinnedSha256 };

      let currentConfig: Record<string, unknown> = {
        ...admittedTrialConfig,
        binary: { path: fixture.pinnedPath, sha256: "f".repeat(64) },
      };
      const trialStarts: Array<string> = [];
      const runtime = makeStubOpenCode2Runtime((input) => {
        if (input.trialSandbox !== undefined) {
          trialStarts.push(input.binaryPath);
        }
      });
      const instance = yield* create(
        { binaryPath: "/nonexistent/shared-opencode" },
        makeFakeOpenCode2Http(),
        false,
        [
          ...defaultEnvironment,
          {
            name: ProviderInstanceEnvironmentVariableName.make(OPENCODE_TRIAL_GO_API_KEY),
            value: secretCredential,
            sensitive: true,
          },
        ],
      ).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          paths: { ...host.paths, baseDir: fixture.base },
          readOpenCodeTrialConfig: Effect.sync(() => currentConfig),
        }),
      );

      const setupWarnings: Array<unknown> = [];
      const admissionRefusals: Array<unknown> = [];
      const logger = Logger.make(({ message, logLevel }) => {
        if (
          logLevel === "Warn" &&
          Array.isArray(message) &&
          message[0] === "OpenCode trial setup failed."
        ) {
          setupWarnings.push(message[1]);
        }
        if (Array.isArray(message) && message[0] === "OpenCode trial admission refused.") {
          admissionRefusals.push(message[1]);
        }
      });

      const threadId = ThreadId.make("trial-pinned-thread");
      const selection = {
        instanceId: instance.instanceId,
        model: "opencode-go/deepseek-v4.1-flash",
        options: [
          { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-ro" },
          { id: "variant", value: "low" },
        ],
      } as const;
      const runtimePolicy = {
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        cwd: fixture.cwd,
        openCodeTrialWorktree: fixture.cwd,
      };

      // Hash mismatch refuses before server start and logs a clear reason without secrets.
      const mismatchError = yield* instance.orchestrationAdapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("trial-mismatch"),
          modelSelection: selection,
          runtimePolicy,
        })
        .pipe(
          Effect.scoped,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.flip,
        );
      assert(mismatchError._tag === "ProviderAdapterOpenSessionError");
      assert(OpenCodeRuntime.isOpenCodeRuntimeError(mismatchError.cause));
      assert.include(mismatchError.cause.detail, "SHA-256 does not match");
      assert.notInclude(mismatchError.cause.detail, secretCredential);
      assert.notInclude(JSON.stringify(setupWarnings), secretCredential);
      assert.strictEqual(setupWarnings.length, 1);
      assert.deepStrictEqual(trialStarts, []);

      // Valid pinned binary opens the trial session, then mid-session binary changes fail checkAdmission.
      currentConfig = { ...admittedTrialConfig, binary: validBinary };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* instance.orchestrationAdapter
            .openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("trial-mid-session"),
              modelSelection: selection,
              runtimePolicy,
            })
            .pipe(
              Effect.provideService(HostProcess.HomeDirectory, home),
              Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
            );
          assert.deepStrictEqual(trialStarts, [fixture.pinnedPath]);

          const now = DateTime.makeUnsafe("2026-12-22T00:00:00.000Z");
          const makeTurnInput = (idSuffix: string, providerInstanceId: ProviderInstanceId) => ({
            appThread: appThread({
              threadId,
              modelSelection: selection,
              now,
              projectId: ProjectId.make("project"),
              title: "trial",
              runtimeMode: "full-access",
              interactionMode: "default",
              worktreePath: fixture.cwd,
            }),
            threadId,
            providerThread: {
              id: ProviderThreadId.make(`provider-thread-${idSuffix}`),
              driver: ProviderDriverKind.make("opencode"),
              providerInstanceId,
              providerSessionId: ProviderSessionId.make(`trial-mid-session-${idSuffix}`),
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle" as const,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
            runId: RunId.make(`run-${idSuffix}`),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make(`attempt-${idSuffix}`),
            rootNodeId: NodeId.make(`node-${idSuffix}`),
            modelSelection: selection,
            runtimePolicy,
            message: {
              messageId: MessageId.make(`msg-${idSuffix}`),
              text: 'Lead claim: {"repo":"owner/project","paths":["source.txt"]}',
              attachments: [],
              createdBy: "user" as const,
              creationSource: "web" as const,
            },
          });
          const turnInput = makeTurnInput("pinned", instance.instanceId);

          currentConfig = {
            ...admittedTrialConfig,
            binary: validBinary,
            arms: {
              flash: {
                ...admittedTrialConfig.arms.flash,
                categories: {
                  mechanical: {
                    ...admittedTrialConfig.arms.flash.categories.mechanical,
                    variant: "high",
                  },
                },
              },
            },
          };
          const levelError = yield* session
            .startTurn(turnInput)
            .pipe(
              Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
              Effect.flip,
            );
          assert(
            levelError._tag === "ProviderAdapterTurnStartError",
            "Expected admission to reject the changed level",
          );
          assert(OpenCodeRuntime.isOpenCodeRuntimeError(levelError.cause));
          assert.include(
            levelError.cause.detail,
            "Router config does not admit this OpenCode trial level",
          );
          assert.deepStrictEqual(admissionRefusals, [{ reason: "level-not-admitted" }]);

          for (const mutated of [
            { ...admittedTrialConfig, binary: { ...validBinary, sha256: "0".repeat(64) } },
            { ...admittedTrialConfig, binary: { ...validBinary, path: "/opt/other/opencode" } },
            admittedTrialConfig,
          ]) {
            admissionRefusals.length = 0;
            currentConfig = mutated;
            const turnError = yield* session
              .startTurn(turnInput)
              .pipe(
                Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
                Effect.flip,
              );
            assert(turnError._tag === "ProviderAdapterTurnStartError");
            assert(OpenCodeRuntime.isOpenCodeRuntimeError(turnError.cause));
            assert.include(
              turnError.cause.detail,
              "The OpenCode trial policy changed during the session.",
            );
            assert.deepStrictEqual(admissionRefusals, [{ reason: "policy-changed" }]);
          }
        }),
      );

      // Adding `binary` mid-session when the session started without one is also refused.
      currentConfig = admittedTrialConfig;
      const unpinnedInstance = yield* create(
        { binaryPath: fixture.pinnedPath },
        makeFakeOpenCode2Http(),
        false,
        [
          ...defaultEnvironment,
          {
            name: ProviderInstanceEnvironmentVariableName.make(OPENCODE_TRIAL_GO_API_KEY),
            value: secretCredential,
            sensitive: true,
          },
        ],
      ).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          paths: { ...host.paths, baseDir: fixture.base },
          readOpenCodeTrialConfig: Effect.sync(() => currentConfig),
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* unpinnedInstance.orchestrationAdapter
            .openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("trial-mid-session-unpinned"),
              modelSelection: selection,
              runtimePolicy,
            })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home));
          admissionRefusals.length = 0;
          currentConfig = { ...admittedTrialConfig, binary: validBinary };
          const now = DateTime.makeUnsafe("2026-12-22T00:00:00.000Z");
          const turnError = yield* session
            .startTurn({
              appThread: appThread({
                threadId,
                modelSelection: selection,
                now,
                projectId: ProjectId.make("project"),
                title: "trial",
                runtimeMode: "full-access",
                interactionMode: "default",
                worktreePath: fixture.cwd,
              }),
              threadId,
              providerThread: {
                id: ProviderThreadId.make("provider-thread-unpinned"),
                driver: ProviderDriverKind.make("opencode"),
                providerInstanceId: unpinnedInstance.instanceId,
                providerSessionId: ProviderSessionId.make("trial-mid-session-unpinned"),
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle" as const,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
              runId: RunId.make("run-unpinned"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-unpinned"),
              rootNodeId: NodeId.make("node-unpinned"),
              modelSelection: selection,
              runtimePolicy,
              message: {
                messageId: MessageId.make("msg-unpinned"),
                text: 'Lead claim: {"repo":"owner/project","paths":["source.txt"]}',
                attachments: [],
                createdBy: "user" as const,
                creationSource: "web" as const,
              },
            })
            .pipe(
              Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
              Effect.flip,
            );
          assert(turnError._tag === "ProviderAdapterTurnStartError");
          assert(OpenCodeRuntime.isOpenCodeRuntimeError(turnError.cause));
          assert.include(
            turnError.cause.detail,
            "The OpenCode trial policy changed during the session.",
          );
          assert.deepStrictEqual(admissionRefusals, [{ reason: "policy-changed" }]);
        }),
      );
    }).pipe(Effect.provide(layer)),
);

it.live.skipIf(!bwrapAvailableForDriverTests)(
  "never probes or executes the configured pinned binary directly on the trial path",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home } = yield* withIsolatedTrialHostEnv();
      const host = yield* ProviderHost.ProviderHost;
      const fixture = yield* setupDriverTrialWorktree();
      const markerPath = NodePath.join(fixture.base, "pinned-executed-marker");
      const markerScript = `#!/bin/sh\nprintf 'executed' > "${markerPath}"\nexit 0\n`;
      yield* fs.writeFileString(fixture.pinnedPath, markerScript);
      yield* fs.chmod(fixture.pinnedPath, 0o755);
      const pinnedSha256 = NodeCrypto.createHash("sha256").update(markerScript).digest("hex");

      const probedCommands: Array<{
        readonly binaryPath: string;
        readonly args: ReadonlyArray<string>;
      }> = [];
      const trialLaunches: Array<{
        readonly command: string;
        readonly mountedBinary: string | undefined;
      }> = [];
      const runtime = makeStubOpenCode2Runtime(
        (input) => {
          if (input.trialSandbox === undefined) return;
          let mountedBinary: string | undefined;
          for (let index = 0; index + 2 < input.trialSandbox.argv.length; index++) {
            if (
              input.trialSandbox.argv[index] === "--ro-bind" &&
              input.trialSandbox.argv[index + 2] === "/opt/opencode"
            ) {
              mountedBinary = input.trialSandbox.argv[index + 1];
              break;
            }
          }
          trialLaunches.push({
            command: input.trialSandbox.command,
            mountedBinary,
          });
        },
        (input) => {
          probedCommands.push({ binaryPath: input.binaryPath, args: input.args });
        },
      );

      let currentConfig: Record<string, unknown> = {
        ...admittedTrialConfig,
        binary: { path: fixture.pinnedPath, sha256: pinnedSha256 },
      };
      const instance = yield* create(
        { binaryPath: "/nonexistent/shared-opencode" },
        makeFakeOpenCode2Http(),
        false,
        [
          ...defaultEnvironment,
          {
            name: ProviderInstanceEnvironmentVariableName.make(OPENCODE_TRIAL_GO_API_KEY),
            value: "trial-credential-fixture",
            sensitive: true,
          },
        ],
      ).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          paths: { ...host.paths, baseDir: fixture.base },
          readOpenCodeTrialConfig: Effect.sync(() => currentConfig),
        }),
      );

      const selection = {
        instanceId: instance.instanceId,
        model: "opencode-go/deepseek-v4.1-flash",
        options: [
          { id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-ro" },
          { id: "variant", value: "low" },
        ],
      } as const;
      const runtimePolicy = {
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        cwd: fixture.cwd,
        openCodeTrialWorktree: fixture.cwd,
      };

      // Opening a pinned trial session launches only Bubblewrap with a staged copy and never probes the pinned path.
      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("trial-no-probe-valid"),
          providerSessionId: ProviderSessionId.make("trial-no-probe-valid-session"),
          modelSelection: selection,
          runtimePolicy,
        })
        .pipe(Effect.scoped, Effect.provideService(HostProcess.HomeDirectory, home));

      assert.deepStrictEqual(
        probedCommands,
        [],
        "driver must never probe the configured pinned binary path",
      );
      assert.strictEqual(trialLaunches.length, 1);
      assert.strictEqual(trialLaunches[0]?.command, "/usr/bin/bwrap");
      assert.isDefined(trialLaunches[0]?.mountedBinary);
      assert.notStrictEqual(trialLaunches[0]?.mountedBinary, fixture.pinnedPath);
      assert.isFalse(NodeFS.existsSync(markerPath));

      // A failing pinned verification also never probes or executes the pinned path.
      currentConfig = {
        ...admittedTrialConfig,
        binary: { path: fixture.pinnedPath, sha256: "0".repeat(64) },
      };
      const refused = yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("trial-no-probe-mismatch"),
          providerSessionId: ProviderSessionId.make("trial-no-probe-mismatch-session"),
          modelSelection: selection,
          runtimePolicy,
        })
        .pipe(Effect.scoped, Effect.provideService(HostProcess.HomeDirectory, home), Effect.flip);
      assert(refused._tag === "ProviderAdapterOpenSessionError");
      assert(OpenCodeRuntime.isOpenCodeRuntimeError(refused.cause));
      assert.include(refused.cause.detail, "SHA-256 does not match");
      assert.deepStrictEqual(
        probedCommands,
        [],
        "driver must never probe a mismatched pinned binary path",
      );
      assert.strictEqual(trialLaunches.length, 1);
      assert.isFalse(NodeFS.existsSync(markerPath));
    }).pipe(Effect.provide(layer)),
);

const layer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer({ allowsWorkspaceRead: () => Effect.succeed(true) }),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode2Runtime),
  // Warm the lazy client module once so TestClock tests don't advance past timeouts during TS transform.
  Layer.effectDiscard(
    OpenCode2Client.makeLazy.pipe(
      Effect.flatMap((client) =>
        client.connect({ baseUrl: "http://127.0.0.1:4096", password: "" }),
      ),
      Effect.provideService(HttpClient.HttpClient, noHttp),
    ),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)));

const defaultEnvironment: Parameters<typeof OpenCodeDriver.create>[0]["environment"] = [
  {
    name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_AUTH_CONTENT"),
    sensitive: true,
    value: "{}",
  },
  {
    name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_API_KEY"),
    sensitive: true,
    value: "",
  },
];

const create = (
  config: Partial<OpenCodeSettings>,
  http: HttpClient.HttpClient,
  enabled = true,
  environment: Parameters<typeof OpenCodeDriver.create>[0]["environment"] = defaultEnvironment,
  instanceName = "opencode-test",
) =>
  OpenCodeDriver.create({
    instanceId: ProviderInstanceId.make(instanceName),
    displayName: undefined,
    environment,
    enabled,
    usageAccess: Effect.succeed(true),
    config: { ...OpenCodeDriver.defaultConfig(), ...config },
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));

const openCode2Project = "/work/project-with-config";
const openCode2Model = (providerID: string, id: string, name: string) => ({
  id,
  modelID: id,
  providerID,
  name,
  package: "@opencode/ai/providers/openai-compatible",
  settings: {},
  compatibility: {},
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1789516800000 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 1000000, output: 65536 },
});
// Serves one machine catalog everywhere plus extra models for the project directory.
const makeOpenCode2ProjectInstance = (
  projectCatalog: "listed" | "models-unavailable" | "providers-unavailable",
) =>
  Effect.gen(function* () {
    const machineModels = [openCode2Model("opencode", "big-pickle", "Big Pickle")];
    const projectModels = [
      ...machineModels,
      openCode2Model("uni", "medium-gpt", "Medium GPT"),
      openCode2Model("uni", "large-gpt", "Large GPT"),
    ];
    const replay = replayOpenCodeServer(
      { ...OPENCODE_2_RESPONSES, ...OPENCODE_2_WORKSPACE_RESPONSES },
      "secret",
    );
    const server = HttpClient.make((request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname !== "/api/model" && pathname !== "/api/provider") {
        return replay.execute(request);
      }
      const directory = Option.getOrUndefined(
        UrlParams.getFirst(request.urlParams, "location[directory]"),
      );
      const isProject = directory === openCode2Project;
      const data = pathname === "/api/provider" ? [] : isProject ? projectModels : machineModels;
      const unavailable =
        isProject &&
        ((pathname === "/api/model" && projectCatalog === "models-unavailable") ||
          (pathname === "/api/provider" && projectCatalog === "providers-unavailable"));
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          // An external server without a requested location answers for its own default.
          new Response(
            JSON.stringify({ location: { directory: directory ?? "/srv/remote" }, data }),
            {
              status: unavailable ? 503 : 200,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
      );
    });
    const instance = yield* create(
      { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
      server,
    );
    const ready = yield* instance.snapshot.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.status === "ready"),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(ready);
    // Catalog reads repeat until two agree, so let them settle on the test clock.
    return (cwd: string) =>
      Effect.gen(function* () {
        const read = yield* Effect.forkChild(instance.snapshotForCwd!(cwd));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(read);
      });
  });

it.layer(layer)("OpenCodeDriver runtime selection", (it) => {
  it.effect(
    "refreshes only a due Go inventory and publishes its variants with the settled receipt",
    () =>
      Effect.gen(function* () {
        const requested: string[] = [];
        let change: "initial" | "failed" | "empty" | "updated" | "without-go" = "initial";
        const otherModel = openCode2Model("opencode", "test-model", "Test Model");
        const replay = replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret", requested);
        const server = HttpClient.make((request) => {
          const { hostname, pathname } = new URL(request.url);
          assert.strictEqual(request.method, "GET");
          const go = hostname === "127.0.0.1";
          const catalog = go ? change : "initial";
          if (pathname === "/api/model") {
            requested.push(pathname);
            const model = openCode2Model(
              go ? "opencode-go" : "opencode",
              "test-model",
              "Test Model",
            );
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  location: { directory: "/work" },
                  data:
                    catalog === "empty"
                      ? []
                      : catalog === "without-go"
                        ? [otherModel]
                        : [
                            {
                              ...model,
                              variants: [
                                { id: catalog === "updated" ? "high" : "low", settings: {} },
                              ],
                            },
                            ...(catalog === "updated"
                              ? [openCode2Model("opencode-go", "new-model", "New Model")]
                              : []),
                            ...(go ? [otherModel] : []),
                          ],
                }),
              ),
            );
          }
          if (pathname === "/api/provider") {
            requested.push(pathname);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                catalog === "failed"
                  ? Response.json(
                      { _tag: "InternalServerError", message: "synthetic failure" },
                      { status: 500 },
                    )
                  : Response.json({ location: { directory: "/work" }, data: [] }),
              ),
            );
          }
          if (pathname === "/api/experimental/usage/limits") {
            requested.push(pathname);
            const window = { percent: 12, limited: false, resetsAt: 4_000_000_000_000 };
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  location: { directory: "/work" },
                  data: {
                    workspace: {
                      id: "ws_go",
                      name: "Go",
                      usageURL: "https://example.invalid/usage",
                    },
                    go: { rolling: window, weekly: window, monthly: window },
                    budgets: [],
                  },
                }),
              ),
            );
          }
          return replay.execute(request);
        });
        const go = yield* create(
          { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
          server,
        );
        const other = yield* create(
          { serverUrl: "http://localhost:4097", serverPassword: "secret" },
          server,
          true,
          undefined,
          "opencode-other",
        );
        const changes: ServerProvider[] = [];
        yield* go.snapshot.streamChanges.pipe(
          Stream.runForEach((snapshot) => Effect.sync(() => changes.push(snapshot))),
          Effect.forkScoped,
        );
        yield* TestClock.adjust("5 seconds");
        const initial = yield* go.snapshot.getSnapshot;
        const otherInitial = yield* other.snapshot.getSnapshot;
        assert.strictEqual(initial.status, "ready");
        assert.isAbove(Date.parse(initial.catalogFetchedAt!), Date.parse(initial.checkedAt));
        assert.strictEqual(otherInitial.instanceId, "opencode-other");
        assert.strictEqual(otherInitial.models[0]?.slug, "opencode/test-model");
        const initialReads = requested.filter((path) => path === "/api/provider").length;
        const usageReads = requested.filter(
          (path) => path === "/api/experimental/usage/limits",
        ).length;
        yield* TestClock.adjust("19 minutes");
        assert.strictEqual(
          requested.filter((path) => path === "/api/provider").length,
          initialReads,
        );

        const publicationsBeforeUnchangedRefresh = changes.length;
        yield* TestClock.adjust("1 minute");
        const unchangedReads = requested.filter((path) => path === "/api/provider").length;
        assert.isAbove(unchangedReads, initialReads);
        const unchangedPublications = changes.length;
        const unchangedFetchedAt = (yield* go.snapshot.getSnapshot).catalogFetchedAt;
        yield* TestClock.adjust(Duration.millis(20 * 60_000 - 1));
        assert.strictEqual(
          requested.filter((path) => path === "/api/provider").length,
          unchangedReads,
        );

        change = "failed";
        yield* TestClock.adjust("1 millis");
        assert.isAbove(requested.filter((path) => path === "/api/provider").length, unchangedReads);
        assert.isAbove(unchangedPublications, publicationsBeforeUnchangedRefresh);
        assert.isAbove(Date.parse(unchangedFetchedAt!), Date.parse(initial.catalogFetchedAt!));
        assert.strictEqual((yield* go.snapshot.getSnapshot).catalogFetchedAt, unchangedFetchedAt);
        change = "empty";
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* go.snapshot.getSnapshot).catalogFetchedAt, unchangedFetchedAt);
        const modelsBeforeUpdate = requested.filter((path) => path === "/api/model").length;

        change = "updated";
        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("250 millis");
        const updated = yield* go.snapshot.getSnapshot;
        assert.strictEqual(updated.checkedAt, initial.checkedAt);
        assert.strictEqual(
          requested.filter((path) => path === "/api/model").length,
          modelsBeforeUpdate + 2,
        );
        assert.isAbove(
          Date.parse(updated.catalogFetchedAt!),
          Date.parse(initial.catalogFetchedAt!),
        );
        assert.deepStrictEqual(
          updated.models.map((model) => model.slug),
          ["opencode-go/new-model", "opencode-go/test-model", "opencode/test-model"],
        );
        const variants = (provider: ServerProvider) =>
          provider.models
            .find((model) => model.slug === "opencode-go/test-model")
            ?.capabilities?.optionDescriptors?.find((descriptor) => descriptor.id === "variant");
        assert.include(JSON.stringify(variants(updated)), '"id":"high"');
        assert.equal(
          changes
            .filter((candidate) => candidate.catalogFetchedAt === initial.catalogFetchedAt)
            .every((candidate) => JSON.stringify(variants(candidate)).includes('"id":"low"')),
          true,
        );
        assert.equal(
          changes
            .filter((candidate) => candidate.catalogFetchedAt === updated.catalogFetchedAt)
            .every((candidate) => JSON.stringify(variants(candidate)).includes('"id":"high"')),
          true,
        );
        assert.strictEqual(
          (yield* other.snapshot.getSnapshot).catalogFetchedAt,
          otherInitial.catalogFetchedAt,
        );
        // Both instances reread limits every five minutes; catalog refreshes add no reads.
        const usageReadsAfterRefreshes = requested.filter(
          (path) => path === "/api/experimental/usage/limits",
        ).length;
        assert.strictEqual(usageReadsAfterRefreshes, usageReads + 2 * 10);
        yield* go.snapshot.refreshUsage?.() ?? Effect.void;
        assert.strictEqual(
          (yield* go.snapshot.getSnapshot).catalogFetchedAt,
          updated.catalogFetchedAt,
        );
        assert.strictEqual(
          requested.filter((path) => path === "/api/experimental/usage/limits").length,
          usageReadsAfterRefreshes + 1,
        );

        change = "without-go";
        const modelsBeforeRemoval = requested.filter((path) => path === "/api/model").length;
        yield* TestClock.adjust("20 minutes");
        yield* TestClock.adjust("250 millis");
        assert.strictEqual(
          requested.filter((path) => path === "/api/model").length,
          modelsBeforeRemoval + 2,
        );
        const withoutGo = yield* go.snapshot.getSnapshot;
        assert.deepStrictEqual(
          withoutGo.models.map((model) => model.slug),
          ["opencode/test-model"],
        );

        change = "updated";
        yield* TestClock.adjust("19 minutes");
        assert.strictEqual(
          requested.filter((path) => path === "/api/model").length,
          modelsBeforeRemoval + 2,
        );
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust("250 millis");
        assert.deepStrictEqual(
          (yield* go.snapshot.getSnapshot).models.map((model) => model.slug),
          updated.models.map((model) => model.slug),
        );
        assert.strictEqual(
          requested.filter((path) => path === "/api/model").length,
          modelsBeforeRemoval + 4,
        );
        assert.strictEqual(
          requested.filter((path) => path.includes("session") || path.includes("prompt")).length,
          0,
        );
      }).pipe(Effect.scoped),
  );

  it.effect("never starts a 1.x server for an OpenCode 2 instance", () =>
    Effect.gen(function* () {
      const instance = yield* create({}, noHttp);
      // Let the startup status check finish so lazy text-generation loading only records its own start.
      yield* Effect.yieldNow;
      yield* instance.snapshot.refresh;
      serverStarts.length = 0;
      yield* Effect.flip(
        instance.textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "hello",
          modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
        }),
      );
      assert.deepStrictEqual(serverStarts, ["start"]);
    }),
  );

  it.effect.each([
    { version: "2.3.0", enabled: false, config: '{"compaction":{"auto":true}}' },
    { version: "2.3.1", enabled: true, config: '{"compaction":{"background":false}}' },
    { version: "2.5.1", enabled: false, config: '{"compaction":{env:CONFIG}}' },
    {
      version: "2.3.1",
      enabled: false,
      config: '{ /* local */ "compaction": {"buffer": 8000,}, "model": "opencode/big-pickle", }',
      expected: { compaction: { buffer: 8000, background: false }, model: "opencode/big-pickle" },
    },
  ])(
    "starts OpenCode $version with background compaction enabled=$enabled",
    ({ version, enabled, config, expected }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<string | undefined>();
        yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-compaction"),
          displayName: undefined,
          environment: [{ name: "OPENCODE_CONFIG_CONTENT", value: config, sensitive: false }],
          enabled: true,
          usageAccess: Effect.succeed(false),
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(
            TestProviderHost.layer({
              settings: { ...DEFAULT_SERVER_SETTINGS, backgroundCompactionEnabled: enabled },
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, noHttp),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
            ...openCode2Runtime,
            runOpenCodeCommand: () =>
              Effect.succeed({ stdout: `opencode v${version}\n`, stderr: "", code: 0 }),
            startOpenCodeServerProcess: ({ environment }) =>
              Deferred.succeed(started, environment?.OPENCODE_CONFIG_CONTENT).pipe(
                Effect.andThen(reachedServer("start")),
              ),
          }),
        );
        const content = yield* Deferred.await(started);
        if (expected) assert.deepStrictEqual(JSON.parse(content ?? "null"), expected);
        else assert.strictEqual(content, config);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["1.18.32", "opencode v2.2.4", "opencode v2.2.5"])(
    "advertises native goal support only for supported OpenCode versions: %s",
    (version) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-goal-capability-" });
        const binaryPath = NodePath.join(
          root,
          "lib",
          "node_modules",
          "@opencode",
          "cli",
          "bin",
          "opencode",
        );
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "");
        const instance = yield* create({ binaryPath }, noHttp).pipe(
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
            ...openCode2Runtime,
            runOpenCodeCommand: () => Effect.succeed({ stdout: version, stderr: "", code: 0 }),
          }),
        );
        yield* instance.snapshot.resolveMaintenance({ fresh: true });
        const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
        assert.equal(
          capabilities.turns.supportsNativeGoals === true,
          version.endsWith("2.2.5") || version.endsWith("2.2.6"),
        );
      }),
  );

  it.effect.each(["allowed", "revoked mid-scan", "missing policy"] as const)(
    "checks a cold OpenCode 2 directory's inventory when admission is %s",
    (admission) =>
      Effect.gen(function* () {
        // OpenCode 2.2.7: touching a location lists it as loaded with built-in commands and skills
        // at once, while provider.list waits for the scan that adds the project's skills.
        const scanEnded = yield* Deferred.make<void>();
        const workspaceReads: Array<string> = [];
        let allowed = true;
        const builtinSkills = JSON.stringify({
          location: { directory: "/work" },
          data: (
            JSON.parse(OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body).data as Array<{
              id: string;
            }>
          ).filter((skill) => skill.id !== "plum"),
        });
        // A real skill file under a top-level /builtin directory keeps its path.
        const allSkills = OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body.replace(
          "/work/.opencode/",
          "/builtin/work/.opencode/",
        );
        const http = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          if (Option.isSome(UrlParams.getFirst(request.urlParams, "location[directory]"))) {
            workspaceReads.push(path);
          }
          const json = (body: string) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(JSON.parse(body))));
          const afterScan = (body: string) =>
            Deferred.await(scanEnded).pipe(Effect.andThen(json(body)));
          switch (path) {
            case "/api/info":
              return json(
                JSON.stringify({
                  ...JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body),
                  version: "2.2.7",
                }),
              );
            case "/api/event":
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(new ReadableStream(), {
                    headers: { "content-type": "text/event-stream" },
                  }),
                ),
              );
            case "/api/debug/location":
              return json('[{"directory":"/work"}]');
            case "/api/provider":
            case "/api/model":
              return afterScan('{"location":{"directory":"/work"},"data":[]}');
            case "/api/model/default":
              return afterScan('{"location":{"directory":"/work"}}');
            case "/api/command":
              return json(OPENCODE_2_WORKSPACE_RESPONSES["/api/command"].body);
            case "/api/skill":
              return Deferred.isDone(scanEnded).pipe(
                Effect.flatMap((done) => json(done ? allSkills : builtinSkills)),
              );
            default:
              return Effect.die(`Unexpected request: ${path}`);
          }
        });
        const host = yield* ProviderHost.ProviderHost;
        const { allowsWorkspaceRead: _allowsWorkspaceRead, ...hostWithoutPolicy } = host;
        const instance = yield* create({ serverUrl: "http://127.0.0.1:4096" }, http).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...hostWithoutPolicy,
            ...(admission === "missing policy"
              ? {}
              : { allowsWorkspaceRead: () => Effect.sync(() => allowed) }),
          }),
        );

        const snapshot = yield* instance.snapshotForCwd!("/work").pipe(
          Effect.exit,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        if (admission === "revoked mid-scan") {
          assert.include(workspaceReads, "/api/skill");
          assert.include(workspaceReads, "/api/model");
          allowed = false;
        }
        const beforeScanEnd = workspaceReads.slice();
        yield* Deferred.succeed(scanEnded, undefined);
        yield* TestClock.adjust("30 seconds");
        const result = yield* Fiber.join(snapshot);
        if (admission !== "allowed") {
          assert(Exit.isFailure(result));
          assert.deepEqual(workspaceReads, beforeScanEnd);
          if (admission === "missing policy") assert.isEmpty(workspaceReads);
          return;
        }
        const { skills } = yield* result;
        assert.include(
          skills.map((skill) => skill.name),
          "plum",
        );
        assert.deepEqual(
          skills.map((skill) => skill.path),
          ["skill://opencode", "/builtin/work/.opencode/skills/plum/SKILL.md", "skill://report"],
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each(["probe", "error", "empty"] as const)(
    "recovers discovery without a manual refresh after %s",
    (initialCatalog) =>
      Effect.gen(function* () {
        const releaseCatalog = yield* Deferred.make<void>();
        const discoveryLogs: Array<Record<string, unknown>> = [];
        const logger = Logger.make(({ message, fiber }) => {
          if (Array.isArray(message) && message.includes("OpenCode discovery failed")) {
            discoveryLogs.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
          }
        });
        let catalogAvailable = false;
        let modelReads = 0;
        const replies = {
          ...OPENCODE_2_RESPONSES,
          "/api/provider": {
            status: 200,
            contentType: "application/json",
            body: '{"location":{"directory":"/work"},"data":[]}',
          },
          "/api/model": {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              location: { directory: "/work" },
              data: [
                {
                  id: "big-pickle",
                  modelID: "big-pickle",
                  providerID: "opencode",
                  name: "Big Pickle",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: {},
                  compatibility: {},
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  variants: [],
                  time: { released: 1789516800000 },
                  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
                  status: "active",
                  enabled: true,
                  limit: { context: 1000000, output: 65536 },
                },
              ],
            }),
          },
        };
        const replay = replayOpenCodeServer(replies, "secret");
        const server = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (initialCatalog === "probe" && !catalogAvailable) {
              yield* Deferred.await(releaseCatalog);
              return HttpClientResponse.fromWeb(
                request,
                new Response('{"_tag":"InternalServerError","message":"server starting"}', {
                  status: 503,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (new URL(request.url).pathname === "/api/model") {
              modelReads += 1;
              yield* Deferred.await(releaseCatalog);
              if (!catalogAvailable) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    initialCatalog === "error"
                      ? '{"_tag":"InternalServerError","message":"catalog unavailable"}'
                      : '{"location":{"directory":"/work"},"data":[]}',
                    {
                      status: initialCatalog === "error" ? 500 : 200,
                      headers: { "content-type": "application/json" },
                    },
                  ),
                );
              }
            }
            return yield* replay.execute(request);
          }),
        );
        const instance = yield* create(
          { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
          server,
        ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) =>
              snapshot.installed &&
              snapshot.status === (initialCatalog === "empty" ? "warning" : "error"),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseCatalog, undefined);
        yield* TestClock.adjust("5 seconds");
        const [failed] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(failed?.auth.status, "unknown");
        assert.deepStrictEqual(failed?.models, []);
        if (initialCatalog === "probe") assert.strictEqual(failed?.version, null);
        assert.strictEqual(discoveryLogs.length, 1);
        assert.strictEqual(discoveryLogs[0]?.providerInstanceId, "opencode-test");
        assert.strictEqual(discoveryLogs[0]?.serverMode, "external");
        assert.strictEqual(
          discoveryLogs[0]?.phase,
          initialCatalog === "probe" ? "version" : "models",
        );

        catalogAvailable = true;
        const recovered = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "ready"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* instance.snapshot.getSnapshot).status, "ready");
        const [ready] = Array.from(yield* Fiber.join(recovered));
        assert.strictEqual(ready?.auth.status, "authenticated");
        assert.deepStrictEqual(
          ready?.models.map((model) => model.slug),
          ["opencode/big-pickle"],
        );

        const readsAfterRecovery = modelReads;
        yield* TestClock.adjust("15 minutes");
        assert.strictEqual(modelReads, readsAfterRecovery);
        assert.strictEqual(discoveryLogs.length, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("lists a project's own opencode.jsonc models in that project's snapshot", () =>
    Effect.gen(function* () {
      const snapshotFor = yield* makeOpenCode2ProjectInstance("listed");

      const projectSnapshot = yield* snapshotFor(openCode2Project);
      assert.deepStrictEqual(projectSnapshot.models.map((entry) => entry.slug).toSorted(), [
        "opencode/big-pickle",
        "uni/large-gpt",
        "uni/medium-gpt",
      ]);
      const otherSnapshot = yield* snapshotFor("/work/other-project");
      assert.deepStrictEqual(
        otherSnapshot.models.map((entry) => entry.slug),
        ["opencode/big-pickle"],
      );
      assert.strictEqual(otherSnapshot.workspaceModels, undefined);
      assert.strictEqual(otherSnapshot.workspaceModelsPending, undefined);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each([{ name: "reads no Go key before usage access is allowed", usageAccess: false }])(
    "$name when the local server has no Console workspace",
    ({ usageAccess }) =>
      Effect.gen(function* () {
        let goUsageReads = 0;
        const usageStarted = yield* Deferred.make<void>();
        const server = HttpClient.make((request) => {
          if (request.url === "https://opencode.ai/zen/go/v1/usage") {
            goUsageReads += 1;
            assert.strictEqual(request.headers.authorization, "Bearer test-go-key");
            const window = { percent: 10, resetsAt: "2026-11-01T00:00:00.000Z" };
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ usage: { rolling: window, weekly: window, monthly: window } }),
              ),
            );
          }
          const path = new URL(request.url).pathname;
          if (path === "/api/experimental/usage/limits") {
            const response = HttpClientResponse.fromWeb(
              request,
              Response.json({ location: { directory: "/work" }, data: null }),
            );
            return Deferred.succeed(usageStarted, undefined).pipe(Effect.as(response));
          }
          const body =
            path === "/api/info"
              ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
              : { location: { directory: "/work" }, data: [] };
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
        });
        const runtime = {
          ...openCode2Runtime,
          startOpenCodeServerProcess: ({
            verify,
          }: Parameters<
            OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
          >[0]) =>
            Effect.gen(function* () {
              const url = "http://127.0.0.1:4096";
              const version = verify ? yield* verify(url) : "2.0.18";
              return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
            }),
        };
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-go-key-only"),
          usageAccess: Effect.succeed(usageAccess),
          displayName: undefined,
          environment: [
            {
              name: "OPENCODE_AUTH_CONTENT",
              sensitive: true,
              value: JSON.stringify({ "opencode-go": { type: "api", key: "test-go-key" } }),
            },
            { name: "OPENCODE_API_KEY", sensitive: true, value: "" },
          ],
          enabled: true,
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(TestProviderHost.layer()),
          Effect.provideService(HttpClient.HttpClient, server),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        );
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((entry) => entry.usageLimits !== undefined),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(usageStarted);
        yield* TestClock.adjust("5 seconds");
        const [snapshot] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(snapshot?.usageLimits?.unavailable, undefined);
        if (!usageAccess) {
          assert.strictEqual(snapshot?.usageLimits?.needsUsageAccess, true);
          assert.strictEqual(goUsageReads, 0);
          return;
        }
        assert.deepStrictEqual(
          snapshot?.usageLimits?.windows.map((window) => window.kind),
          ["session", "weekly", "monthly"],
        );
        assert.strictEqual(goUsageReads, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reads OpenCode 2 workspace usage limits when cold version probe plus server startup exceed 10 seconds",
    () =>
      Effect.gen(function* () {
        let serverStartsCount = 0;
        const meter = { percent: 12, limited: false, resetsAt: Date.parse("2026-12-07T00:00:00Z") };
        const server = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          if (path === "/api/experimental/usage/limits") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  location: { directory: "/work" },
                  data: {
                    workspace: {
                      id: "ws_cold",
                      name: "Workspace",
                      usageURL: "https://opencode.ai/console",
                    },
                    go: { rolling: meter, weekly: meter, monthly: meter },
                    budgets: [],
                  },
                }),
              ),
            );
          }
          const body =
            path === "/api/info"
              ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
              : { location: { directory: "/work" }, data: [] };
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
        });
        const slowColdRuntime = {
          ...openCode2Runtime,
          runOpenCodeCommand: () =>
            Effect.sleep("8 seconds").pipe(
              Effect.as({ stdout: "opencode v2.4.5\n", stderr: "", code: 0 }),
            ),
          startOpenCodeServerProcess: ({
            verify,
          }: Parameters<
            OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
          >[0]) =>
            Effect.gen(function* () {
              serverStartsCount += 1;
              yield* Effect.sleep("4 seconds");
              const url = "http://127.0.0.1:4096";
              const version = verify ? yield* verify(url) : "2.4.5";
              return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
            }),
        };
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-cold-start-usage"),
          usageAccess: Effect.succeed(true),
          displayName: undefined,
          environment: [],
          enabled: true,
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(TestProviderHost.layer()),
          Effect.provideService(HttpClient.HttpClient, server),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, slowColdRuntime),
        );
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((entry) => entry.usageLimits !== undefined),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("8 seconds");
        yield* TestClock.adjust("4 seconds");
        yield* TestClock.adjust("6 seconds");
        const [snapshot] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(serverStartsCount, 1);
        assert.strictEqual(snapshot?.usageLimits?.unavailable, undefined);
        assert.deepStrictEqual(
          snapshot?.usageLimits?.windows.map((window) => window.kind),
          ["session", "weekly", "monthly"],
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  type GoUsageMockResponse =
    | {
        readonly status: number;
        readonly percent?: number;
        readonly rolling?: number;
        readonly weekly?: number;
        readonly monthly?: number;
      }
    | { readonly networkError: string };

  const makeHeadlessGoUsageFixture = (options?: {
    readonly enabled?: boolean;
    readonly environment?: Parameters<typeof OpenCodeDriver.create>[0]["environment"];
    readonly instanceName?: string;
    readonly authFile?: { readonly path: string; readonly read: () => string };
    readonly onGoUsageRequest?: () => Effect.Effect<GoUsageMockResponse>;
    readonly onWorkspaceUsageRequest?: () => Effect.Effect<{
      readonly status: number;
      readonly body?: unknown;
    }>;
  }) =>
    Effect.gen(function* () {
      const counts = {
        goUsageReads: 0,
        goUsageInFlight: 0,
        maxGoUsageInFlight: 0,
        serverStarts: 0,
        versionProbes: 0,
        modelReads: 0,
        providerReads: 0,
        workspaceUsageReads: 0,
      };
      const baseFs = yield* FileSystem.FileSystem;
      const fs =
        options?.authFile === undefined
          ? baseFs
          : {
              ...baseFs,
              readFileString: (path: string, encoding?: string) =>
                path === options.authFile!.path
                  ? Effect.sync(() => options.authFile!.read())
                  : baseFs.readFileString(path, encoding),
            };
      const server = HttpClient.make((request) => {
        if (request.url === "https://opencode.ai/zen/go/v1/usage") {
          return Effect.acquireUseRelease(
            Effect.sync(() => {
              counts.goUsageReads += 1;
              counts.goUsageInFlight += 1;
              counts.maxGoUsageInFlight = Math.max(
                counts.maxGoUsageInFlight,
                counts.goUsageInFlight,
              );
            }),
            () => {
              const responseEffect: Effect.Effect<GoUsageMockResponse> = options?.onGoUsageRequest
                ? options.onGoUsageRequest()
                : Effect.succeed({ status: 200, percent: 10 });
              return responseEffect.pipe(
                Effect.flatMap((result) => {
                  if ("networkError" in result) {
                    return Effect.fail(
                      new HttpClientError.HttpClientError({
                        reason: new HttpClientError.TransportError({
                          request,
                          description: result.networkError,
                        }),
                      }),
                    );
                  }
                  const { status } = result;
                  const rolling = {
                    percent: result.rolling ?? result.percent ?? 10,
                    resetsAt: "2026-12-20T00:00:00.000Z",
                  };
                  const weekly = {
                    percent: result.weekly ?? result.percent ?? 10,
                    resetsAt: "2026-12-24T00:00:00.000Z",
                  };
                  const monthly = {
                    percent: result.monthly ?? result.percent ?? 10,
                    resetsAt: "2027-01-01T00:00:00.000Z",
                  };
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      status === 200
                        ? Response.json({
                            usage: { rolling, weekly, monthly },
                          })
                        : new Response("upstream error", { status }),
                    ),
                  );
                }),
              );
            },
            () =>
              Effect.sync(() => {
                counts.goUsageInFlight -= 1;
              }),
          );
        }
        const path = new URL(request.url).pathname;
        if (path === "/api/experimental/usage/limits") {
          counts.workspaceUsageReads += 1;
          return (
            options?.onWorkspaceUsageRequest
              ? options.onWorkspaceUsageRequest()
              : Effect.succeed({
                  status: 200,
                  body: { location: { directory: "/work" }, data: null },
                })
          ).pipe(
            Effect.map(({ status, body }) =>
              HttpClientResponse.fromWeb(
                request,
                status === 200
                  ? Response.json(body ?? { location: { directory: "/work" }, data: null })
                  : Response.json(body ?? { message: "workspace error" }, { status }),
              ),
            ),
          );
        }
        if (path === "/api/model") {
          counts.modelReads += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                location: { directory: "/work" },
                data: [openCode2Model("opencode", "big-pickle", "Big Pickle")],
              }),
            ),
          );
        }
        if (path === "/api/provider") {
          counts.providerReads += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ location: { directory: "/work" }, data: [] }),
            ),
          );
        }
        if (path === "/api/info") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)),
            ),
          );
        }
        if (path === "/api/event") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(new ReadableStream(), {
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ location: { directory: "/work" }, data: [] }),
          ),
        );
      });
      const runtime = {
        ...openCode2Runtime,
        runOpenCodeCommand: () =>
          Effect.sync(() => {
            counts.versionProbes += 1;
            return { stdout: "opencode v2.0.18\n", stderr: "", code: 0 };
          }),
        startOpenCodeServerProcess: ({
          verify,
        }: Parameters<
          OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
        >[0]) =>
          Effect.gen(function* () {
            counts.serverStarts += 1;
            const url = "http://127.0.0.1:4096";
            const version = verify ? yield* verify(url) : "2.0.18";
            return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
          }),
      };
      const environment: Parameters<typeof OpenCodeDriver.create>[0]["environment"] =
        options?.environment ?? [
          {
            name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_AUTH_CONTENT"),
            sensitive: true,
            value: JSON.stringify({ "opencode-go": { type: "api", key: "test-go-key" } }),
          },
          {
            name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_API_KEY"),
            sensitive: true,
            value: "",
          },
        ];
      const instance = yield* OpenCodeDriver.create({
        instanceId: ProviderInstanceId.make(options?.instanceName ?? "opencode-headless-usage"),
        usageAccess: Effect.succeed(true),
        displayName: undefined,
        environment,
        enabled: options?.enabled ?? true,
        config: OpenCodeDriver.defaultConfig(),
      }).pipe(
        Effect.provide(TestProviderHost.layer({ runBackgroundWork: false })),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(HttpClient.HttpClient, server),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
      );
      return { instance, counts };
    });

  it.effect(
    "refreshes Go usage limits headlessly with no UI client attached and prevents overlapping reads",
    () =>
      Effect.gen(function* () {
        let gate: Deferred.Deferred<void> | undefined;
        let gateReached: Deferred.Deferred<void> | undefined;
        const schedule = [
          { status: 200, rolling: 10, weekly: 20, monthly: 30 },
          { status: 200, rolling: 15, weekly: 25, monthly: 35 },
          { status: 200, rolling: 22, weekly: 32, monthly: 42 },
          { status: 200, rolling: 31, weekly: 41, monthly: 51 },
          { status: 200, rolling: 38, weekly: 48, monthly: 58 },
        ] as const;
        let callIndex = 0;
        const { instance, counts } = yield* makeHeadlessGoUsageFixture({
          onGoUsageRequest: () =>
            Effect.gen(function* () {
              const next = schedule[Math.min(callIndex, schedule.length - 1)]!;
              callIndex += 1;
              if (gateReached) yield* Deferred.succeed(gateReached, undefined);
              if (gate) yield* Deferred.await(gate);
              return next;
            }),
        });
        yield* TestClock.adjust("5 seconds");
        const initial = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(initial.status, "ready");
        assert.strictEqual(counts.goUsageReads, 1);
        assert.strictEqual(initial.usageLimits?.unavailable, undefined);

        const changes: ServerProvider[] = [];
        yield* instance.snapshot.streamChanges.pipe(
          Stream.runForEach((snapshot) => Effect.sync(() => changes.push(snapshot))),
          Effect.forkScoped,
        );

        yield* TestClock.adjust("9 minutes");
        assert.strictEqual(counts.goUsageReads, 1);

        // 3 consecutive headless cycles with no UI client attached, each publishing fresh 5h, weekly, and monthly windows + new checkedAt.
        let previousCheckedAt = Date.parse(initial.usageLimits!.checkedAt);
        const expectedCycles = [
          { adjust: "1 minute", reads: 2, rolling: 15, weekly: 25, monthly: 35 },
          { adjust: "10 minutes", reads: 3, rolling: 22, weekly: 32, monthly: 42 },
          { adjust: "10 minutes", reads: 4, rolling: 31, weekly: 41, monthly: 51 },
        ] as const;
        for (const expected of expectedCycles) {
          const changesBefore = changes.length;
          yield* TestClock.adjust(expected.adjust);
          assert.strictEqual(counts.goUsageReads, expected.reads);
          const current = yield* instance.snapshot.getSnapshot;
          const currentCheckedAt = Date.parse(current.usageLimits!.checkedAt);
          assert.isAbove(currentCheckedAt, previousCheckedAt);
          const publishedUsage = changes
            .slice(changesBefore)
            .filter(
              (snapshot) => snapshot.usageLimits?.checkedAt === current.usageLimits?.checkedAt,
            );
          assert.isAtLeast(publishedUsage.length, 1);
          assert.strictEqual(
            changes.at(-1)?.usageLimits?.checkedAt,
            current.usageLimits?.checkedAt,
          );
          assert.deepStrictEqual(
            current.usageLimits?.windows.map(({ id, kind, usedPercent }) => ({
              id,
              kind,
              usedPercent,
            })),
            [
              { id: "go_rolling", kind: "session", usedPercent: expected.rolling },
              { id: "go_weekly", kind: "weekly", usedPercent: expected.weekly },
              { id: "go_monthly", kind: "monthly", usedPercent: expected.monthly },
            ],
          );
          previousCheckedAt = currentCheckedAt;
        }

        // Advance to 2s before the next 10-minute tick so the in-flight read stays under its 5s timeout.
        yield* TestClock.adjust("9 minutes");
        yield* TestClock.adjust("53 seconds");
        gate = yield* Deferred.make<void>();
        gateReached = yield* Deferred.make<void>();
        const manualRefresh = yield* Effect.forkChild(instance.snapshot.refreshUsage!());
        yield* Deferred.await(gateReached);
        assert.strictEqual(counts.goUsageInFlight, 1);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(counts.goUsageInFlight, 1);
        assert.strictEqual(counts.maxGoUsageInFlight, 1);
        assert.strictEqual(counts.goUsageReads, 5);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(manualRefresh);
        assert.strictEqual(counts.maxGoUsageInFlight, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not cold-start opencode serve or re-run a full probe on headless Go usage ticks",
    () =>
      Effect.gen(function* () {
        const { instance, counts } = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-no-cold-start",
        });
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual((yield* instance.snapshot.getSnapshot).status, "ready");
        assert.strictEqual(counts.serverStarts, 1);
        assert.strictEqual(counts.goUsageReads, 1);

        // Let OpenCodeServerOwner's 30s idle TTL stop the startup server.
        yield* TestClock.adjust("1 minute");
        const afterStart = { ...counts };

        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(counts.goUsageReads, 2);
        assert.strictEqual(counts.serverStarts, afterStart.serverStarts);
        assert.strictEqual(counts.versionProbes, afterStart.versionProbes);
        assert.strictEqual(counts.modelReads, afterStart.modelReads);
        assert.strictEqual(counts.providerReads, afterStart.providerReads);
        assert.strictEqual(counts.workspaceUsageReads, afterStart.workspaceUsageReads);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps the prior Go usage reading and checkedAt across 403, 503, 429, and network outages, ages checkedAt while failing, and recovers automatically",
    () =>
      Effect.gen(function* () {
        let response:
          | { readonly status: number; readonly percent: number }
          | { readonly networkError: string } = { status: 200, percent: 10 };
        const { instance, counts } = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-failure-keeps-prior",
          onGoUsageRequest: () => Effect.sync(() => response),
        });
        yield* TestClock.adjust("5 seconds");
        let lastGood = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(lastGood.status, "ready");
        assert.strictEqual(counts.goUsageReads, 1);

        const changes: ServerProvider[] = [];
        yield* instance.snapshot.streamChanges.pipe(
          Stream.runForEach((snapshot) => Effect.sync(() => changes.push(snapshot))),
          Effect.forkScoped,
        );

        const outages: ReadonlyArray<{
          readonly failure:
            | { readonly status: number; readonly percent: number }
            | { readonly networkError: string };
          readonly recoveredPercent: number;
          readonly failedCycles: number;
        }> = [
          { failure: { status: 403, percent: 0 }, recoveredPercent: 18, failedCycles: 1 },
          { failure: { status: 503, percent: 0 }, recoveredPercent: 27, failedCycles: 1 },
          { failure: { status: 429, percent: 0 }, recoveredPercent: 34, failedCycles: 1 },
          {
            failure: { networkError: "connect ECONNRESET https://opencode.ai/zen/go/v1/usage" },
            recoveredPercent: 45,
            failedCycles: 3,
          },
        ];

        for (const { failure, recoveredPercent, failedCycles } of outages) {
          const readsBefore = counts.goUsageReads;
          const changesBefore = changes.length;
          response = failure;
          yield* TestClock.adjust(`${failedCycles * 10} minutes`);
          assert.strictEqual(counts.goUsageReads, readsBefore + failedCycles);
          const duringOutage = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(duringOutage.usageLimits?.checkedAt, lastGood.usageLimits?.checkedAt);
          assert.strictEqual(duringOutage.usageLimits?.unavailable, undefined);
          assert.deepStrictEqual(duringOutage.usageLimits?.windows, lastGood.usageLimits?.windows);
          assert.deepStrictEqual(
            changes
              .slice(changesBefore)
              .filter(
                (snapshot) => snapshot.usageLimits?.checkedAt !== lastGood.usageLimits?.checkedAt,
              ),
            [],
          );
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          assert.isAtLeast(
            nowMs - Date.parse(duringOutage.usageLimits!.checkedAt),
            failedCycles * 10 * 60_000,
          );

          response = { status: 200, percent: recoveredPercent };
          const changesBeforeRecovery = changes.length;
          yield* TestClock.adjust("10 minutes");
          assert.strictEqual(counts.goUsageReads, readsBefore + failedCycles + 1);
          const recovered = yield* instance.snapshot.getSnapshot;
          assert.isAbove(
            Date.parse(recovered.usageLimits!.checkedAt),
            Date.parse(lastGood.usageLimits!.checkedAt),
          );
          assert.strictEqual(recovered.usageLimits?.windows[0]?.usedPercent, recoveredPercent);
          assert.isAtLeast(
            changes
              .slice(changesBeforeRecovery)
              .filter(
                (snapshot) => snapshot.usageLimits?.checkedAt === recovered.usageLimits?.checkedAt,
              ).length,
            1,
          );
          lastGood = recovered;
        }

        let startupResponse = { status: 503, percent: 0 };
        const startupOutage = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-startup-outage",
          onGoUsageRequest: () => Effect.sync(() => startupResponse),
        });
        yield* TestClock.adjust("5 seconds");
        const failedInitial = yield* startupOutage.instance.snapshot.getSnapshot;
        assert.strictEqual(failedInitial.usageLimits?.unavailable?.reason, "probeFailed");
        assert.deepStrictEqual(failedInitial.usageLimits?.windows, []);

        startupResponse = { status: 200, percent: 12 };
        yield* TestClock.adjust("10 minutes");
        const recoveredInitial = yield* startupOutage.instance.snapshot.getSnapshot;
        assert.strictEqual(recoveredInitial.usageLimits?.unavailable, undefined);
        assert.strictEqual(recoveredInitial.usageLimits?.windows[0]?.usedPercent, 12);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("settles a headless startup 503 followed by 403 as unsupported and stops reads", () =>
    Effect.gen(function* () {
      let status = 503;
      const { instance, counts } = yield* makeHeadlessGoUsageFixture({
        onGoUsageRequest: () => Effect.sync(() => ({ status })),
      });
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(
        (yield* instance.snapshot.getSnapshot).usageLimits?.unavailable?.reason,
        "probeFailed",
      );
      status = 403;
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(
        (yield* instance.snapshot.getSnapshot).usageLimits?.unavailable?.reason,
        "unsupported",
      );
      assert.strictEqual(counts.goUsageReads, 2);
      yield* TestClock.adjust("30 minutes");
      assert.strictEqual(counts.goUsageReads, 2);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps the prior Go usage reading and keeps ticking across a transient HTTP 403 while initial 403 stays unsupported",
    () =>
      Effect.gen(function* () {
        let response = { status: 200, percent: 10 };
        const { instance, counts } = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-403-keeps-prior",
          onGoUsageRequest: () => Effect.sync(() => response),
        });
        yield* TestClock.adjust("5 seconds");
        const initial = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(initial.status, "ready");
        assert.strictEqual(counts.goUsageReads, 1);

        const changes: ServerProvider[] = [];
        yield* instance.snapshot.streamChanges.pipe(
          Stream.runForEach((snapshot) => Effect.sync(() => changes.push(snapshot))),
          Effect.forkScoped,
        );

        response = { status: 403, percent: 0 };
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(counts.goUsageReads, 2);
        const afterForbidden = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(afterForbidden.usageLimits?.checkedAt, initial.usageLimits?.checkedAt);
        assert.strictEqual(afterForbidden.usageLimits?.unavailable, undefined);
        assert.deepStrictEqual(afterForbidden.usageLimits?.windows, initial.usageLimits?.windows);
        assert.deepStrictEqual(
          changes.filter(
            (snapshot) => snapshot.usageLimits?.checkedAt !== initial.usageLimits?.checkedAt,
          ),
          [],
        );

        response = { status: 200, percent: 33 };
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(counts.goUsageReads, 3);
        const recovered = yield* instance.snapshot.getSnapshot;
        assert.isAbove(
          Date.parse(recovered.usageLimits!.checkedAt),
          Date.parse(initial.usageLimits!.checkedAt),
        );
        assert.strictEqual(recovered.usageLimits?.windows[0]?.usedPercent, 33);

        yield* TestClock.adjust("30 minutes");
        assert.strictEqual(counts.goUsageReads, 6);

        // An initial 403 (e.g. Zen-only key without a Go subscription) stays unsupported for the UI probe.
        const zenOnly = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-zen-only-403",
          onGoUsageRequest: () => Effect.succeed({ status: 403, percent: 0 }),
        });
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual(zenOnly.counts.goUsageReads, 1);
        assert.strictEqual(
          (yield* zenOnly.instance.snapshot.getSnapshot).usageLimits?.unavailable?.reason,
          "unsupported",
        );
        yield* TestClock.adjust("30 minutes");
        assert.strictEqual(zenOnly.counts.goUsageReads, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps headless Go usage ticks running after a temporary workspace usage HTTP 500",
    () =>
      Effect.gen(function* () {
        let workspaceResponse: { readonly status: number; readonly body?: unknown } = {
          status: 200,
          body: { location: { directory: "/work" }, data: null },
        };
        let goPercent = 10;
        const { instance, counts } = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-workspace-500",
          onWorkspaceUsageRequest: () => Effect.sync(() => workspaceResponse),
          onGoUsageRequest: () => Effect.sync(() => ({ status: 200, percent: goPercent })),
        });
        yield* TestClock.adjust("5 seconds");
        const initial = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(initial.status, "ready");
        assert.strictEqual(counts.goUsageReads, 1);
        assert.strictEqual(counts.workspaceUsageReads, 1);

        workspaceResponse = { status: 500, body: { message: "temporary workspace error" } };
        yield* instance.snapshot.refreshUsage!();
        assert.strictEqual(counts.workspaceUsageReads, 2);
        const afterWorkspaceError = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(
          afterWorkspaceError.usageLimits?.checkedAt,
          initial.usageLimits?.checkedAt,
        );
        assert.strictEqual(afterWorkspaceError.usageLimits?.unavailable, undefined);

        goPercent = 42;
        yield* TestClock.adjust("40 minutes");
        assert.strictEqual(counts.goUsageReads, 5);
        const afterTicks = yield* instance.snapshot.getSnapshot;
        assert.isAbove(
          Date.parse(afterTicks.usageLimits!.checkedAt),
          Date.parse(initial.usageLimits!.checkedAt),
        );
        assert.strictEqual(afterTicks.usageLimits?.windows[0]?.usedPercent, 42);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "stops headless Go usage ticks after the instance is removed, disabled, or has no Go key",
    () =>
      Effect.gen(function* () {
        const instanceScope = yield* Scope.make();
        const removed = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-removed",
        }).pipe(Effect.provideService(Scope.Scope, instanceScope));
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual(removed.counts.goUsageReads, 1);
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(removed.counts.goUsageReads, 2);
        yield* Scope.close(instanceScope, Exit.void);
        yield* TestClock.adjust("30 minutes");
        assert.strictEqual(removed.counts.goUsageReads, 2);

        let authContent = JSON.stringify({ "opencode-go": { type: "api", key: "test-go-key" } });
        let authFileReads = 0;
        const authPath = "/virtual-xdg/opencode/auth.json";
        const keyRemoved = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-key-removed",
          authFile: {
            path: authPath,
            read: () => {
              authFileReads += 1;
              return authContent;
            },
          },
          environment: [
            {
              name: ProviderInstanceEnvironmentVariableName.make("XDG_DATA_HOME"),
              sensitive: false,
              value: "/virtual-xdg",
            },
            {
              name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_AUTH_CONTENT"),
              sensitive: true,
              value: "",
            },
            {
              name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_API_KEY"),
              sensitive: true,
              value: "",
            },
            {
              name: ProviderInstanceEnvironmentVariableName.make("OPENCODE_DB"),
              sensitive: false,
              value: ":memory:",
            },
          ],
        });
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual(authFileReads, 1);
        assert.strictEqual(keyRemoved.counts.goUsageReads, 1);

        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(authFileReads, 2);
        assert.strictEqual(keyRemoved.counts.goUsageReads, 2);

        authContent = "{}";
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(authFileReads, 3);
        assert.strictEqual(keyRemoved.counts.goUsageReads, 2);
        assert.strictEqual(
          (yield* keyRemoved.instance.snapshot.getSnapshot).usageLimits?.unavailable?.reason,
          "unsupported",
        );

        yield* TestClock.adjust("30 minutes");
        assert.strictEqual(authFileReads, 3);
        assert.strictEqual(keyRemoved.counts.goUsageReads, 2);

        const noKey = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-no-key",
          environment: defaultEnvironment,
        });
        const disabled = yield* makeHeadlessGoUsageFixture({
          instanceName: "opencode-headless-disabled",
          enabled: false,
        });
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual(
          (yield* noKey.instance.snapshot.getSnapshot).usageLimits?.unavailable?.reason,
          "unsupported",
        );
        yield* TestClock.adjust("30 minutes");
        assert.strictEqual(noKey.counts.goUsageReads, 0);
        assert.strictEqual(disabled.counts.goUsageReads, 0);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

// npm links into opencode-ai for 1.x and @opencode/cli for 2.x.
const npmGlobalInstall = (prefix: string, packagePath: ReadonlyArray<string>, bin: string) => {
  const target = NodePath.join(prefix, "lib", "node_modules", ...packagePath, "bin", bin);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, "#!/bin/sh\n");
  NodeFS.chmodSync(target, 0o755);
  const link = NodePath.join(prefix, "bin", "opencode");
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(target, link);
  return link;
};
const resolveUpdate = (generation: "v1" | "v2", binaryPath: string) =>
  ProviderMaintenance.resolveProviderMaintenanceCapabilitiesEffect(openCodeUpdateFor(generation), {
    binaryPath,
    env: { PATH: "" },
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("resolving an update must not spawn")),
    ),
    Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
  );

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "updates npm-global OpenCode by generation and runs upgrade only for its own installer's path",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-opencode-update-")),
      );
      const v2Prefix = NodePath.join(root, "v2");
      const v1Prefix = NodePath.join(root, "v1");
      const v2 = yield* resolveUpdate(
        "v2",
        npmGlobalInstall(v2Prefix, ["@opencode", "cli"], "opencode.exe"),
      );
      assert.deepStrictEqual(v2.update?.args, [
        "install",
        "-g",
        "--prefix",
        v2Prefix,
        "--allow-scripts=@opencode/cli",
        "@opencode/cli@latest",
      ]);
      const v1 = yield* resolveUpdate(
        "v1",
        npmGlobalInstall(v1Prefix, ["opencode-ai"], "opencode"),
      );
      assert.strictEqual(v1.update?.args.at(-1), "opencode-ai@latest");
      assert.isNull(
        (yield* resolveUpdate("v2", NodePath.join(v1Prefix, "bin", "opencode"))).update,
      );
      assert.isNull(
        (yield* resolveUpdate("v1", NodePath.join(v2Prefix, "bin", "opencode"))).update,
      );
      const executable = (...segments: ReadonlyArray<string>) => {
        const path = NodePath.join(root, ...segments);
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(path, "#!/bin/sh\n");
        NodeFS.chmodSync(path, 0o755);
        return path;
      };
      const launcher = executable("launcher", "opencode");
      const native = executable(".opencode", "bin", "opencode");
      for (const generation of ["v1", "v2"] as const) {
        assert.isNull((yield* resolveUpdate(generation, launcher)).update);
        const update = (yield* resolveUpdate(generation, native)).update;
        assert.deepStrictEqual(update?.args, ["upgrade", "--method", "curl"]);
        assert.strictEqual(update?.env?.HOME, root);
      }
    }),
);

const versionOutput: { current: string | undefined } = { current: undefined };
const versionProbes: Array<string> = [];
const changingRuntime = {
  runOpenCodeCommand: ({ binaryPath }: { readonly binaryPath: string }) =>
    Effect.sync(() => versionProbes.push(binaryPath)).pipe(
      Effect.andThen(
        versionOutput.current === undefined
          ? Effect.fail(
              new OpenCodeRuntime.OpenCodeRuntimeError({
                operation: "version",
                detail: "no version",
              }),
            )
          : Effect.succeed({ stdout: versionOutput.current, stderr: "", code: 0 }),
      ),
    ),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => reachedServer("connect"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];
const layerUpdate = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer({ allowsWorkspaceRead: () => Effect.succeed(true) }),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, changingRuntime),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)));

const openCode1Provider = (id: string, models: ReadonlyArray<string>) => ({
  id,
  name: id,
  models: Object.fromEntries(
    models.map((model) => [model, { id: model, name: model, release_date: "2026-01-01" }]),
  ),
});
const openCode1Project = "/work/project-with-config";
const openCode1UnreadableProject = "/work/unreadable-project";
const openCode1Providers = (directory: string) => {
  const all = [
    openCode1Provider("opencode", ["big-pickle"]),
    ...(directory === openCode1Project ? [openCode1Provider("uni", ["medium-gpt"])] : []),
  ];
  return { all, connected: all.map((provider) => provider.id), default: {} };
};
const openCode1Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "1.18.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () =>
    Effect.succeed({
      url: "http://127.0.0.1:4096",
      version: "1.18.18",
      isRunning: Effect.succeed(true),
      exitCode: Effect.never,
    }),
  createOpenCodeSdkClient: ({ directory }: { readonly directory: string }) =>
    Effect.succeed({
      provider: {
        list: () =>
          directory === openCode1UnreadableProject
            ? Promise.reject(new Error("provider list failed"))
            : Promise.resolve({ data: openCode1Providers(directory) }),
      },
      app: { agents: () => Promise.resolve({ data: [] }) },
      command: { list: () => Promise.resolve({ data: [] }) },
    }),
  loadOpenCodeInventory: () =>
    Effect.succeed({
      providerList: openCode1Providers("/machine"),
      agents: [],
      agentsListed: true,
      skills: [],
    }),
  loadOpenCodeSkills: () => Effect.succeed([]),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.layer(Layer.mergeAll(layer, Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode1Runtime)))(
  "OpenCodeDriver on OpenCode 1",
  (it) => {
    it.effect("lists a project's own opencode.jsonc models in that project's snapshot", () =>
      Effect.gen(function* () {
        const instance = yield* create({}, noHttp);
        const ready = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "ready"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Fiber.join(ready);
        const slugsOf = (snapshot: { readonly models: ReadonlyArray<{ readonly slug: string }> }) =>
          snapshot.models.map((model) => model.slug).toSorted();

        assert.deepStrictEqual(slugsOf(yield* instance.snapshotForCwd!(openCode1Project)), [
          "opencode/big-pickle",
          "uni/medium-gpt",
        ]);
        const otherSnapshot = yield* instance.snapshotForCwd!("/work/other-project");
        assert.deepStrictEqual(slugsOf(otherSnapshot), ["opencode/big-pickle"]);
        assert.strictEqual(otherSnapshot.workspaceModels, undefined);
        assert.strictEqual(otherSnapshot.workspaceModelsPending, undefined);
        const unreadable = yield* instance.snapshotForCwd!(openCode1UnreadableProject);
        assert.deepStrictEqual(slugsOf(unreadable), ["opencode/big-pickle"]);
        assert.strictEqual(unreadable.workspaceModels, undefined);
        assert.strictEqual(unreadable.workspaceModelsPending, true);
      }),
    );
  },
);

it.layer(layerUpdate)("OpenCodeDriver updates", (it) => {
  it.effect(
    "opens sessions through OpenCode 2 after the binary is upgraded in place from 1.x",
    () =>
      Effect.gen(function* () {
        versionOutput.current = "1.18.18\n";
        const instance = yield* create({}, noHttp);
        // Let the startup status check claim the refresh permit, then wait behind it so it
        // cannot probe after the upgrade below.
        yield* Effect.yieldNow;
        yield* instance.snapshot.refresh;
        serverStarts.length = 0;
        const openSession = instance.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("thread-upgraded"),
            providerSessionId: ProviderSessionId.make("session-upgraded"),
            modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          })
          .pipe(Effect.scoped, Effect.flip);

        yield* openSession;
        assert.deepStrictEqual(serverStarts, ["connect"], "1.x opens through the 1.x adapter");

        versionOutput.current = "opencode v2.2.4\n";
        serverStarts.length = 0;
        yield* openSession;
        assert.notInclude(
          serverStarts,
          "connect",
          "after upgrading to 2.x, the next session must not open through the 1.x adapter",
        );
        assert.include(serverStarts, "start", "the OpenCode 2 adapter starts its server");
      }),
  );
});
