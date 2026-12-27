import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DeskRelayRpcError, type DeskReservation } from "@t3tools/contracts/desk";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as DeskFallback from "./DeskFallback.ts";
import * as DeskFence from "./DeskFence.ts";
import { canonicalDeskJson, deskSha256 } from "./DeskJson.ts";
import * as Evidence from "./DeskProviderEvidence.ts";
import * as DeskRelay from "./DeskRelay.ts";
import * as Authority from "./DeskReservationAuthority.ts";

const environmentId = EnvironmentId.make("env-desk-relay");
const deskProjectId = ProjectId.make("desk-project");
const deskThreadId = ThreadId.make("desk-thread-1");
const deskThread2Id = ThreadId.make("desk-thread-2");
const pmProjectId = ProjectId.make("pm-project-1");
const pmThreadId = ThreadId.make("pm-thread-1");
const pmProject2Id = ProjectId.make("pm-project-2");
const pmThread2Id = ThreadId.make("pm-thread-2");
const ownerGeneration = "a".repeat(32);
const decodeRelayRpcError = Schema.decodeUnknownSync(DeskRelayRpcError);
const encodeRelayRpcError = Schema.encodeSync(DeskRelayRpcError);

interface PolicyState {
  allows: (projectId: ProjectId, kind: DeskReservation["cardKind"]) => boolean;
  ownerGeneration: (env: EnvironmentId, projectId: ProjectId, lead: ThreadId) => string | null;
}

const defaultPolicy = (): PolicyState => ({
  allows: () => true,
  ownerGeneration: () => ownerGeneration,
});

const makeLayer = (
  policyRef: () => PolicyState | null,
  wrapSql: (sql: SqlClient.SqlClient) => SqlClient.SqlClient = (sql) => sql,
) => {
  const base = Layer.merge(DeskFence.layer(environmentId), Evidence.layer(environmentId, "boot-1"));
  const authority = Authority.layer({
    environmentId,
    serverInstanceId: "boot-1",
    policy: policyRef,
  }).pipe(Layer.provideMerge(base));
  return DeskRelay.layer({ environmentId, policy: policyRef }).pipe(
    Layer.updateService(SqlClient.SqlClient, wrapSql),
    Layer.provideMerge(authority),
    Layer.provideMerge(Sqlite.layerMemory),
  );
};

const humanOwnerCaller: DeskRelay.DeskRelayCaller = {
  kind: "user_session",
  sessionId: AuthSessionId.make("session-owner-1"),
  subject: "desktop-bootstrap",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  provenance: { authKind: "ownerUi", agentOriginated: false },
};

const seedDeskAndPm = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE g3_desk_generation_fence
    SET environment_id = ${environmentId},
        project_id = ${deskProjectId},
        active_thread_id = ${deskThreadId},
        desk_generation = 1,
        last_idempotency_key = 'bootstrap:1',
        updated_at = '1970-01-01T00:00:00.000Z'
    WHERE id = 1
  `;
  for (const [proj, thread, title] of [
    [deskProjectId, deskThreadId, "Desk 1"],
    [deskProjectId, deskThread2Id, "Desk 2"],
    [pmProjectId, pmThreadId, "PM 1"],
    [pmProject2Id, pmThread2Id, "PM 2"],
  ] as const) {
    yield* sql`
      INSERT OR IGNORE INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id)
      VALUES (${proj}, ${title}, ${`/workspace/${proj}`}, '[]', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', ${thread})
    `;
    yield* sql`
      INSERT OR IGNORE INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
      VALUES (${thread}, ${proj}, ${title}, 'instance', 'full-access', 'default', '{"lineage":{"parentThreadId":null}}', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z')
    `;
  }
});

const makeRelayedQuestionReservation = (
  now: number,
  overrides?: Partial<Extract<DeskReservation, { cardKind: "relayed_question" }>>,
): Extract<DeskReservation, { cardKind: "relayed_question" }> => ({
  schema: 1,
  handoffKey: "relay-q-1",
  environmentId,
  projectId: pmProjectId,
  pmThreadId,
  ownerGeneration,
  deskThreadId,
  deskGeneration: 1,
  expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 120_000)),
  itemId: "item-1",
  originId: "origin-1",
  originRevision: 1,
  cardKind: "relayed_question",
  question: "Proceed with staging deploy?",
  allowedOptionIds: ["yes", "no"],
  options: [
    { id: "yes", label: "Yes, deploy" },
    { id: "no", label: "No, hold" },
  ],
  ...overrides,
});

const issueAndCreateRelayedQuestion = (
  overrides?: Partial<Extract<DeskReservation, { cardKind: "relayed_question" }>>,
  invocationId = "inv-1",
) =>
  Effect.gen(function* () {
    const authority = yield* Authority.DeskReservationAuthority;
    const relay = yield* DeskRelay.DeskRelay;
    const now = yield* Clock.currentTimeMillis;
    const reservation = makeRelayedQuestionReservation(now, overrides);
    const grant = yield* authority.issue({
      operation: "create",
      reservationId: reservation.handoffKey,
      invocationId,
      callerThreadId: reservation.pmThreadId,
      callerRole: "pm",
      envelopeSha256: deskSha256(canonicalDeskJson(reservation)),
      reservation,
    });
    const created = yield* relay.create({
      handoffKey: reservation.handoffKey,
      invocationId,
      credential: grant.credential,
      expectedCardKind: "relayed_question",
      caller: {
        kind: "thread",
        role: "pm",
        threadId: reservation.pmThreadId,
        projectId: reservation.projectId,
      },
    });
    return { reservation, grant, created };
  });

it.effect("refuses armed answers before recording a digest or handing off input", () =>
  Effect.gen(function* () {
    yield* seedDeskAndPm;
    const { created } = yield* issueAndCreateRelayedQuestion();
    const relay = yield* DeskRelay.DeskRelay;
    const sql = yield* SqlClient.SqlClient;
    const error = yield* Effect.flip(
      relay.answer(
        {
          handoffKey: created.handoffKey,
          commandId: CommandId.make("armed-refusal"),
          deskThreadId,
          deskGeneration: 1,
          originRevision: 1,
          answer: { kind: "relayed_question", optionId: "yes", note: "test sentinel" },
        },
        humanOwnerCaller,
      ),
    );
    assert.deepEqual(encodeRelayRpcError(DeskRelay.toRpcError(error)), {
      _tag: "DeskRelayRpcError",
      code: "desk_intake_refused",
    });
    const [row] = yield* sql`
      SELECT answer_digest, answer_command_id, answer_request_id FROM g3_desk_card_relays
      WHERE handoff_key = ${created.handoffKey}
    `;
    assert.deepEqual(row, {
      answer_digest: null,
      answer_command_id: null,
      answer_request_id: null,
    });
  }).pipe(
    Effect.provide(
      makeLayer(defaultPolicy).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_DESK_INTAKE: "1",
                T3CODE_DESK_INTAKE_PROJECT_ID: deskProjectId,
              },
            }),
          ),
        ),
      ),
    ),
  ),
);

const seedAndReserveUserInput = (options?: {
  readonly handoffKey?: string;
  readonly multiSelect?: boolean;
  readonly ordinal?: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const authority = yield* Authority.DeskReservationAuthority;
    const evidence = yield* Evidence.DeskProviderEvidence;
    const now = yield* Clock.currentTimeMillis;
    const handoffKey = options?.handoffKey ?? "relay-ui-1";
    const ordinal = options?.ordinal ?? 1;
    const attemptId = `attempt-${handoffKey}`;
    const runId = RunId.make(`run-${handoffKey}`);
    const providerTurnId = ProviderTurnId.make(`turn-${handoffKey}`);
    const nativeRequestId = `native-${handoffKey}`;
    const reservation: Extract<DeskReservation, { cardKind: "user_input" }> = {
      schema: 1,
      handoffKey,
      environmentId,
      projectId: pmProjectId,
      pmThreadId,
      ownerGeneration,
      deskThreadId,
      deskGeneration: 1,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 120_000)),
      itemId: `item-${handoffKey}`,
      originId: `origin-${handoffKey}`,
      originRevision: 1,
      cardKind: "user_input",
      driver: "codex",
      responseCapability: "live",
      runId,
      providerTurnId,
      nativeRequestId,
      questions: [
        {
          id: "q1",
          question: "Select targets",
          ...(options?.multiSelect === undefined ? {} : { multiSelect: options.multiSelect }),
          options: [
            { id: "opt-a", label: "Alpha" },
            { id: "opt-b", label: "Beta" },
          ],
        },
      ],
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, status, provider_thread_id, provider, provider_instance_id, payload_json, ordinal, requested_at)
      VALUES (${runId}, ${pmThreadId}, 'running', ${`pt-${handoffKey}`}, 'instance', 'instance', ${JSON.stringify({ activeAttemptId: attemptId })}, ${ordinal}, '1970-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, driver, provider, provider_instance_id, payload_json, status, updated_at)
      VALUES (${`pt-${handoffKey}`}, ${pmThreadId}, 'codex', 'instance', 'instance', '{}', 'active', '1970-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, provider_thread_id, run_attempt_id, thread_id, status, payload_json, ordinal, node_id)
      VALUES (${providerTurnId}, ${`pt-${handoffKey}`}, ${attemptId}, ${pmThreadId}, 'running', '{}', ${ordinal}, ${`node-${handoffKey}`})
    `;
    assert.isTrue(
      yield* evidence.register({
        ...reservation,
        runAttemptId: RunAttemptId.make(attemptId),
        providerInstanceId: ProviderInstanceId.make("instance"),
        providerThreadId: ProviderThreadId.make(`pt-${handoffKey}`),
      }),
    );
    const grant = yield* authority.issue({
      operation: "create",
      reservationId: reservation.handoffKey,
      invocationId: `inv-${handoffKey}`,
      callerThreadId: pmThreadId,
      callerRole: "server",
      envelopeSha256: deskSha256(canonicalDeskJson(reservation)),
      reservation,
    });
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const verified = yield* authority.native({ kind: "internal_server", pmThreadId }).verify({
          credential: grant.credential,
          reservationId: reservation.handoffKey,
          environmentId,
          operation: "create",
          invocationId: `inv-${handoffKey}`,
          onMatch: () => undefined,
        });
        assert.isNotNull(verified);
        yield* verified.recordRelay!({
          threadId: pmThreadId,
          runId,
          requestId: RuntimeRequestId.make(`req-${handoffKey}`),
          revision: 1,
          kind: "user_input",
          responseMode: "live",
          creationStatus: "pending",
        });
      }),
    );
    return { reservation };
  });

describe("DeskRelay", () => {
  it("omits internal causes from the wire error schema", () => {
    const error = decodeRelayRpcError({
      _tag: "DeskRelayRpcError",
      code: "storage_error",
      cause: "internal storage details",
    });
    assert.deepEqual(encodeRelayRpcError(error), {
      _tag: "DeskRelayRpcError",
      code: "storage_error",
    });
  });

  it.effect(
    "runs create -> attach -> ackDisplayed -> answer lifecycle, preserves initial 30s fallback deadline, cancels pending outbox, and emits desk-relay.updated only on state changes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const relay = yield* DeskRelay.DeskRelay;
        yield* seedDeskAndPm;

        const streamFiber = yield* Effect.forkChild(
          relay.subscribe({ deskThreadId }).pipe(Stream.take(4), Stream.runCollect),
          { startImmediately: true },
        );

        const { created } = yield* issueAndCreateRelayedQuestion();
        assert.strictEqual(created.state, "reserved");
        assert.strictEqual(created.deskSurfaceGeneration, 0);
        assert.strictEqual(created.fallbackDeadlineAtMs, 30_000);
        assert.isNull(created.clientAckedAt);
        assert.deepEqual(created.prompt, {
          cardKind: "relayed_question",
          question: "Proceed with staging deploy?",
          allowedOptionIds: ["yes", "no"],
          options: [
            { id: "yes", label: "Yes, deploy" },
            { id: "no", label: "No, hold" },
          ],
        });

        // Advancing time before attach must never extend the initial reservation-time 30s deadline.
        yield* TestClock.adjust("10 seconds");
        const attached = yield* relay.attach({ handoffKey: created.handoffKey });
        assert.isFalse(attached.alreadyAttached);
        assert.strictEqual(attached.relay.state, "attached_to_desk");
        assert.strictEqual(attached.relay.deskSurfaceGeneration, 1);
        assert.strictEqual(attached.relay.fallbackDeadlineAtMs, 30_000);

        // Idempotent re-attach emits no duplicate stream event.
        const reattached = yield* relay.attach({ handoffKey: created.handoffKey });
        assert.isTrue(reattached.alreadyAttached);
        assert.strictEqual(reattached.relay.deskSurfaceGeneration, 1);

        // Seed both a pending outbox row for surface gen 1 and a delivered row for an earlier gen.
        yield* sql`
          INSERT INTO g3_desk_fallback_outbox
            (environment_id, handoff_key, desk_surface_generation, status, attempt_count, next_attempt_at, payload_json, created_at)
          VALUES
            (${environmentId}, ${created.handoffKey}, 1, 'pending', 0, 30000, '{}', '1970-01-01T00:00:10.000Z'),
            (${environmentId}, ${created.handoffKey}, 0, 'delivered', 1, 30000, '{}', '1970-01-01T00:00:00.000Z')
        `;

        yield* TestClock.adjust("2 seconds");
        const acked = yield* relay.ackDisplayed(
          {
            handoffKey: created.handoffKey,
            deskThreadId,
            deskSurfaceGeneration: 1,
          },
          humanOwnerCaller,
        );
        assert.isFalse(acked.alreadyAcked);
        assert.isNotNull(acked.relay.clientAckedAt);

        const ackRows = yield* sql<{ readonly client_session_id: string }>`
          SELECT client_session_id FROM g3_desk_card_delivery_acks
          WHERE environment_id = ${environmentId} AND handoff_key = ${created.handoffKey} AND desk_surface_generation = 1
        `;
        assert.deepEqual(ackRows, [{ client_session_id: humanOwnerCaller.sessionId }]);

        const outboxAfterAck = yield* sql<{ readonly gen: number; readonly status: string }>`
          SELECT desk_surface_generation AS gen, status FROM g3_desk_fallback_outbox
          WHERE environment_id = ${environmentId} AND handoff_key = ${created.handoffKey}
          ORDER BY desk_surface_generation ASC
        `;
        assert.deepEqual(outboxAfterAck, [
          { gen: 0, status: "delivered" },
          { gen: 1, status: "cancelled" },
        ]);

        // Idempotent ackDisplayed returns alreadyAcked: true and emits no duplicate event.
        const secondAck = yield* relay.ackDisplayed(
          {
            handoffKey: created.handoffKey,
            deskThreadId,
            deskSurfaceGeneration: 1,
          },
          humanOwnerCaller,
        );
        assert.isTrue(secondAck.alreadyAcked);

        const commandId = CommandId.make("cmd-answer-1");
        const answered = yield* relay.answer(
          {
            handoffKey: created.handoffKey,
            commandId,
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: { kind: "relayed_question", optionId: "yes", note: "Ship it" },
          },
          humanOwnerCaller,
        );
        assert.isFalse(answered.replayed);
        assert.strictEqual(answered.relay.state, "answer_committed");
        assert.strictEqual(answered.relay.answerCommandId, commandId);
        assert.strictEqual(answered.relay.answerDeliveryMode, "relayed_question");
        assert.isNotNull(answered.relay.answerDigest);

        const [stored] = yield* sql<{
          readonly answer_request_id: string | null;
          readonly answer_provenance_json: string | null;
        }>`
          SELECT answer_request_id, answer_provenance_json FROM g3_desk_card_relays
          WHERE environment_id = ${environmentId} AND handoff_key = ${created.handoffKey}
        `;
        assert.strictEqual(
          stored?.answer_request_id,
          `desk-answer:${created.handoffKey}:${commandId}`,
        );
        assert.isNotNull(stored?.answer_provenance_json);
        const provenance = JSON.parse(stored!.answer_provenance_json!);
        assert.strictEqual(provenance.via, "desk");
        assert.strictEqual(provenance.authKind, "ownerUi");
        assert.strictEqual(provenance.agentOriginated, false);

        // Idempotent replay with identical (commandId, answer) returns replayed: true and emits no 5th event.
        const replayed = yield* relay.answer(
          {
            handoffKey: created.handoffKey,
            commandId,
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: { kind: "relayed_question", optionId: "yes", note: "Ship it" },
          },
          humanOwnerCaller,
        );
        assert.isTrue(replayed.replayed);
        assert.deepEqual(replayed.relay, answered.relay);

        const events = yield* Fiber.join(streamFiber);
        assert.strictEqual(events.length, 4);
        assert.deepEqual(
          events.map((event) => ({
            type: event.type,
            state: event.relay.state,
            surface: event.relay.deskSurfaceGeneration,
            acked: event.relay.clientAckedAt !== null,
          })),
          [
            { type: "desk-relay.updated", state: "reserved", surface: 0, acked: false },
            { type: "desk-relay.updated", state: "attached_to_desk", surface: 1, acked: false },
            { type: "desk-relay.updated", state: "attached_to_desk", surface: 1, acked: true },
            { type: "desk-relay.updated", state: "answer_committed", surface: 1, acked: true },
          ],
        );
        assert.isTrue(events[0]!.sequence < events[1]!.sequence);
        assert.isTrue(events[1]!.sequence < events[2]!.sequence);
        assert.isTrue(events[2]!.sequence < events[3]!.sequence);
      }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect(
    "publishes the committed answer even when an earlier acknowledgement publishes last",
    () =>
      Effect.gen(function* () {
        const ackCommitted = yield* Deferred.make<void>();
        const releaseAck = yield* Deferred.make<void>();
        let holdNextCommit = false;
        const layer = makeLayer(defaultPolicy, (sql) => {
          const withTransaction: SqlClient.SqlClient["withTransaction"] = (effect) => {
            const transaction = sql.withTransaction(effect);
            if (!holdNextCommit) return transaction;
            holdNextCommit = false;
            return transaction.pipe(
              Effect.tap(() => Deferred.succeed(ackCommitted, undefined)),
              Effect.tap(() => Deferred.await(releaseAck)),
            );
          };
          return new Proxy(sql, {
            get: (target, key, receiver) =>
              key === "withTransaction" ? withTransaction : Reflect.get(target, key, receiver),
          });
        });

        yield* Effect.gen(function* () {
          const relay = yield* DeskRelay.DeskRelay;
          yield* seedDeskAndPm;
          const { created } = yield* issueAndCreateRelayedQuestion();
          const { handoffKey } = created;
          yield* relay.attach({ handoffKey });
          const events = yield* Effect.forkChild(
            relay.subscribe({ deskThreadId }).pipe(Stream.take(2), Stream.runCollect),
            { startImmediately: true },
          );

          holdNextCommit = true;
          const ack = yield* Effect.forkChild(
            relay.ackDisplayed(
              { handoffKey, deskThreadId, deskSurfaceGeneration: 1 },
              humanOwnerCaller,
            ),
          );
          yield* Deferred.await(ackCommitted);
          const answer = yield* relay.answer(
            {
              handoffKey,
              commandId: CommandId.make("cmd-publish-race"),
              deskThreadId,
              deskGeneration: 1,
              originRevision: 1,
              answer: { kind: "relayed_question", optionId: "yes" },
            },
            humanOwnerCaller,
          );
          yield* Deferred.succeed(releaseAck, undefined);
          assert.strictEqual((yield* Fiber.join(ack)).relay.state, "attached_to_desk");

          const [first, second] = yield* Fiber.join(events);
          assert.isAbove(second!.sequence, first!.sequence);
          assert.deepEqual(first!.relay, answer.relay);
          assert.deepEqual(second!.relay, answer.relay);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "enforces human-only guard on both answer and ackDisplayed (allow verified human sessions, deny agent/mcp/scheduled/guest/cli/unknown/read-only)",
    () =>
      Effect.gen(function* () {
        const relay = yield* DeskRelay.DeskRelay;
        yield* seedDeskAndPm;

        const allowedCallers: ReadonlyArray<{
          readonly name: string;
          readonly caller: DeskRelay.DeskRelayCaller;
        }> = [
          {
            name: "ownerUi",
            caller: humanOwnerCaller,
          },
          {
            name: "connectDevice",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("session-connect"),
              subject: "cloud-connect",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "connectDevice", agentOriginated: false },
            },
          },
          {
            name: "pairedDevice from ownerUi",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("session-paired-owner"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: {
                authKind: "pairedDevice",
                agentOriginated: false,
                pairedBy: { sessionId: AuthSessionId.make("owner-1"), authKind: "ownerUi" },
              },
            },
          },
          {
            name: "pairedDevice from connectDevice",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("session-paired-connect"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: {
                authKind: "pairedDevice",
                agentOriginated: false,
                pairedBy: { sessionId: AuthSessionId.make("connect-1"), authKind: "connectDevice" },
              },
            },
          },
          {
            name: "chained human pairedDevice",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("session-paired-chain"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: {
                authKind: "pairedDevice",
                agentOriginated: false,
                pairedBy: { sessionId: AuthSessionId.make("paired-1"), authKind: "pairedDevice" },
              },
            },
          },
        ];

        const deniedCallers: ReadonlyArray<{
          readonly name: string;
          readonly caller: DeskRelay.DeskRelayCaller;
        }> = [
          { name: "agent kind", caller: { kind: "agent", id: "worker-1" } },
          { name: "mcp kind", caller: { kind: "mcp", id: "mcp-1" } },
          { name: "scheduled kind", caller: { kind: "scheduled", id: "sched-1" } },
          { name: "guest kind", caller: { kind: "guest", id: "guest-1" } },
          {
            name: "agentToken provenance",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-agent-token"),
              subject: "cli-issued-session",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "agentToken", agentOriginated: true },
            },
          },
          {
            name: "agentToken with spoofed agentOriginated false",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-agent-spoof"),
              subject: "cli-issued-session",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "agentToken", agentOriginated: false },
            },
          },
          {
            name: "mcpClient provenance",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-mcp-prov"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "mcpClient", agentOriginated: true },
            },
          },
          {
            name: "cliPairing provenance",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-cli"),
              subject: "administrative-bootstrap",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "cliPairing", agentOriginated: null },
            },
          },
          {
            name: "unknown provenance",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-unknown"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "unknown", agentOriginated: null },
            },
          },
          {
            name: "missing provenance",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-legacy"),
              subject: "desktop-bootstrap",
              scopes: [AuthOrchestrationOperateScope],
            },
          },
          {
            name: "pairedDevice issued by agentToken",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-paired-agent"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: {
                authKind: "pairedDevice",
                agentOriginated: true,
                pairedBy: { sessionId: AuthSessionId.make("a1"), authKind: "agentToken" },
              },
            },
          },
          {
            name: "pairedDevice issued by cliPairing",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-paired-cli"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: {
                authKind: "pairedDevice",
                agentOriginated: false,
                pairedBy: { sessionId: AuthSessionId.make("c1"), authKind: "cliPairing" },
              },
            },
          },
          {
            name: "pairedDevice with non-human rootAuthKind",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-paired-root-cli"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: {
                authKind: "pairedDevice",
                agentOriginated: false,
                rootAuthKind: "cliPairing",
                pairedBy: { sessionId: AuthSessionId.make("p1"), authKind: "pairedDevice" },
              },
            },
          },
          {
            name: "pairedDevice missing pairedBy",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-paired-no-issuer"),
              subject: "one-time-token",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "pairedDevice", agentOriginated: false },
            },
          },
          {
            name: "mcp-client subject",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-mcp-subj"),
              subject: "mcp-client",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "ownerUi", agentOriginated: false },
            },
          },
          {
            name: "guest subject",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-guest-subj"),
              subject: "guest-share-1",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "ownerUi", agentOriginated: false },
            },
          },
          {
            name: "peer-link subject",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-peer"),
              subject: "peer-link:env-2",
              scopes: [AuthOrchestrationOperateScope],
              provenance: { authKind: "ownerUi", agentOriginated: false },
            },
          },
          {
            name: "missing operate scope",
            caller: {
              kind: "user_session",
              sessionId: AuthSessionId.make("sess-readonly"),
              subject: "desktop-bootstrap",
              scopes: [AuthOrchestrationReadScope],
              provenance: { authKind: "ownerUi", agentOriginated: false },
            },
          },
        ];

        const { created } = yield* issueAndCreateRelayedQuestion(
          { handoffKey: "guard-deny-key", originId: "guard-deny-origin" },
          "inv-guard-deny",
        );
        yield* relay.attach({ handoffKey: created.handoffKey });

        for (const [index, entry] of deniedCallers.entries()) {
          const ackErr = yield* Effect.flip(
            relay.ackDisplayed(
              { handoffKey: created.handoffKey, deskThreadId, deskSurfaceGeneration: 1 },
              entry.caller,
            ),
          );
          assert.strictEqual(
            ackErr.code,
            "human_caller_required",
            `expected ackDisplayed deny for ${entry.name}`,
          );
          const ansErr = yield* Effect.flip(
            relay.answer(
              {
                handoffKey: created.handoffKey,
                commandId: CommandId.make(`cmd-deny-${index}`),
                deskThreadId,
                deskGeneration: 1,
                originRevision: 1,
                answer: { kind: "relayed_question", optionId: "yes" },
              },
              entry.caller,
            ),
          );
          assert.strictEqual(
            ansErr.code,
            "human_caller_required",
            `expected answer deny for ${entry.name}`,
          );
        }

        // Answer once as verified human, then confirm a non-human cannot probe the committed commandId.
        const committedCmd = CommandId.make("cmd-human-probe-check");
        yield* relay.answer(
          {
            handoffKey: created.handoffKey,
            commandId: committedCmd,
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: { kind: "relayed_question", optionId: "yes" },
          },
          humanOwnerCaller,
        );
        const probeErr = yield* Effect.flip(
          relay.answer(
            {
              handoffKey: created.handoffKey,
              commandId: committedCmd,
              deskThreadId,
              deskGeneration: 1,
              originRevision: 1,
              answer: { kind: "relayed_question", optionId: "yes" },
            },
            { kind: "agent", id: "prober" },
          ),
        );
        assert.strictEqual(probeErr.code, "human_caller_required");

        // Every allowed verified human session can ackDisplayed and answer.
        for (const [index, entry] of allowedCallers.entries()) {
          const key = `guard-allow-${index}`;
          yield* issueAndCreateRelayedQuestion(
            { handoffKey: key, originId: `origin-allow-${index}`, itemId: `item-allow-${index}` },
            `inv-allow-${index}`,
          );
          yield* relay.attach({ handoffKey: key });
          const acked = yield* relay.ackDisplayed(
            { handoffKey: key, deskThreadId, deskSurfaceGeneration: 1 },
            entry.caller,
          );
          assert.isFalse(acked.alreadyAcked, `expected ackDisplayed allow for ${entry.name}`);
          const answered = yield* relay.answer(
            {
              handoffKey: key,
              commandId: CommandId.make(`cmd-allow-${index}`),
              deskThreadId,
              deskGeneration: 1,
              originRevision: 1,
              answer: { kind: "relayed_question", optionId: "no" },
            },
            entry.caller,
          );
          assert.strictEqual(
            answered.relay.state,
            "answer_committed",
            `expected answer allow for ${entry.name}`,
          );
        }
      }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect(
    "enforces idempotency_conflict, already_answered (sequential and concurrent), strict choice validation, decline, and user_input multiSelect",
    () =>
      Effect.gen(function* () {
        const relay = yield* DeskRelay.DeskRelay;
        yield* seedDeskAndPm;

        // 1. Relayed question: invalid option & wrong answer kind rejected, then concurrent winners race cleanly.
        const { created: q1 } = yield* issueAndCreateRelayedQuestion(
          { handoffKey: "race-q-1", originId: "race-origin-1" },
          "inv-race-1",
        );
        yield* relay.attach({ handoffKey: q1.handoffKey });

        const badOpt = yield* Effect.flip(
          relay.answer(
            {
              handoffKey: q1.handoffKey,
              commandId: CommandId.make("cmd-bad-opt"),
              deskThreadId,
              deskGeneration: 1,
              originRevision: 1,
              answer: { kind: "relayed_question", optionId: "forged" },
            },
            humanOwnerCaller,
          ),
        );
        assert.strictEqual(badOpt.code, "invalid_answer");

        const wrongKind = yield* Effect.flip(
          relay.answer(
            {
              handoffKey: q1.handoffKey,
              commandId: CommandId.make("cmd-wrong-kind"),
              deskThreadId,
              deskGeneration: 1,
              originRevision: 1,
              answer: { kind: "user_input", answers: { q1: { selectedOptionIds: ["yes"] } } },
            },
            humanOwnerCaller,
          ),
        );
        assert.strictEqual(wrongKind.code, "invalid_answer");

        const [r1, r2] = yield* Effect.all(
          [
            Effect.result(
              relay.answer(
                {
                  handoffKey: q1.handoffKey,
                  commandId: CommandId.make("cmd-race-a"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            ),
            Effect.result(
              relay.answer(
                {
                  handoffKey: q1.handoffKey,
                  commandId: CommandId.make("cmd-race-b"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "no" },
                },
                humanOwnerCaller,
              ),
            ),
          ],
          { concurrency: "unbounded" },
        );
        const winners = [r1, r2].filter(Result.isSuccess);
        const losers = [r1, r2].filter(Result.isFailure);
        assert.strictEqual(winners.length, 1);
        assert.strictEqual(losers.length, 1);
        assert.strictEqual(losers[0]!.failure.code, "already_answered");
        const winnerCmd = winners[0]!.success.relay.answerCommandId!;
        const winnerOpt = winnerCmd === "cmd-race-a" ? "yes" : "no";
        const otherOpt = winnerOpt === "yes" ? "no" : "yes";

        // Same commandId with changed answer content -> idempotency_conflict without mutating committed answer.
        const conflict = yield* Effect.flip(
          relay.answer(
            {
              handoffKey: q1.handoffKey,
              commandId: winnerCmd,
              deskThreadId,
              deskGeneration: 1,
              originRevision: 1,
              answer: { kind: "relayed_question", optionId: otherOpt },
            },
            humanOwnerCaller,
          ),
        );
        assert.strictEqual(conflict.code, "idempotency_conflict");

        // Reusing winnerCmd on a different relay -> idempotency_conflict.
        const { created: q2 } = yield* issueAndCreateRelayedQuestion(
          { handoffKey: "decline-q-2", originId: "decline-origin-2", itemId: "item-2" },
          "inv-decline-2",
        );
        yield* relay.attach({ handoffKey: q2.handoffKey });
        const crossRelayConflict = yield* Effect.flip(
          relay.answer(
            {
              handoffKey: q2.handoffKey,
              commandId: winnerCmd,
              deskThreadId,
              deskGeneration: 1,
              originRevision: 1,
              answer: { kind: "relayed_question", optionId: "yes" },
            },
            humanOwnerCaller,
          ),
        );
        assert.strictEqual(crossRelayConflict.code, "idempotency_conflict");

        // Decline transitions to terminal 'declined' and emits desk-relay.updated.
        const declineStream = yield* Effect.forkChild(
          relay.subscribe({ deskThreadId }).pipe(Stream.take(1), Stream.runCollect),
          { startImmediately: true },
        );
        const declined = yield* relay.answer(
          {
            handoffKey: q2.handoffKey,
            commandId: CommandId.make("cmd-decline-2"),
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: { kind: "decline", reason: "Not now" },
          },
          humanOwnerCaller,
        );
        assert.strictEqual(declined.relay.state, "declined");
        assert.strictEqual(declined.relay.cancelReason, "declined_by_human");
        const [declineEvent] = yield* Fiber.join(declineStream);
        assert.strictEqual(declineEvent?.relay.state, "declined");

        // 2. Native user_input relay: single-select vs multiSelect validation and answer commit.
        const { reservation: uiSingle } = yield* seedAndReserveUserInput({
          handoffKey: "ui-single",
          multiSelect: false,
        });
        yield* relay.attach({ handoffKey: uiSingle.handoffKey });
        assert.strictEqual(
          (yield* Effect.flip(
            relay.answer(
              {
                handoffKey: uiSingle.handoffKey,
                commandId: CommandId.make("cmd-ui-multi-bad"),
                deskThreadId,
                deskGeneration: 1,
                originRevision: 1,
                answer: {
                  kind: "user_input",
                  answers: { q1: { selectedOptionIds: ["opt-a", "opt-b"] } },
                },
              },
              humanOwnerCaller,
            ),
          )).code,
          "invalid_answer",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            relay.answer(
              {
                handoffKey: uiSingle.handoffKey,
                commandId: CommandId.make("cmd-ui-unknown-q"),
                deskThreadId,
                deskGeneration: 1,
                originRevision: 1,
                answer: {
                  kind: "user_input",
                  answers: {
                    q1: { selectedOptionIds: ["opt-a"] },
                    extra: { selectedOptionIds: ["opt-a"] },
                  },
                },
              },
              humanOwnerCaller,
            ),
          )).code,
          "invalid_answer",
        );

        const { reservation: uiMulti } = yield* seedAndReserveUserInput({
          handoffKey: "ui-multi",
          multiSelect: true,
          ordinal: 2,
        });
        yield* relay.attach({ handoffKey: uiMulti.handoffKey });
        const multiAnswered = yield* relay.answer(
          {
            handoffKey: uiMulti.handoffKey,
            commandId: CommandId.make("cmd-ui-multi-ok"),
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: {
              kind: "user_input",
              answers: { q1: { selectedOptionIds: ["opt-a", "opt-b"], note: "Both" } },
            },
          },
          humanOwnerCaller,
        );
        assert.strictEqual(multiAnswered.relay.state, "answer_committed");
        assert.strictEqual(multiAnswered.relay.answerDeliveryMode, "live");
      }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect(
    "enforces fence/rotation/expiry/archive/policy/revision/surface-generation/tombstone/card-kind guards and revokes create grants on conflict",
    () =>
      Effect.gen(function* () {
        let currentPolicy: PolicyState | null = defaultPolicy();
        const layer = makeLayer(() => currentPolicy);
        return yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const authority = yield* Authority.DeskReservationAuthority;
          const fence = yield* DeskFence.DeskFence;
          const relay = yield* DeskRelay.DeskRelay;
          yield* seedDeskAndPm;

          const { created } = yield* issueAndCreateRelayedQuestion(
            { handoffKey: "guards-1", originId: "guards-origin-1" },
            "inv-g-1",
          );

          // Duplicate (pm_thread_id, card_kind, origin_id) with a new handoffKey revokes the grant atomically via SAVEPOINT.
          const now = yield* Clock.currentTimeMillis;
          const dupReservation = makeRelayedQuestionReservation(now, {
            handoffKey: "guards-dup",
            originId: "guards-origin-1",
            itemId: "item-dup",
          });
          const dupGrant = yield* authority.issue({
            operation: "create",
            reservationId: dupReservation.handoffKey,
            invocationId: "inv-dup",
            callerThreadId: pmThreadId,
            callerRole: "pm",
            envelopeSha256: deskSha256(canonicalDeskJson(dupReservation)),
            reservation: dupReservation,
          });
          const dupErr = yield* Effect.flip(
            relay.create({
              handoffKey: dupReservation.handoffKey,
              invocationId: "inv-dup",
              credential: dupGrant.credential,
              expectedCardKind: "relayed_question",
              caller: { kind: "thread", role: "pm", threadId: pmThreadId, projectId: pmProjectId },
            }),
          );
          assert.strictEqual(dupErr.code, "handoff_key_conflict");
          const [revokedRow] = yield* sql<{
            readonly consumed_at_ms: number | null;
            readonly revoked_at_ms: number | null;
            readonly revoke_reason: string | null;
          }>`
            SELECT consumed_at_ms, revoked_at_ms, revoke_reason
            FROM g3_desk_reservation_grants WHERE grant_id = ${dupGrant.grantId}
          `;
          assert.isNull(revokedRow?.consumed_at_ms);
          assert.isNotNull(revokedRow?.revoked_at_ms);
          assert.strictEqual(revokedRow?.revoke_reason, "handoff_key_conflict");

          // Cannot ackDisplayed or answer while still 'reserved' (before attach).
          assert.strictEqual(
            (yield* Effect.flip(
              relay.ackDisplayed(
                { handoffKey: created.handoffKey, deskThreadId, deskSurfaceGeneration: 1 },
                humanOwnerCaller,
              ),
            )).code,
            "invalid_relay_state",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-unattached"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "invalid_relay_state",
          );

          yield* relay.attach({ handoffKey: created.handoffKey });

          // Wrong surface generation on ackDisplayed.
          assert.strictEqual(
            (yield* Effect.flip(
              relay.ackDisplayed(
                { handoffKey: created.handoffKey, deskThreadId, deskSurfaceGeneration: 2 },
                humanOwnerCaller,
              ),
            )).code,
            "desk_surface_generation_mismatch",
          );

          // Wrong originRevision on answer.
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-bad-rev"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 2,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "origin_revision_mismatch",
          );

          // Disabled opt-in policy.
          yield* sql`
            INSERT INTO g3_desk_fallback_outbox
              (environment_id, handoff_key, desk_surface_generation, status, attempt_count, next_attempt_at, payload_json, created_at)
            VALUES (${environmentId}, ${created.handoffKey}, 1, 'pending', 0, 30000, '{}', '1970-01-01T00:00:00.000Z')
          `;
          const ack = () =>
            relay.ackDisplayed(
              { handoffKey: created.handoffKey, deskThreadId, deskSurfaceGeneration: 1 },
              humanOwnerCaller,
            );
          currentPolicy = { allows: () => false, ownerGeneration: () => ownerGeneration };
          const deniedAck = yield* Effect.result(ack());
          const outbox = yield* sql`
            SELECT status FROM g3_desk_fallback_outbox
            WHERE environment_id = ${environmentId} AND handoff_key = ${created.handoffKey}
          `;
          assert.deepEqual(outbox, [{ status: "pending" }]);
          assert.strictEqual(
            Result.isFailure(deniedAck) && deniedAck.failure.code,
            "desk_opt_in_disabled",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-opt-off"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "desk_opt_in_disabled",
          );

          // Stale ownerGeneration.
          currentPolicy = { allows: () => true, ownerGeneration: () => "b".repeat(32) };
          assert.strictEqual((yield* Effect.flip(ack())).code, "stale_owner_generation");
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-stale-owner"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "stale_owner_generation",
          );
          currentPolicy = defaultPolicy();

          // Archived PM thread.
          yield* sql`
            UPDATE orchestration_v2_projection_threads SET archived_at = '1970-01-01T00:00:05.000Z'
            WHERE thread_id = ${pmThreadId}
          `;
          assert.strictEqual((yield* Effect.flip(ack())).code, "pm_archived");
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-pm-arch"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "pm_archived",
          );
          yield* sql`
            UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${pmThreadId}
          `;

          // Unsupported card kinds (secret_request & approval) fail closed with unsupported_card_kind.
          yield* sql`
            INSERT INTO g3_desk_card_relays (
              environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation,
              card_kind, origin_id, origin_revision, desk_thread_id, desk_generation, desk_surface_generation,
              state, fallback_deadline_at, expires_at, expires_at_ms, updated_at
            ) VALUES (
              ${environmentId}, 'secret-relay-1', ${pmProjectId}, 'item-sec', ${pmThreadId}, ${ownerGeneration},
              'secret_request', 'sec-origin-1', 1, ${deskThreadId}, 1, 1,
              'attached_to_desk', 30000, '1970-01-01T00:02:00.000Z', 120000, '1970-01-01T00:00:00.000Z'
            )
          `;
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: "secret-relay-1",
                  commandId: CommandId.make("cmd-sec"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "decline" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "unsupported_card_kind",
          );

          // Desk rotation retires deskThreadId -> stale click fails with retired_desk_thread; wrong generation fails with desk_generation_mismatch.
          yield* fence.advance({
            action: "rotate",
            environmentId,
            projectId: deskProjectId,
            activeThreadId: deskThread2Id,
            previousThreadId: deskThreadId,
            expectedGeneration: 1,
            idempotencyKey: `rotate:${environmentId}:${deskProjectId}:${deskThreadId}:1->2:${deskThread2Id}`,
            rotatedAt: "1970-01-01T00:00:10.000Z",
            updatedAt: "1970-01-01T00:00:10.000Z",
            reason: "request",
          });
          assert.strictEqual(
            (yield* Effect.flip(
              relay.ackDisplayed(
                { handoffKey: created.handoffKey, deskThreadId, deskSurfaceGeneration: 2 },
                humanOwnerCaller,
              ),
            )).code,
            "retired_desk_thread",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-retired"),
                  deskThreadId,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "retired_desk_thread",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-wrong-gen"),
                  deskThreadId: deskThread2Id,
                  deskGeneration: 1,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "desk_generation_mismatch",
          );

          // Tombstoned grant (envelope_json = NULL) still lists safely with prompt: null, but answer fails closed.
          yield* sql`
            UPDATE g3_desk_reservation_grants
            SET envelope_json = NULL, tombstoned_at_ms = 5000, terminal_state = 'expired'
            WHERE environment_id = ${environmentId} AND reservation_id = ${created.handoffKey}
          `;
          const listed = yield* relay.list({ deskThreadId: deskThread2Id });
          const tombstonedEntry = listed.relays.find((r) => r.handoffKey === created.handoffKey);
          assert.isDefined(tombstonedEntry);
          assert.isNull(tombstonedEntry!.prompt);
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-tomb"),
                  deskThreadId: deskThread2Id,
                  deskGeneration: 2,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "invalid_answer",
          );

          // Expiry check past expiresAt.
          yield* TestClock.adjust("130 seconds");
          assert.strictEqual(
            (yield* Effect.flip(
              relay.answer(
                {
                  handoffKey: created.handoffKey,
                  commandId: CommandId.make("cmd-exp"),
                  deskThreadId: deskThread2Id,
                  deskGeneration: 2,
                  originRevision: 1,
                  answer: { kind: "relayed_question", optionId: "yes" },
                },
                humanOwnerCaller,
              ),
            )).code,
            "expired",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              relay.ackDisplayed(
                {
                  handoffKey: created.handoffKey,
                  deskThreadId: deskThread2Id,
                  deskSurfaceGeneration: 2,
                },
                humanOwnerCaller,
              ),
            )).code,
            "expired",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("rejects display acknowledgement of an approval relay", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const relay = yield* DeskRelay.DeskRelay;
      yield* seedDeskAndPm;
      yield* sql`
        INSERT INTO g3_desk_card_relays (
          environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation,
          card_kind, origin_id, origin_revision, desk_thread_id, desk_generation, desk_surface_generation,
          state, fallback_deadline_at, updated_at
        ) VALUES (
          ${environmentId}, 'approval-relay', ${pmProjectId}, 'item-approval', ${pmThreadId}, ${ownerGeneration},
          'approval', 'origin-approval', 1, ${deskThreadId}, 1, 1,
          'attached_to_desk', 30000, '1970-01-01T00:00:00.000Z'
        )
      `;
      const rejected = yield* Effect.flip(
        relay.ackDisplayed(
          { handoffKey: "approval-relay", deskThreadId, deskSurfaceGeneration: 1 },
          humanOwnerCaller,
        ),
      );
      assert.strictEqual(rejected.code, "unsupported_card_kind");
    }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect(
    "filters list by deskThreadId/pmThreadId/projectId/includeTerminal, strips private fields, and supports subscribe replayCurrent",
    () =>
      Effect.gen(function* () {
        const relay = yield* DeskRelay.DeskRelay;
        yield* seedDeskAndPm;

        const { created: active1 } = yield* issueAndCreateRelayedQuestion(
          { handoffKey: "list-1", originId: "list-orig-1", itemId: "list-item-1" },
          "inv-list-1",
        );
        yield* relay.attach({ handoffKey: active1.handoffKey });

        const { created: declined2 } = yield* issueAndCreateRelayedQuestion(
          {
            handoffKey: "list-2",
            projectId: pmProject2Id,
            pmThreadId: pmThread2Id,
            originId: "list-orig-2",
            itemId: "list-item-2",
          },
          "inv-list-2",
        );
        yield* relay.attach({ handoffKey: declined2.handoffKey });
        yield* relay.answer(
          {
            handoffKey: declined2.handoffKey,
            commandId: CommandId.make("cmd-list-decline"),
            deskThreadId,
            deskGeneration: 1,
            originRevision: 1,
            answer: { kind: "decline" },
          },
          humanOwnerCaller,
        );

        const activeOnly = yield* relay.list({ deskThreadId });
        assert.deepEqual(
          activeOnly.relays.map((r) => r.handoffKey),
          ["list-1"],
        );
        assert.notProperty(activeOnly.relays[0] as Record<string, unknown>, "ownerGeneration");
        assert.notProperty(activeOnly.relays[0] as Record<string, unknown>, "credential");
        assert.notProperty(activeOnly.relays[0] as Record<string, unknown>, "clientAckSessionId");

        const withTerminal = yield* relay.list({ deskThreadId, includeTerminal: true });
        assert.deepEqual(
          withTerminal.relays.map((r) => r.handoffKey),
          ["list-1", "list-2"],
        );

        const byPm2 = yield* relay.list({
          pmThreadId: pmThread2Id,
          projectId: pmProject2Id,
          includeTerminal: true,
        });
        assert.deepEqual(
          byPm2.relays.map((r) => r.handoffKey),
          ["list-2"],
        );

        const wrongDesk = yield* relay.list({ deskThreadId: deskThread2Id, includeTerminal: true });
        assert.deepEqual(wrongDesk.relays, []);

        // subscribe with replayCurrent: true replays active relays first, then streams live updates.
        const replayQueue = yield* relay
          .subscribe({ deskThreadId, replayCurrent: true })
          .pipe(Stream.toQueue({ capacity: "unbounded" }));
        const firstEvent = yield* Queue.take(replayQueue);
        assert.strictEqual(firstEvent.type, "desk-relay.updated");
        assert.strictEqual(firstEvent.relay.handoffKey, "list-1");
        assert.isNull(firstEvent.relay.clientAckedAt);
        yield* relay.ackDisplayed(
          { handoffKey: active1.handoffKey, deskThreadId, deskSurfaceGeneration: 1 },
          humanOwnerCaller,
        );
        const secondEvent = yield* Queue.take(replayQueue);
        assert.strictEqual(secondEvent.type, "desk-relay.updated");
        assert.strictEqual(secondEvent.relay.handoffKey, "list-1");
        assert.isNotNull(secondEvent.relay.clientAckedAt);

        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 101),
            states(state) AS (VALUES ('declined'), ('attached_to_desk'))
          INSERT INTO g3_desk_card_relays (
            environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation,
            card_kind, origin_id, origin_revision, desk_thread_id, desk_generation, desk_surface_generation,
            state, fallback_deadline_at, updated_at
          )
          SELECT ${environmentId}, state || n, ${pmProjectId}, 'item-' || state || n,
            ${pmThreadId}, ${ownerGeneration}, 'relayed_question', state || n, 1,
            ${deskThreadId}, 1, 1, state, 30000,
            strftime('%Y-%m-%dT%H:%M:%fZ', n, 'unixepoch')
          FROM ids CROSS JOIN states
        `;
        const capped = yield* relay.list({ deskThreadId, includeTerminal: true });
        const terminal = capped.relays.filter((r) => r.state === "declined");
        assert.lengthOf(terminal, 100);
        assert.lengthOf(
          capped.relays.filter((r) => r.state === "attached_to_desk"),
          102,
        );
        assert.notInclude(
          terminal.map((r) => r.handoffKey),
          "declined1",
        );
        assert.notInclude(
          terminal.map((r) => r.handoffKey),
          "list-2",
        );
        assert.deepEqual(
          (yield* relay.list({ pmThreadId: pmThread2Id, includeTerminal: true })).relays,
          byPm2.relays,
        );
        const liveKey = "list-live-after-replay";
        const replayed = yield* Effect.forkChild(
          relay.subscribe({ deskThreadId, replayCurrent: true, includeTerminal: true }).pipe(
            Stream.takeUntil((event) => event.relay.handoffKey === liveKey),
            Stream.runCollect,
          ),
          { startImmediately: true },
        );
        const { created: live } = yield* issueAndCreateRelayedQuestion(
          { handoffKey: liveKey, originId: liveKey, itemId: liveKey },
          "inv-list-live",
        );
        assert.deepEqual(
          (yield* Fiber.join(replayed)).map((event) => event.relay),
          [...capped.relays, live],
        );
      }).pipe(Effect.provide(makeLayer(defaultPolicy)), Effect.scoped),
  );
});

const fallbackRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly generation: number;
    readonly status: string;
    readonly attempts: number;
    readonly deliveredAt: string | null;
  }>`
    SELECT desk_surface_generation AS generation, status, attempt_count AS attempts,
      delivered_at AS deliveredAt
    FROM g3_desk_fallback_outbox WHERE environment_id = ${environmentId}
    ORDER BY desk_surface_generation
  `;
});

const withFallback = <A, E, R>(
  test: Effect.Effect<A, E, R>,
  send: (args: ReadonlyArray<string>) => Effect.Effect<boolean> = () => Effect.succeed(true),
) => test.pipe(Effect.provide(DeskFallback.layer({ environmentId, send })));

const rotateDesk = (from: ThreadId, to: ThreadId, expectedGeneration: number) =>
  Effect.gen(function* () {
    const relay = yield* DeskRelay.DeskRelay;
    const now = DateTime.formatIso(yield* DateTime.now);
    return yield* relay.advanceGeneration({
      action: "rotate",
      environmentId,
      projectId: deskProjectId,
      activeThreadId: to,
      previousThreadId: from,
      expectedGeneration,
      idempotencyKey: `rotate:${environmentId}:${deskProjectId}:${from}:${expectedGeneration}->${expectedGeneration + 1}:${to}`,
      rotatedAt: now,
      updatedAt: now,
      reason: "request",
    });
  });

describe("Desk fallback", () => {
  it.effect("scans idle ticks when SQLite prohibits write transactions", () =>
    withFallback(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fallback = yield* DeskFallback.DeskFallback;
        yield* sql`PRAGMA query_only = ON`;
        yield* fallback.scan();
        yield* TestClock.adjust("1 second");
        yield* fallback.scan();
        assert.deepEqual(yield* fallbackRows, []);
      }),
    ).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("rechecks eligibility when work becomes due before the write starts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDeskAndPm;
      const { created: acknowledged } = yield* issueAndCreateRelayedQuestion();
      const { created: arriving } = yield* issueAndCreateRelayedQuestion(
        { handoffKey: "arriving", originId: "origin-arriving", itemId: "item-arriving" },
        "inv-arriving",
      );
      yield* sql`
        UPDATE g3_desk_card_relays SET fallback_deadline_at = 30001, expires_at_ms = NULL
        WHERE environment_id = ${environmentId} AND handoff_key = ${arriving.handoffKey}
      `;
      yield* TestClock.adjust(30_000);

      const withTransaction: SqlClient.SqlClient["withTransaction"] = (effect) =>
        Effect.gen(function* () {
          yield* sql`
            UPDATE g3_desk_card_relays SET client_acked_at = '1970-01-01T00:00:30.000Z'
            WHERE environment_id = ${environmentId} AND handoff_key = ${acknowledged.handoffKey}
          `;
          yield* TestClock.adjust(1);
          return yield* sql.withTransaction(effect);
        });
      const interveningWrite = new Proxy(sql, {
        get: (target, key, receiver) =>
          key === "withTransaction" ? withTransaction : Reflect.get(target, key, receiver),
      });
      yield* withFallback(
        Effect.flatMap(DeskFallback.DeskFallback, (fallback) => fallback.scan()),
      ).pipe(Effect.provideService(SqlClient.SqlClient, interveningWrite));
      assert.deepEqual(yield* sql`SELECT handoff_key FROM g3_desk_fallback_outbox`, [
        { handoff_key: arriving.handoffKey },
      ]);
    }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect("enqueues one row per due surface and cancels the superseded surface", () =>
    withFallback(
      Effect.gen(function* () {
        const relay = yield* DeskRelay.DeskRelay;
        const fallback = yield* DeskFallback.DeskFallback;
        const pushes: Array<ReadonlyArray<string>> = [];
        yield* seedDeskAndPm;
        const { created } = yield* issueAndCreateRelayedQuestion();
        yield* issueAndCreateRelayedQuestion(
          {
            handoffKey: "relay-expiring",
            originId: "origin-expiring",
            itemId: "item-expiring",
            expiresAt: "1970-01-01T00:00:30.000Z",
          },
          "inv-expiring",
        );
        yield* TestClock.adjust(29_999);
        yield* fallback.scan();
        assert.deepEqual(yield* fallbackRows, []);
        yield* TestClock.adjust(1);
        yield* Effect.all([fallback.scan(), fallback.scan()], { concurrency: 2 });
        assert.deepEqual(yield* fallbackRows, [
          { generation: 0, status: "pending", attempts: 0, deliveredAt: null },
        ]);
        const attached = yield* relay.attach({ handoffKey: created.handoffKey });
        assert.strictEqual(attached.relay.fallbackDeadlineAtMs, 30_000);
        yield* fallback.scan();
        yield* fallback.scan();
        assert.deepEqual(yield* fallbackRows, [
          { generation: 0, status: "cancelled", attempts: 0, deliveredAt: null },
          { generation: 1, status: "pending", attempts: 0, deliveredAt: null },
        ]);
        yield* withFallback(
          Effect.flatMap(DeskFallback.DeskFallback, (worker) => worker.deliver()),
          (args) =>
            Effect.sync(() => {
              pushes.push(args);
              return true;
            }),
        );
        assert.deepEqual(pushes, [
          [
            "-p",
            "high",
            "-t",
            "bell",
            "Desk input waiting",
            "PM 1 (attached_to_desk) https://app.t3.codes/threads/env-desk-relay/pm-thread-1 [handoff:relay-q- g1]",
          ],
        ]);
      }),
    ).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect(
    "delivers a persisted row after the scanner has stopped and waits for push success",
    () =>
      Effect.gen(function* () {
        yield* seedDeskAndPm;
        yield* issueAndCreateRelayedQuestion();
        yield* TestClock.adjust("30 seconds");
        yield* withFallback(Effect.flatMap(DeskFallback.DeskFallback, (worker) => worker.scan()));
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<boolean>();
        const worker = yield* Effect.forkChild(
          withFallback(
            Effect.flatMap(DeskFallback.DeskFallback, (worker) => worker.deliver()),
            () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          ),
        );
        yield* Effect.raceFirst(Deferred.await(started), Fiber.join(worker));
        assert.deepEqual(yield* fallbackRows, [
          { generation: 0, status: "pending", attempts: 1, deliveredAt: null },
        ]);
        yield* Deferred.succeed(finish, true);
        yield* Fiber.join(worker);
        assert.deepEqual(yield* fallbackRows, [
          {
            generation: 0,
            status: "delivered",
            attempts: 1,
            deliveredAt: "1970-01-01T00:00:30.000Z",
          },
        ]);
      }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect("retries a failed push at its next attempt time", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDeskAndPm;
      yield* issueAndCreateRelayedQuestion();
      yield* TestClock.adjust("30 seconds");
      let attempts = 0;
      yield* withFallback(
        Effect.gen(function* () {
          const fallback = yield* DeskFallback.DeskFallback;
          yield* fallback.scan();
          yield* fallback.deliver();
          let [row] = yield* fallbackRows;
          assert.include(row, { status: "pending", attempts: 1, deliveredAt: null });
          yield* fallback.deliver();
          assert.strictEqual(attempts, 1);
          const [retry] = yield* sql<{ readonly next_attempt_at: number }>`
            SELECT next_attempt_at FROM g3_desk_fallback_outbox
          `;
          assert.isAbove(retry!.next_attempt_at, 30_000);
          yield* TestClock.adjust(retry!.next_attempt_at - 30_000);
          yield* fallback.deliver();
          [row] = yield* fallbackRows;
          assert.include(row, { status: "delivered", attempts: 2 });
        }),
        () => Effect.sync(() => ++attempts > 1),
      );
    }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect("replays a successful push when its delivery transaction was lost", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDeskAndPm;
      yield* issueAndCreateRelayedQuestion();
      yield* TestClock.adjust("30 seconds");
      yield* sql`
        CREATE TEMP TRIGGER lose_delivery BEFORE UPDATE OF status ON g3_desk_fallback_outbox
        WHEN NEW.status = 'delivered' BEGIN SELECT RAISE(ABORT, 'lost delivery commit'); END
      `;
      let pushes = 0;
      const send = () =>
        Effect.sync(() => {
          pushes += 1;
          return true;
        });
      yield* withFallback(
        Effect.gen(function* () {
          const fallback = yield* DeskFallback.DeskFallback;
          yield* fallback.scan();
          const result = yield* Effect.result(fallback.deliver());
          assert.isTrue(Result.isFailure(result));
        }),
        send,
      );
      assert.strictEqual(pushes, 1);
      let [row] = yield* fallbackRows;
      assert.include(row, { status: "pending", attempts: 1, deliveredAt: null });
      yield* sql`DROP TRIGGER lose_delivery`;
      const [retry] = yield* sql<{ readonly next_attempt_at: number }>`
        SELECT next_attempt_at FROM g3_desk_fallback_outbox
      `;
      yield* TestClock.adjust(retry!.next_attempt_at - 30_000);
      yield* withFallback(
        Effect.flatMap(DeskFallback.DeskFallback, (worker) => worker.deliver()),
        send,
      );
      assert.strictEqual(pushes, 2);
      [row] = yield* fallbackRows;
      assert.include(row, { status: "delivered", attempts: 2 });
    }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect.each(["ack", "answer"] as const)(
    "skips an outbox row cancelled by %s before delivery",
    (action) =>
      withFallback(
        Effect.gen(function* () {
          const relay = yield* DeskRelay.DeskRelay;
          const fallback = yield* DeskFallback.DeskFallback;
          yield* seedDeskAndPm;
          const { created } = yield* issueAndCreateRelayedQuestion();
          yield* relay.attach({ handoffKey: created.handoffKey });
          yield* TestClock.adjust("30 seconds");
          yield* fallback.scan();
          assert.include((yield* fallbackRows)[0], { status: "pending" });
          if (action === "ack") {
            yield* relay.ackDisplayed(
              { handoffKey: created.handoffKey, deskThreadId, deskSurfaceGeneration: 1 },
              humanOwnerCaller,
            );
          } else {
            yield* relay.answer(
              {
                handoffKey: created.handoffKey,
                commandId: CommandId.make("fallback-answer"),
                deskThreadId,
                deskGeneration: 1,
                originRevision: 1,
                answer: { kind: "relayed_question", optionId: "yes" },
              },
              humanOwnerCaller,
            );
          }
          yield* fallback.deliver();
          yield* fallback.scan();
          assert.deepEqual(yield* fallbackRows, [
            { generation: 1, status: "cancelled", attempts: 0, deliveredAt: null },
          ]);
        }),
        () => Effect.die("a cancelled row must not send"),
      ).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect(
    "preserves the initial deadline across rapid rotations and rearms a delivered fallback on the next rotation",
    () =>
      withFallback(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fallback = yield* DeskFallback.DeskFallback;
          const relay = yield* DeskRelay.DeskRelay;
          yield* seedDeskAndPm;
          const extraDeskThreads = [
            "desk-thread-3",
            "desk-thread-4",
            "desk-thread-5",
            "desk-thread-6",
          ].map((id) => ThreadId.make(id));
          for (const threadId of extraDeskThreads) {
            yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
            VALUES (${threadId}, ${deskProjectId}, 'Desk', 'instance', 'full-access', 'default', '{}', 'now', 'now')
          `;
          }
          yield* sql`
          INSERT INTO g3_desk_card_relays (
            environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation,
            card_kind, origin_id, origin_revision, desk_thread_id, desk_generation, desk_surface_generation,
            state, fallback_deadline_at, expires_at_ms, updated_at
          ) VALUES (
            ${environmentId}, 'secret-rotation', ${pmProjectId}, 'item-sec', ${pmThreadId}, ${ownerGeneration},
            'secret_request', 'sec-origin', 1, ${deskThreadId}, 1, 1,
            'attached_to_desk', 30000, 120000, '1970-01-01T00:00:00.000Z'
          )
        `;
          const successors = [deskThread2Id, ...extraDeskThreads];
          let previous = deskThreadId;
          for (const [index, successor] of successors.slice(0, 3).entries()) {
            yield* TestClock.adjust("8 seconds");
            yield* rotateDesk(previous, successor, index + 1);
            const { relays } = yield* relay.list({ deskThreadId: successor });
            assert.include(relays[0], {
              state: "needs_resurface",
              deskSurfaceGeneration: index + 2,
              fallbackDeadlineAtMs: 30_000,
              clientAckedAt: null,
            });
            previous = successor;
          }
          yield* TestClock.adjust("6 seconds");
          yield* fallback.scan();
          assert.include((yield* fallbackRows)[0], { generation: 4, status: "pending" });
          yield* rotateDesk(previous, successors[3]!, 4);
          yield* fallback.scan();
          yield* fallback.deliver();
          const [superseded, delivered] = yield* fallbackRows;
          assert.include(superseded, { generation: 4, status: "cancelled", attempts: 0 });
          assert.include(delivered, { generation: 5, status: "delivered" });
          yield* TestClock.adjust("2 seconds");
          yield* rotateDesk(successors[3]!, successors[4]!, 5);
          const { relays } = yield* relay.list({ deskThreadId: successors[4]! });
          assert.include(relays[0], {
            state: "needs_resurface",
            deskSurfaceGeneration: 6,
            fallbackDeadlineAtMs: 62_000,
          });
          const [stamps] = yield* sql<{
            readonly enqueued: string | null;
            readonly delivered: string | null;
          }>`
          SELECT fallback_enqueued_at AS enqueued, fallback_delivered_at AS delivered FROM g3_desk_card_relays
        `;
          assert.deepEqual(stamps, { enqueued: null, delivered: "1970-01-01T00:00:30.000Z" });
          yield* fallback.scan();
          assert.lengthOf(yield* fallbackRows, 2);
        }),
      ).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );

  it.effect("publishes the reattached question to the successor once after the fence commits", () =>
    Effect.gen(function* () {
      const relay = yield* DeskRelay.DeskRelay;
      const fence = yield* DeskFence.DeskFence;
      yield* seedDeskAndPm;
      yield* issueAndCreateRelayedQuestion();
      const stream = yield* Effect.forkChild(
        relay.subscribe({ deskThreadId: deskThread2Id }).pipe(
          Stream.tap(() =>
            Effect.map(fence.read(), (row) => assert.strictEqual(row.deskGeneration, 2)),
          ),
          Stream.takeUntil((event) => event.relay.clientAckedAt !== null),
          Stream.runCollect,
        ),
        { startImmediately: true },
      );
      yield* rotateDesk(deskThreadId, deskThread2Id, 1);
      yield* rotateDesk(deskThreadId, deskThread2Id, 1);
      yield* relay.ackDisplayed(
        { handoffKey: "relay-q-1", deskThreadId: deskThread2Id, deskSurfaceGeneration: 1 },
        humanOwnerCaller,
      );
      const events = yield* Fiber.join(stream);
      assert.lengthOf(events, 2);
      assert.include(events[0]?.relay, {
        state: "attached_to_desk",
        deskGeneration: 2,
        deskSurfaceGeneration: 1,
        fallbackDeadlineAtMs: 30_000,
        clientAckedAt: null,
      });
    }).pipe(Effect.provide(makeLayer(defaultPolicy))),
  );
});
