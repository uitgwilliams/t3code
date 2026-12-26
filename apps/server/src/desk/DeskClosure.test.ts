import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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

it.effect.each([
  { restored: false, swept: false },
  { restored: true, swept: false },
  { restored: false, swept: true },
  { restored: true, swept: true },
])(
  "requires bound closure before promoting a pending orphan ($restored, $swept)",
  ({ restored, swept }) => {
    const calls: Array<{ key: string; maintenance: boolean }> = [];
    let projectPresent = false;
    let response: ClosureResult = { kind: "removed" };
    const layer = Closure.layer({
      environmentId,
      bridge: {
        resolve: (input, maintenance) => {
          calls.push({ key: input.handoffKey, maintenance });
          return Promise.resolve(
            input.handoffKey === "unverified" ? { kind: "disabled" } : response,
          );
        },
      },
      hasProject: () => projectPresent,
    }).pipe(Layer.provideMerge(Fence.layer(environmentId)), Layer.provideMerge(Sqlite.layerMemory));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const closure = yield* Closure.DeskClosure;
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
      UPDATE g3_desk_generation_fence SET environment_id = ${environmentId}, project_id = 'desk',
        active_thread_id = 'desk-thread', desk_generation = 1, last_idempotency_key = 'bootstrap'
    `;
      for (const key of ["key", "unverified"]) {
        yield* sql`
        INSERT INTO g3_desk_reservation_grants (
          environment_id, grant_id, server_instance_id, reservation_id, handoff_key, invocation_id, operation,
          card_kind, project_id, item_id, pm_thread_id, owner_generation, desk_thread_id, desk_generation,
          envelope_sha256, envelope_json, credential_sha256, issued_at_ms, grant_expires_at_ms,
          reservation_expires_at_ms, retention_until_ms
        ) VALUES (
          ${environmentId}, ${key}, 'boot', ${key}, ${key}, 'invoke', 'create',
          'relayed_question', 'project', 'item', 'pm', 'owner', 'desk-thread', 1,
          'envelope-hash', '{}', ${key}, ${now - 1000}, ${now}, ${now}, ${now}
        )
      `;
      }
      const orphan = sql`SELECT reservation_id, project_id, item_id, disposition FROM g3_desk_orphan_keys`;
      const grant = sql`SELECT orphan_reconciled_at_ms FROM g3_desk_reservation_grants WHERE reservation_id = 'key'`;
      const row = { reservation_id: "key", project_id: "project", item_id: "item" };
      yield* closure.scan();
      assert.deepEqual(
        calls.filter(({ key }) => key === "key"),
        [{ key: "key", maintenance: false }],
      );
      assert.deepEqual(yield* orphan, [
        { ...row, disposition: "pending_removed_project_maintenance" },
      ]);
      yield* TestClock.adjust(swept ? "8 days" : "25 hours");
      yield* closure.sweep();
      assert.deepEqual(yield* grant, swept ? [] : [{ orphan_reconciled_at_ms: null }]);
      assert.deepEqual(yield* orphan, [
        { ...row, disposition: "pending_removed_project_maintenance" },
      ]);

      projectPresent = restored;
      response = { kind: "closed", observedGrantIds: ["wrong-id"] };
      yield* closure.scan();
      assert.deepEqual(calls.filter(({ key }) => key === "key").at(-1), {
        key: "key",
        maintenance: !restored,
      });
      assert.deepEqual(yield* grant, swept ? [] : [{ orphan_reconciled_at_ms: null }]);
      assert.deepEqual(yield* orphan, [
        {
          ...row,
          disposition: restored
            ? "pending_ordinary_reconciliation"
            : "pending_removed_project_maintenance",
        },
      ]);

      yield* TestClock.adjust("1 minute");
      response = { kind: "closed", observedGrantIds: swept ? [] : ["key"] };
      yield* closure.scan();
      assert.deepEqual(yield* orphan, [{ ...row, disposition: "reconciled" }]);
      yield* TestClock.adjust("31 days");
      yield* closure.sweep();
      assert.deepEqual(yield* grant, []);
      assert.deepEqual(yield* orphan, [{ ...row, disposition: "reconciled" }]);
      assert.deepEqual(yield* sql`SELECT reservation_id FROM g3_desk_reservation_grants`, [
        { reservation_id: "unverified" },
      ]);
    }).pipe(Effect.provide(layer));
  },
);
