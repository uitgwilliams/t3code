import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SwitchAckRecordInput, SwitchApplyInput } from "@t3tools/contracts/switchFence";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as SwitchFence from "./SwitchFence.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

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

const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const astraMedium: ModelSelection = {
  instanceId,
  model: "gpt-6.3-astra",
  options: [{ id: "reasoningEffort", value: "medium" }],
};
const astraHigh: ModelSelection = {
  instanceId,
  model: "gpt-6.3-astra",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const neonMedium: ModelSelection = {
  instanceId: antigravityInstanceId,
  model: "gemini-4-neon",
  options: [{ id: "thought_level", value: "medium" }],
};

function makeStubAdapter(
  providerInstanceId: ProviderInstanceId,
  driver: string,
): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: providerInstanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed for switch fence tests"),
  } as ProviderAdapter.ProviderAdapter["Service"];
}

function makeFullSwitchLayer() {
  const layerDatabase = Sqlite.layerMemory;
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  );
  return Layer.mergeAll(
    layerDatabase,
    layerProjectionStore,
    SwitchFence.layer.pipe(Layer.provide(layerProjectionStore), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "switch-fence-full" },
      ProviderAdapterRegistry.layerFromAdapters([
        makeStubAdapter(instanceId, "codex"),
        makeStubAdapter(antigravityInstanceId, "antigravity"),
      ]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
}

const decodeApply = Schema.decodeUnknownEffect(SwitchApplyInput);

const readThreadSelectionSequence = Effect.fn("SwitchFence.test.readThreadSelectionSequence")(
  function* (threadId: ThreadId) {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly selection_sequence: number }>`
      SELECT selection_sequence
      FROM orchestration_switch_thread_sequences
      WHERE thread_id = ${threadId}
    `;
    return row?.selection_sequence ?? 0;
  },
);

const createFencedThread = Effect.fn("SwitchFence.test.createFencedThread")(function* (
  threadId: ThreadId,
  selection: ModelSelection,
  admit = true,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const fence = yield* SwitchFence.SwitchFence;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:switch-fence"),
    title: "Switch fence thread",
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  if (admit) {
    for (const writerId of writers) yield* fence.recordAck({ writerId, generation: 0 });
  }
  const selectionSequence = yield* orchestrator.readSwitchSelectionSequence(threadId);
  assert.strictEqual(selectionSequence, yield* readThreadSelectionSequence(threadId));
  return { orchestrator, fence, worker, selectionSequence };
});

it.effect(
  "keeps full-selection switches dark behind the unacknowledged fence gate while preserving legacy same-target precedence",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:dark-full-selection");
      const { orchestrator, fence, worker, selectionSequence } = yield* createFencedThread(
        threadId,
        astraMedium,
        false,
      );
      assert.isAbove(selectionSequence, 0);
      const input = yield* decodeApply({
        requestId: "dark-full-switch",
        threadId,
        expected: astraMedium,
        expectedSelectionSequence: selectionSequence + 99,
        generation: 0,
        target: astraHigh,
      });
      const receipt = yield* orchestrator.applySwitch(input);
      yield* worker.drain();
      assert.include(receipt, { state: "rejected", reason: "writer_ack_missing" });
      assert.deepEqual(yield* fence.lookup({ requestId: "dark-full-switch" }), receipt);
      assert.equal(yield* readThreadSelectionSequence(threadId), selectionSequence);

      // Legacy precedence: same-target rejects as target_unavailable before zero-ack and stale-generation gates.
      const legacySameAtZeroAcks = yield* orchestrator.applySwitch({
        requestId: "legacy-same-at-zero-acks",
        threadId,
        expected: { instanceId, model: "gpt-6.3-astra" },
        generation: 0,
        target: astraHigh,
      });
      yield* worker.drain();
      assert.include(legacySameAtZeroAcks, {
        state: "rejected",
        reason: "target_unavailable",
        detail: "target equals expected selection",
        generation: 0,
      });
      assert.deepEqual(
        yield* fence.lookup({ requestId: "legacy-same-at-zero-acks" }),
        legacySameAtZeroAcks,
      );

      yield* fence.advance({ expected: 0 });
      const legacySameAtStaleGen = yield* orchestrator.applySwitch({
        requestId: "legacy-same-at-stale-gen",
        threadId,
        expected: { instanceId, model: "gpt-6.3-astra" },
        generation: 0,
        target: astraHigh,
      });
      yield* worker.drain();
      assert.include(legacySameAtStaleGen, {
        state: "rejected",
        reason: "target_unavailable",
        detail: "target equals expected selection",
        generation: 1,
      });
      assert.deepEqual(
        yield* fence.lookup({ requestId: "legacy-same-at-stale-gen" }),
        legacySameAtStaleGen,
      );

      const legacyDiffAtStaleGen = yield* orchestrator.applySwitch({
        requestId: "legacy-diff-at-stale-gen",
        threadId,
        expected: { instanceId, model: "gpt-6.3-astra" },
        generation: 0,
        target: neonMedium,
      });
      yield* worker.drain();
      assert.include(legacyDiffAtStaleGen, {
        state: "rejected",
        reason: "generation_mismatch",
        generation: 1,
      });
    }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect.each([
  {
    name: "reordered option keys match canonically",
    initial: {
      instanceId,
      model: "gpt-6.3-astra",
      options: [
        { id: "alpha", value: "1" },
        { id: "reasoningEffort", value: "medium" },
      ],
    } satisfies ModelSelection,
    expected: {
      instanceId,
      model: "gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "alpha", value: "1" },
      ],
    },
    target: neonMedium,
    outcome: "applied" as const,
  },
  {
    name: "omitted defaults (fastMode=false, variant=t3:default) match canonically",
    initial: {
      instanceId,
      model: "gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: false },
        { id: "variant", value: "t3:default" },
      ],
    } satisfies ModelSelection,
    expected: astraMedium,
    target: neonMedium,
    outcome: "applied" as const,
  },
  {
    name: "legacy Claude ultracode effort distinguishes omitted ultracode from ultracode=false",
    initial: {
      instanceId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "ultracode" }],
    } satisfies ModelSelection,
    expected: {
      instanceId,
      model: "claude-opus-5-5",
      options: [
        { id: "effort", value: "ultracode" },
        { id: "ultracode", value: false },
      ],
    },
    target: neonMedium,
    outcome: "source_mismatch" as const,
  },
  {
    name: "legacy Claude ultracode effort can switch to explicit ultracode=false",
    initial: {
      instanceId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "ultracode" }],
    } satisfies ModelSelection,
    expected: {
      instanceId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "ultracode" }],
    },
    target: {
      instanceId,
      model: "claude-opus-5-5",
      options: [
        { id: "effort", value: "ultracode" },
        { id: "ultracode", value: false },
      ],
    },
    outcome: "applied" as const,
  },
  {
    name: "explicit ultracode=false is not treated as omitted default",
    initial: {
      instanceId,
      model: "claude-opus-5-5",
      options: [
        { id: "effort", value: "high" },
        { id: "ultracode", value: false },
      ],
    } satisfies ModelSelection,
    expected: {
      instanceId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    },
    target: neonMedium,
    outcome: "source_mismatch" as const,
  },
  {
    name: "empty expected options matches omitted projected options",
    initial: { instanceId, model: "gpt-6.3-astra" } satisfies ModelSelection,
    expected: { instanceId, model: "gpt-6.3-astra", options: [] },
    target: neonMedium,
    outcome: "applied" as const,
  },
  {
    name: "same-model effort change applies in full-selection mode",
    initial: astraMedium,
    expected: astraMedium,
    target: astraHigh,
    outcome: "applied" as const,
  },
  {
    name: "effort mismatch rejects with source_mismatch",
    initial: astraHigh,
    expected: astraMedium,
    target: neonMedium,
    outcome: "source_mismatch" as const,
  },
  {
    name: "empty expected options rejects when thread has effort option",
    initial: astraMedium,
    expected: { instanceId, model: "gpt-6.3-astra", options: [] },
    target: neonMedium,
    outcome: "source_mismatch" as const,
  },
  {
    name: "non-default boolean option false is not treated as omitted default",
    initial: {
      instanceId,
      model: "gpt-6.3-astra",
      options: [{ id: "thinking", value: false }],
    } satisfies ModelSelection,
    expected: { instanceId, model: "gpt-6.3-astra", options: [] },
    target: neonMedium,
    outcome: "source_mismatch" as const,
  },
  {
    name: "canonically equal target with omitted default rejects as target_unavailable",
    initial: astraMedium,
    expected: astraMedium,
    target: {
      instanceId,
      model: "gpt-6.3-astra",
      options: [
        { id: "fastMode", value: false },
        { id: "reasoningEffort", value: "medium" },
      ],
    },
    outcome: "target_unavailable" as const,
  },
])("full-source canonical comparison: $name", ({ name, initial, expected, target, outcome }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(`thread:canonical:${name}`);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { orchestrator, fence, worker, selectionSequence } = yield* createFencedThread(
      threadId,
      initial,
    );
    const input = yield* decodeApply({
      requestId: `req:${name}`,
      threadId,
      expected,
      expectedSelectionSequence: selectionSequence,
      generation: 0,
      target,
    });
    const receipt = yield* orchestrator.applySwitch(input);
    yield* worker.drain();
    if (outcome === "applied") {
      assert.strictEqual(receipt.state, "applied");
      if (receipt.state === "applied") {
        assert.isDefined(receipt.selectionSequence);
        assert.isAbove(receipt.selectionSequence!, selectionSequence);
        assert.strictEqual(
          yield* orchestrator.readSwitchSelectionSequence(threadId),
          receipt.selectionSequence,
        );
        assert.strictEqual(yield* readThreadSelectionSequence(threadId), receipt.selectionSequence);
        assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, target);
      }
    } else {
      assert.include(receipt, { state: "rejected", reason: outcome });
      assert.deepEqual(yield* fence.lookup({ requestId: `req:${name}` }), receipt);
      assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, initial);
      assert.strictEqual(yield* readThreadSelectionSequence(threadId), selectionSequence);
    }
  }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect(
  "rejects ABA away-and-back selection changes and survives event pruning via selection sequence",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:aba-sequence");
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const {
        orchestrator,
        fence,
        worker,
        selectionSequence: initialSeq,
      } = yield* createFencedThread(threadId, neonMedium);

      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("manual-away"),
        threadId,
        modelSelection: astraMedium,
      });
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("manual-back"),
        threadId,
        modelSelection: neonMedium,
      });
      yield* worker.drain();

      const afterAba = yield* readThreadSelectionSequence(threadId);
      assert.isAbove(afterAba, initialSeq);

      // Even if a caller bypasses schema decode, options-only without sequence cannot slip past ABA.
      const optionsOnlyAba = yield* orchestrator.applySwitch({
        requestId: "aba-options-only-no-seq",
        threadId,
        expected: neonMedium,
        generation: 0,
        target: astraMedium,
      });
      yield* worker.drain();
      assert.include(optionsOnlyAba, {
        state: "rejected",
        reason: "selection_sequence_mismatch",
      });
      assert.deepEqual(
        yield* fence.lookup({ requestId: "aba-options-only-no-seq" }),
        optionsOnlyAba,
      );
      assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, neonMedium);
      assert.strictEqual(yield* readThreadSelectionSequence(threadId), afterAba);

      const stale = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "aba-stale",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: initialSeq,
          generation: 0,
          target: astraMedium,
        }),
      );
      yield* worker.drain();
      assert.include(stale, { state: "rejected", reason: "selection_sequence_mismatch" });
      assert.deepEqual(yield* fence.lookup({ requestId: "aba-stale" }), stale);
      assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, neonMedium);
      assert.strictEqual(yield* readThreadSelectionSequence(threadId), afterAba);

      // Simulate ProjectionMaintenance pruning older selection events from orchestration_events.
      yield* sql`
        DELETE FROM orchestration_events
        WHERE stream_id = ${threadId}
          AND event_type IN ('thread.provider-switched', 'thread.model-selection-updated')
      `;
      const staleAfterPrune = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "aba-stale-after-prune",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: initialSeq,
          generation: 0,
          target: astraMedium,
        }),
      );
      yield* worker.drain();
      assert.include(staleAfterPrune, {
        state: "rejected",
        reason: "selection_sequence_mismatch",
      });

      const fresh = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "aba-fresh",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: afterAba,
          generation: 0,
          target: astraMedium,
        }),
      );
      yield* worker.drain();
      assert.strictEqual(fresh.state, "applied");
      if (fresh.state === "applied") {
        assert.isDefined(fresh.selectionSequence);
        assert.isAbove(fresh.selectionSequence!, afterAba);
        assert.strictEqual(yield* readThreadSelectionSequence(threadId), fresh.selectionSequence);
      }
    }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect(
  "maintains selection sequence across pre-11 rollback writes, event pruning, and stale table rows",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:rollback-reconcile");
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const {
        orchestrator,
        fence,
        worker,
        selectionSequence: initialSeq,
      } = yield* createFencedThread(threadId, neonMedium);

      const insertPre11SwitchEvent = Effect.fn("SwitchFence.test.insertPre11SwitchEvent")(
        function* (eventId: string, eventType: string) {
          const [row] = yield* sql<{ readonly sequence: number }>`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
              application_event_version
            ) VALUES (
              ${eventId},
              'thread',
              ${threadId},
              COALESCE(
                (
                  SELECT MAX(stream_version) + 1
                  FROM orchestration_events
                  WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                ),
                1
              ),
              ${eventType},
              '2026-12-16T00:00:00.000Z',
              NULL,
              NULL,
              NULL,
              'server',
              '{}',
              '{}',
              2
            )
            RETURNING sequence
          `;
          return row!.sequence;
        },
      );

      // Part 1: A pre-11 writer inserts A -> B -> A selection events without touching build-11 code,
      // then prunes those events before this build runs again.
      yield* insertPre11SwitchEvent("pre11-aba-away", "thread.provider-switched");
      const afterPre11Aba = yield* insertPre11SwitchEvent(
        "pre11-aba-back",
        "thread.provider-switched",
      );
      assert.isAbove(afterPre11Aba, initialSeq);
      assert.strictEqual(yield* readThreadSelectionSequence(threadId), afterPre11Aba);

      yield* sql`
        DELETE FROM orchestration_events
        WHERE stream_id = ${threadId}
          AND event_type IN ('thread.provider-switched', 'thread.model-selection-updated')
      `;
      assert.strictEqual(yield* orchestrator.readSwitchSelectionSequence(threadId), afterPre11Aba);
      const staleAfterPre11Prune = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "rollback-pre11-pruned-stale",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: initialSeq,
          generation: 0,
          target: astraMedium,
        }),
      );
      yield* worker.drain();
      assert.include(staleAfterPre11Prune, {
        state: "rejected",
        reason: "selection_sequence_mismatch",
      });
      assert.deepEqual(
        yield* fence.lookup({ requestId: "rollback-pre11-pruned-stale" }),
        staleAfterPre11Prune,
      );

      // Part 2: Even if orchestration_switch_thread_sequences holds a stale row behind newer switch
      // events in orchestration_events, readSelectionSequence and check reconcile to the event log.
      yield* insertPre11SwitchEvent("stale-row-away", "thread.provider-switched");
      const newerEventSeq = yield* insertPre11SwitchEvent(
        "stale-row-back",
        "thread.provider-switched",
      );
      assert.isAbove(newerEventSeq, afterPre11Aba);
      yield* sql`
        UPDATE orchestration_switch_thread_sequences
        SET selection_sequence = ${afterPre11Aba}
        WHERE thread_id = ${threadId}
      `;
      assert.strictEqual(yield* orchestrator.readSwitchSelectionSequence(threadId), newerEventSeq);

      const staleBehindEventLog = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "rollback-stale-row-behind-log",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: afterPre11Aba,
          generation: 0,
          target: astraMedium,
        }),
      );
      yield* worker.drain();
      assert.include(staleBehindEventLog, {
        state: "rejected",
        reason: "selection_sequence_mismatch",
      });
      assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, neonMedium);

      const reconciledApply = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "rollback-reconciled-fresh",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: newerEventSeq,
          generation: 0,
          target: astraMedium,
        }),
      );
      yield* worker.drain();
      assert.strictEqual(reconciledApply.state, "applied");
      if (reconciledApply.state === "applied") {
        assert.isDefined(reconciledApply.selectionSequence);
        assert.isAbove(reconciledApply.selectionSequence!, newerEventSeq);
        assert.strictEqual(
          yield* readThreadSelectionSequence(threadId),
          reconciledApply.selectionSequence,
        );
      }
    }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect("serializes concurrent sequence contenders so only one applies", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:sequence-race");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { orchestrator, worker, selectionSequence } = yield* createFencedThread(
      threadId,
      astraMedium,
    );
    const contenders = yield* Effect.all([
      decodeApply({
        requestId: "seq-race-a",
        threadId,
        expected: astraMedium,
        expectedSelectionSequence: selectionSequence,
        generation: 0,
        target: neonMedium,
      }),
      decodeApply({
        requestId: "seq-race-b",
        threadId,
        expected: astraMedium,
        expectedSelectionSequence: selectionSequence,
        generation: 0,
        target: astraHigh,
      }),
    ]);
    const receipts = yield* Effect.forEach(contenders, orchestrator.applySwitch, {
      concurrency: "unbounded",
    });
    yield* worker.drain();
    const winner = receipts.find((receipt) => receipt.state === "applied");
    const loser = receipts.find((receipt) => receipt.state === "rejected");
    assert.isDefined(winner);
    assert.isDefined(loser);
    if (winner?.state === "applied" && loser?.state === "rejected") {
      assert.strictEqual(loser.reason, "selection_sequence_mismatch");
      assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, winner.selection);
      assert.strictEqual(yield* readThreadSelectionSequence(threadId), winner.selectionSequence);
    }
  }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect(
  "supports uncertain-delivery lookup and idempotent retry with canonical payloads, rejecting conflicts",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:idempotent-retry");
      const { orchestrator, fence, worker, selectionSequence } = yield* createFencedThread(
        threadId,
        astraMedium,
      );
      const requestId = "retry-canonical";
      assert.deepEqual(yield* fence.lookup({ requestId }), { state: "unknown", requestId });

      const first = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId,
          threadId,
          expected: {
            instanceId,
            model: "gpt-6.3-astra",
            options: [
              { id: "fastMode", value: false },
              { id: "reasoningEffort", value: "medium" },
            ],
          },
          expectedSelectionSequence: selectionSequence,
          generation: 0,
          target: neonMedium,
        }),
      );
      yield* worker.drain();
      assert.strictEqual(first.state, "applied");
      const afterFirstEventSeq = yield* orchestrator.getThreadEventSequence(threadId);
      const afterFirstSelectionSeq = yield* readThreadSelectionSequence(threadId);

      assert.deepEqual(yield* fence.lookup({ requestId }), first);

      // Canonically equivalent retry (omitted default fastMode=false) returns original receipt once.
      const replayed = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId,
          threadId,
          expected: astraMedium,
          expectedSelectionSequence: selectionSequence,
          generation: 0,
          target: {
            instanceId: antigravityInstanceId,
            model: "gemini-4-neon",
            options: [
              { id: "thought_level", value: "medium" },
              { id: "fastMode", value: false },
            ],
          },
        }),
      );
      yield* worker.drain();
      assert.deepEqual(replayed, first);
      assert.strictEqual(yield* orchestrator.getThreadEventSequence(threadId), afterFirstEventSeq);
      assert.strictEqual(yield* readThreadSelectionSequence(threadId), afterFirstSelectionSeq);

      const seqConflict = yield* orchestrator
        .applySwitch(
          yield* decodeApply({
            requestId,
            threadId,
            expected: astraMedium,
            expectedSelectionSequence: selectionSequence + 1,
            generation: 0,
            target: neonMedium,
          }),
        )
        .pipe(Effect.flip);
      assert.include(seqConflict, { _tag: "SwitchRequestConflictError", requestId });

      const optionConflict = yield* orchestrator
        .applySwitch(
          yield* decodeApply({
            requestId,
            threadId,
            expected: astraHigh,
            expectedSelectionSequence: selectionSequence,
            generation: 0,
            target: neonMedium,
          }),
        )
        .pipe(Effect.flip);
      assert.include(optionConflict, { _tag: "SwitchRequestConflictError", requestId });

      const legacyBoundaryConflict = yield* orchestrator
        .applySwitch({
          requestId,
          threadId,
          expected: { instanceId, model: "gpt-6.3-astra" },
          generation: 0,
          target: neonMedium,
        })
        .pipe(Effect.flip);
      assert.include(legacyBoundaryConflict, { _tag: "SwitchRequestConflictError", requestId });

      const ultracodeRequestId = "retry-ultracode-target";
      const currentSeq = yield* readThreadSelectionSequence(threadId);
      const ultracodeTarget: ModelSelection = {
        instanceId,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "ultracode" }],
      };
      const appliedUltracode = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: ultracodeRequestId,
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: currentSeq,
          generation: 0,
          target: ultracodeTarget,
        }),
      );
      yield* worker.drain();
      assert.strictEqual(appliedUltracode.state, "applied");
      const ultracodeConflict = yield* orchestrator
        .applySwitch(
          yield* decodeApply({
            requestId: ultracodeRequestId,
            threadId,
            expected: neonMedium,
            expectedSelectionSequence: currentSeq,
            generation: 0,
            target: {
              ...ultracodeTarget,
              options: [
                { id: "effort", value: "ultracode" },
                { id: "ultracode", value: false },
              ],
            },
          }),
        )
        .pipe(Effect.flip);
      assert.include(ultracodeConflict, {
        _tag: "SwitchRequestConflictError",
        requestId: ultracodeRequestId,
      });
    }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect("preserves #155 old-client behaviour when options and sequence are omitted", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:old-client");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const {
      orchestrator,
      worker,
      selectionSequence: initialSeq,
    } = yield* createFencedThread(threadId, astraHigh);

    // Same-model options-only target still rejects in old-client mode.
    const sameModelRejected = yield* orchestrator.applySwitch({
      requestId: "legacy-options-only",
      threadId,
      expected: { instanceId, model: "gpt-6.3-astra" },
      generation: 0,
      target: astraMedium,
    });
    assert.include(sameModelRejected, {
      state: "rejected",
      reason: "target_unavailable",
      detail: "target equals expected selection",
    });

    // Legacy client still applies despite thread options and intervening ABA switch, and bumps seq.
    yield* orchestrator.dispatch({
      type: "provider.switch",
      commandId: CommandId.make("legacy-aba-away"),
      threadId,
      modelSelection: neonMedium,
    });
    yield* orchestrator.dispatch({
      type: "provider.switch",
      commandId: CommandId.make("legacy-aba-back"),
      threadId,
      modelSelection: astraHigh,
    });
    yield* worker.drain();
    const beforeLegacySwitch = yield* readThreadSelectionSequence(threadId);
    assert.isAbove(beforeLegacySwitch, initialSeq);

    const applied = yield* orchestrator.applySwitch({
      requestId: "legacy-switch",
      threadId,
      expected: { instanceId, model: "gpt-6.3-astra" },
      generation: 0,
      target: neonMedium,
    });
    yield* worker.drain();
    assert.strictEqual(applied.state, "applied");
    assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, neonMedium);
    assert.isAbove(yield* readThreadSelectionSequence(threadId), beforeLegacySwitch);
  }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect.each([
  { reason: "run_active", state: "active" },
  { reason: "run_queued", state: "queued" },
  { reason: "request_pending", state: "request" },
  { reason: "background_work", state: "background" },
] as const)(
  "denies full-selection switch with typed $reason while thread has $state work",
  ({ reason, state }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:deny:${state}`);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const { orchestrator, fence, worker, selectionSequence } = yield* createFencedThread(
        threadId,
        astraMedium,
      );
      const providerThreadId = ProviderThreadId.make(`provider-thread:deny:${state}`);
      const nodeId = NodeId.make(`node:deny:${state}`);

      if (state === "active" || state === "queued") {
        yield* projections.apply({
          id: EventId.make(`run:deny:${state}`),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: {
            id: RunId.make(`run:deny:${state}`),
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: astraMedium,
            providerThreadId,
            userMessageId: MessageId.make(`msg:deny:${state}`),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: state === "active" ? "running" : "queued",
            requestedAt: now,
            startedAt: state === "active" ? now : null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
      } else if (state === "request") {
        yield* projections.apply({
          id: EventId.make("request:deny"),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:deny"),
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
      } else {
        yield* projections.apply({
          id: EventId.make("background:deny"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [{ taskId: "bg-task", kind: "background_task" }],
            createdAt: now,
            updatedAt: now,
          },
        });
      }

      const beforeProjection = yield* projections.getThreadProjection(threadId);
      const beforeEventSeq = yield* orchestrator.getThreadEventSequence(threadId);
      const requestId = `deny:${state}`;
      const receipt = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId,
          threadId,
          expected: astraMedium,
          expectedSelectionSequence: selectionSequence,
          generation: 0,
          target: neonMedium,
        }),
      );
      yield* worker.drain();

      assert.include(receipt, { state: "rejected", reason });
      assert.deepEqual(yield* fence.lookup({ requestId }), receipt);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeProjection);
      assert.strictEqual(yield* orchestrator.getThreadEventSequence(threadId), beforeEventSeq);
      assert.strictEqual(yield* readThreadSelectionSequence(threadId), selectionSequence);
      assert.deepEqual(yield* outbox.listByCommandId(CommandId.make(`switch:${requestId}`)), []);
    }).pipe(Effect.provide(makeFullSwitchLayer())),
);

it.effect(
  "CA-2 Part A (A-2/F-15): only agent_tool message cards bypass the switch fence; provider message cards and live requests still return request_pending",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-12-23T15:00:00.000Z");
      const threadId = ThreadId.make("thread:switch:posted-card");
      const { orchestrator, worker, selectionSequence } = yield* createFencedThread(
        threadId,
        astraMedium,
      );

      // An agent_tool message card alone must NOT trigger request_pending.
      yield* projections.apply({
        id: EventId.make("request:posted-card"),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:posted-card"),
          nodeId: NodeId.make("node:switch:posted-card"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          source: "agent_tool",
          subject: "Release target",
          createdAt: now,
          resolvedAt: null,
        },
      });
      const allowed = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "allow:posted-card",
          threadId,
          expected: astraMedium,
          expectedSelectionSequence: selectionSequence,
          generation: 0,
          target: neonMedium,
        }),
      );
      yield* worker.drain();
      assert.strictEqual(allowed.state, "applied");

      // A provider-native message card (no source) MUST still return request_pending (A-2 / F-15).
      const nextSelectionSequence = yield* readThreadSelectionSequence(threadId);
      yield* projections.apply({
        id: EventId.make("request:provider-message-card"),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:provider-message-card"),
          nodeId: NodeId.make("node:switch:provider-message-card"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const blockedByProviderCard = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "deny:provider-message-card",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: nextSelectionSequence,
          generation: 0,
          target: astraHigh,
        }),
      );
      yield* worker.drain();
      assert.include(blockedByProviderCard, { state: "rejected", reason: "request_pending" });

      // Resolving the provider card and adding a live card MUST still return request_pending.
      yield* projections.apply({
        id: EventId.make("request:provider-message-card:resolved"),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:provider-message-card"),
          nodeId: NodeId.make("node:switch:provider-message-card"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "resolved",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("request:live-card"),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:live-card"),
          nodeId: NodeId.make("node:switch:live-card"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "session:live" as never },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const blockedByLive = yield* orchestrator.applySwitch(
        yield* decodeApply({
          requestId: "deny:live-card",
          threadId,
          expected: neonMedium,
          expectedSelectionSequence: nextSelectionSequence,
          generation: 0,
          target: astraHigh,
        }),
      );
      yield* worker.drain();
      assert.include(blockedByLive, { state: "rejected", reason: "request_pending" });
    }).pipe(Effect.provide(makeFullSwitchLayer())),
);
