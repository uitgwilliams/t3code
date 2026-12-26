// oxlint-disable effecttsgo/node-builtin-import -- builds real worktree layouts on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { createDevRunnerEnv, resolveModePortOffsets, runDevRunnerWithInput } from "./dev-runner.ts";

const emptyConfigLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const netServiceLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(49_152),
  findAvailablePort: (port) => Effect.succeed(port),
});

function mockProcess(exit: number | PlatformError.PlatformError) {
  const exitCode =
    typeof exit === "number"
      ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
      : Effect.fail(exit);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The runner locks its home on disk, so tests never point it at a shared path.
const devServerHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-dev-runner-"));
afterAll(() => NodeFS.rmSync(devServerHome, { recursive: true, force: true }));

const devServerInput = {
  mode: "dev:server",
  t3Home: devServerHome,
  browser: undefined,
  autoBootstrapProjectFromCwd: undefined,
  logWebSocketEvents: undefined,
  host: undefined,
  port: 13_773,
  devUrl: undefined,
  dryRun: false,
  share: false,
  built: false,
  runArgs: ["--inspect", "secret-token-value"],
} as const;

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("createDevRunnerEnv", () => {
    it.effect.each(["dev", "dev:web", "dev:desktop"] as const)(
      "pins Vite to the host of the URL it announces in %s mode",
      (mode) =>
        Effect.gen(function* () {
          // An inherited value, like one from .env, must not move Vite's bind.
          const env = yield* createDevRunnerEnv({
            mode,
            baseEnv: { T3CODE_DEV_WEB_HOST: "::1" },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });
          assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
          assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        }),
    );

    it.effect("turns product analytics off unless the developer opts in", () =>
      Effect.gen(function* () {
        const input = {
          mode: "dev",
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        } as const;
        const byDefault = yield* createDevRunnerEnv({ ...input, baseEnv: {} });
        const optedIn = yield* createDevRunnerEnv({
          ...input,
          baseEnv: { T3CODE_TELEMETRY_ENABLED: "true" },
        });

        assert.equal(byDefault.T3CODE_TELEMETRY_ENABLED, "false");
        assert.equal(optedIn.T3CODE_TELEMETRY_ENABLED, "true");
      }),
    );

    it.effect.each(["dev"] as const)("leaves the client backend URLs unset in %s mode", (mode) =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode,
          baseEnv: {
            VITE_HTTP_URL: "http://localhost:1234",
            VITE_WS_URL: "ws://localhost:1234",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_HTTP_URL, undefined);
        assert.equal(env.VITE_WS_URL, undefined);
        assert.equal(env.T3CODE_PORT, "13773");
        // Vite binds 127.0.0.1; a `localhost` pairing link could open another account's ::1.
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        // Vite binds this even when a HOST from .env would point it elsewhere.
        assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
        assert.equal(env.T3CODE_SINGLE_ORIGIN_DEV, "1");
      }),
    );

    it.effect("drops an inherited T3CODE_HOST and T3CODE_LAN from a parent T3 server", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: { T3CODE_PORT: "3773", T3CODE_HOST: "0.0.0.0", T3CODE_LAN: "true" },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_PORT, "13773");
        assert.equal(env.T3CODE_HOST, undefined);
        assert.equal(env.T3CODE_LAN, undefined);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("uses a shared fallback offset for dev mode", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5733]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );
  });

  describe("runDevRunnerWithInput", () => {
    it.effect("expands a home-relative T3 home the way the server does", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (t3Home: string) =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            t3Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.T3CODE_HOME),
          );

        assert.equal(yield* homeFor("~/t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~"), "/home/dev");
        assert.equal(yield* homeFor("~\\t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("  ~/t3-dev  "), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~someone/t3-dev"), path.resolve("~someone/t3-dev"));
        assert.equal(yield* homeFor("relative/t3-dev"), path.resolve("relative/t3-dev"));
        assert.equal(yield* homeFor("/tmp/t3-dev"), path.resolve("/tmp/t3-dev"));
        // An explicit ~/.t3 would put state in the live userdata; leaving it implicit selects ~/.t3/dev.
        assert.equal(yield* homeFor("~/.t3"), undefined);
        assert.equal(yield* homeFor("/home/dev/.t3/"), undefined);
      }),
    );

    // A shared origin means a remote browser, where unbundled dev's
    // per-module waterfall pays a tailnet round trip per import level. The
    // runner defaults bundled dev on for the spawned stack, but only
    // defaults: an explicit T3CODE_BUNDLED_DEV (even "0") must pass through.
    describe("--share spawn wiring", () => {
      const shareSpawned = (input: {
        readonly ambientBundledDev?: string | undefined;
        readonly built?: boolean;
        readonly host?: string;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          let vpArgs: ReadonlyArray<string> = [];
          const tailscaleCalls: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const spawned = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options?: { readonly env?: Record<string, string | undefined> };
              };
              if (spawned.command === "vp") {
                captured = spawned.options?.env;
                vpArgs = spawned.args;
                return Effect.succeed(mockProcess(0));
              }
              tailscaleCalls.push(spawned.args);
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(2),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: spawned.args.includes("status")
                    ? Stream.make(
                        new TextEncoder().encode(
                          JSON.stringify({ Self: { DNSName: "host.example.ts.net." } }),
                        ),
                      )
                    : Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev",
            port: undefined,
            share: true,
            built: input.built ?? false,
            host: input.host,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(devServerHome, "home")),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientBundledDev === undefined
                ? {}
                : { T3CODE_BUNDLED_DEV: input.ambientBundledDev },
            ),
          );

          return { env: captured, vpArgs, tailscaleCalls };
        });

      it.effect("--built --host :: targets the IPv6 loopback a v6-only wildcard answers on", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "::" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://[::1]:${env?.T3CODE_PORT}`);
        }),
      );

      // The server binds 127.0.0.1 for `localhost`; the name could reach another account's ::1.
      it.effect("--built --host localhost targets the backend's numeric loopback", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "localhost" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://127.0.0.1:${env?.T3CODE_PORT}`);
        }),
      );
    });

    describe("development state guard", () => {
      const setup = Effect.fn("dev-runner-test.setupState")(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "dev-state-guard-" });
        const t3Home = NodePath.join(root, ".t3");
        const stateDir = NodePath.join(t3Home, "userdata");
        const home = NodePath.join(root, "home");
        const liveDir = NodePath.join(home, ".t3", "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(
          NodePath.join(root, ".git"),
          "gitdir: /elsewhere/.git/worktrees/x\n",
        );
        const spawned: Array<ReadonlyArray<string>> = [];
        const spawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            const { command: executable, args } = command as unknown as {
              readonly command: string;
              readonly args: ReadonlyArray<string>;
            };
            if (executable === "vp" && args[0] === "run") spawned.push(args);
            return Effect.succeed(mockProcess(0));
          }),
        );
        const run = (input: Partial<Parameters<typeof runDevRunnerWithInput>[0]> = {}) =>
          runDevRunnerWithInput({
            ...devServerInput,
            t3Home,
            seed: false,
            runArgs: [],
            ...input,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawner)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.WorkingDirectory, root),
            Effect.provideService(HostProcess.Environment, {}),
            Effect.scoped,
          );
        return { stateDir, liveDir, t3Home, root, spawned, run };
      });

      const writeDatabase = (file: string, sql = "") => {
        using db = new NodeSqlite.DatabaseSync(file);
        db.exec(sql);
      };

      const unsafeRun = `
        CREATE TABLE orchestration_v2_projection_runs
          (run_id TEXT, thread_id TEXT, ordinal INTEGER, provider TEXT, status TEXT, payload_json TEXT);
        INSERT INTO orchestration_v2_projection_runs VALUES
          ('new', 'new', 1, 'codex', 'queued', '{}'),
          ('old', 'old', 1, 'claudeCode', 'failed', '{}');
      `;

      it.effect("reports all resumable work before spawning and leaves the database intact", () =>
        Effect.gen(function* () {
          const { stateDir, spawned, run } = yield* setup();
          const file = NodePath.join(stateDir, "statev2.sqlite");
          writeDatabase(
            file,
            `
            ${unsafeRun}
            INSERT INTO orchestration_v2_projection_runs VALUES
              ('done', 'done', 1, 'codex', 'completed', '{"delegatedCompletion":{"delivery":{}}}'),
              ('child', 'child', 1, 'codex', 'completed', '{}');
            CREATE TABLE orchestration_v2_projection_threads
              (thread_id TEXT, default_provider TEXT, payload_json TEXT, deleted_at TEXT);
            INSERT INTO orchestration_v2_projection_threads VALUES
              ('done', 'codex', '{"limitRecovery":{},"pullRequests":[{"watch":{}},{"watch":null}]}', NULL),
              ('child', 'codex', '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"done"},"forkedFrom":{"type":"node"}}', NULL);
            CREATE TABLE orchestration_v2_projection_turn_items
              (thread_id TEXT, run_id TEXT, type TEXT, status TEXT, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_turn_items VALUES
              ('done', 'done', 'user_message', 'pending', '{"inputIntent":"steer"}');
            CREATE TABLE orchestration_v2_projection_provider_threads
              (provider TEXT, status TEXT, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_provider_threads VALUES
              ('codex', 'idle', '{"pendingBackgroundTasks":[{}]}');
            CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT);
            INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('done', 'pending');
            CREATE TABLE orchestration_v2_projection_subagents
              (subagent_id TEXT, thread_id TEXT, child_thread_id TEXT, origin TEXT, status TEXT, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_subagents VALUES
              ('task', 'done', 'child', 'app_owned', 'running', '{}'),
              ('native', 'done', NULL, 'provider_native', 'waiting', '{}');
            CREATE TABLE orchestration_v2_projection_context_transfers
              (source_thread_id TEXT, target_thread_id TEXT, type TEXT);
            CREATE TABLE orchestration_v2_projection_nodes
              (thread_id TEXT, run_id TEXT, kind TEXT, status TEXT);
            INSERT INTO orchestration_v2_projection_nodes VALUES ('child', NULL, 'root_turn', 'running');
            CREATE TABLE orchestration_v2_effect_outbox (status TEXT);
            INSERT INTO orchestration_v2_effect_outbox VALUES ('pending'), ('running'), ('succeeded');
            CREATE TABLE orchestration_v2_thread_launch_workflows (status TEXT);
            INSERT INTO orchestration_v2_thread_launch_workflows VALUES ('preparing'), ('completed');
            CREATE TABLE provider_session_runtime (provider_name TEXT);
            INSERT INTO provider_session_runtime VALUES ('codex'), ('devReplay');
            CREATE TABLE orchestration_v2_projection_provider_sessions
              (provider_session_id TEXT, provider TEXT, status TEXT, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_provider_sessions VALUES
              ('live', 'codex', 'ready', '{}'), ('old', 'codex', 'stopped', '{}'),
              ('replay', 'devReplay', 'running', '{}');
            CREATE TABLE orchestration_v2_projection_provider_session_bindings (provider_session_id TEXT);
            INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('live'), ('old');
            CREATE TABLE scheduled_tasks (enabled INTEGER);
            INSERT INTO scheduled_tasks VALUES (1), (0);
            CREATE TABLE scheduled_task_webhook_pending (state TEXT);
            INSERT INTO scheduled_task_webhook_pending VALUES ('running'), ('completed');
            CREATE TABLE projection_projects (scripts_json TEXT);
            INSERT INTO projection_projects VALUES ('[{"runOnSettle":true}]'), ('[{"runOnSettle":false}]');
            CREATE TABLE peer_environment_links (environment_id TEXT);
            INSERT INTO peer_environment_links VALUES ('peer');
          `,
          );
          const before = NodeFS.readFileSync(file);
          const error = yield* run().pipe(Effect.flip);
          assert(error._tag === "DevRunnerUnsafeStateError");
          assert.deepStrictEqual(
            Object.fromEntries(error.findings.map(({ category, count }) => [category, count])),
            {
              "unfinished or resumable runs": 2,
              "pending delegated completion delivery": 1,
              limitRecovery: 1,
              "provider threads with restart work": 1,
              "pending startup turn items": 1,
              "pending runtime requests": 1,
              "active native subagents": 1,
              "detached subagent root nodes": 1,
              "pending subagent results": 1,
              "pending or running effect outbox entries": 2,
              "unfinished thread launch workflows": 1,
              "non-Replay provider runtime sessions": 1,
              "live non-Replay provider sessions": 1,
              "live or unresolved provider session bindings": 1,
              "enabled scheduled tasks": 1,
              "queued scheduled task webhooks": 1,
              "threads with active PR watches": 1,
              "peer environment links": 1,
              "projects with runOnSettle scripts": 1,
            },
          );
          assert.match(error.message, /vp run migrate-dev-db/);
          assert.deepStrictEqual(spawned, []);
          assert.deepStrictEqual(NodeFS.readFileSync(file), before);
        }).pipe(Effect.scoped),
      );

      it.effect.each(["dev", "dev:server", "dev:desktop"] as const)(
        "blocks %s with --no-seed and an explicit --home-dir",
        (mode) =>
          Effect.gen(function* () {
            const { stateDir, run, spawned } = yield* setup();
            writeDatabase(NodePath.join(stateDir, "statev2.sqlite"), unsafeRun);
            const error = yield* run({ mode }).pipe(Effect.flip);
            assert.equal(error._tag, "DevRunnerUnsafeStateError");
            assert.deepStrictEqual(spawned, []);
          }).pipe(Effect.scoped),
      );

      it.effect.each([
        ["symlink to V2", "statev2.sqlite", "statev2.sqlite", NodeFS.symlinkSync],
        ["hard link to V2", "statev2.sqlite", "statev2.sqlite", NodeFS.linkSync],
        ["symlink to a WAL", "statev2.sqlite-wal", "statev2.sqlite-wal", NodeFS.symlinkSync],
        ["hard link to an SHM", "statev2.sqlite-shm", "statev2.sqlite-shm", NodeFS.linkSync],
        ["hard link to V1", "state.sqlite", "state.sqlite", NodeFS.linkSync],
        ["supervisor lock linked to V2", "dev-runner.sqlite", "statev2.sqlite", NodeFS.linkSync],
      ] as const)("blocks a %s before taking the startup lock", ([_label, target, source, link]) =>
        Effect.gen(function* () {
          const { stateDir, liveDir, run, spawned } = yield* setup();
          NodeFS.mkdirSync(liveDir, { recursive: true });
          const live = NodePath.join(liveDir, source);
          NodeFS.writeFileSync(live, "untouched");
          link(live, NodePath.join(stateDir, target));
          const error = yield* run().pipe(Effect.flip);
          assert(error._tag === "DevRunnerUnsafeStateError");
          assert.deepStrictEqual(error.findings, [
            { category: `link to live T3 state: ${target}`, count: 1 },
          ]);
          assert.deepStrictEqual(NodeFS.readdirSync(stateDir), [target]);
          assert.equal(NodeFS.readFileSync(live, "utf8"), "untouched");
          assert.deepStrictEqual(spawned, []);
        }).pipe(Effect.scoped),
      );

      it.effect("checks WAL-only rows without creating a sidecar beside the target", () =>
        Effect.gen(function* () {
          const { stateDir, t3Home, run, spawned } = yield* setup();
          const source = NodePath.join(t3Home, "source.sqlite");
          const file = NodePath.join(stateDir, "statev2.sqlite");
          {
            using db = new NodeSqlite.DatabaseSync(source);
            db.exec("PRAGMA journal_mode = WAL; CREATE TABLE scheduled_tasks (enabled INTEGER)");
            db.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO scheduled_tasks VALUES (1)");
            NodeFS.copyFileSync(source, file);
            NodeFS.copyFileSync(`${source}-wal`, `${file}-wal`);
          }
          const wal = NodeFS.readFileSync(`${file}-wal`);
          const error = yield* run().pipe(Effect.flip);
          assert(error._tag === "DevRunnerUnsafeStateError");
          assert.deepStrictEqual(error.findings, [
            { category: "enabled scheduled tasks", count: 1 },
          ]);
          assert.isFalse(NodeFS.existsSync(`${file}-shm`));
          assert.deepStrictEqual(NodeFS.readFileSync(`${file}-wal`), wal);
          assert.deepStrictEqual(spawned, []);
        }).pipe(Effect.scoped),
      );

      it.effect("blocks an alternate path to the live state directory before taking the lock", () =>
        Effect.gen(function* () {
          const { stateDir, liveDir, run, spawned } = yield* setup();
          NodeFS.mkdirSync(liveDir, { recursive: true });
          NodeFS.rmdirSync(stateDir);
          NodeFS.symlinkSync(liveDir, stateDir, "junction");
          const error = yield* run().pipe(Effect.flip);
          assert(error._tag === "DevRunnerUnsafeStateError");
          assert.deepStrictEqual(error.findings, [
            { category: "live T3 state directory", count: 1 },
          ]);
          assert.deepStrictEqual(NodeFS.readdirSync(liveDir), []);
          assert.deepStrictEqual(spawned, []);
        }).pipe(Effect.scoped),
      );

      it.effect("rejects a backend base directory override passed through to Vite+", () =>
        Effect.gen(function* () {
          const { liveDir, run, spawned } = yield* setup();
          const error = yield* run({ runArgs: [`--base-dir=${NodePath.dirname(liveDir)}`] }).pipe(
            Effect.flip,
          );
          assert.equal(error._tag, "DevRunnerUnsafeStateError");
          assert.match(error.message, /--home-dir/);
          assert.deepStrictEqual(spawned, []);
        }).pipe(Effect.scoped),
      );

      it.effect("checks the default dev subdirectory outside linked worktrees", () =>
        Effect.gen(function* () {
          const { root, liveDir, run, spawned } = yield* setup();
          NodeFS.unlinkSync(NodePath.join(root, ".git"));
          const implicitStateDir = NodePath.join(NodePath.dirname(liveDir), "dev");
          NodeFS.mkdirSync(implicitStateDir, { recursive: true });
          writeDatabase(NodePath.join(implicitStateDir, "statev2.sqlite"), unsafeRun);
          const error = yield* run({ t3Home: undefined }).pipe(Effect.flip);
          assert.equal(error._tag, "DevRunnerUnsafeStateError");
          assert.deepStrictEqual(spawned, []);
        }).pipe(Effect.scoped),
      );

      it.effect("rejects unsafe V1 state before it can be imported", () =>
        Effect.gen(function* () {
          const { stateDir, run, spawned } = yield* setup();
          const file = NodePath.join(stateDir, "state.sqlite");
          writeDatabase(
            file,
            `
            CREATE TABLE projection_turns (state TEXT);
            INSERT INTO projection_turns VALUES ('running'), ('completed');
            CREATE TABLE projection_thread_sessions
              (provider_name TEXT, status TEXT, active_turn_id TEXT);
            INSERT INTO projection_thread_sessions VALUES ('codex', 'running', 'turn');
            CREATE TABLE scheduled_tasks (enabled INTEGER);
            INSERT INTO scheduled_tasks VALUES (1);
          `,
          );
          const error = yield* run().pipe(Effect.flip);
          assert(error._tag === "DevRunnerUnsafeStateError");
          assert.deepStrictEqual(error.findings, [
            { category: "enabled scheduled tasks", count: 1 },
            { category: "unfinished V1 turns", count: 1 },
            { category: "live V1 provider sessions", count: 1 },
          ]);
          assert.deepStrictEqual(spawned, []);
          assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, "statev2.sqlite")));
        }).pipe(Effect.scoped),
      );

      it.effect("ignores V1 content and journals once V2 exists", () =>
        Effect.gen(function* () {
          const { stateDir, run, spawned } = yield* setup();
          writeDatabase(NodePath.join(stateDir, "statev2.sqlite"));
          writeDatabase(NodePath.join(stateDir, "state.sqlite"), unsafeRun);
          NodeFS.writeFileSync(NodePath.join(stateDir, "state.sqlite-journal"), "unused journal");
          yield* run();
          assert.lengthOf(spawned, 1);
        }).pipe(Effect.scoped),
      );

      it.effect("fails closed on an unreadable database", () =>
        Effect.gen(function* () {
          const { stateDir, run, spawned } = yield* setup();
          NodeFS.writeFileSync(NodePath.join(stateDir, "statev2.sqlite"), "corrupt database");
          const error = yield* run().pipe(Effect.flip);
          assert(error._tag === "DevRunnerUnsafeStateError");
          assert.deepStrictEqual(error.findings, [
            { category: "state could not be inspected read-only", count: 1 },
          ]);
          assert.deepStrictEqual(spawned, []);
        }).pipe(Effect.scoped),
      );

      it.effect.each(["missing", "empty", "Replay (dev)", "sanitized history"] as const)(
        "starts a worktree with %s state",
        (state) =>
          Effect.gen(function* () {
            const { stateDir, run, spawned } = yield* setup();
            const file = NodePath.join(stateDir, "statev2.sqlite");
            if (state === "empty") writeDatabase(file, "PRAGMA journal_mode = WAL");
            if (state === "Replay (dev)")
              writeDatabase(
                file,
                `
            ${unsafeRun}
            UPDATE orchestration_v2_projection_runs SET provider = 'devReplay';
            CREATE TABLE provider_session_runtime (provider_name TEXT, provider_instance_id TEXT);
            INSERT INTO provider_session_runtime VALUES ('acpRegistry', 'devReplay');
            CREATE TABLE orchestration_v2_projection_provider_sessions
              (provider_session_id TEXT, provider TEXT, status TEXT, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_provider_sessions VALUES
              ('live', 'devReplay', 'running', '{}');
            CREATE TABLE orchestration_v2_projection_provider_session_bindings (provider_session_id TEXT);
            INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('live');
          `,
              );
            if (state === "sanitized history")
              writeDatabase(
                file,
                `
                ${unsafeRun}
                UPDATE orchestration_v2_projection_runs SET status = 'completed';
                CREATE TABLE orchestration_v2_projection_provider_sessions
                  (provider_session_id TEXT, provider TEXT, status TEXT, payload_json TEXT);
                INSERT INTO orchestration_v2_projection_provider_sessions VALUES
                  ('codex-session', 'codex', 'stopped', '{}');
                CREATE TABLE orchestration_v2_projection_provider_session_bindings (provider_session_id TEXT);
                INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('codex-session');
              `,
              );
            yield* run({ mode: "dev", seed: true, t3Home: undefined });
            assert.lengthOf(spawned, 1);
            assert.isFalse(NodeFS.existsSync(`${file}-shm`));
          }).pipe(Effect.scoped),
      );

      it.effect("leaves unsafe database state alone in --dry-run and dev:web", () =>
        Effect.gen(function* () {
          const { stateDir, run, spawned } = yield* setup();
          writeDatabase(NodePath.join(stateDir, "statev2.sqlite"), unsafeRun);
          yield* run({ mode: "dev", dryRun: true });
          assert.deepStrictEqual(spawned, []);
          yield* run({ mode: "dev:web" });
          assert.lengthOf(spawned, 1);
          assert.include(spawned[0] ?? [], "--filter=@t3tools/web");
          assert.deepStrictEqual(NodeFS.readdirSync(stateDir), ["statev2.sqlite"]);
        }).pipe(Effect.scoped),
      );
    });

    describe("t3 home precedence", () => {
      const makeWorktree = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devrunner-"));
          NodeFS.writeFileSync(
            NodePath.join(root, ".git"),
            "gitdir: /elsewhere/.git/worktrees/x\n",
          );
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const spawnedHome = (input: {
        readonly t3Home: string | undefined;
        readonly cwd: string;
        readonly ambientHome: string | undefined;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({ ...devServerInput, t3Home: input.t3Home }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
            // No ~/.t3 here, so these runs never seed from this machine's install.
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(input.cwd, "home")),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientHome === undefined ? {} : { T3CODE_HOME: input.ambientHome },
            ),
          );

          return captured?.T3CODE_HOME;
        });

      it.effect("prefers the worktree .t3 over an ambient T3CODE_HOME", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: undefined,
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, path.join(path.resolve(root), ".t3"));
        }).pipe(Effect.scoped),
      );

      it.effect("seeds a worktree database from ~/.t3 only when it has none", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          NodeFS.mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
          NodeFS.writeFileSync(path.join(home, ".t3", "userdata", "statev2.sqlite"), "");

          const spawnedArgs = (seed: boolean | undefined) =>
            Effect.gen(function* () {
              const spawned: Array<ReadonlyArray<string>> = [];
              const spawnerLayer = Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  spawned.push(
                    (command as unknown as { readonly args: ReadonlyArray<string> }).args,
                  );
                  return Effect.succeed(mockProcess(0));
                }),
              );
              yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined, seed }).pipe(
                Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.WorkingDirectory, root),
                Effect.provideService(HostProcess.HomeDirectory, home),
                Effect.provideService(HostProcess.Environment, {}),
                // Each run is its own runner process, which releases the state directory lock.
                Effect.scoped,
              );
              return spawned.filter((args) =>
                args.some((arg) => arg.endsWith("migrate-dev-db.ts")),
              );
            });

          assert.deepStrictEqual(yield* spawnedArgs(false), []);
          const [seedArgs] = yield* spawnedArgs(undefined);
          assert.includeMembers([...(seedArgs ?? [])], ["--base-dir", path.join(root, ".t3")]);

          // Either database means the worktree already has data.
          for (const name of ["state.sqlite", "statev2.sqlite"]) {
            const file = path.join(root, ".t3", "userdata", name);
            NodeFS.mkdirSync(path.dirname(file), { recursive: true });
            NodeFS.writeFileSync(file, "");
            assert.deepStrictEqual(yield* spawnedArgs(undefined), []);
            NodeFS.rmSync(file);
          }
        }).pipe(Effect.scoped),
      );
    });
  });
});
