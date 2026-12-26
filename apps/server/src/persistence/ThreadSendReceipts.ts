import type { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadSendReceipt } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The server hashes send text with a database-local HMAC key.
import * as NodeCrypto from "node:crypto";

const encodeDigestInput = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);

export const record = Effect.fn("ThreadSendReceipts.record")(function* (input: {
  readonly commandId: CommandId;
  readonly eventSequence: number;
  readonly message: OrchestrationV2ConversationMessage;
  readonly acceptedAt: DateTime.Utc;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { message } = input;
  const [key] = yield* sql<{ readonly key: Uint8Array }>`
    SELECT key FROM g3_thread_send_digest_key WHERE id = 1
  `;
  if (key === undefined) return yield* Effect.die("Missing thread send digest key.");
  const payloadDigest = NodeCrypto.createHmac("sha256", key.key)
    .update(encodeDigestInput([message.threadId, message.id, message.text]))
    .digest("hex");
  const committedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO g3_thread_send_receipts (
      thread_id, message_id, command_id, event_sequence, sender_thread_id,
      sender_environment_id, payload_digest, accepted_at, committed_at
    ) VALUES (
      ${message.threadId}, ${message.id}, ${input.commandId}, ${input.eventSequence},
      ${message.linkedSender?.threadId ?? message.senderThreadId ?? null},
      ${message.linkedSender?.environmentId ?? null}, ${payloadDigest},
      ${DateTime.formatIso(input.acceptedAt)}, ${committedAt}
    )
  `;
});

export const get = Effect.fn("ThreadSendReceipts.get")(function* (
  threadId: ThreadId,
  messageId: MessageId,
) {
  const sql = yield* SqlClient.SqlClient;
  const [receipt] = yield* sql<Omit<OrchestratorMcpThreadSendReceipt, "state" | "consumption">>`
    SELECT command_id AS commandId, event_sequence AS eventSequence,
           sender_thread_id AS senderThreadId, sender_environment_id AS senderEnvironmentId,
           payload_digest AS payloadDigest, accepted_at AS acceptedAt, committed_at AS committedAt
    FROM g3_thread_send_receipts
    WHERE thread_id = ${threadId} AND message_id = ${messageId}
  `;
  return receipt === undefined
    ? null
    : ({ ...receipt, state: "committed", consumption: "unknown" } as const);
});
