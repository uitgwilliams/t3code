import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ThreadId,
  AuthSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Seed attachment bytes for intake.
import * as NodeFS from "node:fs";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { SwitchWriterId } from "@t3tools/contracts/switchFence";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DeskFence from "../desk/DeskFence.ts";
import * as DeskDispatchPolicy from "../desk/DeskDispatchPolicy.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerConfig from "../config.ts";
import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ThreadSendAttempts from "../persistence/ThreadSendAttempts.ts";
import * as SwitchFence from "./SwitchFence.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
// Holds model-selection planning until both racing commands have read no receipt.
let capabilityGate: Effect.Effect<void> | undefined;
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => (capabilityGate ?? Effect.void).pipe(Effect.as(CodexProviderCapabilities)),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(layerDatabase),
);
const layerTest = Layer.mergeAll(
  layerDatabase,
  OrchestrationCommandReceipts.layer.pipe(Layer.provide(layerDatabase)),
  SwitchFence.layer.pipe(Layer.provide(layerProjectionStore), Layer.provide(layerDatabase)),
  layerProjectionStore,
  ProviderReplayHarness.layerWithRegistry(
    { name: "receipt-race" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it("covers every dispatch command in the armed policy", () => {
  assert.sameMembers(
    Object.keys(DeskDispatchPolicy.deskDispatchCommandPolicy),
    OrchestrationV2Command.members.map((member) => member.fields.type.literal),
  );
});

it.effect("checks the armed Desk fence in dispatch receipts, including replay", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
    const fence = yield* DeskFence.DeskFence;
    const projectId = ProjectId.make("desk");
    const root = ThreadId.make("desk-root");
    const next = ThreadId.make("desk-next");
    for (const threadId of [root, next]) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId,
        title: "Desk",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
    }
    yield* sql`
      UPDATE g3_desk_generation_fence SET environment_id = 'desk-env', project_id = ${projectId},
        active_thread_id = ${root}, desk_generation = 1, last_idempotency_key = 'bootstrap'
      WHERE id = 1
    `;
    const command = {
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId: root,
      shownDeskGeneration: 1,
    } as const;
    const guard = yield* DeskDispatchPolicy.admit(fence, command, true);
    assert.isDefined(guard);
    for (const refused of [
      DeskDispatchPolicy.admit(fence, command, false),
      DeskDispatchPolicy.admit(fence, { ...command, reason: "private" }, true),
      DeskDispatchPolicy.admit(fence, { ...command, shownDeskGeneration: undefined }, true),
      DeskDispatchPolicy.admit(fence, { ...command, deskIntakeUnexpectedFields: true }, true),
      DeskDispatchPolicy.admit(
        fence,
        { ...command, commandId: CommandId.make("switch:reserved") },
        true,
      ),
    ]) {
      assert.propertyVal(yield* Effect.flip(refused), "code", "desk_intake_refused");
    }
    const check = guard!.check;
    const admitted = yield* Deferred.make<void>();
    const cancelledId = CommandId.make("cancel-before-commit");
    const cancelled = yield* orchestrator.dispatch({ ...command, commandId: cancelledId }).pipe(
      Effect.provideService(DeskFence.DeskDispatchCommitGuard, {
        commandId: cancelledId,
        check: Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Effect.never)),
      }),
      Effect.forkChild,
    );
    yield* Deferred.await(admitted);
    yield* Fiber.interrupt(cancelled);
    assert.deepEqual(yield* receipts.getByCommandId({ commandId: cancelledId }), Option.none());
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const completed = yield* Ref.make(false);
    const originalStop = tracker.stopWorkspaceRetries;
    using _stop = vi
      .spyOn(tracker, "stopWorkspaceRetries")
      .mockImplementation((id) =>
        id !== root
          ? originalStop(id)
          : Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Ref.set(completed, true)),
            ),
      );
    const stopId = CommandId.make("interrupt-after-commit");
    const stopFiber = yield* orchestrator
      .dispatch({ ...command, commandId: stopId })
      .pipe(
        Effect.provideService(DeskFence.DeskDispatchCommitGuard, { commandId: stopId, check }),
        Effect.forkChild,
      );
    yield* Deferred.await(entered);
    yield* Effect.sync(() => stopFiber.interruptUnsafe());
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.await(stopFiber);
    assert.isTrue(yield* Ref.get(completed));
    _stop.mockRestore();
    const insert = receipts.insertIfAbsent;
    using _conflict = vi.spyOn(receipts, "insertIfAbsent").mockImplementation((receipt) =>
      !receipt.commandId.startsWith("conflict-stop:")
        ? insert(receipt)
        : insert({
            ...receipt,
            ...(receipt.commandId.endsWith("type") ? { commandType: "thread.archive" } : {}),
            ...(receipt.commandId.endsWith("thread") ? { aggregateId: next } : {}),
            ...(receipt.commandId.endsWith("status") ? { status: "rejected" as const } : {}),
          }).pipe(Effect.as(false)),
    );
    for (const kind of ["type", "thread", "status"]) {
      const conflictId = CommandId.make(`conflict-stop:${kind}`);
      const conflict = yield* orchestrator.dispatch({ ...command, commandId: conflictId }).pipe(
        Effect.provideService(DeskFence.DeskDispatchCommitGuard, {
          commandId: conflictId,
          check,
        }),
        Effect.flip,
      );
      assert.propertyVal(conflict, "code", "desk_intake_refused");
    }
    const dispatch = orchestrator.dispatch(command).pipe(
      Effect.provideService(DeskFence.DeskDispatchCommitGuard, {
        commandId: command.commandId,
        check,
      }),
    );
    yield* dispatch;
    assert.isTrue((yield* dispatch).replayed);
    for (const name of ["first", "queued"]) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`event-stop:message:${name}`),
        threadId: root,
        messageId: MessageId.make(`event-stop:message:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const stopWith = (commandId: CommandId, binding = check) =>
      orchestrator
        .dispatch({ ...command, commandId })
        .pipe(
          Effect.provideService(DeskFence.DeskDispatchCommitGuard, { commandId, check: binding }),
        );
    const cleanup = vi.fn(originalStop);
    using _eventStop = vi.spyOn(tracker, "stopWorkspaceRetries").mockImplementation(cleanup);
    const commit = sink.commitCommand;
    using _commit = vi.spyOn(sink, "commitCommand").mockImplementation((input) => {
      if (!input.commandId.startsWith("event-conflict:")) return commit(input);
      assert.isNotEmpty(input.events);
      const kind = input.commandId.split(":").at(-1);
      return receipts
        .upsert({
          commandId: input.commandId,
          aggregateKind: "thread",
          aggregateId: kind === "thread" ? next : root,
          commandType: kind === "type" ? "thread.archive" : input.commandType,
          status: kind === "status" ? "rejected" : "accepted",
          error: kind === "status" ? "synthetic receipt detail" : null,
          acceptedAt: DateTime.formatIso(input.acceptedAt),
          resultSequence: 1,
        })
        .pipe(Effect.orDie, Effect.andThen(commit(input)));
    });
    const preStopSequence = yield* orchestrator.getThreadEventSequence(root);
    for (const kind of ["type", "thread", "status", "match"]) {
      const commandId = CommandId.make(`event-conflict:${kind}`);
      if (kind === "match") assert.isTrue((yield* stopWith(commandId)).replayed);
      else {
        const refusal = yield* Effect.flip(stopWith(commandId));
        assert.propertyVal(refusal, "code", "desk_intake_refused");
        assert.notInclude(refusal.message, "synthetic receipt detail");
      }
      assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      assert.equal(yield* orchestrator.getThreadEventSequence(root), preStopSequence);
      assert.equal(cleanup.mock.calls.length, 0);
    }
    _commit.mockRestore();

    const beforeCommit = yield* Deferred.make<void>();
    const commitRelease = yield* Deferred.make<void>();
    const checkCount = yield* Ref.make(0);
    const cancelledEventId = CommandId.make("cancel-event-before-commit");
    const beforeFiber = yield* stopWith(
      cancelledEventId,
      check.pipe(
        Effect.andThen(Ref.updateAndGet(checkCount, (count) => count + 1)),
        Effect.flatMap((count) =>
          count === 1
            ? Effect.void
            : Deferred.succeed(beforeCommit, undefined).pipe(
                Effect.andThen(Deferred.await(commitRelease)),
              ),
        ),
      ),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(beforeCommit);
    yield* Effect.sync(() => beforeFiber.interruptUnsafe());
    yield* Deferred.succeed(commitRelease, undefined);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(beforeFiber)));
    assert.deepEqual(
      yield* receipts.getByCommandId({ commandId: cancelledEventId }),
      Option.none(),
    );
    assert.deepEqual(yield* outbox.listByCommandId(cancelledEventId), []);
    assert.equal(yield* orchestrator.getThreadEventSequence(root), preStopSequence);
    assert.equal(cleanup.mock.calls.length, 0);

    const publishing = yield* Deferred.make<void>();
    const publishRelease = yield* Deferred.make<void>();
    const signal = outbox.signalCancellations;
    using _publish = vi
      .spyOn(outbox, "signalCancellations")
      .mockImplementation((ids) =>
        Deferred.succeed(publishing, undefined).pipe(
          Effect.andThen(Deferred.await(publishRelease)),
          Effect.andThen(signal(ids)),
        ),
      );
    const committedId = CommandId.make("cancel-event-after-commit");
    const afterFiber = yield* stopWith(committedId).pipe(Effect.forkChild);
    yield* Deferred.await(publishing);
    assert.isTrue(Option.isSome(yield* receipts.getByCommandId({ commandId: committedId })));
    assert.isAbove(yield* orchestrator.getThreadEventSequence(root), preStopSequence);
    assert.equal(cleanup.mock.calls.length, 0);
    yield* Effect.sync(() => afterFiber.interruptUnsafe());
    yield* Deferred.succeed(publishRelease, undefined);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(afterFiber)));
    assert.equal(cleanup.mock.calls.length, 1);
    assert.isTrue((yield* stopWith(committedId)).replayed);
    assert.equal(cleanup.mock.calls.length, 1);
    _publish.mockRestore();
    _eventStop.mockRestore();
    const rotate = sql`
      UPDATE g3_desk_generation_fence SET active_thread_id = ${next}, desk_generation = 2,
        previous_thread_id = ${root}, previous_generation = 1, rotated_at = 'now',
        last_idempotency_key = 'rotation'
      WHERE id = 1
    `;
    const before = yield* orchestrator.getThreadEventSequence(root);
    const checks = yield* Ref.make(0);
    const racingId = CommandId.make("stale-at-commit");
    const stale = yield* orchestrator.dispatch({ ...command, commandId: racingId }).pipe(
      Effect.provideService(DeskFence.DeskDispatchCommitGuard, {
        commandId: racingId,
        check: Ref.updateAndGet(checks, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 1 ? check : rotate.pipe(Effect.orDie, Effect.andThen(check)),
          ),
        ),
      }),
      Effect.flip,
    );
    assert.propertyVal(stale, "code", "desk_intake_refused");
    assert.strictEqual(yield* Ref.get(checks), 2);
    assert.deepEqual(yield* receipts.getByCommandId({ commandId: racingId }), Option.none());
    assert.strictEqual(yield* orchestrator.getThreadEventSequence(root), before);
    yield* rotate;
    assert.propertyVal(yield* Effect.flip(dispatch), "code", "desk_intake_refused");
    const commandId = CommandId.make("stale-stop");
    const error = yield* orchestrator
      .dispatch({ ...command, commandId })
      .pipe(
        Effect.provideService(DeskFence.DeskDispatchCommitGuard, { commandId, check }),
        Effect.flip,
      );
    assert.propertyVal(error, "code", "desk_intake_refused");
    assert.deepEqual(yield* receipts.getByCommandId({ commandId }), Option.none());
  }).pipe(
    Effect.provide(
      DeskFence.layer(EnvironmentId.make("desk-env")).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { T3CODE_DESK_INTAKE: "1", T3CODE_DESK_INTAKE_PROJECT_ID: "desk" },
            }),
          ),
        ),
        Layer.provideMerge(layerTest),
      ),
    ),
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

it.effect.each(["thread.archive", "prepared-run.retry"] as const)(
  "rejects a reserved client command ID for $0 and allows the fenced switch to apply",
  (type) =>
    Effect.gen(function* () {
      const { orchestrator, threadId, request } = yield* prepareFencedSwitch();
      yield* acknowledgeGeneration();
      const commandId = CommandId.make(`switch:${request.requestId}`);
      const command =
        type === "prepared-run.retry"
          ? { type, commandId, threadId, runId: RunId.make("run") }
          : { type, commandId, threadId };
      const dispatch = vi.fn(() => Effect.die("Reserved IDs must stop at client intake"));
      const retryPreparation = vi.fn(() => Effect.die("Reserved IDs must stop at client intake"));
      const failure = yield* ThreadMessageIntake.dispatchCommand(command, {
        managesProviders: true,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({ dispatch }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({ retryPreparation }),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-switch-intake-" }).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
            Layer.mock(ServerSettings.ServerSettingsService)({}),
            Layer.mock(DocumentText.DocumentText)({}),
          ),
        ),
        Effect.exit,
      );
      assert.deepEqual(dispatch.mock.calls, []);
      assert.deepEqual(retryPreparation.mock.calls, []);
      if (!Exit.isFailure(failure)) assert.fail("Expected the reserved ID to be refused");
      const error = Cause.findErrorOption(failure.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.include(error.value, { _tag: "OrchestratorCommandRejectedError", commandId });
      }
      assert.include(yield* orchestrator.applySwitch(request), { state: "applied" });
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread_not_found", "thread_archived"] as const)(
  "a fully acknowledged switch rejects with %s",
  (reason) =>
    Effect.gen(function* () {
      const { orchestrator, fence, threadId, request } = yield* prepareFencedSwitch();
      yield* acknowledgeGeneration();
      assert.propertyVal(yield* fence.read(), "admitted", true);
      if (reason === "thread_archived") {
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive:fenced-receipt-race"),
          threadId,
        });
      }
      const input =
        reason === "thread_not_found"
          ? { ...request, threadId: ThreadId.make("missing") }
          : request;
      const receipt = yield* orchestrator.applySwitch(input);
      assert.include(receipt, { state: "rejected", reason, threadId: input.threadId });
      assert.deepEqual(yield* fence.lookup(input), receipt);
    }).pipe(Effect.provide(layerTest)),
);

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
  "legacy command id",
  "options-only target",
] as const)("persists a rejection after a pre-commit $0 failure", (scenario) =>
  Effect.gen(function* () {
    const { orchestrator, projections, fence, threadId, request } = yield* prepareFencedSwitch();
    yield* acknowledgeGeneration();
    if (scenario === "legacy command id") {
      const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
      yield* receipts.upsert({
        commandId: CommandId.make(`switch:${request.requestId}`),
        aggregateKind: "thread",
        aggregateId: threadId,
        commandType: "thread.interaction-mode.set",
        acceptedAt: DateTime.formatIso(yield* DateTime.now),
        resultSequence: yield* orchestrator.getThreadEventSequence(threadId),
        status: "accepted",
        error: null,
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

const provenanceInstanceId = ProviderInstanceId.make("codex");
const provenanceModelSelection = { instanceId: provenanceInstanceId, model: "gpt-5.1-codex" };
const provenanceAdapter = {
  instanceId: provenanceInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: (input) =>
    Effect.succeed({
      instanceId: provenanceInstanceId,
      driver: ProviderDriverKind.make("codex"),
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: provenanceInstanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd,
        model: provenanceModelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: provenanceNow,
        updatedAt: provenanceNow,
        lastError: null,
      },
      events: Stream.never,
    } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
} as ProviderAdapter.ProviderAdapter["Service"];
const provenanceLayerDatabase = SqlitePersistence.layerMemory;
const provenanceLayerTest = Layer.mergeAll(
  provenanceLayerDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(provenanceLayerDatabase),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "secret-request-record" },
    ProviderAdapterRegistry.layerFromAdapters([provenanceAdapter]),
    { databaseLayer: provenanceLayerDatabase, runEffectWorker: false },
  ),
);

const provenanceProjectId = ProjectId.make("project:provenance-test");
const provenanceNow = DateTime.makeUnsafe("2026-11-11T20:00:00.000Z");
const provenanceSeedRunningTurn = Effect.fn("provenanceSeedRunningTurn")(function* (scope: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const seededThreadId = ThreadId.make(`thread:${scope}`);
  const seededSessionId = ProviderSessionId.make(`session:${scope}`);
  const seededProviderThreadId = ProviderThreadId.make(`provider-thread:${scope}`);
  const seededRunId = RunId.make(`run:${scope}`);
  const seededAttemptId = RunAttemptId.make(`attempt:${scope}:1`);
  const seededRoot = NodeId.make(`node:${scope}:original`);
  const seededTurnId = ProviderTurnId.make(`provider-turn:${scope}:original`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${scope}`),
    threadId: seededThreadId,
    projectId: provenanceProjectId,
    title: scope,
    modelSelection: provenanceModelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  {
    yield* providerSessions.open({
      threadId: seededThreadId,
      providerSessionId: seededSessionId,
      modelSelection: provenanceModelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  yield* projections.apply({
    id: EventId.make(`${scope}:session`),
    type: "provider-session.attached",
    threadId: seededThreadId,
    occurredAt: provenanceNow,
    payload: {
      id: seededSessionId,
      driver: provenanceAdapter.driver,
      providerInstanceId: provenanceInstanceId,
      status: "ready",
      cwd: "/repo",
      model: provenanceModelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: provenanceNow,
      updatedAt: provenanceNow,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:provider-thread`),
    type: "provider-thread.updated",
    threadId: seededThreadId,
    occurredAt: provenanceNow,
    payload: {
      id: seededProviderThreadId,
      driver: provenanceAdapter.driver,
      providerInstanceId: provenanceInstanceId,
      providerSessionId: seededSessionId,
      appThreadId: seededThreadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver: provenanceAdapter.driver,
        nativeId: `native:${scope}`,
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: provenanceNow,
      updatedAt: provenanceNow,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:run`),
    type: "run.created",
    threadId: seededThreadId,
    occurredAt: provenanceNow,
    payload: {
      id: seededRunId,
      threadId: seededThreadId,
      ordinal: 1,
      providerInstanceId: provenanceInstanceId,
      modelSelection: provenanceModelSelection,
      providerThreadId: seededProviderThreadId,
      userMessageId: MessageId.make(`message:${scope}`),
      rootNodeId: seededRoot,
      activeAttemptId: seededAttemptId,
      status: "running",
      requestedAt: provenanceNow,
      startedAt: provenanceNow,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:node`),
    type: "node.updated",
    threadId: seededThreadId,
    occurredAt: provenanceNow,
    payload: {
      id: seededRoot,
      threadId: seededThreadId,
      runId: seededRunId,
      parentNodeId: null,
      rootNodeId: seededRoot,
      kind: "root_turn",
      status: "running",
      countsForRun: true,
      providerThreadId: seededProviderThreadId,
      providerTurnId: seededTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: provenanceNow,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:attempt-1`),
    type: "run-attempt.created",
    threadId: seededThreadId,
    occurredAt: provenanceNow,
    payload: {
      id: seededAttemptId,
      runId: seededRunId,
      attemptOrdinal: 1,
      rootNodeId: seededRoot,
      providerInstanceId: provenanceInstanceId,
      providerThreadId: seededProviderThreadId,
      providerTurnId: seededTurnId,
      reason: "initial",
      status: "running",
      startedAt: provenanceNow,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:turn`),
    type: "provider-turn.updated",
    threadId: seededThreadId,
    occurredAt: provenanceNow,
    payload: {
      id: seededTurnId,
      providerThreadId: seededProviderThreadId,
      nodeId: seededRoot,
      runAttemptId: seededAttemptId,
      nativeTurnRef: {
        driver: provenanceAdapter.driver,
        nativeId: `turn:${scope}`,
        strength: "strong",
      },
      ordinal: 1,
      status: "running",
      startedAt: provenanceNow,
      completedAt: null,
    },
  });

  return { threadId: seededThreadId, runId: seededRunId };
});

it.effect("preserves verified evidence when a queued message becomes a steer", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { threadId, runId } = yield* provenanceSeedRunningTurn("provenance-promote");
    const messageId = MessageId.make("message:verified-promote");
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue:verified-promote"),
        recordSendReceipt: true,
        threadId,
        messageId,
        text: "Please change direction",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.provideService(Orchestrator.AuthenticatedInput, {
          status: "verified",
          environmentId: EnvironmentId.make("env:provenance"),
          sessionId: AuthSessionId.make("session:provenance"),
          ownerLineage: "a".repeat(64),
          authKind: "ownerUi",
          transportClass: "direct_local",
        }),
      );
    const before = yield* orchestrator.getThreadProjection(threadId);
    const queued = before.runs.find((run) => run.userMessageId === messageId)!;
    const evidence = before.messages.find(
      (message) => message.id === messageId,
    )?.authenticatedEvidence;
    assert.equal(evidence?.status, "verified");
    yield* orchestrator.dispatch({
      type: "queued-message.promote-to-steer",
      commandId: CommandId.make("promote:verified"),
      threadId,
      queuedRunId: queued.id,
      targetRunId: runId,
    });
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(after.runs.find((run) => run.id === queued.id)?.status, "cancelled");
    const promoted = after.messages.find((message) => message.id === messageId);
    assert.equal(promoted?.runId, runId);
    assert.deepEqual(promoted?.authenticatedEvidence, evidence);
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const claim = yield* outbox.claimNext({ workerId: "steer-test" });
    if (claim._tag === "None") return yield* Effect.die("No steer effect to claim");
    assert.equal(claim.value.request.type, "provider-turn.steer");
    const attempts = sql`
      SELECT effect_id, state, failure_reason, run_attempt_id
      FROM g3_thread_send_attempts WHERE message_id = ${messageId} ORDER BY started_at, rowid
    `;
    assert.deepEqual(yield* attempts, [
      {
        effect_id: claim.value.id,
        state: "pending",
        failure_reason: null,
        run_attempt_id: before.runs.find((run) => run.id === runId)?.activeAttemptId,
      },
    ]);
    yield* outbox.updateSendAttempt(claim.value, "steer-declined");
    yield* outbox.succeed({ effectId: claim.value.id, workerId: "steer-test" });
    assert.include((yield* attempts)[0], { state: "failed", failure_reason: "steer-declined" });
  }).pipe(Effect.provide(provenanceLayerTest)),
);

it.effect.each(["queue_after_active", "restart_active"] as const)(
  "binds the attempt for %s to the run carrying the receipted message",
  (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { threadId, runId } = yield* provenanceSeedRunningTurn(mode);
      const messageId = MessageId.make(`message:${mode}`);
      const attempts = sql`SELECT run_attempt_id FROM g3_thread_send_attempts WHERE message_id = ${messageId}`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${mode}`),
        threadId,
        messageId,
        text: "Next task",
        attachments: [],
        dispatchMode:
          mode === "restart_active" ? { type: mode, targetRunId: runId } : { type: mode },
        createdBy: "user",
        creationSource: "mcp",
        recordSendReceipt: true,
      });
      if (mode === "queue_after_active") {
        const premature = yield* outbox.claimNext({ workerId: mode });
        assert.equal(premature._tag, "None");
        assert.deepEqual(yield* attempts, []);
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const active = runs.find((run) => run.id === runId)!;
        const now = DateTime.add(provenanceNow, { seconds: 1 });
        yield* projections.apply({
          id: EventId.make("queue-attempt:preceding-run-completed"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...active, status: "completed", completedAt: now },
        });
        const stopped = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          stopped.runs.map(({ status }) => status),
          ["completed", "queued"],
        );
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("queue-attempt:start"),
          threadId,
        });
      }
      const claimed = yield* outbox.claimNext({ workerId: mode });
      if (claimed._tag === "None") return yield* Effect.die("No delivery effect to claim");
      assert.equal(
        claimed.value.request.type,
        mode === "restart_active" ? "provider-turn.restart" : "provider-turn.start",
      );
      const { request } = claimed.value;
      if (request.type !== "provider-turn.start" && request.type !== "provider-turn.restart") {
        return yield* Effect.die("Not a start or restart claim");
      }
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const run = runs.find((run) => run.id === request.runId);
      assert.equal(run?.userMessageId, messageId);
      assert.deepEqual(yield* attempts, [{ run_attempt_id: run?.activeAttemptId }]);
    }).pipe(Effect.provide(provenanceLayerTest)),
);

it.effect.each(["verified", "unverified"] as const)(
  "records $0 launch initial-message evidence with attachment intake",
  (status) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make(`thread:launch-${status}`);
      const messageId = MessageId.make(`message:launch-${status}`);
      const attachment = {
        type: "image" as const,
        id: ChatAttachmentId.make(createAttachmentId(threadId)!),
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      assert.isNotNull(path);
      NodeFS.writeFileSync(path!, new Uint8Array([1, 2, 3]));
      const launch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          orchestrator
            .dispatch({
              type: "thread.create",
              commandId: input.commandId,
              threadId,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
              initialMessage: { messageId, ...input.initialMessage! },
            })
            .pipe(
              Effect.orDie,
              Effect.map(() => ({ threadId, projection: {} }) as never),
            ),
      });
      const context =
        status === "verified"
          ? {
              status: "verified" as const,
              environmentId: EnvironmentId.make("env:launch"),
              sessionId: AuthSessionId.make("session:launch"),
              ownerLineage: "a".repeat(64),
              authKind: "ownerUi" as const,
              transportClass: "direct_local" as const,
            }
          : {
              status: "unverified" as const,
              reason: "session-inactive" as const,
              transportClass: "direct_local" as const,
            };
      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make(`launch:${status}`),
        threadId,
        projectId: ProjectId.make("project:launch"),
        title: "Launch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "web",
        initialMessage: { messageId, text: "Inspect", attachments: [attachment] },
      }).pipe(
        Effect.provide(launch),
        Effect.provideService(Orchestrator.AuthenticatedInput, context),
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const message = projection.messages.find((candidate) => candidate.id === messageId);
      assert.equal(message?.text, "Inspect");
      if (status === "verified") {
        assert.equal(message?.authenticatedEvidence?.status, "verified");
        if (message?.authenticatedEvidence?.status === "verified")
          assert.deepEqual(message.authenticatedEvidence.attachmentSha256, [
            "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
          ]);
      } else
        assert.deepInclude(message?.authenticatedEvidence, {
          status: "unverified",
          reason: "session-inactive",
        });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-evidence-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
          Layer.mock(DocumentText.DocumentText)({}),
          layerTest,
        ),
      ),
    ),
);

it.effect(
  "send receipts roll back with the message, deduplicate retries and disappear on thread deletion",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:send-receipt");
      const messageId = MessageId.make("message:send-receipt");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:create-for-send-receipt"),
        threadId,
        projectId: ProjectId.make("project:receipt-race"),
        title: "Receipt target",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const send = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:send-with-receipt"),
        threadId,
        messageId,
        text: "yes",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
        recordSendReceipt: true,
      });
      const receipts = sql`SELECT * FROM g3_thread_send_receipts WHERE thread_id = ${threadId}`;
      const sequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* sql`
      CREATE TRIGGER abort_send_receipt AFTER INSERT ON g3_thread_send_receipts
      BEGIN SELECT RAISE(ABORT, 'send receipt commit failed'); END
    `;
      yield* send.pipe(Effect.flip);
      assert.deepEqual(yield* receipts, []);
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).messages, []);
      yield* sql`DROP TRIGGER abort_send_receipt`;

      const committed = yield* send;
      const messageEvent = committed.storedEvents.find(
        ({ event }) => event.type === "message.updated",
      );
      assert.isDefined(messageEvent);
      assert.isTrue((yield* send).replayed);
      const rows = yield* receipts;
      assert.lengthOf(rows, 1);
      assert.include(rows[0], { message_id: messageId, event_sequence: messageEvent!.sequence });
      assert.notInclude(JSON.stringify(rows), '"yes"');
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const attempts = sql<{
        readonly effect_id: string;
        readonly message_id: string;
        readonly claim: number;
        readonly settled_at: string | null;
        readonly ordinal: number;
        readonly state: string;
      }>`SELECT * FROM g3_thread_send_attempts WHERE thread_id = ${threadId} ORDER BY rowid`;
      const claim = yield* outbox.claimNext({ workerId: "receipt-test" });
      assert.isTrue(claim._tag === "Some");
      if (claim._tag === "None") return yield* Effect.die("No start effect to claim");
      const effect = claim.value;
      assert.include((yield* attempts)[0], {
        message_id: messageId,
        effect_id: effect.id,
        claim: effect.attemptCount,
        ordinal: 1,
        settled_at: null,
      });
      yield* ThreadSendAttempts.begin(sql, effect);
      assert.lengthOf(yield* attempts, 1);
      yield* outbox.reconcileAfterProcessLoss;
      assert.include((yield* attempts)[0], { state: "unknown" });

      const enqueue = (id: string) =>
        outbox.enqueue([
          {
            id,
            commandId: effect.commandId,
            threadId,
            request: effect.request,
          },
        ]);
      yield* enqueue("receipt-after-crash");
      const resumed = yield* outbox.claimNext({ workerId: "receipt-test" });
      if (resumed._tag === "None") return yield* Effect.die("No recovery effect to claim");
      assert.equal(resumed.value.id, "receipt-after-crash");
      yield* outbox.updateSendAttempt(resumed.value, "native-retry");
      yield* outbox.updateSendAttempt(resumed.value, "native-retry");
      const retried = yield* attempts;
      assert.lengthOf(retried, 3);
      assert.deepInclude(
        retried.map(({ effect_id, ordinal, state }) => ({ effect_id, ordinal, state })),
        {
          effect_id: resumed.value.id,
          ordinal: 2,
          state: "pending",
        },
      );
      yield* outbox.reconcileAfterProcessLoss;
      assert.deepEqual(
        (yield* attempts).map(({ state }) => state),
        ["unknown", "unknown", "unknown"],
      );

      yield* sql`
        CREATE TRIGGER abort_send_attempt BEFORE INSERT ON g3_thread_send_attempts
        BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END
      `;
      yield* enqueue("receipt-write-fails");
      const executed = yield* Ref.make<ReadonlyArray<string>>([]);
      const beforeSettlement = yield* Deferred.make<void>();
      const workerLayer = EffectWorker.layerWithOptions({ workerId: "receipt-test" }).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(EffectOutbox.EffectOutboxV2, {
              ...outbox,
              succeed: (claim) =>
                claim.effectId === "receipt-call-cut"
                  ? Deferred.succeed(beforeSettlement, undefined).pipe(Effect.andThen(Effect.never))
                  : outbox.succeed(claim),
            }),
            Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
              execute: (effect) => Ref.update(executed, (ids) => [...ids, effect.id]),
            }),
          ),
        ),
      );
      const runOnce = EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
        worker.runOnce(),
      ).pipe(Effect.provide(workerLayer));
      yield* runOnce;
      assert.deepEqual(yield* Ref.get(executed), ["receipt-write-fails"]);
      assert.lengthOf(yield* attempts, 3);

      yield* sql`DROP TRIGGER abort_send_attempt`;
      yield* enqueue("receipt-call-cut");
      const workerFiber = yield* Effect.forkChild(runOnce);
      yield* Deferred.await(beforeSettlement);
      assert.deepEqual(yield* Ref.get(executed), ["receipt-write-fails", "receipt-call-cut"]);
      assert.include((yield* attempts).at(-1), {
        effect_id: "receipt-call-cut",
        state: "pending",
        settled_at: null,
      });
      yield* Fiber.interrupt(workerFiber);
      yield* outbox.reconcileAfterProcessLoss;
      assert.include((yield* attempts).at(-1), { effect_id: "receipt-call-cut", state: "unknown" });

      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete-send-receipt-target"),
        threadId,
      });
      assert.deepEqual(yield* receipts, []);
      assert.deepEqual(yield* attempts, []);
    }).pipe(Effect.provide(layerTest)),
);
