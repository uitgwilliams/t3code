import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derive as deriveIds } from "@t3tools/provider-core/server/IdAllocator";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import {
  OpenCodePrivateRefusalError,
  OPENCODE_PRIVATE_COMMAND_PREFIX,
} from "../provider/OpenCodePrivateAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly wrapProjectionStore?: NonNullable<
    ProviderReplayHarness.ProviderReplayLayerOptions["wrapProjectionStore"]
  >;
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      ...(input.wrapProjectionStore === undefined
        ? {}
        : { wrapProjectionStore: input.wrapProjectionStore }),
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        ...(input.steer === undefined ? {} : { steer: input.steer }),
        ...(input.interrupt === undefined ? {} : { interrupt: input.interrupt }),
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(ThreadTitleRegenerationService.ThreadTitleRegenerationService, {
      execute: () => Effect.void,
    }),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provideMerge(Layer.merge(baseRuntime, overrides)),
  );
}

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

const examplePrivateThread = deriveIds.delegatedTaskThread({
  commandId: CommandId.make(`${OPENCODE_PRIVATE_COMMAND_PREFIX}delegate-task:example`),
});
const controlTarget = {
  providerSessionId: ProviderSessionId.make("example-session"),
  providerThreadId,
  providerTurnId: ProviderTurnId.make("example-turn"),
};
const privateRefusalEffects = [
  { type: "provider-runtime.continue", sourceRunId: runId },
  { type: "provider-turn.start", runId },
  { type: "provider-turn.steer", ...controlTarget, messageId: MessageId.make("example-message") },
  {
    type: "provider-turn.restart",
    ...controlTarget,
    interruptedAttemptId: RunAttemptId.make("example-attempt"),
    runId,
  },
  {
    type: "provider-session.detach",
    providerSessionId: controlTarget.providerSessionId,
    handoffRunId: runId,
  },
  {
    type: "provider-session.apply-model-selection",
    ...controlTarget,
    modelSelection: { instanceId: ProviderInstanceId.make("opencode"), model: "example-model" },
  },
  { type: "provider-session.apply-thread-title", title: "example confidential task" },
  {
    type: "runtime-request.respond",
    providerSessionId: controlTarget.providerSessionId,
    requestId: RuntimeRequestId.make("example-request"),
    decision: "cancel",
  },
  {
    type: "provider-thread.rollback",
    providerThreadId,
    checkpointId: rollbackCheckpointId,
    scopeId: rollbackScopeId,
  },
  {
    type: "thread-title.generate",
    kind: { type: "initial", messageId: MessageId.make("example-message") },
  },
  { type: "thread-title.generate", kind: { type: "regenerate" } },
] satisfies ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2>;

it.effect.each(privateRefusalEffects)(
  "private children fail $type once with fixed text",
  (request) => {
    const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = [];
    const reason = "private-one-turn-only";
    const runtime = makeExecutorLayer({
      decorateThreads: (threads) => ({ ...threads, recoverDelegatedTask: () => Effect.void }),
      wrapProjectionStore: (store) => ({ ...store, getRun: () => Effect.undefined }),
    });
    return Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const id = "effect:example-sensitive";
      logs.length = 0;
      yield* outbox.enqueue([
        {
          id,
          commandId: CommandId.make("example-command"),
          threadId: examplePrivateThread,
          request,
        },
      ]);
      assert.isTrue(yield* worker.runOnce());
      const stored = Option.getOrThrow(yield* outbox.get(id));
      assert.equal(stored.status, "failed");
      assert.equal(stored.attemptCount, 1);
      assert.equal(stored.lastError, reason);
      assert.isFalse(yield* worker.runOnce());
      assert.lengthOf(logs, 1);
      assert.deepInclude(logs[0]!, { message: reason, annotations: {} });
      assert.isUndefined(logs[0]!.cause);
    }).pipe(
      Effect.provide([
        EffectWorker.layerWithOptions().pipe(Layer.provideMerge(runtime)),
        Logger.layer([Logger.make((entry) => logs.push(Logger.formatStructured.log(entry)))], {
          mergeWithExisting: false,
        }),
      ]),
    );
  },
);

it.effect.each([
  { name: "private run read", target: examplePrivateThread, type: "provider-turn.start" },
  {
    name: "private parent recovery",
    target: examplePrivateThread,
    type: "provider-runtime.continue",
  },
  { name: "private allowed effect", target: examplePrivateThread, type: "checkpoint.capture" },
  { name: "ordinary allowed effect", target: threadId, type: "checkpoint.capture" },
] as const)("$name handles defects through bounded outbox retries", ({ target, type }) => {
  const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = [];
  const effectId = "effect:example-defect";
  const details = ["/example/private-worktree", "example defect", target, runId, effectId];
  const defect = () => Effect.die(new Error(details.join(" ")));
  const runtime = makeExecutorLayer({
    decorateThreads: (threads) => ({
      ...threads,
      recoverDelegatedTask: (_threadId, options) => {
        if (type === "provider-runtime.continue") assert.equal(options?.sourceRunId, runId);
        return defect();
      },
    }),
    wrapProjectionStore: (store) => ({
      ...store,
      getRun: type === "provider-turn.start" ? defect : () => Effect.undefined,
    }),
  });
  return Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("example-defect"),
        threadId: target,
        request:
          type === "provider-turn.start"
            ? { type, runId }
            : type === "provider-runtime.continue"
              ? { type, sourceRunId: runId }
              : { type, runId, scopeId: rollbackScopeId },
      },
    ]);
    if (target === examplePrivateThread && type !== "checkpoint.capture") {
      const effect = Option.getOrThrow(yield* outbox.get(effectId));
      const result = yield* Effect.result(executor.execute(effect));
      assert.equal(result._tag === "Failure" && result.failure.message, "private-check-failed");
    }
    logs.length = 0;
    assert.isTrue(yield* worker.runOnce());
    const first = Option.getOrThrow(yield* outbox.get(effectId));
    assert.equal(first.status, "pending");
    yield* TestClock.adjust(100);
    assert.isTrue(yield* worker.runOnce());
    const last = Option.getOrThrow(yield* outbox.get(effectId));
    assert.equal(last.status, "failed");
    assert.equal(last.attemptCount, 2);
    if (target === examplePrivateThread) {
      assert.equal(first.lastError, "private-check-failed");
      assert.equal(last.lastError, "private-check-failed");
      assert.lengthOf(logs, 2);
      for (const entry of logs) {
        assert.deepInclude(entry, { message: "private-check-failed", annotations: {} });
        assert.isUndefined(entry.cause);
      }
      for (const detail of details) assert.notInclude(JSON.stringify(logs), detail);
    } else {
      for (const detail of details) {
        assert.include(last.lastError ?? "", detail);
        assert.include(JSON.stringify(logs), detail);
      }
    }
  }).pipe(
    Effect.provide([
      EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(Layer.provideMerge(runtime)),
      Logger.layer([Logger.make((entry) => logs.push(Logger.formatStructured.log(entry)))], {
        mergeWithExisting: false,
      }),
    ]),
  );
});

it.effect("a settled private refusal reports a lost lease as an error", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* outbox.enqueue([
      {
        id: "effect:example-lost-refusal",
        commandId: CommandId.make("example-lost-refusal"),
        threadId: examplePrivateThread,
        request: { type: "thread-title.generate", kind: { type: "regenerate" } },
      },
    ]);
    const result = yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
      worker.runOnce(),
    ).pipe(
      Effect.provide(
        EffectWorker.layerWithOptions().pipe(
          Layer.provide([
            Layer.succeed(EffectOutbox.EffectOutboxV2, {
              ...outbox,
              fail: () => Effect.succeed(false),
            }),
            Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
              execute: () =>
                Effect.fail(new OpenCodePrivateRefusalError({ reason: "private-one-turn-only" })),
            }),
          ]),
        ),
      ),
      Effect.result,
    );
    assert.equal(result._tag === "Failure" && result.failure.operation, "reschedule");
    assert.equal(result._tag === "Failure" && result.failure.cause, "private-check-failed");
    assert.isUndefined(result._tag === "Failure" ? result.failure.effectId : undefined);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

const settlementCases = [
  "success lock",
  "replay-safe success write",
  "process-bound success write",
  "lost lease",
  "cancel read",
  "fail write",
  "retry write",
  "settlement interrupt",
  "execution diagnostics",
  "cancellation finalizer defect",
] as const;

it.effect.each(
  settlementCases.flatMap((scenario) =>
    [false, true].map((privateThread) => ({
      scenario,
      privateThread,
      visibility: privateThread ? "private" : "ordinary",
    })),
  ),
)("$visibility claim handles $scenario", ({ scenario, privateThread }) => {
  const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = [];
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = `effect:settlement-id-marker:${scenario}`;
    const marker = `settlement-cause-marker:${scenario}`;
    const executionFails = scenario === "fail write" || scenario === "retry write";
    const request: EffectOutbox.OrchestrationEffectRequestV2 =
      scenario === "process-bound success write"
        ? { type: "provider-turn.start", runId }
        : { type: "checkpoint.capture", runId, scopeId: rollbackScopeId };
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("example-settlement"),
        threadId: privateThread ? examplePrivateThread : threadId,
        request,
      },
    ]);
    const startedSettlement = yield* Deferred.make<void>();
    let executions = 0;
    let writes = 0;
    const writeError = (operation: string, cause: unknown = new Error(marker)) =>
      Effect.fail(new EffectOutbox.EffectOutboxError({ operation, effectId, cause }));
    const layerOutbox = Layer.succeed(EffectOutbox.EffectOutboxV2, {
      ...outbox,
      get: (id) => (scenario === "cancel read" ? writeError("get") : outbox.get(id)),
      clearCancellation: (id) =>
        scenario === "cancellation finalizer defect"
          ? Effect.die(new Error(`${marker} ${id}`))
          : outbox.clearCancellation(id),
      succeed: (input) =>
        Effect.gen(function* () {
          switch (scenario) {
            case "success lock":
            case "settlement interrupt":
              if (++writes > 1) {
                return yield* scenario === "settlement interrupt"
                  ? Effect.interrupt
                  : outbox.succeed(input);
              }
              yield* Deferred.succeed(startedSettlement, undefined);
              return yield* writeError(
                "succeed",
                new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: marker }) }),
              );
            case "replay-safe success write":
            case "process-bound success write":
              return yield* writeError("succeed");
            case "lost lease":
              return false;
            default:
              return yield* outbox.succeed(input);
          }
        }),
      fail: (input) =>
        scenario === "fail write" && ++writes === 1 ? writeError("fail") : outbox.fail(input),
      retry: (input) =>
        scenario === "retry write" && ++writes === 1 ? writeError("retry") : outbox.retry(input),
    });
    const layerExecutor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
      execute: () =>
        Effect.gen(function* () {
          executions++;
          if (scenario === "execution diagnostics") {
            yield* Effect.annotateCurrentSpan({ effectId });
            yield* Effect.logWarning(marker, Cause.die(marker)).pipe(
              Effect.annotateLogs({ effectId }),
            );
          }
          if (executionFails) {
            return yield* new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: request.type,
              cause: marker,
            });
          }
        }),
    });
    logs.length = 0;
    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
      worker.runOnce(),
    ).pipe(
      Effect.provide(
        EffectWorker.layerWithOptions({ maxAttempts: scenario === "fail write" ? 1 : 2 }).pipe(
          Layer.provide([layerOutbox, layerExecutor]),
        ),
      ),
      Effect.withSpan("settlement test caller"),
      Effect.withTracer(tracer),
      Effect.forkChild,
    );
    if (scenario === "success lock" || scenario === "settlement interrupt") {
      yield* Deferred.await(startedSettlement);
      yield* TestClock.adjust(100);
    }
    const exit = yield* Fiber.await(workerFiber);
    const stored = Option.getOrThrow(yield* outbox.get(effectId));

    assert.equal(executions, scenario === "cancel read" ? 0 : 1);
    if (scenario === "settlement interrupt" && privateThread) {
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.equal(stored.status, "running");
      assert.isNull(stored.lastError);
      assert.isEmpty(logs);
      assert.equal(writes, 2);
      return;
    }
    if (
      scenario === "execution diagnostics" ||
      (privateThread &&
        (scenario === "success lock" || scenario === "cancellation finalizer defect"))
    ) {
      assert.deepEqual(exit, Exit.succeed(true));
      assert.equal(stored.status, "succeeded");
      assert.isNull(stored.lastError);
      if (scenario === "success lock") assert.equal(writes, 2);
    } else {
      assert.isTrue(Exit.isFailure(exit));
      const terminal = scenario === "process-bound success write" || scenario === "fail write";
      assert.equal(
        stored.status,
        scenario === "cancellation finalizer defect" ? "running" : terminal ? "failed" : "pending",
      );
      if (scenario !== "cancellation finalizer defect") {
        if (privateThread) {
          assert.equal(stored.lastError, "private-check-failed");
        } else {
          assert.include(
            stored.lastError ?? "",
            scenario === "lost lease" ? "The worker no longer owns the effect lease." : effectId,
          );
          if (
            scenario !== "lost lease" &&
            scenario !== "success lock" &&
            scenario !== "settlement interrupt"
          ) {
            assert.include(stored.lastError ?? "", marker);
          }
          assert.deepInclude(logs.at(-1), {
            message: [
              terminal
                ? "Terminalized process-bound effect after settlement failure"
                : "Requeued effect after unexpected worker failure",
              { effectId, effectType: request.type },
            ],
            annotations: {},
          });
          assert.isUndefined(logs.at(-1)?.cause);
        }
      }
      if (Exit.isFailure(exit) && scenario !== "cancellation finalizer defect") {
        const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
        assert.equal(
          error.operation,
          scenario === "lost lease"
            ? "complete"
            : privateThread && executionFails
              ? "reschedule"
              : "run",
        );
        if (privateThread) {
          assert.equal(error.cause, "private-check-failed");
          assert.isUndefined(error.effectId);
        } else if (scenario === "lost lease") {
          assert.equal(error.cause, "The worker no longer owns the effect lease.");
          assert.equal(error.effectId, effectId);
        } else {
          assert.instanceOf(error.cause, EffectOutbox.EffectOutboxError);
          assert.include(Cause.pretty(exit.cause), effectId);
        }
      }
    }
    const diagnostics = JSON.stringify({
      lastError: stored.lastError,
      logs,
      failure: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined,
      spans: spans.map((span) => ({
        attributes: Object.fromEntries(span.attributes),
        failure:
          span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
            ? Cause.pretty(span.status.exit.cause)
            : undefined,
      })),
    });
    if (privateThread) {
      for (const detail of [marker, effectId]) assert.notInclude(diagnostics, detail);
      for (const log of logs) {
        assert.deepInclude(log, { message: "private-check-failed", annotations: {} });
        assert.isUndefined(log.cause);
      }
    } else if (scenario !== "success lock" && scenario !== "settlement interrupt") {
      assert.include(diagnostics, effectId);
      if (scenario !== "lost lease") assert.include(diagnostics, marker);
    }
  }).pipe(
    Effect.provide([
      Layer.fresh(layerPersistence),
      Logger.layer([Logger.make((entry) => logs.push(Logger.formatStructured.log(entry)))], {
        mergeWithExisting: false,
      }),
    ]),
  );
});

it.effect("private children refuse new effect types by default", () =>
  Effect.gen(function* () {
    const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const result = yield* Effect.result(
      Effect.suspend(() =>
        executor.execute({
          id: "effect:unknown",
          commandId: CommandId.make("example-command"),
          threadId: examplePrivateThread,
          request: {
            type: "example.future-effect",
          } as unknown as EffectOutbox.OrchestrationEffectRequestV2,
          status: "running",
          attemptCount: 1,
          availableAt: timestamp,
          leaseOwner: "worker",
          createdAt: timestamp,
          updatedAt: timestamp,
          completedAt: null,
          lastError: null,
        }),
      ),
    );
    assert.equal(result._tag === "Failure" && result.failure.message, "private-one-turn-only");
  }).pipe(Effect.provide(makeExecutorLayer({ decorateThreads: (threads) => threads }))),
);

it.effect("private children can interrupt a live turn and detach its session", () => {
  const stopped: string[] = [];
  const runtime = makeExecutorLayer({
    interrupt: ({ providerTurnId }) =>
      Effect.sync(() => {
        stopped.push(providerTurnId);
      }),
    decorateThreads: (threads) => ({
      ...threads,
      dispatch: ({ type }) =>
        Effect.sync(() => {
          stopped.push(type);
          return { sequence: 1, storedEvents: [] };
        }),
    }),
  });
  return Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const effects = [
      { id: "effect:stop", request: { type: "provider-turn.interrupt", ...controlTarget } },
      {
        id: "effect:detach",
        request: {
          type: "provider-session.detach",
          providerSessionId: controlTarget.providerSessionId,
        },
      },
    ] as const;
    yield* outbox.enqueue(
      effects.map((effect) => ({
        ...effect,
        commandId: CommandId.make("command:stop"),
        threadId: examplePrivateThread,
      })),
    );
    assert.equal(yield* worker.drain(), effects.length);
    for (const { id } of effects)
      assert.equal(Option.getOrThrow(yield* outbox.get(id)).status, "succeeded");
    assert.deepEqual(stopped, [controlTarget.providerTurnId, "thread.background-work.settle"]);
  }).pipe(Effect.provide(EffectWorker.layerWithOptions().pipe(Layer.provideMerge(runtime))));
});

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: null }),
                }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);
