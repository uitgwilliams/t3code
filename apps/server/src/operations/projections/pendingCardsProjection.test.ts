import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { blockersProjection } from "./blockersProjection.ts";
import { kanbanProjection } from "./kanbanProjection.ts";
import { pendingCardsProjection } from "./pendingCardsProjection.ts";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("pm");
const projectId = ProjectId.make("project");
const runId = RunId.make("live");
const createdAt = "2026-12-19T00:00:00Z";
const now = Date.parse(createdAt);
const thread = {
  threadId,
  projectId,
  archivedAt: null,
  deletedAt: null,
  runs: [{ runId, status: "waiting" as const, createdAt }],
};
const request = {
  threadId,
  requestId: "callback",
  runId,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "live" },
  createdAt,
};
const base = { environmentId, threads: [thread], requests: [request], turnItems: [], now };
const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });

const setup = Effect.fn("pendingCards.test.setup")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE g3_desk_card_relays (
    environment_id TEXT, handoff_key TEXT, project_id TEXT, item_id TEXT, pm_thread_id TEXT,
    consumer_thread_id TEXT, card_kind TEXT, origin_id TEXT, origin_revision INT,
    callback_request_id TEXT, native_item_id TEXT, answer_delivery_mode TEXT,
    desk_thread_id TEXT, desk_generation INT, state TEXT, expires_at TEXT,
    expires_at_ms INT, updated_at TEXT
  )`;
  return (
    state: string,
    callback: string | null = "callback",
    expires = now + 1,
    kind = "user_input",
  ) =>
    sql`INSERT INTO g3_desk_card_relays VALUES ('env', 'handoff', 'project', 'native',
      'pm', NULL, ${kind}, 'origin', 1, ${callback}, NULL, NULL, 'desk', 1, ${state},
      '2027-01-01T00:00:00Z', ${expires}, ${createdAt})`;
});

function boardWithDecisions(decisions: Effect.Success<ReturnType<typeof pendingCardsProjection>>) {
  return kanbanProjection({
    threads: [
      {
        ...thread,
        environmentId,
        owningProjectId: projectId,
        title: "Worker",
        updatedAt: createdAt,
        provider: ProviderDriverKind.make("codex"),
      },
    ],
    board: null,
    linkedPrs: [],
    cutoff: now,
    decisions: new Map([[environmentId, decisions]]),
  });
}

it.effect.each([
  ["reserved", 1, 0, "pm"],
  ["attached_to_desk", 1, 0, "desk"],
  ["needs_resurface", 1, 0, "pm"],
  ["option_a_active", 1, 0, "pm"],
  ["answer_committed", 0, 0, null],
  ["dispatched", 0, 0, null],
  ["uncertain", 0, 1, null],
  ["delivery_failed", 0, 1, null],
  ["rollback_draining", 0, 1, null],
  ["acknowledged", 1, 0, "pm"],
  ["declined", 1, 0, "pm"],
  ["expired", 1, 0, "pm"],
  ["cancelled", 1, 0, "pm"],
  ["orphaned", 1, 0, "pm"],
  ["cancelled_for_option_a", 1, 0, "pm"],
] as const)(
  "reconciles distinct identifiers in relay state %s",
  ([state, pending, issues, destination]) =>
    Effect.gen(function* () {
      const insert = yield* setup();
      yield* insert(
        state,
        "callback",
        ["answer_committed", "dispatched"].includes(state) ? now : now + 1,
      );
      const result = yield* pendingCardsProjection(base);
      expect(result.openDecisionCount).toBe(pending);
      expect(result.deliveryIssueCount).toBe(issues);
      expect(result.pending[0]?.destination.threadId ?? null).toBe(destination);
      if (state === "answer_committed" || state === "dispatched") {
        expect(result.pending).toEqual([]);
        expect(boardWithDecisions(result).page("blocked").totalCount).toBe(0);
      }
    }).pipe(Effect.provide(sqlite)),
);

it.effect("F6 expiry restores the origin and an absent binding never matches origin_id", () =>
  Effect.gen(function* () {
    const insert = yield* setup();
    yield* insert("attached_to_desk", "callback", now);
    expect((yield* pendingCardsProjection(base)).pending[0]?.destination.threadId).toBe("pm");
    yield* insert("attached_to_desk", null);
    const result = yield* pendingCardsProjection({
      ...base,
      requests: [{ ...request, requestId: "origin" }],
    });
    expect(result.relayCoverageComplete).toBe(false);
    expect(result.pending.map((card) => card.requestId).sort()).toEqual(["handoff", "origin"]);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("F7 separates delivery, relay questions and message decisions and redacts secrets", () =>
  Effect.gen(function* () {
    const insert = yield* setup();
    yield* insert("uncertain");
    yield* insert("attached_to_desk", null, now + 1, "relayed_question");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO g3_desk_card_relays VALUES ('env', 'secret-handoff', 'project',
      'not-the-native-item', 'another-pm', 'pm', 'secret_request', 'secret-origin', 1,
      'secret-binding', 'secret', NULL, 'desk', 1, 'attached_to_desk', NULL, NULL, ${createdAt})`;
    const extra = Object.fromEntries(
      ["label", "reason", "url", "placeholder", "fields", "path", "answer", "delivery"].map(
        (key) => [key, "SENTINEL"],
      ),
    );
    const secret = {
      ...extra,
      threadId,
      requestId: "secret",
      runId,
      createdAt,
      kind: "secret_request",
      status: "waiting",
      secretStatus: "pending",
    };
    const result = yield* pendingCardsProjection({
      ...base,
      requests: [
        request,
        { ...request, requestId: "message", responseCapability: { type: "message" } },
      ],
      turnItems: [secret, { ...secret, requestId: "finished", runId: RunId.make("completed") }],
    });
    expect(result.openDecisionCount).toBe(3);
    expect(result.deliveryIssueCount).toBe(1);
    expect(result.deliveryIssues).toMatchObject([{ requestId: "callback" }]);
    expect(result.pending.map(({ requestId, blocking }) => [requestId, blocking])).toEqual(
      expect.arrayContaining([
        ["handoff", true],
        ["message", false],
        ["secret", true],
      ]),
    );
    expect(boardWithDecisions(result).page("blocked").items).toMatchObject([
      { blockerCode: "decision_delivery_issue" },
    ]);
    expect(blockersProjection(boardWithDecisions(result))).toMatchObject([
      { reasonCode: "decision_delivery_issue" },
    ]);
    expect(result.pending.find((card) => card.kind === "secret_request")).toEqual({
      kind: "secret_request",
      requestId: "secret",
      environmentId,
      threadId,
      projectId,
      runId,
      createdAt,
      status: "waiting",
      blocking: true,
      destination: { kind: "thread", environmentId, threadId },
    });
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
    expect(result.pending.find((card) => card.requestId === "message")?.blocking).toBe(false);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("returns unknown counts when the relay SELECT fails", () =>
  Effect.gen(function* () {
    const result = yield* pendingCardsProjection(base);
    expect(result).toMatchObject({
      relayCoverageComplete: false,
      openDecisionCount: null,
      deliveryIssueCount: null,
    });
  }).pipe(Effect.provide(sqlite)),
);

it.effect("F3 retires unresumable evidence everywhere after a successor completes", () =>
  Effect.gen(function* () {
    yield* setup();
    for (const successor of [false, true]) {
      const runs = successor
        ? [
            ...thread.runs,
            {
              runId: RunId.make("successor"),
              status: "completed" as const,
              createdAt: "2026-12-19T00:00:01Z",
            },
          ]
        : thread.runs;
      const result = yield* pendingCardsProjection({
        ...base,
        threads: [{ ...thread, runs }],
        requests: [{ ...request, responseCapability: { type: "not_resumable" } }],
      });
      const board = kanbanProjection({
        threads: [
          {
            ...thread,
            environmentId,
            runs,
            owningProjectId: projectId,
            title: "Worker",
            updatedAt: createdAt,
            provider: ProviderDriverKind.make("codex"),
          },
        ],
        board: null,
        linkedPrs: [],
        cutoff: now,
        decisions: new Map([[environmentId, result]]),
      });
      expect(result.openDecisionCount).toBe(0);
      const reasons = successor ? [] : ["unresumable_pending_request"];
      expect(
        board
          .page("blocked")
          .items.map((card) => (card.column === "blocked" ? card.blockerCode : undefined)),
      ).toEqual(reasons);
      expect(blockersProjection(board).map((row) => row.reasonCode)).toEqual(reasons);
    }
  }).pipe(Effect.provide(sqlite)),
);

it.effect("uses the newest exact approval binding without crossing kinds or environments", () =>
  Effect.gen(function* () {
    const insert = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* insert("attached_to_desk", "callback", now + 1, "approval");
    yield* insert("dispatched", "callback", now, "approval");
    yield* sql`UPDATE g3_desk_card_relays SET handoff_key = 'new', origin_revision = 2 WHERE state = 'dispatched'`;
    yield* sql`INSERT INTO g3_desk_card_relays SELECT 'other', handoff_key, project_id, item_id,
      pm_thread_id, consumer_thread_id, 'user_input', origin_id, 3, callback_request_id, native_item_id,
      answer_delivery_mode, desk_thread_id, desk_generation, state, expires_at, expires_at_ms, updated_at
      FROM g3_desk_card_relays WHERE state = 'dispatched'`;
    const approved = yield* pendingCardsProjection({
      ...base,
      requests: [{ ...request, kind: "command" }],
    });
    expect(approved.openDecisionCount).toBe(0);
    const question = yield* pendingCardsProjection(base);
    expect(question.pending).toMatchObject([
      { requestId: "callback", destination: { threadId: "pm" } },
    ]);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("uses the ISO expiry only when milliseconds are absent", () =>
  Effect.gen(function* () {
    const insert = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* insert("attached_to_desk");
    yield* sql`UPDATE g3_desk_card_relays SET expires_at_ms = NULL, expires_at = ${createdAt}`;
    const result = yield* pendingCardsProjection(base);
    expect(result.pending).toMatchObject([
      { requestId: "callback", destination: { threadId: "pm" } },
    ]);
    expect(result.nextExpiryAtMs).toBeNull();
  }).pipe(Effect.provide(sqlite)),
);

it.effect("F-4 compares successor order against the request run", () =>
  Effect.gen(function* () {
    yield* setup();
    const beforeRequest = "2026-12-18T23:59:58Z";
    const afterRequest = "2026-12-19T00:00:01Z";
    for (const [originTime, otherTime, expected] of [
      ["2026-12-18T23:59:50Z", beforeRequest, undefined],
      [beforeRequest, "2026-12-18T23:59:50Z", "unresumable_pending_request"],
      [null, afterRequest, undefined],
      [null, beforeRequest, "unresumable_pending_request"],
    ] as const) {
      const runs = [
        ...(originTime === null ? [] : [{ runId, status: "interrupted", createdAt: originTime }]),
        {
          runId: RunId.make("other"),
          status: "completed",
          createdAt: otherTime,
          updatedAt: afterRequest,
        },
      ];
      const result = yield* pendingCardsProjection({
        ...base,
        threads: [{ ...thread, runs }],
        requests: [{ ...request, responseCapability: { type: "not_resumable" } }],
      });
      expect(result.blockersByThread.get(threadId)).toBe(expected);
    }
  }).pipe(Effect.provide(sqlite)),
);

it.effect("F-6 excludes null-bound secret relays from standalone cards", () =>
  Effect.gen(function* () {
    const insert = yield* setup();
    yield* insert("attached_to_desk", null, now + 1, "secret_request");
    const result = yield* pendingCardsProjection({
      ...base,
      requests: [],
      turnItems: [
        {
          threadId,
          requestId: "native",
          runId,
          createdAt,
          kind: "secret_request",
          status: "waiting",
          secretStatus: "pending",
        },
      ],
    });
    expect(result.pending).toMatchObject([
      { requestId: "native", kind: "secret_request", destination: { threadId: "pm" } },
    ]);
  }).pipe(Effect.provide(sqlite)),
);
