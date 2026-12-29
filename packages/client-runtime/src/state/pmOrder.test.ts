import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { createPmMovePlanner } from "./pmOrder.ts";

function createPlanner() {
  const environmentId = EnvironmentId.make("env");
  const pms = ["x", "pm2", "pm1", "pm3"].map((id) => ({
    id: ThreadId.make(id),
    environmentId,
    pinnedAt: null,
    pinOrderKey: null,
  })) as EnvironmentThreadShell[];
  const projects = ["x", "pm2", "pm1", "pm3", "pm1"].map((id, index) => ({
    id: ProjectId.make(`project-${index}`),
    environmentId,
    leadThreadId: ThreadId.make(id),
  })) as EnvironmentProject[];
  return createPmMovePlanner({
    pms,
    threads: pms,
    projects,
    deskKeys: new Set(),
    inactivePmKeys: new Set(),
    preferences: { sidebarPmSortOrder: "manual", sidebarPmKeepInactiveAtBottom: false },
    writableEnvironmentIds: new Set([environmentId]),
  });
}

it("keeps the first occurrence of a shared lead in manual order", () => {
  const plan = createPlanner()("env:pm2", {
    section: "pms",
    targetId: "env:x",
    placement: "before",
  });
  expect(
    plan?.assignments.filter((assignment) => assignment.pin).map((assignment) => assignment.id),
  ).toEqual(["env:pm2"]);
});

it("reuses the plan while a drag stays on the same target", () => {
  const planner = createPlanner();
  const first = planner("env:pm1", {
    section: "pms",
    targetId: "env:x",
    placement: "before",
  });
  expect(first).not.toBeNull();
  const repeated = planner("env:pm1", {
    section: "pms",
    targetId: "env:x",
    placement: "before",
  });
  expect(repeated).toBe(first);
  const otherPlacement = planner("env:pm1", {
    section: "pms",
    targetId: "env:x",
    placement: "after",
  });
  expect(otherPlacement?.order).toEqual(["env:x", "env:pm1", "env:pm2", "env:pm3"]);
  const back = planner("env:pm1", {
    section: "pms",
    targetId: "env:x",
    placement: "before",
  });
  expect(back).toEqual(first);
  const otherPm = planner("env:pm3", {
    section: "pms",
    targetId: "env:x",
    placement: "before",
  });
  expect(otherPm?.order).toEqual(["env:pm3", "env:x", "env:pm2", "env:pm1"]);
  expect(otherPm).not.toBe(first);
});
