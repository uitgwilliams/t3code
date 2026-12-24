import { type CommandId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";

// Allow a week for interrupted work to resume and cap storage without evicting unexpired keys.
const retentionMs = Duration.toMillis(Duration.days(7));
const maxReceipts = 50_000;
export const LOGICAL_REQUEST_NAMESPACE = "logical-mcp";

const encodeScope = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeContent = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function canonicalContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalContent);
  if (value === null || typeof value !== "object") return value;
  const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(fields.map(([key, item]) => [key, canonicalContent(item)]));
}

interface ReceiptPolicy<A> {
  readonly canReleaseOnFailure?: (key: string, replay: boolean) => Effect.Effect<boolean>;
  readonly canRotateRejected?: (key: string) => Effect.Effect<boolean, OrchestratorMcpFailure>;
  readonly shouldCache?: (result: A) => boolean;
}

export class LogicalMcpRequests extends Context.Service<
  LogicalMcpRequests,
  {
    readonly run: <A, I, R>(
      scope: ReadonlyArray<string>,
      content: unknown,
      result: Schema.Codec<A, I>,
      execute: (key: string, replay: boolean) => Effect.Effect<A, OrchestratorMcpFailure, R>,
      policy?: ReceiptPolicy<A>,
    ) => Effect.Effect<A, OrchestratorMcpFailure, R>;
    readonly commandDidNotCommit: (commandId: CommandId) => Effect.Effect<boolean>;
    readonly commandReceiptStatus: (
      commandId: CommandId,
    ) => Effect.Effect<"none" | "accepted" | "rejected", OrchestratorMcpFailure>;
  }
>()("t3/mcp/LogicalMcpRequests") {}

const storageFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Unable to access the logical MCP request receipt.",
  });

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const receiptRepo = yield* Effect.serviceOption(
    OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
  );
  const random = yield* SecureRandom.SecureRandom;
  const crypto = yield* Digest.Digest;
  const locks = yield* KeyedLock.make<string>();

  const commandReceiptStatus = Effect.fn("LogicalMcpRequests.commandReceiptStatus")(
    (commandId: CommandId) =>
      Option.isSome(receiptRepo)
        ? receiptRepo.value.getByCommandId({ commandId }).pipe(
            Effect.map(
              Option.match({
                onNone: () => "none" as const,
                onSome: (receipt) => receipt.status,
              }),
            ),
            Effect.mapError(storageFailure),
          )
        : sql<{ readonly status: "accepted" | "rejected" }>`
            SELECT status FROM orchestration_command_receipts
            WHERE command_id = ${commandId}
          `.pipe(
            Effect.map((rows) => rows[0]?.status ?? ("none" as const)),
            Effect.mapError(storageFailure),
          ),
  );

  const commandDidNotCommit = Effect.fn("LogicalMcpRequests.commandDidNotCommit")(
    (commandId: CommandId) =>
      commandReceiptStatus(commandId).pipe(
        Effect.map((status) => status === "none" || status === "rejected"),
        Effect.orElseSucceed(() => false),
      ),
  );

  const run = Effect.fn("LogicalMcpRequests.run")(function* <A, I, R>(
    scope: ReadonlyArray<string>,
    content: unknown,
    result: Schema.Codec<A, I>,
    execute: (key: string, replay: boolean) => Effect.Effect<A, OrchestratorMcpFailure, R>,
    policy?: ReceiptPolicy<A>,
  ) {
    const requestScope = yield* encodeScope(scope).pipe(Effect.mapError(storageFailure));
    const serialized = yield* encodeContent(canonicalContent(content)).pipe(
      Effect.mapError(storageFailure),
    );
    const digest = yield* crypto
      .digest(Digest.sha256, new TextEncoder().encode(serialized))
      .pipe(Effect.map(Hex.encode), Effect.mapError(storageFailure));
    const receiptSchema = Schema.fromJsonString(result);
    return yield* locks.withLock(
      requestScope,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cutoff = now - retentionMs;
        const claim = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [existing] = yield* sql<{
                readonly generation: string;
                readonly fingerprint: string;
                readonly receipt: string | null;
              }>`
                SELECT generation, fingerprint, receipt FROM g3_mcp_logical_requests
                WHERE request_scope = ${requestScope} AND created_at > ${cutoff}
              `;
              if (existing !== undefined) return { ...existing, replay: true };
              yield* sql`DELETE FROM g3_mcp_logical_requests WHERE created_at <= ${cutoff}`;
              const generation = yield* random.uuidV4();
              const [inserted] = yield* sql<{
                readonly generation: string;
                readonly fingerprint: string;
                readonly receipt: null;
              }>`
                INSERT INTO g3_mcp_logical_requests (request_scope, created_at, generation, fingerprint)
                SELECT ${requestScope}, ${now}, ${generation}, ${digest}
                WHERE (SELECT COUNT(*) FROM g3_mcp_logical_requests) < ${maxReceipts}
                RETURNING generation, fingerprint, receipt
              `;
              return inserted === undefined ? undefined : { ...inserted, replay: false };
            }),
          )
          .pipe(Effect.mapError(storageFailure));
        if (claim === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The logical MCP request receipt limit has been reached.",
          });
        }
        if (claim.fingerprint !== digest) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This logicalRequestId was already used with different request content.",
          });
        }
        if (claim.receipt !== null) {
          return yield* Schema.decodeEffect(receiptSchema)(claim.receipt).pipe(
            Effect.mapError(storageFailure),
          );
        }
        // A rejected command never wrote a message; rotate past it if its prior release was lost.
        let generation = claim.generation;
        let replay = claim.replay;
        if (
          replay &&
          policy?.canRotateRejected !== undefined &&
          (yield* policy.canRotateRejected(generation))
        ) {
          const next = yield* random.uuidV4();
          yield* sql`
            UPDATE g3_mcp_logical_requests SET generation = ${next}
            WHERE request_scope = ${requestScope} AND generation = ${generation}
              AND receipt IS NULL
          `.pipe(Effect.mapError(storageFailure));
          generation = next;
          replay = false;
        }
        // The reserved generation also keys the orchestration commit, including after a crash.
        const value = yield* execute(generation, replay).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              const canRelease = policy?.canReleaseOnFailure;
              if (canRelease === undefined || !(yield* canRelease(generation, replay))) return;
              yield* sql`
                DELETE FROM g3_mcp_logical_requests
                WHERE request_scope = ${requestScope} AND generation = ${generation}
                  AND receipt IS NULL
              `.pipe(
                Effect.tapError(() =>
                  Effect.logWarning("Unable to release a rejected logical MCP request."),
                ),
                Effect.ignore,
              );
            }),
          ),
        );
        if (policy?.shouldCache?.(value) === false) return value;
        const receipt = yield* Schema.encodeEffect(receiptSchema)(value).pipe(
          Effect.mapError(storageFailure),
        );
        yield* sql`
            UPDATE g3_mcp_logical_requests SET receipt = ${receipt}
            WHERE request_scope = ${requestScope} AND generation = ${generation}
          `.pipe(Effect.mapError(storageFailure));
        return value;
      }),
    );
  });

  return LogicalMcpRequests.of({ run, commandDidNotCommit, commandReceiptStatus });
});

export const layer = Layer.effect(LogicalMcpRequests, make);
