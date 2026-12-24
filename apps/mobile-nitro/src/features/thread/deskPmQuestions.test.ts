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
  deskPmCardMaxHeight,
  openDeskPmQuestion,
  questionKey,
  showsDeskPmQuestions,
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

/** The phone's wiring over made-up state that a test can change, saying which PM threads it read. */
function phone(input: {
  readonly pms: ReadonlyArray<ThreadId>;
  readonly enabled?: boolean;
  readonly kind?: string;
}) {
  const value = <A>(a: A) => Atom.make(a).pipe(Atom.keepAlive);
  const subscribed: Array<ThreadId> = [];
  const config = value({
    settings: { deskPmQuestionCardsEnabled: input.enabled ?? true },
    deskPmQuestionCards: { enabled: true, deskThreadId: desk, eligiblePmThreadIds: input.pms },
  } as unknown as ServerConfig);
  const shellState = value({ status: "live", error: Option.none(), snapshot: Option.some({}) });
  const connection = value("connected");
  const shellOf = (id: ThreadId, waiting: boolean) => ({
    id,
    projectId: ProjectId.make("project"),
    title: id === first ? "Router PM" : "Setup PM",
    archivedAt: null,
    deletedAt: null,
    source: { pendingRuntimeRequest: waiting ? {} : null },
  });
  const pms = new Map(
    input.pms.map((id) => [
      id,
      {
        shell: value<ReturnType<typeof shellOf> | null>(shellOf(id, true)),
        confirmed: value<AsyncResult.AsyncResult<unknown>>(
          AsyncResult.success(threadState(id, input.kind ?? "user_input")),
        ),
      },
    ]),
  );
  const retained = value(AsyncResult.success(threadState(second, "user_input")));
  const atom = createPhoneDeskPmQuestionsAtom(
    {
      serverConfigAtom: () => config,
      shellStateAtom: () => shellState,
      threadShellAtom: (ref: { threadId: ThreadId }) => pms.get(ref.threadId)!.shell,
      connectionPhaseAtom: () => connection,
    } as unknown as Sources[0],
    {
      confirmedStateAtom: (_environment: EnvironmentId, threadId: ThreadId) => {
        subscribed.push(threadId);
        return pms.get(threadId)!.confirmed;
      },
      // The retained read still shows another question: reading it would be the bug.
      stateAtom: () => retained,
    } as unknown as Sources[1],
  );
  const registry = AtomRegistry.make();
  return {
    subscribed,
    /** What Desk reads now. `null` is what a covered Desk passes. */
    read: (viewed: ThreadId | null = desk) =>
      registry.get(atom(viewed === null ? null : { environmentId, threadId: viewed })),
    connect(online: boolean) {
      registry.set(shellState, {
        status: online ? "live" : "cached",
        error: Option.none(),
        snapshot: Option.some({}),
      });
      registry.set(connection, online ? "connected" : "reconnecting");
    },
    /** One PM: caught up, resubscribed and not yet caught up, dropped, answered or archived. */
    pm(id: ThreadId, state: "live" | "loading" | "disconnected" | "answered" | "archived") {
      const atoms = pms.get(id)!;
      registry.set(atoms.shell, state === "archived" ? null : shellOf(id, state !== "answered"));
      const live = threadState(id, "user_input");
      registry.set(
        atoms.confirmed,
        state === "loading"
          ? AsyncResult.initial()
          : AsyncResult.success(
              state === "disconnected" ? { ...live, status: "cached" as const } : live,
            ),
      );
    },
  };
}

function read(input: { enabled?: boolean; viewed?: ThreadId; kind?: string }) {
  const app = phone({ ...input, pms: [first] });
  return { data: app.read(input.viewed ?? desk), subscribed: app.subscribed };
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

  /** Desk as the card holds it: the choice carried from each read to the next. */
  function card() {
    const app = phone({ pms: [first, second] });
    let pinned: Parameters<typeof openDeskPmQuestion>[1] = null;
    const show = (viewed?: ThreadId | null) => {
      const data = app.read(viewed);
      const selection = openDeskPmQuestion(data, pinned);
      pinned = selection.pinned;
      return {
        open: selection.open?.threadId,
        ...deskPmCardModel(data, selection.open, false, "PM"),
      };
    };
    /** The person presses Show on the later PM's preview. */
    const choose = () => {
      const press = show().previews[0]!.press;
      if (press.type !== "show") throw new Error("not a Show press");
      pinned = press.entry;
      return show();
    };
    return { app, show, choose };
  }
  const names = (rows: ReadonlyArray<{ readonly name: string }>) => rows.map((row) => row.name);

  it("keeps the chosen question through Go and back while another PM loads first", () => {
    const { app, show, choose } = card();
    expect(choose().open).toBe(second);
    expect(show(null).open).toBeUndefined();
    app.pm(second, "loading");
    const returned = show();
    expect(returned.open).toBeUndefined();
    expect(returned.notices).toMatchObject([{ name: "Setup PM", kind: "loading" }]);
    expect(names(returned.previews)).toEqual(["Router PM"]);
    app.pm(second, "live");
    expect(show().open).toBe(second);
  });

  it("keeps the chosen question through a full drop, whichever PM returns first", () => {
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      const { app, show, choose } = card();
      choose();
      app.connect(false);
      expect(show().open).toBeUndefined();
      app.pm(first, "loading");
      app.pm(second, "loading");
      app.connect(true);
      expect(show().open).toBeUndefined();
      app.pm(order[0]!, "live");
      expect(show().open).toBe(order[0] === second ? second : undefined);
      app.pm(order[1]!, "live");
      expect(show().open).toBe(second);
    }
  });

  it("opens no other question while the chosen PM is disconnected", () => {
    const { app, show, choose } = card();
    choose();
    app.pm(second, "disconnected");
    const dropped = show();
    expect(dropped.open).toBeUndefined();
    expect(dropped.notices).toMatchObject([{ name: "Setup PM", kind: "disconnected" }]);
    expect(names(dropped.previews)).toEqual(["Router PM"]);
    app.pm(second, "live");
    expect(show().open).toBe(second);
  });

  it("opens the oldest once the chosen question was answered while Desk was covered", () => {
    const { app, show, choose } = card();
    choose();
    show(null);
    app.pm(second, "answered");
    app.pm(first, "loading");
    expect(show().open).toBeUndefined();
    app.pm(first, "live");
    expect(show().open).toBe(first);
  });

  it("opens the oldest when the chosen PM is archived", () => {
    const { app, show, choose } = card();
    choose();
    app.pm(second, "archived");
    expect(show().open).toBe(first);
  });

  it("switches on Show while the chosen PM cannot be read", () => {
    const { app, show, choose } = card();
    choose();
    app.pm(second, "disconnected");
    expect(choose().open).toBe(first);
    app.pm(second, "live");
    expect(show().open).toBe(first);
  });

  it("opens the oldest at first, and keeps previews oldest first", () => {
    const newest = { ...entry(second), requestId: RuntimeRequestId.make("newest") };
    const all = data({ questions: [entry(first), entry(second), newest] });
    const { open } = openDeskPmQuestion(all, null);
    expect(open).toBe(all.questions[0]);
    expect(deskPmCardModel(all, open, false, "PM").previews.map((preview) => preview.key)).toEqual([
      questionKey(all.questions[1]!),
      questionKey(newest),
    ]);
  });

  it("mounts the card only on Desk with the setting on", () => {
    const config = (setting: boolean, enabled = true) =>
      ({
        settings: { deskPmQuestionCardsEnabled: setting },
        deskPmQuestionCards: { enabled, deskThreadId: desk, eligiblePmThreadIds: [first] },
      }) as unknown as ServerConfig;
    expect(showsDeskPmQuestions(config(true), desk)).toBe(true);
    expect(showsDeskPmQuestions(config(true), first)).toBe(false);
    expect(showsDeskPmQuestions(config(false), desk)).toBe(false);
    expect(showsDeskPmQuestions(config(true, false), desk)).toBe(false);
    expect(showsDeskPmQuestions({ settings: {} } as unknown as ServerConfig, desk)).toBe(false);
    expect(showsDeskPmQuestions(null, desk)).toBe(false);
  });

  it("caps the card by the space the keyboard and composer leave", () => {
    const small = { screen: 667, top: 64, bottom: 0 };
    // A long draft with an attachment leaves nothing: no card while the keyboard is up.
    expect(deskPmCardMaxHeight({ ...small, keyboard: 270 })).toBe(0);
    expect(deskPmCardMaxHeight({ ...small, keyboard: 0 })).toBe(217);
    const tall = { screen: 932, top: 106, bottom: 34 };
    expect(deskPmCardMaxHeight({ ...tall, keyboard: 302 })).toBe(104);
    expect(deskPmCardMaxHeight({ ...tall, keyboard: 0 })).toBe(326);
    // One control's height left, and one point less.
    expect(deskPmCardMaxHeight({ ...tall, screen: 872, keyboard: 302 })).toBe(44);
    expect(deskPmCardMaxHeight({ ...tall, screen: 871, keyboard: 302 })).toBe(0);
    // With no keyboard the card stays tall enough to scroll, however short the screen.
    expect(deskPmCardMaxHeight({ screen: 375, top: 44, bottom: 21, keyboard: 0 })).toBe(44);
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
    // With nothing open there is no fold to reopen, so Show stays reachable.
    expect(deskPmCardModel(waiting, undefined, true, "PM").previews).toHaveLength(2);
    expect(deskPmCardModel(data(), undefined, false, "PM")).toEqual({
      notices: [],
      card: undefined,
      previews: [],
    });
  });
});
