import { OrchestrationV2TurnItemJson } from "@t3tools/contracts/orchestrationV2";
import type { ToolOutputRetention } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  TOOL_OUTPUT_EXPIRY_BATCH_BYTES,
  TOOL_OUTPUT_EXPIRY_BATCH_ITEMS,
  type EventSinkV2Shape,
} from "./EventSink.ts";
import { eligibleRetentionOutputBytes, scanStepRetention } from "./StepRetentionPreview.ts";

const decodeItem = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2TurnItemJson));

export const expireOldToolOutput = Effect.fn("StepRetention.expireOldToolOutput")(function* (
  sql: SqlClient.SqlClient,
  sink: Pick<EventSinkV2Shape, "expireToolOutput">,
  options: ToolOutputRetention,
  enabled: () => boolean,
  betweenPages: Effect.Effect<void> = Effect.void,
) {
  if (!enabled()) return 0;
  let expired = 0;
  yield* scanStepRetention(
    sql,
    options,
    (threadId, candidates, cutoff, toolNames) =>
      Effect.gen(function* () {
        const outputBytesForItem = eligibleRetentionOutputBytes(
          sql,
          cutoff,
          toolNames,
          options.includeStructuredCuResults,
        );
        let batch: Array<Parameters<EventSinkV2Shape["expireToolOutput"]>[0]["items"][number]> = [];
        let bytes = 0;
        const commit = () =>
          sink.expireToolOutput({ ...options, threadId, cutoff, toolNames, items: batch, enabled });
        for (const candidate of candidates) {
          if (!enabled()) return;
          if (
            batch.length >= TOOL_OUTPUT_EXPIRY_BATCH_ITEMS ||
            (batch.length > 0 && bytes + candidate.payload_bytes > TOOL_OUTPUT_EXPIRY_BATCH_BYTES)
          ) {
            expired += yield* commit();
            batch = [];
            bytes = 0;
            yield* betweenPages;
            if (!enabled()) return;
          }
          // Read only payloads measured by the metadata scan. A growing item waits for the next pass.
          const [current] = yield* sql<{ readonly payload_json: string }>`
          SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
          WHERE item.turn_item_id = ${candidate.turn_item_id} AND item.thread_id = ${threadId}
            AND item.ordinal = ${candidate.ordinal}
            AND octet_length(item.payload_json) <= ${candidate.payload_bytes}
            AND (${outputBytesForItem}) IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
          if (!current) continue;
          const decoded = decodeItem(current.payload_json);
          if (Option.isNone(decoded)) continue;
          const item = decoded.value;
          if (
            item.id !== candidate.turn_item_id ||
            item.threadId !== threadId ||
            item.ordinal !== candidate.ordinal
          )
            continue;
          batch.push({ item, originalJson: current.payload_json });
          bytes += Buffer.byteLength(current.payload_json);
        }
        if (batch.length > 0 && enabled()) expired += yield* commit();
      }),
    betweenPages,
  );
  return expired;
});
