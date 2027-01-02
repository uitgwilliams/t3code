import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Store from "./OpenCodePrivateAdmissionStore.ts";

const commandId = CommandId.make("command:opencode-private:delegate-task:key1");
const second = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make("command:opencode-private:delegate-task:key2"),
});

const rec: Store.OpenCodePrivateAdmissionRecord = {
  admissionId: "a".repeat(32),
  receiptKey: "c7f7b3e9d58d927a0fb3a0ea4197afe7c8ee6262f89c5f266fc0311394f4ad47",
  threadId: IdAllocator.derive.delegatedTaskThread({ commandId }),
  commandId,
  projectId: ProjectId.make("project-example"),
  callerThreadId: ThreadId.make("thread:example-caller"),
  taskSha256: "0f9dad047a311c01f25ee74ce3f3ab5fb72b1b872fc2ab423d7660d72a86e012",
  baseCommit: "c".repeat(40),
  selectionJson: '{"instanceId":"opencode","model":"opencode-go/deepseek-v4.1-flash","options":[]}',
  requestedTargetSha256: "e".repeat(64),
  policySha256: "7d80d28d344b235ce01409f308aac464c8b2640d4f1b345585aff4381edc43b2",
  claims: ["src/Label.tsx", "src/label.ts"],
  expiresAt: "2027-02-01T18:00:00.000Z",
  createdAt: 1_801_494_060_000,
};

const testLayer = Store.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect("inserts, finds by key/thread, rejects duplicates, and survives thread deletion", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const store = yield* Store.OpenCodePrivateAdmissionStore;
    assert.isTrue(Option.isNone(yield* store.findByReceiptKey(rec.receiptKey)));
    assert.isTrue(Option.isNone(yield* store.findByThreadId(rec.threadId)));
    yield* store.insert(rec);
    assert.deepStrictEqual(Option.getOrThrow(yield* store.findByReceiptKey(rec.receiptKey)), rec);
    assert.deepStrictEqual(Option.getOrThrow(yield* store.findByThreadId(rec.threadId)), rec);
    for (const dup of [
      { ...rec, receiptKey: "k2", threadId: second, commandId: CommandId.make("c2") },
      {
        ...rec,
        admissionId: "b".repeat(32),
        threadId: second,
        commandId: CommandId.make("c2"),
      },
      { ...rec, admissionId: "c".repeat(32), receiptKey: "k3", commandId: CommandId.make("c3") },
      { ...rec, admissionId: "d".repeat(32), receiptKey: "k4", threadId: second },
    ]) {
      assert.strictEqual(
        (yield* store.insert(dup).pipe(Effect.flip))._tag,
        "OpenCodePrivateAdmissionDuplicateError",
      );
    }
    yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (${rec.threadId}, ${rec.projectId}, 'OpenCode private task', 'opencode', 'full-access', 'default', NULL, '2027-02-01T15:01:00.000Z', '2027-02-01T15:01:00.000Z', NULL, NULL, '{}')`;
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${rec.threadId}`;
    assert.deepStrictEqual(Option.getOrThrow(yield* store.findByThreadId(rec.threadId)), rec);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("rejects admissions for a thread without the private prefix", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const store = yield* Store.OpenCodePrivateAdmissionStore;
    const threadId = ThreadId.make("thread:ordinary");
    const error = yield* store.insert({ ...rec, threadId }).pipe(Effect.flip);
    assert.strictEqual(error._tag, "OpenCodePrivateAdmissionStoreError");
    assert.isTrue(Option.isNone(yield* store.findByThreadId(threadId)));
  }).pipe(Effect.provide(testLayer)),
);
