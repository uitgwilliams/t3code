import {
  createDeskPmQuestionsAtom,
  createEnvironmentThreadDetailAtoms,
  type DeskPmQuestion,
  type DeskPmQuestions,
} from "@t3tools/client-runtime/state/threads";
import type { ServerConfig } from "@t3tools/contracts";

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

export const questionKey = (entry: DeskPmQuestion) => `${entry.threadId}:${entry.requestId}`;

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
 * Touch gives no sign that someone is reading, so a question shown counts as chosen. While its PM
 * cannot be read, or lists it without its text, the choice stays and no other question opens by
 * itself. Once it is closed it is forgotten and the oldest one opens. A card not shown, covered or
 * behind the keyboard, changes nothing.
 */
export function openDeskPmQuestion(
  data: DeskPmQuestions,
  chosen: DeskPmQuestion | null,
  shown: boolean,
) {
  if (!shown) return { open: undefined, pinned: chosen };
  if (chosen !== null) {
    const kept = data.questions.find((entry) => questionKey(entry) === questionKey(chosen));
    const unread =
      data.unknown.some((pm) => pm.threadId === chosen.threadId) ||
      data.links.some((link) => link.threadId === chosen.threadId && link.kind === "question");
    if (kept || unread) return { open: kept, pinned: chosen };
  }
  const open = data.questions[0];
  return { open, pinned: open ?? null };
}

/** The keyboard hides the card: nothing fits between the conversation and the message box. */
export function deskPmShown(focused: boolean, keyboard: number): boolean {
  return focused && keyboard === 0;
}

/** What stays readable of the conversation below the navigation bar. */
const CONVERSATION_HEIGHT = 72;

/**
 * From there to the screen's edge. None where the card does not render: with the keyboard up, or
 * with nothing to show.
 */
export function deskPmStackRoom(
  screen: number,
  top: number,
  keyboard: number,
  model: { readonly notices: ReadonlyArray<unknown>; readonly card: unknown },
) {
  const renders = keyboard === 0 && (model.notices.length > 0 || model.card !== undefined);
  return renders ? screen - top - CONVERSATION_HEIGHT : undefined;
}

/**
 * Bounds the composer's stack, which sits `bottom` above the screen's edge. What does not fit
 * grows upward, so the message box stays on screen. Nothing changes where there is no room to hold.
 */
export function deskPmStackLayout(room: number | undefined, bottom: number) {
  return room === undefined
    ? {}
    : { maxHeight: room - bottom, justifyContent: "flex-end" as const };
}

/** The card is the only row of the stack that gives up height; it scrolls inside what it gets. */
export function deskPmCardLayout(screen: number) {
  return { flex: undefined, flexShrink: 1, minHeight: 44, maxHeight: Math.round(screen * 0.35) };
}

/** client-runtime's own test for reading PM questions, so the card mounts only where it can show. */
export function showsDeskPmQuestions(
  config: ServerConfig | null,
  threadId: DeskPmQuestion["threadId"],
): boolean {
  const desk = config?.deskPmQuestionCards;
  return (
    desk?.enabled === true &&
    config?.settings.deskPmQuestionCardsEnabled !== false &&
    desk.deskThreadId === threadId
  );
}

/** The only things a press can do. None of them answers. */
export type DeskPmPress =
  | { readonly type: "open"; readonly threadId: DeskPmQuestion["threadId"]; readonly name: string }
  | { readonly type: "show"; readonly entry: DeskPmQuestion }
  | { readonly type: "toggle" };

/** What the card keeps from one read to the next. */
export interface DeskPmHeld {
  readonly pinned: DeskPmQuestion | null;
  readonly collapsed: boolean;
}

export function pressDeskPmCard(
  held: DeskPmHeld,
  action: Exclude<DeskPmPress, { readonly type: "open" }>,
): DeskPmHeld {
  return action.type === "toggle"
    ? { ...held, collapsed: !held.collapsed }
    : { pinned: action.entry, collapsed: false };
}

export type DeskPmNoticeKind =
  | DeskPmQuestions["links"][number]["kind"]
  | DeskPmQuestions["unknown"][number]["reason"];

/** Everything the card draws. A press exists only where this names one. */
export function deskPmCardModel(
  data: DeskPmQuestions,
  open: DeskPmQuestion | undefined,
  collapsed: boolean,
  fallbackName: string,
) {
  const nameOf = (threadId: DeskPmQuestion["threadId"]) => data.names[threadId] ?? fallbackName;
  const openThread = (threadId: DeskPmQuestion["threadId"]): DeskPmPress => ({
    type: "open",
    threadId,
    name: nameOf(threadId),
  });
  const toggle: DeskPmPress = { type: "toggle" };
  const notices = [
    ...data.links,
    ...data.unknown.map((entry) => ({ threadId: entry.threadId, kind: entry.reason })),
  ].map(({ threadId, kind }: { threadId: DeskPmQuestion["threadId"]; kind: DeskPmNoticeKind }) => ({
    key: `${threadId}:${kind}`,
    name: nameOf(threadId),
    kind,
    /** False where the PM could not be read, so nothing is known to be waiting there. */
    read: kind !== "loading" && kind !== "disconnected" && kind !== "failed",
    press: openThread(threadId),
  }));
  const card = open && {
    name: nameOf(open.threadId),
    blocking: open.blocking,
    subject: open.subject,
    fold: toggle,
    body: collapsed
      ? null
      : {
          go: openThread(open.threadId),
          questions: open.questions.map((question) => ({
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
        },
  };
  const previews =
    collapsed && open
      ? []
      : data.questions
          .filter((entry) => entry !== open)
          .map((entry) => ({
            key: questionKey(entry),
            name: nameOf(entry.threadId),
            text: entry.questions[0]?.question ?? "",
            press: { type: "show", entry } as DeskPmPress,
          }));
  return { notices, card, previews };
}
