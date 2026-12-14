import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as Closure from "./DeskClosure.ts";
import * as Fence from "./DeskFence.ts";
import type { ClosureResult } from "./DeskRouterBridge.ts";

const environmentId = EnvironmentId.make("environment");
const layer = (resolve: (maintenance: boolean) => Promise<ClosureResult>) =>
  Closure.layer({
    environmentId,
    bridge: { resolve: (_, maintenance) => resolve(maintenance) },
    hasProject: () => false,
  }).pipe(Layer.provideMerge(Fence.layer(environmentId)), Layer.provideMerge(Sqlite.layerMemory));

it.effect(
  "keeps removed-project evidence across sweeps and makes a reconciled orphan key permanent",
  () => {
    const calls: boolean[] = [];
    const resolve = (maintenance: boolean): Promise<ClosureResult> => {
      calls.push(maintenance);
      return Promise.resolve(
        maintenance
          ? { kind: "closed", observedGrantIds: calls.length === 2 ? ["old-grant"] : ["grant"] }
          : { kind: "removed" },
      );
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const closure = yield* Closure.DeskClosure;
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
      UPDATE g3_desk_generation_fence SET environment_id = ${environmentId}, project_id = 'desk',
        active_thread_id = 'desk-thread', desk_generation = 1, last_idempotency_key = 'bootstrap'
    `;
      yield* sql`
      INSERT INTO g3_desk_reservation_grants (
        environment_id, grant_id, server_instance_id, reservation_id, handoff_key, invocation_id, operation,
        card_kind, project_id, item_id, pm_thread_id, owner_generation, desk_thread_id, desk_generation,
        envelope_sha256, envelope_json, credential_sha256, issued_at_ms, grant_expires_at_ms,
        reservation_expires_at_ms, retention_until_ms
      ) VALUES (
        ${environmentId}, 'grant', 'boot', 'key', 'key', 'invoke', 'create',
        'relayed_question', 'project', 'item', 'pm', 'owner', 'desk-thread', 1,
        'envelope-hash', '{}', 'credential-hash', ${now - 1000}, ${now}, ${now}, ${now}
      )
    `;
      yield* closure.scan();
      assert.deepEqual(calls, [false]);
      assert.deepEqual(yield* sql`SELECT closure_block_reason FROM g3_desk_orphan_closure`, [
        { closure_block_reason: "pilot_project_removed" },
      ]);
      yield* TestClock.adjust("8 days");
      yield* closure.sweep();
      assert.lengthOf(yield* sql`SELECT grant_id FROM g3_desk_reservation_grants`, 1);
      yield* closure.scan();
      assert.deepEqual(calls, [false, true]);
      assert.lengthOf(yield* sql`SELECT reservation_id FROM g3_desk_orphan_keys`, 0);
      assert.deepEqual(yield* sql`SELECT orphan_reconciled_at_ms FROM g3_desk_reservation_grants`, [
        { orphan_reconciled_at_ms: null },
      ]);
      yield* TestClock.adjust("1 minute");
      yield* closure.scan();
      assert.deepEqual(calls, [false, true, true]);
      assert.lengthOf(
        yield* sql`SELECT reservation_id FROM g3_desk_orphan_keys WHERE reservation_id = 'key'`,
        1,
      );
      assert.lengthOf(yield* sql`SELECT * FROM g3_desk_orphan_closure`, 0);
      yield* closure.sweep();
      assert.lengthOf(yield* sql`SELECT grant_id FROM g3_desk_reservation_grants`, 0);
      assert.lengthOf(
        yield* sql`SELECT reservation_id FROM g3_desk_orphan_keys WHERE reservation_id = 'key'`,
        1,
      );
    }).pipe(Effect.provide(layer(resolve)));
  },
);
