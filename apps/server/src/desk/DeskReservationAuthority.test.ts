import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type DeskReservation,
} from "@t3tools/contracts";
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
const policy = () => ({ allows: () => true, ownerGeneration: () => ownerGeneration });
const dependencies = Layer.merge(DeskFence.layer(environmentId), Evidence.layer);
const layer = Authority.layer({ environmentId, serverInstanceId: "boot", policy }).pipe(
  Layer.provideMerge(dependencies),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.effect("requires unspent exact provider evidence and makes lookup credentials single-use", () =>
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
      driver: "codex",
      responseCapability: "message",
      originId: "origin",
      originRevision: 1,
      runId: RunId.make("run"),
      providerTurnId: ProviderTurnId.make("turn"),
      nativeRequestId: "async:question",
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
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, status, provider_thread_id, provider, provider_instance_id, payload_json, ordinal, requested_at)
      VALUES ('run', ${pmThreadId}, 'running', 'provider', 'instance', 'instance', '{"activeAttemptId":"attempt"}', 1, 'now')`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, driver, provider, provider_instance_id, payload_json, status, updated_at)
      VALUES ('provider', ${pmThreadId}, 'codex', 'instance', 'instance', '{}', 'active', 'now')`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, provider_thread_id, run_attempt_id, thread_id, status, payload_json, ordinal, node_id)
      VALUES ('turn', 'provider', 'attempt', ${pmThreadId}, 'running', '{}', 1, 'node')`;
    assert.propertyVal(yield* Effect.flip(auth.issue(issue)), "code", "reservation_grant_denied");
    yield* evidence.observe({ ...reservation, nativeRequestId: "wrong" });
    assert.propertyVal(yield* Effect.flip(auth.issue(issue)), "code", "reservation_grant_denied");
    yield* evidence.observe(reservation);
    const created = yield* auth.issue(issue);
    yield* evidence.observe(reservation);
    assert.propertyVal(
      yield* Effect.flip(auth.issue({ ...issue, invocationId: "other" })),
      "code",
      "reservation_grant_denied",
    );

    const caller = { kind: "internal_server", pmThreadId } as const;
    const access = { ...created, environmentId, expectedCardKind: "user_input" } as const;
    const verify = (value: typeof access) =>
      sql.withTransaction(auth.verify(value, caller, () => {}));
    assert.isNull(yield* verify({ ...access, credential: created.credential + "0" }));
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
      yield* sql`SELECT credential_sha256 FROM g3_desk_reservation_grants WHERE grant_id = ${created.grantId}`,
      [{ credential_sha256: deskSha256(created.credential) }],
    );
  }).pipe(Effect.provide(layer)),
);
