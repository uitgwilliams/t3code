import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { causeErrorTag, errorTag } from "@t3tools/shared/observability";
import { derive as deriveIds } from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlError from "effect/sql/SqlError";
import * as Tracer from "effect/Tracer";
import {
  increment,
  metricAttributes,
  orchestrationEffectClaimsTotal,
  orchestrationEffectQueueWait,
} from "../observability/Metrics.ts";
import {
  isOpenCodePrivateChildThread,
  OpenCodePrivateRefusalError,
  OpenCodePrivateRefusalReason,
} from "../provider/OpenCodePrivateAdmission.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import { DelegateLaunches, type LaunchSlot } from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

const isProviderTurnControlError = Schema.is(ProviderTurnControlService.ProviderTurnControlError);

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);
const isOpenCodePrivateRefusalError = Schema.is(OpenCodePrivateRefusalError);
const privateCheckFailed = "private-check-failed";

class PrivateEffectCheckError extends Schema.TaggedError<PrivateEffectCheckError>()(
  "PrivateEffectCheckError",
  { cannotSettle: Schema.Boolean },
) {
  override get message(): string {
    return privateCheckFailed;
  }
}
const isPrivateEffectCheckError = Schema.is(PrivateEffectCheckError);
const unsettledPrivateStart = new PrivateEffectCheckError({ cannotSettle: false });

/**
 * Do not apply this to `provider-turn.restart`: that compound effect also runs
 * detach and start. Swallowing a start failure that happens to mention
 * "is not active" would drop the outbox item without ever starting the
 * replacement turn.
 */
function isNonRetryableProviderTurnControlFailure(effectType: string, errorText: string): boolean {
  if (effectType !== "provider-turn.interrupt") {
    return false;
  }
  return (
    /is not active/i.test(errorText) ||
    /hard teardown is already in progress/i.test(errorText) ||
    /treating as already interrupted/i.test(errorText) ||
    /treating as already stopped/i.test(errorText)
  );
}

// Keep an owner for starting runs when persistence or restart cleanup fails.
const ownsStartingRun = (request: EffectOutbox.OrchestrationEffectV2["request"]) =>
  request.type === "provider-turn.start" ||
  request.type === "provider-turn.restart" ||
  (request.type === "provider-session.detach" && request.handoffRunId !== undefined);

const cannotSettleRun = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists(
      (error) =>
        ProviderTurnStartService.isProviderTurnStartRunStateMissingError(
          isOrchestrationEffectExecutionError(error) ? error.cause : error,
        ) ||
        (isPrivateEffectCheckError(error) && error.cannotSettle),
    ),
  );

export interface OrchestrationEffectExecutorV2Shape {
  readonly execute: (
    effect: EffectOutbox.OrchestrationEffectV2,
    options?: {
      readonly willRetry: boolean;
      readonly launchSlot?: LaunchSlot;
      readonly updateSendAttempt?: (
        update: Parameters<EffectOutbox.EffectOutboxV2Shape["updateSendAttempt"]>[1],
      ) => Effect.Effect<void>;
    },
  ) => Effect.Effect<
    void,
    OrchestrationEffectExecutionError | OpenCodePrivateRefusalError | PrivateEffectCheckError
  >;
}

export class OrchestrationEffectExecutorV2 extends Context.Service<
  OrchestrationEffectExecutorV2,
  OrchestrationEffectExecutorV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2") {}

export const layerExecutor: Layer.Layer<
  OrchestrationEffectExecutorV2,
  never,
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunFinalizationService.RunFinalizationService
  | CheckpointRollbackService.CheckpointRollbackServiceV2
  | ProviderTurnControlService.ProviderTurnControlServiceV2
  | ProviderTurnStartService.ProviderTurnStartServiceV2
  | RuntimeRequestService.RuntimeRequestServiceV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | ThreadManagementService.ThreadManagementService
  | ProjectionStore.ProjectionStoreV2
  | ProjectionMaintenance.ProjectionMaintenanceV2
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  OrchestrationEffectExecutorV2,
  Effect.gen(function* () {
    const runFinalization = yield* RunFinalizationService.RunFinalizationService;
    const resourceCleanup = yield* ResourceCleanupService.ResourceCleanupService;
    const checkpointRollback = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const providerTurnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
    const providerTurnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
    const runtimeRequests = yield* RuntimeRequestService.RuntimeRequestServiceV2;
    const threadTitleRegeneration =
      yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const canInterruptBackground = Effect.fn("EffectWorker.canInterruptBackground")(function* (
      threadId: EffectOutbox.OrchestrationEffectV2["threadId"],
      request: Extract<
        EffectOutbox.OrchestrationEffectRequestV2,
        { type: "provider-turn.interrupt" }
      >,
    ) {
      if (request.backgroundOnly !== true || request.linkedTaskRunIds === undefined) return true;
      const scope = new Set(request.linkedTaskRunIds);
      const { providerThreads, runs, turnItems } = yield* threads.getThreadRecords(
        threadId,
        ["providerThreads", "runs", "turnItems"],
        {
          providerThreadIds: [request.providerThreadId],
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      const onProviderThread = runs.filter(
        (run) => run.providerThreadId === request.providerThreadId,
      );
      const siblingRunIds = new Set(
        onProviderThread.filter((run) => !scope.has(run.id)).map((run) => run.id),
      );
      // Some adapters stop the whole provider thread. Leave shared work running in that case.
      return (
        !onProviderThread.some(
          (run) =>
            siblingRunIds.has(run.id) &&
            (run.status === "preparing" || run.status === "starting" || run.status === "running"),
        ) &&
        !providerThreads.some((thread) =>
          thread.pendingBackgroundTasks?.some(
            (task) => task.runId === undefined || !scope.has(task.runId),
          ),
        ) &&
        !pendingBackgroundTurnItems({ turnItems, runs }).some(
          (item) =>
            (item.providerThreadId === request.providerThreadId ||
              (item.runId !== null && siblingRunIds.has(item.runId))) &&
            (item.runId === null || !scope.has(item.runId)),
        )
      );
    });
    const startRun = (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
      willRetry: boolean,
      beforeNativeRetry: Effect.Effect<void> | undefined,
      launchSlot?: LaunchSlot,
    ) =>
      providerTurnStart
        .start({ threadId: effect.threadId, runId, willRetry, launchSlot, beforeNativeRetry })
        .pipe(
          Effect.catchCauseIf(
            (cause) => !willRetry && !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning(
                "Last run start attempt failed",
                { effectId: effect.id, effectType: effect.request.type, runId },
                cause,
              ).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
                    // A failed read cannot identify the attempt. Keep retry ownership
                    // rather than settling whichever attempt happens to be current.
                    if (
                      !ProviderTurnStartService.isProviderTurnStartError(failure) ||
                      failure.attemptId === undefined ||
                      failure.rootNodeId === undefined
                    ) {
                      return yield* Effect.failCause(cause);
                    }
                    return yield* providerTurnStart.failStartingRun({
                      threadId: effect.threadId,
                      runId,
                      attemptId: failure.attemptId,
                      rootNodeId: failure.rootNodeId,
                    });
                  }),
                ),
              ),
          ),
        );
    const failUnreleasedHandoff = Effect.fn("OrchestrationEffectExecutorV2.failUnreleasedHandoff")(
      function* (
        threadId: ThreadId,
        run: OrchestrationV2Run | undefined,
        cause: unknown,
        unreleasedProviderThread?: OrchestrationV2ProviderThread,
      ) {
        const attemptId = run?.activeAttemptId;
        const rootNodeId = run?.rootNodeId;
        if (run?.status !== "starting" || attemptId == null || rootNodeId == null) return;
        yield* Effect.logWarning("Provider account handoff could not release the source thread", {
          runId: run.id,
          cause,
        });
        yield* providerTurnStart.failStartingRun({
          threadId,
          runId: run.id,
          attemptId,
          rootNodeId,
          message:
            "The previous provider did not release this conversation. Wait a moment and try again.",
          ...(unreleasedProviderThread === undefined ? {} : { unreleasedProviderThread }),
        });
      },
    );
    const executePrivateEffect: (
      effect: EffectOutbox.OrchestrationEffectV2,
      launchSlot: LaunchSlot | undefined,
    ) => Effect.Effect<void, unknown> = Effect.fn("OrchestrationEffectExecutorV2.executePrivate")(
      function* (effect, launchSlot) {
        const { threadId, commandId, request } = effect;
        const runId =
          request.type === "provider-turn.start" || request.type === "provider-turn.restart"
            ? request.runId
            : request.type === "provider-runtime.continue"
              ? request.sourceRunId
              : request.type === "provider-session.detach"
                ? request.handoffRunId
                : undefined;
        const run =
          runId === undefined ? undefined : yield* projectionStore.getRun(threadId, runId);
        // Private delegations always prepare a worktree. Only their original release can send.
        const releaseSuffix = ":release";
        const admissionCommandId =
          commandId.length > releaseSuffix.length && commandId.endsWith(releaseSuffix)
            ? CommandId.make(commandId.slice(0, -releaseSuffix.length))
            : undefined;
        const originalRelease =
          request.type === "provider-turn.start" &&
          admissionCommandId !== undefined &&
          deriveIds.delegatedTaskThread({ commandId: admissionCommandId }) === threadId &&
          effect.id === `effect:${commandId}:provider-turn.start:${request.runId}` &&
          run?.ordinal === 1 &&
          run.activeAttemptId === deriveIds.runAttempt({ runId: run.id, attemptOrdinal: 1 }) &&
          run.userMessageId === deriveIds.delegatedTaskMessage({ commandId: admissionCommandId });
        if (
          originalRelease &&
          effect.attemptCount === 1 &&
          run.status === "starting" &&
          run.startedAt === null
        ) {
          return yield* providerTurnStart
            .start({ threadId, runId: run.id, willRetry: false, launchSlot })
            .pipe(Effect.mapError(() => unsettledPrivateStart));
        }
        // The original release is process-bound and a successful start is never requeued.
        const failedAfterStarting =
          originalRelease && run.status === "running" && effect.attemptCount > 1;
        const refusal = new OpenCodePrivateRefusalError({
          reason: failedAfterStarting ? privateCheckFailed : "private-one-turn-only",
        });
        if (
          run?.activeAttemptId != null &&
          run.rootNodeId !== null &&
          (run.status === "starting" || failedAfterStarting)
        ) {
          yield* providerTurnStart.failStartingRun({
            threadId,
            runId: run.id,
            attemptId: run.activeAttemptId,
            rootNodeId: run.rootNodeId,
            expectedStatus: run.status,
            message: refusal.reason,
          });
        }
        if (request.type === "provider-runtime.continue") {
          yield* threads.recoverDelegatedTask(threadId, { sourceRunId: request.sourceRunId });
        }
        return yield* refusal;
      },
    );
    const executePrivate: (
      effect: EffectOutbox.OrchestrationEffectV2,
      launchSlot: LaunchSlot | undefined,
    ) => ReturnType<OrchestrationEffectExecutorV2Shape["execute"]> = (effect, launchSlot) =>
      executePrivateEffect(effect, launchSlot).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterrupts(cause)) return Effect.interrupt;
          const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
          return isOpenCodePrivateRefusalError(failure) || isPrivateEffectCheckError(failure)
            ? Effect.fail(failure)
            : Effect.fail(new PrivateEffectCheckError({ cannotSettle: cannotSettleRun(cause) }));
        }),
      );
    return OrchestrationEffectExecutorV2.of({
      execute: Effect.fn("OrchestrationEffectExecutorV2.execute")(function (effect, options) {
        if (isOpenCodePrivateChildThread(effect.threadId)) {
          const request = effect.request;
          switch (request.type) {
            case "provider-session.detach":
              if (
                request.handoffRunId !== undefined ||
                request.handoffProviderThread !== undefined
              ) {
                return executePrivate(effect, options?.launchSlot);
              }
              break;
            case "provider-turn.interrupt":
            case "checkpoint.capture":
            case "scheduled-tasks.cleanup":
            case "terminal.cleanup":
            case "preview.cleanup":
            case "attachment.cleanup":
            case "thread-content.purge":
            case "delegated-tasks.stop":
              break;
            default:
              return executePrivate(effect, options?.launchSlot);
          }
        }
        const willRetry = options?.willRetry ?? false;
        const beforeNativeRetry = options?.updateSendAttempt?.("native-retry");
        switch (effect.request.type) {
          case "provider-runtime.continue": {
            const sourceRunId = effect.request.sourceRunId;
            return continueRestartedRun({
              threadId: effect.threadId,
              sourceRunId,
              ...(effect.request.processLossCount === undefined
                ? {}
                : { processLossCount: effect.request.processLossCount }),
              ...(effect.request.cause === undefined ? {} : { cause: effect.request.cause }),
            }).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.provideService(ServerSettings.ServerSettingsService, settings),
              Effect.tapError(() =>
                willRetry
                  ? Effect.void
                  : threads.recoverDelegatedTask(effect.threadId, { sourceRunId }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.detach": {
            const { handoffRunId } = effect.request;
            const detach = providerSessions.detach({
              providerSessionId: effect.request.providerSessionId,
              threadId: effect.threadId,
              ...(effect.request.detail === undefined ? {} : { detail: effect.request.detail }),
              ...(effect.request.revokeMcpCredential === undefined
                ? {}
                : { revokeMcpCredential: effect.request.revokeMcpCredential }),
              ...(effect.request.handoffProviderThread === undefined
                ? {}
                : { handoffProviderThread: effect.request.handoffProviderThread }),
            });
            return Effect.gen(function* () {
              if (handoffRunId === undefined) return yield* detach;
              const run = yield* projectionStore.getRun(effect.threadId, handoffRunId);
              if (run?.status !== "starting") return;
              yield* detach.pipe(
                Effect.catch((cause) => failUnreleasedHandoff(effect.threadId, run, cause)),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.apply-model-selection":
            return providerTurnControl
              .applyModelSelection({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                modelSelection: effect.request.modelSelection,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-session.apply-thread-title":
            return providerTurnControl
              .applyThreadTitle({ threadId: effect.threadId, title: effect.request.title })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-turn.start":
            return startRun(
              effect,
              effect.request.runId,
              willRetry,
              beforeNativeRetry,
              options?.launchSlot,
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "provider-turn.interrupt": {
            const request = effect.request;
            const interrupt = providerTurnControl
              .interrupt({
                threadId: effect.threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                ...(request.subagent === undefined
                  ? {}
                  : {
                      subagent: {
                        ...request.subagent,
                        requestedAt: DateTime.makeUnsafe(effect.createdAt),
                      },
                    }),
              })
              .pipe(
                Effect.tapError((cause) =>
                  request.subagent === undefined
                    ? Effect.void
                    : Effect.logWarning("orchestration-v2.subagent-stop-failed", {
                        effectId: effect.id,
                        cause,
                      }),
                ),
                Effect.map((outcome) => ({ unresponsive: false, outcome }) as const),
                // Settling here would end the run while the agent may still be running; the
                // user decides with Force stop instead.
                Effect.catchIf(
                  (cause) => request.subagent === undefined && cause.unresponsive === true,
                  () => Effect.succeed({ unresponsive: true, outcome: undefined } as const),
                ),
                Effect.catchIf(
                  (cause) =>
                    request.subagent === undefined &&
                    isNonRetryableProviderTurnControlFailure(
                      request.type,
                      Cause.pretty(Cause.fail(cause)),
                    ),
                  () => Effect.succeed({ unresponsive: false, outcome: undefined } as const),
                ),
                Effect.andThen(({ unresponsive, outcome }) =>
                  unresponsive
                    ? threads.dispatch({
                        type: "thread.interrupt.unresponsive",
                        commandId: CommandId.make(`${effect.id}:unresponsive`),
                        threadId: effect.threadId,
                        providerThreadId: request.providerThreadId,
                        providerTurnId: request.providerTurnId,
                      })
                    : request.subagent !== undefined && outcome === undefined
                      ? Effect.void
                      : threads.dispatch({
                          type: "thread.background-work.settle",
                          commandId: CommandId.make(`${effect.id}:background-work-settled`),
                          ...(request.subagent === undefined || outcome === undefined
                            ? {}
                            : {
                                subagent: {
                                  id: request.subagent.id,
                                  stoppedAt: DateTime.makeUnsafe(effect.createdAt),
                                  outcome,
                                },
                              }),
                          threadId: effect.threadId,
                          providerThreadId: request.providerThreadId,
                          providerTurnId: request.providerTurnId,
                          ...(request.linkedTaskRunIds === undefined
                            ? {}
                            : { linkedTaskRunIds: request.linkedTaskRunIds }),
                          ...(request.keepDelegatedTasks === undefined
                            ? {}
                            : { keepDelegatedTasks: request.keepDelegatedTasks }),
                        }),
                ),
              );
            return canInterruptBackground(effect.threadId, request).pipe(
              Effect.flatMap((canInterrupt) => (canInterrupt ? interrupt : Effect.void)),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-turn.steer":
            return providerTurnControl
              .steer({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                providerTurnId: effect.request.providerTurnId,
                messageId: effect.request.messageId,
                ...(effect.request.modelSelection === undefined
                  ? {}
                  : { modelSelection: effect.request.modelSelection }),
              })
              .pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (effect.request.type !== "provider-turn.steer") return;
                    const messageId = effect.request.messageId;
                    const projection = yield* threads.getThreadRecords(
                      effect.threadId,
                      ["messages"],
                      { messageIds: [effect.request.messageId] },
                    );
                    const message = projection.messages.find((row) => row.id === messageId);
                    if (message?.delegatedCompletion === undefined) return;
                    yield* threads.dispatch({
                      type: "notification.delivery.accept",
                      commandId: CommandId.make(`command:mailbox-accepted:${effect.id}`),
                      threadId: effect.threadId,
                      messageId: message.id,
                    });
                  }),
                ),
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    if (
                      !isProviderTurnControlError(error) ||
                      (!error.turnCompleted && !error.steerDeclined) ||
                      effect.request.type !== "provider-turn.steer"
                    ) {
                      return yield* error;
                    }
                    if (error.steerDeclined === true && options?.updateSendAttempt !== undefined) {
                      yield* options.updateSendAttempt("steer-declined");
                    }
                    const projection = yield* threads.getThreadRecords(
                      effect.threadId,
                      ["messages", "runs"],
                      {
                        messageIds: [effect.request.messageId],
                        runForMessageId: effect.request.messageId,
                      },
                    );
                    const messageId = effect.request.messageId;
                    const message = projection.messages.find((item) => item.id === messageId);
                    const run = projection.runs.find((item) => item.id === message?.runId);
                    if (message === undefined || run === undefined) return yield* error;
                    // The end of the turn already requeued this steer as its own run.
                    if (run.userMessageId === message.id) return;
                    // A turn can complete while Stop is in flight. Keep the source run so the
                    // orchestrator checks its Stop marker instead of treating this as a new send.
                    yield* threads
                      .dispatch({
                        type: "message.dispatch",
                        commandId: CommandId.make(`command:steer-follow-up:${effect.id}`),
                        threadId: effect.threadId,
                        messageId: message.id,
                        steerFollowUpOfRunId: run.id,
                        ...(effect.request.steerFollowUpAfterRunOrdinal !== undefined
                          ? {
                              steerFollowUpAfterRunOrdinal:
                                effect.request.steerFollowUpAfterRunOrdinal,
                            }
                          : {}),
                        text: message.text,
                        ...(message.context ? { context: message.context } : {}),
                        attachments: message.attachments,
                        ...(effect.request.modelSelection !== undefined &&
                        (error.steerDeclined || message.preserveThreadModelSelection === true)
                          ? { modelSelection: effect.request.modelSelection }
                          : message.delegatedCompletion === undefined
                            ? {}
                            : { modelSelection: run.modelSelection }),
                        ...(message.preserveThreadModelSelection === true
                          ? { preserveThreadModelSelection: true as const }
                          : {}),
                        dispatchMode: { type: "queue_after_active" },
                        createdBy: message.createdBy,
                        creationSource: message.creationSource,
                        ...(message.delegatedCompletion === undefined
                          ? {}
                          : { delegatedCompletion: message.delegatedCompletion }),
                        ...(message.notification === undefined
                          ? {}
                          : { notification: message.notification }),
                        ...(message.scheduledTaskId === undefined
                          ? {}
                          : { scheduledTaskId: message.scheduledTaskId }),
                        ...(message.senderThreadId === undefined
                          ? {}
                          : { senderThreadId: message.senderThreadId }),
                        ...(message.linkedSender === undefined
                          ? {}
                          : { linkedSender: message.linkedSender }),
                      })
                      .pipe(
                        // A disabled instance cannot retry this completed turn; its result stands.
                        Effect.catchTags({
                          ThreadManagementProviderInstanceDisabledError: (disabledError) =>
                            Effect.logInfo(
                              "orchestration-v2.effect-worker.steer-follow-up-disabled",
                              {
                                threadId: effect.threadId,
                                messageId: message.id,
                                projectId: disabledError.projectId,
                                instanceId: disabledError.instanceId,
                              },
                            ),
                        }),
                      );
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-turn.restart": {
            const { request, threadId } = effect;
            const transition = request.sessionTransition;
            return Effect.gen(function* () {
              yield* providerTurnControl.interruptAndAwaitTerminal({
                threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                interruptedAttemptId: request.interruptedAttemptId,
                ...(transition?.type === "replace"
                  ? { replacementProviderSessionId: transition.replacementProviderSessionId }
                  : {}),
              });
              if (transition?.type === "detach") {
                yield* providerSessions.detach({
                  providerSessionId: request.providerSessionId,
                  threadId,
                  detail: "Provider thread handoff replaced this session binding.",
                });
              } else if (transition?.type === "replace") {
                const handoff = transition.handoffProviderThread;
                const released = yield* Effect.result(
                  providerSessions.detach({
                    providerSessionId: request.providerSessionId,
                    threadId,
                    detail: "Selection change requires a provider session restart.",
                    ...(handoff === undefined ? {} : { handoffProviderThread: handoff }),
                  }),
                );
                if (Result.isFailure(released)) {
                  if (handoff === undefined) return yield* released.failure;
                  const run = yield* projectionStore.getRun(threadId, request.runId);
                  return yield* failUnreleasedHandoff(threadId, run, released.failure, handoff);
                }
              }
              // Failed interruption or detach must not report the old process stopped.
              yield* startRun(
                effect,
                request.runId,
                willRetry,
                beforeNativeRetry,
                options?.launchSlot,
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "runtime-request.respond": {
            const requestId = effect.request.requestId;
            return runtimeRequests
              .respond({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                requestId: effect.request.requestId,
                ...(effect.request.decision === undefined
                  ? {}
                  : { decision: effect.request.decision }),
                ...(effect.request.feedback === undefined
                  ? {}
                  : { feedback: effect.request.feedback }),
                ...(effect.request.answers === undefined
                  ? {}
                  : { answers: effect.request.answers }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : threads
                        .dispatch({
                          type: "runtime-request.delivery.fail",
                          commandId: CommandId.make(`${effect.commandId}:delivery-failed`),
                          threadId: effect.threadId,
                          requestId,
                        })
                        .pipe(
                          Effect.catchCause((recordCause) =>
                            Effect.logWarning("Failed to record answer delivery failure", {
                              effectId: effect.id,
                              cause: recordCause,
                            }),
                          ),
                        ),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-thread.rollback":
            return checkpointRollback
              .execute({
                threadId: effect.threadId,
                providerThreadId: effect.request.providerThreadId,
                checkpointId: effect.request.checkpointId,
                scopeId: effect.request.scopeId,
                requestId: effect.commandId,
                ...(effect.request.restoreFiles === undefined
                  ? {}
                  : { restoreFiles: effect.request.restoreFiles }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : threads
                        .dispatch({
                          type: "checkpoint.rollback.fail",
                          commandId: CommandId.make(`${effect.commandId}:rollback-failed`),
                          threadId: effect.threadId,
                          requestId: effect.commandId,
                          message: Option.match(Cause.findErrorOption(cause), {
                            onNone: () => CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
                            onSome: CheckpointRollbackService.rollbackFailureClientMessage,
                          }),
                        })
                        .pipe(
                          Effect.catchCause((recordCause) =>
                            Effect.logWarning("Failed to record rollback failure", {
                              effectId: effect.id,
                              cause: recordCause,
                            }),
                          ),
                        ),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "checkpoint.capture":
            return runFinalization
              .finalize({
                threadId: effect.threadId,
                runId: effect.request.runId,
                scopeId: effect.request.scopeId,
              })
              .pipe(
                // Completion bookkeeping must survive a missed live run update, including capture retries.
                Effect.andThen(
                  threads.recoverDelegatedTask(effect.threadId, {
                    completedRunId: effect.request.runId,
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "scheduled-tasks.cleanup":
            return resourceCleanup.cleanupScheduledTasks(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          // Archive and delete queue this one per-thread teardown, so it also releases the
          // thread's device claims; the devices stay booted for other threads.
          case "terminal.cleanup":
            return Effect.partition(
              [
                resourceCleanup.cleanupTerminals(effect.threadId),
                resourceCleanup.cleanupDevices(effect.threadId),
              ],
              (cleanup) => cleanup,
            ).pipe(
              Effect.flatMap(([, [failure]]) =>
                failure === undefined ? Effect.void : Effect.fail(failure),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "preview.cleanup":
            return resourceCleanup.cleanupPreviews(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "attachment.cleanup": {
            const request = effect.request;
            return Effect.gen(function* () {
              const claimed = yield* projectionStore.claimUnreferencedAttachmentIds(
                effect.threadId,
                request.attachmentIds,
                { includeLocalNonMessageReferences: request.skipReferenced === true },
              );
              yield* resourceCleanup.cleanupAttachments(claimed);
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "thread-content.purge":
            return projectionMaintenance.purgeDeletedThread(effect.threadId).pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "thread-title.generate":
            return threadTitleRegeneration
              .execute({
                threadId: effect.threadId,
                requestId: effect.commandId,
                kind: effect.request.kind,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "delegated-tasks.stop":
            return threads
              .stopDelegatedTasks({
                threadId: effect.threadId,
                commandId: effect.commandId,
                reason: effect.request.reason,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
        }
      }),
    });
  }),
);

// A running effect blocks later work on its thread and its lease is never reclaimed in-process,
// so a stop that hangs must give up and fall through to the normal retry/fail path.
const DELEGATED_TASKS_STOP_TIMEOUT = Duration.seconds(30);

const boundExecution =
  (effect: EffectOutbox.OrchestrationEffectV2) =>
  (execution: ReturnType<OrchestrationEffectExecutorV2Shape["execute"]>) =>
    effect.request.type === "delegated-tasks.stop"
      ? execution.pipe(
          Effect.timeoutOrElse({
            duration: DELEGATED_TASKS_STOP_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: `Timed out after ${Duration.format(DELEGATED_TASKS_STOP_TIMEOUT)}.`,
                }),
              ),
          }),
        )
      : execution;

export class OrchestrationEffectWorkerError extends Schema.TaggedError<OrchestrationEffectWorkerError>()(
  "OrchestrationEffectWorkerError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectWorkerError = Schema.is(OrchestrationEffectWorkerError);
const privateWorkerError = (operation: string) =>
  new OrchestrationEffectWorkerError({ operation, cause: privateCheckFailed });

// Only the claiming worker settles its row, and a running row blocks every later effect on its
// thread until the server restarts. onError masks interruption, so retries must restore it.
const isLockTimeout = (error: EffectOutbox.EffectOutboxError) =>
  SqlError.isSqlError(error.cause) && error.cause.reason._tag === "LockTimeoutError";
const lockRetrySchedule = Schedule.spaced(Duration.millis(100));
const retryWhileLocked = <A>(settlement: Effect.Effect<A, EffectOutbox.EffectOutboxError>) =>
  Effect.interruptible(
    // oxlint-disable-next-line t3code/no-unbounded-retry -- an unsettled row blocks its thread until restart, so this waits out the lock
    Effect.retry(settlement, { schedule: lockRetrySchedule, while: isLockTimeout }),
  );

const warnPrivateFailure = Effect.logWarning(privateCheckFailed);
const reportPrivateFailure = <E>(effect: Effect.Effect<void, E>) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : warnPrivateFailure,
    ),
  );
const retryPrivateSettlement = <A>(settlement: Effect.Effect<A, EffectOutbox.EffectOutboxError>) =>
  retryWhileLocked(Effect.catchCauseIf(settlement, Cause.hasInterrupts, () => Effect.interrupt));

const isPrivateRefusalReason = Schema.is(OpenCodePrivateRefusalReason);
const filterPrivateLogs = Effect.updateService(
  Logger.CurrentLoggers,
  (loggers) =>
    new Set([
      Logger.make((entry) => {
        const { message, cause, fiber } = entry;
        if (
          Array.isArray(message) &&
          message.length === 1 &&
          isPrivateRefusalReason(message[0]) &&
          cause.reasons.length === 0 &&
          fiber.getRef(References.CurrentLogSpans).length === 0 &&
          Object.keys(fiber.getRef(References.CurrentLogAnnotations)).length === 0
        ) {
          for (const logger of loggers) logger.log(entry);
        }
      }),
    ]),
);

type ClaimFilter = Omit<
  Parameters<EffectOutbox.EffectOutboxV2Shape["claimNext"]>[0],
  "workerId"
> & {
  readonly launchSlot?: LaunchSlot | undefined;
};

export interface OrchestrationEffectWorkerV2Shape {
  readonly awaitWork: (lane: EffectOutbox.EffectLane) => Effect.Effect<void>;
  readonly runOnce: (
    input?: Omit<ClaimFilter, "excludeRestartContinuations">,
  ) => Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly runRecoveryOnce: Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly nextClaimableAt: (
    input?: EffectOutbox.ClaimOptions,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, OrchestrationEffectWorkerError>;
  readonly drain: (maxEffects?: number) => Effect.Effect<number, OrchestrationEffectWorkerError>;
}

export class OrchestrationEffectWorkerV2 extends Context.Service<
  OrchestrationEffectWorkerV2,
  OrchestrationEffectWorkerV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectWorkerV2") {}

export interface OrchestrationEffectWorkerOptions {
  readonly workerId?: string;
  readonly maxAttempts?: number;
}

export const layerWithOptions = (
  options: OrchestrationEffectWorkerOptions = {},
): Layer.Layer<
  OrchestrationEffectWorkerV2,
  never,
  EffectOutbox.EffectOutboxV2 | OrchestrationEffectExecutorV2
> =>
  Layer.effect(
    OrchestrationEffectWorkerV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const executor = yield* OrchestrationEffectExecutorV2;
      const workerId = options.workerId ?? `orchestration-v2:${process.pid}`;
      const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
      const wasCancelled = (effectId: string) =>
        outbox.get(effectId).pipe(
          Effect.map(
            Option.match({
              onNone: () => false,
              onSome: (effect) => effect.status === "cancelled",
            }),
          ),
        );
      const recoverPrivateClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
        terminal: boolean,
      ) => {
        if (Cause.hasInterrupts(cause)) return Effect.void;
        const claim = { effectId: effect.id, workerId, error: privateCheckFailed };
        return retryPrivateSettlement(
          terminal ? outbox.fail(claim) : outbox.retry({ ...claim, delayMs: 0 }),
        ).pipe(Effect.andThen(warnPrivateFailure), reportPrivateFailure);
      };
      const requeueClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) => {
        if (isOpenCodePrivateChildThread(effect.threadId))
          return recoverPrivateClaim(effect, cause, false);
        return Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : outbox
              .retry({
                effectId: effect.id,
                workerId,
                error: `Worker failed before settling the claimed effect: ${Cause.pretty(cause)}`,
                delayMs: 0,
              })
              .pipe(
                retryWhileLocked,
                Effect.flatMap((requeued) =>
                  requeued
                    ? Effect.logWarning("Requeued effect after unexpected worker failure", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      })
                    : Effect.logWarning("Could not requeue effect after worker lost its lease", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      }),
                ),
                Effect.catchCause((requeueCause) =>
                  Effect.logError("Failed to requeue effect after unexpected worker failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                    error: Cause.pretty(requeueCause),
                  }),
                ),
              );
      };
      const terminalizeClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) => {
        if (isOpenCodePrivateChildThread(effect.threadId))
          return recoverPrivateClaim(effect, cause, true);
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return outbox
          .fail({
            effectId: effect.id,
            workerId,
            error: `Worker failed to settle a process-bound effect after execution started: ${Cause.pretty(cause)}`,
          })
          .pipe(
            retryWhileLocked,
            Effect.flatMap((failed) =>
              failed
                ? Effect.logError("Terminalized process-bound effect after settlement failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                  })
                : Effect.logWarning(
                    "Could not terminalize process-bound effect after worker lost its lease",
                    {
                      effectId: effect.id,
                      effectType: effect.request.type,
                    },
                  ),
            ),
            Effect.catchCause((failCause) =>
              Effect.logError(
                "Failed to terminalize process-bound effect after settlement failure",
                {
                  effectId: effect.id,
                  effectType: effect.request.type,
                  error: Cause.pretty(failCause),
                },
              ),
            ),
          );
      };
      const recoverPostSuccessSettlement = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        EffectOutbox.REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.some(
          (effectType) => effectType === effect.request.type,
        )
          ? requeueClaim(effect, cause)
          : terminalizeClaim(effect, cause);

      // The claim can invoke services that log or trace identifiers before returning an error.
      const runClaim = Effect.fnUntraced(
        function* (effect: EffectOutbox.OrchestrationEffectV2, launchSlot: LaunchSlot | undefined) {
          const privateThread = isOpenCodePrivateChildThread(effect.threadId);
          // Arm cancellation before rereading durable state to close the read-to-registration race.
          const cancellation = outbox
            .awaitCancellation(effect.id)
            .pipe(Effect.as("cancelled" as const));
          const cancelledBeforeExecution = yield* Effect.gen(function* () {
            const claimedAt = DateTime.toEpochMillis(yield* DateTime.now);
            const eligibleAt = Math.max(
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.createdAt)),
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.availableAt)),
            );
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationEffectQueueWait,
                metricAttributes({ effect_type: effect.request.type }),
              ),
              Duration.millis(Math.max(0, claimedAt - eligibleAt)),
            );
            // Recheck durable cancellation after registering the Deferred; cancellation may have committed after claim.
            if (yield* wasCancelled(effect.id)) {
              yield* outbox.clearCancellation(effect.id);
              return true;
            }
            return false;
          }).pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (cancelledBeforeExecution) return true;

          const slot =
            launchSlot &&
            effect.request.type === "provider-turn.start" &&
            effect.attemptCount === 1 &&
            effect.commandId === `command:restart-resend:${effect.request.runId}`
              ? {
                  ...launchSlot,
                  setResendWaiting: (waiting: boolean) =>
                    retryWhileLocked(
                      outbox.setResendWaiting({ effectId: effect.id, workerId, waiting }),
                    ),
                }
              : launchSlot;
          const execution = executor
            .execute(effect, {
              willRetry: effect.attemptCount < maxAttempts,
              ...(slot && { launchSlot: slot }),
              updateSendAttempt: (update) => outbox.updateSendAttempt(effect, update),
            })
            .pipe(boundExecution(effect), Effect.as("executed" as const));
          const clearCancellation = outbox.clearCancellation(effect.id);
          const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
            Effect.ensuring(
              privateThread ? clearCancellation.pipe(reportPrivateFailure) : clearCancellation,
            ),
          );
          if (Exit.isSuccess(exit) && exit.value === "cancelled") {
            return true;
          }
          if (Exit.isSuccess(exit)) {
            return yield* Effect.gen(function* () {
              const settle = outbox.succeed({ effectId: effect.id, workerId });
              const completed = yield* privateThread ? retryPrivateSettlement(settle) : settle;
              if (!completed) {
                if (yield* wasCancelled(effect.id)) return true;
                return yield* new OrchestrationEffectWorkerError({
                  operation: "complete",
                  effectId: effect.id,
                  cause: "The worker no longer owns the effect lease.",
                });
              }
              return true;
            }).pipe(Effect.onError((cause) => recoverPostSuccessSettlement(effect, cause)));
          }

          const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          const delayMs = Math.min(30_000, 100 * 2 ** Math.max(0, effect.attemptCount - 1));
          if (privateThread) {
            if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt;
            const refusal = isOpenCodePrivateRefusalError(failure) ? failure : undefined;
            const error = refusal?.reason ?? privateCheckFailed;
            const claim = { effectId: effect.id, workerId, error };
            const terminal =
              refusal !== undefined ||
              effect.attemptCount >= maxAttempts ||
              cannotSettleRun(exit.cause);
            yield* Effect.logWarning(error);
            const updated = yield* retryPrivateSettlement(
              terminal ? outbox.fail(claim) : outbox.retry({ ...claim, delayMs }),
            ).pipe(
              Effect.onError((cause) => recoverPrivateClaim(effect, cause, terminal)),
              Effect.flatMap((updated) =>
                updated ? Effect.succeed(true) : wasCancelled(effect.id),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.fail(privateWorkerError("reschedule")),
              ),
            );
            if (!updated) return yield* privateWorkerError("reschedule");
            return true;
          }
          const error = Cause.pretty(exit.cause);
          const nonRetryable = isNonRetryableProviderTurnControlFailure(effect.request.type, error);
          if (effect.request.type !== "provider-runtime.continue") {
            yield* Effect.logWarning("Orchestration effect execution failed", {
              effectId: effect.id,
              effectType: effect.request.type,
              attemptCount: effect.attemptCount,
              nonRetryable,
              error,
            });
          } else if (!Cause.hasInterruptsOnly(exit.cause)) {
            yield* Effect.logWarning("orchestration-v2.restart-continuation.failed", {
              effectId: effect.id,
              threadId: effect.threadId,
              sourceRunId: effect.request.sourceRunId,
              errorTag:
                failure?.cause == null ? causeErrorTag(exit.cause) : errorTag(failure.cause),
              attemptCount: effect.attemptCount,
              willRetry: effect.attemptCount < maxAttempts,
            });
          }
          const updated = nonRetryable
            ? yield* outbox
                .succeed({ effectId: effect.id, workerId })
                .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
            : effect.attemptCount >= maxAttempts &&
                (!ownsStartingRun(effect.request) || cannotSettleRun(exit.cause))
              ? yield* outbox
                  .fail({ effectId: effect.id, workerId, error })
                  .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
              : yield* outbox
                  .retry({
                    effectId: effect.id,
                    workerId,
                    error,
                    delayMs,
                  })
                  .pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (!updated) {
            if (yield* wasCancelled(effect.id)) return true;
            return yield* new OrchestrationEffectWorkerError({
              operation: "reschedule",
              effectId: effect.id,
              cause: "The worker no longer owns the effect lease.",
            });
          }
          return true;
        },
        (claim, effect) =>
          isOpenCodePrivateChildThread(effect.threadId)
            ? claim.pipe(
                Effect.withTracerEnabled(false),
                Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
                Effect.provideService(References.CurrentLogAnnotations, {}),
                filterPrivateLogs,
                Effect.catchCause((cause) => {
                  if (Cause.hasInterrupts(cause)) return Effect.interrupt;
                  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
                  const operation = isOrchestrationEffectWorkerError(error)
                    ? error.operation
                    : "run";
                  return Effect.fail(privateWorkerError(operation));
                }),
              )
            : claim,
      );

      // The worker probes for work repeatedly, including when the outbox is empty.
      const runOnce = Effect.fnUntraced(
        function* ({ launchSlot, ...filter }: ClaimFilter = {}) {
          const claimExit = yield* Effect.exit(outbox.claimNext({ workerId, ...filter }));
          yield* increment(orchestrationEffectClaimsTotal, {
            result: Exit.isFailure(claimExit)
              ? "error"
              : Option.isNone(claimExit.value)
                ? "empty"
                : "claimed",
          });
          if (Exit.isFailure(claimExit)) return yield* Effect.failCause(claimExit.cause);
          const claimed = claimExit.value;
          if (Option.isNone(claimed)) {
            return false;
          }
          return yield* runClaim(claimed.value, launchSlot);
        },
        (effect, _filter?: ClaimFilter) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isOrchestrationEffectWorkerError(cause)
                ? cause
                : new OrchestrationEffectWorkerError({ operation: "run", cause }),
            ),
          ),
      );

      return OrchestrationEffectWorkerV2.of({
        awaitWork: outbox.awaitAvailable,
        runOnce,
        runRecoveryOnce: runOnce({ excludeRestartContinuations: true }),
        // Idle workers poll this; a span per poll would bury useful traces.
        nextClaimableAt: Effect.fnUntraced(
          function* (input) {
            return yield* outbox.nextClaimableAt(input);
          },
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectWorkerError({
                operation: "next-claimable",
                cause,
              }),
          ),
        ),
        drain: Effect.fn("EffectWorker.drain")(function* (maxEffects = Number.MAX_SAFE_INTEGER) {
          let completed = 0;
          while (completed < maxEffects && (yield* runOnce())) {
            completed += 1;
          }
          return completed;
        }),
      });
    }),
  );

export const layer = layerWithOptions();

export interface OrchestrationEffectLaneOptions {
  readonly concurrency: number;
  readonly hardCap: number;
  readonly slotWait: Duration.Duration;
}

export interface OrchestrationEffectDaemonOptions {
  readonly livenessPollIntervalMs?: number;
  readonly lanes?: Partial<
    Record<EffectOutbox.EffectLane, Partial<OrchestrationEffectLaneOptions>>
  >;
}

const DEFAULT_EFFECT_LANE_OPTIONS: Record<EffectOutbox.EffectLane, OrchestrationEffectLaneOptions> =
  {
    control: { concurrency: 8, hardCap: 16, slotWait: Duration.seconds(30) },
    // A provider request can hang indefinitely; release the soft slot sooner while the hard
    // cap bounds this lane's in-flight executions.
    turns: { concurrency: 20, hardCap: 64, slotWait: Duration.seconds(10) },
    // Equal caps keep at most three generations running even after their slots time out.
    titles: { concurrency: 3, hardCap: 3, slotWait: Duration.seconds(30) },
    housekeeping: { concurrency: 4, hardCap: 8, slotWait: Duration.seconds(30) },
  };
const DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS = 30_000;

export const runDaemonWithOptions = (options: OrchestrationEffectDaemonOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* OrchestrationEffectWorkerV2;
      const launches = Option.getOrUndefined(yield* Effect.serviceOption(DelegateLaunches));
      const scope = yield* Effect.scope;
      const requestedLivenessPollIntervalMs =
        options.livenessPollIntervalMs ?? DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      const livenessPollIntervalMs = Number.isFinite(requestedLivenessPollIntervalMs)
        ? Math.max(1, Math.floor(requestedLivenessPollIntervalMs))
        : DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;

      // Each lane owns its own worker pool, hard fiber semaphore, and wakeup queue
      // so slow or wedged effects in one lane cannot starve control or unrelated turns.
      // Long-lived daemon loop: untraced so every worker claim starts its own span cleanly.
      const runLane = Effect.fnUntraced(function* (lane: EffectOutbox.EffectLane) {
        const override = options.lanes?.[lane];
        const config = { ...DEFAULT_EFFECT_LANE_OPTIONS[lane], ...override };
        const hardSemaphore = yield* Semaphore.make(config.hardCap);
        // Parked starts keep a hard permit. Leave room for other providers and a foreground turn.
        const delegateFilter = Effect.fnUntraced(function* (free: number) {
          if (lane !== "turns" || config.hardCap <= 1) return;
          if (free <= 1) return "foreground" as const;
          if (free === 2 && config.hardCap > 2) return launches ? yield* launches.quotaBlocks : [];
        });
        let inFlight = 0;

        const runWorker = Effect.gen(function* () {
          while (true) {
            // Masked so the permit always passes to the forked attempt, which releases it on exit.
            const outcome = yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                yield* restore(hardSemaphore.take(1));
                const free = config.hardCap - inFlight;
                inFlight++;
                const slot = yield* Deferred.make<"worked" | "idle" | "failed">();
                yield* restore(
                  worker
                    .runOnce({
                      lane,
                      delegateFilter: yield* delegateFilter(free),
                      launchSlot:
                        lane === "turns"
                          ? {
                              capacity: Math.max(
                                1,
                                Math.min(config.concurrency, config.hardCap) - 1,
                              ),
                              release: Deferred.succeed(slot, "worked"),
                            }
                          : undefined,
                    })
                    .pipe(
                      Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Orchestration effect worker failed", cause).pipe(
                          Effect.as("failed" as const),
                        ),
                      ),
                    ),
                ).pipe(
                  Effect.onExit((exit) => {
                    inFlight--;
                    return hardSemaphore
                      .release(1)
                      .pipe(
                        Effect.andThen(
                          Deferred.succeed(slot, Exit.isSuccess(exit) ? exit.value : "idle"),
                        ),
                      );
                  }),
                  Effect.forkIn(scope),
                );
                // After this wait the slot claims other work while the execution keeps its running
                // row (which blocks its own thread) and settles it later.
                return yield* restore(
                  Deferred.await(slot).pipe(
                    Effect.timeoutOption(config.slotWait),
                    Effect.map(Option.getOrElse(() => "worked" as const)),
                  ),
                );
              }),
            );

            if (outcome === "worked") {
              yield* Effect.yieldNow;
              continue;
            }
            if (outcome === "failed") {
              // Failed claims can leave overdue rows; cool off instead of rescheduling at the one-millisecond floor.
              yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollIntervalMs)));
              continue;
            }

            const nextClaimableAt = yield* worker
              .nextClaimableAt({
                lane,
                delegateFilter: yield* delegateFilter(config.hardCap - inFlight),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "Failed to read the next orchestration effect deadline",
                    cause,
                  ).pipe(Effect.as(Option.none<DateTime.Utc>())),
                ),
              );
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const sleepMs = Option.match(nextClaimableAt, {
              onNone: () => livenessPollIntervalMs,
              onSome: (availableAt) => {
                const untilAvailable = DateTime.toEpochMillis(availableAt) - now;
                return Math.min(livenessPollIntervalMs, untilAvailable > 0 ? untilAvailable : 25);
              },
            });
            yield* Effect.raceFirst(
              worker.awaitWork(lane).pipe(Effect.as("notified" as const)),
              Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as("scheduled" as const)),
            );
          }
        });

        return yield* Effect.all(
          Array.from({ length: config.concurrency }, () => runWorker),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      });

      return yield* Effect.forEach(EffectOutbox.EFFECT_LANES, runLane, {
        concurrency: "unbounded",
        discard: true,
      });
    }),
  );

export const runDaemon = runDaemonWithOptions();
