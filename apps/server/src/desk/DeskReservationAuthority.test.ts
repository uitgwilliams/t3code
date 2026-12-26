import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { DeskReservation } from "@t3tools/contracts/desk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as DeskFence from "./DeskFence.ts";
import { canonicalDeskJson, deskSha256 } from "./DeskJson.ts";
import * as Evidence from "./DeskProviderEvidence.ts";
import * as Authority from "./DeskReservationAuthority.ts";

const environmentId = EnvironmentId.make("environment");
const deskThreadId = ThreadId.make("desk-thread");
const pmThreadId = ThreadId.make("pm-thread");
const projectId = ProjectId.make("pm-project");
const ownerGeneration = "a".repeat(32);
const dependencies = Layer.merge(
  DeskFence.layer(environmentId),
  Evidence.layer(environmentId, "boot"),
);
const makeLayer = (policy: Parameters<typeof Authority.layer>[0]["policy"]) =>
  Authority.layer({ environmentId, serverInstanceId: "boot", policy }).pipe(
    Layer.provideMerge(dependencies),
    Layer.provideMerge(Sqlite.layerMemory),
  );
const layer = makeLayer(() => ({ allows: () => true, ownerGeneration: () => ownerGeneration }));

const seedAuthority = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE g3_desk_generation_fence SET environment_id = ${environmentId}, project_id = 'desk-project',
      active_thread_id = ${deskThreadId}, desk_generation = 1, last_idempotency_key = 'bootstrap'
  `;
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id)
    VALUES (${projectId}, 'Project', '/fixture', '[]', 'now', 'now', ${pmThreadId})`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
    VALUES (${pmThreadId}, ${projectId}, 'PM', 'instance', 'full-access', 'default', '{"lineage":{"parentThreadId":null}}', 'now', 'now')`;
});

it.effect.each([
  { driver: "codex", responseCapability: "message", nativeRequestId: "async:question" },
  { driver: "codex", responseCapability: "live", nativeRequestId: "question" },
  { driver: "claudeAgent", responseCapability: "live", nativeRequestId: "question" },
  { driver: "antigravity", responseCapability: "live", nativeRequestId: "question" },
] as const)(
  "claims exact provider evidence and makes lookup credentials single-use ($driver, $responseCapability)",
  ({ driver, responseCapability, nativeRequestId }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const auth = yield* Authority.DeskReservationAuthority;
      const evidence = yield* Evidence.DeskProviderEvidence;
      const now = yield* Clock.currentTimeMillis;
      const reservation = {
        schema: 1,
        handoffKey: "key",
        itemId: "item",
        cardKind: "user_input",
        environmentId,
        projectId,
        pmThreadId,
        ownerGeneration,
        deskThreadId,
        deskGeneration: 1,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 120_000)),
        driver,
        responseCapability,
        originId: "origin",
        originRevision: 1,
        runId: RunId.make("run"),
        providerTurnId: ProviderTurnId.make("turn"),
        nativeRequestId,
        questions: [
          { id: "question", question: "Which option?", options: [{ id: "a", label: "A" }] },
        ],
      } as const satisfies DeskReservation;
      const issue = {
        operation: "create",
        reservationId: reservation.handoffKey,
        callerRole: "server",
        callerThreadId: pmThreadId,
        reservation,
        invocationId: "invoke",
        envelopeSha256: deskSha256(canonicalDeskJson(reservation)),
      } as const;
      yield* seedAuthority;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, status, provider_thread_id, provider, provider_instance_id, payload_json, ordinal, requested_at)
      VALUES ('run', ${pmThreadId}, 'running', 'provider', 'instance', 'instance', '{"activeAttemptId":"attempt"}', 1, 'now')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, driver, provider, provider_instance_id, payload_json, status, updated_at)
      VALUES ('provider', ${pmThreadId}, ${driver}, 'instance', 'instance', '{}', 'active', 'now')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, provider_thread_id, run_attempt_id, thread_id, status, payload_json, ordinal, node_id)
      VALUES ('turn', 'provider', 'attempt', ${pmThreadId}, 'running', '{}', 1, 'node')`;
      assert.propertyVal(yield* Effect.flip(auth.issue(issue)), "code", "reservation_grant_denied");
      const observation = {
        ...reservation,
        runAttemptId: RunAttemptId.make("attempt"),
        providerInstanceId: ProviderInstanceId.make("instance"),
        providerThreadId: ProviderThreadId.make("provider"),
      };
      const changedReservation = (updated: typeof reservation | DeskReservation) => ({
        ...issue,
        reservation: updated,
        reservationId: updated.handoffKey,
        envelopeSha256: deskSha256(canonicalDeskJson(updated)),
      });
      assert.isTrue(yield* evidence.register(observation));
      assert.isFalse(yield* evidence.register(observation));
      assert.isFalse(yield* evidence.registerRetry(observation));
      for (const update of [{ handoffKey: "other-key" }, { itemId: "other-item" }] as const) {
        const error = yield* Effect.flip(
          auth.issue(changedReservation({ ...reservation, ...update })),
        );
        assert.propertyVal(error, "cause", "native_request_evidence_mismatch");
      }
      assert.propertyVal(
        yield* Effect.flip(
          auth.issue(changedReservation({ ...reservation, ownerGeneration: "b".repeat(32) })),
        ),
        "cause",
        "stale_owner_generation",
      );
      const wrongPrefix = changedReservation({
        ...reservation,
        nativeRequestId: responseCapability === "message" ? "question" : "async:question",
      });
      assert.propertyVal(yield* Effect.flip(auth.issue(wrongPrefix)), "code", "invalid_request");

      yield* TestClock.adjust("30 seconds");
      assert.propertyVal(
        yield* Effect.flip(auth.issue(issue)),
        "cause",
        "native_request_evidence_expired",
      );
      assert.isFalse(yield* evidence.registerRetry({ ...observation, handoffKey: "other-key" }));
      assert.isFalse(yield* evidence.registerRetry({ ...observation, itemId: "other-item" }));
      assert.isTrue(yield* evidence.registerRetry(observation));
      yield* evidence.withdraw(observation, false);
      assert.propertyVal(
        yield* Effect.flip(auth.issue(issue)),
        "cause",
        "native_request_evidence_missing",
      );
      assert.isTrue(yield* evidence.registerRetry(observation));

      yield* sql`CREATE TABLE desk_mint_parent (id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE desk_mint_child (
      id TEXT REFERENCES desk_mint_parent (id) DEFERRABLE INITIALLY DEFERRED
    )`;
      yield* sql`CREATE TRIGGER desk_mint_reject_commit AFTER INSERT ON g3_desk_reservation_grants
      BEGIN INSERT INTO desk_mint_child VALUES ('missing'); END`;
      assert.propertyVal(yield* Effect.flip(auth.issue(issue)), "code", "storage_error");
      assert.deepEqual(yield* sql`SELECT grant_id FROM g3_desk_reservation_grants`, []);
      yield* sql`DROP TRIGGER desk_mint_reject_commit`;

      const concurrent = yield* Effect.forEach(
        [issue, { ...issue, invocationId: "concurrent" }],
        (input) => auth.issue(input).pipe(Effect.result),
        { concurrency: 2 },
      );
      const winner = concurrent.find((result) => result._tag === "Success");
      const loser = concurrent.find((result) => result._tag === "Failure");
      assert.isDefined(winner);
      assert.isDefined(loser);
      assert.propertyVal(loser.failure, "cause", "native_request_evidence_replayed");
      const created = winner.success;
      assert.propertyVal(
        yield* Effect.flip(auth.issue({ ...issue, invocationId: "other" })),
        "cause",
        "native_request_evidence_replayed",
      );
      assert.isTrue(yield* evidence.registerRetry(observation));
      assert.propertyVal(
        yield* Effect.flip(
          auth.issue(changedReservation({ ...reservation, handoffKey: "other-key" })),
        ),
        "code",
        "handoff_key_conflict",
      );
      const replacement = yield* auth.issue({ ...issue, invocationId: "retry" });
      assert.deepEqual(
        yield* sql`SELECT revoke_reason FROM g3_desk_reservation_grants WHERE grant_id = ${created.grantId}`,
        [{ revoke_reason: "superseded_by_reissue" }],
      );

      for (const disposition of [
        "reconciled",
        "pending_removed_project_maintenance",
        "pending_ordinary_reconciliation",
      ]) {
        yield* sql`
        INSERT INTO g3_desk_orphan_keys (
          environment_id, reservation_id, project_id, item_id, disposition, recorded_at_ms, updated_at_ms
        ) VALUES (${environmentId}, 'key', ${projectId}, 'item', ${disposition}, 0, 0)
      `;
        assert.propertyVal(
          yield* Effect.flip(auth.issue({ ...issue, invocationId: "blocked" })),
          "code",
          "handoff_key_immutable",
        );
        yield* sql`DELETE FROM g3_desk_orphan_keys WHERE reservation_id = 'key'`;
      }

      const superseded = {
        ...observation,
        handoffKey: "superseded",
        nativeRequestId: nativeRequestId + "-superseded",
      };
      assert.isTrue(yield* evidence.register(superseded));
      const supersededIssue = changedReservation({
        ...reservation,
        handoffKey: superseded.handoffKey,
        nativeRequestId: superseded.nativeRequestId,
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"activeAttemptId":"new-attempt"}'`;
      assert.propertyVal(
        yield* Effect.flip(auth.issue(supersededIssue)),
        "cause",
        "native_request_evidence_mismatch",
      );
      assert.isFalse(yield* evidence.registerRetry(superseded));

      const caller = { kind: "internal_server", pmThreadId } as const;
      const access = { ...replacement, environmentId, expectedCardKind: "user_input" } as const;
      const verify = (value: typeof access) =>
        sql.withTransaction(auth.verify(value, caller, () => {}));
      assert.isNull(yield* verify({ ...access, credential: replacement.credential + "0" }));
      assert.isNotNull(yield* verify(access));
      assert.isNull(yield* verify(access));
      yield* TestClock.adjust("25 hours");
      const lookup = yield* auth.issue({
        operation: "lookup",
        reservationId: "key",
        callerRole: "pm",
        callerThreadId: pmThreadId,
      });
      const inspect = { ...lookup, environmentId, expectedCardKind: "user_input" } as const;
      assert.isNotNull(yield* verify(inspect));
      assert.isNull(yield* verify(inspect));
      assert.deepEqual(
        yield* sql`SELECT credential_sha256 FROM g3_desk_reservation_grants WHERE grant_id = ${replacement.grantId}`,
        [{ credential_sha256: deskSha256(replacement.credential) }],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("does not mint secret create or lookup grants when secret admission is disabled", () => {
  let secretsEnabled = false;
  const authorityLayer = makeLayer(() => ({
    allows: (_projectId, kind) => kind !== "secret_request" || secretsEnabled,
    ownerGeneration: () => ownerGeneration,
  }));

  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const auth = yield* Authority.DeskReservationAuthority;
    const now = yield* Clock.currentTimeMillis;
    yield* seedAuthority;
    const reservation = {
      schema: 1,
      handoffKey: "secret-key",
      itemId: "item",
      cardKind: "secret_request",
      environmentId,
      projectId,
      pmThreadId,
      ownerGeneration,
      deskThreadId,
      deskGeneration: 1,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 120_000)),
      consumerThreadId: pmThreadId,
      label: "Deployment credential",
      reasonSha256: deskSha256("deployment"),
      delivery: "secretRef",
      fields: [{ id: "credential", label: "Credential" }],
    } as const satisfies DeskReservation;
    const caller = { callerRole: "pm", callerThreadId: pmThreadId } as const;
    const create = {
      ...caller,
      operation: "create",
      reservationId: reservation.handoffKey,
      invocationId: "invoke",
      envelopeSha256: deskSha256(canonicalDeskJson(reservation)),
      reservation,
    } as const;

    assert.propertyVal(yield* Effect.flip(auth.issue(create)), "cause", "desk_opt_in_disabled");
    assert.deepEqual(yield* sql`SELECT grant_id FROM g3_desk_reservation_grants`, []);

    secretsEnabled = true;
    const grant = yield* auth.issue(create);
    // Simulate a reservation consumed before secret admission was disabled.
    yield* sql`UPDATE g3_desk_reservation_grants SET consumed_at_ms = ${now}
      WHERE grant_id = ${grant.grantId}`;
    secretsEnabled = false;
    const lookupError = yield* auth
      .issue({ ...caller, operation: "lookup", reservationId: reservation.handoffKey })
      .pipe(Effect.match({ onFailure: ({ code }) => code, onSuccess: () => null }));
    assert.strictEqual(lookupError, "reservation_grant_denied");
    assert.deepEqual(yield* sql`SELECT grant_id FROM g3_desk_reservation_grants`, [
      { grant_id: grant.grantId },
    ]);
  }).pipe(Effect.provide(authorityLayer));
});
