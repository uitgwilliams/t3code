import {
  createDeskPmQuestionsAtom,
  createEnvironmentThreadDetailAtoms,
  type DeskPmQuestion,
  type DeskPmQuestions,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

type Sources = Parameters<typeof createDeskPmQuestionsAtom>[0];

/** The open PM questions for Desk, as apps/web/src/state/threads.ts wires them. */
export function createPhoneDeskPmQuestionsAtom<E>(
  sources: Omit<Sources, "confirmedThreadStateAtom">,
  threads: {
    readonly confirmedStateAtom: Parameters<typeof createEnvironmentThreadDetailAtoms<E>>[0];
  },
) {
  return createDeskPmQuestionsAtom({
    ...sources,
    // Confirmed, not retained: a retained read can still hold a question answered since.
    confirmedThreadStateAtom: createEnvironmentThreadDetailAtoms(threads.confirmedStateAtom)
      .stateAtom,
  });
}

const questionKey = (entry: DeskPmQuestion) => `${entry.threadId}:${entry.requestId}`;

/**
 * A socket that has not answered since the app came back may be dead while it still reads "live",
 * so nothing read over it is current: every PM listed is shown as disconnected.
 */
export function currentDeskPmQuestions(
  data: DeskPmQuestions,
  unconfirmed: boolean,
): DeskPmQuestions {
  if (!unconfirmed) return data;
  const listed = new Set(
    [...data.questions, ...data.links, ...data.unknown].map((entry) => entry.threadId),
  );
  return {
    questions: [],
    links: [],
    unknown: [...listed].map((threadId) => ({ threadId, reason: "disconnected" })),
    names: data.names,
  };
}

/**
 * Desk's thread while its PM questions are on. A row or screen reads this and not the config, so
 * an unrelated config change wakes no thread.
 */
export function createDeskPmThreadAtom(
  serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.map(serverConfigAtom(environmentId), (config) => {
      // client-runtime's own test for reading PM questions.
      const desk = config?.deskPmQuestionCards;
      return desk?.enabled === true && config?.settings.deskPmQuestionCardsEnabled !== false
        ? (desk.deskThreadId ?? undefined)
        : undefined;
    }),
  );
}

/** The one line above Desk's message box; undefined when there is nothing to open. */
export function deskPmRow(data: DeskPmQuestions, m: MessageResolver) {
  const waiting = [...data.questions, ...data.links];
  const listed = waiting.length > 0 ? waiting : data.unknown;
  if (listed.length === 0) return undefined;
  const ids = [...new Set(listed.map((entry) => entry.threadId))];
  const count = ids.length;
  return {
    title:
      waiting.length > 0
        ? m(
            msg`${plural({ count }, { one: part`${{ count }} PM needs you`, other: part`${{ count }} PMs need you` })}`,
          )
        : // Nothing is known to be waiting on a PM that could not be read.
          m(msg("PM questions not loaded")),
    names: ids.map((id) => data.names[id] ?? m(msg("PM"))).join(", "),
  };
}

/** The only thing a press can do: open the PM. None of them answers. */
export interface DeskPmGo {
  readonly threadId: DeskPmQuestion["threadId"];
  readonly name: string;
}

export function deskPmOpenParams(environmentId: EnvironmentId, go: DeskPmGo) {
  return { environmentId, threadId: go.threadId, title: go.name, subtitle: "" };
}

export type DeskPmNoticeKind =
  | DeskPmQuestions["links"][number]["kind"]
  | DeskPmQuestions["unknown"][number]["reason"];

/** Everything the screen draws from the PMs. */
export function deskPmScreenModel(data: DeskPmQuestions, fallbackName: string) {
  const go = (threadId: DeskPmQuestion["threadId"]): DeskPmGo => ({
    threadId,
    name: data.names[threadId] ?? fallbackName,
  });
  const notices = [
    ...data.links,
    ...data.unknown.map((entry) => ({ threadId: entry.threadId, kind: entry.reason })),
  ].map(({ threadId, kind }: { threadId: DeskPmQuestion["threadId"]; kind: DeskPmNoticeKind }) => ({
    key: `${threadId}:${kind}`,
    name: go(threadId).name,
    kind,
    /** False where the PM could not be read, so nothing is known to be waiting there. */
    read: kind !== "loading" && kind !== "disconnected" && kind !== "failed",
    go: go(threadId),
  }));
  // Already oldest first.
  const cards = data.questions.map((entry) => ({
    key: questionKey(entry),
    name: go(entry.threadId).name,
    blocking: entry.blocking,
    subject: entry.subject,
    go: go(entry.threadId),
    questions: entry.questions.map((question) => ({
      id: question.id,
      header: question.header,
      text: question.question,
      multiSelect: question.multiSelect,
      options: question.options.map((option, index) => ({
        // Two options may share a label.
        key: `${index}:${option.label}`,
        label: option.label,
        description: option.description === option.label ? "" : option.description,
        preview: option.preview,
      })),
    })),
  }));
  return { notices, cards, empty: notices.length === 0 && cards.length === 0 };
}

export interface DeskPmHeldScreen {
  readonly data: DeskPmQuestions | undefined;
  /** Covered, or back and still reading the PMs again. */
  readonly returning: boolean;
}

/**
 * A covered screen lets the PMs go and reads them afresh on the way back. What it last showed
 * stands in until then: an emptied page would lose its place. While someone reads, the page
 * follows every read.
 */
export function holdDeskPmScreen(
  held: DeskPmHeldScreen,
  read: DeskPmQuestions,
  focused: boolean,
): DeskPmHeldScreen {
  if (!focused) {
    return held.data === undefined || held.returning ? held : { ...held, returning: true };
  }
  const shown = held.data;
  const rereading =
    held.returning &&
    shown !== undefined &&
    read.unknown.some(
      (pm) =>
        pm.reason !== "failed" &&
        [...shown.questions, ...shown.links].some((entry) => entry.threadId === pm.threadId),
    );
  if (rereading || (shown === read && !held.returning)) return held;
  return { data: read, returning: false };
}
