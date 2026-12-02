import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_message_attachments (
      attachment_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (attachment_id, message_id)
    ) WITHOUT ROWID
  `;
  // Upload IDs are unique. Keep the claim through unlink failures and outbox retries.
  yield* sql`
    CREATE TABLE orchestration_v2_attachment_cleanup_claims (
      attachment_id TEXT PRIMARY KEY NOT NULL
    ) WITHOUT ROWID
  `;

  const attachments = (payload: Statement.Fragment) => sql`
    CASE WHEN json_valid(${payload}) THEN ${payload} -> '$.attachments' END
  `;
  const attachmentEntries = (payload: Statement.Fragment) => sql`
    json_each(${attachments(payload)}) AS attachment
    CROSS JOIN json_each(CASE WHEN attachment.type = 'object' THEN attachment.value END) AS entry
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_message_attachments (attachment_id, message_id)
    SELECT DISTINCT entry.value, message.message_id
    FROM orchestration_v2_projection_messages AS message,
      ${attachmentEntries(sql`message.payload_json`)}
    WHERE entry.key = 'id' AND entry.type = 'text'
  `;

  // Projection replay and purging write message rows directly.
  const oldAttachments = attachments(sql`old.payload_json`);
  const newAttachments = attachments(sql`new.payload_json`);
  const insertReferences = sql`
    INSERT INTO orchestration_v2_projection_message_attachments (attachment_id, message_id)
    SELECT DISTINCT entry.value, new.message_id
    FROM ${attachmentEntries(sql`new.payload_json`)}
    WHERE entry.key = 'id' AND entry.type = 'text'
  `;
  const deleteReferences = sql`
    DELETE FROM orchestration_v2_projection_message_attachments
    WHERE message_id = old.message_id
      AND attachment_id IN (
        SELECT entry.value FROM ${attachmentEntries(sql`old.payload_json`)}
        WHERE entry.key = 'id' AND entry.type = 'text'
      )
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_message_attachments_insert
    AFTER INSERT ON orchestration_v2_projection_messages
    BEGIN
      ${insertReferences};
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_message_attachments_update
    AFTER UPDATE OF payload_json, message_id ON orchestration_v2_projection_messages
    WHEN ${oldAttachments} IS NOT ${newAttachments}
      OR old.message_id IS NOT new.message_id
    BEGIN
      ${deleteReferences};
      ${insertReferences};
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_message_attachments_delete
    AFTER DELETE ON orchestration_v2_projection_messages
    BEGIN
      ${deleteReferences};
    END
  `;
});
