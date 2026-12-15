import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as DeskFence from "./DeskFence.ts";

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

const layer = DeskFence.layer(environmentId).pipe(Layer.provideMerge(Sqlite.layerMemory));

it.effect("bootstraps explicitly and preserves the committed row on a rotation retry", () =>
  Effect.gen(function* () {
    const fence = yield* DeskFence.DeskFence;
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
