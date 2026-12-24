import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createPhoneDeskPmQuestionsAtom,
  currentDeskPmQuestions,
  deskPmCardModel,
  openDeskPmQuestion,
  pinQuestion,
} from "./deskPmQuestions.logic.ts";

const environmentId = EnvironmentId.make("local");
const desk = ThreadId.make("desk");
const first = ThreadId.make("pm-a");
const second = ThreadId.make("pm-b");
const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

const question = (id: string) => ({
  id,
  header: "Color",
  question: `Which color?\n${id}`,
  multiSelect: true,
  options: [
    { value: "r", label: "Red", description: "Warm and loud", preview: "one\ntwo" },
    { value: "g", label: "Green", description: "Green" },
  ],
});

/** A PM thread read with one pending request of the given kind. */
const threadState = (id: ThreadId, kind: string) => ({
  data: Option.some({
    runs: [],
    messages: [],
    runtimeRequests: [
      {
        id: RuntimeRequestId.make(`request-${id}`),
        nodeId: NodeId.make("node"),
        kind,
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: at,
      },
    ],
    turnItems: [
      {
        type: "user_input_request",
        requestId: RuntimeRequestId.make(`request-${id}`),
        runId: "run",
        status: "waiting",
        questions: [question(id)],
      },
    ],
  }),
  status: "live",
  error: Option.none(),
});

type Sources = Parameters<typeof createPhoneDeskPmQuestionsAtom>;

/** The phone's wiring over made-up state, saying which PM threads it read. */
function read(input: { enabled?: boolean; viewed?: ThreadId; kind?: string }) {
  const value = <A>(a: A) => Atom.make(a).pipe(Atom.keepAlive);
  const subscribed: Array<ThreadId> = [];
  const config = value({
    settings: { deskPmQuestionCardsEnabled: input.enabled ?? true },
    deskPmQuestionCards: { enabled: true, deskThreadId: desk, eligiblePmThreadIds: [first] },
  } as unknown as ServerConfig);
  const shellState = value({ status: "live", error: Option.none(), snapshot: Option.some({}) });
  const phase = value("connected");
  const shell = value({
    id: first,
    projectId: ProjectId.make("project"),
    title: "Router PM",
    archivedAt: null,
    deletedAt: null,
    source: { pendingRuntimeRequest: {} },
  });
  const confirmed = value(AsyncResult.success(threadState(first, input.kind ?? "user_input")));
  const retained = value(AsyncResult.success(threadState(second, "user_input")));
  const atom = createPhoneDeskPmQuestionsAtom(
    {
      serverConfigAtom: () => config,
      shellStateAtom: () => shellState,
      threadShellAtom: () => shell,
      connectionPhaseAtom: () => phase,
    } as unknown as Sources[0],
    {
      confirmedStateAtom: (_environment: EnvironmentId, threadId: ThreadId) => {
        subscribed.push(threadId);
        return confirmed;
      },
      // The retained read still shows another question: reading it would be the bug.
      stateAtom: () => retained,
    } as unknown as Sources[1],
  );
  const registry = AtomRegistry.make();
  const data = registry.get(atom({ environmentId, threadId: input.viewed ?? desk }));
  registry.dispose();
  return { data, subscribed };
}

type Data = ReturnType<typeof read>["data"];

const entry = (threadId: ThreadId): Data["questions"][number] => ({
  threadId,
  projectId: ProjectId.make("project"),
  requestId: RuntimeRequestId.make(`request-${threadId}`),
  createdAt: at,
  blocking: false,
  questions: [question(threadId)],
});

const data = (patch: Partial<Data> = {}): Data => ({
  questions: [],
  links: [],
  unknown: [],
  names: { [first]: "Router PM", [second]: "Setup PM" },
  ...patch,
});

describe("Desk PM questions on the phone", () => {
  it("reads the confirmed thread state on Desk", () => {
    const { data, subscribed } = read({});
    expect(subscribed).toEqual([first]);
    expect(data.questions.map((question) => question.threadId)).toEqual([first]);
  });

  it("reads nothing with the setting off or on another thread", () => {
    for (const input of [{ enabled: false }, { viewed: ThreadId.make("other") }]) {
      const { data, subscribed } = read(input);
      expect(subscribed).toEqual([]);
      expect([...data.questions, ...data.links, ...data.unknown]).toEqual([]);
    }
  });

  it("gives an approval a link and no content", () => {
    const { data } = read({ kind: "command" });
    expect(data.questions).toEqual([]);
    expect(data.links).toEqual([{ threadId: first, kind: "approval" }]);
  });

  it("treats a socket unconfirmed since the app came back as disconnected", () => {
    const live = data({
      questions: [entry(first)],
      links: [{ threadId: first, kind: "secret" }],
      unknown: [{ threadId: second, reason: "loading" }],
    });
    expect(currentDeskPmQuestions(live, false)).toBe(live);
    expect(currentDeskPmQuestions(live, true)).toEqual(
      data({
        unknown: [
          { threadId: first, reason: "disconnected" },
          { threadId: second, reason: "disconnected" },
        ],
      }),
    );
  });

  it("keeps the open card through an update and while its PM cannot be read", () => {
    const older = entry(first);
    const later = entry(second);
    const pinned = pinQuestion(later);
    expect(openDeskPmQuestion(data({ questions: [older, later] }), pinned).open).toBe(later);
    const failed = data({ questions: [older], unknown: [{ threadId: second, reason: "failed" }] });
    expect(openDeskPmQuestion(failed, pinned)).toEqual({ open: older, pinned });
    expect(openDeskPmQuestion(data({ questions: [older] }), pinned).pinned).toEqual(
      pinQuestion(older),
    );
    const loading = data({
      questions: [older],
      unknown: [{ threadId: second, reason: "loading" }],
    });
    expect(openDeskPmQuestion(loading, null).pinned).toBeNull();
  });

  it("holds every question and option in full, and offers no way to answer", () => {
    const waiting = data({ questions: [entry(first), entry(second)] });
    // The whole model: a press added anywhere, to an option above all, fails here.
    expect(deskPmCardModel(waiting, waiting.questions[0], false, "PM")).toEqual({
      notices: [],
      card: {
        name: "Router PM",
        blocking: false,
        subject: undefined,
        fold: { type: "toggle" },
        body: {
          go: { type: "open", threadId: first, name: "Router PM" },
          questions: [
            {
              id: "pm-a",
              header: "Color",
              text: "Which color?\npm-a",
              multiSelect: true,
              options: [
                { key: "0:Red", label: "Red", description: "Warm and loud", preview: "one\ntwo" },
                { key: "1:Green", label: "Green", description: "", preview: undefined },
              ],
            },
          ],
        },
      },
      previews: [
        {
          key: `${second}:request-${second}`,
          name: "Setup PM",
          text: "Which color?\npm-b",
          press: { type: "show", entry: waiting.questions[1] },
        },
      ],
    });
  });

  it("links secrets, approvals and unread PMs to their thread", () => {
    const waiting = data({
      links: [{ threadId: first, kind: "secret" }],
      unknown: [{ threadId: second, reason: "disconnected" }],
    });
    const model = deskPmCardModel(waiting, undefined, false, "PM");
    expect(model.card).toBeUndefined();
    expect(model.notices).toEqual([
      {
        key: `${first}:secret`,
        name: "Router PM",
        kind: "secret",
        read: true,
        press: { type: "open", threadId: first, name: "Router PM" },
      },
      {
        key: `${second}:disconnected`,
        name: "Setup PM",
        kind: "disconnected",
        read: false,
        press: { type: "open", threadId: second, name: "Setup PM" },
      },
    ]);
  });

  it("folds to the eyebrow, and draws nothing when nothing waits", () => {
    const waiting = data({ questions: [entry(first), entry(second)] });
    const folded = deskPmCardModel(waiting, waiting.questions[0], true, "PM");
    expect([folded.card?.body, folded.previews]).toEqual([null, []]);
    expect(deskPmCardModel(data(), undefined, false, "PM")).toEqual({
      notices: [],
      card: undefined,
      previews: [],
    });
  });
});
