import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentShellState } from "./environmentShells.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { sameData } from "./sameData.ts";
import type { EnvironmentThreadState } from "./threadState.ts";
import { runStopRequested } from "./threadWorkflows.ts";

type UserInputItem = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;

export interface DeskPmQuestion {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly requestId: UserInputItem["requestId"];
  readonly createdAt: DateTime.Utc;
  /** False for a posted question: the PM kept working and is answered by a message. */
  readonly blocking: boolean;
  readonly subject?: UserInputItem["subject"];
  readonly questions: UserInputItem["questions"];
}

/** Something only the PM thread can show. It carries no content. */
export interface DeskPmRequestLink {
  readonly threadId: ThreadId;
  /** "question" is a pending question whose text is not in the snapshot. */
  readonly kind: "secret" | "approval" | "question" | "other";
}

/** A PM whose open requests are not known right now, so none of them are listed. */
export interface DeskPmUnknown {
  readonly threadId: ThreadId;
  readonly reason: "loading" | "disconnected" | "failed";
}

/** "No questions" is only true when all three lists are empty. */
export interface DeskPmQuestions {
  readonly questions: ReadonlyArray<DeskPmQuestion>;
  readonly links: ReadonlyArray<DeskPmRequestLink>;
  readonly unknown: ReadonlyArray<DeskPmUnknown>;
  /** Thread titles of the PMs listed above, where the shell has one. */
  readonly names: Readonly<Record<string, string>>;
}

const EMPTY: DeskPmQuestions = Object.freeze({ questions: [], links: [], unknown: [], names: {} });
const EMPTY_ATOM = Atom.make(EMPTY);

const FINISHED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

/** Without a connection and none being made for the first time. "reconnecting" counts. */
const DISCONNECTED_PHASES: ReadonlySet<EnvironmentConnectionPhase> = new Set([
  "available",
  "offline",
  "reconnecting",
  "error",
  "unsupported",
]);

/** Secret and link cards are not runtime requests; these mirror the server's rules for them. */
function waitingCardKinds(projection: OrchestrationV2ThreadProjection) {
  const movedOnAt = Math.max(
    0,
    ...projection.messages
      .filter((message) => message.createdBy === "user" && message.scheduledTaskId === undefined)
      .map((message) => DateTime.toEpochMillis(message.updatedAt)),
    ...projection.runs
      .filter((run) => run.status === "completed")
      .map((run) => DateTime.toEpochMillis(run.requestedAt)),
  );
  return projection.turnItems.flatMap((item): Array<DeskPmRequestLink["kind"]> => {
    if (item.status !== "waiting") return [];
    if (item.type === "secret_request") {
      const run = projection.runs.find((candidate) => candidate.id === item.runId);
      return run && !FINISHED_RUN_STATUSES.has(run.status) ? ["secret"] : [];
    }
    if (item.type !== "link_request") return [];
    return movedOnAt > DateTime.toEpochMillis(item.startedAt ?? item.updatedAt) ? [] : ["other"];
  });
}

function readPmRequests(shell: EnvironmentThreadShell, state: EnvironmentThreadState) {
  const questions: Array<DeskPmQuestion> = [];
  const kinds = new Set<DeskPmRequestLink["kind"]>();
  const projection = Option.getOrNull(state.data);
  if (projection !== null) {
    for (const request of projection.runtimeRequests) {
      if (request.status !== "pending" || request.responseCapability.type === "not_resumable") {
        continue;
      }
      if (request.kind !== "user_input") {
        kinds.add(
          request.kind === "auth_refresh" || request.kind === "dynamic_tool_call"
            ? "other"
            : "approval",
        );
        continue;
      }
      const item = projection.turnItems.findLast(
        (candidate): candidate is UserInputItem =>
          candidate.type === "user_input_request" && candidate.requestId === request.id,
      );
      if (item === undefined) {
        // A bounded snapshot can leave the text out, and waiting will not bring it.
        kinds.add("question");
        continue;
      }
      if (runStopRequested(projection, item.runId)) continue;
      const subject = item.subject ?? request.subject;
      questions.push({
        threadId: shell.id,
        projectId: shell.projectId,
        requestId: request.id,
        createdAt: request.createdAt,
        blocking: request.responseCapability.type !== "message",
        ...(subject === undefined ? {} : { subject }),
        questions: item.questions,
      });
    }
    const cards = waitingCardKinds(projection);
    for (const kind of cards) kinds.add(kind);
    // A bounded snapshot can leave an older card out; the shell still says one is waiting.
    if (cards.length === 0 && shell.source.pendingRuntimeRequest?.userOnly === true) {
      kinds.add("other");
    }
  }
  const reason: DeskPmUnknown["reason"] | null = Option.isSome(state.error)
    ? "failed"
    : state.status === "cached"
      ? "disconnected"
      : state.status !== "live"
        ? "loading"
        : null;
  return { questions, kinds, reason };
}

/**
 * The open PM questions for the thread being viewed, empty unless it is the Desk. A PM's thread is
 * subscribed only while this atom is mounted and that PM's shell says something is pending.
 */
export function createDeskPmQuestionsAtom(input: {
  readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly shellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly confirmedThreadStateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
}) {
  const family = Atom.family((key: string) => {
    const viewed = parseThreadKey(key);
    const { environmentId } = viewed;
    let previous = EMPTY;
    return Atom.make((get) => {
      const config = get(input.serverConfigAtom(environmentId));
      const desk = config?.deskPmQuestionCards;
      // The settings follow live updates; the Desk block is only as new as the config snapshot.
      if (
        !desk?.enabled ||
        config?.settings.deskPmQuestionCardsEnabled === false ||
        desk.deskThreadId !== viewed.threadId
      ) {
        return EMPTY;
      }
      const shellState = get(input.shellStateAtom(environmentId));
      const phase = get(input.connectionPhaseAtom(environmentId));
      // Before the first snapshot the shell is "empty" whether or not anything is loading it.
      const shellReason: DeskPmUnknown["reason"] | null = Option.isSome(shellState.error)
        ? "failed"
        : shellState.status === "live"
          ? null
          : shellState.status === "cached" ||
              (phase !== undefined && DISCONNECTED_PHASES.has(phase))
            ? "disconnected"
            : "loading";
      const hasSnapshot = Option.isSome(shellState.snapshot);
      const questions: Array<DeskPmQuestion> = [];
      const links: Array<DeskPmRequestLink> = [];
      const unknown: Array<DeskPmUnknown> = [];
      const names: Record<string, string> = {};
      for (const threadId of desk.eligiblePmThreadIds) {
        const ref = { environmentId, threadId };
        const shell = get(input.threadShellAtom(ref));
        // Archiving or deleting takes a thread out of the snapshot; a PM known gone is left out.
        if (shell === null ? hasSnapshot : shell.archivedAt !== null || shell.deletedAt !== null) {
          continue;
        }
        let reason = shellReason;
        if (shell !== null && shell.source.pendingRuntimeRequest !== null) {
          const state = get(input.confirmedThreadStateAtom(ref));
          if (state.status === "deleted") continue;
          const pm = readPmRequests(shell, state);
          reason ??= pm.reason;
          // Only a live read is current: a cached one can still hold an answered question.
          if (reason === null) {
            questions.push(...pm.questions);
            for (const kind of [...pm.kinds].sort()) links.push({ threadId, kind });
          }
        }
        if (shell !== null) names[threadId] = shell.title;
        if (reason !== null) unknown.push({ threadId, reason });
      }
      questions.sort(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
          left.requestId.localeCompare(right.requestId),
      );
      const listed = new Set([...questions, ...links, ...unknown].map((entry) => entry.threadId));
      for (const threadId of Object.keys(names)) {
        if (!listed.has(threadId as ThreadId)) delete names[threadId];
      }
      const next = { questions, links, unknown, names };
      if (!sameData(previous, next)) previous = next;
      return previous;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`desk-pm-questions:${key}`));
  });

  return (ref: ScopedThreadRef | null) => (ref === null ? EMPTY_ATOM : family(threadKey(ref)));
}
