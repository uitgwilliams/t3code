import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as SystemMonitor from "./SystemMonitor.ts";

it.effect(
  "only an owner can persist a validated host list, retired hosts stay removable, and disabled monitors emit no frame",
  () =>
    Effect.gen(function* () {
      const service = yield* SystemMonitor.SystemMonitor;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const disabled = { enabled: false, hosts: [{ alias: null, name: "This host" }] };
      assert.deepEqual(yield* Stream.runHead(service.frames(true)), Option.some(null));
      assert.deepEqual(
        (yield* Stream.runHead(service.options(false))).pipe(Option.map((s) => s.aliases)),
        Option.some([]),
      );
      assert.equal((yield* Effect.flip(service.save(disabled, false)))._tag, "MonitorError");
      for (const alias of ["invalid monitor -o option", "not-a-real-system-monitor-test-host"]) {
        assert.equal(
          (yield* Effect.flip(service.save({ enabled: true, hosts: [{ alias, name: "x" }] }, true)))
            ._tag,
          "MonitorError",
        );
      }
      assert.isFalse(yield* fs.exists(stateDir + "/system-monitor.json"));
      const configPath = stateDir + "/.ssh/config";
      yield* fs.makeDirectory(stateDir + "/.ssh");
      yield* fs.writeFileString(configPath, "Host monitor-test\n");
      const selection = { enabled: true, hosts: [{ alias: "monitor-test", name: "Test host" }] };
      yield* service.save(selection, true);
      yield* fs.remove(configPath);
      const frame = Option.getOrThrow(yield* Stream.runHead(service.frames(true)));
      assert.equal(frame?.hosts[0]?.online, false);
      yield* service.save({ ...selection, enabled: false }, true);
      const retiredPlusNew = [...selection.hosts, { alias: "not-a-real-host", name: "x" }];
      assert.equal(
        (yield* Effect.flip(service.save({ enabled: true, hosts: retiredPlusNew }, true)))._tag,
        "MonitorError",
      );
      yield* service.save(disabled, true);
      assert.deepEqual(
        JSON.parse(yield* fs.readFileString(stateDir + "/system-monitor.json")),
        disabled,
      );
    }).pipe(
      Effect.provide(
        SystemMonitor.layer.pipe(
          Layer.provide(
            Layer.effect(
              HostProcess.HomeDirectory,
              Effect.map(ServerConfig.ServerConfig, (c) => c.stateDir),
            ),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "system-monitor-test-" }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
