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
  deskPmCardLayout,
  deskPmShown,
  deskPmStackLayout,
  deskPmStackRoom,
  openDeskPmQuestion,
  pressDeskPmCard,
  questionKey,
  showsDeskPmQuestions,
} from "./deskPmQuestions.logic.ts";

const environmentId = EnvironmentId.make("local");
const desk = ThreadId.make("desk");
const first = ThreadId.make("pm-a");
const second = ThreadId.make("pm-b");
const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const later = DateTime.makeUnsafe("2026-01-02T00:00:00Z");

type PmState =
  | "live"
  | "loading"
  | "disconnected"
  | "failed"
  | "textless"
  | "answered"
  | "replaced"
  | "approval"
  | "secret"
  | "archived";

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
const threadState = (id: ThreadId, kind: string, requestId = `request-${id}`, createdAt = at) => ({
  data: Option.some({
    runs: [],
    messages: [],
    runtimeRequests: [
      {
        id: RuntimeRequestId.make(requestId),
        nodeId: NodeId.make("node"),
        kind,
        status: "pending",
        responseCapability: { type: "live" },
        createdAt,
      },
    ],
    turnItems: [
      {
        type: "user_input_request",
        requestId: RuntimeRequestId.make(requestId),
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
    /** One PM, as its shell and confirmed thread read would be in that state. */
    pm(id: ThreadId, state: PmState) {
      const atoms = pms.get(id)!;
      registry.set(atoms.shell, state === "archived" ? null : shellOf(id, state !== "answered"));
      const live =
        state === "replaced"
          ? threadState(id, "user_input", `next-${id}`, later)
          : threadState(id, state === "approval" ? "command" : "user_input");
      const projection = Option.getOrThrow(live.data);
      const data =
        // The request is pending but the bounded snapshot left its text out.
        state === "textless"
          ? { ...projection, turnItems: [] }
          : state === "secret"
            ? {
                ...projection,
                runs: [{ id: "run", status: "running", requestedAt: at }],
                runtimeRequests: [],
                turnItems: [{ type: "secret_request", status: "waiting", runId: "run" }],
              }
            : projection;
      registry.set(
        atoms.confirmed,
        state === "loading"
          ? AsyncResult.initial()
          : AsyncResult.success({
              ...live,
              data: Option.some(data),
              ...(state === "disconnected" ? { status: "cached" } : {}),
              ...(state === "failed" ? { error: Option.some(new Error("failed")) } : {}),
            }),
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

  const [B, A] = [first, second];
  const unreadable = ["loading", "disconnected", "failed", "textless"] as const;

  /** Desk as the component holds it: the choice and fold carried from each read and press. */
  function card() {
    const app = phone({ pms: [first, second] });
    let held: Parameters<typeof pressDeskPmCard>[0] = { pinned: null, collapsed: false };
    // `keyboard` is what it covers: the card is off screen then, but Desk still reads.
    const see = (focused = true, keyboard = 0) => {
      const data = app.read(focused ? desk : null);
      const selection = openDeskPmQuestion(data, held.pinned, deskPmShown(focused, keyboard));
      held = { ...held, pinned: selection.pinned };
      const model = deskPmCardModel(data, selection.open, held.collapsed, "PM");
      return {
        open: selection.open?.threadId,
        request: selection.open?.requestId,
        folded: held.collapsed,
        previews: model.previews.map((preview) =>
          preview.press.type === "show" ? preview.press.entry.threadId : undefined,
        ),
        notices: model.notices.map((notice) => notice.kind),
      };
    };
    const show = (id: ThreadId) => {
      const data = app.read();
      const { open } = openDeskPmQuestion(data, held.pinned, true);
      const press = deskPmCardModel(data, open, false, "PM")
        .previews.map((preview) => preview.press)
        .find((press) => press.type === "show" && press.entry.threadId === id);
      if (press?.type !== "show") throw new Error("no Show press");
      held = pressDeskPmCard(held, press);
      return see();
    };
    const fold = () => {
      held = pressDeskPmCard(held, { type: "toggle" });
    };
    /** A's question chosen over B's older one. */
    const chosen = () => {
      see();
      show(A);
    };
    return { app, see, show, fold, chosen };
  }

  it("1: keeps the first question to load when an older one arrives", () => {
    const { app, see } = card();
    app.pm(B, "loading");
    expect(see().open).toBe(A);
    app.pm(B, "live");
    expect(see()).toMatchObject({ open: A, previews: [B] });
  });

  it.each(unreadable)("2: opens nothing while the chosen PM is %s, B readable", (state) => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(A, state);
    expect(see()).toMatchObject({
      open: undefined,
      previews: [B],
      notices: [state === "textless" ? "question" : state],
    });
    app.pm(A, "live");
    expect(see()).toMatchObject({ open: A, request: `request-${A}` });
  });

  it.each(unreadable)("3: opens nothing when B returns while the chosen PM is %s", (state) => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(B, "loading");
    app.pm(A, state);
    expect(see().open).toBeUndefined();
    app.pm(B, "live");
    expect(see()).toMatchObject({ open: undefined, previews: [B] });
    app.pm(A, "live");
    expect(see().open).toBe(A);
  });

  it.each([
    [A, B],
    [B, A],
  ])("4: reopens the choice after a full drop, %s returning first", (one, two) => {
    const { app, see, chosen } = card();
    chosen();
    app.connect(false);
    expect(see().open).toBeUndefined();
    app.pm(A, "loading");
    app.pm(B, "loading");
    app.connect(true);
    expect(see().open).toBeUndefined();
    app.pm(one, "live");
    expect(see().open).toBe(one === A ? A : undefined);
    app.pm(two, "live");
    expect(see().open).toBe(A);
  });

  it.each([
    [A, B],
    [B, A],
  ])("5: keeps the choice through Go and back, %s returning first", (one, two) => {
    const { app, see, chosen } = card();
    chosen();
    see(false);
    app.pm(A, "loading");
    app.pm(B, "loading");
    expect(see().open).toBeUndefined();
    app.pm(one, "live");
    expect(see().open).toBe(one === A ? A : undefined);
    app.pm(two, "live");
    expect(see().open).toBe(A);
  });

  it("5: opens the oldest when the choice was answered while Desk was covered", () => {
    const { app, see, chosen } = card();
    chosen();
    see(false);
    app.pm(A, "answered");
    expect(see().open).toBe(B);
  });

  it("6: opens B once the choice is closed", () => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(A, "answered");
    expect(see().open).toBe(B);
  });

  it("7: forgets a choice closed while nothing else can be read, then keeps B", () => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(B, "loading");
    app.pm(A, "answered");
    expect(see().open).toBeUndefined();
    app.pm(B, "live");
    expect(see().open).toBe(B);
    app.pm(A, "replaced");
    expect(see()).toMatchObject({ open: B, previews: [A] });
  });

  it("7: opens B while the closed choice's PM loads a new request", () => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(B, "loading");
    app.pm(A, "answered");
    expect(see().open).toBeUndefined();
    app.pm(A, "loading");
    expect(see().open).toBeUndefined();
    app.pm(B, "live");
    expect(see().open).toBe(B);
  });

  it("8: opens the oldest when the choice is replaced at once", () => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(A, "replaced");
    expect(see()).toMatchObject({ open: B, previews: [A] });
  });

  it("9: opens B once the chosen PM is archived", () => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(A, "archived");
    expect(see().open).toBe(B);
  });

  it("9: forgets an archived choice while B cannot be read", () => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(B, "loading");
    app.pm(A, "archived");
    expect(see().open).toBeUndefined();
    app.pm(B, "live");
    expect(see().open).toBe(B);
  });

  it.each(["approval", "secret"] as const)("10: does not hold a closed choice for a %s", (kind) => {
    const { app, see, chosen } = card();
    chosen();
    app.pm(A, kind);
    expect(see()).toMatchObject({ open: B, notices: [kind] });
  });

  it("11: switches on Show while the chosen PM is readable", () => {
    const { app, see, show, chosen } = card();
    chosen();
    expect(show(B)).toMatchObject({ open: B, folded: false });
    app.pm(A, "loading");
    app.pm(A, "live");
    expect(see().open).toBe(B);
  });

  it.each([false, true])("11: opens B unfolded on Show, card folded: %s", (folded) => {
    const { app, see, show, fold, chosen } = card();
    chosen();
    if (folded) fold();
    app.pm(A, "disconnected");
    expect(show(B)).toMatchObject({ open: B, folded: false });
    app.pm(A, "live");
    expect(see().open).toBe(B);
  });

  it("12: keeps the choice and the fold through an update and Go and back", () => {
    const { app, see, fold, chosen } = card();
    chosen();
    fold();
    app.pm(B, "replaced");
    expect(see()).toMatchObject({ open: A, folded: true });
    see(false);
    app.pm(A, "loading");
    see();
    app.pm(A, "live");
    expect(see()).toMatchObject({ open: A, folded: true });
  });

  it("13: chooses nothing while the keyboard hides the card", () => {
    const { app, see } = card();
    app.pm(A, "loading");
    app.pm(B, "loading");
    see(true, 302);
    // B's newer question is readable first, then A's older one.
    app.pm(B, "replaced");
    expect(see(true, 302).open).toBeUndefined();
    app.pm(A, "live");
    expect(see(true, 302).open).toBeUndefined();
    expect(see()).toMatchObject({ open: A, previews: [B] });
  });

  it("13: keeps the choice and the fold while the keyboard is up", () => {
    const { app, see, fold, chosen } = card();
    // A, though B's is the older one.
    chosen();
    fold();
    see(true, 302);
    app.pm(A, "loading");
    expect(see(true, 302).open).toBeUndefined();
    app.pm(A, "live");
    expect(see()).toMatchObject({ open: A, folded: true });
  });

  it("opens the oldest at first, and keeps previews oldest first", () => {
    const newest = { ...entry(second), requestId: RuntimeRequestId.make("newest") };
    const all = data({ questions: [entry(first), entry(second), newest] });
    const { open } = openDeskPmQuestion(all, null, true);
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

  /**
   * The stacked case on a tall phone: four rows of review chips (162 pt), and a composer with a
   * 140 pt draft, its toolbar and attachments (274 pt), 40 pt above the screen's edge.
   */
  const tall = { screen: 932, top: 106, bottom: 40 };
  const CHIPS = 162;
  const COMPOSER = 274;
  const GAP = 6;
  const shownCard = { notices: [], card: {} };

  it("bounds the composer's stack so 72 pt of conversation stays", () => {
    const stack = deskPmStackLayout(
      deskPmStackRoom(tall.screen, tall.top, 0, shownCard),
      tall.bottom,
    );
    expect(stack).toEqual({ maxHeight: 714, justifyContent: "flex-end" });
    expect(tall.screen - tall.top - tall.bottom - stack.maxHeight!).toBe(72);
    // The card alone gives up height: what is left of the stack is between its floor and cap.
    const card = deskPmCardLayout(tall.screen);
    const left = stack.maxHeight! - CHIPS - COMPOSER - 2 * GAP;
    expect(card).toEqual({ flex: undefined, flexShrink: 1, minHeight: 44, maxHeight: 326 });
    expect(left).toBe(266);
    expect(left).toBeGreaterThanOrEqual(card.minHeight);
    expect(left).toBeLessThan(card.maxHeight);
  });

  it("leaves the stack unbounded while the keyboard is up", () => {
    expect(deskPmShown(true, 302)).toBe(false);
    expect(
      deskPmStackLayout(deskPmStackRoom(tall.screen, tall.top, 302, shownCard), tall.bottom),
    ).toEqual({});
  });

  it("keeps the 35% cap with nothing stacked, and a 44 pt floor on a small phone", () => {
    const stack = deskPmStackLayout(
      deskPmStackRoom(tall.screen, tall.top, 0, shownCard),
      tall.bottom,
    );
    expect(stack.maxHeight! - COMPOSER - GAP).toBeGreaterThan(deskPmCardLayout(932).maxHeight);
    expect(deskPmCardLayout(667)).toMatchObject({ minHeight: 44, maxHeight: 233 });
  });

  it("gives no bound while the card has nothing to show", () => {
    const room = (of: Data, collapsed = false) =>
      deskPmStackRoom(
        tall.screen,
        tall.top,
        0,
        deskPmCardModel(of, of.questions[0], collapsed, "PM"),
      );
    expect(room(data())).toBeUndefined();
    expect(room(data({ links: [{ threadId: first, kind: "secret" }] }))).toBe(754);
    expect(room(data({ questions: [entry(first)] }), true)).toBe(754);
  });

  it("changes no layout on any other thread", () => {
    // Only Desk with the setting on mounts the card, and only the card reports room.
    expect(deskPmStackLayout(undefined, tall.bottom)).toEqual({});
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
