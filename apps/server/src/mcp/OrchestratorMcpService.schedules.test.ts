import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  ManagedPolicy.layerTest(),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(Projects.ProjectService)({
    getById: (id) =>
      Effect.succeedSome({
        id,
        title: "Test project",
        workspaceRoot: "/projects/test",
        defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      } as never),
  }),
  Layer.mock(Providers.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({
    getThreadShell: () => Effect.succeed(null),
  }),
  Layer.mock(Launch.ThreadLaunchService)({
    launch: () => Effect.succeed({ threadId: ThreadId.make("thread:launched") } as never),
    isNonGitProject: () => Effect.succeed(false),
  }),
  Layer.mock(Git.GitVcsDriver)({
    resolvePrimaryRemoteName: () => Effect.succeed("origin"),
    resolveDefaultBranchName: () => Effect.succeed("main"),
    resolveCommit: () => Effect.succeed({ sha: "deadbeef" } as never),
  }),
  Layer.mock(Secrets.SecretRequests)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
);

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

const layer = Schedules.layer.pipe(Layer.provideMerge(dependencies));

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = {
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    };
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
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "MCP schedule_task sets, preserves, clears modelRoute and list_scheduled_tasks exposes last run route state",
  () =>
    Effect.gen(function* () {
      const schedules = yield* Schedules.ScheduledTaskService;
      const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
      const projectId = ProjectId.make("project");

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
    }).pipe(Effect.provide(layer)),
);
