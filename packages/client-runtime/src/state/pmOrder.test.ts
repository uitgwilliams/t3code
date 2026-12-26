import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { createPmMovePlanner } from "./pmOrder.ts";

it("keeps the first occurrence of a shared lead in manual order", () => {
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
  const plan = createPmMovePlanner({
    pms,
    threads: pms,
    projects,
    deskKeys: new Set(),
    inactivePmKeys: new Set(),
    preferences: { sidebarPmSortOrder: "manual", sidebarPmKeepInactiveAtBottom: false },
    writableEnvironmentIds: new Set([environmentId]),
  })("env:pm2", { section: "pms", targetId: "env:x", placement: "before" });
  expect(
    plan?.assignments.filter((assignment) => assignment.pin).map((assignment) => assignment.id),
  ).toEqual(["env:pm2"]);
});
