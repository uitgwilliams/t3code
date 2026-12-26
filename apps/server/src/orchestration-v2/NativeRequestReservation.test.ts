import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DeskReservation } from "@t3tools/contracts/desk";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DeskFence from "../desk/DeskFence.ts";
import { canonicalDeskJson, deskSha256 } from "../desk/DeskJson.ts";
import * as DeskProviderEvidence from "../desk/DeskProviderEvidence.ts";
import * as DeskAuthority from "../desk/DeskReservationAuthority.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Reservations from "./NativeRequestReservation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const threadId = ThreadId.make("fixture-owner");
const runId = RunId.make("fixture-run");
const projectId = ProjectId.make("fixture-project");
const environmentId = EnvironmentId.make("fixture-environment");
const providerInstanceId = ProviderInstanceId.make("fixture-codex");
const driver = ProviderDriverKind.make("codex");
const providerTurnId = ProviderTurnId.make("fixture-provider-turn");
const providerThreadId = ProviderThreadId.make("fixture-provider-thread");
const runAttemptId = RunAttemptId.make("fixture-attempt");
const rootNodeId = NodeId.make("fixture-root");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
const createProof = {};
const lookupProof = {};
const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(environmentId),
});
const projections = ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest));
const makeLayer = (store = EventStore.layer) =>
  EventSink.layer.pipe(Layer.provideMerge(Layer.mergeAll(store, projections, environment)));
const memory = makeLayer().pipe(Layer.provideMerge(Sqlite.layerMemory));

const seed = Effect.fn("NativeRequestReservationTest.seed")(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const event = {
    threadId,
    occurredAt: now,
    driver,
    providerInstanceId,
  } as const;
  yield* sink.write({
    events: [
      {
        ...event,
        id: EventId.make("fixture-thread-created"),
        type: "thread.created",
        payload: {
          id: threadId,
          projectId,
          title: "Fixture PM",
          createdBy: "user",
          creationSource: "web",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          lastVisitedAt: null,
        },
      },
      {
        ...event,
        id: EventId.make("fixture-run-created"),
        type: "run.created",
        runId,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("fixture-prompt"),
          rootNodeId,
          activeAttemptId: runAttemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        ...event,
        id: EventId.make("fixture-provider-thread-event"),
        type: "provider-thread.updated",
        runId,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: rootNodeId,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        ...event,
        id: EventId.make("fixture-provider-turn-event"),
        type: "provider-turn.updated",
        runId,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ],
  });
});

function fixtureCard(id: string, now: DateTime.Utc) {
  const requestId = RuntimeRequestId.make(`request-${id}`);
  const nodeId = NodeId.make(`node-${id}`);
  const nativeItemRef = { nativeId: `native-${id}`, driver, strength: "strong" } as const;
  const event = {
    threadId,
    runId,
    nodeId,
    occurredAt: now,
    driver,
    providerInstanceId,
  } as const;
  return {
    reservationId: `private-reservation-${id}`,
    credential: createProof,
    invocationId: `private-invocation-${id}`,
    events: [
      {
        ...event,
        id: EventId.make(`node-created-${id}`),
        type: "node.updated",
        payload: {
          id: nodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      },
      {
        ...event,
        id: EventId.make(`item-created-${id}`),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(`item-${id}`),
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId,
          questions: [
            {
              id: "fixture-question-id",
              header: "Fixture header",
              question: "Fixture private question",
              options: [
                {
                  label: "Fixture option",
                  value: "fixture-option-id",
                  description: "Fixture description",
                },
              ],
              allowCustomAnswer: false,
            },
          ],
          responseMode: "message",
        },
      },
      {
        ...event,
        id: EventId.make(`request-created-${id}`),
        type: "runtime-request.updated",
        payload: {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: { ...nativeItemRef, nativeId: `async:${nativeItemRef.nativeId}` },
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      },
    ],
  } as const satisfies Reservations.Create;
}

function fixtureGrant(card: ReturnType<typeof fixtureCard>, expiresAt: number) {
  const scope = {
    environmentId,
    projectId,
    deskThreadId: ThreadId.make("fixture-desk"),
    deskGeneration: "private-desk-generation",
    threadId,
    ownerGeneration: "private-owner-generation",
    runId,
    requestClass: "user_input",
  };
  const { reservationId, invocationId } = card;
  return {
    reservation: {
      scope,
      reservationId,
      invocationId,
      providerTurnId,
      expiresAt,
      driver: "codex" as const,
      responseMode: "message" as const,
      nativeRequestId: card.events[2].payload.nativeRequestRef.nativeId,
    },
    eligibility: { scope, reservationId, expiresAt },
    currentGeneration: true,
  };
}

function fixtureAuthority(grants: Map<string, ReturnType<typeof fixtureGrant>>) {
  return Layer.succeed(Reservations.Authority, {
    verify: (input) =>
      Effect.sync(() => {
        assert.sameMembers(Object.keys(input), [
          "credential",
          "reservationId",
          "environmentId",
          "operation",
          "onMatch",
          ...(input.operation === "create" ? ["invocationId"] : []),
        ]);
        const credential = input.operation === "create" ? createProof : lookupProof;
        return input.credential === credential && input.environmentId === environmentId
          ? (grants.get(input.reservationId) ?? null)
          : null;
      }),
  });
}

function lookup(card: Reservations.Create) {
  return { reservationId: card.reservationId, credential: lookupProof };
}

it.effect(
  "recovers a committed native request after reopen and reports its terminal status with metadata only",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-reservation-" });
      const card = fixtureCard("reopen", yield* DateTime.now);
      const grant = fixtureGrant(card, (yield* Clock.currentTimeMillis) + 60_000);
      const loseReply = Layer.effect(
        EventStore.EventStoreV2,
        Effect.gen(function* () {
          const store = yield* EventStore.EventStoreV2;
          return EventStore.EventStoreV2.of({
            ...store,
            publishCommitted: (events) =>
              events.some((stored) => "event" in stored && stored.event.id === card.events[2].id)
                ? Effect.die(new Error("fixture exit after commit"))
                : store.publishCommitted(events),
          });
        }),
      ).pipe(Layer.provide(EventStore.layer));
      const sqlite = Sqlite.layerFromPath(path.join(directory, "test.sqlite"));
      const authority = fixtureAuthority(new Map([[card.reservationId, grant]]));
      const store = makeLayer().pipe(Layer.provide(sqlite), Layer.provideMerge(authority));

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* seed();
        assert.isNull(yield* sink.lookupReservedNativeRequest(lookup(card)));
        const exited = yield* Effect.exit(sink.createReservedNativeRequest(card));
        assert.isTrue(Exit.isFailure(exited));
        assert.include(String(exited), "fixture exit after commit");
      }).pipe(
        Effect.provide(
          makeLayer(loseReply).pipe(
            Layer.provide(Layer.fresh(sqlite)),
            Layer.provideMerge(authority),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const request = card.events[2];
        yield* sink.write({
          events: [
            {
              ...request,
              id: EventId.make("fixture-request-resolved"),
              payload: {
                ...request.payload,
                status: "resolved",
                resolvedAt: yield* DateTime.now,
                answers: { "fixture-question-id": ["Fixture private answer"] },
              },
            },
          ],
        });
        const result = yield* sink.lookupReservedNativeRequest(lookup(card));
        assert.isNotNull(result);
        const { status, currentResponseCapability, lookupState, ...receipt } = result!;
        assert.equal(currentResponseCapability, "message");
        assert.equal(lookupState, "active");
        assert.equal(status, "resolved");
        assert.deepEqual(receipt, yield* sink.createReservedNativeRequest(card));
        assert.deepEqual(receipt, {
          threadId,
          runId,
          requestId: card.events[2].payload.id,
          revision: receipt.revision,
          kind: "user_input",
          responseMode: "message",
          creationStatus: "pending",
        });
        const events = yield* sink
          .stream({
            threadId,
            afterSequence: 0,
            throughSequence: yield* sink.latestSequence(),
            bounded: true,
          })
          .pipe(Stream.runCollect);
        const requestEvents = events.filter(
          ({ event }) => event.type === "runtime-request.updated",
        );
        assert.deepEqual(
          requestEvents.map(({ sequence }) => sequence),
          [receipt.revision, receipt.revision + 1],
        );
        assert.include(JSON.stringify(events), "Fixture private question");
        const publicEvents = JSON.stringify(events);
        for (const privateValue of [
          card.reservationId,
          card.invocationId,
          grant.reservation.scope.deskGeneration,
          grant.reservation.scope.ownerGeneration,
          "ordinary-choice",
        ]) {
          assert.notInclude(publicEvents, privateValue);
          assert.notInclude(JSON.stringify(result), privateValue);
        }
        assert.notInclude(JSON.stringify(result), "Fixture");
      }).pipe(Effect.provide(store));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rolls back projected creation events and the receipt on a failed private insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const card = fixtureCard("rollback", yield* DateTime.now);
    const grant = fixtureGrant(card, (yield* Clock.currentTimeMillis) + 60_000);
    yield* seed();
    yield* Effect.gen(function* () {
      const before = yield* sink.latestSequence();
      yield* sql`CREATE TEMP TRIGGER fixture_abort BEFORE INSERT ON g3_native_request_reservations
        BEGIN SELECT RAISE(ABORT, 'fixture interruption after projection'); END`;
      assert.equal((yield* Effect.flip(sink.createReservedNativeRequest(card))).reason, "storage");
      assert.equal(yield* sink.latestSequence(), before);
      assert.isUndefined(yield* store.getRuntimeRequest(threadId, card.events[2].payload.id));
      assert.isNull(yield* sink.lookupReservedNativeRequest(lookup(card)));
      yield* sql`DROP TRIGGER fixture_abort`;
      assert.equal(
        (yield* sink.createReservedNativeRequest(card)).requestId,
        card.events[2].payload.id,
      );
    }).pipe(Effect.provide(fixtureAuthority(new Map([[card.reservationId, grant]]))));
  }).pipe(Effect.provide(memory)),
);

it.effect("interruption after appending native events leaves no receipt or creation", () =>
  Effect.gen(function* () {
    const appended = yield* Deferred.make<void>();
    const decorated = Layer.effect(
      EventStore.EventStoreV2,
      Effect.gen(function* () {
        const store = yield* EventStore.EventStoreV2;
        return EventStore.EventStoreV2.of({
          ...store,
          append: (input) =>
            store
              .append(input)
              .pipe(
                Effect.tap(() =>
                  input.events.some(({ type }) => type === "runtime-request.updated")
                    ? Deferred.succeed(appended, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.void,
                ),
              ),
        });
      }),
    ).pipe(Layer.provide(EventStore.layer));
    const card = fixtureCard("interrupt", yield* DateTime.now);
    const grant = fixtureGrant(card, (yield* Clock.currentTimeMillis) + 60_000);
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* seed();
      const before = yield* sink.latestSequence();
      const create = yield* Effect.forkChild(sink.createReservedNativeRequest(card));
      yield* Effect.raceFirst(Deferred.await(appended), Fiber.join(create).pipe(Effect.asVoid));
      yield* Fiber.interrupt(create);
      assert.equal(yield* sink.latestSequence(), before);
      assert.isNull(yield* sink.lookupReservedNativeRequest(lookup(card)));
      assert.isUndefined(yield* store.getRuntimeRequest(threadId, card.events[2].payload.id));
    }).pipe(
      Effect.provide(
        makeLayer(decorated).pipe(
          Layer.provide(Sqlite.layerMemory),
          Layer.provideMerge(fixtureAuthority(new Map([[card.reservationId, grant]]))),
        ),
      ),
    );
  }),
);

it.effect("serializes distinct invocations and duplicate retries on the same native run", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const first = fixtureCard("first", now);
    const second = fixtureCard("second", now);
    const reused = { ...first, reservationId: "private-reservation-copy" } as const;
    const expires = (yield* Clock.currentTimeMillis) + 60_000;
    const grants = new Map(
      [first, second, reused].map((card) => [card.reservationId, fixtureGrant(card, expires)]),
    );
    yield* seed();
    yield* Effect.gen(function* () {
      const [a, b, retry] = yield* Effect.all(
        [
          sink.createReservedNativeRequest(first),
          sink.createReservedNativeRequest(second),
          sink.createReservedNativeRequest(first),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(a, retry);
      assert.notEqual(a.requestId, b.requestId);
      assert.equal(
        (yield* Effect.flip(sink.createReservedNativeRequest({ ...first, events: second.events })))
          .reason,
        "invalid-create",
      );
      assert.equal(
        (yield* Effect.flip(sink.createReservedNativeRequest(reused))).reason,
        "conflict",
      );
      const retryWithChanges: Reservations.Create = {
        ...first,
        events: [
          first.events[0],
          {
            ...first.events[1],
            payload: {
              ...first.events[1].payload,
              questions: [
                { ...first.events[1].payload.questions[0], question: "Changed fixture question" },
              ],
            },
          },
          first.events[2],
        ],
      };
      assert.equal(
        (yield* Effect.flip(sink.createReservedNativeRequest(retryWithChanges))).reason,
        "conflict",
      );
      assert.isNull(yield* sink.lookupReservedNativeRequest(lookup(reused)));
      const events = yield* sink
        .stream({
          threadId,
          throughSequence: yield* sink.latestSequence(),
          eventType: "runtime-request.updated",
        })
        .pipe(Stream.runCollect);
      assert.lengthOf(events, 2);
    }).pipe(Effect.provide(fixtureAuthority(grants)));
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "requires operation-specific credentials and rejects recycled or mismatched authority",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const card = fixtureCard("guarded", now);
      const unbound = fixtureCard("legacy", now);
      const expires = (yield* Clock.currentTimeMillis) + 1_000;
      const valid = fixtureGrant(card, expires);
      const grants = new Map([
        [card.reservationId, valid],
        [unbound.reservationId, fixtureGrant(unbound, expires)],
      ]);
      yield* seed();
      yield* Effect.gen(function* () {
        assert.equal(
          (yield* Effect.flip(
            sink.createReservedNativeRequest({ ...card, credential: lookupProof }),
          )).reason,
          "denied",
        );
        const permission = yield* sink.createReservedNativeRequest(card);
        assert.isNull(
          yield* sink.lookupReservedNativeRequest({
            ...lookup(card),
            credential: createProof,
          }),
        );
        assert.isNull(
          yield* sink.lookupReservedNativeRequest({
            ...lookup(card),
            credential: card.reservationId,
          }),
        );
        assert.equal(
          (yield* sink.lookupReservedNativeRequest(lookup(card)))?.requestId,
          permission.requestId,
        );

        yield* sink.write({ events: unbound.events });
        assert.isNull(yield* sink.lookupReservedNativeRequest(lookup(unbound)));
        assert.equal(
          (yield* Effect.flip(sink.createReservedNativeRequest(unbound))).reason,
          "conflict",
        );

        for (const change of [
          { environmentId: EnvironmentId.make("other-environment") },
          { projectId: ProjectId.make("other-project") },
          { deskGeneration: "other-desk-epoch" },
          { threadId: ThreadId.make("other-owner") },
          { runId: RunId.make("other-run") },
          { ownerGeneration: "other-owner-epoch" },
          { requestClass: "protected-choice" },
        ]) {
          const scope = { ...valid.reservation.scope, ...change };
          for (const grant of [
            { ...valid, eligibility: { ...valid.eligibility, scope } },
            {
              ...valid,
              reservation: { ...valid.reservation, scope },
              eligibility: { ...valid.eligibility, scope },
            },
          ]) {
            grants.set(card.reservationId, grant);
            assert.isNull(yield* sink.lookupReservedNativeRequest(lookup(card)));
            assert.isTrue(
              Result.isFailure(yield* Effect.result(sink.createReservedNativeRequest(card))),
            );
          }
        }

        grants.set(card.reservationId, valid);
        yield* TestClock.adjust("1 second");
        assert.equal(
          (yield* sink.lookupReservedNativeRequest(lookup(card)))?.lookupState,
          "expired",
        );
        assert.equal((yield* Effect.flip(sink.createReservedNativeRequest(card))).reason, "denied");
      }).pipe(Effect.provide(fixtureAuthority(grants)));
    }).pipe(Effect.provide(memory)),
);

const liveOwnerGeneration = "a".repeat(32);
const liveDeskId = ThreadId.make("desk");
const deskServices = DeskAuthority.layer({
  environmentId,
  serverInstanceId: "test-boot",
  policy: () => ({ allows: () => true, ownerGeneration: () => liveOwnerGeneration }),
}).pipe(
  Layer.provideMerge(
    Layer.merge(
      DeskProviderEvidence.layer(environmentId, "test-boot"),
      DeskFence.layer(environmentId),
    ),
  ),
);

it.effect(
  "revokes a rejected native grant and commits a new card with its relay and grant together",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const desk = yield* DeskAuthority.DeskReservationAuthority;
      const evidence = yield* DeskProviderEvidence.DeskProviderEvidence;
      yield* seed();
      yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, lead_thread_id)
      VALUES (${projectId}, 'Fixture', '/fixture', '[]', 'now', 'now', ${threadId})`;
      yield* sql`UPDATE g3_desk_generation_fence SET desk_generation = 1, active_thread_id = ${liveDeskId},
      environment_id = ${environmentId}, project_id = 'desk-project', last_idempotency_key = 'bootstrap'`;
      const now = yield* DateTime.now;
      const bad = fixtureCard("reject", now);
      const good = fixtureCard("accept", now);
      const issue = Effect.fn("NativeRequestReservationTest.issue")(function* (
        card: ReturnType<typeof fixtureCard>,
      ) {
        const reservation = {
          schema: 1,
          cardKind: "user_input",
          environmentId,
          projectId,
          pmThreadId: threadId,
          ownerGeneration: liveOwnerGeneration,
          deskThreadId: liveDeskId,
          deskGeneration: 1,
          runId,
          providerTurnId,
          nativeRequestId: card.events[2].payload.nativeRequestRef.nativeId,
          handoffKey: card.reservationId,
          itemId: card.reservationId,
          driver: "codex",
          responseCapability: "message",
          originId: card.reservationId,
          originRevision: 1,
          expiresAt: DateTime.formatIso(DateTime.add(now, { minutes: 2 })),
          questions: [
            {
              id: "fixture-question-id",
              header: "Fixture header",
              question: "Fixture private question",
              options: [
                {
                  id: "fixture-option-id",
                  label: "Fixture option",
                  description: "Fixture description",
                },
              ],
            },
          ],
        } as const satisfies DeskReservation;
        assert.isTrue(
          yield* evidence.register({
            ...reservation,
            runAttemptId,
            providerInstanceId,
            providerThreadId,
          }),
        );
        return yield* desk.issue({
          operation: "create",
          invocationId: card.invocationId,
          reservationId: card.reservationId,
          callerRole: "server",
          callerThreadId: threadId,
          envelopeSha256: deskSha256(canonicalDeskJson(reservation)),
          reservation,
        });
      });
      const rejected = yield* issue(bad);
      const accepted = yield* issue(good);
      const authority = Layer.succeed(
        Reservations.Authority,
        desk.native({ kind: "internal_server", pmThreadId: threadId }),
      );
      yield* Effect.gen(function* () {
        assert.propertyVal(
          yield* Effect.flip(
            sink.createReservedNativeRequest({
              ...bad,
              credential: rejected.credential,
              invocationId: "unmatched",
            }),
          ),
          "reason",
          "denied",
        );
        assert.propertyVal(
          yield* Effect.flip(
            sink.createReservedNativeRequest({
              ...bad,
              credential: rejected.credential,
            }),
          ),
          "reason",
          "denied",
        );

        const binding = yield* sink.createReservedNativeRequest({
          ...good,
          credential: accepted.credential,
        });
        assert.deepEqual(
          yield* sql`
        SELECT grant.consumed_by_sequence, relay.callback_request_id
        FROM g3_desk_reservation_grants AS grant
        JOIN g3_desk_card_relays AS relay USING (environment_id, handoff_key)
      `,
          [{ consumed_by_sequence: binding.revision, callback_request_id: binding.requestId }],
        );
        assert.deepEqual(
          yield* sql`
        SELECT revoke_reason FROM g3_desk_reservation_grants WHERE grant_id = ${rejected.grantId}
      `,
          [{ revoke_reason: "denied" }],
        );
        assert.propertyVal(
          yield* Effect.flip(
            sink.createReservedNativeRequest({
              ...good,
              credential: accepted.credential,
            }),
          ),
          "reason",
          "denied",
        );

        yield* sql`
        UPDATE orchestration_v2_projection_runtime_requests
          SET payload_json = json_set(payload_json, '$.responseCapability.type', 'not_resumable')
        WHERE runtime_request_id = ${binding.requestId}
      `;
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = 'now' WHERE thread_id = ${threadId}`;
        const grant = yield* desk.issue({
          operation: "lookup",
          reservationId: good.reservationId,
          callerRole: "pm",
          callerThreadId: threadId,
        });
        assert.include(
          yield* sink.lookupReservedNativeRequest({
            reservationId: good.reservationId,
            credential: grant.credential,
          }),
          {
            lookupState: "pm_archived",
            currentResponseCapability: "not_resumable",
            responseMode: "message",
          },
        );
        assert.isNull(
          yield* sink.lookupReservedNativeRequest({
            reservationId: good.reservationId,
            credential: grant.credential,
          }),
        );
      }).pipe(Effect.provide(authority));
    }).pipe(
      Effect.provide(
        Layer.merge(makeLayer(), deskServices).pipe(Layer.provideMerge(Sqlite.layerMemory)),
      ),
    ),
);
