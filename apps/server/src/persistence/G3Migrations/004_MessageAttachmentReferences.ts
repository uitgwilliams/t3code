import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_message_attachments (
      attachment_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (attachment_id, message_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_message_attachments (attachment_id, message_id)
    SELECT DISTINCT json_extract(attachment.value, '$.id'), message.message_id
    FROM orchestration_v2_projection_messages AS message,
      json_each(message.payload_json, '$.attachments') AS attachment
    WHERE json_type(attachment.value, '$.id') = 'text'
  `;

  // Projection replay and purging write message rows directly.
  const insertReferences = sql`
    INSERT INTO orchestration_v2_projection_message_attachments (attachment_id, message_id)
    SELECT DISTINCT json_extract(attachment.value, '$.id'), new.message_id
    FROM json_each(new.payload_json, '$.attachments') AS attachment
    WHERE json_type(attachment.value, '$.id') = 'text'
  `;
  const deleteReferences = sql`
    DELETE FROM orchestration_v2_projection_message_attachments
    WHERE message_id = old.message_id
      AND attachment_id IN (
        SELECT json_extract(attachment.value, '$.id')
        FROM json_each(old.payload_json, '$.attachments') AS attachment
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
    WHEN json_extract(old.payload_json, '$.attachments')
      IS NOT json_extract(new.payload_json, '$.attachments')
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
