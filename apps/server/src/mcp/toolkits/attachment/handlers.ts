import { type ChatAttachment, MessageId, OrchestratorMcpFailure } from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { Tool } from "effect/ai";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as PendingUploadOwners from "../../../assets/PendingUploadOwners.ts";
import * as LogicalMcpRequests from "../../LogicalMcpRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Upload from "../../../assets/AttachmentUpload.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  isThreadManagementError,
  stableCommandId,
  threadManagementFailure,
} from "../../OrchestratorMcpService.ts";
import {
  assertSendableThread,
  dispatchFailure,
  newCommandId,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { AttachmentToolkit } from "./tools.ts";

type AttachmentSendMode = "auto" | "queue";

const attachmentSendIds = Effect.fn("mcp.attachmentSendIds")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  threadId: string,
  requestKey: string | undefined,
  input: Tool.Parameters<typeof AttachmentToolkit.tools.t3_thread_send_attachments>,
  mode: AttachmentSendMode,
) {
  if (requestKey === undefined) {
    const commandId = yield* newCommandId();
    return { commandId, messageId: MessageId.make(commandId) };
  }
  const commandId = stableCommandId({
    scope,
    requestKey,
    operation: "thread-send-attachments",
  });
  // A key identifies one command. Hash the request into its message id before claims replace the upload ids.
  const crypto = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(
    stableStringify(
      mode === "auto"
        ? [commandId, threadId, input.message ?? "", input.attachments]
        : [commandId, threadId, input.message ?? "", input.attachments, mode],
    ),
  );
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return { commandId, messageId: MessageId.make(`message:mcp:attachments:${Hex.encode(digest)}`) };
});

export function resolveAttachmentReferences(
  requested: ReadonlyArray<ChatAttachment>,
  stored: ReadonlyArray<ChatAttachment>,
) {
  const owned = new Map(stored.map((attachment) => [attachment.id, attachment]));
  return Effect.forEach(requested, (attachment) => {
    const canonical = Claims.attachmentIsPendingUpload(attachment)
      ? attachment
      : owned.get(attachment.id);
    return canonical === undefined
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Attachments must be pending uploads or already belong to the target thread.",
          }),
        )
      : Effect.succeed(canonical);
  });
}

export const layer = McpToolAccess.toLayer(
  AttachmentToolkit,
  Effect.gen(function* () {
    const sendToThread = yield* ThreadMessageIntake.makeAttachmentSender;
    const assetSigner = yield* AssetSigner.AssetSigner;
    const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
    const existingLogicalRequests = yield* Effect.serviceOption(
      LogicalMcpRequests.LogicalMcpRequests,
    );
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    const logicalRequests = Option.isSome(existingLogicalRequests)
      ? existingLogicalRequests.value
      : Option.isSome(sql)
        ? yield* LogicalMcpRequests.make.pipe(Effect.provideService(SqlClient.SqlClient, sql.value))
        : undefined;
    return {
      // A pending upload belongs to its caller until a send claims it, so
      // linked callers may stage the uploads their own sends need.
      t3_attachment_prepare_upload: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const result = yield* Upload.issueAttachmentUploadUrl(input.upload).pipe(
              Effect.provideService(AssetSigner.AssetSigner, assetSigner),
              Effect.mapError(unavailable),
            );
            const scope = yield* McpInvocationContext.McpInvocationContext;
            yield* uploadOwners.record(
              result.attachmentId,
              McpInvocationContext.pendingUploadOwner(scope),
            );
            const { origin } = scope;
            return origin === undefined
              ? result
              : { ...result, uploadUrl: `${origin}${result.relativeUrl}` };
          }),
        { linkedCallers: "allowed" },
      ),
      t3_attachment_discard: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            if (
              !uploadOwners.owns(input.attachmentId, McpInvocationContext.pendingUploadOwner(scope))
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Only the caller that prepared a pending upload can discard it.",
              });
            }
            yield* Upload.deletePendingAttachment(input.attachmentId);
            yield* uploadOwners.forget(input.attachmentId);
            return {};
          }),
        { linkedCallers: "allowed" },
      ),
      t3_thread_send_attachments: McpToolAccess.writesThreads(
        (input) => [input.threadId],
        (input) =>
          Effect.gen(function* () {
            const mode: AttachmentSendMode = input.mode ?? "auto";
            const { caller, projection, scope, threads } = yield* readThread(
              input.threadId,
              ["messages"],
              input.logicalRequestId !== undefined ||
                input.attachments.every(Claims.attachmentIsPendingUpload)
                ? { messageIds: [] }
                : undefined,
            );
            yield* assertSendableThread(projection.thread, caller?.id);

            const dispatch = Effect.fn("mcp.dispatchAttachmentSend")(function* (
              requestScope: McpInvocationContext.McpInvocationScope,
              requestKey: string | undefined,
              storedAttachments?: ReadonlyArray<ChatAttachment>,
              allowArchivedReplay = false,
            ) {
              const { commandId, messageId } = yield* attachmentSendIds(
                requestScope,
                projection.thread.id,
                requestKey,
                input,
                mode,
              );
              if (projection.thread.archivedAt !== null) {
                const isAcceptedLogicalReplay =
                  allowArchivedReplay &&
                  requestKey !== undefined &&
                  logicalRequests !== undefined &&
                  (yield* logicalRequests.commandReceiptStatus(commandId)) === "accepted";
                if (!isAcceptedLogicalReplay)
                  return yield* new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Unarchive the target thread before sending attachments.",
                  });
              }
              const ownedAttachments =
                storedAttachments ??
                (input.attachments.every(Claims.attachmentIsPendingUpload)
                  ? []
                  : (yield* threads
                      .getProjectThreadRecords(
                        { projectId: projection.thread.projectId, threadId: projection.thread.id },
                        ["messages"],
                      )
                      .pipe(Effect.mapError(unavailable))).messages.flatMap(
                      (message) => message.attachments,
                    ));
              const attachments = yield* resolveAttachmentReferences(
                input.attachments,
                ownedAttachments,
              );
              const result = yield* sendToThread({
                retryable: requestKey !== undefined,
                projectId: projection.thread.projectId,
                threadId: projection.thread.id,
                commandId,
                messageId,
                ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                text: input.message ?? "",
                attachments,
                mode,
                createdBy: "agent",
                creationSource: "mcp",
              }).pipe(
                Effect.mapError((error) => {
                  switch (error._tag) {
                    case "AttachmentSendConflictError":
                      return new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: error.message,
                      });
                    case "AttachmentClaimError":
                    case "AttachmentSendReplayError":
                      return new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: error.message,
                      });
                    case "OrchestratorCommandPreviouslyRejectedError":
                      return new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: error.detail,
                      });
                    default:
                      return isThreadManagementError(error)
                        ? threadManagementFailure(error)
                        : dispatchFailure(error);
                  }
                }),
              );
              return {
                threadId: projection.thread.id,
                messageId,
                runId: result.run.id,
                status: result.run.status,
              };
            });

            if (input.logicalRequestId === undefined) {
              if (projection.thread.archivedAt !== null)
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Unarchive the target thread before sending attachments.",
                });
              return yield* dispatch(
                scope,
                input.clientRequestId,
                projection.messages.flatMap((message) => message.attachments),
              );
            }
            if (logicalRequests === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to access the logical MCP request receipt.",
              });
            }
            const logicalScope = {
              ...scope,
              requestNamespace: LogicalMcpRequests.LOGICAL_REQUEST_NAMESPACE,
            };
            return yield* logicalRequests.run(
              [
                scope.environmentId,
                "thread-send-attachments",
                ...McpInvocationContext.logicalRequestOwner(scope),
                input.logicalRequestId,
              ],
              {
                threadId: projection.thread.id,
                message: input.message ?? "",
                attachments: input.attachments,
                mode,
              },
              AttachmentToolkit.tools.t3_thread_send_attachments.successSchema,
              (key) => dispatch(logicalScope, key, undefined, true),
              {
                canReleaseOnFailure: (key) =>
                  logicalRequests.commandDidNotCommit(
                    stableCommandId({
                      scope: logicalScope,
                      requestKey: key,
                      operation: "thread-send-attachments",
                    }),
                  ),
                canRotateRejected: (key) =>
                  logicalRequests
                    .commandReceiptStatus(
                      stableCommandId({
                        scope: logicalScope,
                        requestKey: key,
                        operation: "thread-send-attachments",
                      }),
                    )
                    .pipe(Effect.map((status) => status === "rejected")),
              },
            );
          }),
      ),
    };
  }),
);
