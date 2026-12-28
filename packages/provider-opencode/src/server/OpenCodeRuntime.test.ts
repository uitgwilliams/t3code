import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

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
