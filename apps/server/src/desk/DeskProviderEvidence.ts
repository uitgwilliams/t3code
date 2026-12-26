import {
  type DeskNativeDriver,
  type DeskNativeResponseMode,
  type DeskReservation,
  validDeskNativeRequestId,
} from "@t3tools/contracts/desk";
import type {
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

interface NativeRequest {
  readonly environmentId: EnvironmentId;
  readonly pmThreadId: ThreadId;
  readonly runId: RunId;
  readonly providerTurnId: ProviderTurnId;
  readonly nativeRequestId: string;
}

interface Observation extends NativeRequest {
  readonly projectId: ProjectId;
  readonly runAttemptId: RunAttemptId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly driver: DeskNativeDriver;
  readonly responseCapability: DeskNativeResponseMode;
  readonly handoffKey: string;
  readonly itemId: string;
}

export interface LiveBinding {
  readonly projectId: ProjectId;
  readonly activeAttemptId: RunAttemptId | null;
  readonly runStatus: string;
  readonly turnAttemptId: RunAttemptId;
  readonly turnStatus: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly driver: DeskNativeDriver;
}

type State =
  | "pending"
  | "claiming"
  | "consumed"
  | "withdrawn_retryable"
  | "terminally_evicted"
  | "expired";

interface Entry {
  readonly binding: Readonly<Observation>;
  readonly serverInstanceId: string;
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
  state: State;
  grantId?: string;
}

type Rejection =
  | "native_request_evidence_missing"
  | "native_request_evidence_replayed"
  | "native_request_evidence_expired"
  | "native_request_evidence_mismatch";
type Claim = { readonly now: number } | Rejection;

export class DeskProviderEvidence extends Context.Service<
  DeskProviderEvidence,
  {
    readonly register: (input: Observation) => Effect.Effect<boolean>;
    readonly registerRetry: (input: Observation) => Effect.Effect<boolean>;
    readonly withdraw: (input: Observation, terminal: boolean) => Effect.Effect<void>;
    readonly evict: (matches: (input: Observation) => boolean) => Effect.Effect<void>;
    readonly endAttempt: (
      input: Pick<
        Observation,
        "environmentId" | "pmThreadId" | "runId" | "runAttemptId" | "providerTurnId"
      >,
    ) => Effect.Effect<void>;
    readonly expire: Effect.Effect<void>;
    readonly claim: (
      input: Extract<DeskReservation, { cardKind: "user_input" }>,
      live: LiveBinding | undefined,
      grantId: string,
      serverInstanceId: string,
    ) => Effect.Effect<Claim, never, Scope.Scope>;
  }
>()("t3/desk/DeskProviderEvidence") {}

const requestKey = (input: NativeRequest) =>
  JSON.stringify([
    input.environmentId,
    input.pmThreadId,
    input.runId,
    input.providerTurnId,
    input.nativeRequestId,
  ]);

const sameBinding = (a: Observation, b: Observation) =>
  a.projectId === b.projectId &&
  a.runAttemptId === b.runAttemptId &&
  a.providerInstanceId === b.providerInstanceId &&
  a.providerThreadId === b.providerThreadId &&
  a.driver === b.driver &&
  a.responseCapability === b.responseCapability &&
  a.handoffKey === b.handoffKey &&
  a.itemId === b.itemId;

export const layer = (environmentId: EnvironmentId, serverInstanceId: string) =>
  Layer.effect(
    DeskProviderEvidence,
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      const entries = new Map<string, Entry>();
      const register = Effect.fn("DeskProviderEvidence.register")(function* (
        input: Observation,
        retry: boolean,
      ) {
        const key = requestKey(input);
        const old = entries.get(key);
        if (
          input.environmentId !== environmentId ||
          ![
            input.pmThreadId,
            input.runId,
            input.providerTurnId,
            input.projectId,
            input.runAttemptId,
            input.providerInstanceId,
            input.providerThreadId,
            input.handoffKey,
            input.itemId,
          ].every((field) => typeof field === "string" && field.trim().length > 0) ||
          !["codex", "claudeAgent", "antigravity"].includes(input.driver) ||
          !["message", "live"].includes(input.responseCapability) ||
          !validDeskNativeRequestId(input.responseCapability, input.nativeRequestId) ||
          (retry
            ? old === undefined ||
              (old.state !== "withdrawn_retryable" &&
                old.state !== "expired" &&
                old.state !== "consumed") ||
              !sameBinding(old.binding, input)
            : old !== undefined)
        )
          return false;
        const observedAtMs = yield* Clock.currentTimeMillis;
        entries.set(key, {
          binding: Object.freeze({
            environmentId: input.environmentId,
            pmThreadId: input.pmThreadId,
            runId: input.runId,
            providerTurnId: input.providerTurnId,
            nativeRequestId: input.nativeRequestId,
            projectId: input.projectId,
            runAttemptId: input.runAttemptId,
            providerInstanceId: input.providerInstanceId,
            providerThreadId: input.providerThreadId,
            driver: input.driver,
            responseCapability: input.responseCapability,
            handoffKey: input.handoffKey,
            itemId: input.itemId,
          }),
          serverInstanceId,
          observedAtMs,
          expiresAtMs: observedAtMs + 30_000,
          state: "pending",
        });
        return true;
      }, lock.withPermit);

      return DeskProviderEvidence.of({
        register: Effect.fn("DeskProviderEvidence.registerInitial")((input) =>
          register(input, false),
        ),
        registerRetry: Effect.fn("DeskProviderEvidence.registerRetry")((input) =>
          register(input, true),
        ),
        withdraw: Effect.fn("DeskProviderEvidence.withdraw")((input, terminal) =>
          lock.withPermit(
            Effect.sync(() => {
              const entry = entries.get(requestKey(input));
              if (
                entry !== undefined &&
                sameBinding(entry.binding, input) &&
                (terminal || entry.state === "pending") &&
                entry.state !== "terminally_evicted"
              )
                entry.state = terminal ? "terminally_evicted" : "withdrawn_retryable";
            }),
          ),
        ),
        evict: Effect.fn("DeskProviderEvidence.evict")((matches) =>
          lock.withPermit(
            Effect.sync(() => {
              for (const entry of entries.values()) {
                if (entry.state !== "consumed" && matches(entry.binding))
                  entry.state = "terminally_evicted";
              }
            }),
          ),
        ),
        endAttempt: Effect.fn("DeskProviderEvidence.endAttempt")((input) =>
          lock.withPermit(
            Effect.sync(() => {
              for (const [key, { binding }] of entries) {
                if (
                  binding.environmentId === input.environmentId &&
                  binding.pmThreadId === input.pmThreadId &&
                  binding.runId === input.runId &&
                  binding.runAttemptId === input.runAttemptId &&
                  binding.providerTurnId === input.providerTurnId
                )
                  entries.delete(key);
              }
            }),
          ),
        ),
        expire: lock.withPermit(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            for (const entry of entries.values()) {
              if (entry.state === "pending" && now >= entry.expiresAtMs) entry.state = "expired";
            }
          }),
        ),
        claim: Effect.fn("DeskProviderEvidence.claim")(
          function* (input, live, grantId, expectedInstance) {
            let claimed: Entry | undefined;
            // The caller's scope encloses SQLite's transaction so this release sees its actual outcome.
            yield* Effect.acquireRelease(lock.take(1), (_, exit) =>
              Effect.gen(function* () {
                if (claimed?.state === "claiming" && claimed.grantId === grantId) {
                  const now = yield* Clock.currentTimeMillis;
                  claimed.state = Exit.isSuccess(exit)
                    ? "consumed"
                    : now >= claimed.expiresAtMs
                      ? "expired"
                      : "pending";
                  delete claimed.grantId;
                }
              }).pipe(Effect.ensuring(lock.release(1))),
            );
            const now = yield* Clock.currentTimeMillis;
            const entry = entries.get(requestKey(input));
            if (
              entry === undefined ||
              entry.state === "withdrawn_retryable" ||
              entry.state === "terminally_evicted"
            )
              return "native_request_evidence_missing" as const;
            if (entry.state === "consumed") return "native_request_evidence_replayed" as const;
            if (entry.state === "expired" || now >= entry.expiresAtMs) {
              entry.state = "expired";
              return "native_request_evidence_expired" as const;
            }
            const binding = entry.binding;
            if (
              live === undefined ||
              (live.runStatus !== "running" && live.runStatus !== "waiting") ||
              live.turnStatus !== "running" ||
              live.turnAttemptId !== live.activeAttemptId ||
              live.activeAttemptId !== binding.runAttemptId ||
              live.providerInstanceId !== binding.providerInstanceId ||
              live.providerThreadId !== binding.providerThreadId ||
              live.driver !== binding.driver ||
              live.projectId !== binding.projectId
            ) {
              entry.state = "terminally_evicted";
              return "native_request_evidence_mismatch" as const;
            }
            if (
              entry.state !== "pending" ||
              now < entry.observedAtMs ||
              entry.serverInstanceId !== expectedInstance ||
              input.environmentId !== environmentId ||
              input.projectId !== binding.projectId ||
              input.driver !== binding.driver ||
              input.responseCapability !== binding.responseCapability ||
              input.handoffKey !== binding.handoffKey ||
              input.itemId !== binding.itemId
            )
              return "native_request_evidence_mismatch" as const;
            entry.state = "claiming";
            entry.grantId = grantId;
            claimed = entry;
            return { now };
          },
        ),
      });
    }),
  );
