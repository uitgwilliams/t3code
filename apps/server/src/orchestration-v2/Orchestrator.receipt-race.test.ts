import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SwitchWriterId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as SwitchFence from "./SwitchFence.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
// Holds model-selection planning until both racing commands have read no receipt.
let capabilityGate: Effect.Effect<void> | undefined;
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () =>
    (capabilityGate ?? Effect.void).pipe(Effect.as(CodexProviderCapabilitiesV2)),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  SwitchFence.layer.pipe(Layer.provide(ProjectionStore.layer), Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "receipt-race" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it.effect("a command id reused concurrently for two threads succeeds for only one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadIds = [ThreadId.make("thread:race-a"), ThreadId.make("thread:race-b")];
    for (const threadId of threadIds) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:receipt-race"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }

    const arrived = yield* Ref.make(0);
    const bothArrived = yield* Deferred.make<void>();
    capabilityGate = Effect.gen(function* () {
      if ((yield* Ref.updateAndGet(arrived, (count) => count + 1)) === 2) {
        yield* Deferred.succeed(bothArrived, undefined);
      }
      yield* Deferred.await(bothArrived);
    });
    const setModel = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:shared"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
    const exits = yield* Effect.forEach(threadIds, (threadId) => Effect.exit(setModel(threadId)), {
      concurrency: "unbounded",
    }).pipe(Effect.ensuring(Effect.sync(() => (capabilityGate = undefined))));

    const winner = exits.findIndex(Exit.isSuccess);
    const loser = exits.findIndex(Exit.isFailure);
    assert.isAtLeast(winner, 0);
    assert.isAtLeast(loser, 0);
    const winnerExit = exits[winner]!;
    const loserExit = exits[loser]!;
    assert.isTrue(Exit.isSuccess(winnerExit) && Exit.isFailure(loserExit));
    if (Exit.isFailure(loserExit)) {
      const error = Cause.findErrorOption(loserExit.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
        if (error.value._tag === "OrchestratorCommandIdConflictError") {
          assert.equal(error.value.receiptThreadId, threadIds[winner]);
          assert.equal(error.value.commandThreadId, threadIds[loser]);
        }
      }
    }

    const models = yield* Effect.forEach(threadIds, (threadId) =>
      projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.modelSelection.model)),
    );
    assert.equal(models[winner], "gpt-6");
    assert.equal(models[loser], "gpt-5.1-codex");

    const noOpArrived = yield* Ref.make(0);
    const bothNoOpsArrived = yield* Deferred.make<void>();
    const getThreadRecords = projections.getThreadRecords;
    using _records = vi.spyOn(projections, "getThreadRecords").mockImplementation((...args) =>
      Effect.gen(function* () {
        if ((yield* Ref.updateAndGet(noOpArrived, (count) => count + 1)) === 2) {
          yield* Deferred.succeed(bothNoOpsArrived, undefined);
        }
        yield* Deferred.await(bothNoOpsArrived);
        return yield* getThreadRecords(...args);
      }),
    );
    const closeShare = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("command:shared-noop"),
        threadId,
      });
    const noOpExits = yield* Effect.forEach(
      threadIds,
      (threadId) => Effect.exit(closeShare(threadId)),
      {
        concurrency: "unbounded",
      },
    );
    const noOpWinner = noOpExits.findIndex(Exit.isSuccess);
    const noOpLoser = noOpExits.findIndex(Exit.isFailure);
    assert.isAtLeast(noOpWinner, 0);
    assert.isAtLeast(noOpLoser, 0);
    const noOpFailure = noOpExits[noOpLoser]!;
    if (Exit.isFailure(noOpFailure)) {
      const error = Cause.findErrorOption(noOpFailure.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
      }
    }
    const noOpReplay = yield* closeShare(threadIds[noOpWinner]!);
    const noOpSuccess = noOpExits[noOpWinner]!;
    if (Exit.isSuccess(noOpSuccess)) {
      assert.equal(noOpReplay.sequence, noOpSuccess.value.sequence);
      assert.deepEqual(noOpReplay.storedEvents, []);
    }

    // The winner's own thread still replays its receipt.
    const replay = yield* setModel(threadIds[winner]!);
    if (Exit.isSuccess(winnerExit)) {
      assert.equal(replay.sequence, winnerExit.value.sequence);
      assert.isAbove(replay.storedEvents.length, 0);
      assert.deepEqual(
        replay.storedEvents.map((stored) => stored.sequence),
        winnerExit.value.storedEvents.map((stored) => stored.sequence),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

const prepareFencedSwitch = Effect.fn("receipt-race.test.prepareFencedSwitch")(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fence = yield* SwitchFence.SwitchFence;
  const threadId = ThreadId.make("thread:fenced-receipt-race");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:fenced-receipt-race"),
    threadId,
    projectId: ProjectId.make("project:receipt-race"),
    title: "Fenced receipt race",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const request = {
    requestId: "blocked",
    threadId,
    expected: modelSelection,
    generation: 0,
    target: { ...modelSelection, model: "target-a" },
  };
  return { orchestrator, projections, fence, threadId, request };
});

const acknowledgeGeneration = Effect.fn("receipt-race.test.acknowledgeGeneration")(function* () {
  const fence = yield* SwitchFence.SwitchFence;
  for (const writerId of SwitchWriterId.literals)
    yield* fence.recordAck({ writerId, generation: 0 });
});

it.effect("I10: replay preserves both rejection and acceptance without a second event", () =>
  Effect.gen(function* () {
    const { orchestrator, threadId, request } = yield* prepareFencedSwitch();
    const before = yield* orchestrator.getThreadEventSequence(threadId);
    const blocked = yield* orchestrator.applySwitch(request);
    assert.include(blocked, { state: "rejected", reason: "writer_ack_missing" });
    yield* acknowledgeGeneration();
    assert.deepEqual(yield* orchestrator.applySwitch(request), blocked);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), before);

    const allowed = { ...request, requestId: "allowed" };
    const applied = yield* orchestrator.applySwitch(allowed);
    assert.propertyVal(applied, "state", "applied");
    assert.deepEqual(yield* orchestrator.applySwitch(allowed), applied);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), before + 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("I11: a different payload with the same id conflicts even on the same thread", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, fence, threadId, request } = yield* prepareFencedSwitch();
    yield* acknowledgeGeneration();
    const applied = yield* orchestrator.applySwitch(request);
    assert.propertyVal(applied, "state", "applied");
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const conflict = yield* orchestrator
      .applySwitch({
        ...request,
        target: { ...modelSelection, model: "different-payload" },
      })
      .pipe(Effect.flip);
    assert.include(conflict, { _tag: "SwitchRequestConflictError", requestId: request.requestId });
    assert.deepEqual(yield* fence.lookup(request), applied);
    assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, request.target);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("I12: exactly one concurrent apply can switch away from a source", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, request } = yield* prepareFencedSwitch();
    yield* acknowledgeGeneration();
    const before = yield* orchestrator.getThreadEventSequence(threadId);
    const contenders = [
      { ...request, requestId: "contender-a" },
      { ...request, requestId: "contender-b", target: { ...modelSelection, model: "target-b" } },
    ];
    const receipts = yield* Effect.forEach(contenders, orchestrator.applySwitch, {
      concurrency: "unbounded",
    });
    assert.lengthOf(
      receipts.filter((receipt) => receipt.state === "applied"),
      1,
    );
    assert.lengthOf(
      receipts.filter((receipt) => receipt.state === "rejected"),
      1,
    );
    const winner = receipts.find((receipt) => receipt.state === "applied")!;
    const loser = receipts.find((receipt) => receipt.state === "rejected")!;
    assert.equal(loser.reason, "source_mismatch");
    assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, winner.selection);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), before + 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "mode limit",
  "missing provider",
  "existing command id",
  "options-only target",
] as const)("persists a rejection after a pre-commit $0 failure", (scenario) =>
  Effect.gen(function* () {
    const { orchestrator, projections, fence, threadId, request } = yield* prepareFencedSwitch();
    yield* acknowledgeGeneration();
    if (scenario === "existing command id") {
      yield* orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make(`switch:${request.requestId}`),
        threadId,
        interactionMode: "plan",
      });
    }
    const input =
      scenario === "missing provider"
        ? {
            ...request,
            target: { ...request.target, instanceId: ProviderInstanceId.make("unavailable") },
          }
        : scenario === "options-only target"
          ? {
              ...request,
              target: { ...request.expected, options: [{ id: "effort", value: "high" }] },
            }
          : request;
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const attempted = orchestrator.applySwitch(input);
    const receipt = yield* scenario === "mode limit"
      ? attempted.pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
        )
      : attempted;
    assert.include(receipt, {
      state: "rejected",
      reason:
        scenario === "missing provider" || scenario === "options-only target"
          ? "target_unavailable"
          : "internal",
    });
    if (scenario === "options-only target") {
      assert.propertyVal(receipt, "detail", "target equals expected selection");
    }
    assert.deepEqual(yield* fence.lookup(request), receipt);
    assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, request.expected);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
  }).pipe(Effect.provide(layerTest)),
);
