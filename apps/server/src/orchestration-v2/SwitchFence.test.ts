import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, SwitchAckRecordInput, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as SwitchFence from "./SwitchFence.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const decodeAck = Schema.decodeUnknownSync(SwitchAckRecordInput);
const writers = [
  "failover-supervisor",
  "switch-scripts",
  "router-guard",
  "desk-grant-issuer",
] as const;
const instanceId = ProviderInstanceId.make("codex");
const request = {
  requestId: "switch-at-zero",
  threadId: ThreadId.make("switch-thread"),
  expected: { instanceId, model: "source" },
  generation: 0,
  target: { instanceId, model: "target" },
};
const layer = Layer.merge(
  SwitchFence.layer.pipe(
    Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
    Layer.provide(Sqlite.layerMemory),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "switch-fence" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
  ),
);

it.effect("I1: a fresh database starts blocked and commits a missing-ack rejection", () =>
  Effect.gen(function* () {
    const fence = yield* SwitchFence.SwitchFence;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    assert.deepEqual(yield* fence.read(), {
      generation: 0,
      admitted: false,
      writers: writers.map((writerId) => ({ writerId, ackedAt: null })),
    });
    const receipt = yield* orchestrator.applySwitch(request);
    assert.propertyVal(receipt, "reason", "writer_ack_missing");
    assert.deepEqual(yield* fence.lookup({ requestId: request.requestId }), receipt);
  }).pipe(Effect.provide(layer)),
);

it.effect("I2: the closed registry needs all four distinct acknowledgements", () =>
  Effect.gen(function* () {
    const fence = yield* SwitchFence.SwitchFence;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const writerId of writers.slice(0, 3)) {
      yield* fence.recordAck({ writerId, generation: 0 });
    }
    assert.throws(() => decodeAck({ writerId: "unregistered", generation: 0 }));
    const partial = yield* fence.read();
    assert.isFalse(partial.admitted);
    assert.lengthOf(
      partial.writers.filter(({ ackedAt }) => ackedAt !== null),
      3,
    );
    assert.propertyVal(yield* orchestrator.applySwitch(request), "reason", "writer_ack_missing");
    const full = yield* fence.recordAck({ writerId: "desk-grant-issuer", generation: 0 });
    assert.isTrue(full.admitted);
    assert.deepEqual(
      yield* fence.recordAck({ writerId: "desk-grant-issuer", generation: 0 }),
      full,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("I3: stale and future acknowledgements leave the current generation blocked", () =>
  Effect.gen(function* () {
    const fence = yield* SwitchFence.SwitchFence;
    const current = yield* fence.advance({ expected: 0 });
    for (const generation of [0, 2]) {
      const mismatch = yield* fence
        .recordAck({ writerId: "router-guard", generation })
        .pipe(Effect.flip);
      assert.include(mismatch, { _tag: "SwitchGenerationMismatch", current: 1 });
    }
    assert.deepEqual(yield* fence.read(), current);
    assert.isFalse(current.admitted);
  }).pipe(Effect.provide(layer)),
);

it.effect("I4: CAS advance invalidates every ack and rejects a stale apply", () =>
  Effect.gen(function* () {
    const fence = yield* SwitchFence.SwitchFence;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const writerId of writers) yield* fence.recordAck({ writerId, generation: 0 });
    assert.isTrue((yield* fence.read()).admitted);
    const advanced = yield* fence.advance({ expected: 0 });
    assert.deepEqual(advanced, {
      generation: 1,
      admitted: false,
      writers: writers.map((writerId) => ({ writerId, ackedAt: null })),
    });
    const mismatch = yield* fence.advance({ expected: 0 }).pipe(Effect.flip);
    assert.include(mismatch, { _tag: "SwitchGenerationMismatch", current: 1 });
    assert.include(yield* orchestrator.applySwitch(request), {
      state: "rejected",
      reason: "generation_mismatch",
      generation: 1,
    });
  }).pipe(Effect.provide(layer)),
);

it.live("I5: generation and acknowledgements survive reopening the database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const database = path.join(directory, "fence.sqlite");
    const reopen = () =>
      SwitchFence.layer.pipe(
        Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
        Layer.provide(Sqlite.layerFromPath(database)),
      );
    const saved = yield* Effect.gen(function* () {
      const fence = yield* SwitchFence.SwitchFence;
      yield* fence.advance({ expected: 0 });
      for (const writerId of writers) yield* fence.recordAck({ writerId, generation: 1 });
      return yield* fence.read();
    }).pipe(Effect.provide(reopen()));
    assert.include(saved, { generation: 1, admitted: true });
    const reloaded = yield* SwitchFence.SwitchFence.use((fence) => fence.read()).pipe(
      Effect.provide(reopen()),
    );
    assert.deepEqual(reloaded, saved);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
