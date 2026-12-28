import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import { TRIAL_CONTROL_PORT } from "./OpenCodeTrialNetwork.ts";

it.live("confirms a stopped trial when an earlier launch failed before creating a process", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
    const control = OpenCodeRuntime.controlTrialProcess(runtime);
    const missing = yield* control.runtime
      .startOpenCodeServerProcess({ binaryPath: path.join(cwd, "missing"), directory: cwd })
      .pipe(Effect.flip);

    assert.include(missing.detail, "Failed to spawn OpenCode server process");
    assert.isTrue(yield* control.stop);
  }).pipe(
    Effect.provide(
      OpenCodeRuntime.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provide(
          Layer.succeed(OpenCodeServerLedger.OpenCodeServerLedger, {
            track: () => Effect.succeed(Effect.void),
          }),
        ),
      ),
    ),
  ),
);

it.live.each([
  { process: "launcher", pid: 100, code: "ESRCH", gone: true },
  { process: "namespace init", pid: 101, code: "ESRCH", gone: true },
  { process: "launcher", pid: 100, code: "EACCES", gone: false },
])("confirms trial exit as $gone after $code reading $process stat", ({ pid, code, gone }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const encode = (text: string) => new TextEncoder().encode(text);
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(100),
      stdout: Stream.make(encode(`server listening on http://127.0.0.1:${TRIAL_CONTROL_PORT}\n`)),
      stderr: Stream.empty,
      stdin: Sink.drain,
      all: Stream.empty,
      exitCode: Effect.never,
      exitStatus: Effect.never,
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.make(encode('{"child-pid":101}')),
      unref: Effect.succeed(Effect.void),
    });
    const statFile = `/proc/${pid}/stat`;
    const probes: Array<string> = [];
    const runtime = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
      Effect.provide(OpenCodeRuntime.layer),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(handle)),
      ),
      Effect.provideService(OpenCodeServerLedger.OpenCodeServerLedger, {
        track: () => Effect.succeed(Effect.void),
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: (file) =>
          Effect.suspend(() => {
            assert.match(file, /^\/proc\/10[01]\/stat$/);
            const firstRead = !probes.includes(file);
            probes.push(file);
            return firstRead && file === statFile
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: code === "ESRCH" ? "Unknown" : "PermissionDenied",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: file,
                    cause: Object.assign(new Error(code), { code }),
                  }),
                )
              : Effect.succeed("100 (fixture) Z 1 2 3");
          }),
      }),
    );
    const control = OpenCodeRuntime.controlTrialProcess(runtime);
    yield* control.runtime.startOpenCodeServerProcess({
      binaryPath: "/bin/sh",
      directory: cwd,
      trialSandbox: {
        mode: "opencode-trial-rw-sandbox",
        command: "/bin/sh",
        argv: [],
        cwd,
        model: "fixture",
        goCredential: Redacted.make("fixture"),
      },
      verify: () => Effect.succeed("2.0.18"),
    });
    assert.strictEqual(yield* control.stop, gone);
    assert.strictEqual(probes.filter((file) => file === statFile).length, 1);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
