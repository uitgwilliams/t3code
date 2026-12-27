import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  OrchestrationV2Command,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { verifiedOwnerAuthKind, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { AnsweringClient } from "../orchestration-v2/UserInputProvenance.ts";
import { PEER_LINK_PAIRING_SUBJECT_PREFIX } from "../persistence/AuthPairingLinks.ts";
import { deskSha256 } from "./DeskJson.ts";

// Only the WebSocket upgrade can establish this connection's Desk input transport.
export const DeskPmCardSession = Context.Reference<AuthenticatedSession | undefined>(
  "t3/desk/DeskPmCardSession",
  { defaultValue: () => undefined },
);

export const DeskPmAnswerOrigin = Context.Reference<
  NonNullable<OrchestrationV2RuntimeRequest["answerProvenance"]>["viaDesk"]
>("t3/desk/DeskPmAnswerOrigin", { defaultValue: () => undefined });

function canAnswerDeskPmCards(session: AuthenticatedSession | undefined): boolean {
  return (
    session !== undefined &&
    verifiedOwnerAuthKind(session.provenance) !== undefined &&
    session.scopes.includes(AuthOrchestrationOperateScope) &&
    !session.subject.startsWith(PEER_LINK_PAIRING_SUBJECT_PREFIX) &&
    !session.subject.startsWith("guest:")
  );
}

type DeskPmCardConfig = NonNullable<ServerConfig["deskPmQuestionCards"]>;
type DeskPmCardSettings = Pick<
  ServerSettings,
  "deskPmQuestionCardsEnabled" | "deskPmQuestionAnsweringEnabled" | "deskProjectId"
>;

const noDeskPmCards = (settings: DeskPmCardSettings): DeskPmCardConfig => ({
  enabled: settings.deskPmQuestionCardsEnabled,
  answeringEnabled: settings.deskPmQuestionAnsweringEnabled,
  deskThreadId: null,
  eligiblePmThreadIds: [],
  canAnswer: false,
});

const resolveDeskPmCards = Effect.fn("DeskPmCards.resolve")(function* (
  settings: DeskPmCardSettings,
  session?: AuthenticatedSession,
) {
  const unavailable = noDeskPmCards(settings);
  if (!settings.deskPmQuestionCardsEnabled) return unavailable;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ deskThreadId: ThreadId; pmThreadId: ThreadId | null }>`
    WITH live_roots AS (
      SELECT t.thread_id, p.project_id, p.lead_thread_id
      FROM orchestration_v2_projection_threads AS t
      JOIN projection_projects AS p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
        AND p.deleted_at IS NULL AND p.archived_at IS NULL
        AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
    ), desk AS (
      SELECT t.thread_id, t.project_id
      FROM g3_desk_generation_fence AS f JOIN live_roots AS t ON
        (f.desk_generation > 0 AND t.thread_id = f.active_thread_id AND t.project_id = f.project_id)
        OR (f.desk_generation = 0 AND t.project_id = ${settings.deskProjectId}
          AND t.thread_id = t.lead_thread_id)
      WHERE f.id = 1
        AND NOT EXISTS (SELECT 1 FROM g3_desk_retired_threads AS r WHERE r.thread_id = t.thread_id)
    )
    SELECT d.thread_id AS deskThreadId, pm.thread_id AS pmThreadId
    FROM desk AS d LEFT JOIN live_roots AS pm
      ON pm.project_id <> d.project_id AND pm.thread_id = pm.lead_thread_id
    ORDER BY pm.thread_id
  `;
  return {
    ...unavailable,
    deskThreadId: rows[0]?.deskThreadId ?? null,
    eligiblePmThreadIds: rows.flatMap(({ pmThreadId }) =>
      pmThreadId === null ? [] : [pmThreadId],
    ),
    canAnswer:
      rows.length > 0 && settings.deskPmQuestionAnsweringEnabled && canAnswerDeskPmCards(session),
  } satisfies DeskPmCardConfig;
});

export const readLiveDeskPmCards = (settings: DeskPmCardSettings, session?: AuthenticatedSession) =>
  resolveDeskPmCards(settings, session).pipe(NodeSqliteClient.readOnly);

export const readDeskPmCards = Effect.fn("DeskPmCards.read")(
  (settings: DeskPmCardSettings, session?: AuthenticatedSession) =>
    readLiveDeskPmCards(settings, session).pipe(
      Effect.catchTags({
        SqlError: (error) =>
          Effect.logWarning("Failed to load Desk PM question cards", {
            reason: error.reason._tag,
          }).pipe(Effect.as(noDeskPmCards(settings))),
      }),
    ),
);

export type DeskPmCardCommand = Extract<
  OrchestrationV2Command,
  { type: "runtime-request.respond" | "thread.user-input.dismiss" }
>;

export const checkDeskPmCard = Effect.fn("DeskPmCards.check")(function* (
  command: DeskPmCardCommand,
  settings: DeskPmCardSettings,
) {
  const binding = command.deskBinding;
  if (binding === undefined) return "This submission has no Desk binding.";
  if (!settings.deskPmQuestionCardsEnabled || !settings.deskPmQuestionAnsweringEnabled)
    return "Answering PM questions from Desk is disabled.";
  const responder = yield* AnsweringClient;
  const session = yield* DeskPmCardSession;
  if (
    !canAnswerDeskPmCards(session) ||
    responder === undefined ||
    responder.sessionId !== session?.sessionId ||
    responder.authKind !== session.provenance?.authKind ||
    responder.agentOriginated !== session.provenance?.agentOriginated ||
    responder.linked !== undefined
  ) {
    return "This session cannot answer PM questions from Desk.";
  }
  const desk = yield* resolveDeskPmCards(settings);
  if (desk.deskThreadId !== binding.deskThreadId) return "This Desk is no longer active.";
  if (!desk.eligiblePmThreadIds.includes(command.threadId))
    return "This thread is no longer an active project lead.";
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const { request, item } = yield* projection.getRuntimeResponseContext(
    command.threadId,
    command.requestId,
  );
  if (request?.status !== "pending") return "This question is no longer pending.";
  if (
    request.kind !== "user_input" ||
    item?.type !== "user_input_request" ||
    request.responseCapability.type === "not_resumable" ||
    (command.type === "thread.user-input.dismiss" &&
      request.responseCapability.type !== "message") ||
    (command.type === "runtime-request.respond" &&
      (command.decision !== undefined || command.answers === undefined))
  ) {
    return "Open the PM thread to respond to this request.";
  }
  if (
    item.runId !== null &&
    (yield* projection.hasRunInterruptRequest(command.threadId, item.runId))
  ) {
    return "The run that asked this question was stopped.";
  }
  const expiresAt = DateTime.toEpochMillis(request.createdAt) + 24 * 60 * 60 * 1000;
  if (DateTime.toEpochMillis(yield* DateTime.now) >= expiresAt)
    return "This question has expired in Desk.";
  if (DateTime.toEpochMillis(binding.expiresAt) !== expiresAt)
    return "This question's Desk expiry has changed.";
  const cardDigest = deskSha256(
    stableStringify({
      threadId: command.threadId,
      requestId: request.id,
      questions: item.questions,
    }),
  );
  if (binding.cardDigest !== cardDigest) return "This question has changed. Open the PM thread.";
  return { deskThreadId: desk.deskThreadId, cardDigest };
});
