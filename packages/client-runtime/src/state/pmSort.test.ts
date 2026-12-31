import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { presentThreadShell } from "./models.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  buildThreadListLeadItems,
  buildThreadListRowItems,
  splitThreadListLeadThreads,
} from "./threadList.ts";
import {
  isInactivePm,
  PM_URGENCY,
  pmThreadUrgency,
  sortPmEntries,
  type PmUrgency,
} from "./pmSort.ts";

const time = "2026-11-30T18:00:00.000Z";
const pm = (title: string, urgency: PmUrgency, activity: number, pinOrderKey?: string) => ({
  desk: title === "Desk",
  urgency,
  activity,
  thread: {
    title,
    id: ThreadId.make(title),
    environmentId: EnvironmentId.make("local"),
    createdAt: time,
    pinnedAt: pinOrderKey === undefined ? null : time,
    pinOrderKey: pinOrderKey ?? null,
  },
});
const entries = [
  pm("PM 10", PM_URGENCY.working, 5, "b"),
  pm("PM 2", PM_URGENCY.failed, 2),
  pm("Desk", PM_URGENCY.idle, 0),
  pm("PM 5", PM_URGENCY.needsInput, 3),
  pm("PM 1", PM_URGENCY.waiting, 8, "c"),
  pm("PM 3", PM_URGENCY.working, 1, "a"),
  pm("PM 4", PM_URGENCY.idle, 9),
];
const names = (rows: ReturnType<typeof sortPmEntries>) => rows.map(({ thread }) => thread.title);

describe("PM sorting", () => {
  it.each([
    ["newest", ["PM 4", "PM 1", "PM 10", "PM 5", "PM 2", "PM 3"]],
    ["attention", ["PM 5", "PM 2", "PM 10", "PM 3", "PM 1", "PM 4"]],
    ["manual", ["PM 3", "PM 10", "PM 1", "PM 2", "PM 5", "PM 4"]],
    ["name", ["PM 1", "PM 2", "PM 3", "PM 4", "PM 5", "PM 10"]],
  ] as const)("sorts by %s and locks Desk first", (sidebarPmSortOrder, order) => {
    expect(
      names(
        sortPmEntries(entries, {
          sidebarPmSortOrder,
          sidebarPmKeepInactiveAtBottom: false,
        }),
      ),
    ).toEqual(["Desk", ...order]);
  });

  it("keeps idle PMs at the bottom in the selected order and uses pin order for activity ties", () => {
    const idle = pm("PM 6", PM_URGENCY.idle, 10, "aa");
    const tied = pm("PM 7", PM_URGENCY.working, 5, "ab");
    const unpinnedTie = pm("PM 8", PM_URGENCY.working, 2);
    expect(names(sortPmEntries([unpinnedTie, ...entries, idle, tied]))).toEqual([
      "Desk",
      "PM 1",
      "PM 7",
      "PM 10",
      "PM 5",
      "PM 2",
      "PM 8",
      "PM 3",
      "PM 6",
      "PM 4",
    ]);
  });
});

it("orders mobile PMs by their unsettled subthreads' activity", () => {
  const environmentId = EnvironmentId.make("local");
  const newerProjectId = ProjectId.make("newer-project");
  const older = presentThreadShell(environmentId, { ...v2ThreadShell, title: "Older PM" });
  const newer = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("newer"),
    projectId: newerProjectId,
    title: "Newer PM",
    latestUserMessageAt: DateTime.makeUnsafe("2026-11-30T18:00:00.000Z"),
  });
  const worker = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("worker"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-11-30T19:00:00.000Z"),
    lineage: {
      rootThreadId: older.id,
      parentThreadId: older.id,
      relationshipToParent: "subagent",
    },
  });
  const input = {
    projects: [
      { ...v2Project, environmentId, leadThreadId: older.id },
      { ...v2Project, id: newerProjectId, environmentId, leadThreadId: newer.id },
    ],
    threads: [older, newer],
    snoozed: new Set<typeof older>(),
    settled: new Set<typeof older>(),
    now: "2026-11-30T20:00:00.000Z",
  };
  const order = (member: typeof worker) =>
    buildThreadListLeadItems({ ...input, relatedThreads: [member] }).map(({ thread }) => thread.id);

  expect(order(worker)).toEqual([older.id, newer.id]);
  expect(order({ ...worker, settledOverride: "settled" })).toEqual([newer.id, older.id]);
});

describe("inactive PM fold", () => {
  const environmentId = EnvironmentId.make("local");
  const lead = presentThreadShell(environmentId, v2ThreadShell);
  const running = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    status: "running",
    latestRunId: RunId.make("running"),
  });
  const completed = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    status: "completed",
    latestRunId: RunId.make("completed"),
  });
  const unread = { ...completed, lastVisitedAt: "2026-06-19T23:00:00.000Z" };
  const child = {
    ...lead,
    id: ThreadId.make("child"),
    lineage: {
      rootThreadId: lead.id,
      parentThreadId: lead.id,
      relationshipToParent: "subagent" as const,
    },
  };

  it.each([
    { reason: "a running turn", pm: running, inactive: false },
    {
      reason: "a runtime failure without a failed run",
      pm: { ...lead, latestRun: null, runtime: { ...running.runtime!, status: "failed" as const } },
      inactive: false,
    },
    { reason: "a working child", member: { ...child, runtime: running.runtime }, inactive: false },
    {
      reason: "an unseen failed child run",
      member: {
        ...child,
        lastVisitedAt: null,
        latestRun: { ...completed.latestRun!, status: "failed" as const },
      },
      inactive: false,
    },
    {
      reason: "a waiting child",
      member: { ...child, runtime: running.runtime, blockedOnThreadWait: true },
      inactive: false,
    },
    {
      reason: "a child with pending input",
      member: { ...child, hasPendingUserInput: true },
      inactive: false,
    },
    { reason: "an unread final message", pm: unread, inactive: false },
    {
      reason: "an unsettled failed child",
      pm: { ...lead, unsettledSubagentOutcomes: { done: 0, failed: 1 } },
      inactive: false,
    },
    {
      reason: "an unseen failed run",
      pm: {
        ...completed,
        lastVisitedAt: null,
        latestRun: { ...completed.latestRun!, status: "failed" as const },
      },
      inactive: false,
    },
    {
      reason: "a read final message and idle child",
      pm: { ...completed, lastVisitedAt: completed.updatedAt },
      member: child,
      inactive: true,
    },
  ])("classifies $reason", ({ pm = lead, member, inactive }) => {
    const [row] = buildThreadListLeadItems({
      projects: [{ ...v2Project, environmentId, leadThreadId: pm.id }],
      threads: member === undefined ? [pm] : [pm, member],
      snoozed: new Set(),
      settled: new Set(),
      now: time,
    });
    expect(row?.pmInactive).toBe(inactive);
  });

  it("keeps Desk visible when idle", () => {
    expect(isInactivePm(lead, true, false)).toBe(false);
    expect(isInactivePm(lead, false, false)).toBe(true);
  });
  it("puts quiet completions in the fold and keeps user-action waits above it", () => {
    const quiet = { ...unread, source: { ...unread.source, latestRunQuiet: true } };
    expect(isInactivePm(quiet, false, false)).toBe(true);
    const action = {
      ...quiet,
      hasPendingUserInput: true,
      pendingBackgroundTasks: [
        { taskId: "action", kind: "command" as const, needsUserAction: true as const },
      ],
    };
    expect(isInactivePm(action, false, false)).toBe(false);
    expect(pmThreadUrgency(action)).toBe(PM_URGENCY.needsInput);
    const earlier = { ...quiet.source, attentionCompletionAt: "2026-06-19T23:30:00.000Z" };
    expect(isInactivePm({ ...quiet, source: earlier }, false, false)).toBe(false);
    expect(
      isInactivePm({ ...quiet, source: earlier }, false, false, "2026-06-19T23:30:00.000Z"),
    ).toBe(true);
  });
  it("puts the fold before ordinary threads and shows the newest activity", () => {
    const older = { ...lead, id: ThreadId.make("older"), updatedAt: "2026-11-30T17:00:00.000Z" };
    const newer = { ...lead, id: ThreadId.make("newer"), updatedAt: "2026-11-30T17:55:00.000Z" };
    const row = (thread: typeof lead) => ({
      thread,
      variant: "card" as const,
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
    });
    const split = splitThreadListLeadThreads({
      projects: [{ ...v2Project, environmentId, leadThreadId: unread.id }],
      threads: [unread],
      now: time,
    });
    expect(split.idlePmSortKeys.has(`${environmentId}:${unread.id}`)).toBe(true);
    expect(split.inactivePmKeys.has(`${environmentId}:${unread.id}`)).toBe(false);
    const list = (expanded?: boolean, selectedThreadKey?: string) =>
      buildThreadListRowItems({
        items: [
          { ...row(lead), leadKind: "desk" },
          {
            ...row(older),
            leadKind: "pm",
            pmInactive: true,
            pmActivity: Date.parse(older.updatedAt),
          },
          {
            ...row(newer),
            leadKind: "pm",
            pmInactive: true,
            pmActivity: Date.parse(newer.updatedAt),
          },
          row({ ...lead, id: ThreadId.make("ordinary") }),
        ],
        pendingTasks: [],
        selectedThreadKey: selectedThreadKey ?? null,
        showPinnedSections: true,
        ...(expanded === undefined ? {} : { inactivePmExpanded: expanded }),
        snoozeLabelNow: time,
      });
    expect(list(false).map(({ key }) => key)).toEqual([
      `list-thread:local:${lead.id}`,
      "list-inactive-pms",
      "list-thread:local:ordinary",
    ]);
    expect(list(false, `local:${older.id}`).map(({ key }) => key)).toContain(
      "list-thread:local:older",
    );
    expect(list(true)[1]).toMatchObject({ timeLabel: "" });
    expect(list(false)[1]).toMatchObject({ count: 2, timeLabel: "5m", expanded: false });
    expect(list().map(({ key }) => key)).toEqual([
      `list-thread:local:${lead.id}`,
      "list-thread:local:older",
      "list-thread:local:newer",
      "list-thread:local:ordinary",
    ]);
    expect(list(true).map(({ key }) => key)).toEqual([
      `list-thread:local:${lead.id}`,
      "list-inactive-pms",
      "list-thread:local:older",
      "list-thread:local:newer",
      "list-thread:local:ordinary",
    ]);
  });
});
