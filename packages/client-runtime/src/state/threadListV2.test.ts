import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
import { presentThreadShell } from "./models.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it.each([
    { name: "live", archivedAt: null, remote: false, expectedLeadRows: 1 },
    { name: "archived", archivedAt: NOW, remote: false, expectedLeadRows: 0 },
    { name: "in another environment", archivedAt: null, remote: true, expectedLeadRows: 0 },
  ])(
    "rolls member project activity up to a lead that is $name",
    ({ archivedAt, remote, expectedLeadRows }) => {
      const environmentId = active!.environmentId;
      const lead = {
        ...presentThreadShell(remote ? EnvironmentId.make("remote") : environmentId, v2ThreadShell),
        archivedAt,
      };
      const memberProjectId = ProjectId.make("member");
      const member = presentThreadShell(
        environmentId,
        {
          ...v2ThreadShell,
          id: ThreadId.make("member-thread"),
          projectId: memberProjectId,
        },
        "approval",
      );
      const project = { ...v2Project, environmentId, leadThreadId: lead.id };
      const { items } = buildThreadListV2Items({
        threads: [lead, member],
        projects: [{ ...project, id: memberProjectId }, project],
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      const leads = items.filter((item) => item.leadKind !== undefined);
      expect(leads).toHaveLength(expectedLeadRows);
      if (expectedLeadRows > 0) {
        expect(leads[0]).toMatchObject({ thread: lead, leadKind: "pm", pmInactive: false });
      }
      expect(items.filter(({ thread }) => thread === member)).toHaveLength(1);
    },
  );

  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "slim", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });
});
