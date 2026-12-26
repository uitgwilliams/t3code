// oxlint-disable effecttsgo/node-builtin-import -- The wire protocol requires synchronous HMAC and constant-time comparisons.
import * as DateTime from "effect/DateTime";
import * as NodeCrypto from "node:crypto";
import {
  type DeskIssueReservationGrant,
  type DeskNativeDriver,
  type DeskNativeResponseMode,
  DeskReservation,
  type DeskReservationGrant,
  validDeskNativeRequestId,
} from "@t3tools/contracts/desk";
import type {
  EnvironmentId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Native from "../orchestration-v2/NativeRequestReservation.ts";
import * as DeskFence from "./DeskFence.ts";
import { DeskError } from "./DeskError.ts";
import { canonicalDeskJson, deskMac, deskSha256, parseDeskJson } from "./DeskJson.ts";
import * as Evidence from "./DeskProviderEvidence.ts";

const day = 86_400_000;
const digestPattern = /^[a-f0-9]{64}$/;
const credentialPattern = /^uit-resv-v1\.([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/;
const decodeReservation = Schema.decodeUnknownSync(DeskReservation, { onExcessProperty: "error" });
const forbidden =
  /secret-ref:[a-f0-9]{8,128}|secrets?(?:[/\\]|[-_])files[/\\][a-f0-9]{8,128}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk[_-][A-Za-z0-9_-]{12}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)|uit-resv-v1\./i;

export type ReservationCaller =
  | { readonly kind: "internal_server"; readonly pmThreadId: ThreadId }
  | {
      readonly kind: "thread";
      readonly role: "pm" | "desk";
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
    };

interface GrantRow {
  readonly grant_id: string;
  readonly server_instance_id: string;
  readonly reservation_id: string;
  readonly invocation_id: string;
  readonly operation: "create" | "lookup";
  readonly card_kind: DeskReservation["cardKind"];
  readonly project_id: ProjectId;
  readonly item_id: string;
  readonly pm_thread_id: ThreadId;
  readonly owner_generation: string;
  readonly desk_thread_id: ThreadId;
  readonly desk_generation: number;
  readonly driver: DeskNativeDriver | null;
  readonly response_capability: DeskNativeResponseMode | null;
  readonly run_id: RunId | null;
  readonly provider_turn_id: ProviderTurnId | null;
  readonly native_request_id: string | null;
  readonly envelope_sha256: string;
  readonly envelope_json: string | null;
  readonly credential_sha256: string;
  readonly reservation_expires_at_ms: number;
  readonly grant_expires_at_ms: number;
  readonly retention_until_ms: number;
  readonly consumed_at_ms: number | null;
  readonly revoked_at_ms: number | null;
  readonly orphan_reconciled_at_ms: number | null;
}

interface Access {
  readonly credential: unknown;
  readonly reservationId: string;
  readonly environmentId: EnvironmentId;
  readonly operation: GrantRow["operation"];
  readonly expectedCardKind: GrantRow["card_kind"];
  readonly invocationId?: string;
}

interface VerifiedGrant {
  readonly row: GrantRow;
  readonly reservation: DeskReservation | null;
  readonly currentGeneration: boolean;
  readonly recordRelay: (input: {
    readonly originId: string;
    readonly originRevision: number;
    readonly consumerThreadId: ThreadId | null;
    readonly responseMode: DeskNativeResponseMode | "relayed_question" | "secret_handoff";
    readonly sequence: number | null;
    readonly requestId: string | null;
  }) => Effect.Effect<void, SqlError.SqlError>;
}

interface Policy {
  readonly hasProject?: (projectId: ProjectId) => boolean;
  readonly nativeCardsEnabled?: boolean;
  readonly allows: (projectId: ProjectId, kind: DeskReservation["cardKind"]) => boolean;
  readonly ownerGeneration: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    lead: ThreadId,
  ) => string | null;
}

export class DeskReservationAuthority extends Context.Service<
  DeskReservationAuthority,
  {
    readonly issue: (
      input: DeskIssueReservationGrant,
    ) => Effect.Effect<DeskReservationGrant, DeskError>;
    readonly revokePreviousBoot: Effect.Effect<void, SqlError.SqlError>;
    readonly verify: (
      input: Access,
      caller: ReservationCaller,
      onMatch: (attempt: Native.MatchedGrant) => void,
    ) => Effect.Effect<VerifiedGrant | null, SqlError.SqlError | DeskError>;
    readonly native: (caller: ReservationCaller) => Native.Authority["Service"];
  }
>()("t3/desk/DeskReservationAuthority") {}

const sameDigest = (a: string, b: string) =>
  digestPattern.test(a) &&
  digestPattern.test(b) &&
  NodeCrypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

export const layer = (options: {
  readonly environmentId: EnvironmentId;
  readonly serverInstanceId: string;
  readonly policy: () => Policy | null;
}) =>
  Layer.effect(
    DeskReservationAuthority,
    Effect.gen(function* () {
      const { environmentId, serverInstanceId, policy } = options;
      const sql = yield* SqlClient.SqlClient;
      const evidence = yield* Evidence.DeskProviderEvidence;
      const fenceService = yield* DeskFence.DeskFence;
      const key = NodeCrypto.randomBytes(32);
      const locallyRevoked = new Map<string, number>();
      const deny = new DeskError({ code: "reservation_grant_denied" });

      const livePm = Effect.fn("DeskReservationAuthority.livePm")(function* (
        threadId: ThreadId,
        projectId: ProjectId,
      ) {
        const [row] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads AS pm
      JOIN projection_projects AS project ON project.project_id = pm.project_id
      WHERE pm.thread_id = ${threadId} AND pm.project_id = ${projectId}
        AND project.lead_thread_id = pm.thread_id AND project.deleted_at IS NULL AND project.archived_at IS NULL
        AND pm.deleted_at IS NULL AND pm.archived_at IS NULL
        AND json_extract(pm.payload_json, '$.lineage.parentThreadId') IS NULL
    `;
        return row !== undefined;
      });

      const liveConsumer = Effect.fn("DeskReservationAuthority.liveConsumer")(function* (
        reservation: Extract<DeskReservation, { cardKind: "secret_request" }>,
      ) {
        const [consumer] = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${reservation.consumerThreadId} AND project_id = ${reservation.projectId}
            AND deleted_at IS NULL AND archived_at IS NULL AND thread_id <> ${reservation.deskThreadId}
            AND NOT EXISTS (
              SELECT 1 FROM g3_desk_retired_threads
              WHERE environment_id = ${environmentId} AND thread_id = ${reservation.consumerThreadId}
            )
        `;
        return consumer !== undefined;
      });

      const create = Effect.fn("DeskReservationAuthority.create")(function* (
        input: Extract<DeskIssueReservationGrant, { operation: "create" }>,
        now: number,
        grantId: string,
      ) {
        const r = input.reservation;
        if (
          r.cardKind === "user_input" &&
          !validDeskNativeRequestId(r.responseCapability, r.nativeRequestId)
        )
          return yield* new DeskError({ code: "invalid_request" });
        const fence = yield* fenceService.read();
        if (fence.deskGeneration === 0)
          return yield* new DeskError({ code: "desk_fence_unavailable" });
        const expiresAt = Date.parse(r.expiresAt);
        const envelope = canonicalDeskJson(r);
        if (
          r.environmentId !== environmentId ||
          input.callerThreadId !== r.pmThreadId ||
          input.reservationId !== r.handoffKey ||
          !Number.isFinite(expiresAt) ||
          now >= expiresAt ||
          expiresAt > now + day ||
          forbidden.test(envelope) ||
          !sameDigest(input.envelopeSha256, deskSha256(envelope))
        )
          return yield* deny;
        if (
          r.pmThreadId === r.deskThreadId ||
          r.projectId === fence.projectId ||
          fence.environmentId !== environmentId ||
          fence.activeThreadId !== r.deskThreadId ||
          fence.deskGeneration !== r.deskGeneration
        ) {
          const [retired] = yield* sql`
            SELECT 1 FROM g3_desk_retired_threads
            WHERE environment_id = ${environmentId} AND thread_id = ${r.deskThreadId}
          `;
          return yield* new DeskError({
            code: retired === undefined ? "desk_generation_mismatch" : "retired_desk_thread",
          });
        }
        const live = policy();
        if (live?.allows(r.projectId, r.cardKind) !== true) {
          if (r.cardKind === "user_input") {
            yield* evidence.evict(
              (entry) =>
                live === null ||
                live.nativeCardsEnabled === false ||
                entry.projectId === r.projectId,
            );
          }
          return yield* new DeskError({
            code: "reservation_grant_denied",
            cause:
              live?.hasProject?.(r.projectId) === false
                ? "pilot_project_removed"
                : "desk_opt_in_disabled",
          });
        }
        const [pm] = yield* sql<{ readonly projectId: ProjectId; readonly active: number }>`
          SELECT pm.project_id AS projectId, (
            pm.deleted_at IS NULL AND pm.archived_at IS NULL
            AND json_extract(pm.payload_json, '$.lineage.parentThreadId') IS NULL
          ) AS active
          FROM orchestration_v2_projection_threads AS pm WHERE pm.thread_id = ${r.pmThreadId}
        `;
        if (pm?.active !== 1) {
          yield* evidence.evict((entry) => entry.pmThreadId === r.pmThreadId);
          return yield* new DeskError({
            code: "reservation_grant_denied",
            cause: "pm_thread_inactive",
          });
        }
        if (pm.projectId !== r.projectId)
          return yield* new DeskError({
            code: "reservation_grant_denied",
            cause: "pm_thread_project_mismatch",
          });
        if (live.ownerGeneration(environmentId, r.projectId, r.pmThreadId) !== r.ownerGeneration)
          return yield* new DeskError({
            code: "reservation_grant_denied",
            cause: "stale_owner_generation",
          });
        if (r.cardKind !== "user_input" && !(yield* livePm(r.pmThreadId, r.projectId)))
          return yield* deny;
        if (r.cardKind === "secret_request" && !(yield* liveConsumer(r))) return yield* deny;

        const [orphan] = yield* sql`
          SELECT 1 FROM g3_desk_orphan_keys
          WHERE environment_id = ${environmentId} AND reservation_id = ${r.handoffKey}
        `;
        if (orphan !== undefined) return yield* new DeskError({ code: "handoff_key_immutable" });

        if (r.cardKind === "user_input") {
          const [committed] = yield* sql`
            SELECT 1 FROM g3_native_request_reservations
            WHERE environment_id = ${environmentId} AND provider_turn_id = ${r.providerTurnId}
              AND native_request_id = ${r.nativeRequestId}
            UNION ALL SELECT 1 FROM orchestration_v2_projection_runtime_requests
            WHERE provider_turn_id = ${r.providerTurnId}
              AND json_extract(payload_json, '$.nativeRequestRef.nativeId') = ${r.nativeRequestId}
          `;
          if (committed !== undefined) {
            yield* evidence.evict(
              (entry) =>
                entry.pmThreadId === r.pmThreadId &&
                entry.runId === r.runId &&
                entry.providerTurnId === r.providerTurnId &&
                entry.nativeRequestId === r.nativeRequestId,
            );
            return yield* new DeskError({
              code: "handoff_key_conflict",
              cause: "native_request_already_exists",
            });
          }
        }
        const [immutable] = yield* sql`
          SELECT 1 FROM g3_desk_reservation_grants
          WHERE environment_id = ${environmentId} AND reservation_id = ${r.handoffKey} AND operation = 'create'
            AND (consumed_at_ms IS NOT NULL OR orphan_reconciled_at_ms IS NOT NULL)
        `;
        if (immutable !== undefined) return yield* new DeskError({ code: "handoff_key_immutable" });
        const [occupied] = yield* sql`
      SELECT 1 FROM g3_desk_card_relays WHERE environment_id = ${environmentId} AND handoff_key = ${r.handoffKey}
      UNION ALL SELECT 1 FROM g3_native_request_reservations WHERE environment_id = ${environmentId} AND reservation_id = ${r.handoffKey}
      UNION ALL SELECT 1 FROM g3_secret_handoffs WHERE environment_id = ${environmentId} AND handoff_key = ${r.handoffKey}
      UNION ALL SELECT 1 FROM g3_desk_reservation_grants
        WHERE environment_id = ${environmentId} AND reservation_id = ${r.handoffKey} AND operation = 'create'
          AND (invocation_id = ${input.invocationId} OR project_id <> ${r.projectId} OR item_id <> ${r.itemId}
            OR pm_thread_id <> ${r.pmThreadId} OR card_kind <> ${r.cardKind})
    `;
        if (occupied !== undefined) return yield* new DeskError({ code: "handoff_key_conflict" });
        if (r.cardKind === "user_input") {
          const [differentBinding] = yield* sql`
            SELECT 1 FROM g3_desk_reservation_grants
            WHERE environment_id = ${environmentId} AND operation = 'create' AND (
              (provider_turn_id = ${r.providerTurnId} AND native_request_id = ${r.nativeRequestId}
                AND reservation_id <> ${r.handoffKey})
              OR (reservation_id = ${r.handoffKey} AND (
                run_id IS NOT ${r.runId} OR provider_turn_id IS NOT ${r.providerTurnId}
                OR native_request_id IS NOT ${r.nativeRequestId} OR driver IS NOT ${r.driver}
                OR response_capability IS NOT ${r.responseCapability}
              ))
            )
          `;
          if (differentBinding !== undefined)
            return yield* new DeskError({ code: "handoff_key_conflict" });
          const [runtime] = yield* sql<Evidence.LiveBinding>`
            SELECT pm.project_id AS projectId, json_extract(run.payload_json, '$.activeAttemptId') AS activeAttemptId,
              run.status AS runStatus, turn.run_attempt_id AS turnAttemptId, turn.status AS turnStatus,
              provider.provider_instance_id AS providerInstanceId,
              provider.provider_thread_id AS providerThreadId, provider.driver AS driver
            FROM orchestration_v2_projection_runs AS run
            JOIN orchestration_v2_projection_threads AS pm ON pm.thread_id = run.thread_id
            JOIN orchestration_v2_projection_provider_turns AS turn ON turn.thread_id = run.thread_id
              AND turn.provider_thread_id = run.provider_thread_id AND turn.provider_turn_id = ${r.providerTurnId}
            JOIN orchestration_v2_projection_provider_threads AS provider ON provider.provider_thread_id = turn.provider_thread_id
              AND provider.thread_id = run.thread_id AND provider.provider_instance_id = run.provider_instance_id
            WHERE run.thread_id = ${r.pmThreadId} AND run.run_id = ${r.runId}
          `;
          const claim = yield* evidence.claim(r, runtime, grantId, serverInstanceId);
          if (typeof claim === "string")
            return yield* new DeskError({ code: "reservation_grant_denied", cause: claim });
          now = claim.now;
          if (now >= expiresAt) return yield* deny;
        }

        yield* sql`
      UPDATE g3_desk_reservation_grants SET revoked_at_ms = ${now}, revoke_reason = 'superseded_by_reissue'
      WHERE environment_id = ${environmentId} AND reservation_id = ${r.handoffKey} AND operation = 'create'
        AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL AND orphan_reconciled_at_ms IS NULL
    `;
        return {
          now,
          reservation_id: r.handoffKey,
          invocation_id: input.invocationId,
          card_kind: r.cardKind,
          project_id: r.projectId,
          item_id: r.itemId,
          pm_thread_id: r.pmThreadId,
          owner_generation: r.ownerGeneration,
          desk_thread_id: r.deskThreadId,
          desk_generation: r.deskGeneration,
          driver: r.cardKind === "user_input" ? r.driver : null,
          response_capability: r.cardKind === "user_input" ? r.responseCapability : null,
          run_id: r.cardKind === "user_input" ? r.runId : null,
          provider_turn_id: r.cardKind === "user_input" ? r.providerTurnId : null,
          native_request_id: r.cardKind === "user_input" ? r.nativeRequestId : null,
          envelope_sha256: input.envelopeSha256,
          envelope_json: envelope,
          reservation_expires_at_ms: expiresAt,
        };
      });

      const lookup = Effect.fn("DeskReservationAuthority.lookup")(function* (
        input: Extract<DeskIssueReservationGrant, { operation: "lookup" }>,
        now: number,
      ) {
        const fence = yield* fenceService.read();
        const activeDesk =
          input.callerRole === "desk" &&
          fence.deskGeneration > 0 &&
          fence.environmentId === environmentId &&
          input.callerThreadId === fence.activeThreadId &&
          fence.projectId !== null &&
          (yield* fenceService.isLiveRoot(input.callerThreadId, fence.projectId));
        const owner = (pmThreadId: ThreadId) =>
          activeDesk || (input.callerRole === "pm" && input.callerThreadId === pmThreadId);

        const [row] = yield* sql<GrantRow>`
      SELECT * FROM g3_desk_reservation_grants
      WHERE environment_id = ${environmentId} AND reservation_id = ${input.reservationId}
        AND operation = 'create' AND consumed_at_ms IS NOT NULL
    `;
        if (row !== undefined) {
          if (!owner(row.pm_thread_id)) return yield* deny;
          if (
            row.card_kind === "secret_request" &&
            policy()?.allows(row.project_id, row.card_kind) !== true
          ) {
            return yield* deny;
          }
          if (row.retention_until_ms <= now)
            return yield* new DeskError({ code: "reservation_purged" });
          return { ...row, envelope_json: null };
        }
        const [historical] = yield* sql<{ readonly pm_thread_id: ThreadId }>`
      SELECT pm_thread_id FROM g3_desk_card_relays
        WHERE environment_id = ${environmentId} AND handoff_key = ${input.reservationId}
      UNION ALL
        SELECT json_extract(scope_key, '$[4]') FROM g3_native_request_reservations
        WHERE environment_id = ${environmentId} AND reservation_id = ${input.reservationId}
      LIMIT 1
    `;
        if (historical !== undefined) {
          if (!owner(historical.pm_thread_id)) return yield* deny;
          return yield* new DeskError({ code: "reservation_purged" });
        }
        if (!activeDesk) {
          if (input.callerRole !== "pm") return yield* deny;
          const [thread] = yield* sql<{ readonly project_id: ProjectId }>`
        SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id = ${input.callerThreadId}
      `;
          if (thread === undefined || !(yield* livePm(input.callerThreadId, thread.project_id)))
            return yield* deny;
        }
        return yield* new DeskError({ code: "reservation_not_found" });
      });

      const mint = Effect.fn("DeskReservationAuthority.mint")(function* (
        input: DeskIssueReservationGrant,
      ) {
        const startedAt = yield* Clock.currentTimeMillis;
        const grantId = NodeCrypto.randomUUID();
        const row = yield* input.operation === "create"
          ? create(input, startedAt, grantId)
          : lookup(input, startedAt);
        const now = "now" in row ? row.now : startedAt;
        const expires =
          input.operation === "create"
            ? Math.min(row.reservation_expires_at_ms, now + 60_000)
            : now + 30_000;
        const payload = canonicalDeskJson({
          v: 1,
          grantId,
          serverInstanceId,
          environmentId,
          reservationId: row.reservation_id,
          handoffKey: row.reservation_id,
          invocationId: row.invocation_id,
          operation: input.operation,
          cardKind: row.card_kind,
          projectId: row.project_id,
          pmThreadId: row.pm_thread_id,
          ownerGeneration: row.owner_generation,
          deskThreadId: row.desk_thread_id,
          deskGeneration: row.desk_generation,
          envelopeSha256: row.envelope_sha256,
          nonce: NodeCrypto.randomBytes(32).toString("hex"),
          issuedAtMs: now,
          grantExpiresAtMs: expires,
        });
        const credential = `uit-resv-v1.${Buffer.from(payload).toString("base64url")}.${deskMac(key, payload)}`;
        yield* sql`
      INSERT INTO g3_desk_reservation_grants (
        environment_id, grant_id, server_instance_id, reservation_id, handoff_key, invocation_id, operation,
        card_kind, project_id, item_id, pm_thread_id, owner_generation, desk_thread_id, desk_generation,
        driver, response_capability, run_id, provider_turn_id, native_request_id,
        envelope_sha256, envelope_json, credential_sha256, issued_at_ms, grant_expires_at_ms,
        reservation_expires_at_ms, retention_until_ms
      ) VALUES (
        ${environmentId}, ${grantId}, ${serverInstanceId}, ${row.reservation_id}, ${row.reservation_id},
        ${row.invocation_id}, ${input.operation}, ${row.card_kind}, ${row.project_id}, ${row.item_id},
        ${row.pm_thread_id}, ${row.owner_generation}, ${row.desk_thread_id}, ${row.desk_generation},
        ${row.driver}, ${row.response_capability}, ${row.run_id}, ${row.provider_turn_id}, ${row.native_request_id},
        ${row.envelope_sha256}, ${row.envelope_json}, ${deskSha256(credential)}, ${now}, ${expires},
        ${row.reservation_expires_at_ms}, ${expires + day}
      )
    `;
        return {
          grantId,
          reservationId: row.reservation_id,
          invocationId: row.invocation_id,
          operation: input.operation,
          deskGeneration: row.desk_generation,
          grantExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(expires)),
          credential,
        };
      });

      const verify = Effect.fn("DeskReservationAuthority.verify")(function* (
        input: Access,
        caller: ReservationCaller,
        onMatch: (attempt: Native.MatchedGrant) => void,
      ) {
        if (
          Option.isNone(yield* Effect.serviceOption(sql.transactionService)) ||
          typeof input.credential !== "string" ||
          input.credential.length > 8192
        )
          return null;
        const match = credentialPattern.exec(input.credential);
        if (!match?.[1] || !match[2]) return null;
        const bytes = Buffer.from(match[1], "base64url");
        if (
          bytes.toString("base64url") !== match[1] ||
          !sameDigest(match[2], deskMac(key, bytes.toString("utf8")))
        )
          return null;
        const payload = parseDeskJson(bytes);
        const now = yield* Clock.currentTimeMillis;
        for (const [id, expires] of locallyRevoked) {
          if (expires <= now) locallyRevoked.delete(id);
        }
        const grantId = payload.grantId;
        if (
          typeof grantId !== "string" ||
          locallyRevoked.has(grantId) ||
          payload.v !== 1 ||
          payload.serverInstanceId !== serverInstanceId ||
          payload.environmentId !== environmentId ||
          payload.grantExpiresAtMs === undefined
        )
          return null;
        const [row] = yield* sql<GrantRow>`
      SELECT * FROM g3_desk_reservation_grants
      WHERE environment_id = ${environmentId} AND grant_id = ${grantId} AND server_instance_id = ${serverInstanceId}
        AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL AND orphan_reconciled_at_ms IS NULL
    `;
        if (row === undefined || !sameDigest(row.credential_sha256, deskSha256(input.credential)))
          return null;

        let failureReason = "reservation_grant_denied";
        if (row.operation === "create") {
          onMatch({
            revoke: (reason) =>
              sql`
          UPDATE g3_desk_reservation_grants SET revoked_at_ms = ${now},
            revoke_reason = ${failureReason === "reservation_grant_denied" ? reason : failureReason}
          WHERE environment_id = ${environmentId} AND grant_id = ${grantId}
            AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL AND orphan_reconciled_at_ms IS NULL
        `.pipe(Effect.asVoid),
            blockInMemory: () => {
              locallyRevoked.set(grantId, row.grant_expires_at_ms);
            },
          });
        }
        if (
          input.environmentId !== environmentId ||
          row.reservation_id !== input.reservationId ||
          row.operation !== input.operation ||
          row.card_kind !== input.expectedCardKind ||
          payload.reservationId !== row.reservation_id ||
          payload.operation !== row.operation ||
          payload.cardKind !== row.card_kind ||
          payload.invocationId !== row.invocation_id ||
          payload.envelopeSha256 !== row.envelope_sha256 ||
          payload.grantExpiresAtMs !== row.grant_expires_at_ms ||
          now >= row.grant_expires_at_ms
        )
          return null;

        const fence = yield* fenceService.read();
        const ownPm =
          caller.kind === "internal_server"
            ? caller.pmThreadId === row.pm_thread_id
            : caller.role === "pm" &&
              caller.threadId === row.pm_thread_id &&
              caller.projectId === row.project_id;
        const currentDesk =
          caller.kind === "thread" &&
          caller.role === "desk" &&
          fence.deskGeneration > 0 &&
          caller.threadId === fence.activeThreadId &&
          caller.projectId === fence.projectId &&
          (yield* fenceService.isLiveRoot(caller.threadId, caller.projectId));
        if (!ownPm && !(input.operation === "lookup" && currentDesk)) return null;
        const live = policy();
        const currentGeneration =
          fence.deskGeneration > 0 &&
          fence.environmentId === environmentId &&
          fence.activeThreadId === row.desk_thread_id &&
          fence.deskGeneration === row.desk_generation &&
          fence.projectId !== row.project_id &&
          live?.ownerGeneration(environmentId, row.project_id, row.pm_thread_id) ===
            row.owner_generation &&
          (yield* livePm(row.pm_thread_id, row.project_id));
        let reservation: DeskReservation | null = null;
        if (input.operation === "create") {
          if (fence.deskGeneration === 0) {
            failureReason = "desk_fence_unavailable";
            return null;
          }
          if (live?.allows(row.project_id, row.card_kind) !== true) {
            failureReason = "desk_opt_in_disabled";
            return null;
          }
          if (
            !currentGeneration ||
            now >= row.reservation_expires_at_ms ||
            input.invocationId !== row.invocation_id ||
            row.envelope_json === null ||
            !sameDigest(row.envelope_sha256, deskSha256(row.envelope_json))
          )
            return null;
          reservation = decodeReservation(parseDeskJson(Buffer.from(row.envelope_json)));
          if (reservation.cardKind === "secret_request" && !(yield* liveConsumer(reservation))) {
            return null;
          }
        }
        const consumed = yield* sql`
      UPDATE g3_desk_reservation_grants
      SET consumed_at_ms = ${now}, retention_until_ms = CASE WHEN operation = 'create'
        THEN MAX(reservation_expires_at_ms, ${now}) + ${30 * day} ELSE retention_until_ms END
      WHERE environment_id = ${environmentId} AND grant_id = ${grantId} AND operation = ${input.operation}
        AND credential_sha256 = ${row.credential_sha256} AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL
        AND orphan_reconciled_at_ms IS NULL AND grant_expires_at_ms > ${now}
      RETURNING 1
    `;
        if (consumed.length !== 1) return null;
        const recordRelay: VerifiedGrant["recordRelay"] = Effect.fn(
          "DeskReservationAuthority.recordRelay",
        )(function* (binding) {
          yield* sql`
        INSERT INTO g3_desk_card_relays (
          environment_id, handoff_key, project_id, item_id, pm_thread_id, owner_generation, consumer_thread_id,
          card_kind, origin_id, origin_revision, provider_turn_id, native_request_id, callback_request_id,
          answer_delivery_mode, desk_thread_id, desk_generation, state, fallback_deadline_at, expires_at, expires_at_ms,
          updated_at
        ) VALUES (
          ${environmentId}, ${row.reservation_id}, ${row.project_id}, ${row.item_id}, ${row.pm_thread_id},
          ${row.owner_generation}, ${binding.consumerThreadId}, ${row.card_kind}, ${binding.originId},
          ${binding.originRevision}, ${row.provider_turn_id}, ${row.native_request_id}, ${binding.requestId},
          ${binding.responseMode}, ${row.desk_thread_id}, ${row.desk_generation}, 'reserved', ${now + 30_000},
          ${DateTime.formatIso(DateTime.makeUnsafe(row.reservation_expires_at_ms))}, ${row.reservation_expires_at_ms}, ${DateTime.formatIso(DateTime.makeUnsafe(now))}
        )
      `;
          if (binding.sequence !== null) {
            yield* sql`
          UPDATE g3_desk_reservation_grants SET consumed_by_sequence = ${binding.sequence}
          WHERE environment_id = ${environmentId} AND grant_id = ${grantId}
        `;
          }
        });
        return { row, reservation, currentGeneration, recordRelay };
      });

      return DeskReservationAuthority.of({
        issue: Effect.fn("DeskReservationAuthority.issue")(function* (
          input: DeskIssueReservationGrant,
        ) {
          if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
            return yield* new DeskError({ code: "storage_error" });
          return yield* sql.withTransaction(mint(input)).pipe(
            Effect.scoped,
            Effect.uninterruptible,
            Effect.catchTags({
              SqlError: (cause) => new DeskError({ code: "storage_error", cause }),
            }),
          );
        }),
        revokePreviousBoot: Effect.flatMap(Clock.currentTimeMillis, (now) =>
          sql.withTransaction(sql`
      UPDATE g3_desk_reservation_grants SET revoked_at_ms = ${now}, revoke_reason = 'server_restarted'
      WHERE environment_id = ${environmentId} AND operation = 'create' AND server_instance_id <> ${serverInstanceId}
        AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL AND orphan_reconciled_at_ms IS NULL
    `),
        ).pipe(Effect.asVoid),
        verify,
        native: (caller) => ({
          verify: Effect.fn("DeskReservationAuthority.verifyNative")(function* (input) {
            const verified = yield* verify(
              { ...input, expectedCardKind: "user_input" },
              caller,
              input.onMatch,
            ).pipe(Effect.catchTags({ DeskError: () => Effect.succeed(null) }));
            if (verified === null) return null;
            const { row, reservation, currentGeneration } = verified;
            if (
              row.driver === null ||
              row.response_capability === null ||
              row.run_id === null ||
              row.provider_turn_id === null ||
              row.native_request_id === null
            )
              return null;
            const scope = {
              environmentId,
              projectId: row.project_id,
              deskThreadId: row.desk_thread_id,
              deskGeneration: String(row.desk_generation),
              threadId: row.pm_thread_id,
              ownerGeneration: row.owner_generation,
              runId: row.run_id,
              requestClass: "user_input",
            };
            return {
              reservation: {
                scope,
                reservationId: row.reservation_id,
                invocationId: row.invocation_id,
                providerTurnId: row.provider_turn_id,
                nativeRequestId: row.native_request_id,
                driver: row.driver,
                responseMode: row.response_capability,
                expiresAt: row.reservation_expires_at_ms,
                ...(reservation?.cardKind === "user_input"
                  ? { questions: reservation.questions }
                  : {}),
              },
              eligibility: {
                scope,
                reservationId: row.reservation_id,
                expiresAt: row.reservation_expires_at_ms,
              },
              currentGeneration,
              ...(reservation?.cardKind === "user_input"
                ? {
                    recordRelay: (binding: Native.Binding) =>
                      verified.recordRelay({
                        originId: reservation.originId,
                        originRevision: reservation.originRevision,
                        consumerThreadId: null,
                        responseMode: binding.responseMode,
                        sequence: binding.revision,
                        requestId: binding.requestId,
                      }),
                  }
                : {}),
            };
          }),
        }),
      });
    }),
  );
