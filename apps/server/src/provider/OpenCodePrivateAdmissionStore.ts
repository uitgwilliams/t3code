import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isOpenCodePrivateChildThread } from "./OpenCodePrivateAdmission.ts";

export interface OpenCodePrivateAdmissionRecord {
  readonly admissionId: string;
  readonly receiptKey: string;
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly callerThreadId: ThreadId;
  readonly taskSha256: string;
  readonly baseCommit: string;
  readonly selectionJson: string;
  readonly requestedTargetSha256: string;
  readonly policySha256: string;
  readonly claims: ReadonlyArray<string>;
  readonly expiresAt: string;
  readonly createdAt: number;
}

export class OpenCodePrivateAdmissionDuplicateError extends Schema.TaggedError<OpenCodePrivateAdmissionDuplicateError>()(
  "OpenCodePrivateAdmissionDuplicateError",
  {},
) {}

const StoreOp = Schema.Literals(["find-by-receipt-key", "find-by-thread-id", "insert"]);
export class OpenCodePrivateAdmissionStoreError extends Schema.TaggedError<OpenCodePrivateAdmissionStoreError>()(
  "OpenCodePrivateAdmissionStoreError",
  { operation: StoreOp, cause: Schema.Defect() },
) {}

type Read = Effect.Effect<
  Option.Option<OpenCodePrivateAdmissionRecord>,
  OpenCodePrivateAdmissionStoreError
>;
export class OpenCodePrivateAdmissionStore extends Context.Service<
  OpenCodePrivateAdmissionStore,
  {
    readonly findByReceiptKey: (receiptKey: string) => Read;
    readonly findByThreadId: (threadId: ThreadId) => Read;
    readonly insert: (
      record: OpenCodePrivateAdmissionRecord,
    ) => Effect.Effect<
      void,
      OpenCodePrivateAdmissionDuplicateError | OpenCodePrivateAdmissionStoreError
    >;
  }
>()("t3/provider/OpenCodePrivateAdmissionStore") {}

type Row = Omit<OpenCodePrivateAdmissionRecord, "claims"> & { readonly claimsJson: string };
const ClaimsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeClaims = Schema.decodeUnknownOption(ClaimsJson);
const encodeClaims = Schema.encodeEffect(ClaimsJson);
const storeError = (operation: typeof StoreOp.Type) => (cause: unknown) =>
  new OpenCodePrivateAdmissionStoreError({ operation, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const select = (
    op: "find-by-receipt-key" | "find-by-thread-id",
    col: "receipt_key" | "thread_id",
    val: string,
  ) =>
    sql<Row>`
      SELECT admission_id AS admissionId, receipt_key AS receiptKey, thread_id AS threadId,
        command_id AS commandId, project_id AS projectId, caller_thread_id AS callerThreadId,
        task_sha256 AS taskSha256, base_commit AS baseCommit, selection_json AS selectionJson,
        requested_target_sha256 AS requestedTargetSha256,
        policy_sha256 AS policySha256, claims_json AS claimsJson, expires_at AS expiresAt, created_at AS createdAt
      FROM g3_opencode_private_admissions WHERE ${sql(col)} = ${val}
    `.pipe(
      Effect.mapError(storeError(op)),
      Effect.flatMap(([row]) => {
        if (row === undefined) return Effect.succeedNone;
        const { claimsJson, ...rest } = row;
        const claims = decodeClaims(claimsJson);
        return Option.isNone(claims)
          ? Effect.fail(storeError(op)("bad claims"))
          : Effect.succeedSome<OpenCodePrivateAdmissionRecord>({ ...rest, claims: claims.value });
      }),
    );

  return OpenCodePrivateAdmissionStore.of({
    findByReceiptKey: Effect.fn("OpenCodePrivateAdmissionStore.findByReceiptKey")((k: string) =>
      select("find-by-receipt-key", "receipt_key", k),
    ),
    findByThreadId: Effect.fn("OpenCodePrivateAdmissionStore.findByThreadId")((id: ThreadId) =>
      select("find-by-thread-id", "thread_id", id),
    ),
    insert: Effect.fn("OpenCodePrivateAdmissionStore.insert")(function* (
      r: OpenCodePrivateAdmissionRecord,
    ) {
      if (!isOpenCodePrivateChildThread(r.threadId))
        return yield* storeError("insert")("private-check-failed");
      const claimsJson = yield* encodeClaims(r.claims).pipe(Effect.mapError(storeError("insert")));
      const rows = yield* sql<{ readonly admission_id: string }>`
        INSERT INTO g3_opencode_private_admissions (
          admission_id, receipt_key, thread_id, command_id, project_id, caller_thread_id,
          task_sha256, base_commit, selection_json, requested_target_sha256,
          policy_sha256, claims_json, expires_at, created_at
        ) VALUES (${r.admissionId}, ${r.receiptKey}, ${r.threadId}, ${r.commandId}, ${r.projectId},
          ${r.callerThreadId}, ${r.taskSha256}, ${r.baseCommit}, ${r.selectionJson},
          ${r.requestedTargetSha256}, ${r.policySha256}, ${claimsJson}, ${r.expiresAt}, ${r.createdAt})
        ON CONFLICT DO NOTHING RETURNING admission_id
      `.pipe(Effect.mapError(storeError("insert")));
      if (rows.length === 0) return yield* new OpenCodePrivateAdmissionDuplicateError();
    }),
  });
});

export const layer = Layer.effect(OpenCodePrivateAdmissionStore, make);
