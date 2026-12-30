import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  decodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
} from "./antigravityUsageReader.ts";

const fixture = Effect.fnUntraced(function* (failFirst = false) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const { stateDir } = yield* ServerConfig.deriveServerPaths(dir, undefined);
  const cachePath = path.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
  const persisted = yield* Queue.unbounded<void>();
  let attempts = 0;
  const scoped = yield* Scope.make();
  const close = Scope.close(scoped, Exit.void);
  yield* Effect.addFinalizer(() => close);
  const layer = AntigravityUsage.layer.pipe(
    Layer.provide([
      ProviderHostLive.layer.pipe(
        Layer.provide([BackgroundPolicy.layer, ServerSecretStore.layer]),
        Layer.provide([
          ServerConfig.layerTest(dir, dir),
          ServerSettings.layerTest(),
          Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make()),
        ]),
      ),
      Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        readLink: (target) =>
          Effect.suspend(() =>
            target === cachePath && ++attempts === 1 && failFirst
              ? Effect.fail(PlatformError.badArgument({ module: "FileSystem", method: "readLink" }))
              : fs.readLink(target),
          ),
        remove: (target, options) =>
          fs.remove(target, options).pipe(Effect.tap(() => Queue.offer(persisted, undefined))),
      }),
    ]),
    Layer.provide(NodeCrypto.layer),
  );
  const context = yield* Layer.buildWithScope(layer, scoped);
  const usage = Context.get(context, AntigravityUsage.AntigravityUsage);
  const change = Effect.fnUntraced(function* (name: string) {
    yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql.unsafe("CREATE TABLE steps (idx INTEGER, metadata BLOB)")),
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(dir, name + ".db") })),
    );
    const instance = {
      instanceId: ProviderInstanceId.make("antigravity"),
      config: undefined,
      environment: { ANTIGRAVITY_DATA_DIR: dir },
      configured: true,
    };
    yield* usage.scan({
      instances: [instance],
      unreadInstanceIds: [],
      windowStartMs: 0,
      retentionCutoffMs: 0,
    });
  });
  return { attempts: () => attempts, change, close, persisted, dir, cachePath };
});

it.effect("coalesces changes within each interval and flushes pending changes once on close", () =>
  Effect.gen(function* () {
    const test = yield* fixture();
    yield* test.change("first");
    yield* TestClock.adjust("5 minutes");
    assert.strictEqual(test.attempts(), 0);
    yield* test.change("second");
    yield* test.change("third");
    yield* TestClock.adjust("599999 millis");
    assert.strictEqual(test.attempts(), 0);
    yield* TestClock.adjust("1 millis");
    yield* Queue.take(test.persisted);
    assert.strictEqual(test.attempts(), 1);
    yield* test.change("fourth");
    yield* TestClock.adjust("899999 millis");
    assert.strictEqual(test.attempts(), 1);
    yield* TestClock.adjust("1 millis");
    yield* Queue.take(test.persisted);
    assert.strictEqual(test.attempts(), 2);
    yield* test.change("shutdown");
    yield* test.close;
    yield* TestClock.adjust("15 minutes");
    assert.strictEqual(test.attempts(), 3);
    const expected = makeAntigravityUsageCache();
    yield* readAntigravityUsage(test.dir, 0, expected);
    assert.strictEqual(expected.databases.size, 5);
    const fs = yield* FileSystem.FileSystem;
    const saved = decodeAntigravityUsageCache(JSON.parse(yield* fs.readFileString(test.cachePath)));
    assert.deepStrictEqual(saved, expected.databases);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("retries a failed save even when there are no further scans", () =>
  Effect.gen(function* () {
    const test = yield* fixture(true);
    yield* test.change("first");
    yield* TestClock.adjust("15 minutes");
    assert.strictEqual(test.attempts(), 1);
    yield* TestClock.adjust("15 minutes");
    assert.strictEqual(test.attempts(), 2);
    yield* Queue.take(test.persisted);
    yield* test.close;
    assert.strictEqual(test.attempts(), 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);
