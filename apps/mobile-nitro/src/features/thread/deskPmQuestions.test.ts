import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages.ts";

import {
  createDeskPmThreadAtom,
  createPhoneDeskPmQuestionsAtom,
  currentDeskPmQuestions,
  deskPmOpenParams,
  deskPmRow,
  deskPmScreenData,
  deskPmScreenModel,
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
  const deskThread = createDeskPmThreadAtom(() => config)(environmentId);
  return {
    subscribed,
    /** How often a row on a thread that asks only for Desk's id has been woken. */
    watchDeskThread() {
      let woken = 0;
      registry.subscribe(deskThread, () => woken++);
      registry.get(deskThread);
      return () => woken;
    },
    deskThread: () => registry.get(deskThread),
    /** The next server config, changed by `patch`. */
    configure(patch: {
      readonly setting?: boolean;
      readonly desk?: ThreadId;
      readonly unrelated?: string;
    }) {
      const current = registry.get(config);
      registry.set(config, {
        ...current,
        availableEditors: [patch.unrelated ?? "vscode"],
        settings: { deskPmQuestionCardsEnabled: patch.setting ?? true },
        deskPmQuestionCards: {
          ...current.deskPmQuestionCards!,
          deskThreadId: patch.desk ?? desk,
        },
      } as unknown as ServerConfig);
    },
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

  it("names Desk's thread only while the setting is on", () => {
    const app = phone({ pms: [first] });
    expect(app.deskThread()).toBe(desk);
    app.configure({ setting: false });
    expect(app.deskThread()).toBeUndefined();
    expect(phone({ pms: [first], enabled: false }).deskThread()).toBeUndefined();
  });

  it("does not wake another thread for an unrelated config change", () => {
    const app = phone({ pms: [first] });
    const woken = app.watchDeskThread();
    app.configure({ unrelated: "devin" });
    app.configure({ unrelated: "zed" });
    expect(woken()).toBe(0);
    app.configure({ setting: false });
    expect(woken()).toBe(1);
  });

  const link = (threadId: ThreadId): Data["links"][number] => ({ threadId, kind: "secret" });

  it("counts each waiting PM once in the Desk row", () => {
    expect(deskPmRow(data({ questions: [entry(first)] }), m)).toEqual({
      title: "1 PM needs you",
      names: "Router PM",
    });
    const both = data({
      questions: [entry(second), entry(first)],
      links: [link(first)],
      unknown: [{ threadId: ThreadId.make("pm-c"), reason: "loading" }],
    });
    expect(deskPmRow(both, m)).toEqual({ title: "2 PMs need you", names: "Setup PM, Router PM" });
    expect(deskPmRow(data({ links: [link(first)] }), m)?.title).toBe("1 PM needs you");
  });

  it.each(["loading", "disconnected", "failed"] as const)(
    "claims no answer is needed while a PM is only %s",
    (reason) => {
      expect(deskPmRow(data({ unknown: [{ threadId: first, reason }] }), m)).toEqual({
        title: "PM questions not loaded",
        names: "Router PM",
      });
    },
  );

  it("draws no row when nothing waits", () => {
    expect(deskPmRow(data(), m)).toBeUndefined();
  });

  it("shows every question and notice, oldest first, with all options", () => {
    const app = phone({ pms: [first, second] });
    // The first PM's question is replaced by a newer one, so the second's is now the older.
    app.pm(first, "replaced");
    const model = deskPmScreenModel(app.read(), "PM");
    expect(model.cards.map((card) => card.name)).toEqual(["Setup PM", "Router PM"]);
    expect(model.notices).toEqual([]);
    expect(model.empty).toBe(false);
    // The whole card: a press added anywhere, to an option above all, fails here.
    expect(model.cards[1]).toEqual({
      key: `${first}:next-${first}`,
      name: "Router PM",
      blocking: true,
      subject: undefined,
      go: { threadId: first, name: "Router PM" },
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
    });
  });

  it("shows secrets, approvals and unread PMs as links beside the questions", () => {
    const model = deskPmScreenModel(
      data({
        questions: [entry(first), entry(second)],
        links: [link(first)],
        unknown: [{ threadId: second, reason: "disconnected" }],
      }),
      "PM",
    );
    expect(model.cards).toHaveLength(2);
    expect(model.notices).toEqual([
      {
        key: `${first}:secret`,
        name: "Router PM",
        kind: "secret",
        read: true,
        go: { threadId: first, name: "Router PM" },
      },
      {
        key: `${second}:disconnected`,
        name: "Setup PM",
        kind: "disconnected",
        read: false,
        go: { threadId: second, name: "Setup PM" },
      },
    ]);
  });

  it("opens the asking PM in the same environment", () => {
    const model = deskPmScreenModel(data({ links: [link(second)] }), "PM");
    expect(deskPmOpenParams(environmentId, model.notices[0]!.go)).toEqual({
      environmentId,
      threadId: second,
      title: "Setup PM",
      subtitle: "",
    });
  });

  it("says when there are no open questions", () => {
    const app = phone({ pms: [first] });
    app.pm(first, "answered");
    expect(deskPmScreenModel(app.read(), "PM")).toEqual({ notices: [], cards: [], empty: true });
  });

  it.each([{ setting: false }, { desk: ThreadId.make("new-desk") }])(
    "reads no PM once %o changes under the open screen",
    (patch) => {
      const app = phone({ pms: [first] });
      const opened = app.deskThread()!;
      expect(app.read(opened).questions).toHaveLength(1);
      app.configure(patch);
      expect(app.deskThread()).not.toBe(opened);
      const after = app.read(opened);
      expect([...after.questions, ...after.links, ...after.unknown]).toEqual([]);
    },
  );

  /** What the screen draws from one read to the next. */
  function screen() {
    const app = phone({ pms: [first, second] });
    const see = ({ focused = true, unconfirmed = false } = {}) =>
      deskPmScreenData(app.read(focused ? desk : null), unconfirmed, focused);
    const listed = () => see()!.questions.map((question) => question.threadId);
    return { app, see, listed };
  }

  it("yields no PM content while covered", () => {
    const { see } = screen();
    expect(see()!.questions).toHaveLength(2);
    expect(see({ focused: false })).toBeUndefined();
  });

  it("drops a question closed while covered, though another PM is still loading", () => {
    const { app, see } = screen();
    see();
    see({ focused: false });
    app.pm(first, "answered");
    app.pm(second, "loading");
    const shown = see()!;
    expect(shown.questions).toEqual([]);
    expect(shown.links).toEqual([]);
    expect(shown.unknown).toEqual([{ threadId: second, reason: "loading" }]);
  });

  it("draws no question text over a connection unconfirmed on return", () => {
    const { see } = screen();
    see();
    see({ focused: false });
    const shown = see({ unconfirmed: true })!;
    expect(shown.questions).toEqual([]);
    expect(shown.unknown.map((pm) => pm.reason)).toEqual(["disconnected", "disconnected"]);
  });

  it("says loading, not that nothing is open, until a returned screen's PMs are read", () => {
    const { app, see } = screen();
    see();
    see({ focused: false });
    app.pm(first, "loading");
    app.pm(second, "loading");
    const model = deskPmScreenModel(see()!, "PM");
    expect(model.empty).toBe(false);
    expect(model.notices.map((notice) => notice.kind)).toEqual(["loading", "loading"]);
    expect(model.cards).toEqual([]);
  });

  it("shows a still open question again after a return", () => {
    const { see, listed } = screen();
    see();
    see({ focused: false });
    expect(listed()).toEqual([first, second]);
  });

  it.each(["answered", "loading", "disconnected", "failed"] as const)(
    "follows a PM that turns %s while someone reads",
    (state) => {
      const { app, see, listed } = screen();
      see();
      app.pm(first, state);
      expect(listed()).toEqual([second]);
    },
  );
});
