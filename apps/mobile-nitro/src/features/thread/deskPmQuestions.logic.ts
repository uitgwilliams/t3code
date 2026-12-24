import {
  createDeskPmQuestionsAtom,
  createEnvironmentThreadDetailAtoms,
  type DeskPmQuestion,
  type DeskPmQuestions,
} from "@t3tools/client-runtime/state/threads";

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

/** The question whose card is open: it keeps its place while it can be read. */
export interface PinnedQuestion {
  readonly key: string;
  readonly threadId: DeskPmQuestion["threadId"];
}

export const pinQuestion = (entry: DeskPmQuestion): PinnedQuestion => ({
  key: questionKey(entry),
  threadId: entry.threadId,
});

/**
 * While a PM is still loading, the oldest so far stays unpinned: an older one may yet arrive.
 * While the pinned question's PM cannot be read, its pin waits and another shows unpinned.
 */
export function openDeskPmQuestion(data: DeskPmQuestions, pinned: PinnedQuestion | null) {
  const found = data.questions.find((entry) => questionKey(entry) === pinned?.key);
  const open = found ?? data.questions[0];
  const loading = data.unknown.some((entry) => entry.reason === "loading");
  const held = !found && data.unknown.some((entry) => entry.threadId === pinned?.threadId);
  return { open, pinned: found || loading || held || !open ? pinned : pinQuestion(open) };
}

/** The only things a press can do. None of them answers. */
export type DeskPmPress =
  | { readonly type: "open"; readonly threadId: DeskPmQuestion["threadId"]; readonly name: string }
  | { readonly type: "show"; readonly entry: DeskPmQuestion }
  | { readonly type: "toggle" };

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
  const previews = collapsed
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
