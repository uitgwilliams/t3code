import * as KeyedLock from "@t3tools/shared/KeyedLock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash accepted files incrementally.
import * as NodeCrypto from "node:crypto";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  AuthProvidersManageScope,
  type ChatAttachment,
  type CommandId,
  type OrchestrationV2Command,
  type OrchestrationV2RunStatus,
  type RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { extractedTextPath } from "../attachmentPaths.ts";
import * as Stream from "effect/Stream";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";

import * as AttachmentClaims from "./AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import { SWITCH_COMMAND_ID_PREFIX } from "./SwitchFence.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { UserInputBeforeAttachments } from "./UserInputProvenance.ts";

const attachmentDigests = Effect.fn("ThreadMessageIntake.attachmentDigests")(function* (
  threadId: string | undefined,
  attachments: ReadonlyArray<ChatAttachment>,
) {
  const digests = new Map<string, string>();
  const context = yield* Orchestrator.AuthenticatedInput;
  if (context?.status !== "verified" || attachments.length === 0 || threadId === undefined)
    return digests;
  const segment = toSafeThreadAttachmentSegment(threadId);
  if (segment === null) return digests;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  for (const attachment of attachments) {
    if (parseThreadSegmentFromAttachmentId(attachment.id) !== segment) continue;
    const key = Orchestrator.acceptedAttachmentKey(attachment);
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (path === null || digests.has(key)) continue;
    const digest = yield* fileSystem.stream(path, { bytesToRead: attachment.sizeBytes + 1 }).pipe(
      Stream.runFold(
        () => ({ hash: NodeCrypto.createHash("sha256"), length: 0 }),
        (state, chunk) => {
          state.hash.update(chunk);
          state.length += chunk.length;
          return state;
        },
      ),
      Effect.map(({ hash, length }) =>
        length === attachment.sizeBytes ? hash.digest("hex") : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
    if (digest !== undefined) digests.set(key, digest);
  }
  return digests;
});

// These failures precede commitCommand; generic dispatch errors can follow commits and remain ambiguous.
function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorThreadAlreadyExistsError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadMovedError":
    case "OrchestratorThreadAboveModeLimitError":
    case "OrchestratorProviderSelectionBusyError":
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "OrchestratorSteerBlockedByQuestionError":
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
}
const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);

const releaseUnusedClaims = Effect.fn("ThreadMessageIntake.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;
  const retained = new Set(
    accepted.flatMap((attachment) => {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      return path ? [path, extractedTextPath(path)] : [];
    }),
  );
  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

/**
 * A guest message goes out with the files the guest attached, never ones a client names. They
 * are already the thread's attachments. A message no longer waiting gets none; the orchestrator
 * then refuses or replays the send.
 */
const withGuestAttachments = Effect.fn("ThreadMessageIntake.withGuestAttachments")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  if (command.guestMessageId === undefined) return command;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { threadId } = command;
  const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
    // Record reads include deleted threads. Keep the snapshot's not-found error for them.
    Effect.filterOrFail(
      ({ thread }) => thread.deletedAt === null,
      () =>
        new Orchestrator.OrchestratorProjectionError({
          threadId,
          cause: new ProjectionStoreThreadNotFoundError({ threadId }),
        }),
    ),
    Effect.mapError(
      (cause) =>
        new AttachmentClaims.AttachmentClaimError({
          message: "Failed to read the guest message.",
          cause,
        }),
    ),
  );
  const message = thread.guestShare?.messages.find(
    (candidate) => candidate.id === command.guestMessageId && candidate.status === "pending",
  );
  return { ...command, attachments: message?.attachments ?? [] };
});

/**
 * For a caller without `providers:manage`. An edit that omits `attachments` keeps the queued
 * ones, so `/logout` signs out only when the queued message has none. The edit goes on with
 * the files read here, so an edit racing this one cannot strip them afterwards.
 */
export const withQueuedAttachmentsOnSignOutText = Effect.fn(
  "ThreadMessageIntake.withQueuedAttachmentsOnSignOutText",
)(function* (command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>) {
  if (
    command.attachments !== undefined ||
    !isProviderSignOutPrompt({ text: command.text, attachments: [] })
  ) {
    return command;
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A retry of an accepted edit replays its receipt, even after its run left the queue.
  if (yield* threads.hasReceipt(command.commandId)) return command;
  const { runs } = yield* threads.getThreadRecords(command.threadId, ["runs"], {
    runIds: [command.runId],
  });
  const queuedRun = runs.find((run) => run.id === command.runId && run.status === "queued");
  const attachments =
    queuedRun === undefined
      ? []
      : ((yield* threads.getMessagesById(command.threadId, [queuedRun.userMessageId])).get(
          queuedRun.userMessageId,
        )?.attachments ?? []);
  if (attachments.length === 0) return yield* rpcAuthorizationError(AuthProvidersManageScope);
  return { ...command, attachments };
});

/**
 * `sender.managesProviders` is whether the caller holds `providers:manage`. RPC authorization
 * has already checked every command whose payload shows a provider sign-out; a queued edit
 * that keeps its attachments is the one case decided here.
 */
export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  incoming: OrchestrationV2Command,
  sender: { readonly managesProviders: boolean },
) {
  if (incoming.commandId.startsWith(SWITCH_COMMAND_ID_PREFIX)) {
    return yield* new Orchestrator.OrchestratorCommandRejectedError({
      commandId: incoming.commandId,
      commandType: incoming.type,
      cause: "Command IDs beginning with switch: are reserved for fenced switches.",
    });
  }
  if (incoming.type === "prepared-run.retry") {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    return yield* launches.retryPreparation(incoming);
  }
  const command =
    incoming.type === "message.dispatch"
      ? yield* withGuestAttachments(incoming)
      : incoming.type === "queued-run.edit" && !sender.managesProviders
        ? yield* withQueuedAttachmentsOnSignOutText(incoming)
        : incoming;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (command.type === "runtime-request.respond" && command.attachmentsByQuestionId) {
    const config = yield* ServerConfig.ServerConfig;
    const incomingByQuestionId = command.attachmentsByQuestionId;
    yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    const claimedPaths: string[] = [];
    const prepared = yield* Effect.gen(function* () {
      const attachmentsByQuestionId: import("@t3tools/contracts").UserInputAttachments = {};
      for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: command.threadId,
          attachments,
        });
        claimedPaths.push(...claimed.claimedPaths);
        Object.defineProperty(attachmentsByQuestionId, questionId, {
          value: claimed.attachments,
          enumerable: true,
        });
      }
      // An answer by message carries its files as message attachments, not paths in its text.
      const { runtimeRequests } = yield* threads
        .getThreadRecords(command.threadId, ["runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AttachmentClaims.AttachmentClaimError({
                message: "Failed to read the question.",
                cause,
              }),
          ),
        );
      const answersByMessage =
        runtimeRequests.find((request) => request.id === command.requestId)?.responseCapability
          .type === "message";
      const answers = answersByMessage
        ? (command.answers ?? {})
        : yield* appendUserInputAttachmentPaths({
            answers: command.answers ?? {},
            attachmentsByQuestionId,
            attachmentsDir: config.attachmentsDir,
          }).pipe(
            Effect.mapError(
              (cause) => new AttachmentClaims.AttachmentClaimError({ message: cause.issue }),
            ),
          );
      return { answers, attachmentsByQuestionId };
    }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));
    const digests = yield* attachmentDigests(
      command.threadId,
      Object.values(prepared.attachmentsByQuestionId).flat(),
    ).pipe(Effect.onInterrupt(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));
    return yield* threads
      .dispatch({
        ...command,
        answers: prepared.answers,
        attachmentsByQuestionId: prepared.attachmentsByQuestionId,
      })
      .pipe(
        Effect.provideService(UserInputBeforeAttachments, command.answers ?? {}),
        Effect.provideService(Orchestrator.AcceptedAttachmentDigests, digests),
        Effect.tap((result) => {
          // Replayed receipts refer to the first answer; release this attempt's unused copies only with a resolved item.
          // Missing questionAnswer means no accepted attachments; missing resolution leaves delivery ambiguous.
          const answeredItems = result.storedEvents.flatMap(({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_input_request" &&
            event.payload.requestId === command.requestId
              ? [event.payload]
              : [],
          );
          return answeredItems.length > 0
            ? releaseUnusedClaims(
                claimedPaths,
                answeredItems.flatMap((item) =>
                  item.questionAnswer === undefined
                    ? []
                    : Object.values(item.questionAnswer.attachmentsByQuestionId).flat(),
                ),
              )
            : Effect.void;
        }),
        Effect.tapError((error) =>
          dispatchWasNotAccepted(error)
            ? AttachmentClaims.releaseClaimedAttachments(claimedPaths)
            : Effect.void,
        ),
      );
  }
  if (
    command.type !== "message.dispatch" &&
    (command.type !== "queued-run.edit" || command.attachments === undefined)
  )
    return yield* threads.dispatch(command);
  // An accepted edit's retry replays its receipt even if a later cleanup removed its files.
  if (command.type === "queued-run.edit" && !(yield* threads.hasReceipt(command.commandId))) {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    // A stale view can keep a file that another client's edit dropped and deleted.
    for (const attachment of command.attachments ?? []) {
      if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (
        path !== null &&
        !(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* new AttachmentClaims.AttachmentClaimError({
          message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
        });
      }
    }
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: command.threadId,
    attachments: command.attachments ?? [],
  });
  const digests =
    command.type === "message.dispatch"
      ? yield* attachmentDigests(command.threadId, claimed.attachments).pipe(
          Effect.onInterrupt(() =>
            AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths),
          ),
        )
      : undefined;
  return yield* threads
    .dispatch({
      ...command,
      attachments: claimed.attachments,
      ...(command.context
        ? {
            context: remapComposerContextAttachments(
              command.context,
              command.attachments ?? [],
              claimed.attachments,
            ),
          }
        : {}),
    })
    .pipe(
      Effect.provideService(Orchestrator.AcceptedAttachmentDigests, digests),
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.storedEvents.flatMap(({ event }) =>
            event.type === "message.updated" ? event.payload.attachments : [],
          ),
        ),
      ),
      Effect.tapError((error) =>
        dispatchWasNotAccepted(error)
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void,
      ),
    );
});

class AttachmentSendConflictError extends Schema.TaggedError<AttachmentSendConflictError>()(
  "AttachmentSendConflictError",
  {},
) {
  override get message(): string {
    return "This clientRequestId was already used for another send. Use a new key for a new message.";
  }
}

class AttachmentSendReplayError extends Schema.TaggedError<AttachmentSendReplayError>()(
  "AttachmentSendReplayError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);
  return yield* threads.sendToThread({ ...input, attachments: claimed.attachments }).pipe(
    Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

export const makeAttachmentSender = Effect.gen(function* () {
  const sends = yield* KeyedLock.make<CommandId>();
  const receiptRepoOption = yield* Effect.serviceOption(
    OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
  );
  const receiptStoreOption = yield* Effect.serviceOption(CommandReceiptStore.CommandReceiptStoreV2);
  const orchestrationEventStoreOption = yield* Effect.serviceOption(
    OrchestrationEventStore.OrchestrationEventStore,
  );
  const eventStoreOption = yield* Effect.serviceOption(EventStore.EventStoreV2);
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);

  // Production exports OrchestrationCommandReceipts and OrchestrationEventStore via layerEventInfrastructure;
  // fall back to building them over SqlClient for isolated layers that provide neither wrapper.
  const receiptRepo = Option.isSome(receiptRepoOption)
    ? receiptRepoOption.value
    : Option.isNone(receiptStoreOption) && Option.isSome(sqlOption)
      ? Context.get(
          yield* Layer.build(OrchestrationCommandReceipts.layer).pipe(
            Effect.provideService(SqlClient.SqlClient, sqlOption.value),
          ),
          OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
        )
      : undefined;

  const orchestrationEventStore = Option.isSome(orchestrationEventStoreOption)
    ? orchestrationEventStoreOption.value
    : Option.isNone(eventStoreOption) && Option.isSome(sqlOption)
      ? Context.get(
          yield* Layer.build(OrchestrationEventStore.layer).pipe(
            Effect.provideService(SqlClient.SqlClient, sqlOption.value),
          ),
          OrchestrationEventStore.OrchestrationEventStore,
        )
      : undefined;

  const readReceipt = Effect.fn("ThreadMessageIntake.readAttachmentReceipt")(function* (
    commandId: CommandId,
  ) {
    const failed = (cause: unknown) =>
      new AttachmentSendReplayError({
        message: "Unable to read the attachment send receipt.",
        cause,
      });
    if (receiptRepo !== undefined) {
      return yield* receiptRepo.getByCommandId({ commandId }).pipe(
        Effect.map(
          Option.map((receipt) => ({
            status: receipt.status,
            error: receipt.error,
          })),
        ),
        Effect.mapError(failed),
      );
    }
    if (Option.isSome(receiptStoreOption)) {
      return yield* receiptStoreOption.value.getByCommandId(commandId).pipe(
        Effect.map(
          Option.map((receipt) => ({
            status: receipt.status,
            error: receipt.error,
          })),
        ),
        Effect.mapError(failed),
      );
    }
    return yield* failed("Receipt storage is unavailable.");
  });

  const readCommandEvents = Effect.fn("ThreadMessageIntake.readAttachmentCommandEvents")(function* (
    commandId: CommandId,
  ) {
    const failed = (cause: unknown) =>
      new AttachmentSendReplayError({
        message: "Unable to read the accepted attachment send events.",
        cause,
      });
    if (orchestrationEventStore !== undefined) {
      return yield* orchestrationEventStore
        .readAgentEvents({ commandId })
        .pipe(Stream.runCollect, Effect.mapError(failed));
    }
    if (Option.isSome(eventStoreOption)) {
      return yield* eventStoreOption.value
        .readByCommandId({ commandId })
        .pipe(Stream.runCollect, Effect.mapError(failed));
    }
    return yield* failed("Command event storage is unavailable.");
  });

  return Effect.fn("ThreadMessageIntake.sendAttachments")(function* ({
    retryable,
    ...input
  }: ThreadManagement.ThreadManagementSendInput & { readonly retryable: boolean }) {
    if (!retryable) return yield* sendToThread(input);
    // Claims happen before dispatch takes the thread lock. Only the first call needs the pending files.
    return yield* sends.withLock(
      input.commandId,
      Effect.gen(function* () {
        const receipt = yield* readReceipt(input.commandId);
        if (Option.isNone(receipt)) return yield* sendToThread(input);
        if (receipt.value.status === "rejected") {
          return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
            commandId: input.commandId,
            commandType: "message.dispatch",
            detail: receipt.value.error ?? "Previously rejected.",
          });
        }
        const stored = yield* readCommandEvents(input.commandId);
        if (stored.length === 0) {
          return yield* new AttachmentSendReplayError({
            message: "Unable to reconstruct the accepted attachment send receipt.",
          });
        }
        let messageRunId: RunId | null | undefined;
        for (const { event } of stored) {
          if (
            event.type === "message.updated" &&
            event.threadId === input.threadId &&
            event.payload.id === input.messageId
          ) {
            messageRunId = event.payload.runId;
          }
        }
        if (messageRunId === undefined) return yield* new AttachmentSendConflictError();
        if (messageRunId === null) {
          return yield* new AttachmentSendReplayError({
            message: "Unable to reconstruct the accepted attachment send receipt.",
          });
        }
        let status: OrchestrationV2RunStatus | undefined;
        for (const { event } of stored) {
          if (
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.id === messageRunId
          ) {
            status = event.payload.status;
          }
        }
        if (status === undefined) {
          const steered = stored.some(
            ({ event }) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "user_message" &&
              event.payload.messageId === input.messageId &&
              event.payload.inputIntent === "steer",
          );
          if (steered) status = "running";
        }
        if (status === undefined) {
          return yield* new AttachmentSendReplayError({
            message: "Unable to reconstruct the accepted attachment send receipt.",
          });
        }
        return { run: { id: messageRunId, status } };
      }),
    );
  });
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  yield* AttachmentClaims.validateAttachmentLimits(input.initialMessage?.attachments ?? []);
  if (!input.initialMessage?.attachments.some(AttachmentClaims.attachmentIsPendingUpload)) {
    const digests = yield* attachmentDigests(
      input.threadId,
      input.initialMessage?.attachments ?? [],
    );
    return yield* launches
      .launch(input)
      .pipe(Effect.provideService(Orchestrator.AcceptedAttachmentDigests, digests));
  }
  if (input.threadId === undefined) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Uploaded attachments need a thread id at launch.",
    });
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: input.threadId,
    attachments: input.initialMessage.attachments,
  });
  const digests = yield* attachmentDigests(input.threadId, claimed.attachments).pipe(
    Effect.onInterrupt(() => AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)),
  );
  return yield* launches
    .launch({
      ...input,
      initialMessage: {
        ...input.initialMessage,
        attachments: claimed.attachments,
        ...(input.initialMessage.context
          ? {
              context: remapComposerContextAttachments(
                input.initialMessage.context,
                input.initialMessage.attachments,
                claimed.attachments,
              ),
            }
          : {}),
      },
    })
    .pipe(
      Effect.provideService(Orchestrator.AcceptedAttachmentDigests, digests),
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.projection.messages.flatMap((message) => message.attachments),
        ),
      ),
      Effect.tapError((error) => {
        if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
          return AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths);
        }
        // Project/receipt reads precede dispatch; create-thread errors can wrap post-message reads and prove nothing alone.
        const notAccepted =
          error.operation === "resolve-project" ||
          error.operation === "read-receipt" ||
          ((error.operation === "create-thread" || error.operation === "dispatch-message") &&
            (isOrchestratorError(error.cause) || isThreadManagementError(error.cause)) &&
            // Projection errors under create-thread can occur after the message commit.
            (error.operation !== "create-thread" ||
              error.cause._tag !== "OrchestratorProjectionError") &&
            dispatchWasNotAccepted(error.cause));
        return notAccepted
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void;
      }),
    );
});
