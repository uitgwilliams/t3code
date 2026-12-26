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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as Evidence from "./DeskProviderEvidence.ts";

const environmentId = EnvironmentId.make("environment");
const reservation = {
  schema: 1,
  cardKind: "user_input",
  environmentId,
  projectId: ProjectId.make("project"),
  pmThreadId: ThreadId.make("pm"),
  runId: RunId.make("run"),
  providerTurnId: ProviderTurnId.make("turn"),
  nativeRequestId: "async:request",
  driver: "codex",
  responseCapability: "message",
  handoffKey: "key",
  itemId: "item",
  ownerGeneration: "a".repeat(32),
  deskThreadId: ThreadId.make("desk"),
  deskGeneration: 1,
  originId: "origin",
  originRevision: 1,
  expiresAt: "2026-12-14T00:00:00Z",
  questions: [],
} as const satisfies DeskReservation;
const observation = {
  ...reservation,
  runAttemptId: RunAttemptId.make("attempt"),
  providerInstanceId: ProviderInstanceId.make("instance"),
  providerThreadId: ProviderThreadId.make("provider"),
};
const live = {
  ...observation,
  activeAttemptId: observation.runAttemptId,
  turnAttemptId: observation.runAttemptId,
  runStatus: "running",
  turnStatus: "running",
};

it.effect.each(["expired", "withdrawn", "terminal"] as const)(
  "keeps %s evidence unavailable after a rollback",
  (failure) =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.DeskProviderEvidence;
      const holding = yield* Deferred.make<void>();
      const rollback = yield* Deferred.make<void>();
      assert.isTrue(yield* evidence.register(observation));
      const transaction = yield* Effect.gen(function* () {
        assert.isObject(yield* evidence.claim(reservation, live, "aborted", "boot"));
        yield* Deferred.succeed(holding, undefined);
        yield* Deferred.await(rollback);
        return yield* Effect.fail("rollback");
      }).pipe(Effect.scoped, Effect.result, Effect.forkScoped);
      yield* Deferred.await(holding);
      const withdrawing = yield* Deferred.make<void>();
      const withdrawal = yield* Effect.gen(function* () {
        yield* Deferred.succeed(withdrawing, undefined);
        if (failure !== "expired") yield* evidence.withdraw(observation, failure === "terminal");
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(withdrawing);
      if (failure === "expired") yield* TestClock.adjust("30 seconds");
      yield* Deferred.succeed(rollback, undefined);
      assert.strictEqual((yield* Fiber.join(transaction))._tag, "Failure");
      yield* Fiber.join(withdrawal);
      const rejected = yield* evidence
        .claim(reservation, live, "second", "boot")
        .pipe(Effect.scoped);
      assert.strictEqual(
        rejected,
        failure === "expired"
          ? "native_request_evidence_expired"
          : "native_request_evidence_missing",
      );
      yield* TestClock.adjust("5 minutes");
      yield* evidence.expire;
      assert.isFalse(yield* evidence.register(observation));
      assert.strictEqual(yield* evidence.registerRetry(observation), failure !== "terminal");
    }).pipe(Effect.provide(Evidence.layer(environmentId, "boot"))),
);
