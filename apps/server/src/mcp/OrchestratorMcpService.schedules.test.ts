import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);

it.effect(
  "MCP schedule_task sets, preserves, clears modelRoute and list_scheduled_tasks exposes last run route state",
  () =>
    Effect.gen(function* () {
      const schedules = yield* Schedules.ScheduledTaskService;
      const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
      const projectId = ProjectId.make("project");
      yield* McpToolkitSupport.seedProject(projectId, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5",
      });

      const created = yield* mcp.scheduleTask(client, {
        projectId,
        prompt: "Check alerts",
        schedule: { type: "interval", everyMs: 60_000 },
        modelRoute: { role: "worker", class: "cheap" },
      });
      expect(created.modelRoute).toEqual({ role: "worker", class: "cheap" });

      // Omitted modelRoute on update preserves the stored route.
      const renamed = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: created.scheduledTaskId,
        title: "Check alerts v2",
      });
      expect(renamed.modelRoute).toEqual({ role: "worker", class: "cheap" });

      // Running with unset command records fallback state and exposes it via list_scheduled_tasks.
      yield* schedules.runNow({ id: created.scheduledTaskId });
      const listedAfterRun = yield* mcp.listScheduledTasks(client, {
        scheduledTaskId: created.scheduledTaskId,
      });
      expect(listedAfterRun.tasks[0]?.modelRoute).toEqual({ role: "worker", class: "cheap" });
      expect(listedAfterRun.tasks[0]?.resolvedModelSelection).toBeNull();
      expect(listedAfterRun.tasks[0]?.modelRouteFallback).toBe(true);
      expect(listedAfterRun.tasks[0]?.modelRouteError).toBe("resolver not configured");

      // Passing modelRoute: null clears the route.
      const cleared = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: created.scheduledTaskId,
        modelRoute: null,
      });
      expect(cleared.modelRoute).toBeUndefined();
    }).pipe(Effect.provide(layerCore)),
);
