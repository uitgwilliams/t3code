import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as DeskFence from "./DeskFence.ts";
import * as DeskDispatchPolicy from "./DeskDispatchPolicy.ts";

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("desk");
const first = ThreadId.make("first");
const second = ThreadId.make("second");
const updatedAt = "2026-12-14T12:00:00.000Z";
const bootstrap = {
  action: "bootstrap",
  environmentId,
  projectId,
  activeThreadId: first,
  expectedGeneration: 0,
  updatedAt,
} as const;
const rotate = {
  action: "rotate",
  environmentId,
  projectId,
  activeThreadId: second,
  previousThreadId: first,
  expectedGeneration: null,
  idempotencyKey: "rotate:environment:desk:first:1->2:second",
  updatedAt,
  rotatedAt: updatedAt,
  reason: "request",
} as const;

const configuredLayer = (env: Record<string, string>) =>
  DeskFence.layer(environmentId).pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );
const layer = configuredLayer({});
const armedLayer = configuredLayer({
  T3CODE_DESK_INTAKE: "1",
  T3CODE_DESK_INTAKE_PROJECT_ID: projectId,
});

it.effect("bootstraps explicitly and preserves the committed row on a rotation retry", () =>
  Effect.gen(function* () {
    const fence = yield* DeskFence.DeskFence;
    assert.strictEqual(yield* fence.resolveThread(first), "dormant");
    assert.include(yield* fence.read(), { deskGeneration: 0, environmentId: null });
    assert.propertyVal(yield* Effect.flip(fence.advance(rotate)), "code", "desk_fence_unavailable");
    assert.propertyVal(
      yield* Effect.flip(fence.advance({ ...rotate, expectedGeneration: 1 })),
      "code",
      "desk_fence_reset_detected",
    );
    assert.propertyVal(
      yield* Effect.flip(fence.bootstrap(bootstrap)),
      "code",
      "desk_generation_mismatch",
    );
    const sql = yield* SqlClient.SqlClient;
    for (const id of [first, second]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
        VALUES (${id}, ${projectId}, 'Desk', 'instance', 'full-access', 'default', '{"lineage":{"parentThreadId":null}}', 'now', 'now')
      `;
    }
    const initial = yield* fence.bootstrap(bootstrap);
    assert.include(initial, { deskGeneration: 1, activeThreadId: first, previousThreadId: null });
    assert.deepEqual(
      yield* fence.bootstrap({ ...bootstrap, updatedAt: "2026-12-14T12:01:00.000Z" }),
      initial,
    );
    const next = yield* fence.advance(rotate);
    assert.include(next, { deskGeneration: 2, previousGeneration: 1, previousThreadId: first });
    assert.deepEqual(
      yield* fence.advance({ ...rotate, rotatedAt: "2026-12-14T12:01:00.000Z" }),
      next,
    );
    assert.propertyVal(
      yield* Effect.flip(fence.advance({ ...rotate, activeThreadId: ThreadId.make("third") })),
      "code",
      "desk_generation_mismatch",
    );
    assert.propertyVal(
      yield* Effect.flip(
        fence.advance({
          ...rotate,
          activeThreadId: first,
          previousThreadId: second,
          expectedGeneration: 2,
          idempotencyKey: "rotate:environment:desk:second:2->3:first",
        }),
      ),
      "code",
      "retired_desk_thread",
    );
    assert.deepEqual(yield* fence.read(), next);
  }).pipe(Effect.provide(layer)),
);

it.effect("resolves stored Desk ancestry and refuses an unresolvable or spoofed target", () =>
  Effect.gen(function* () {
    const fence = yield* DeskFence.DeskFence;
    const sql = yield* SqlClient.SqlClient;
    const otherProject = ProjectId.make("other");
    const child = ThreadId.make("child");
    const unrelated = ThreadId.make("unrelated");
    const threads = [
      { id: first, project: projectId, parent: null },
      { id: second, project: otherProject, parent: null },
      { id: child, project: otherProject, parent: second },
      { id: unrelated, project: otherProject, parent: null },
    ];
    for (const { id, project, parent } of threads) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
        VALUES (${id}, ${project}, 'Desk', 'instance', 'full-access', 'default',
          ${JSON.stringify({ lineage: { parentThreadId: parent } })}, 'now', 'now')
      `;
    }
    yield* sql`
      INSERT INTO g3_desk_retired_threads (environment_id, thread_id)
      VALUES (${environmentId}, ${second})
    `;

    assert.strictEqual(yield* fence.resolveThread(first), "protected");
    assert.strictEqual(yield* fence.resolveThread(second), "protected");
    assert.strictEqual(yield* fence.resolveThread(child), "protected");
    assert.strictEqual(yield* fence.resolveThread(unrelated), "unrelated");
    yield* sql`
      UPDATE g3_desk_generation_fence SET environment_id = ${environmentId},
        project_id = ${projectId}, active_thread_id = ${first}, desk_generation = 2,
        previous_thread_id = ${second}, previous_generation = 1, rotated_at = 'now',
        last_idempotency_key = 'rotate'
      WHERE id = 1
    `;
    yield* sql`DELETE FROM g3_desk_retired_threads WHERE thread_id = ${second}`;
    assert.strictEqual(yield* fence.resolveThread(second), "protected");
    const commandId = CommandId.make("control");
    const runId = RunId.make("run");
    const requestId = RuntimeRequestId.make("request");
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${first}, 1, 'instance', 'running', 'now', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
      VALUES ('turn', ${first}, 'provider-thread', 'node', 1, 'running', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, created_at, payload_json)
      VALUES (${requestId}, ${first}, 'node', 'turn', 'user_input', 'pending', 'now', '{}')
    `;
    const common = { commandId, threadId: first, shownDeskGeneration: 2 };
    for (const control of [
      { ...common, type: "thread.stop" as const },
      { ...common, type: "run.interrupt" as const, runId },
      { ...common, type: "queued-run.cancel" as const, runId },
      { ...common, type: "thread.user-input.dismiss" as const, requestId },
    ]) {
      assert.isDefined(yield* DeskDispatchPolicy.admit(fence, control, true));
      assert.propertyVal(
        yield* Effect.flip(
          DeskDispatchPolicy.admit(fence, { ...control, shownDeskGeneration: 1 }, true),
        ),
        "code",
        "desk_intake_refused",
      );
      assert.propertyVal(
        yield* Effect.flip(
          DeskDispatchPolicy.admit(fence, { ...control, deskIntakeUnexpectedFields: true }, true),
        ),
        "code",
        "desk_intake_refused",
      );
    }
    for (const control of [
      { ...common, type: "run.interrupt" as const, runId: RunId.make("wrong") },
      { ...common, type: "queued-run.cancel" as const, runId: RunId.make("wrong") },
      {
        ...common,
        type: "thread.user-input.dismiss" as const,
        requestId: RuntimeRequestId.make("wrong"),
      },
    ]) {
      assert.propertyVal(
        yield* Effect.flip(DeskDispatchPolicy.admit(fence, control, true)),
        "code",
        "desk_intake_refused",
      );
    }
    const forkPoint = { type: "latest_stable" } as const;
    const provenance = { createdBy: "user", creationSource: "web" } as const;
    for (const target of [
      { type: "thread.delete" as const, threadId: second, commandId },
      { type: "thread.archive" as const, threadId: child, commandId },
      {
        type: "thread.create" as const,
        threadId: ThreadId.make("new"),
        projectId,
        commandId,
        title: "test",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        ...provenance,
      },
      {
        type: "thread.fork" as const,
        sourceThreadId: first,
        targetThreadId: ThreadId.make("new-fork"),
        sourcePoint: forkPoint,
        ...provenance,
        commandId,
      },
      {
        type: "thread.merge_back" as const,
        sourceThreadId: unrelated,
        targetThreadId: first,
        sourcePoint: forkPoint,
        ...provenance,
        commandId,
      },
      {
        type: "message.dispatch" as const,
        threadId: unrelated,
        senderThreadId: first,
        ...provenance,
        commandId,
        messageId: MessageId.make("message"),
        text: "test",
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
      },
    ]) {
      assert.propertyVal(
        yield* Effect.flip(DeskDispatchPolicy.admit(fence, target, true)),
        "code",
        "desk_intake_refused",
      );
    }
    assert.isUndefined(
      yield* DeskDispatchPolicy.admit(
        fence,
        { type: "thread.archive", threadId: unrelated, commandId },
        true,
      ),
    );
    yield* sql`UPDATE g3_desk_generation_fence SET environment_id = 'different' WHERE id = 1`;
    assert.propertyVal(
      yield* Effect.flip(fence.resolveThread(ThreadId.make("new"), undefined, true)),
      "code",
      "desk_intake_refused",
    );
    yield* sql`UPDATE g3_desk_generation_fence SET environment_id = ${environmentId} WHERE id = 1`;
    for (const resolution of [
      fence.resolveThread(first, otherProject),
      fence.resolveThread(ThreadId.make("missing")),
    ]) {
      assert.propertyVal(yield* Effect.flip(resolution), "code", "desk_intake_refused");
    }
    yield* sql`DROP TABLE g3_desk_generation_fence`;
    const failure = yield* Effect.flip(fence.resolveThread(unrelated));
    assert.strictEqual(failure.code, "desk_intake_refused");
    assert.isUndefined(failure.cause);
  }).pipe(Effect.provide(armedLayer)),
);

it.effect("stays armed when deployment configuration loses the project pin", () =>
  Effect.gen(function* () {
    const fence = yield* DeskFence.DeskFence;
    assert.propertyVal(
      yield* Effect.flip(fence.resolveThread(first)),
      "code",
      "desk_intake_refused",
    );
    assert.propertyVal(
      yield* Effect.flip(fence.bootstrap(bootstrap)),
      "code",
      "desk_intake_refused",
    );
  }).pipe(Effect.provide(configuredLayer({ T3CODE_DESK_INTAKE: "1" }))),
);

it.effect("requires the shown positive generation inside the commit transaction", () =>
  Effect.gen(function* () {
    const fence = yield* DeskFence.DeskFence;
    const sql = yield* SqlClient.SqlClient;
    const input = { threadId: first, projectId, generation: 1 };
    for (const id of [first, second]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, payload_json, created_at, updated_at)
        VALUES (${id}, ${projectId}, 'Desk', 'instance', 'full-access', 'default', '{"lineage":{"parentThreadId":null}}', 'now', 'now')
      `;
    }
    assert.propertyVal(
      yield* Effect.flip(sql.withTransaction(fence.requireIntakeBinding(input))),
      "code",
      "desk_intake_refused",
    );
    yield* sql`
      UPDATE g3_desk_generation_fence
      SET environment_id = ${environmentId}, project_id = ${projectId}, active_thread_id = ${first},
        desk_generation = 1, last_idempotency_key = 'bootstrap:environment:desk:first:0->1'
      WHERE id = 1
    `;
    assert.propertyVal(
      yield* Effect.flip(fence.requireIntakeBinding(input)),
      "code",
      "desk_intake_refused",
    );
    assert.propertyVal(
      yield* Effect.flip(
        sql.withTransaction(fence.requireIntakeBinding({ ...input, generation: undefined })),
      ),
      "code",
      "desk_intake_refused",
    );
    yield* sql.withTransaction(fence.requireIntakeBinding(input));
    yield* sql`
      UPDATE g3_desk_generation_fence
      SET previous_thread_id = ${first}, previous_generation = 1, active_thread_id = ${second},
        desk_generation = 2, rotated_at = ${updatedAt}, last_idempotency_key = ${rotate.idempotencyKey}
      WHERE id = 1
    `;
    assert.propertyVal(
      yield* Effect.flip(sql.withTransaction(fence.requireIntakeBinding(input))),
      "code",
      "desk_intake_refused",
    );
    yield* sql.withTransaction(
      fence.requireIntakeBinding({ ...input, threadId: second, generation: 2 }),
    );
  }).pipe(Effect.provide(armedLayer)),
);

it.effect("blocks new fence transitions when armed and replays committed bindings", () =>
  Effect.gen(function* () {
    const fence = yield* DeskFence.DeskFence;
    const sql = yield* SqlClient.SqlClient;
    const register = {
      ...bootstrap,
      action: "register",
      previousThreadId: null,
      expectedGeneration: null,
      idempotencyKey: "register:environment:desk:first:0->1",
      rotatedAt: null,
      reason: null,
    } as const;

    for (const operation of [
      fence.bootstrap(bootstrap),
      fence.advance(register),
      fence.advance(rotate),
    ]) {
      assert.propertyVal(yield* Effect.flip(operation), "code", "desk_intake_refused");
    }
    assert.propertyVal(yield* fence.read(), "deskGeneration", 0);

    yield* sql`
      UPDATE g3_desk_generation_fence
      SET environment_id = ${environmentId}, project_id = ${projectId}, active_thread_id = ${first},
        desk_generation = 1, last_idempotency_key = 'register:environment:desk:first:0->1'
      WHERE id = 1
    `;
    const registered = yield* fence.read();
    assert.deepEqual(yield* fence.advance(register), registered);
    assert.deepEqual(yield* fence.bootstrap(bootstrap), registered);
    assert.propertyVal(yield* Effect.flip(fence.advance(rotate)), "code", "desk_intake_refused");

    yield* sql`
      UPDATE g3_desk_generation_fence
      SET previous_thread_id = ${first}, previous_generation = 1, active_thread_id = ${second},
        desk_generation = 2, rotated_at = ${updatedAt}, last_idempotency_key = ${rotate.idempotencyKey}
      WHERE id = 1
    `;
    assert.deepEqual(yield* fence.advance(rotate), yield* fence.read());
  }).pipe(Effect.provide(armedLayer)),
);
