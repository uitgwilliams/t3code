import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsData } from "@t3tools/contracts/settings";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { planProjectCommand } from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { continueRestartedRun } from "../orchestration-v2/RestartContinuation.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const FIXTURE_PATH = NodeURL.fileURLToPath(
  new URL("./fixtures/fakeModelRouteResolver.mjs", import.meta.url),
);

const decodeUpsert = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const projectId = ProjectId.make("mcp:setup-fixture");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const storedSelection = { instanceId: claudeInstanceId, model: "claude-opus-5-5" };

function providerSnapshot(
  instanceId: ProviderInstanceId,
  driver: string,
  enabled = true,
): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId,
    enabled,
    installed: true,
    version: "1.0.0",
    status: enabled ? "ready" : "disabled",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

const defaultProviders: ReadonlyArray<ServerProvider> = [
  providerSnapshot(codexInstanceId, "codex", true),
  providerSnapshot(claudeInstanceId, "claudeAgent", true),
];

const strictRoute = { role: "report", strict: true };
const reportTaskId = ScheduledTaskId.make("scheduled-task:setup-report-fixture");
const reportHolderId = ThreadId.make("mcp:setup-schedules-fixture");
const exactSelection = {
  instanceId: codexInstanceId,
  model: "gpt-6.1-terra",
  options: [{ id: "reasoningEffort", value: "medium" }],
};
const providersWithExactModel: ReadonlyArray<ServerProvider> = [
  {
    ...providerSnapshot(codexInstanceId, "codex"),
    models: [
      {
        slug: exactSelection.model,
        name: "GPT 6.1 Terra",
        aliases: ["terra"],
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              type: "select",
              id: "reasoningEffort",
              label: "Reasoning effort",
              options: [{ id: "medium", label: "Medium" }],
            },
          ],
        },
      },
    ],
  },
  providerSnapshot(claudeInstanceId, "claudeAgent"),
];

function makeBaseTaskInput(overrides: Record<string, unknown> = {}) {
  return decodeUpsert({
    title: "Routed task",
    prompt: "Run daily check",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId,
    workspaceStrategy: { type: "root" },
    modelSelection: storedSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });
}

function makeHarness(options: {
  readonly settings?: DeepPartial<ServerSettingsData>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly spawner?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly isNonGitProject?: () => Effect.Effect<boolean>;
  readonly scheduler?: Layer.Layer<Scheduler.Scheduler>;
  readonly sql?: SqlClient.SqlClient;
}) {
  const launches: Array<
    Parameters<ThreadLaunchService.ThreadLaunchService["Service"]["launch"]>[0]
  > = [];
  const sends: Array<
    Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
  > = [];
  const dbLayer =
    options.sql === undefined
      ? SqlitePersistence.layerMemory
      : Layer.succeed(SqlClient.SqlClient, options.sql);
  const layer = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        options.scheduler ?? Scheduler.layer,
        ManagedPolicy.layerTest(),
        ServerSettings.layerTest(options.settings),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(options.providers ?? defaultProviders),
        }),
        options.spawner ?? NodeServices.layer,
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) => {
            launches.push(input);
            return Effect.succeed({ threadId: ThreadId.make("thread:launched") } as never);
          },
          isNonGitProject: options.isNonGitProject ?? (() => Effect.succeed(false)),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed({
              id: threadId,
              projectId,
              archivedAt: null,
              deletedAt: null,
            } as never),
          getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
          getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
          sendToThread: (input) => {
            sends.push(input);
            return Effect.succeed({} as never);
          },
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      ),
    ),
    Layer.provideMerge(dbLayer),
  );
  return { layer, launches, sends };
}

it.live("resolves array and object options via the external command and ignores extra keys", () =>
  Effect.gen(function* () {
    const arrayHarness = makeHarness({
      settings: {
        scheduledTaskModelRouteCommand: [
          process.execPath,
          FIXTURE_PATH,
          "--mode",
          "ok-array",
          "--provider",
          "codex",
          "--model",
          "gpt-6-astra",
        ],
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput({ modelRoute: { role: "worker", class: "hard" } }),
      );
      expect(task.modelRoute).toEqual({ role: "worker", class: "hard" });

      const ran = yield* service.runNow({ id: task.id });
      const expectedResolved = {
        instanceId: codexInstanceId,
        model: "gpt-6-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      expect(arrayHarness.launches).toHaveLength(1);
      expect(arrayHarness.launches[0]?.modelSelection).toEqual(storedSelection);
      expect(arrayHarness.launches[0]?.initialMessage?.modelSelection).toEqual(expectedResolved);
      expect(arrayHarness.launches[0]?.initialMessage?.preserveThreadModelSelection).toBe(true);
      expect(ran.task.resolvedModelSelection).toEqual(expectedResolved);
      expect(ran.task.modelRouteFallback).toBe(false);
      expect(ran.task.modelRouteError).toBeNull();

      const listed = (yield* service.list()).tasks[0];
      expect(listed?.modelRoute).toEqual({ role: "worker", class: "hard" });
      expect(listed?.resolvedModelSelection).toEqual(expectedResolved);
      expect(listed?.modelRouteFallback).toBe(false);
      expect(listed?.modelRouteError).toBeNull();
    }).pipe(Effect.provide(arrayHarness.layer));

    const objectHarness = makeHarness({
      settings: {
        scheduledTaskModelRouteCommand: [
          process.execPath,
          FIXTURE_PATH,
          "--mode",
          "ok-object",
          "--provider",
          "codex",
          "--model",
          "gpt-5.6-sol",
        ],
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput({ modelRoute: { role: "pm" } }),
      );
      const ran = yield* service.runNow({ id: task.id });
      const expectedResolved = {
        instanceId: codexInstanceId,
        model: "gpt-5.6-sol",
        options: [
          { id: "effort", value: "max" },
          { id: "thinking", value: true },
        ],
      };
      expect(objectHarness.launches[0]?.modelSelection).toEqual(storedSelection);
      expect(objectHarness.launches[0]?.initialMessage?.modelSelection).toEqual(expectedResolved);
      expect(objectHarness.launches[0]?.initialMessage?.preserveThreadModelSelection).toBe(true);
      expect(ran.task.resolvedModelSelection).toEqual(expectedResolved);
      expect(ran.task.modelRouteFallback).toBe(false);
      expect(ran.task.modelRouteError).toBeNull();
    }).pipe(Effect.provide(objectHarness.layer));
  }),
);

it.live("passes exact argv flags with and without --class and no shell", () =>
  Effect.gen(function* () {
    const capturedArgvs: Array<ReadonlyArray<string>> = [];
    const capturingSpawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          capturedArgvs.push([
            command.command,
            ...command.args.map((arg) => (typeof arg === "string" ? arg : String(arg))),
          ]);
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.die("unused"),
            stdin: null as never,
            stdout: Stream.fromIterable([
              new TextEncoder().encode(
                JSON.stringify({
                  target: { providerInstanceId: "codex", model: "gpt-6-astra" },
                }),
              ),
            ]),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => null as never,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );
    const harness = makeHarness({
      settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router", "pick"] },
      spawner: capturingSpawner,
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const withClass = yield* service.upsert(
        yield* makeBaseTaskInput({ modelRoute: { role: "worker", class: "cheap" } }),
      );
      yield* service.runNow({ id: withClass.task.id });

      const withoutClass = yield* service.upsert(
        yield* makeBaseTaskInput({ modelRoute: { role: "pm" } }),
      );
      yield* service.runNow({ id: withoutClass.task.id });

      const boundThreadId = ThreadId.make("thread:argv-bound");
      const boundTask = yield* service.upsert(
        yield* makeBaseTaskInput({
          threadId: boundThreadId,
          threadMode: "continue",
          modelRoute: { role: "orchestrator" },
        }),
      );
      yield* service.runNow({ id: boundTask.task.id });

      const strictUnboundTask = yield* service.upsert(
        yield* makeBaseTaskInput({
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );
      yield* service.runNow({ id: strictUnboundTask.task.id });

      const strictBoundTask = yield* service.upsert(
        yield* makeBaseTaskInput({
          threadId: boundThreadId,
          threadMode: "continue",
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );
      yield* service.runNow({ id: strictBoundTask.task.id });

      expect(capturedArgvs).toHaveLength(5);
      const first = capturedArgvs[0]!;
      expect(first.slice(0, 4)).toEqual([
        "/usr/local/bin/router",
        "pick",
        "--scheduled-task",
        withClass.task.id,
      ]);
      expect(first[4]).toBe("--run");
      expect(first[5]).toContain(withClass.task.id);
      expect(first.slice(6)).toEqual(["--role", "worker", "--class", "cheap", "--json"]);

      const second = capturedArgvs[1]!;
      expect(second.slice(0, 4)).toEqual([
        "/usr/local/bin/router",
        "pick",
        "--scheduled-task",
        withoutClass.task.id,
      ]);
      expect(second[4]).toBe("--run");
      expect(second.slice(6)).toEqual(["--role", "pm", "--json"]);

      const third = capturedArgvs[2]!;
      expect(third.slice(0, 4)).toEqual([
        "/usr/local/bin/router",
        "pick",
        "--scheduled-task",
        boundTask.task.id,
      ]);
      expect(third[4]).toBe("--run");
      expect(third.slice(6)).toEqual(["--role", "orchestrator", "--json"]);

      const fourth = capturedArgvs[3]!;
      expect(fourth.slice(0, 4)).toEqual([
        "/usr/local/bin/router",
        "pick",
        "--scheduled-task",
        strictUnboundTask.task.id,
      ]);
      expect(fourth[4]).toBe("--run");
      expect(fourth.slice(6)).toEqual(["--role", "orchestrator", "--project", projectId, "--json"]);

      const fifth = capturedArgvs[4]!;
      expect(fifth.slice(0, 4)).toEqual([
        "/usr/local/bin/router",
        "pick",
        "--scheduled-task",
        strictBoundTask.task.id,
      ]);
      expect(fifth[4]).toBe("--run");
      expect(fifth.slice(6)).toEqual([
        "--role",
        "orchestrator",
        "--project",
        projectId,
        "--thread",
        boundThreadId,
        "--json",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.live.each([
  {
    name: "unset command",
    settings: {},
    providers: defaultProviders,
    errorContains: "resolver not configured",
  },
  {
    name: "non-zero exit without leaking stderr",
    settings: {
      scheduledTaskModelRouteCommand: [
        process.execPath,
        FIXTURE_PATH,
        "--mode",
        "nonzero",
        "--stderr-len",
        "700",
      ],
    },
    providers: defaultProviders,
    errorContains: "resolver exited with code 2",
  },
  {
    name: "bad JSON",
    settings: {
      scheduledTaskModelRouteCommand: [process.execPath, FIXTURE_PATH, "--mode", "bad-json"],
    },
    providers: defaultProviders,
    errorContains: "invalid JSON",
  },
  {
    name: "missing target",
    settings: {
      scheduledTaskModelRouteCommand: [process.execPath, FIXTURE_PATH, "--mode", "missing-target"],
    },
    providers: defaultProviders,
    errorContains: "missing target",
  },
  {
    name: "unknown provider instance",
    settings: {
      scheduledTaskModelRouteCommand: [
        process.execPath,
        FIXTURE_PATH,
        "--mode",
        "ok-no-options",
        "--provider",
        "missing-provider",
        "--model",
        "gpt-6-astra",
      ],
    },
    providers: defaultProviders,
    errorContains: "is unknown",
  },
  {
    name: "globally disabled provider instance",
    settings: {
      scheduledTaskModelRouteCommand: [
        process.execPath,
        FIXTURE_PATH,
        "--mode",
        "ok-no-options",
        "--provider",
        "codex",
        "--model",
        "gpt-6-astra",
      ],
    },
    providers: [
      providerSnapshot(codexInstanceId, "codex", false),
      providerSnapshot(claudeInstanceId, "claudeAgent", true),
    ],
    errorContains: "is disabled",
  },
  {
    name: "project-disabled provider instance",
    settings: {
      scheduledTaskModelRouteCommand: [
        process.execPath,
        FIXTURE_PATH,
        "--mode",
        "ok-no-options",
        "--provider",
        "codex",
        "--model",
        "gpt-6-astra",
      ],
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [codexInstanceId]: { enabled: false } } },
      },
    },
    providers: defaultProviders,
    errorContains: "is disabled",
  },
])(
  "falls back cleanly on $name for both new_thread and bound tasks",
  ({ settings, providers, errorContains }) =>
    Effect.gen(function* () {
      const harness = makeHarness({ settings, providers });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const newThreadTask = yield* service.upsert(
          yield* makeBaseTaskInput({ modelRoute: { role: "worker" } }),
        );
        const boundThreadId = ThreadId.make("thread:bound");
        const boundTask = yield* service.upsert(
          yield* makeBaseTaskInput({
            threadId: boundThreadId,
            threadMode: "continue",
            modelRoute: { role: "worker" },
          }),
        );

        const ranNew = yield* service.runNow({ id: newThreadTask.task.id });
        expect(harness.launches).toHaveLength(1);
        expect(harness.launches[0]?.modelSelection).toEqual(storedSelection);
        expect(ranNew.task.resolvedModelSelection).toBeNull();
        expect(ranNew.task.modelRouteFallback).toBe(true);
        expect(ranNew.task.modelRouteError).toContain(errorContains);
        expect((ranNew.task.modelRouteError ?? "").length).toBeLessThanOrEqual(500);

        const ranBound = yield* service.runNow({ id: boundTask.task.id });
        expect(harness.sends).toHaveLength(1);
        expect(harness.sends[0]?.modelSelection).toBeUndefined();
        expect(ranBound.task.resolvedModelSelection).toBeNull();
        expect(ranBound.task.modelRouteFallback).toBe(true);
        expect(ranBound.task.modelRouteError).toContain(errorContains);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.live.each([
  { name: "missing resolver", args: null, reason: "resolver_unconfigured" },
  {
    name: "nonzero exit",
    args: ["--mode", "nonzero", "--stderr-text", "PRIVATE_CANARY"],
    reason: "resolver_failed",
  },
  {
    name: "nonzero exit with a valid success envelope on stdout",
    args: ["--mode", "router", "--fail-after-output"],
    reason: "resolver_failed",
  },
  {
    name: "bad JSON",
    args: ["--mode", "bad-json", "--stdout-text", "PRIVATE_CANARY"],
    reason: "resolver_invalid_output",
  },
  { name: "missing target", args: ["--mode", "missing-target"], reason: "resolver_invalid_output" },
  {
    name: "wrong fire",
    args: ["--mode", "router", "--response-run", "PRIVATE_CANARY"],
    reason: "target_unverifiable",
  },
  {
    name: "unadvertised model alias",
    args: ["--mode", "router", "--model", "terra"],
    reason: "target_unverifiable",
  },
  {
    name: "unadvertised option",
    args: ["--mode", "router", "--effort", "low"],
    reason: "target_unverifiable",
  },
  {
    name: "ineligible provider instance",
    args: ["--mode", "router", "--provider", "unconfigured"],
    reason: "target_unverifiable",
  },
  {
    name: "target disabled for the report project",
    args: ["--mode", "router"],
    projectSettingsOverrides: {
      [projectId]: { providerInstances: { [codexInstanceId]: { enabled: false } } },
    },
    reason: "target_unverifiable",
  },
])(
  "holds strict report occurrences on $name without a launch or enqueue",
  ({ args, reason, projectSettingsOverrides }) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        ...(args === null
          ? {}
          : {
              settings: {
                scheduledTaskModelRouteCommand: [process.execPath, FIXTURE_PATH, ...args],
                ...(projectSettingsOverrides === undefined ? {} : { projectSettingsOverrides }),
              },
            }),
        providers: providersWithExactModel.map((provider) =>
          provider.instanceId === claudeInstanceId ? { ...provider, enabled: false } : provider,
        ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        for (const threadId of [undefined, reportHolderId]) {
          const { task } = yield* service.upsert(
            yield* makeBaseTaskInput({
              id: threadId === undefined ? "scheduled-task:fixture-unbound-report" : reportTaskId,
              modelRoute: strictRoute,
              threadId,
            }),
          );
          const ran = yield* service.runNow({ id: task.id });
          expect(ran.task).toMatchObject({
            lastRunStatus: "failed",
            lastRunError: reason,
            modelRoute: strictRoute,
            modelRouteError: reason,
            resolvedModelSelection: null,
            modelRouteFallback: false,
            threadId: threadId ?? null,
            modelSelection: storedSelection,
            runCount: 1,
          });
          const { runs } = yield* service.listRuns({ id: task.id });
          expect(runs).toHaveLength(1);
          expect(runs[0]).toMatchObject({
            error: reason,
            modelRouteError: reason,
            modelRouteFallback: false,
            resolvedModelSelection: null,
            threadId: null,
            trigger: "manual",
          });
        }
        expect(harness.sends).toHaveLength(0);
        expect(harness.launches).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([false, true])("handles a resolver timeout with strict routing %s", (strict) =>
  Effect.gen(function* () {
    const spawned = yield* Deferred.make<void>();
    const hangingSpawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Deferred.succeed(spawned, undefined).pipe(
          Effect.as(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(42),
              exitCode: Effect.never,
              exitStatus: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.fromEffect(Effect.never),
              stderr: Stream.fromEffect(Effect.never),
              all: Stream.fromEffect(Effect.never),
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      ),
    );
    const harness = makeHarness({
      settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
      spawner: hangingSpawner,
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput(
          strict
            ? { id: reportTaskId, threadId: reportHolderId, modelRoute: strictRoute }
            : { modelRoute: { role: "worker" } },
        ),
      );
      const fiber = yield* Effect.forkChild(service.runNow({ id: task.id }));
      yield* Deferred.await(spawned);
      yield* TestClock.adjust("20 seconds");
      const ran = yield* Fiber.join(fiber);

      expect(harness.launches).toHaveLength(strict ? 0 : 1);
      if (!strict) expect(harness.launches[0]?.modelSelection).toEqual(storedSelection);
      expect(ran.task.resolvedModelSelection).toBeNull();
      expect(ran.task.modelRouteFallback).toBe(!strict);
      expect(ran.task.modelRouteError).toBe(
        strict ? "resolver_timeout" : "resolver timed out after 20s",
      );
      if (strict) {
        expect(harness.sends).toHaveLength(0);
        const { runs } = yield* service.listRuns({ id: reportTaskId });
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
          status: "failed",
          modelRouteError: "resolver_timeout",
          threadId: null,
        });
      }
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { name: "interval hard stop", type: "interval", restart: true, delay: 1_000, retry: true },
  {
    name: "interval with multiple elapsed slots",
    type: "interval",
    restart: false,
    delay: 180_000,
    retry: true,
  },
  { name: "interval graceful stop", type: "interval", restart: false, delay: 1_000, retry: true },
  { name: "once hard stop", type: "once", restart: true, delay: 1_000, retry: true },
  { name: "fixed time inside grace", type: "fixed_time", restart: true, delay: 1_000, retry: true },
  {
    name: "fixed time outside grace",
    type: "fixed_time",
    restart: false,
    delay: 660_000,
    retry: false,
  },
  {
    name: "interval with a rejected receipt",
    type: "interval",
    restart: true,
    delay: 1_000,
    retry: false,
    blocked: "receipt",
  },
  {
    name: "interval after pause and resume",
    type: "interval",
    restart: false,
    delay: 1_000,
    retry: false,
    blocked: "edit",
  },
  {
    name: "interval with a different thread receipt",
    type: "interval",
    restart: true,
    delay: 1_000,
    retry: false,
    blocked: "mismatch",
  },
  {
    name: "interval with an unreadable receipt",
    type: "interval",
    restart: true,
    delay: 1_000,
    retry: false,
    blocked: "unreadable",
  },
  {
    name: "interval with an interrupted retry",
    type: "interval",
    restart: false,
    delay: 1_000,
    retry: false,
    blocked: "retry-interrupted",
  },
  {
    name: "interval after an edit was reverted",
    type: "interval",
    restart: true,
    delay: 1_000,
    retry: false,
    blocked: "restored settings",
  },
] as const)(
  "recovers the original timer fire after $name",
  ({ type, restart, delay, retry, ...variant }) =>
    Effect.gen(function* () {
      const dueAt = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const dueMillis = DateTime.toEpochMillis(dueAt);
      const fireKey = `${reportTaskId}:${dueMillis}:scheduled`;
      const commandId = CommandId.make(`scheduled-task:${fireKey}`);
      const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
      const resolverStarted = yield* Deferred.make<void>();
      const interruptFirst = yield* Deferred.make<void>();
      const firstRunEnded = yield* Deferred.make<void>();
      const retryStarted = yield* Deferred.make<void>();
      const interruptRetry = yield* Deferred.make<void>();
      const retryRunEnded = yield* Deferred.make<void>();
      const blocked = "blocked" in variant ? variant.blocked : null;
      const tick = yield* Ref.make(Effect.void);
      const runTaskSpanTracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "ScheduledTaskService.runTask") {
              Deferred.doneUnsafe(firstRunEnded, Effect.void);
            }
          };
          return span;
        },
      });
      const resolverFires: string[] = [];
      const sends: Array<
        Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
      > = [];
      const sql = yield* SqlClient.SqlClient;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* TestClock.setTime(dueMillis - 60_000);
      const dependencies = Layer.mergeAll(
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
        ServerSettings.layerTest({ scheduledTaskModelRouteCommand: ["fixture-report-resolver"] }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providersWithExactModel),
        }),
        Layer.mock(Scheduler.Scheduler)({
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                  ),
                ),
        }),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand")
                throw new Error("Expected a plain resolver command");
              const run = command.args[command.args.indexOf("--run") + 1];
              if (typeof run !== "string") throw new Error("Expected a literal timer fire key");
              resolverFires.push(run);
              expect(command.args).toEqual([
                "--scheduled-task",
                reportTaskId,
                "--run",
                fireKey,
                "--role",
                "report",
                "--project",
                projectId,
                "--thread",
                reportHolderId,
                "--json",
              ]);
              if (resolverFires.length === 1) {
                yield* Deferred.succeed(resolverStarted, undefined);
                if (!restart) {
                  yield* Deferred.await(interruptFirst);
                  return yield* Effect.interrupt;
                }
                return yield* Effect.never;
              }
              if (blocked === "retry-interrupted") {
                yield* Deferred.succeed(retryStarted, undefined);
                yield* Deferred.await(interruptRetry);
                return yield* Effect.interrupt;
              }
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(42),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.die("unused"),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.die("unused"),
                stdin: null as never,
                stdout: Stream.succeed(
                  new TextEncoder().encode(
                    JSON.stringify({
                      scheduled_task: reportTaskId,
                      run,
                      role: "report",
                      class: null,
                      target: {
                        providerInstanceId: exactSelection.instanceId,
                        model: exactSelection.model,
                        options: exactSelection.options,
                      },
                    }),
                  ),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => null as never,
                getOutputFd: () => Stream.empty,
              });
            }),
          ),
        ),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/fixture/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({ projectId, archivedAt: null, deletedAt: null } as never),
          getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
          getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
          sendToThread: (input) =>
            Effect.sync(() => {
              sends.push(input);
              return {} as never;
            }),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      const layer = ScheduledTaskService.layer.pipe(Layer.provide(dependencies));
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = yield* makeBaseTaskInput({
          id: reportTaskId,
          threadId: reportHolderId,
          modelRoute: strictRoute,
          schedule:
            type === "interval"
              ? { type, everyMs: 60_000 }
              : type === "once"
                ? { type, runAt: DateTime.formatIso(DateTime.toUtc(dueAt)) }
                : { type, timeOfDay: "9:00" },
        });
        yield* service.upsert(input);
        yield* TestClock.setTime(dueMillis);
        const first = yield* Effect.forkChild(
          (yield* Ref.get(tick)).pipe(Effect.withTracer(runTaskSpanTracer)),
        );
        yield* Deferred.await(resolverStarted);
        const [interrupted] = yield* sql<{ last_run_model_route_json: string }>`
        SELECT last_run_model_route_json FROM scheduled_tasks WHERE task_id = ${reportTaskId}
      `;
        expect(JSON.parse(interrupted!.last_run_model_route_json)).toMatchObject({
          ...strictRoute,
          _strictTimer: { version: 1, state: "initial" },
        });
        expect((yield* service.list()).tasks[0]?.modelRoute).toEqual(strictRoute);
        expect((yield* receipts.getByCommandId(commandId))._tag).toBe("None");
        if (!restart) {
          yield* Deferred.succeed(interruptFirst, undefined);
          yield* Deferred.await(firstRunEnded);
          yield* Fiber.interrupt(first);
        }
        if (blocked === "receipt" || blocked === "mismatch" || blocked === "unreadable") {
          yield* receipts.insertIfAbsent({
            commandId,
            threadId:
              blocked === "mismatch" ? ThreadId.make("thread:mismatched-fixture") : reportHolderId,
            commandType: "message.dispatch",
            status: blocked === "receipt" ? "rejected" : "accepted",
            error: "PRIVATE_CANARY",
            acceptedAt: yield* DateTime.now,
            resultSequence: 0,
          });
          if (blocked === "unreadable") {
            yield* sql`UPDATE orchestration_command_receipts SET accepted_at = 'invalid' WHERE command_id = ${commandId}`;
          }
        }
        if (blocked === "edit") {
          yield* service.setEnabled({ id: reportTaskId, enabled: false });
          yield* service.setEnabled({ id: reportTaskId, enabled: true });
        }
        if (blocked === "restored settings") {
          yield* service.upsert({ ...input, title: "Edited synthetic report" });
          yield* service.upsert(input);
        }
        yield* TestClock.setTime(dueMillis + delay);
        if (blocked === "retry-interrupted") {
          const retrySpanTracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (...args) => {
                end(...args);
                if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                  Deferred.doneUnsafe(retryRunEnded, Effect.void);
                }
              };
              return span;
            },
          });
          const retried = yield* Effect.forkChild(
            (yield* Ref.get(tick)).pipe(Effect.withTracer(retrySpanTracer)),
          );
          yield* Deferred.await(retryStarted);
          yield* Deferred.succeed(interruptRetry, undefined);
          yield* Deferred.await(retryRunEnded);
          yield* Fiber.interrupt(retried);
        }
        const check = Effect.gen(function* () {
          const recovered = yield* ScheduledTaskService.ScheduledTaskService;
          yield* yield* Ref.get(tick);
          yield* recovered.findSettled(reportTaskId);
          expect(resolverFires).toEqual(
            retry || blocked === "retry-interrupted" ? [fireKey, fireKey] : [fireKey],
          );
          expect(sends).toEqual(
            retry
              ? [
                  expect.objectContaining({
                    projectId,
                    threadId: reportHolderId,
                    commandId,
                    messageId,
                    scheduledTaskId: reportTaskId,
                    modelSelection: exactSelection,
                    preserveThreadModelSelection: true,
                  }),
                ]
              : [],
          );
          const { runs } = yield* recovered.listRuns({ id: reportTaskId });
          expect(runs).toHaveLength(1);
          expect(runs[0]).toMatchObject({
            fireKey,
            trigger: "scheduled",
            status: retry ? "succeeded" : "failed",
            modelRoute: strictRoute,
            modelRouteFallback: false,
            resolvedModelSelection: retry ? exactSelection : null,
          });
          if (blocked === "receipt" || blocked === "mismatch" || blocked === "unreadable") {
            expect(runs[0]?.error).toBe("The original scheduled dispatch could not be verified.");
          }
          if (blocked === "retry-interrupted") {
            expect(runs[0]?.error).toBe("The retry of this scheduled occurrence was interrupted.");
          }
          const [stored] = (yield* recovered.list()).tasks;
          expect(stored?.runCount).toBe(1);
          const next =
            type === "interval"
              ? dueMillis + (blocked === "edit" ? 0 : Math.floor(delay / 60_000) * 60_000) + 60_000
              : type === "fixed_time"
                ? DateTime.toEpochMillis(DateTime.add(dueAt, { days: 1 }))
                : null;
          expect(stored?.nextRunAt).toBe(
            next === null ? null : DateTime.formatIso(DateTime.makeUnsafe(next)),
          );
        });
        if (restart) {
          // The new service sees the committed timer marker before the original fiber runs a finalizer.
          yield* check.pipe(Effect.provide(Layer.fresh(layer)));
          yield* Fiber.interrupt(first);
        } else {
          yield* check;
        }
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.live(
  "skips resolver when modelRoute is absent, preserves on omitted edit, and clears on null",
  () =>
    Effect.gen(function* () {
      let spawnCount = 0;
      const countingSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          spawnCount += 1;
          return Effect.die("resolver should not run when modelRoute is absent");
        }),
      );
      const harness = makeHarness({
        settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
        spawner: countingSpawner,
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(yield* makeBaseTaskInput());
        expect(task.modelRoute).toBeUndefined();

        const ran = yield* service.runNow({ id: task.id });
        expect(spawnCount).toBe(0);
        expect(harness.launches[0]?.modelSelection).toEqual(storedSelection);
        expect(ran.task.resolvedModelSelection).toBeUndefined();
        expect(ran.task.modelRouteFallback).toBeUndefined();
        expect(ran.task.modelRouteError).toBeUndefined();

        // Set route, edit title without mentioning modelRoute (preserved), then clear with null.
        const withRoute = yield* service.upsert(
          yield* makeBaseTaskInput({ id: task.id, modelRoute: { role: "worker" } }),
        );
        expect(withRoute.task.modelRoute).toEqual({ role: "worker" });

        const editedWithoutRoute = yield* service.upsert(
          yield* makeBaseTaskInput({ id: task.id, title: "Renamed" }),
        );
        expect(editedWithoutRoute.task.modelRoute).toEqual({ role: "worker" });

        const cleared = yield* service.upsert(
          yield* makeBaseTaskInput({ id: task.id, modelRoute: null }),
        );
        expect(cleared.task.modelRoute).toBeUndefined();

        const ranAfterClear = yield* service.runNow({ id: task.id });
        expect(spawnCount).toBe(0);
        expect(ranAfterClear.task.resolvedModelSelection).toBeUndefined();
        expect(ranAfterClear.task.modelRouteFallback).toBeUndefined();
        expect(ranAfterClear.task.modelRouteError).toBeUndefined();
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.live.each([
  "delivered",
  "lost",
  "interrupted",
  "recovered after restart",
  "accepted timer after restart",
  "legacy webhook after restart",
  "duplicate webhook",
  "refused webhook replay",
  "pending webhook replay before enqueue",
  "pending webhook replay after pause",
  "holder moves during resolution",
] as const)("admits a strict report only for the original project and fire (%s)", (reply) =>
  Effect.gen(function* () {
    const acceptedBeforeReplay = reply === "pending webhook replay after pause";
    const pendingReplay = acceptedBeforeReplay || reply === "pending webhook replay before enqueue";
    const refused = reply === "refused webhook replay";
    const legacyWebhook = reply === "legacy webhook after restart";
    const webhook = pendingReplay || refused || reply === "duplicate webhook" || legacyWebhook;
    const moved = reply === "holder moves during resolution";
    const acceptedTimer = reply === "accepted timer after restart";
    const destination = ProjectId.make("project:fixture-report-moved");
    const pendingWebhookWorker = yield* Deferred.make<Effect.Effect<void>>();
    const recoveredCompletion = DateTime.add(yield* DateTime.now, { minutes: 1 });
    let verifyRecoveredTimer = false;
    const timerPoll = yield* Ref.make(Effect.void);
    const spawned = yield* Deferred.make<void>();
    const resumeResolver = yield* Deferred.make<void>();
    const stalledResolver = Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return ChildProcessSpawner.make((command) =>
          spawner.spawn(command).pipe(
            Effect.tap(() => Deferred.succeed(spawned, undefined)),
            Effect.tap(() => Deferred.await(resumeResolver)),
          ),
        );
      }),
    ).pipe(Layer.provide(NodeServices.layer));
    const makeStubAdapter = (instanceId: ProviderInstanceId, driver: string) =>
      ({
        instanceId,
        driver: ProviderDriverKind.make(driver),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("Tests here do not start provider turns"),
      }) as ProviderAdapter.ProviderAdapter["Service"];

    const layerDatabase = SqlitePersistence.layerMemory;
    const settingsLayer = ServerSettings.layerTest({
      scheduledTaskModelRouteCommand: [
        process.execPath,
        FIXTURE_PATH,
        "--mode",
        "router",
        ...(reply === "delivered" ? ["--diagnostics"] : []),
        ...(refused ? ["--refuse-report"] : []),
        "--provider",
        "codex",
        "--model",
        exactSelection.model,
      ],
      projectSettingsOverrides: {
        [destination]: { providerInstances: { [codexInstanceId]: { enabled: false } } },
      },
    });
    const layerThreads = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EventStore.layer.pipe(Layer.provide(layerDatabase)),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "scheduled-model-route" },
            ProviderAdapterRegistry.layerFromAdapters([
              makeStubAdapter(claudeInstanceId, "claudeAgent"),
              makeStubAdapter(codexInstanceId, "codex"),
            ]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
      Layer.provideMerge(settingsLayer),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );
    const accepted = yield* Deferred.make<void>();
    let originalTimer: { last_run_model_route_json: string; next_run_at: string } | undefined;
    const boundSends: Array<
      Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
    > = [];
    const layerSchedules = Layer.unwrap(
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        return ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.succeed(ThreadManagementService.ThreadManagementService, {
              ...threads,
              ...(verifyRecoveredTimer
                ? {
                    waitForThread: (input) =>
                      threads
                        .getProjectThreadRecords(
                          input,
                          ["runs"],
                          input.runId === undefined ? undefined : { runIds: [input.runId] },
                        )
                        .pipe(
                          Effect.map(({ runs: [run] }) => ({
                            threadId: input.threadId,
                            run:
                              run === undefined
                                ? null
                                : {
                                    ...run,
                                    status: "completed" as const,
                                    completedAt: recoveredCompletion,
                                  },
                            timedOut: false,
                          })),
                        ),
                  }
                : {}),
              sendToThread: (input) =>
                Effect.gen(function* () {
                  boundSends.push(input);
                  if (acceptedTimer) {
                    [originalTimer] = yield* sql<NonNullable<typeof originalTimer>>`
                      SELECT last_run_model_route_json, next_run_at FROM scheduled_tasks
                      WHERE task_id = ${reportTaskId}
                    `.pipe(Effect.orDie);
                  }
                  const sent = yield* threads.sendToThread(input);
                  yield* Deferred.succeed(accepted, undefined);
                  if (reply === "lost")
                    return yield* Effect.die("response lost after dispatch committed");
                  if (reply === "interrupted") return yield* Effect.never;
                  return sent;
                }),
            }),
          ),
        );
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          moved ? stalledResolver : NodeServices.layer,
          pendingReplay || acceptedTimer
            ? Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    const run = work.pipe(Effect.provideContext(context), Effect.orDie);
                    if (name === "webhook-coalescing")
                      yield* Deferred.succeed(pendingWebhookWorker, run);
                    if (name === "scheduled-tasks") yield* Ref.set(timerPoll, run);
                  }),
              })
            : Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providersWithExactModel),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      let webhookFireKey: string | null = null;

      const threadId = reportHolderId;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-bound-thread"),
        threadId,
        projectId,
        title: "Bound thread",
        modelSelection: storedSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const { task } = yield* schedules.upsert(
        yield* makeBaseTaskInput({
          id: reportTaskId,
          prompt: "Read the synthetic report status.",
          threadId,
          threadMode: "continue",
          modelRoute: strictRoute,
          ...(webhook
            ? {
                schedule: {
                  type: "webhook",
                  dedupe: {
                    replayKey: "{{body}}",
                    ...(pendingReplay
                      ? { coalesceKey: "{{body}}", coalesceWindowSeconds: 10 }
                      : {}),
                  },
                },
              }
            : {}),
        }),
      );

      if (webhook) {
        const delivery = {
          hookId: task.id,
          token: task.webhook!.path.split("/").at(-1)!,
          method: "POST",
          path: task.webhook!.path,
          query: "",
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode("{}"),
          bodyText: "{}",
          relayDeliveryId: "strict-route-delivery",
        };
        const completion = yield* Effect.forkChild(
          schedules.subscribeList().pipe(
            Stream.filter(({ tasks }) =>
              tasks.some(({ id, runCount }) => id === task.id && runCount === 1),
            ),
            Stream.runHead,
          ),
        );
        const webhookDeliveryDone = yield* Deferred.make<void>();
        const webhookDeliveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.runWebhookDelivery") {
                Deferred.doneUnsafe(webhookDeliveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        const received = yield* refused
          ? schedules.triggerWebhook(delivery).pipe(Effect.withTracer(webhookDeliveryTracer))
          : schedules.triggerWebhook(delivery);
        expect(received).toMatchObject({ outcome: "accepted" });
        if (received._tag !== "accepted") throw new Error("Expected a fixture delivery");
        expect(received.deliveryId).toBe("delivery:relay:strict-route-delivery");
        webhookFireKey = `${reportTaskId}:webhook:${received.deliveryId}`;
        if (pendingReplay) {
          const commandId = CommandId.make(`scheduled-task:${webhookFireKey}`);
          if (acceptedBeforeReplay) {
            yield* threads.sendToThread({
              commandId,
              messageId: MessageId.make(`scheduled-task-message:${webhookFireKey}`),
              scheduledTaskId: task.id,
              projectId,
              threadId,
              text: task.prompt,
              attachments: [],
              modelSelection: exactSelection,
              preserveThreadModelSelection: true,
              mode: "queue",
              createdBy: task.createdBy,
              creationSource: task.creationSource,
            });
            yield* schedules.setEnabled({ id: task.id, enabled: false });
          } else {
            expect((yield* receipts.getByCommandId(commandId))._tag).toBe("None");
          }
          const sql = yield* SqlClient.SqlClient;
          const startedAt = DateTime.formatIso(yield* DateTime.now);
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = ${startedAt},
              last_run_model_route_json = ${JSON.stringify(strictRoute)},
              last_run_webhook_delivery_id = ${received.deliveryId} WHERE task_id = ${task.id}`;
              yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running' WHERE delivery_id = ${received.deliveryId}`;
            }),
          );
          yield* yield* Deferred.await(pendingWebhookWorker);
        }
        yield* Fiber.join(completion);
        if (refused) {
          yield* Deferred.await(webhookDeliveryDone);
          const sql = yield* SqlClient.SqlClient;
          const deliveries = (yield* schedules.listWebhookDeliveries({
            id: task.id,
            acceptAnyOutcome: true,
          })).deliveries;
          expect(deliveries[0]?.outcome).toBe("dispatch_failed");
          expect(yield* sql`SELECT * FROM scheduled_task_webhook_replay_keys`).toEqual([]);
          expect(yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`).toEqual([]);
        } else if (!acceptedBeforeReplay) {
          expect(yield* schedules.triggerWebhook(delivery)).toMatchObject({
            outcome: "duplicate",
            deliveryId: received.deliveryId,
          });
        }
      } else if (acceptedTimer) {
        const sql = yield* SqlClient.SqlClient;
        const due = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE scheduled_tasks SET next_run_at = ${due} WHERE task_id = ${reportTaskId}`;
        yield* yield* Ref.get(timerPoll);
        yield* Deferred.await(accepted);
        yield* schedules.findSettled(reportTaskId);
        expect(originalTimer?.next_run_at).toBe(due);
        expect((yield* schedules.find(task.id))?.lastSucceededAt).toBeNull();
        verifyRecoveredTimer = true;
      } else {
        const firing = yield* Effect.forkChild(schedules.runNow({ id: task.id }));
        if (reply === "interrupted") {
          yield* Deferred.await(accepted);
          yield* Fiber.interrupt(firing);
        } else {
          if (moved) {
            yield* Deferred.await(spawned);
            const workspaceRoot = yield* checkpointWorkspace("scheduled-report-move");
            const sink = yield* EventSink.EventSinkV2;
            const now = yield* DateTime.now;
            const commandId = CommandId.make("create-report-destination");
            const event = Result.getOrThrow(
              planProjectCommand({
                command: {
                  type: "project.create",
                  commandId,
                  projectId: destination,
                  title: "Report destination",
                  workspaceRoot,
                },
                state: { project: undefined, workspaceOwner: undefined },
                eventId: EventId.make("report-destination-created"),
                now,
              }),
            );
            yield* sink.commitProjectCommand({
              commandId,
              projectId: destination,
              commandType: "project.create",
              acceptedAt: now,
              event,
            });
            yield* orchestrator.dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make("move-report-holder"),
              threadId,
              projectId: destination,
              worktreePath: null,
              expectedProjectId: projectId,
              expectedWorktreePath: null,
            });
            yield* schedules.moveThreadTasks({ projectId: destination, threadIds: [threadId] });
            yield* Deferred.succeed(resumeResolver, undefined);
          }
          yield* Fiber.join(firing);
        }
      }
      let ran = (yield* schedules.list()).tasks[0];
      if (reply === "recovered after restart" || acceptedTimer || legacyWebhook) {
        // Simulate a server loss after the orchestration transaction but before scheduler completion.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM scheduled_task_runs WHERE task_id = ${task.id}`;
        yield* sql`UPDATE scheduled_tasks SET
            last_run_status = 'running', run_count = 0,
            pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL,
            last_run_resolved_model_selection_json = NULL
            WHERE task_id = ${task.id}`;
        if (originalTimer !== undefined) {
          yield* sql`UPDATE scheduled_tasks SET next_run_at = ${originalTimer.next_run_at},
            last_run_model_route_json = ${originalTimer.last_run_model_route_json}
            WHERE task_id = ${task.id}`;
        }
        [ran] = yield* Effect.gen(function* () {
          const restarted = yield* ScheduledTaskService.ScheduledTaskService;
          if (acceptedTimer) {
            yield* yield* Ref.get(timerPoll);
            yield* restarted.findSettled(task.id);
          }
          const { runs } = yield* restarted.listRuns({ id: task.id });
          expect(runs).toHaveLength(1);
          expect(runs[0]).toMatchObject({
            trigger: acceptedTimer ? "scheduled" : legacyWebhook ? "webhook" : "manual",
            status: "succeeded",
            resolvedModelSelection: exactSelection,
            modelRouteError: null,
            threadId,
          });
          if (acceptedTimer) {
            const completed = yield* restarted.subscribeList().pipe(
              Stream.map(({ tasks }) => tasks.find(({ id }) => id === task.id)),
              Stream.filter((task) => task?.lastSucceededAt != null),
              Stream.runHead,
            );
            expect(Option.getOrUndefined(completed)?.lastSucceededAt).toBe(
              DateTime.formatIso(recoveredCompletion),
            );
          }
          return (yield* restarted.list()).tasks;
        }).pipe(
          Effect.provide(
            Layer.fresh(layerSchedules.pipe(Layer.provide(ServerSettings.layerTest()))),
          ),
        );
      }
      const { runs } = yield* schedules.listRuns({ id: task.id });
      expect(runs).toHaveLength(1);
      const fireKey = runs[0]!.fireKey;
      if (webhookFireKey !== null) expect(fireKey).toBe(webhookFireKey);
      const commandId = CommandId.make(`scheduled-task:${fireKey}`);
      const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
      const receipt = yield* receipts.getByCommandId(commandId);
      const afterRoute = yield* threads.getThreadRecords(threadId, [
        "runs",
        "messages",
        "providerTurns",
      ]);
      expect(afterRoute.thread).toMatchObject({
        id: threadId,
        projectId: moved ? destination : projectId,
        modelSelection: storedSelection,
      });
      if (refused || moved) {
        const reason = refused ? "resolver_failed" : "target_unverifiable";
        expect(ran).toMatchObject({
          id: reportTaskId,
          projectId: moved ? destination : projectId,
          threadId,
          modelSelection: storedSelection,
          lastRunStatus: "failed",
          lastRunError: reason,
          runCount: 1,
        });
        expect(runs[0]).toMatchObject({
          status: "failed",
          threadId: null,
          resolvedModelSelection: null,
          modelRouteError: reason,
          modelRouteFallback: false,
        });
        expect(receipt._tag).toBe("None");
        expect(afterRoute.runs).toHaveLength(0);
        expect(afterRoute.messages).toHaveLength(0);
        expect(afterRoute.providerTurns).toHaveLength(0);
        expect(boundSends).toEqual(
          refused ? [] : [expect.objectContaining({ projectId, threadId, commandId, messageId })],
        );
        if (refused) {
          const { task: other } = yield* schedules.upsert(
            yield* makeBaseTaskInput({
              id: "scheduled-task:fixture-other-report",
              threadId,
              modelRoute: { role: "report" },
            }),
          );
          const control = yield* schedules.runNow({ id: other.id });
          expect(control.task).toMatchObject({
            lastRunStatus: "succeeded",
            modelRouteFallback: true,
          });
          const afterControl = yield* threads.getThreadRecords(threadId, ["runs"]);
          expect(afterControl.runs.map(({ modelSelection }) => modelSelection)).toEqual([
            storedSelection,
          ]);
        }
        return;
      }
      expect(ran).toMatchObject({
        id: reportTaskId,
        projectId,
        lastRunStatus: "succeeded",
        resolvedModelSelection: exactSelection,
        modelRouteFallback: false,
        modelRouteError: null,
        runCount: 1,
        threadId,
        modelSelection: storedSelection,
      });
      expect(runs[0]).toMatchObject({
        status: "succeeded",
        threadId,
        resolvedModelSelection: exactSelection,
        modelRouteFallback: false,
        modelRouteError: null,
      });
      expect(boundSends).toEqual(
        acceptedBeforeReplay
          ? []
          : [
              expect.objectContaining({
                projectId,
                threadId,
                commandId,
                messageId,
                scheduledTaskId: reportTaskId,
                modelSelection: exactSelection,
              }),
            ],
      );
      expect(receipt).toMatchObject({ _tag: "Some", value: { status: "accepted", threadId } });
      expect(afterRoute.runs).toHaveLength(1);
      expect(afterRoute.runs[0]?.modelSelection).toEqual(exactSelection);
      expect(afterRoute.runs[0]?.userMessageId).toBe(messageId);
      // The bound thread's saved model and provider instance must NOT change.
      expect(afterRoute.thread.modelSelection).toEqual(storedSelection);
      expect(afterRoute.thread.providerInstanceId).toBe(claudeInstanceId);

      // A follow-up message queued without an explicit model still follows the thread's saved model.
      yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("followup-after-route"),
        threadId,
        messageId: MessageId.make("message:followup-after-route"),
        text: "Follow up",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      const afterFollowup = yield* threads.getThreadRecords(threadId, ["runs"]);
      expect(afterFollowup.runs).toHaveLength(2);
      expect(afterFollowup.runs[1]?.modelSelection).toEqual(storedSelection);
      expect(afterFollowup.thread.modelSelection).toEqual(storedSelection);
      expect(afterFollowup.thread.providerInstanceId).toBe(claudeInstanceId);
    }).pipe(Effect.provide(layerSchedules.pipe(Layer.provideMerge(layerThreads))));
  }),
);

it.live(
  "keeps the schedule's model on new threads across routed restarts and later fallbacks",
  () =>
    Effect.gen(function* () {
      const makeStubAdapter = (instanceId: ProviderInstanceId, driver: string) =>
        ({
          instanceId,
          driver: ProviderDriverKind.make(driver),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("Tests here do not start provider turns"),
        }) as ProviderAdapter.ProviderAdapter["Service"];

      let callCount = 0;
      const switchingSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          callCount += 1;
          const ok = callCount <= 2;
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(callCount),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(ok ? 0 : 2)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(ok ? 0 : 2),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: ok
                ? Stream.fromIterable([
                    new TextEncoder().encode(
                      JSON.stringify({
                        target: { providerInstanceId: "codex", model: "gpt-6-astra" },
                      }),
                    ),
                  ])
                : Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      const layerDatabase = SqlitePersistence.layerMemory;
      const settingsLayer = ServerSettings.layerTest({
        continueThreadsAfterServerUpdate: true,
        scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
      });
      const layerThreads = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "scheduled-first-fire-route" },
              ProviderAdapterRegistry.layerFromAdapters([
                makeStubAdapter(claudeInstanceId, "claudeAgent"),
                makeStubAdapter(codexInstanceId, "codex"),
              ]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(settingsLayer),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      let launchedSeq = 0;
      const launchLayer = Layer.effect(
        ThreadLaunchService.ThreadLaunchService,
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          return ThreadLaunchService.ThreadLaunchService.of({
            launch: (input) =>
              Effect.gen(function* () {
                launchedSeq += 1;
                const threadId = ThreadId.make(`thread:first-fire-${launchedSeq}`);
                yield* orchestrator
                  .dispatch({
                    type: "thread.create",
                    commandId: input.commandId,
                    threadId,
                    projectId: input.projectId,
                    title: input.title,
                    modelSelection: input.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                    branch: null,
                    worktreePath: null,
                    createdBy: input.createdBy,
                    creationSource: input.creationSource,
                    ...(input.initialMessage === undefined
                      ? {}
                      : {
                          initialMessage: {
                            messageId:
                              input.initialMessage.messageId ??
                              MessageId.make(`msg:first-fire-${launchedSeq}`),
                            text: input.initialMessage.text,
                            attachments: input.initialMessage.attachments,
                            ...(input.initialMessage.scheduledTaskId === undefined
                              ? {}
                              : { scheduledTaskId: input.initialMessage.scheduledTaskId }),
                            ...(input.initialMessage.modelSelection === undefined
                              ? {}
                              : { modelSelection: input.initialMessage.modelSelection }),
                            ...(input.initialMessage.preserveThreadModelSelection === true
                              ? { preserveThreadModelSelection: true as const }
                              : {}),
                          },
                        }),
                  })
                  .pipe(Effect.orDie);
                return { threadId } as never;
              }),
            isNonGitProject: () => Effect.succeed(false),
            childWorktreeRepositories: () => Effect.succeed([]),
            checkWorktreeBase: () => Effect.die("unused"),
            resolveClientWorkspaceStrategy: () => Effect.die("unused"),
            retryPreparation: () => Effect.die("unused"),
            prepareRun: () => Effect.die("unused"),
          });
        }),
      ).pipe(Layer.provide(layerThreads));

      const layer = ScheduledTaskService.layer.pipe(
        Layer.provideMerge(layerThreads),
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            switchingSpawner,
            Scheduler.layer,
            ManagedPolicy.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(defaultProviders),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            launchLayer,
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const schedules = yield* ScheduledTaskService.ScheduledTaskService;

        // 1. Unbound new_thread task: thread keeps schedule's selection, turn runs on routed model.
        const newThreadTask = yield* schedules.upsert(
          yield* makeBaseTaskInput({
            threadMode: "new_thread",
            modelRoute: { role: "worker" },
          }),
        );
        const firstNew = yield* schedules.runNow({ id: newThreadTask.task.id });
        expect(firstNew.threadId).not.toBeNull();
        const newThreadRecords = yield* threads.getThreadRecords(firstNew.threadId!, ["runs"]);
        expect(newThreadRecords.thread.modelSelection).toEqual(storedSelection);
        expect(newThreadRecords.thread.providerInstanceId).toBe(claudeInstanceId);
        expect(newThreadRecords.runs[0]?.modelSelection).toEqual({
          instanceId: codexInstanceId,
          model: "gpt-6-astra",
        });

        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const source = newThreadRecords.runs[0]!;
        const recoveryState = yield* projections.getRuntimeRecoveryProjection(firstNew.threadId!);
        expect(
          recoveryState.messages.find((message) => message.id === source.userMessageId),
        ).toMatchObject({ preserveThreadModelSelection: true });
        const interruptedAt = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("event:cut-routed-run-short"),
          type: "run.updated",
          threadId: source.threadId,
          runId: source.id,
          providerInstanceId: source.providerInstanceId,
          occurredAt: interruptedAt,
          payload: {
            ...source,
            status: "cancelled",
            startedAt: interruptedAt,
            completedAt: interruptedAt,
          },
        });
        yield* continueRestartedRun({ threadId: source.threadId, sourceRunId: source.id });
        const resumed = yield* threads.getThreadRecords(source.threadId, ["runs", "messages"]);
        const continuation = resumed.runs.find(
          (run) => run.restartContinuationOfRunId === source.id,
        );
        expect(continuation?.modelSelection).toEqual(source.modelSelection);
        expect(continuation?.providerInstanceId).toBe(codexInstanceId);
        expect(resumed.thread.modelSelection).toEqual(storedSelection);
        expect(
          resumed.messages.find((message) => message.id === continuation?.userMessageId),
        ).toMatchObject({ preserveThreadModelSelection: true });

        // 2. Unbound continue task: first fire binds thread with schedule's selection,
        //    and a subsequent fallback inherits storedSelection (NOT the routed codex pick).
        const boundTask = yield* schedules.upsert(
          yield* makeBaseTaskInput({
            threadMode: "continue",
            modelRoute: { role: "worker" },
          }),
        );
        const firstBound = yield* schedules.runNow({ id: boundTask.task.id });
        expect(firstBound.threadId).not.toBeNull();
        const boundThreadId = firstBound.threadId!;

        const afterFirst = yield* threads.getThreadRecords(boundThreadId, ["runs"]);
        expect(afterFirst.thread.modelSelection).toEqual(storedSelection);
        expect(afterFirst.thread.providerInstanceId).toBe(claudeInstanceId);
        expect(afterFirst.runs[0]?.modelSelection).toEqual({
          instanceId: codexInstanceId,
          model: "gpt-6-astra",
        });

        // Second fire fails resolver (exit code 2) -> falls back to bound thread's saved model.
        const secondBound = yield* schedules.runNow({ id: boundTask.task.id });
        expect(secondBound.task.modelRouteFallback).toBe(true);
        expect(secondBound.task.modelRouteError).toBe("resolver exited with code 2");

        const afterFallback = yield* threads.getThreadRecords(boundThreadId, ["runs"]);
        expect(afterFallback.runs).toHaveLength(2);
        expect(afterFallback.runs[1]?.modelSelection).toEqual(storedSelection);
        expect(afterFallback.thread.modelSelection).toEqual(storedSelection);
        expect(afterFallback.thread.providerInstanceId).toBe(claudeInstanceId);
      }).pipe(Effect.provide(layer));
    }),
);

it.live("persists per-run model route history without overwriting previous fires", () =>
  Effect.gen(function* () {
    let call = 0;
    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => {
        call += 1;
        const ok = call === 1;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(call),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(ok ? 0 : 2)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(ok ? 0 : 2),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.die("unused"),
            stdin: null as never,
            stdout: ok
              ? Stream.fromIterable([
                  new TextEncoder().encode(
                    JSON.stringify({
                      target: {
                        providerInstanceId: "codex",
                        model: "gpt-6-astra",
                        options: [{ id: "reasoningEffort", value: "high" }],
                      },
                    }),
                  ),
                ])
              : Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => null as never,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );
    const harness = makeHarness({
      settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
      spawner,
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput({ modelRoute: { role: "worker", class: "hard" } }),
      );

      // Fire 1: resolves successfully.
      yield* service.runNow({ id: task.id });
      // Fire 2: fails and falls back.
      yield* service.runNow({ id: task.id });
      // Fire 3: route cleared -> runs with no route.
      yield* service.upsert(yield* makeBaseTaskInput({ id: task.id, modelRoute: null }));
      yield* service.runNow({ id: task.id });

      const { runs } = yield* service.listRuns({ id: task.id });
      expect(runs).toHaveLength(3);
      // Ordered newest first; each run preserves its own route/resolved/fallback/error values.
      expect(runs[0]).toMatchObject({
        taskId: task.id,
        status: "succeeded",
        modelRoute: null,
        resolvedModelSelection: null,
        modelRouteFallback: false,
        modelRouteError: null,
      });
      expect(runs[1]).toMatchObject({
        taskId: task.id,
        status: "succeeded",
        modelRoute: { role: "worker", class: "hard" },
        resolvedModelSelection: null,
        modelRouteFallback: true,
        modelRouteError: "resolver exited with code 2",
      });
      expect(runs[2]).toMatchObject({
        taskId: task.id,
        status: "succeeded",
        modelRoute: { role: "worker", class: "hard" },
        resolvedModelSelection: {
          instanceId: codexInstanceId,
          model: "gpt-6-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        modelRouteFallback: false,
        modelRouteError: null,
      });

      yield* service.delete({ id: task.id });
      expect((yield* service.listRuns({ id: task.id })).runs).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.live(
  "concurrent update omitting modelRoute preserves a concurrent route change atomically",
  () =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let pauseNext = false;
      const harness = makeHarness({
        isNonGitProject: () =>
          Effect.gen(function* () {
            if (pauseNext) {
              pauseNext = false;
              yield* Deferred.succeed(paused, undefined);
              yield* Deferred.await(release);
            }
            return false;
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            workspaceStrategy: { type: "worktree", baseRef: "main" },
          }),
        );
        expect(task.modelRoute).toBeUndefined();

        // Start Update A omitting modelRoute and pause it after findTask, before saveTask.
        pauseNext = true;
        const updateA = yield* Effect.forkChild(
          service.upsert(
            yield* makeBaseTaskInput({
              id: task.id,
              title: "Renamed concurrently",
              workspaceStrategy: { type: "worktree", baseRef: "main" },
            }),
          ),
        );
        yield* Deferred.await(paused);

        // Concurrent Update B sets modelRoute while Update A is in flight.
        const updateB = yield* service.upsert(
          yield* makeBaseTaskInput({
            id: task.id,
            workspaceStrategy: { type: "root" },
            modelRoute: { role: "reviewer", class: "hard" },
          }),
        );
        expect(updateB.task.modelRoute).toEqual({ role: "reviewer", class: "hard" });

        // Unblock Update A: it must NOT overwrite Update B's route.
        yield* Deferred.succeed(release, undefined);
        const resultA = yield* Fiber.join(updateA);
        expect(resultA.task.title).toBe("Renamed concurrently");
        expect(resultA.task.modelRoute).toEqual({ role: "reviewer", class: "hard" });

        const stored = (yield* service.list()).tasks.find((item) => item.id === task.id);
        expect(stored?.modelRoute).toEqual({ role: "reviewer", class: "hard" });

        // Explicit value replaces it; explicit null clears it.
        const replaced = yield* service.upsert(
          yield* makeBaseTaskInput({ id: task.id, modelRoute: { role: "pm" } }),
        );
        expect(replaced.task.modelRoute).toEqual({ role: "pm" });
        const cleared = yield* service.upsert(
          yield* makeBaseTaskInput({ id: task.id, modelRoute: null }),
        );
        expect(cleared.task.modelRoute).toBeUndefined();
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.live(
  "orchestrator steer and queue paths preserve thread model selection for per-run overrides",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("model-route-steer");
      const claudeEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const codexEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();

      const makeAdapter = (
        instanceId: ProviderInstanceId,
        driverName: string,
        events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
      ): ProviderAdapter.ProviderAdapter["Service"] => {
        const driver = ProviderDriverKind.make(driverName);
        const startedTurns = new Map<
          ProviderTurnId,
          Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_turn.updated" }
          >["providerTurn"]
        >();
        const capabilities = {
          ...CodexProviderCapabilities,
          turns: {
            ...CodexProviderCapabilities.turns,
            supportsActiveSteering: true,
          },
        };
        return {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(capabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: (input) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              return {
                instanceId,
                driver,
                providerSessionId: input.providerSessionId,
                providerSession: {
                  id: input.providerSessionId,
                  driver,
                  providerInstanceId: instanceId,
                  status: "ready",
                  cwd,
                  model: storedSelection.model,
                  capabilities,
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
                events: Stream.fromQueue(events),
                ensureThread: ({ threadId }) =>
                  Effect.succeed({
                    id: ProviderThreadId.make(`provider-thread:${driverName}:${threadId}`),
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId: input.providerSessionId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    nativeThreadRef: {
                      driver,
                      nativeId: `native:${driverName}`,
                      strength: "strong",
                    },
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  }),
                resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                startTurn: (turn) =>
                  Effect.gen(function* () {
                    const startedAt = yield* DateTime.now;
                    const providerTurn = {
                      id: ProviderTurnId.make(`provider-turn:${driverName}:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native-turn:${turn.attemptId}`,
                        strength: "strong" as const,
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running" as const,
                      startedAt,
                      completedAt: null,
                    };
                    startedTurns.set(providerTurn.id, providerTurn);
                    yield* Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn,
                    });
                  }),
                steerTurn: () => Effect.void,
                interruptTurn: ({ providerTurnId }) =>
                  Effect.gen(function* () {
                    const running = startedTurns.get(providerTurnId);
                    if (running === undefined) return;
                    yield* Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        ...running,
                        status: "interrupted",
                        completedAt: yield* DateTime.now,
                      },
                    });
                  }),
                respondToRuntimeRequest: () => Effect.void,
                readThreadSnapshot: () => Effect.die("unused"),
                rollbackThread: () => Effect.die("unused"),
                forkThread: () => Effect.die("unused"),
              };
            }),
        };
      };

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "scheduled-route-steer" },
        ProviderAdapterRegistry.layerFromAdapters([
          makeAdapter(claudeInstanceId, "claudeAgent", claudeEvents),
          makeAdapter(codexInstanceId, "codex", codexEvents),
        ]),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:steer-route");
        const watchRunningTurn = (attemptPredicate: (attemptId: string | null) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.status === "running" &&
                attemptPredicate(event.payload.runAttemptId),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-steer-thread"),
          threadId,
          projectId,
          title: "Steer route thread",
          modelSelection: storedSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });

        // Start active run 1 on Claude (storedSelection).
        const run1Started = yield* watchRunningTurn(() => true);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:run-1"),
          threadId,
          messageId: MessageId.make("msg:run-1"),
          text: "First turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(run1Started);
        const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        expect(run1.status).toBe("running");

        // 1. Promote a queued routed message (same provider, different model) to active steer.
        const sameProviderOverride = { instanceId: claudeInstanceId, model: "claude-haiku-5-5" };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:queued-same-provider"),
          threadId,
          messageId: MessageId.make("msg:queued-same-provider"),
          text: "Routed same-provider steer",
          attachments: [],
          modelSelection: sameProviderOverride,
          preserveThreadModelSelection: true,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const queuedSame = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("msg:queued-same-provider"),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("cmd:promote-same-provider"),
          threadId,
          queuedRunId: queuedSame.id,
          targetRunId: run1.id,
        });
        const afterPromoteSame = yield* orchestrator.getThreadProjection(threadId);
        expect(afterPromoteSame.thread.modelSelection).toEqual(storedSelection);
        expect(afterPromoteSame.thread.providerInstanceId).toBe(claudeInstanceId);
        expect(
          afterPromoteSame.messages.find(
            (msg) => msg.id === MessageId.make("msg:queued-same-provider"),
          )?.preserveThreadModelSelection,
        ).toBe(true);

        // 2. Direct steer_active dispatch with preserveThreadModelSelection: true.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:direct-steer"),
          threadId,
          messageId: MessageId.make("msg:direct-steer"),
          text: "Direct routed steer",
          attachments: [],
          modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-5-5" },
          preserveThreadModelSelection: true,
          dispatchMode: { type: "steer_active", targetRunId: run1.id },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const afterDirectSteer = yield* orchestrator.getThreadProjection(threadId);
        expect(afterDirectSteer.thread.modelSelection).toEqual(storedSelection);
        expect(
          afterDirectSteer.messages.find((msg) => msg.id === MessageId.make("msg:direct-steer"))
            ?.preserveThreadModelSelection,
        ).toBe(true);

        // 3. Promote a queued cross-provider routed message (triggers steering_restart).
        const crossProviderOverride = { instanceId: codexInstanceId, model: "gpt-6-astra" };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:queued-cross-provider"),
          threadId,
          messageId: MessageId.make("msg:queued-cross-provider"),
          text: "Routed cross-provider steer",
          attachments: [],
          modelSelection: crossProviderOverride,
          preserveThreadModelSelection: true,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const queuedCross = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("msg:queued-cross-provider"),
        )!;
        const restartedStarted = yield* watchRunningTurn(
          (attemptId) => attemptId !== run1.activeAttemptId,
        );
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("cmd:promote-cross-provider"),
          threadId,
          queuedRunId: queuedCross.id,
          targetRunId: run1.id,
        });
        yield* worker.drain();
        yield* Fiber.join(restartedStarted);
        const afterRestartSteer = yield* orchestrator.getThreadProjection(threadId);
        expect(afterRestartSteer.thread.modelSelection).toEqual(storedSelection);
        expect(afterRestartSteer.thread.providerInstanceId).toBe(claudeInstanceId);
        const restartedRun = afterRestartSteer.runs.find((run) => run.id === run1.id)!;
        expect(restartedRun.modelSelection).toEqual(crossProviderOverride);

        // 4. Queue path: queue another routed cross-provider message behind the active run,
        //    complete the active turn so the queued run starts, and verify thread model stays storedSelection.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:queued-after-active"),
          threadId,
          messageId: MessageId.make("msg:queued-after-active"),
          text: "Queued routed turn",
          attachments: [],
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.6-sol" },
          preserveThreadModelSelection: true,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const activeTurn = afterRestartSteer.providerTurns.find(
          (turn) => turn.runAttemptId === restartedRun.activeAttemptId && turn.status === "running",
        )!;
        const queuedTurnStarted = yield* watchRunningTurn(
          (attemptId) =>
            attemptId !== run1.activeAttemptId && attemptId !== restartedRun.activeAttemptId,
        );
        const queuedRunStarting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === MessageId.make("msg:queued-after-active") &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(codexEvents, {
          type: "provider_turn.updated",
          driver: ProviderDriverKind.make("codex"),
          providerTurn: {
            ...activeTurn,
            status: "completed",
            completedAt: yield* DateTime.now,
          },
        });
        yield* Queue.offer(codexEvents, {
          type: "turn.terminal",
          driver: ProviderDriverKind.make("codex"),
          providerThreadId: activeTurn.providerThreadId,
          providerTurnId: activeTurn.id,
          runOrdinal: restartedRun.ordinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(queuedRunStarting);
        yield* worker.drain();
        yield* Fiber.join(queuedTurnStarted);
        const afterQueuedStart = yield* orchestrator.getThreadProjection(threadId);
        expect(afterQueuedStart.thread.modelSelection).toEqual(storedSelection);
        expect(afterQueuedStart.thread.providerInstanceId).toBe(claudeInstanceId);
        const startedQueued = afterQueuedStart.runs.find(
          (run) => run.userMessageId === MessageId.make("msg:queued-after-active"),
        )!;
        expect(startedQueued.modelSelection).toEqual({
          instanceId: codexInstanceId,
          model: "gpt-5.6-sol",
        });
      }).pipe(Effect.provide(layer));
    }),
);

it.live(
  "never surfaces resolver stderr or raw invalid JSON snippets in errors, run history, or logs",
  () =>
    Effect.gen(function* () {
      const stderrCanary = "SECRET_STDERR_CANARY_98765";
      const stdoutCanary = "SECRET_STDOUT_CANARY_12345";
      const loggedEntries: Array<string> = [];
      const captureLogger = Logger.layer(
        [
          Logger.make(({ message }) => {
            loggedEntries.push(JSON.stringify(message));
          }),
        ],
        { mergeWithExisting: false },
      );

      const stderrHarness = makeHarness({
        settings: {
          scheduledTaskModelRouteCommand: [
            process.execPath,
            FIXTURE_PATH,
            "--mode",
            "nonzero",
            "--stderr-text",
            stderrCanary,
          ],
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({ modelRoute: { role: "worker" } }),
        );
        const ran = yield* service.runNow({ id: task.id });
        expect(ran.task.modelRouteFallback).toBe(true);
        expect(ran.task.modelRouteError).toBe("resolver exited with code 2");
        expect(ran.task.modelRouteError).not.toContain(stderrCanary);

        const listed = (yield* service.list()).tasks[0];
        expect(listed?.modelRouteError).toBe("resolver exited with code 2");

        const { runs } = yield* service.listRuns({ id: task.id });
        expect(runs[0]?.modelRouteError).toBe("resolver exited with code 2");
        expect(runs[0]?.modelRouteError).not.toContain(stderrCanary);
      }).pipe(Effect.provide(Layer.merge(stderrHarness.layer, captureLogger)));

      const invalidJsonHarness = makeHarness({
        settings: {
          scheduledTaskModelRouteCommand: [
            process.execPath,
            FIXTURE_PATH,
            "--mode",
            "bad-json",
            "--stdout-text",
            `{"token":"${stdoutCanary}" invalid`,
          ],
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({ modelRoute: { role: "worker" } }),
        );
        const ran = yield* service.runNow({ id: task.id });
        expect(ran.task.modelRouteFallback).toBe(true);
        expect(ran.task.modelRouteError).toBe("resolver returned invalid JSON");
        expect(ran.task.modelRouteError).not.toContain(stdoutCanary);
      }).pipe(Effect.provide(Layer.merge(invalidJsonHarness.layer, captureLogger)));

      expect(loggedEntries.length).toBeGreaterThan(0);
      for (const entry of loggedEntries) {
        expect(entry).not.toContain(stderrCanary);
        expect(entry).not.toContain(stdoutCanary);
      }
    }),
);

it.live(
  "preserves thread model selection across declined and turn-completed steer follow-ups",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("model-route-steer-decline");
      const claudeEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const startedTurns = new Map<
        ProviderTurnId,
        Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { readonly type: "provider_turn.updated" }
        >["providerTurn"]
      >();
      let steerOutcome: "decline" | "turn_completed" = "decline";

      const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        getCapabilities: () =>
          Effect.succeed({
            ...CodexProviderCapabilities,
            turns: {
              ...CodexProviderCapabilities.turns,
              supportsActiveSteering: true,
            },
          }),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const driver = ProviderDriverKind.make("claudeAgent");
            return {
              instanceId: claudeInstanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: claudeInstanceId,
                status: "ready",
                cwd,
                model: storedSelection.model,
                capabilities: {
                  ...CodexProviderCapabilities,
                  turns: {
                    ...CodexProviderCapabilities.turns,
                    supportsActiveSteering: true,
                  },
                },
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(claudeEvents),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:claude:${threadId}`),
                  driver,
                  providerInstanceId: claudeInstanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: "native:claude",
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  const startedAt = yield* DateTime.now;
                  const providerTurn = {
                    id: ProviderTurnId.make(`provider-turn:claude:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native-turn:${turn.attemptId}`,
                      strength: "strong" as const,
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running" as const,
                    startedAt,
                    completedAt: null,
                  };
                  startedTurns.set(providerTurn.id, providerTurn);
                  yield* Queue.offer(claudeEvents, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn,
                  });
                }),
              steerTurn: (turn) =>
                steerOutcome === "decline"
                  ? Effect.fail(
                      new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                        driver,
                        providerThreadId: turn.providerThread.id,
                        providerTurnId: turn.providerTurnId,
                      }),
                    )
                  : Effect.fail(
                      new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver,
                        providerThreadId: turn.providerThread.id,
                        providerTurnId: turn.providerTurnId,
                        cause: new Error("turn already completed"),
                      }),
                    ),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "scheduled-route-steer-decline" },
        ProviderAdapterRegistry.layerFromAdapters([claudeAdapter]),
        { runEffectWorker: false },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:steer-decline-route");
        const driver = ProviderDriverKind.make("claudeAgent");
        const watchRunningTurn = (attemptPredicate: (attemptId: string | null) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.status === "running" &&
                attemptPredicate(event.payload.runAttemptId),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const watchCompletedTurn = (turnId: ProviderTurnId) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.id === turnId &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const completeTurn = (turnId: ProviderTurnId, runOrdinal: number) =>
          Effect.gen(function* () {
            const active = startedTurns.get(turnId)!;
            yield* Queue.offer(claudeEvents, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...active,
                status: "completed",
                completedAt: yield* DateTime.now,
              },
            });
            yield* Queue.offer(claudeEvents, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.providerThreadId,
              providerTurnId: active.id,
              runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          });

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-decline-thread"),
          threadId,
          projectId,
          title: "Steer decline route thread",
          modelSelection: storedSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });

        // 1. Declined steer follow-up: requeued run starts on routed model without overwriting thread model.
        const run1Started = yield* watchRunningTurn(() => true);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:decline-run-1"),
          threadId,
          messageId: MessageId.make("msg:decline-run-1"),
          text: "First active turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(run1Started);
        const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const run1Turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
          (turn) => turn.runAttemptId === run1.activeAttemptId,
        )!;

        const declinedRoutedModel = { instanceId: claudeInstanceId, model: "claude-haiku-5-5" };
        steerOutcome = "decline";
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:declined-routed-steer"),
          threadId,
          messageId: MessageId.make("msg:declined-routed-steer"),
          text: "Scheduled routed steer",
          attachments: [],
          modelSelection: declinedRoutedModel,
          preserveThreadModelSelection: true,
          dispatchMode: { type: "steer_active", targetRunId: run1.id },
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();

        const afterDecline = yield* orchestrator.getThreadProjection(threadId);
        const followUpMessage = afterDecline.messages.find(
          (msg) => msg.id === MessageId.make("msg:declined-routed-steer"),
        );
        expect(followUpMessage?.preserveThreadModelSelection).toBe(true);
        const queuedFollowUpRun = afterDecline.runs.find(
          (run) => run.userMessageId === MessageId.make("msg:declined-routed-steer"),
        );
        expect(queuedFollowUpRun?.status).toBe("queued");
        expect(queuedFollowUpRun?.modelSelection).toEqual(declinedRoutedModel);

        // Complete run 1 so the requeued follow-up run starts.
        const run1Settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === run1.id &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const followUpStarted = yield* watchRunningTurn(
          (attemptId) => attemptId !== run1.activeAttemptId,
        );
        yield* completeTurn(run1Turn.id, run1.ordinal);
        yield* Fiber.join(run1Settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(followUpStarted);

        const afterFollowUpStarted = yield* orchestrator.getThreadProjection(threadId);
        expect(afterFollowUpStarted.thread.modelSelection).toEqual(storedSelection);
        const run2 = afterFollowUpStarted.runs.find(
          (run) => run.userMessageId === MessageId.make("msg:declined-routed-steer"),
        )!;
        expect(run2.modelSelection).toEqual(declinedRoutedModel);
        const run2Turn = afterFollowUpStarted.providerTurns.find(
          (turn) => turn.runAttemptId === run2.activeAttemptId,
        )!;

        // 2. Turn-completed steer follow-up: keeps routed model AND preserves thread model.
        const completedRoutedModel = { instanceId: claudeInstanceId, model: "claude-sonnet-5-5" };
        steerOutcome = "turn_completed";
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:completed-race-steer"),
          threadId,
          messageId: MessageId.make("msg:completed-race-steer"),
          text: "Scheduled steer racing completion",
          attachments: [],
          modelSelection: completedRoutedModel,
          preserveThreadModelSelection: true,
          dispatchMode: { type: "steer_active", targetRunId: run2.id },
          createdBy: "agent",
          creationSource: "mcp",
        });
        // Mark run 2's provider turn completed (before turn.terminal) so steerTurn hits turnCompleted: true.
        const run2Completed = yield* watchCompletedTurn(run2Turn.id);
        const activeRun2Turn = startedTurns.get(run2Turn.id)!;
        yield* Queue.offer(claudeEvents, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            ...activeRun2Turn,
            status: "completed",
            completedAt: yield* DateTime.now,
          },
        });
        yield* Fiber.join(run2Completed);
        yield* worker.drain();

        const run2Settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === run2.id &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const run3Started = yield* watchRunningTurn(
          (attemptId) => attemptId !== run1.activeAttemptId && attemptId !== run2.activeAttemptId,
        );
        yield* Queue.offer(claudeEvents, {
          type: "turn.terminal",
          driver,
          providerThreadId: activeRun2Turn.providerThreadId,
          providerTurnId: activeRun2Turn.id,
          runOrdinal: run2.ordinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(run2Settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(run3Started);

        const afterCompletedRace = yield* orchestrator.getThreadProjection(threadId);
        expect(afterCompletedRace.thread.modelSelection).toEqual(storedSelection);
        const run3 = afterCompletedRace.runs.find(
          (run) => run.userMessageId === MessageId.make("msg:completed-race-steer"),
        )!;
        expect(run3.modelSelection).toEqual(completedRoutedModel);
        expect(
          afterCompletedRace.messages.find(
            (msg) => msg.id === MessageId.make("msg:completed-race-steer"),
          )?.preserveThreadModelSelection,
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
);

it.live(
  "rejects disallowed project providers on direct thread.create with an initial message",
  () =>
    Effect.gen(function* () {
      const makeStubAdapter = (
        instanceId: ProviderInstanceId,
        driverName: "claudeAgent" | "codex",
      ): ProviderAdapter.ProviderAdapter["Service"] => ({
        instanceId,
        driver: ProviderDriverKind.make(driverName),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("openSession should not run"),
      });

      const layerDatabase = SqlitePersistence.layerMemory;
      const disabledProjectSettings = {
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: {
              [codexInstanceId]: { enabled: false },
            },
          },
        },
      };
      const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
        { name: "direct-thread-create-disabled-provider" },
        ProviderAdapterRegistry.layerFromAdapters([
          makeStubAdapter(claudeInstanceId, "claudeAgent"),
          makeStubAdapter(codexInstanceId, "codex"),
        ]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          serverSettings: disabledProjectSettings,
        },
      );
      const layer = ThreadManagementService.layer.pipe(
        Layer.provideMerge(layerOrchestrator),
        Layer.provideMerge(ServerSettings.layerTest(disabledProjectSettings)),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const disallowedSelection = { instanceId: codexInstanceId, model: "gpt-6-astra" };

        // 1. Direct Orchestrator.dispatch with disallowed initialMessage.modelSelection override.
        const directOverrideThreadId = ThreadId.make("thread:direct-create-override-disabled");
        const directOverrideError = yield* Effect.flip(
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:direct-create-override-disabled"),
            threadId: directOverrideThreadId,
            projectId,
            title: "Direct create override disabled",
            modelSelection: storedSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
            initialMessage: {
              messageId: MessageId.make("msg:direct-create-override-disabled"),
              text: "Run on disabled provider",
              attachments: [],
              modelSelection: disallowedSelection,
              preserveThreadModelSelection: true,
            },
          }),
        );
        expect(directOverrideError._tag).toBe("OrchestratorCommandRejectedError");
        expect(yield* orchestrator.getThreadShell(directOverrideThreadId)).toBeNull();

        // 2. Direct ThreadManagementService.dispatch with disallowed base modelSelection + initialMessage.
        const managedBaseThreadId = ThreadId.make("thread:managed-create-base-disabled");
        const managedBaseError = yield* Effect.flip(
          threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:managed-create-base-disabled"),
            threadId: managedBaseThreadId,
            projectId,
            title: "Managed create base disabled",
            modelSelection: disallowedSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
            initialMessage: {
              messageId: MessageId.make("msg:managed-create-base-disabled"),
              text: "Run on disabled base provider",
              attachments: [],
            },
          }),
        );
        expect(managedBaseError).toBeInstanceOf(
          ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
        );
        expect(managedBaseError).toMatchObject({ projectId, instanceId: codexInstanceId });
        expect(yield* orchestrator.getThreadShell(managedBaseThreadId)).toBeNull();

        // 3. Direct ThreadManagementService.dispatch with disallowed initialMessage.modelSelection.
        const managedOverrideThreadId = ThreadId.make("thread:managed-create-override-disabled");
        const managedOverrideError = yield* Effect.flip(
          threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:managed-create-override-disabled"),
            threadId: managedOverrideThreadId,
            projectId,
            title: "Managed create override disabled",
            modelSelection: storedSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
            initialMessage: {
              messageId: MessageId.make("msg:managed-create-override-disabled"),
              text: "Run on disabled provider via ThreadManagementService",
              attachments: [],
              modelSelection: disallowedSelection,
              preserveThreadModelSelection: true,
            },
          }),
        );
        expect(managedOverrideError).toBeInstanceOf(
          ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
        );
        expect(managedOverrideError).toMatchObject({ projectId, instanceId: codexInstanceId });
        expect(yield* orchestrator.getThreadShell(managedOverrideThreadId)).toBeNull();
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("records interrupted runs in scheduled_task_runs during restart recovery", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const startedAt = "2026-09-09T11:55:00.000Z";
    const createdAt = "2026-09-09T11:00:00.000Z";
    const route = { role: "worker", class: "hard" };
    const strategy = JSON.stringify({ type: "root" });
    const selection = JSON.stringify(storedSelection);

    yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, model_route_json,
          runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, next_run_at, last_run_at, last_run_status,
          last_run_error, run_count
        ) VALUES (
          'task-restart-interrupted',
          'Interrupted on restart',
          'Check status',
          1,
          ${JSON.stringify({ type: "interval", everyMs: 600_000 })},
          ${projectId},
          NULL,
          ${strategy},
          ${selection},
          ${JSON.stringify(route)},
          'full-access',
          'default',
          'user',
          'web',
          ${createdAt},
          ${startedAt},
          NULL,
          ${startedAt},
          'running',
          NULL,
          0
        )
      `;
    yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, model_route_json,
          runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, next_run_at, last_run_at, last_run_status,
          last_run_error, last_run_webhook_delivery_id, run_count
        ) VALUES (
          'task-restart-pending-webhook',
          'Pending webhook on restart',
          'Handle hook',
          1,
          ${JSON.stringify({ type: "webhook" })},
          ${projectId},
          NULL,
          ${strategy},
          ${selection},
          NULL,
          'full-access',
          'default',
          'user',
          'web',
          ${createdAt},
          ${startedAt},
          NULL,
          ${startedAt},
          'running',
          NULL,
          'delivery-running-1',
          0
        )
      `;
    yield* sql`
        INSERT INTO scheduled_task_webhook_pending (
          delivery_id, task_id, coalesce_key, due_at, state, delivery_ids_json, task_json, request_json
        ) VALUES (
          'delivery-running-1',
          'task-restart-pending-webhook',
          'key-1',
          ${Date.parse(startedAt)},
          'running',
          '["delivery-running-1"]',
          '{}',
          '{}'
        )
      `;

    const serviceLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SqlClient.SqlClient, sql),
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(defaultProviders),
          }),
          Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
            spawn: () => Effect.die("unused"),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { runs } = yield* service.listRuns({
        id: "task-restart-interrupted" as never,
      });
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        taskId: "task-restart-interrupted",
        trigger: "scheduled",
        startedAt,
        status: "failed",
        error: "Run was interrupted by a server restart.",
        threadId: null,
        modelRoute: route,
        resolvedModelSelection: null,
        modelRouteFallback: false,
        modelRouteError: null,
      });
      expect(runs[0]?.completedAt).not.toBeNull();

      // A pending running webhook delivery will be retried on restart, so recovery does not double-record it.
      const pendingRuns = yield* service.listRuns({
        id: "task-restart-pending-webhook" as never,
      });
      expect(pendingRuns.runs).toEqual([]);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const waitForTaskRunSpan = <A, E, R>(work: Effect.Effect<A, E, R>, orMissed = false) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "ScheduledTaskService.runTask" ||
            (orMissed && span.name === "ScheduledTaskService.rescheduleMissedRun")
          ) {
            Deferred.doneUnsafe(done, Effect.void);
          }
        };
        return span;
      },
    });
    const result = yield* work.pipe(Effect.withTracer(tracer));
    yield* Deferred.await(done);
    return result;
  });

it.effect.each([
  {
    name: "a Central deadline after restart in Eastern time",
    dueAt: "2026-07-02T14:00:00.000Z",
    central: true,
  },
  {
    name: "a just-past persisted deadline inside grace",
    dueAt: "2026-07-02T13:00:01.000Z",
    central: false,
  },
])("runs $name with strict coordinator routing off", ({ dueAt, central }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", central ? "America/Chicago" : "America/New_York");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    const sql = yield* SqlClient.SqlClient;
    const tick = yield* Ref.make(Effect.void);
    const harness = makeHarness({
      sql,
      settings: { scheduledTaskStrictCoordinatorRouting: false },
      scheduler: Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      }),
    });
    const dueMillis = Date.parse(dueAt);
    yield* TestClock.setTime(dueMillis - 120_000);
    const taskId = yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput({
          threadId: reportHolderId,
          threadMode: "continue",
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
        }),
      );
      if (central) {
        expect(task.nextRunAt).toBe(dueAt);
      } else {
        yield* sql`UPDATE scheduled_tasks SET next_run_at = ${dueAt} WHERE task_id = ${task.id}`;
      }
      return task.id;
    }).pipe(Effect.provide(harness.layer));

    vi.stubEnv("TZ", "America/New_York");
    expect(DateTime.zoneToString(DateTime.zoneMakeLocal())).toBe("America/New_York");
    yield* TestClock.setTime(dueMillis + 60_000);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* waitForTaskRunSpan(yield* Ref.get(tick), true);
      expect(harness.sends).toHaveLength(1);
      expect((yield* service.find(taskId))?.lastRunStatus).toBe("succeeded");
    }).pipe(Effect.provide(Layer.fresh(harness.layer)));
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.live.each([
  {
    name: "action hold without target",
    args: ["--mode", "hold", "--reason", "quota_exhausted", "--detail", "5h window at 98%"],
    strict: true,
    expectedStatus: "held" as const,
    expectedError: "coordinator_hold",
  },
  {
    name: "action hold with ignored target on strict route",
    args: ["--mode", "hold", "--include-target", "--reason", "provider_cooldown"],
    strict: true,
    expectedStatus: "held" as const,
    expectedError: "coordinator_hold",
  },
  {
    name: "allow false with action run",
    args: [
      "--mode",
      "hold",
      "--action",
      "run",
      "--allow",
      "false",
      "--ok",
      "true",
      "--include-target",
      "--reason",
      "policy_hold",
    ],
    strict: true,
    expectedStatus: "held" as const,
    expectedError: "coordinator_hold",
  },
  {
    name: "ok false with action run",
    args: [
      "--mode",
      "hold",
      "--action",
      "run",
      "--allow",
      "true",
      "--ok",
      "false",
      "--include-target",
      "--reason",
      "budget_exceeded",
    ],
    strict: true,
    expectedStatus: "held" as const,
    expectedError: "coordinator_hold",
  },
  {
    name: "unknown action counts as a hold",
    args: [
      "--mode",
      "hold",
      "--action",
      "defer_indefinitely",
      "--allow",
      "true",
      "--ok",
      "true",
      "--omit-reason",
      "--include-target",
    ],
    strict: true,
    expectedStatus: "held" as const,
    expectedError: "coordinator_hold",
  },
  {
    name: "hold with mismatched echo fields never dispatches and records target_unverifiable",
    args: [
      "--mode",
      "hold",
      "--response-run",
      "wrong-fire-key",
      "--include-target",
      "--reason",
      "quota_exhausted",
    ],
    strict: true,
    expectedStatus: "failed" as const,
    expectedError: "target_unverifiable",
  },
])("never dispatches on exit-0 hold ($name)", ({ args, strict, expectedStatus, expectedError }) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      settings: {
        scheduledTaskModelRouteCommand: [process.execPath, FIXTURE_PATH, ...args],
      },
      providers: providersWithExactModel,
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput({
          threadId: reportHolderId,
          threadMode: "continue",
          modelRoute: strict ? { role: "orchestrator", strict: true } : { role: "orchestrator" },
        }),
      );
      const ran = yield* service.runNow({ id: task.id });
      expect(harness.sends).toHaveLength(0);
      expect(harness.launches).toHaveLength(0);
      expect(ran.threadId).toBeNull();
      expect(ran.task.lastRunStatus).toBe(expectedStatus);
      expect(ran.task.modelRouteFallback).toBe(false);
      expect(ran.task.resolvedModelSelection).toBeNull();
      expect(ran.task.modelRouteError).toBe(expectedError);
      if (expectedStatus === "held") {
        expect(ran.task.runCount).toBe(0);
        expect(ran.task.lastRunError).toBeNull();
        expect((yield* service.listRuns({ id: task.id })).runs).toHaveLength(0);
      } else {
        expect(ran.task.lastRunError).toBe("target_unverifiable");
      }
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("keeps a held once-task alive and runs it once after the hold clears", () =>
  Effect.gen(function* () {
    const startMillis = Date.parse("2026-07-02T09:00:00.000Z");
    const runAtMillis = startMillis + 60_000;
    const tick = yield* Ref.make(Effect.void);
    let holdActive = true;

    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") {
          return Effect.die("Expected StandardCommand");
        }
        const taskArg = command.args[command.args.indexOf("--scheduled-task") + 1];
        const runArg = command.args[command.args.indexOf("--run") + 1];
        const roleArg = command.args[command.args.indexOf("--role") + 1];
        const payload = holdActive
          ? {
              action: "hold",
              allow: false,
              ok: false,
              reason: "coordinator_cooldown",
              scheduled_task: taskArg,
              run: runArg,
              role: roleArg,
            }
          : {
              action: "run",
              allow: true,
              ok: true,
              scheduled_task: taskArg,
              run: runArg,
              role: roleArg,
              target: {
                providerInstanceId: exactSelection.instanceId,
                model: exactSelection.model,
                options: exactSelection.options,
              },
            };
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(77),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.die("unused"),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.die("unused"),
            stdin: null as never,
            stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => null as never,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );

    const scheduler = Layer.mock(Scheduler.Scheduler)({
      register: (name, work) =>
        name !== "scheduled-tasks"
          ? Effect.void
          : Effect.context<Effect.Services<typeof work>>().pipe(
              Effect.flatMap((context) =>
                Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
              ),
            ),
    });

    yield* TestClock.setTime(startMillis);
    const harness = makeHarness({
      settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
      providers: providersWithExactModel,
      spawner,
      scheduler,
    });

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput({
          threadId: reportHolderId,
          threadMode: "continue",
          schedule: {
            type: "once",
            runAt: DateTime.formatIso(DateTime.makeUnsafe(runAtMillis)),
          },
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );

      const early = yield* service.runNow({
        id: task.id,
        consumeSchedule: true,
        expectedNextRunAt: task.nextRunAt ?? undefined,
      });
      expect(early).toMatchObject({
        threadId: null,
        task: { lastRunStatus: "held", nextRunAt: task.nextRunAt, runCount: 0 },
      });
      expect(harness.sends).toHaveLength(0);

      yield* TestClock.setTime(runAtMillis);
      yield* waitForTaskRunSpan(yield* Ref.get(tick));

      const afterHold = yield* service.find(task.id);
      expect(afterHold).not.toBeNull();
      expect(afterHold?.enabled).toBe(true);
      expect(afterHold?.lastRunStatus).toBe("held");
      expect(afterHold?.lastRunError).toBeNull();
      expect(afterHold?.runCount).toBe(0);
      expect(afterHold?.modelRouteError).toBe("coordinator_hold");
      expect(afterHold?.nextRunAt).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(runAtMillis + 5 * 60_000)),
      );
      expect(harness.sends).toHaveLength(0);

      // Before retry backoff elapses, ticking does not dispatch.
      yield* TestClock.setTime(runAtMillis + 2 * 60_000);
      yield* yield* Ref.get(tick);
      expect(harness.sends).toHaveLength(0);

      // Hold clears; at retry time it dispatches exactly once and clears nextRunAt.
      holdActive = false;
      yield* TestClock.setTime(runAtMillis + 5 * 60_000);
      yield* waitForTaskRunSpan(yield* Ref.get(tick));

      expect(harness.sends).toHaveLength(1);
      expect(harness.sends[0]?.modelSelection).toEqual(exactSelection);
      const afterClear = yield* service.find(task.id);
      expect(afterClear?.lastRunStatus).toBe("succeeded");
      expect(afterClear?.runCount).toBe(1);
      expect(afterClear?.nextRunAt).toBeNull();
      expect(afterClear?.modelRouteError).toBeNull();

      // Advancing further never runs the once-task a second time.
      yield* TestClock.setTime(runAtMillis + 60 * 60_000);
      yield* yield* Ref.get(tick);
      expect(harness.sends).toHaveLength(1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("defers a held timer without bumping runCount and caps nextRunAt backoff", () =>
  Effect.gen(function* () {
    const startMillis = Date.parse("2026-07-02T10:00:00.000Z");
    const everyMs = 60 * 60_000;
    const tick = yield* Ref.make(Effect.void);
    let holdActive = true;

    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") {
          return Effect.die("Expected StandardCommand");
        }
        const taskArg = command.args[command.args.indexOf("--scheduled-task") + 1];
        const runArg = command.args[command.args.indexOf("--run") + 1];
        const roleArg = command.args[command.args.indexOf("--role") + 1];
        const payload = holdActive
          ? {
              action: "hold",
              allow: false,
              ok: false,
              reason: "coordinator_busy",
              scheduled_task: taskArg,
              run: runArg,
              role: roleArg,
            }
          : {
              action: "run",
              allow: true,
              ok: true,
              scheduled_task: taskArg,
              run: runArg,
              role: roleArg,
              target: {
                providerInstanceId: exactSelection.instanceId,
                model: exactSelection.model,
                options: exactSelection.options,
              },
            };
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(78),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.die("unused"),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.die("unused"),
            stdin: null as never,
            stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => null as never,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );

    const scheduler = Layer.mock(Scheduler.Scheduler)({
      register: (name, work) =>
        name !== "scheduled-tasks"
          ? Effect.void
          : Effect.context<Effect.Services<typeof work>>().pipe(
              Effect.flatMap((context) =>
                Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
              ),
            ),
    });

    yield* TestClock.setTime(startMillis);
    const harness = makeHarness({
      settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
      providers: providersWithExactModel,
      spawner,
      scheduler,
    });

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* makeBaseTaskInput({
          threadId: reportHolderId,
          threadMode: "continue",
          schedule: { type: "interval", everyMs },
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );

      let cursor = startMillis + everyMs;
      const expectedBackoffsMs = [5 * 60_000, 10 * 60_000, 20 * 60_000, 30 * 60_000, 30 * 60_000];
      for (const expectedDelay of expectedBackoffsMs) {
        yield* TestClock.setTime(cursor);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const held = yield* service.find(task.id);
        expect(held?.lastRunStatus).toBe("held");
        expect(held?.lastSucceededAt).toBeNull();
        expect(held?.lastRunError).toBeNull();
        expect(held?.runCount).toBe(0);
        expect(held?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(cursor + expectedDelay)),
        );
        expect(harness.sends).toHaveLength(0);
        cursor += expectedDelay;
      }

      // Hold clears -> runs normally, bumps runCount once, and resumes the 1h interval.
      holdActive = false;
      yield* TestClock.setTime(cursor);
      yield* waitForTaskRunSpan(yield* Ref.get(tick));

      expect(harness.sends).toHaveLength(1);
      const afterClear = yield* service.find(task.id);
      expect(afterClear?.lastRunStatus).toBe("succeeded");
      expect(afterClear?.runCount).toBe(1);
      expect(afterClear?.modelRouteError).toBeNull();
      expect(afterClear?.nextRunAt).toBe(DateTime.formatIso(DateTime.makeUnsafe(cursor + everyMs)));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.live.each([false, true])(
  "defaults strict routing on only for holder-bound coordinator tasks when scheduledTaskStrictCoordinatorRouting is %s",
  (settingEnabled) =>
    Effect.gen(function* () {
      const holderThreadId = ThreadId.make("thread:project-schedule-holder");
      const otherThreadId = ThreadId.make("thread:other-bound-thread");
      const harness = makeHarness({
        settings: {
          scheduledTaskStrictCoordinatorRouting: settingEnabled,
          scheduledTaskModelRouteCommand: [process.execPath, FIXTURE_PATH, "--mode", "nonzero"],
        },
        providers: providersWithExactModel,
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const nowIso = "2026-07-02T00:00:00.000Z";
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, has_custom_title, workspace_root,
            default_model_selection_json, default_thread_env_mode, auto_pull,
            lead_thread_id, schedule_holder_thread_id, favicon_path,
            project_icon_json, scripts_json, tracked_folders_json,
            pinned_at, archived_at, created_at, updated_at, deleted_at
          ) VALUES (
            ${projectId}, 'Coordinator project', 0, '/projects/coord',
            NULL, 'local', 0,
            NULL, ${holderThreadId}, NULL,
            NULL, '[]', '[]',
            NULL, NULL, ${nowIso}, ${nowIso}, NULL
          )
        `;

        const coordinator = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Coordinator task",
            threadId: holderThreadId,
            threadMode: "continue",
            modelRoute: { role: "orchestrator" },
          }),
        );
        const explicitNonStrictCoordinator = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Explicit non-strict coordinator task",
            threadId: holderThreadId,
            threadMode: "continue",
            modelRoute: { role: "orchestrator", strict: false },
          }),
        );
        const reportTask = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Report task on holder",
            threadId: holderThreadId,
            threadMode: "continue",
            modelRoute: { role: "report" },
          }),
        );
        const workerTask = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Worker task on holder",
            threadId: holderThreadId,
            threadMode: "continue",
            modelRoute: { role: "worker" },
          }),
        );
        const nonHolderOrchestrator = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Non-holder orchestrator task",
            threadId: otherThreadId,
            threadMode: "continue",
            modelRoute: { role: "orchestrator" },
          }),
        );
        const pinnedTask = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Pinned task on holder",
            threadId: holderThreadId,
            threadMode: "continue",
          }),
        );

        const ranCoord = yield* service.runNow({ id: coordinator.task.id });
        if (settingEnabled) {
          expect(ranCoord.threadId).toBeNull();
          expect(ranCoord.task.lastRunStatus).toBe("failed");
          expect(ranCoord.task.modelRouteFallback).toBe(false);
          expect(ranCoord.task.modelRouteError).toBe("resolver_failed");
        } else {
          expect(ranCoord.threadId).toBe(holderThreadId);
          expect(ranCoord.task.lastRunStatus).toBe("succeeded");
          expect(ranCoord.task.modelRouteFallback).toBe(true);
          expect(ranCoord.task.modelRouteError).toBe("resolver exited with code 2");
        }

        // Report, worker, non-holder orchestrator, explicit strict:false, and pinned tasks stay unchanged.
        for (const unchanged of [
          explicitNonStrictCoordinator.task,
          reportTask.task,
          workerTask.task,
          nonHolderOrchestrator.task,
        ]) {
          const ran = yield* service.runNow({ id: unchanged.id });
          expect(ran.task.lastRunStatus).toBe("succeeded");
          expect(ran.task.modelRouteFallback).toBe(true);
          expect(ran.task.modelRouteError).toBe("resolver exited with code 2");
        }
        const ranPinned = yield* service.runNow({ id: pinnedTask.task.id });
        expect(ranPinned.threadId).toBe(holderThreadId);
        expect(ranPinned.task.lastRunStatus).toBe("succeeded");
        expect(ranPinned.task.modelRouteFallback).toBeUndefined();
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "fires a due holder-bound orchestrator timer when scheduledTaskStrictCoordinatorRouting is on and strict is unset",
  () =>
    Effect.gen(function* () {
      const startMillis = Date.parse("2026-07-02T10:00:00.000Z");
      const holderThreadId = ThreadId.make("thread:timer-holder");
      const tick = yield* Ref.make(Effect.void);
      const capturedArgvs: Array<ReadonlyArray<string>> = [];
      let holdActive = false;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
          capturedArgvs.push(args);
          const taskArg = args[args.indexOf("--scheduled-task") + 1];
          const runArg = args[args.indexOf("--run") + 1];
          const roleArg = args[args.indexOf("--role") + 1];
          const payload = holdActive
            ? {
                action: "hold",
                allow: false,
                ok: false,
                reason: "quota_exhausted",
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
              }
            : {
                action: "run",
                allow: true,
                ok: true,
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
                target: {
                  providerInstanceId: exactSelection.instanceId,
                  model: exactSelection.model,
                  options: exactSelection.options,
                },
              };
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(91),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      const scheduler = Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      });

      yield* TestClock.setTime(startMillis);
      const harness = makeHarness({
        settings: {
          scheduledTaskStrictCoordinatorRouting: true,
          scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
        },
        providers: providersWithExactModel,
        spawner,
        scheduler,
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(startMillis));
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, has_custom_title, workspace_root,
            default_model_selection_json, default_thread_env_mode, auto_pull,
            lead_thread_id, schedule_holder_thread_id, favicon_path,
            project_icon_json, scripts_json, tracked_folders_json,
            pinned_at, archived_at, created_at, updated_at, deleted_at
          ) VALUES (
            ${projectId}, 'Coordinator project', 0, '/projects/coord',
            NULL, 'local', 0,
            NULL, ${holderThreadId}, NULL,
            NULL, '[]', '[]',
            NULL, NULL, ${nowIso}, ${nowIso}, NULL
          )
        `;

        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Holder timer inheriting strict default",
            threadId: holderThreadId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator" },
          }),
        );
        const [storedRow] = yield* sql<{ model_route_json: string }>`
          SELECT model_route_json FROM scheduled_tasks WHERE task_id = ${task.id}
        `;
        expect(JSON.parse(storedRow!.model_route_json)).toEqual({ role: "orchestrator" });

        // First due fire: strict inherited timer must reserve cleanly, reach resolver, and dispatch.
        yield* TestClock.setTime(startMillis + 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));

        expect(capturedArgvs).toHaveLength(1);
        expect(capturedArgvs[0]).toContain("--project");
        expect(capturedArgvs[0]).toContain("--thread");
        expect(harness.sends).toHaveLength(1);
        expect(harness.sends[0]?.modelSelection).toEqual(exactSelection);
        const afterRun = yield* service.find(task.id);
        expect(afterRun?.lastRunStatus).toBe("succeeded");
        expect(afterRun?.runCount).toBe(1);
        expect(afterRun?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(startMillis + 120_000)),
        );

        // Second due fire under coordinator_hold: inherits strict Hold and defers without dispatching.
        holdActive = true;
        yield* TestClock.setTime(startMillis + 120_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect(harness.sends).toHaveLength(1);
        const afterHold = yield* service.find(task.id);
        expect(afterHold?.lastRunStatus).toBe("held");
        expect(afterHold?.runCount).toBe(1);
        expect(afterHold?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(startMillis + 120_000 + 5 * 60_000)),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "preserves dark-by-default legacy parity when scheduledTaskStrictCoordinatorRouting is off",
  () =>
    Effect.gen(function* () {
      let responseMode: "allow-false-with-target" | "hold-without-target" =
        "allow-false-with-target";
      const capturedArgvs: Array<ReadonlyArray<string>> = [];
      const capturedStderrModes: Array<unknown> = [];

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
          capturedArgvs.push(args);
          capturedStderrModes.push(command.options.stderr);
          if (args.includes("--project") || args.includes("--thread")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(92),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(2)),
                exitStatus: Effect.die("unused"),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.die("unused"),
                stdin: null as never,
                stdout: Stream.empty,
                stderr: Stream.succeed(new TextEncoder().encode("unknown flag\n")),
                all: Stream.empty,
                getInputFd: () => null as never,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          const payload =
            responseMode === "allow-false-with-target"
              ? {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "quota_exhausted",
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                }
              : {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "quota_exhausted",
                };
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(93),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      const harness = makeHarness({
        settings: {
          scheduledTaskModelRouteCommand: ["/usr/local/bin/legacy-router"],
        },
        providers: providersWithExactModel,
        spawner,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            threadId: reportHolderId,
            threadMode: "continue",
            modelRoute: { role: "orchestrator" },
          }),
        );

        // With setting off, allow:false + valid target must select the target like base 858d5426e5f.
        responseMode = "allow-false-with-target";
        const firstRun = yield* service.runNow({ id: task.id });
        expect(firstRun.threadId).toBe(reportHolderId);
        expect(firstRun.task.lastRunStatus).toBe("succeeded");
        expect(firstRun.task.modelRouteFallback).toBe(false);
        expect(firstRun.task.modelRouteError).toBeNull();
        expect(firstRun.task.resolvedModelSelection).toEqual(exactSelection);
        expect(harness.sends).toHaveLength(1);
        expect(harness.sends[0]?.modelSelection).toEqual(exactSelection);
        expect(capturedArgvs[0]).not.toContain("--project");
        expect(capturedArgvs[0]).not.toContain("--thread");
        expect(capturedStderrModes[0]).toBe("ignore");

        // Without target, legacy route falls back to stored model selection rather than holding.
        responseMode = "hold-without-target";
        const secondRun = yield* service.runNow({ id: task.id });
        expect(secondRun.threadId).toBe(reportHolderId);
        expect(secondRun.task.lastRunStatus).toBe("succeeded");
        expect(secondRun.task.modelRouteFallback).toBe(true);
        expect(secondRun.task.modelRouteError).toBe("resolver output missing target");
        expect(secondRun.task.resolvedModelSelection).toBeNull();
        expect(harness.sends).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "recovers an interrupted fixed-time hold retry across restart without dropping the deferred slot",
  () =>
    Effect.gen(function* () {
      const dueAt = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 2, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const dueMillis = DateTime.toEpochMillis(dueAt);
      const slotIso = DateTime.formatIso(DateTime.toUtc(dueAt));
      const tick = yield* Ref.make(Effect.void);
      const retryBlocked = yield* Deferred.make<void>();
      let holdActive = true;
      let blockNext = false;
      const sends: Array<
        Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
      > = [];
      const sql = yield* SqlClient.SqlClient;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1];
            const runArg = args[args.indexOf("--run") + 1];
            const roleArg = args[args.indexOf("--role") + 1];
            if (blockNext) {
              yield* Deferred.succeed(retryBlocked, undefined);
              return yield* Effect.never;
            }
            const payload = holdActive
              ? {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "coordinator_busy",
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                }
              : {
                  action: "run",
                  allow: true,
                  ok: true,
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                };
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(94),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const serviceLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            ManagedPolicy.layerTest(),
            ServerSettings.layerTest({
              scheduledTaskStrictCoordinatorRouting: true,
              scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providersWithExactModel),
            }),
            spawner,
            Layer.mock(Scheduler.Scheduler)({
              register: (name, work) =>
                name !== "scheduled-tasks"
                  ? Effect.void
                  : Effect.context<Effect.Services<typeof work>>().pipe(
                      Effect.flatMap((context) =>
                        Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                      ),
                    ),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  id: threadId,
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                } as never),
              getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
              getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
              sendToThread: (input) => {
                sends.push(input);
                return Effect.succeed({} as never);
              },
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
      );

      yield* TestClock.setTime(dueMillis - 60_000);
      let taskId!: ScheduledTaskId;
      let stuckTick!: Fiber.Fiber<void, never>;

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        taskId = task.id;

        // First hold at 09:00 -> backoff 5m to 09:05.
        yield* TestClock.setTime(dueMillis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect((yield* service.find(taskId))?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(dueMillis + 5 * 60_000)),
        );

        // Second hold at 09:05 -> backoff 10m to 09:15 (past the 10m fixed-time grace window).
        yield* TestClock.setTime(dueMillis + 5 * 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const retryDeadlineIso = DateTime.formatIso(DateTime.makeUnsafe(dueMillis + 15 * 60_000));
        expect((yield* service.find(taskId))?.nextRunAt).toBe(retryDeadlineIso);

        // Retry at 09:15 starts, stamps _strictTimer, and suffers a hard stop before dispatch.
        blockNext = true;
        yield* TestClock.setTime(dueMillis + 15 * 60_000);
        stuckTick = yield* Effect.forkChild(yield* Ref.get(tick));
        yield* Deferred.await(retryBlocked);

        const [stamped] = yield* sql<{ last_run_model_route_json: string }>`
          SELECT last_run_model_route_json FROM scheduled_tasks WHERE task_id = ${taskId}
        `;
        expect(JSON.parse(stamped!.last_run_model_route_json)).toMatchObject({
          role: "orchestrator",
          strict: true,
          _strictTimer: {
            version: 1,
            state: "initial",
            dueAt: retryDeadlineIso,
            slotAt: slotIso,
            holdRetryAt: retryDeadlineIso,
            holdAttempts: 2,
          },
        });
      }).pipe(Effect.provide(serviceLayer));

      // Restart 10s later with hold cleared: must recover and dispatch the deferred slot once.
      blockNext = false;
      holdActive = false;
      yield* TestClock.setTime(dueMillis + 15 * 60_000 + 10_000);
      yield* Effect.gen(function* () {
        const restarted = yield* ScheduledTaskService.ScheduledTaskService;
        yield* yield* Ref.get(tick);
        const settled = yield* restarted.findSettled(taskId);
        expect(sends).toHaveLength(1);
        expect(sends[0]?.modelSelection).toEqual(exactSelection);
        expect(settled?.lastRunStatus).toBe("succeeded");
        expect(settled?.runCount).toBe(1);
        expect(settled?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.toUtc(DateTime.add(dueAt, { days: 1 }))),
        );
      }).pipe(Effect.provide(Layer.fresh(serviceLayer)));
      yield* Fiber.interrupt(stuckTick);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "forks interrupted timer recovery so a hanging recovered dispatch never blocks unrelated due timers",
  () =>
    Effect.gen(function* () {
      const startMillis = Date.parse("2026-07-02T11:00:00.000Z");
      const firstRunBlocked = yield* Deferred.make<void>();
      const recoveryDispatchStarted = yield* Deferred.make<void>();
      const releaseRecoveryDispatch = yield* Deferred.make<void>();
      let phase: "initial" | "restarted" = "initial";
      const taskAId = ScheduledTaskId.make("scheduled-task:hung-recovery-a");
      const taskBId = ScheduledTaskId.make("scheduled-task:healthy-due-b");
      let recoveryCallsForA = 0;
      const sends: Array<
        Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
      > = [];
      const sql = yield* SqlClient.SqlClient;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1];
            const runArg = args[args.indexOf("--run") + 1];
            const roleArg = args[args.indexOf("--role") + 1];
            if (taskArg === taskAId && phase === "initial") {
              yield* Deferred.succeed(firstRunBlocked, undefined);
              return yield* Effect.never;
            }
            if (taskArg === taskAId && phase === "restarted") {
              recoveryCallsForA += 1;
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(95),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(
                new TextEncoder().encode(
                  JSON.stringify({
                    action: "run",
                    allow: true,
                    ok: true,
                    scheduled_task: taskArg,
                    run: runArg,
                    role: roleArg,
                    target: {
                      providerInstanceId: exactSelection.instanceId,
                      model: exactSelection.model,
                      options: exactSelection.options,
                    },
                  }),
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const serviceLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Scheduler.layer,
            ManagedPolicy.layerTest(),
            ServerSettings.layerTest({
              scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providersWithExactModel),
            }),
            spawner,
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  id: threadId,
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                } as never),
              getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
              getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
              sendToThread: (input) =>
                Effect.gen(function* () {
                  sends.push(input);
                  if (input.scheduledTaskId === taskAId && phase === "restarted") {
                    yield* Deferred.succeed(recoveryDispatchStarted, undefined);
                    yield* Deferred.await(releaseRecoveryDispatch);
                  }
                  return {} as never;
                }),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
      );

      yield* TestClock.setTime(startMillis);
      // Phase 1: taskA starts at 11:01 and hard-stops while resolving.
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: taskAId,
            title: "Hung recovered timer",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* TestClock.adjust("61 seconds");
        yield* Deferred.await(firstRunBlocked);
      }).pipe(Effect.provide(serviceLayer));

      // Phase 2: restart service; taskA's recovered dispatch hangs while taskB is due.
      phase = "restarted";
      yield* Effect.gen(function* () {
        const restarted = yield* ScheduledTaskService.ScheduledTaskService;
        yield* restarted.upsert(
          yield* makeBaseTaskInput({
            id: taskBId,
            title: "Unrelated due timer",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        // Advance through multiple scheduler ticks while taskA's recovered dispatch stays hung.
        yield* TestClock.adjust("61 seconds");
        yield* Deferred.await(recoveryDispatchStarted);
        yield* TestClock.adjust("61 seconds");

        // taskB must have dispatched despite taskA's hanging recovery, and taskA must not double-recover.
        expect(sends.some((send) => send.scheduledTaskId === taskBId)).toBe(true);
        expect(recoveryCallsForA).toBe(1);

        // Unblocking taskA lets its recovery finish cleanly.
        yield* Deferred.succeed(releaseRecoveryDispatch, undefined);
        const settledA = yield* restarted.findSettled(taskAId);
        expect(settledA?.lastRunStatus).toBe("succeeded");
        expect(settledA?.runCount).toBe(1);
      }).pipe(Effect.provide(Layer.fresh(serviceLayer)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("disables a strict timer task when a departed thread produces a rejected receipt", () =>
  Effect.gen(function* () {
    const startMillis = Date.parse("2026-07-02T12:00:00.000Z");
    const tick = yield* Ref.make(Effect.void);
    const sql = yield* SqlClient.SqlClient;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const resolverCalls: Array<string> = [];
    const departedTaskId = ScheduledTaskId.make("scheduled-task:strict-departed");
    const departingTaskId = ScheduledTaskId.make("scheduled-task:strict-departing");
    const departedThreadId = ThreadId.make("thread:departed-holder");
    const departingThreadId = ThreadId.make("thread:departing-holder");

    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") {
          return Effect.die("Expected StandardCommand");
        }
        const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
        const taskArg = args[args.indexOf("--scheduled-task") + 1]!;
        const runArg = args[args.indexOf("--run") + 1]!;
        const roleArg = args[args.indexOf("--role") + 1]!;
        resolverCalls.push(taskArg);
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(96),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.die("unused"),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.die("unused"),
            stdin: null as never,
            stdout: Stream.succeed(
              new TextEncoder().encode(
                JSON.stringify({
                  action: "run",
                  allow: true,
                  ok: true,
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                }),
              ),
            ),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => null as never,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );

    const serviceLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          ManagedPolicy.layerTest(),
          ServerSettings.layerTest({
            scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providersWithExactModel),
          }),
          spawner,
          Layer.mock(Scheduler.Scheduler)({
            register: (name, work) =>
              name !== "scheduled-tasks"
                ? Effect.void
                : Effect.context<Effect.Services<typeof work>>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                    ),
                  ),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed({
                id: threadId,
                projectId,
                archivedAt: null,
                deletedAt: null,
              } as never),
            getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
            getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
            sendToThread: (input) =>
              Effect.gen(function* () {
                const state = input.threadId === departedThreadId ? "departed" : "departing";
                yield* receipts
                  .insertIfAbsent({
                    commandId: input.commandId,
                    threadId: input.threadId,
                    commandType: "message.dispatch",
                    status: "rejected",
                    error: `Thread is ${state}.`,
                    acceptedAt: yield* DateTime.now,
                    resultSequence: 0,
                  })
                  .pipe(Effect.orDie);
                return yield* new Orchestrator.OrchestratorThreadMovedError({
                  commandId: input.commandId,
                  threadId: input.threadId,
                  label: "Work laptop",
                  state,
                });
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
      Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
    );

    yield* TestClock.setTime(startMillis);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* makeBaseTaskInput({
          id: departedTaskId,
          threadId: departedThreadId,
          threadMode: "continue",
          schedule: { type: "interval", everyMs: 60_000 },
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );
      yield* service.upsert(
        yield* makeBaseTaskInput({
          id: departingTaskId,
          threadId: departingThreadId,
          threadMode: "continue",
          schedule: { type: "interval", everyMs: 60_000 },
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );

      yield* TestClock.setTime(startMillis + 60_000);
      yield* yield* Ref.get(tick);
      const departed = yield* service.findSettled(departedTaskId);
      const departing = yield* service.findSettled(departingTaskId);

      expect(departed?.enabled).toBe(false);
      expect(departed?.nextRunAt).toBeNull();
      expect(departed?.lastRunStatus).toBe("failed");
      expect(departed?.lastRunError).not.toBe(
        "The original scheduled dispatch could not be verified.",
      );

      expect(departing?.enabled).toBe(true);
      expect(departing?.lastRunStatus).toBe("failed");
      expect(departing?.lastRunError).not.toBe(
        "The original scheduled dispatch could not be verified.",
      );

      // Advancing another interval must NOT re-fire the disabled departed task.
      yield* TestClock.setTime(startMillis + 120_000);
      yield* yield* Ref.get(tick);
      yield* service.findSettled(departingTaskId);
      expect(resolverCalls.filter((id) => id === departedTaskId)).toHaveLength(1);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    Effect.provide(
      CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
  ),
);

it.effect(
  "guards hold writes against intervening schedule edits such as timed-to-webhook or rescheduled timer",
  () =>
    Effect.gen(function* () {
      const startMillis = Date.parse("2026-07-02T13:00:00.000Z");
      const tick = yield* Ref.make(Effect.void);
      const resolverGates = new Map<
        string,
        { readonly started: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      >();
      let holdActive = true;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1]!;
            const runArg = args[args.indexOf("--run") + 1]!;
            const roleArg = args[args.indexOf("--role") + 1]!;
            const gate = resolverGates.get(taskArg);
            if (gate !== undefined) {
              resolverGates.delete(taskArg);
              yield* Deferred.succeed(gate.started, undefined);
              yield* Deferred.await(gate.release);
            }
            const payload = holdActive
              ? {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "coordinator_busy",
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                }
              : {
                  action: "run",
                  allow: true,
                  ok: true,
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                };
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(97),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const scheduler = Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      });

      yield* TestClock.setTime(startMillis);
      const harness = makeHarness({
        settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
        providers: providersWithExactModel,
        spawner,
        scheduler,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Case A: timed task edited to webhook while resolver is pending.
        const timedToWebhook = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Timed then webhook",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        const gateA = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        resolverGates.set(timedToWebhook.task.id, gateA);

        yield* TestClock.setTime(startMillis + 60_000);
        yield* yield* Ref.get(tick);
        yield* Deferred.await(gateA.started);

        // Intervening edit at the exact same TestClock instant converts timed task to webhook.
        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: timedToWebhook.task.id,
            title: "Timed then webhook",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "webhook", signature: null },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* Deferred.succeed(gateA.release, undefined);
        const afterWebhookEdit = yield* service.findSettled(timedToWebhook.task.id);
        expect(afterWebhookEdit?.schedule.type).toBe("webhook");
        expect(afterWebhookEdit?.nextRunAt).toBeNull();
        expect(afterWebhookEdit?.lastRunStatus).not.toBe("running");
        expect(afterWebhookEdit?.lastRunStatus).not.toBe("held");

        // Advancing 10 minutes must never fire the webhook task without a webhook.
        holdActive = false;
        yield* TestClock.setTime(startMillis + 11 * 60_000);
        yield* yield* Ref.get(tick);
        expect(harness.sends).toHaveLength(0);
        expect(harness.launches).toHaveLength(0);

        // Case B: timed task rescheduled to a 2h interval while resolver is pending.
        holdActive = true;
        const rescheduled = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Rescheduled mid-hold",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        const gateB = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        resolverGates.set(rescheduled.task.id, gateB);

        const fireB = startMillis + 12 * 60_000;
        yield* TestClock.setTime(fireB);
        yield* yield* Ref.get(tick);
        yield* Deferred.await(gateB.started);

        const twoHoursMs = 2 * 60 * 60_000;
        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: rescheduled.task.id,
            title: "Rescheduled mid-hold",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: twoHoursMs },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* Deferred.succeed(gateB.release, undefined);
        const afterReschedule = yield* service.findSettled(rescheduled.task.id);
        const expectedTwoHourNext = DateTime.formatIso(DateTime.makeUnsafe(fireB + twoHoursMs));
        expect(afterReschedule?.nextRunAt).toBe(expectedTwoHourNext);
        expect(afterReschedule?.lastRunStatus).not.toBe("running");
        expect(afterReschedule?.lastRunStatus).not.toBe("held");

        // At +5m (where stale Hold would have fired), nothing runs; at +2h it runs cleanly.
        holdActive = false;
        yield* TestClock.setTime(fireB + 5 * 60_000);
        yield* yield* Ref.get(tick);
        expect(harness.sends).toHaveLength(0);

        yield* TestClock.setTime(fireB + twoHoursMs);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect(harness.sends).toHaveLength(1);
        expect((yield* service.find(rescheduled.task.id))?.lastRunStatus).toBe("succeeded");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "gives an on-demand Hold (Run now) its own retry backoff instead of waiting behind a distant weekly nextRunAt",
  () =>
    Effect.gen(function* () {
      // Tuesday 09:00 local -> next Monday 09:00 is 6 days away.
      const tuesdayAtNine = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 7, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const tuesdayMillis = DateTime.toEpochMillis(tuesdayAtNine);
      const nextMondayAtNine = DateTime.add(tuesdayAtNine, { days: 6 });
      const nextMondayIso = DateTime.formatIso(DateTime.toUtc(nextMondayAtNine));
      const tick = yield* Ref.make(Effect.void);
      let holdActive = true;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
          const taskArg = args[args.indexOf("--scheduled-task") + 1];
          const runArg = args[args.indexOf("--run") + 1];
          const roleArg = args[args.indexOf("--role") + 1];
          const payload = holdActive
            ? {
                action: "hold",
                allow: false,
                ok: false,
                reason: "quota_exhausted",
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
              }
            : {
                action: "run",
                allow: true,
                ok: true,
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
                target: {
                  providerInstanceId: exactSelection.instanceId,
                  model: exactSelection.model,
                  options: exactSelection.options,
                },
              };
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(98),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      const scheduler = Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      });

      yield* TestClock.setTime(tuesdayMillis);
      const harness = makeHarness({
        settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
        providers: providersWithExactModel,
        spawner,
        scheduler,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: weekly } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Weekly coordinator task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(weekly.nextRunAt).toBe(nextMondayIso);

        // On-demand Run now held: keeps weekly nextRunAt intact while getting its own 5m retry backoff.
        const ran = yield* service.runNow({ id: weekly.id });
        expect(ran.task.lastRunStatus).toBe("held");
        expect(ran.task.runCount).toBe(0);
        expect(ran.task.nextRunAt).toBe(nextMondayIso);
        expect(harness.sends).toHaveLength(0);

        // Retry 1 at +5m still held -> backs off 10m to +15m without altering weekly nextRunAt.
        yield* TestClock.setTime(tuesdayMillis + 5 * 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const afterRetry1 = yield* service.find(weekly.id);
        expect(afterRetry1?.lastRunStatus).toBe("held");
        expect(afterRetry1?.nextRunAt).toBe(nextMondayIso);

        // Hold clears -> does not fire before +15m, then retries at +15m as manual and keeps Monday nextRunAt.
        holdActive = false;
        yield* TestClock.setTime(tuesdayMillis + 14 * 60_000);
        yield* yield* Ref.get(tick);
        expect(harness.sends).toHaveLength(0);

        yield* TestClock.setTime(tuesdayMillis + 15 * 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect(harness.sends).toHaveLength(1);
        const afterClear = yield* service.find(weekly.id);
        expect(afterClear?.lastRunStatus).toBe("succeeded");
        expect(afterClear?.runCount).toBe(1);
        expect(afterClear?.nextRunAt).toBe(nextMondayIso);
        const { runs } = yield* service.listRuns({ id: weekly.id });
        expect(runs).toHaveLength(1);
        expect(runs[0]?.trigger).toBe("manual");

        // Disabled task run manually while held also retries on its own backoff without enabling.
        holdActive = true;
        const { task: paused } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Paused manual task",
            enabled: false,
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        const pausedHold = yield* service.runNow({ id: paused.id });
        expect(pausedHold.task.lastRunStatus).toBe("held");
        expect(pausedHold.task.enabled).toBe(false);
        expect(pausedHold.task.nextRunAt).toBeNull();

        holdActive = false;
        yield* TestClock.setTime(tuesdayMillis + 20 * 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const pausedCleared = yield* service.find(paused.id);
        expect(pausedCleared?.lastRunStatus).toBe("succeeded");
        expect(pausedCleared?.enabled).toBe(false);
        expect(pausedCleared?.nextRunAt).toBeNull();
        expect(pausedCleared?.runCount).toBe(1);
        expect(harness.sends).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("preserves a one-time task's upcoming nextRunAt when an earlier Run now is held", () =>
  Effect.gen(function* () {
    const startMillis = Date.parse("2026-07-02T13:00:00.000Z"); // 09:00 EDT
    const runAtSoonMillis = startMillis + 4 * 60_000; // 09:04 EDT
    const runAtSoonIso = DateTime.formatIso(DateTime.makeUnsafe(runAtSoonMillis));
    const runAtLaterMillis = startMillis + 10 * 60_000; // 09:10 EDT
    const runAtLaterIso = DateTime.formatIso(DateTime.makeUnsafe(runAtLaterMillis));
    const tick = yield* Ref.make(Effect.void);
    let holdActive = true;

    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") {
          return Effect.die("Expected StandardCommand");
        }
        const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
        const taskArg = args[args.indexOf("--scheduled-task") + 1];
        const runArg = args[args.indexOf("--run") + 1];
        const roleArg = args[args.indexOf("--role") + 1];
        const payload = holdActive
          ? {
              action: "hold",
              allow: false,
              ok: false,
              reason: "quota_exhausted",
              scheduled_task: taskArg,
              run: runArg,
              role: roleArg,
            }
          : {
              action: "run",
              allow: true,
              ok: true,
              scheduled_task: taskArg,
              run: runArg,
              role: roleArg,
              target: {
                providerInstanceId: exactSelection.instanceId,
                model: exactSelection.model,
                options: exactSelection.options,
              },
            };
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(100),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.die("unused"),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.die("unused"),
            stdin: null as never,
            stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => null as never,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );

    const scheduler = Layer.mock(Scheduler.Scheduler)({
      register: (name, work) =>
        name !== "scheduled-tasks"
          ? Effect.void
          : Effect.context<Effect.Services<typeof work>>().pipe(
              Effect.flatMap((context) =>
                Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
              ),
            ),
    });

    yield* TestClock.setTime(startMillis);
    const harness = makeHarness({
      settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
      providers: providersWithExactModel,
      spawner,
      scheduler,
    });

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;

      // Case A: one-time 09:04 task, Run now at 09:00 is Held -> must keep nextRunAt at 09:04, not 09:05.
      const { task: soonOnce } = yield* service.upsert(
        yield* makeBaseTaskInput({
          title: "One-time 09:04",
          threadId: reportHolderId,
          threadMode: "continue",
          schedule: { type: "once", runAt: runAtSoonIso },
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );
      const soonHold = yield* service.runNow({ id: soonOnce.id });
      expect(soonHold.task.lastRunStatus).toBe("held");
      expect(soonHold.task.runCount).toBe(0);
      expect(soonHold.task.nextRunAt).toBe(runAtSoonIso);

      // Case B: one-time 09:10 task, Run now at 09:00 is Held -> keeps 09:10, manual retry at 09:05 succeeds without losing 09:10.
      const { task: laterOnce } = yield* service.upsert(
        yield* makeBaseTaskInput({
          title: "One-time 09:10",
          threadId: reportHolderId,
          threadMode: "continue",
          schedule: { type: "once", runAt: runAtLaterIso },
          modelRoute: { role: "orchestrator", strict: true },
        }),
      );
      const laterHold = yield* service.runNow({ id: laterOnce.id });
      expect(laterHold.task.lastRunStatus).toBe("held");
      expect(laterHold.task.nextRunAt).toBe(runAtLaterIso);

      // Hold clears: at 09:04 the scheduled one-time occurrence fires cleanly.
      holdActive = false;
      yield* TestClock.setTime(runAtSoonMillis);
      yield* waitForTaskRunSpan(yield* Ref.get(tick));
      const soonAfterScheduled = yield* service.find(soonOnce.id);
      expect(soonAfterScheduled?.lastRunStatus).toBe("succeeded");
      expect(soonAfterScheduled?.runCount).toBe(1);
      expect(soonAfterScheduled?.nextRunAt).toBeNull();
      expect((yield* service.listRuns({ id: soonOnce.id })).runs[0]?.trigger).toBe("scheduled");

      // At 09:05 the manual hold retry for the 09:10 task fires and leaves 09:10 scheduled.
      yield* TestClock.setTime(startMillis + 5 * 60_000);
      yield* waitForTaskRunSpan(yield* Ref.get(tick));
      const laterAfterManualRetry = yield* service.find(laterOnce.id);
      expect(laterAfterManualRetry?.lastRunStatus).toBe("succeeded");
      expect(laterAfterManualRetry?.runCount).toBe(1);
      expect(laterAfterManualRetry?.nextRunAt).toBe(runAtLaterIso);
      expect((yield* service.listRuns({ id: laterOnce.id })).runs[0]?.trigger).toBe("manual");

      // At 09:10 the scheduled occurrence for the 09:10 task still fires.
      yield* TestClock.setTime(runAtLaterMillis);
      yield* waitForTaskRunSpan(yield* Ref.get(tick));
      const laterAfterScheduled = yield* service.find(laterOnce.id);
      expect(laterAfterScheduled?.lastRunStatus).toBe("succeeded");
      expect(laterAfterScheduled?.runCount).toBe(2);
      expect(laterAfterScheduled?.nextRunAt).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "restores normal nextRunAt when cancelling a held weekly task's Hold via route change",
  () =>
    Effect.gen(function* () {
      // Monday 09:00 local -> next Monday 09:00 is 7 days away.
      const mondayAtNine = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 6, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const mondayMillis = DateTime.toEpochMillis(mondayAtNine);
      const nextMondayIso = DateTime.formatIso(
        DateTime.toUtc(DateTime.add(mondayAtNine, { days: 7 })),
      );
      const tick = yield* Ref.make(Effect.void);
      let holdActive = true;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
          const taskArg = args[args.indexOf("--scheduled-task") + 1];
          const runArg = args[args.indexOf("--run") + 1];
          const roleArg = args[args.indexOf("--role") + 1];
          const payload = holdActive
            ? {
                action: "hold",
                allow: false,
                ok: false,
                reason: "quota_exhausted",
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
              }
            : {
                action: "run",
                allow: true,
                ok: true,
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
                target: {
                  providerInstanceId: exactSelection.instanceId,
                  model: exactSelection.model,
                  options: exactSelection.options,
                },
              };
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(101),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      const scheduler = Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      });

      yield* TestClock.setTime(mondayMillis - 60_000);
      const harness = makeHarness({
        settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
        providers: providersWithExactModel,
        spawner,
        scheduler,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: weekly } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Weekly Monday coordinator task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );

        // Monday 09:00 scheduled occurrence gets Held -> 5m retry deadline at 09:05.
        yield* TestClock.setTime(mondayMillis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const held = yield* service.find(weekly.id);
        expect(held?.lastRunStatus).toBe("held");
        expect(held?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(mondayMillis + 5 * 60_000)),
        );

        // At Monday 09:01, changing the route cancels the Hold and must restore next Monday 09:00.
        yield* TestClock.setTime(mondayMillis + 60_000);
        const { task: edited } = yield* service.upsert(
          yield* makeBaseTaskInput({
            id: weekly.id,
            title: "Weekly Monday coordinator task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
            modelRoute: { role: "worker", strict: false },
          }),
        );
        expect(edited.nextRunAt).toBe(nextMondayIso);

        // At Monday 09:05 (the cancelled Hold retry deadline), the weekly task must NOT fire early.
        holdActive = false;
        yield* TestClock.setTime(mondayMillis + 5 * 60_000);
        yield* yield* Ref.get(tick);
        expect(harness.sends).toHaveLength(0);

        // At next Monday 09:00, it runs normally.
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.add(mondayAtNine, { days: 7 })));
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect(harness.sends).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "agrees between live scheduler and restart recovery when a daily Hold crosses into the next daily slot",
  () =>
    Effect.gen(function* () {
      const day1AtNine = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 2, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const day2AtNine = DateTime.add(day1AtNine, { days: 1 });
      const day3AtNine = DateTime.add(day1AtNine, { days: 2 });
      const day1Millis = DateTime.toEpochMillis(day1AtNine);
      const day2Millis = DateTime.toEpochMillis(day2AtNine);
      const day2Iso = DateTime.formatIso(DateTime.toUtc(day2AtNine));
      const day3Iso = DateTime.formatIso(DateTime.toUtc(day3AtNine));
      const tick = yield* Ref.make(Effect.void);
      const retryBlocked = yield* Deferred.make<void>();
      let holdActive = true;
      let blockNext = false;
      const sends: Array<
        Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
      > = [];
      const sql = yield* SqlClient.SqlClient;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1];
            const runArg = args[args.indexOf("--run") + 1];
            const roleArg = args[args.indexOf("--role") + 1];
            if (blockNext) {
              yield* Deferred.succeed(retryBlocked, undefined);
              return yield* Effect.never;
            }
            const payload = holdActive
              ? {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "coordinator_busy",
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                }
              : {
                  action: "run",
                  allow: true,
                  ok: true,
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                };
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(103),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const serviceLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            ManagedPolicy.layerTest(),
            ServerSettings.layerTest({
              scheduledTaskStrictCoordinatorRouting: true,
              scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providersWithExactModel),
            }),
            spawner,
            Layer.mock(Scheduler.Scheduler)({
              register: (name, work) =>
                name !== "scheduled-tasks"
                  ? Effect.void
                  : Effect.context<Effect.Services<typeof work>>().pipe(
                      Effect.flatMap((context) =>
                        Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                      ),
                    ),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  id: threadId,
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                } as never),
              getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
              getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
              sendToThread: (input) => {
                sends.push(input);
                return Effect.succeed({} as never);
              },
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
      );

      yield* TestClock.setTime(day1Millis - 60_000);
      let taskId!: ScheduledTaskId;
      let stuckTick!: Fiber.Fiber<void, never>;

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Daily long-hold task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        taskId = task.id;

        // Day 1 09:00 -> Held (backoff 5m to 09:05).
        yield* TestClock.setTime(day1Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect((yield* service.find(taskId))?.lastRunStatus).toBe("held");

        // Holding right before Day 2 09:00 caps nextRunAt at Day 2 09:00 instead of overshooting it.
        yield* TestClock.setTime(day2Millis - 3 * 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect((yield* service.find(taskId))?.nextRunAt).toBe(day2Iso);

        // Server is offline across Day 2 09:00 and wakes at Day 2 09:05 (inside Day 2 09:00's 10m grace period).
        // Live scheduler starts an attempt and suffers a hard stop before dispatch.
        blockNext = true;
        yield* TestClock.setTime(day2Millis + 5 * 60_000);
        stuckTick = yield* Effect.forkChild(yield* Ref.get(tick));
        yield* Deferred.await(retryBlocked);

        // Live scheduler must have resolved the fresh Day 2 09:00 slot (not the expired Day 1 09:00 Hold).
        const [stamped] = yield* sql<{ last_run_model_route_json: string }>`
          SELECT last_run_model_route_json FROM scheduled_tasks WHERE task_id = ${taskId}
        `;
        expect(JSON.parse(stamped!.last_run_model_route_json)).toMatchObject({
          _strictTimer: {
            slotAt: day2Iso,
          },
        });
      }).pipe(Effect.provide(serviceLayer));

      // Restart 10s later with hold cleared: recovery must agree with live scheduler and dispatch Day 2 09:00.
      blockNext = false;
      holdActive = false;
      yield* TestClock.setTime(day2Millis + 5 * 60_000 + 10_000);
      yield* Effect.gen(function* () {
        const restarted = yield* ScheduledTaskService.ScheduledTaskService;
        yield* yield* Ref.get(tick);
        const settled = yield* restarted.findSettled(taskId);
        expect(sends).toHaveLength(1);
        expect(settled?.lastRunStatus).toBe("succeeded");
        expect(settled?.runCount).toBe(1);
        expect(settled?.nextRunAt).toBe(day3Iso);
      }).pipe(Effect.provide(Layer.fresh(serviceLayer)));
      yield* Fiber.interrupt(stuckTick);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "manual hold retry spanning a scheduled deadline preserves the scheduled fixed-time and interval occurrences",
  () =>
    Effect.gen(function* () {
      const fixedAtNineOhFive = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 6, hour: 9, minute: 5, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const fixedDueMillis = DateTime.toEpochMillis(fixedAtNineOhFive);
      const fixedDueIso = DateTime.formatIso(DateTime.toUtc(fixedAtNineOhFive));
      const tomorrowFixedIso = DateTime.formatIso(
        DateTime.toUtc(DateTime.add(fixedAtNineOhFive, { days: 1 })),
      );
      const tick = yield* Ref.make(Effect.void);
      let holdActive = true;
      let advanceResolverMs = 0;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1];
            const runArg = args[args.indexOf("--run") + 1];
            const roleArg = args[args.indexOf("--role") + 1];
            if (advanceResolverMs > 0) {
              const delta = advanceResolverMs;
              advanceResolverMs = 0;
              yield* TestClock.adjust(`${delta} millis`);
            }
            const payload = holdActive
              ? {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "quota_exhausted",
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                }
              : {
                  action: "run",
                  allow: true,
                  ok: true,
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                };
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(104),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const scheduler = Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      });

      // Setting is OFF; explicit strict: true tasks still use manual hold retry.
      yield* TestClock.setTime(fixedDueMillis - 5 * 60_000 - 1_000); // 08:59:59
      const harness = makeHarness({
        settings: {
          scheduledTaskStrictCoordinatorRouting: false,
          scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
        },
        providers: providersWithExactModel,
        spawner,
        scheduler,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Case 1: daily 09:05 task; Run now at 08:59:59 is held (retryAt 09:04:59).
        const { task: fixedTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Daily 09:05 strict task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:05" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(fixedTask.nextRunAt).toBe(fixedDueIso);

        const heldFixed = yield* service.runNow({ id: fixedTask.id });
        expect(heldFixed.task.lastRunStatus).toBe("held");
        expect(heldFixed.task.nextRunAt).toBe(fixedDueIso);

        // At 09:04:59 the manual hold retry starts and finishes at 09:05:01 (spanning 09:05).
        holdActive = false;
        advanceResolverMs = 2_000;
        yield* TestClock.setTime(fixedDueMillis - 1_000); // 09:04:59
        yield* waitForTaskRunSpan(yield* Ref.get(tick));

        const fixedAfterManualRetry = yield* service.find(fixedTask.id);
        expect(fixedAfterManualRetry?.lastRunStatus).toBe("succeeded");
        expect(fixedAfterManualRetry?.runCount).toBe(1);
        expect(fixedAfterManualRetry?.nextRunAt).toBe(fixedDueIso);

        // Next tick at 09:05:01 must still fire the 09:05 scheduled slot.
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const fixedAfterScheduled = yield* service.find(fixedTask.id);
        expect(fixedAfterScheduled?.lastRunStatus).toBe("succeeded");
        expect(fixedAfterScheduled?.runCount).toBe(2);
        expect(fixedAfterScheduled?.nextRunAt).toBe(tomorrowFixedIso);
        const fixedRuns = (yield* service.listRuns({ id: fixedTask.id })).runs;
        expect(fixedRuns.map((run) => run.trigger)).toEqual(["scheduled", "manual"]);

        // Case 2: 10m interval task due at 09:10; Run now at 09:04:59 is held (retryAt 09:09:59).
        const intervalStartMillis = fixedDueMillis - 5 * 60_000; // 09:00
        const intervalDueMillis = fixedDueMillis + 5 * 60_000; // 09:10
        const intervalDueIso = DateTime.formatIso(DateTime.makeUnsafe(intervalDueMillis));
        yield* TestClock.setTime(intervalStartMillis);
        const { task: intervalTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Interval 09:10 strict task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 10 * 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(intervalTask.nextRunAt).toBe(intervalDueIso);

        holdActive = true;
        yield* TestClock.setTime(intervalDueMillis - 5 * 60_000 - 1_000); // 09:04:59
        const heldInterval = yield* service.runNow({ id: intervalTask.id });
        expect(heldInterval.task.lastRunStatus).toBe("held");
        expect(heldInterval.task.nextRunAt).toBe(intervalDueIso);

        // At 09:09:59 the manual hold retry starts and finishes at 09:10:01 (spanning 09:10).
        holdActive = false;
        advanceResolverMs = 2_000;
        yield* TestClock.setTime(intervalDueMillis - 1_000); // 09:09:59
        yield* waitForTaskRunSpan(yield* Ref.get(tick));

        const intervalAfterManualRetry = yield* service.find(intervalTask.id);
        expect(intervalAfterManualRetry?.lastRunStatus).toBe("succeeded");
        expect(intervalAfterManualRetry?.runCount).toBe(1);
        expect(intervalAfterManualRetry?.nextRunAt).toBe(intervalDueIso);

        // Next tick at 09:10:01 must still fire the 09:10 scheduled interval occurrence.
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const intervalAfterScheduled = yield* service.find(intervalTask.id);
        expect(intervalAfterScheduled?.lastRunStatus).toBe("succeeded");
        expect(intervalAfterScheduled?.runCount).toBe(2);
        const intervalRuns = (yield* service.listRuns({ id: intervalTask.id })).runs;
        expect(intervalRuns.map((run) => run.trigger)).toEqual(["scheduled", "manual"]);

        // Case 3: daily 09:05 task held by Run now; pressing Run now again at 09:04:59 spans 09:05.
        yield* TestClock.setTime(fixedDueMillis - 5 * 60_000 - 1_000); // 08:59:59
        const { task: runNowRetryTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Daily 09:05 strict Run now retry task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:05" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(runNowRetryTask.nextRunAt).toBe(fixedDueIso);

        holdActive = true;
        const heldForRunNow = yield* service.runNow({ id: runNowRetryTask.id });
        expect(heldForRunNow.task.lastRunStatus).toBe("held");
        expect(heldForRunNow.task.nextRunAt).toBe(fixedDueIso);

        holdActive = false;
        advanceResolverMs = 2_000;
        yield* TestClock.setTime(fixedDueMillis - 1_000); // 09:04:59
        const retriedViaRunNow = yield* service.runNow({ id: runNowRetryTask.id });
        expect(retriedViaRunNow.task.lastRunStatus).toBe("succeeded");
        expect(retriedViaRunNow.task.runCount).toBe(1);
        expect(retriedViaRunNow.task.nextRunAt).toBe(fixedDueIso);

        // Next tick at 09:05:01 must still fire the 09:05 scheduled slot.
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const runNowRetryAfterScheduled = yield* service.find(runNowRetryTask.id);
        expect(runNowRetryAfterScheduled?.lastRunStatus).toBe("succeeded");
        expect(runNowRetryAfterScheduled?.runCount).toBe(2);
        expect(runNowRetryAfterScheduled?.nextRunAt).toBe(tomorrowFixedIso);
        const runNowRetryRuns = (yield* service.listRuns({ id: runNowRetryTask.id })).runs;
        expect(runNowRetryRuns.map((run) => run.trigger)).toEqual(["scheduled", "manual"]);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "moves a non-strict fixed-time slot to the new zone when scheduledTaskStrictCoordinatorRouting is on",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("TZ", "America/New_York");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const sql = yield* SqlClient.SqlClient;
      const tick = yield* Ref.make(Effect.void);
      const harness = makeHarness({
        sql,
        settings: { scheduledTaskStrictCoordinatorRouting: true },
        scheduler: Layer.mock(Scheduler.Scheduler)({
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                  ),
                ),
        }),
      });
      // 2026-01-15 is standard time: 09:00 America/New_York = 14:00Z.
      const dueAt = "2026-01-15T14:00:00.000Z";
      const dueMillis = Date.parse(dueAt);
      yield* TestClock.setTime(dueMillis - 120_000);
      const { plainId, nonStrictId } = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: plain } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Plain daily 09:00 task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
          }),
        );
        const { task: nonStrict } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Non-strict routed daily 09:00 task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "worker" },
          }),
        );
        expect(plain.nextRunAt).toBe(dueAt);
        expect(nonStrict.nextRunAt).toBe(dueAt);
        return { plainId: plain.id, nonStrictId: nonStrict.id };
      }).pipe(Effect.provide(harness.layer));

      // Host zone shifts to America/Chicago (09:00 CST = 15:00Z); restart at 14:05Z, before the slot in the new zone.
      vi.stubEnv("TZ", "America/Chicago");
      expect(DateTime.zoneToString(DateTime.zoneMakeLocal())).toBe("America/Chicago");
      yield* TestClock.setTime(dueMillis + 5 * 60_000);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* yield* Ref.get(tick);
        for (const id of [plainId, nonStrictId]) {
          const moved = yield* service.findSettled(id);
          expect(moved?.runCount).toBe(0);
          expect(moved?.nextRunAt).toBe("2026-01-15T15:00:00.000Z");
        }
        expect(harness.sends).toHaveLength(0);

        yield* TestClock.setTime(dueMillis + 60 * 60_000);
        yield* yield* Ref.get(tick);
        const plainAfter = yield* service.findSettled(plainId);
        const nonStrictAfter = yield* service.findSettled(nonStrictId);
        expect(plainAfter?.lastRunStatus).toBe("succeeded");
        expect(plainAfter?.runCount).toBe(1);
        expect(nonStrictAfter?.lastRunStatus).toBe("succeeded");
        expect(nonStrictAfter?.runCount).toBe(1);
        expect(harness.sends).toHaveLength(2);
      }).pipe(Effect.provide(Layer.fresh(harness.layer)));
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "moves an explicit strict fixed-time slot to the new zone when scheduledTaskStrictCoordinatorRouting is off",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("TZ", "America/New_York");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const sql = yield* SqlClient.SqlClient;
      const tick = yield* Ref.make(Effect.void);
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
          const taskArg = args[args.indexOf("--scheduled-task") + 1];
          const runArg = args[args.indexOf("--run") + 1];
          const roleArg = args[args.indexOf("--role") + 1];
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(107),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(
                new TextEncoder().encode(
                  JSON.stringify({
                    action: "run",
                    allow: true,
                    ok: true,
                    scheduled_task: taskArg,
                    run: runArg,
                    role: roleArg,
                    target: {
                      providerInstanceId: exactSelection.instanceId,
                      model: exactSelection.model,
                      options: exactSelection.options,
                    },
                  }),
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );
      const harness = makeHarness({
        sql,
        settings: {
          scheduledTaskStrictCoordinatorRouting: false,
          scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
        },
        providers: providersWithExactModel,
        spawner,
        scheduler: Layer.mock(Scheduler.Scheduler)({
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                  ),
                ),
        }),
      });
      // 2026-01-15 is standard time: 09:00 America/New_York = 14:00Z.
      const dueAt = "2026-01-15T14:00:00.000Z";
      const dueMillis = Date.parse(dueAt);
      yield* TestClock.setTime(dueMillis - 120_000);
      const strictId = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: strictTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Explicit strict daily 09:00 task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(strictTask.nextRunAt).toBe(dueAt);
        return strictTask.id;
      }).pipe(Effect.provide(harness.layer));

      // Host zone shifts to America/Chicago (09:00 CST = 15:00Z); restart at 14:05Z, before the slot in the new zone.
      vi.stubEnv("TZ", "America/Chicago");
      expect(DateTime.zoneToString(DateTime.zoneMakeLocal())).toBe("America/Chicago");
      yield* TestClock.setTime(dueMillis + 5 * 60_000);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* yield* Ref.get(tick);
        const moved = yield* service.findSettled(strictId);
        expect(moved?.runCount).toBe(0);
        expect(moved?.nextRunAt).toBe("2026-01-15T15:00:00.000Z");
        expect(harness.sends).toHaveLength(0);

        yield* TestClock.setTime(dueMillis + 60 * 60_000);
        yield* yield* Ref.get(tick);
        const strictAfter = yield* service.findSettled(strictId);
        expect(strictAfter?.lastRunStatus).toBe("succeeded");
        expect(strictAfter?.lastRunError).toBeNull();
        expect(strictAfter?.runCount).toBe(1);
        expect(harness.sends).toHaveLength(1);
      }).pipe(Effect.provide(Layer.fresh(harness.layer)));
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "preserves held status and _hold state when a title-only edit races a held retry's resolver call",
  () =>
    Effect.gen(function* () {
      const day1AtNine = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 6, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const day2AtNine = DateTime.add(day1AtNine, { days: 1 });
      const day3AtNine = DateTime.add(day1AtNine, { days: 2 });
      const day1Millis = DateTime.toEpochMillis(day1AtNine);
      const day2Millis = DateTime.toEpochMillis(day2AtNine);
      const day2Iso = DateTime.formatIso(DateTime.toUtc(day2AtNine));
      const day3Iso = DateTime.formatIso(DateTime.toUtc(day3AtNine));
      const retryDeadlineMillis = day2Millis + 15 * 60_000; // 09:15 (past 10m grace of 09:00)
      const retryDeadlineIso = DateTime.formatIso(DateTime.makeUnsafe(retryDeadlineMillis));

      const sql = yield* SqlClient.SqlClient;
      const tick = yield* Ref.make(Effect.void);
      let holdActive = false;
      let gate: {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null = null;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1];
            const runArg = args[args.indexOf("--run") + 1];
            const roleArg = args[args.indexOf("--role") + 1];
            if (gate !== null) {
              const activeGate = gate;
              gate = null;
              yield* Deferred.succeed(activeGate.started, undefined);
              yield* Deferred.await(activeGate.release);
            }
            const payload = holdActive
              ? {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "coordinator_busy",
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                }
              : {
                  action: "run",
                  allow: true,
                  ok: true,
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                };
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(105),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const scheduler = Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      });

      yield* TestClock.setTime(day1Millis - 60_000);
      const harness = makeHarness({
        sql,
        settings: {
          scheduledTaskStrictCoordinatorRouting: true,
          scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
        },
        providers: providersWithExactModel,
        spawner,
        scheduler,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Daily coordinator check",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );

        // Day 1 09:00 succeeds so scheduled_task_runs has a prior succeeded row.
        yield* TestClock.setTime(day1Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect((yield* service.find(task.id))?.lastRunStatus).toBe("succeeded");
        expect((yield* service.find(task.id))?.runCount).toBe(1);

        // Day 2 09:00 (slot S) -> hold 1 (retry at 09:05).
        holdActive = true;
        yield* TestClock.setTime(day2Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const firstHold = yield* service.find(task.id);
        expect(firstHold?.lastRunStatus).toBe("held");

        // A host zone change moves slots, but a held run keeps its retry time.
        vi.stubEnv("TZ", "Asia/Tokyo");
        yield* yield* Ref.get(tick);
        const afterZoneChange = yield* service.find(task.id);
        vi.unstubAllEnvs();
        expect(afterZoneChange?.lastRunStatus).toBe("held");
        expect(afterZoneChange?.nextRunAt).toBe(firstHold?.nextRunAt);

        // Day 2 09:05 -> hold 2 (retry at 09:15, past 09:00's 10m grace window).
        yield* TestClock.setTime(day2Millis + 5 * 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect((yield* service.find(task.id))?.nextRunAt).toBe(retryDeadlineIso);

        // Day 2 09:15 -> held retry blocks in resolver while a title-only edit lands.
        const retryGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        gate = retryGate;
        yield* TestClock.setTime(retryDeadlineMillis);
        yield* yield* Ref.get(tick);
        yield* Deferred.await(retryGate.started);

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: task.id,
            title: "Renamed daily coordinator check",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* Deferred.succeed(retryGate.release, undefined);

        const afterEdit = yield* service.findSettled(task.id);
        expect(afterEdit?.title).toBe("Renamed daily coordinator check");
        expect(afterEdit?.lastRunStatus).toBe("held");
        expect(afterEdit?.nextRunAt).toBe(retryDeadlineIso);
        const [rawAfterEdit] = yield* sql<{ last_run_model_route_json: string | null }>`
          SELECT last_run_model_route_json FROM scheduled_tasks WHERE task_id = ${task.id}
        `;
        expect(JSON.parse(rawAfterEdit!.last_run_model_route_json!)).toMatchObject({
          _hold: {
            version: 1,
            attempts: 2,
            retryAt: retryDeadlineIso,
            slotAt: day2Iso,
          },
        });

        // Hold clears: next tick at 09:15:05 must run slot S instead of marking it missed.
        holdActive = false;
        yield* TestClock.setTime(retryDeadlineMillis + 5_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        const afterClear = yield* service.find(task.id);
        expect(afterClear?.lastRunStatus).toBe("succeeded");
        expect(afterClear?.lastRunError).toBeNull();
        expect(afterClear?.runCount).toBe(2);
        expect(afterClear?.nextRunAt).toBe(day3Iso);
        expect(harness.sends).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "keeps a hold cancelled when a route change A -> B -> A races a held retry's resolver call",
  () =>
    Effect.gen(function* () {
      const day1AtNine = DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 6, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const day2AtNine = DateTime.add(day1AtNine, { days: 1 });
      const day3AtNine = DateTime.add(day1AtNine, { days: 2 });
      const day1Millis = DateTime.toEpochMillis(day1AtNine);
      const day2Millis = DateTime.toEpochMillis(day2AtNine);
      const day3Iso = DateTime.formatIso(DateTime.toUtc(day3AtNine));
      const retryDeadlineMillis = day2Millis + 15 * 60_000; // 09:15 (past 10m grace of 09:00)
      const retryDeadlineIso = DateTime.formatIso(DateTime.makeUnsafe(retryDeadlineMillis));

      const sql = yield* SqlClient.SqlClient;
      const tick = yield* Ref.make(Effect.void);
      let holdActive = false;
      let gate: {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null = null;

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1];
            const runArg = args[args.indexOf("--run") + 1];
            const roleArg = args[args.indexOf("--role") + 1];
            if (gate !== null) {
              const activeGate = gate;
              gate = null;
              yield* Deferred.succeed(activeGate.started, undefined);
              yield* Deferred.await(activeGate.release);
            }
            const payload = holdActive
              ? {
                  action: "hold",
                  allow: false,
                  ok: false,
                  reason: "coordinator_busy",
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                }
              : {
                  action: "run",
                  allow: true,
                  ok: true,
                  scheduled_task: taskArg,
                  run: runArg,
                  role: roleArg,
                  target: {
                    providerInstanceId: exactSelection.instanceId,
                    model: exactSelection.model,
                    options: exactSelection.options,
                  },
                };
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(108),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const scheduler = Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
              ),
      });

      yield* TestClock.setTime(day1Millis - 60_000);
      const harness = makeHarness({
        sql,
        settings: {
          scheduledTaskStrictCoordinatorRouting: true,
          scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
        },
        providers: providersWithExactModel,
        spawner,
        scheduler,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Daily coordinator check",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );

        // Day 1 09:00 succeeds so scheduled_task_runs has a prior succeeded row.
        yield* TestClock.setTime(day1Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect((yield* service.find(task.id))?.runCount).toBe(1);

        // Day 2 09:00 -> hold 1 (retry at 09:05), then hold 2 (retry at 09:15).
        holdActive = true;
        yield* TestClock.setTime(day2Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        yield* TestClock.setTime(day2Millis + 5 * 60_000);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect((yield* service.find(task.id))?.nextRunAt).toBe(retryDeadlineIso);

        // Day 2 09:15 -> held retry blocks in resolver while route changes A -> B -> A.
        const retryGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        gate = retryGate;
        yield* TestClock.setTime(retryDeadlineMillis);
        yield* yield* Ref.get(tick);
        yield* Deferred.await(retryGate.started);

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: task.id,
            title: "Daily coordinator check",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "worker", strict: true },
          }),
        );
        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: task.id,
            title: "Daily coordinator check",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* Deferred.succeed(retryGate.release, undefined);

        const afterEdit = yield* service.findSettled(task.id);
        expect(afterEdit?.lastRunStatus).toBe("succeeded");
        expect(afterEdit?.nextRunAt).toBe(day3Iso);

        // Hold clears: next tick at 09:15:05 must NOT dispatch the cancelled Day 2 slot.
        holdActive = false;
        yield* TestClock.setTime(retryDeadlineMillis + 5_000);
        yield* yield* Ref.get(tick);
        const afterClear = yield* service.findSettled(task.id);
        expect(afterClear?.lastRunStatus).toBe("succeeded");
        expect(afterClear?.runCount).toBe(1);
        expect(afterClear?.nextRunAt).toBe(day3Iso);
        expect(harness.sends).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "rejects a strict timer recovery completion write after the webhook delivery identity changes",
  () =>
    Effect.gen(function* () {
      const startIso = "2026-07-02T12:00:00.000Z";
      const startMillis = Date.parse(startIso);
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const tick = yield* Ref.make(Effect.void);
      const sends: Array<
        Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
      > = [];
      let receiptLookupGate: {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null = null;

      const gatedSql = new Proxy(sql, {
        apply(target, thisArg, argArray) {
          const statement = Reflect.apply(target, thisArg, argArray) as Effect.Effect<
            ReadonlyArray<unknown>,
            SqlError.SqlError
          >;
          const strings = argArray[0];
          const queryText = Array.isArray(strings) ? strings.join(" ") : "";
          if (!queryText.includes("FROM orchestration_command_receipts")) {
            return statement;
          }
          if (receiptLookupGate === null) return statement;
          const activeGate = receiptLookupGate;
          receiptLookupGate = null;
          return Effect.gen(function* () {
            yield* Deferred.succeed(activeGate.started, undefined);
            yield* Deferred.await(activeGate.release);
            return yield* statement;
          });
        },
      });

      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("Expected StandardCommand");
            }
            const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
            const taskArg = args[args.indexOf("--scheduled-task") + 1];
            const runArg = args[args.indexOf("--run") + 1];
            const roleArg = args[args.indexOf("--role") + 1];
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(110),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(
                new TextEncoder().encode(
                  JSON.stringify({
                    action: "run",
                    allow: true,
                    ok: true,
                    scheduled_task: taskArg,
                    run: runArg,
                    role: roleArg,
                    target: {
                      providerInstanceId: exactSelection.instanceId,
                      model: exactSelection.model,
                      options: exactSelection.options,
                    },
                  }),
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      );

      const serviceLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            ManagedPolicy.layerTest(),
            ServerSettings.layerTest({
              scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
              scheduledTaskStrictCoordinatorRouting: true,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providersWithExactModel),
            }),
            spawner,
            Layer.mock(Scheduler.Scheduler)({
              register: (name, work) =>
                name !== "scheduled-tasks"
                  ? Effect.void
                  : Effect.context<Effect.Services<typeof work>>().pipe(
                      Effect.flatMap((context) =>
                        Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                      ),
                    ),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  id: threadId,
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                } as never),
              getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
              getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
              sendToThread: (input) =>
                Effect.gen(function* () {
                  sends.push(input);
                  yield* baseReceipts
                    .insertIfAbsent({
                      commandId: input.commandId,
                      threadId: input.threadId,
                      commandType: "message.dispatch",
                      status: "accepted",
                      error: null,
                      acceptedAt: yield* DateTime.now,
                      resultSequence: 1,
                    })
                    .pipe(Effect.orDie);
                  return {} as never;
                }),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, gatedSql)),
        Layer.fresh,
      );

      yield* TestClock.setTime(startMillis - 60_000);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Strict timer recovery webhook identity race",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );

        yield* sql`
          CREATE TEMP TRIGGER fail_timer_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* TestClock.setTime(startMillis);
        yield* waitForTaskRunSpan(yield* Ref.get(tick));
        expect(sends).toHaveLength(1);
        yield* sql`DROP TRIGGER temp.fail_timer_finish`;

        const receiptGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        receiptLookupGate = receiptGate;
        const recoveryDone = yield* Deferred.make<void>();
        const recoveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                Deferred.doneUnsafe(recoveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* (yield* Ref.get(tick)).pipe(Effect.withTracer(recoveryTracer));
        yield* Deferred.await(receiptGate.started);

        // Change only delivery identity so the timer marker and timestamp predicates still match.
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_webhook_delivery_id = 'superseding-webhook'
          WHERE task_id = ${task.id}
        `;
        yield* Deferred.succeed(receiptGate.release, undefined);
        yield* Deferred.await(recoveryDone);

        const [afterRecoveryRow] = yield* sql<{
          last_run_status: string;
          last_run_at: string | null;
          last_run_webhook_delivery_id: string | null;
          run_count: number;
        }>`
          SELECT last_run_status, last_run_at, last_run_webhook_delivery_id, run_count
          FROM scheduled_tasks
          WHERE task_id = ${task.id}
        `;
        expect(afterRecoveryRow).toEqual({
          last_run_status: "running",
          last_run_at: startIso,
          last_run_webhook_delivery_id: "superseding-webhook",
          run_count: 0,
        });
        expect((yield* service.listRuns({ id: task.id })).runs).toEqual([]);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

const runTickAndAwaitRecovery = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let started = false;
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (options.name === "ScheduledTaskService.recoverInterruptedTimer") {
          started = true;
        }
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
            Deferred.doneUnsafe(done, Effect.void);
          }
        };
        return span;
      },
    });
    const result = yield* work.pipe(Effect.withTracer(tracer));
    if (started) yield* Deferred.await(done);
    return { result, started };
  });

function makeManualRecoveryHarness(options: {
  readonly sql: SqlClient.SqlClient;
  readonly baseReceipts: CommandReceiptStore.CommandReceiptStoreV2Shape;
  readonly strictCoordinatorRouting?: boolean;
}) {
  return Effect.gen(function* () {
    const tick = yield* Ref.make(Effect.void);
    const sends: Array<
      Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
    > = [];
    const launches: Array<
      Parameters<ThreadLaunchService.ThreadLaunchService["Service"]["launch"]>[0]
    > = [];
    const threadProjects = new Map<ThreadId, ProjectId>();
    const deletedThreads = new Set<ThreadId>();
    let launchCounter = 0;
    const controls = {
      holdActive: false,
      advanceResolverMs: 0,
      launchMode: "accept" as "accept" | "accept_then_fail" | "fail",
      sendMode: "accept" as "accept" | "fail",
      failReceiptAfterLaunch: false,
      failNextReceiptLookup: false,
      routerGate: null as {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null,
      receiptLookupGate: null as {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null,
      sendGate: null as {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null,
    };

    const gatedSql = new Proxy(options.sql, {
      apply(target, thisArg, argArray) {
        const statement = Reflect.apply(target, thisArg, argArray) as Effect.Effect<
          ReadonlyArray<unknown>,
          SqlError.SqlError
        >;
        const strings = argArray[0];
        const queryText = Array.isArray(strings) ? strings.join(" ") : "";
        if (!queryText.includes("FROM orchestration_command_receipts")) {
          return statement;
        }
        if (controls.failNextReceiptLookup) {
          controls.failNextReceiptLookup = false;
          return options.sql`SELECT * FROM synthetic_missing_receipt_table`;
        }
        if (controls.receiptLookupGate === null) return statement;
        const activeGate = controls.receiptLookupGate;
        controls.receiptLookupGate = null;
        return Effect.gen(function* () {
          yield* Deferred.succeed(activeGate.started, undefined);
          yield* Deferred.await(activeGate.release);
          return yield* statement;
        });
      },
    });

    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") {
            return yield* Effect.die("Expected StandardCommand");
          }
          const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
          const taskArg = args[args.indexOf("--scheduled-task") + 1];
          const runArg = args[args.indexOf("--run") + 1];
          const roleArg = args[args.indexOf("--role") + 1];
          if (controls.routerGate !== null) {
            const activeGate = controls.routerGate;
            controls.routerGate = null;
            yield* Deferred.succeed(activeGate.started, undefined);
            yield* Deferred.await(activeGate.release);
          }
          if (controls.advanceResolverMs > 0) {
            const ms = controls.advanceResolverMs;
            controls.advanceResolverMs = 0;
            yield* TestClock.adjust(ms);
          }
          const payload = controls.holdActive
            ? {
                action: "hold",
                allow: false,
                ok: true,
                reason: "quota_exhausted",
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
              }
            : {
                action: "run",
                allow: true,
                ok: true,
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
                target: {
                  providerInstanceId: exactSelection.instanceId,
                  model: exactSelection.model,
                  options: exactSelection.options,
                },
              };
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(111),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.die("unused"),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.die("unused"),
            stdin: null as never,
            stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => null as never,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    );

    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          ManagedPolicy.layerTest(),
          ServerSettings.layerTest({
            scheduledTaskModelRouteCommand: ["/usr/local/bin/router"],
            ...(options.strictCoordinatorRouting === true
              ? { scheduledTaskStrictCoordinatorRouting: true }
              : {}),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providersWithExactModel),
          }),
          spawner,
          Layer.mock(Scheduler.Scheduler)({
            register: (name, work) =>
              name !== "scheduled-tasks"
                ? Effect.void
                : Effect.context<Effect.Services<typeof work>>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(tick, work.pipe(Effect.provideContext(context), Effect.orDie)),
                    ),
                  ),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
            launch: (input) =>
              Effect.gen(function* () {
                launches.push(input);
                if (controls.launchMode === "fail") {
                  return yield* Effect.fail(new Error("synthetic launch error") as never);
                }
                const threadId = ThreadId.make(`thread:manual-launched-${++launchCounter}`);
                threadProjects.set(threadId, input.projectId);
                yield* options.baseReceipts
                  .insertIfAbsent({
                    commandId: input.commandId,
                    threadId,
                    commandType: "thread.create",
                    status: "accepted",
                    error: null,
                    acceptedAt: yield* DateTime.now,
                    resultSequence: 1,
                  })
                  .pipe(Effect.orDie);
                if (controls.launchMode === "accept_then_fail") {
                  if (controls.failReceiptAfterLaunch) {
                    controls.failReceiptAfterLaunch = false;
                    controls.failNextReceiptLookup = true;
                  }
                  return yield* Effect.fail(new Error("lost launch reply") as never);
                }
                return { threadId, resumed: false } as never;
              }),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed({
                id: threadId,
                projectId: threadProjects.get(threadId) ?? projectId,
                archivedAt: null,
                deletedAt: deletedThreads.has(threadId)
                  ? DateTime.makeUnsafe("2026-07-02T12:00:00.000Z")
                  : null,
              } as never),
            getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
            getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
            sendToThread: (input) =>
              Effect.gen(function* () {
                if (controls.sendGate !== null) {
                  const activeGate = controls.sendGate;
                  controls.sendGate = null;
                  yield* Deferred.succeed(activeGate.started, undefined);
                  yield* Deferred.await(activeGate.release);
                }
                sends.push(input);
                if (controls.sendMode === "fail") {
                  return yield* Effect.fail(new Error("synthetic send error") as never);
                }
                yield* options.baseReceipts
                  .insertIfAbsent({
                    commandId: input.commandId,
                    threadId: input.threadId,
                    commandType: "message.dispatch",
                    status: "accepted",
                    error: null,
                    acceptedAt: yield* DateTime.now,
                    resultSequence: 1,
                  })
                  .pipe(Effect.orDie);
                return {} as never;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
      Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, gatedSql)),
      Layer.fresh,
    );

    return { layer, tick, sends, launches, threadProjects, deletedThreads, controls };
  });
}

it.effect(
  "reconciles manual strict runs on poll after finishOccurrence errors for reusable, new_thread, held-retry, and unaccepted runs",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("TZ", "America/New_York");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Case 1: reusable continue mode, launch accepted receipt but reply lost and reconcile failed
        // before binding; plain poll recovery reconciles outcome without binding a thread.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:00:00.000Z"));
        const { task: continueTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Manual strict continue recovery",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        const continueErr = yield* service.runNow({ id: continueTask.id }).pipe(Effect.flip);
        expect(continueErr.message).toBe("Could not run schedule task.");
        const continueRunning = yield* service.find(continueTask.id);
        expect(continueRunning?.lastRunStatus).toBe("running");
        expect(continueRunning?.threadId).toBeNull();

        harness.controls.launchMode = "accept";
        const continuePoll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(continuePoll.started).toBe(true);
        const continueRecovered = yield* service.find(continueTask.id);
        expect(continueRecovered?.lastRunStatus).toBe("succeeded");
        expect(continueRecovered?.runCount).toBe(1);
        expect(continueRecovered?.threadId).toBeNull();
        const continueRuns = (yield* service.listRuns({ id: continueTask.id })).runs;
        expect(continueRuns).toHaveLength(1);
        expect(continueRuns[0]?.trigger).toBe("manual");
        expect(continueRuns[0]?.status).toBe("succeeded");
        expect(continueRuns[0]?.threadId).toBe("thread:manual-launched-1");
        yield* service.delete({ id: continueTask.id });

        // Case 2: new_thread mode reconciles on poll and keeps threadId null.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:02:00.000Z"));
        const { task: newThreadTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Manual strict new_thread recovery",
            threadId: null,
            threadMode: "new_thread",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* sql`
          CREATE TEMP TRIGGER fail_manual_new_thread_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        const newThreadErr = yield* service.runNow({ id: newThreadTask.id }).pipe(Effect.flip);
        expect(newThreadErr.message).toBe("Could not record schedule task run.");
        yield* sql`DROP TRIGGER temp.fail_manual_new_thread_finish`;

        yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        const newThreadRecovered = yield* service.find(newThreadTask.id);
        expect(newThreadRecovered?.lastRunStatus).toBe("succeeded");
        expect(newThreadRecovered?.runCount).toBe(1);
        expect(newThreadRecovered?.threadId).toBeNull();
        yield* service.delete({ id: newThreadTask.id });

        // Case 3: R1 manual hold retry spanning a scheduled deadline preserves nextRunAt on recovery
        // so the 09:05 scheduled slot still fires instead of being skipped to tomorrow.
        const fixedDueMillis = Date.parse("2026-07-02T13:05:00.000Z"); // 09:05 EDT
        const fixedDueIso = DateTime.formatIso(DateTime.makeUnsafe(fixedDueMillis));
        const tomorrowFixedIso = DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse("2026-07-03T13:05:00.000Z")),
        );
        yield* TestClock.setTime(fixedDueMillis - 5 * 60_000 - 1_000); // 08:59:59 EDT
        const { task: heldTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Manual hold retry recovery preserves nextRunAt",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:05" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(heldTask.nextRunAt).toBe(fixedDueIso);
        harness.controls.holdActive = true;
        const held = yield* service.runNow({ id: heldTask.id });
        expect(held.task.lastRunStatus).toBe("held");
        expect(held.task.nextRunAt).toBe(fixedDueIso);

        harness.controls.holdActive = false;
        harness.controls.advanceResolverMs = 2_000;
        yield* sql`
          CREATE TEMP TRIGGER fail_manual_hold_retry_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* TestClock.setTime(fixedDueMillis - 1_000); // 09:04:59 -> advances to 09:05:01
        yield* waitForTaskRunSpan(yield* Ref.get(harness.tick));
        yield* sql`DROP TRIGGER temp.fail_manual_hold_retry_finish`;
        expect((yield* service.find(heldTask.id))?.lastRunStatus).toBe("running");

        const heldPoll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(heldPoll.started).toBe(true);
        let heldSettled = yield* service.findSettled(heldTask.id);
        if (heldSettled?.runCount === 1) {
          expect(heldSettled.nextRunAt).toBe(fixedDueIso);
          yield* waitForTaskRunSpan(yield* Ref.get(harness.tick));
          heldSettled = yield* service.findSettled(heldTask.id);
        }
        expect(heldSettled?.lastRunStatus).toBe("succeeded");
        expect(heldSettled?.runCount).toBe(2);
        expect(heldSettled?.nextRunAt).toBe(tomorrowFixedIso);
        const heldRuns = (yield* service.listRuns({ id: heldTask.id })).runs;
        expect(heldRuns.map((run) => run.trigger)).toEqual(["scheduled", "manual"]);
        yield* service.delete({ id: heldTask.id });

        // Case 4: unaccepted manual strict dispatch whose finishOccurrence fails reconciles to failed.
        yield* TestClock.setTime(Date.parse("2026-07-02T14:00:00.000Z"));
        const { task: failedTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Manual strict unaccepted finish failure",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.sendMode = "fail";
        yield* sql`
          CREATE TEMP TRIGGER fail_manual_unaccepted_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        const unacceptedErr = yield* service.runNow({ id: failedTask.id }).pipe(Effect.flip);
        expect(unacceptedErr.message).toBe("Could not record schedule task run.");
        yield* sql`DROP TRIGGER temp.fail_manual_unaccepted_finish`;
        harness.controls.sendMode = "accept";

        yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        const failedRecovered = yield* service.find(failedTask.id);
        expect(failedRecovered?.lastRunStatus).toBe("failed");
        expect(failedRecovered?.lastRunError).toBe(
          "The original scheduled dispatch could not be verified.",
        );
        expect(failedRecovered?.lastSucceededAt).toBeNull();
        expect(failedRecovered?.runCount).toBe(1);
        const failedRuns = (yield* service.listRuns({ id: failedTask.id })).runs;
        expect(failedRuns).toHaveLength(1);
        expect(failedRuns[0]?.trigger).toBe("manual");
        expect(failedRuns[0]?.status).toBe("failed");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "does not bind or rebind a thread during manual strict poll recovery after unbindThread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Case 1: task started bound to reportHolderId; finishOccurrence fails; user unbinds before poll.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:00:00.000Z"));
        const { task: boundTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Bound then unbound before recovery",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* sql`
          CREATE TEMP TRIGGER fail_bound_unbind_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* service.runNow({ id: boundTask.id }).pipe(Effect.flip);
        yield* sql`DROP TRIGGER temp.fail_bound_unbind_finish`;

        const { task: unboundFromBound } = yield* service.upsert(
          yield* makeBaseTaskInput({
            id: boundTask.id,
            title: "Bound then unbound before recovery",
            threadId: null,
            unbindThread: true,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(unboundFromBound.threadId).toBeNull();

        yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        const recoveredBound = yield* service.find(boundTask.id);
        expect(recoveredBound?.lastRunStatus).toBe("succeeded");
        expect(recoveredBound?.runCount).toBe(1);
        expect(recoveredBound?.threadId).toBeNull();
        yield* service.delete({ id: boundTask.id });

        // Case 2: task started unbound, launch bound the new thread, finishOccurrence failed,
        // user explicitly unbound before poll.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:01:00.000Z"));
        const { task: launchedTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Unbound launched then unbound before recovery",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* sql`
          CREATE TEMP TRIGGER fail_launched_unbind_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* service.runNow({ id: launchedTask.id }).pipe(Effect.flip);
        yield* sql`DROP TRIGGER temp.fail_launched_unbind_finish`;
        expect((yield* service.find(launchedTask.id))?.threadId).toBe("thread:manual-launched-1");

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: launchedTask.id,
            title: "Unbound launched then unbound before recovery",
            threadId: null,
            unbindThread: true,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect((yield* service.find(launchedTask.id))?.threadId).toBeNull();

        yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        const recoveredLaunched = yield* service.find(launchedTask.id);
        expect(recoveredLaunched?.lastRunStatus).toBe("succeeded");
        expect(recoveredLaunched?.runCount).toBe(1);
        expect(recoveredLaunched?.threadId).toBeNull();
        yield* service.delete({ id: launchedTask.id });

        // Case 3: concurrent CAS race — task started unbound, launch accepted without binding,
        // user calls unbindThread while recovery is paused between its initial read and write.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:02:00.000Z"));
        const { task: raceTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Concurrent unbind during recovery CAS",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        yield* service.runNow({ id: raceTask.id }).pipe(Effect.flip);
        harness.controls.launchMode = "accept";
        expect((yield* service.find(raceTask.id))?.threadId).toBeNull();

        const receiptGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.receiptLookupGate = receiptGate;
        let recoveryStarted = false;
        const recoveryDone = yield* Deferred.make<void>();
        const recoveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "ScheduledTaskService.recoverInterruptedTimer") {
              recoveryStarted = true;
            }
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                Deferred.doneUnsafe(recoveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* (yield* Ref.get(harness.tick)).pipe(Effect.withTracer(recoveryTracer));
        expect(recoveryStarted).toBe(true);
        yield* Deferred.await(receiptGate.started);

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: raceTask.id,
            title: "Concurrent unbind during recovery CAS",
            threadId: null,
            unbindThread: true,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* Deferred.succeed(receiptGate.release, undefined);
        yield* Deferred.await(recoveryDone);

        const recoveredRace = yield* service.find(raceTask.id);
        expect(recoveredRace?.lastRunStatus).toBe("succeeded");
        expect(recoveredRace?.runCount).toBe(1);
        expect(recoveredRace?.threadId).toBeNull();
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "does not bind a thread during manual strict poll recovery after the task moves projects",
  () =>
    Effect.gen(function* () {
      const otherProjectId = ProjectId.make("mcp:moved-destination");
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Case 1: unbound task moves P1 -> P2 before poll recovery.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:00:00.000Z"));
        const { task: movedTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Project move before manual recovery",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        yield* service.runNow({ id: movedTask.id }).pipe(Effect.flip);
        harness.controls.launchMode = "accept";

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: movedTask.id,
            title: "Project move before manual recovery",
            projectId: otherProjectId,
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );

        yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        const recoveredMoved = yield* service.find(movedTask.id);
        expect(recoveredMoved?.lastRunStatus).toBe("succeeded");
        expect(recoveredMoved?.runCount).toBe(1);
        expect(recoveredMoved?.projectId).toBe(otherProjectId);
        expect(recoveredMoved?.threadId).toBeNull();
        yield* service.delete({ id: movedTask.id });

        // Case 2: A -> B -> A project move before poll recovery must still refuse to bind.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:01:00.000Z"));
        const { task: abaTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "A-B-A project move before manual recovery",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        yield* service.runNow({ id: abaTask.id }).pipe(Effect.flip);
        harness.controls.launchMode = "accept";

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: abaTask.id,
            title: "A-B-A project move before manual recovery",
            projectId: otherProjectId,
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: abaTask.id,
            title: "A-B-A project move before manual recovery",
            projectId,
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );

        yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        const recoveredAba = yield* service.find(abaTask.id);
        expect(recoveredAba?.lastRunStatus).toBe("succeeded");
        expect(recoveredAba?.runCount).toBe(1);
        expect(recoveredAba?.projectId).toBe(projectId);
        expect(recoveredAba?.threadId).toBeNull();
        yield* service.delete({ id: abaTask.id });

        // Case 3: concurrent CAS race — task moves projects while recovery is paused in receipt lookup.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:02:00.000Z"));
        const { task: raceMoveTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Concurrent project move during recovery CAS",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        yield* service.runNow({ id: raceMoveTask.id }).pipe(Effect.flip);
        harness.controls.launchMode = "accept";

        const receiptGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.receiptLookupGate = receiptGate;
        let recoveryStarted = false;
        const recoveryDone = yield* Deferred.make<void>();
        const recoveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "ScheduledTaskService.recoverInterruptedTimer") {
              recoveryStarted = true;
            }
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                Deferred.doneUnsafe(recoveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* (yield* Ref.get(harness.tick)).pipe(Effect.withTracer(recoveryTracer));
        expect(recoveryStarted).toBe(true);
        yield* Deferred.await(receiptGate.started);

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: raceMoveTask.id,
            title: "Concurrent project move during recovery CAS",
            projectId: otherProjectId,
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* Deferred.succeed(receiptGate.release, undefined);
        yield* Deferred.await(recoveryDone);

        const recoveredRaceMove = yield* service.find(raceMoveTask.id);
        expect(recoveredRaceMove?.lastRunStatus).toBe("succeeded");
        expect(recoveredRaceMove?.runCount).toBe(1);
        expect(recoveredRaceMove?.projectId).toBe(otherProjectId);
        expect(recoveredRaceMove?.threadId).toBeNull();
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "guards manual strict poll recovery by run identity against superseding webhooks and non-null thread changes",
  () =>
    Effect.gen(function* () {
      const startIso = "2026-07-02T12:00:00.000Z";
      const startMillis = Date.parse(startIso);
      const otherThreadId = ThreadId.make("thread:explicit-other");
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });
      harness.threadProjects.set(otherThreadId, projectId);

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Case 1: superseding webhook claims the task at the exact same timestamp while manual recovery
        // is paused between read and write.
        yield* TestClock.setTime(startMillis);
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Manual recovery same-timestamp webhook race",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* sql`
          CREATE TEMP TRIGGER fail_manual_webhook_race_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* service.runNow({ id: task.id }).pipe(Effect.flip);
        expect(harness.sends).toHaveLength(1);
        yield* sql`DROP TRIGGER temp.fail_manual_webhook_race_finish`;

        const { task: webhookTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            id: task.id,
            title: "Manual recovery same-timestamp webhook race",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: null },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(webhookTask.webhook).toBeDefined();

        const receiptGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.receiptLookupGate = receiptGate;
        let recoveryStarted = false;
        const recoveryDone = yield* Deferred.make<void>();
        const recoveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "ScheduledTaskService.recoverInterruptedTimer") {
              recoveryStarted = true;
            }
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                Deferred.doneUnsafe(recoveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* (yield* Ref.get(harness.tick)).pipe(Effect.withTracer(recoveryTracer));
        expect(recoveryStarted).toBe(true);
        yield* Deferred.await(receiptGate.started);

        const webhookGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.routerGate = webhookGate;
        const webhookDeliveryDone = yield* Deferred.make<void>();
        const webhookDeliveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.runWebhookDelivery") {
                Deferred.doneUnsafe(webhookDeliveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        const received = yield* service
          .triggerWebhook({
            hookId: webhookTask.id,
            token: webhookTask.webhook!.path.split("/").at(-1)!,
            method: "POST",
            path: webhookTask.webhook!.path,
            query: "",
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode("{}"),
            bodyText: "{}",
            relayDeliveryId: "webhook-same-timestamp",
          })
          .pipe(Effect.withTracer(webhookDeliveryTracer));
        expect(received).toMatchObject({ _tag: "accepted", outcome: "accepted" });
        if (received._tag !== "accepted") {
          return yield* Effect.die("Expected accepted webhook delivery");
        }
        yield* Deferred.await(webhookGate.started);

        yield* Deferred.succeed(receiptGate.release, undefined);
        yield* Deferred.await(recoveryDone);

        const [afterRecoveryRow] = yield* sql<{
          last_run_status: string;
          last_run_at: string | null;
          last_run_webhook_delivery_id: string | null;
          run_count: number;
        }>`
          SELECT last_run_status, last_run_at, last_run_webhook_delivery_id, run_count
          FROM scheduled_tasks
          WHERE task_id = ${task.id}
        `;
        expect(afterRecoveryRow).toEqual({
          last_run_status: "running",
          last_run_at: startIso,
          last_run_webhook_delivery_id: received.deliveryId,
          run_count: 0,
        });
        expect((yield* service.listRuns({ id: task.id })).runs).toEqual([]);

        yield* Deferred.succeed(webhookGate.release, undefined);
        yield* Deferred.await(webhookDeliveryDone);

        const afterWebhook = yield* service.find(task.id);
        expect(afterWebhook?.lastRunStatus).toBe("succeeded");
        expect(afterWebhook?.runCount).toBe(1);
        expect(harness.sends).toHaveLength(2);
        const { runs } = yield* service.listRuns({ id: task.id });
        expect(runs).toHaveLength(1);
        expect(runs[0]?.trigger).toBe("webhook");

        // Case 2: task started unbound, user bound another thread before recovery; recovery must keep it.
        yield* TestClock.setTime(startMillis + 60_000);
        const { task: reboundTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Bound to another thread before recovery",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        yield* service.runNow({ id: reboundTask.id }).pipe(Effect.flip);
        harness.controls.launchMode = "accept";

        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: reboundTask.id,
            title: "Bound to another thread before recovery",
            threadId: otherThreadId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        const recoveredRebound = yield* service.find(reboundTask.id);
        expect(recoveredRebound?.lastRunStatus).toBe("succeeded");
        expect(recoveredRebound?.runCount).toBe(1);
        expect(recoveredRebound?.threadId).toBe(otherThreadId);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "does not let a stale timer recovery entry for T1 complete, resend, or evict a later timer run T2",
  () =>
    Effect.gen(function* () {
      const t1Iso = "2026-07-02T12:00:00.000Z";
      const t1Millis = Date.parse(t1Iso);
      const t2Iso = "2026-07-02T12:01:00.000Z";
      const t2Millis = Date.parse(t2Iso);
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({
        sql,
        baseReceipts,
        strictCoordinatorRouting: true,
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Part 1: row.last_run_at !== startedAtIso guard — recovery entry for T1 while the row
        // shows a later run T2 must not complete or resend.
        yield* TestClock.setTime(t1Millis - 60_000);
        const { task: earlyGuardTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Strict timer T1 vs T2 early guard",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* sql`
          CREATE TEMP TRIGGER fail_timer_t1_early
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* TestClock.setTime(t1Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(harness.tick));
        expect(harness.sends).toHaveLength(1);
        yield* sql`DROP TRIGGER temp.fail_timer_t1_early`;

        // Advance the row to a newer running occurrence T2 before the poll runs T1's recovery.
        yield* TestClock.setTime(t2Millis);
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_at = ${t2Iso},
              next_run_at = ${t2Iso},
              last_run_status = 'running'
          WHERE task_id = ${earlyGuardTask.id}
        `;
        const earlyPoll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(earlyPoll.started).toBe(true);

        const [earlyRow] = yield* sql<{
          last_run_status: string;
          last_run_at: string | null;
          run_count: number;
        }>`
          SELECT last_run_status, last_run_at, run_count
          FROM scheduled_tasks
          WHERE task_id = ${earlyGuardTask.id}
        `;
        expect(earlyRow).toEqual({
          last_run_status: "running",
          last_run_at: t2Iso,
          run_count: 0,
        });
        expect(harness.sends).toHaveLength(1);
        expect((yield* service.listRuns({ id: earlyGuardTask.id })).runs).toEqual([]);
        yield* service.delete({ id: earlyGuardTask.id });

        // Part 2: entries.get(id) !== pending guard — when T1's in-flight recovery finishes after T2
        // has replaced the interruptedTimers entry, it must not complete T2 or evict T2's recovery entry.
        yield* TestClock.setTime(t1Millis - 60_000);
        const { task: evictionGuardTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Strict timer T1 vs T2 eviction guard",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        yield* sql`
          CREATE TEMP TRIGGER fail_timer_t1_evict
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* TestClock.setTime(t1Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(harness.tick));
        expect(harness.sends).toHaveLength(2);
        yield* sql`DROP TRIGGER temp.fail_timer_t1_evict`;

        const t1Gate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.receiptLookupGate = t1Gate;
        const t1RecoveryDone = yield* Deferred.make<void>();
        const t1Tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                Deferred.doneUnsafe(t1RecoveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* (yield* Ref.get(harness.tick)).pipe(Effect.withTracer(t1Tracer));
        yield* Deferred.await(t1Gate.started);

        // While T1 recovery is paused, transition the row so T2 runs at t2 and fails finishOccurrence,
        // replacing the interruptedTimers entry for this task with pending T2.
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed'
          WHERE task_id = ${evictionGuardTask.id}
        `;
        yield* service.setEnabled({ id: evictionGuardTask.id, enabled: false });
        yield* service.setEnabled({ id: evictionGuardTask.id, enabled: true });
        yield* sql`
          CREATE TEMP TRIGGER fail_timer_t2_evict
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* TestClock.setTime(t2Millis);
        yield* waitForTaskRunSpan(yield* Ref.get(harness.tick));
        expect(harness.sends).toHaveLength(3);
        yield* sql`DROP TRIGGER temp.fail_timer_t2_evict`;

        // Release stale T1 recovery: it must neither complete T2 nor delete T2's recovery entry.
        yield* Deferred.succeed(t1Gate.release, undefined);
        yield* Deferred.await(t1RecoveryDone);
        // Let the forked recovery fiber run its synchronous interruptedTimers/recoveringTimers cleanup.
        yield* Effect.yieldNow;

        const [afterT1Row] = yield* sql<{
          last_run_status: string;
          last_run_at: string | null;
          run_count: number;
        }>`
          SELECT last_run_status, last_run_at, run_count
          FROM scheduled_tasks
          WHERE task_id = ${evictionGuardTask.id}
        `;
        expect(afterT1Row).toEqual({
          last_run_status: "running",
          last_run_at: t2Iso,
          run_count: 0,
        });
        expect(harness.sends).toHaveLength(3);

        // Next poll must still have T2 queued and reconcile T2 without resending.
        const t2Poll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(t2Poll.started).toBe(true);
        const afterT2 = yield* service.find(evictionGuardTask.id);
        expect(afterT2?.lastRunStatus).toBe("failed");
        expect(afterT2?.lastRunAt).toBe(t2Iso);
        expect(afterT2?.runCount).toBe(1);
        expect(harness.sends).toHaveLength(3);
        const { runs } = yield* service.listRuns({ id: evictionGuardTask.id });
        expect(runs).toHaveLength(1);
        expect(runs[0]?.startedAt).toBe(t2Iso);
        expect(runs[0]?.status).toBe("failed");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "does not let a stale manual recovery complete a deleted-and-recreated replacement task at the same timestamp",
  () =>
    Effect.gen(function* () {
      const createIso = "2026-07-02T11:59:00.000Z";
      const runIso = "2026-07-02T12:00:00.000Z";
      const reusedId = ScheduledTaskId.make("task:manual-recovery-recreated-id");
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        yield* TestClock.setTime(Date.parse(createIso));
        yield* service.upsert(
          yield* makeBaseTaskInput({
            id: reusedId,
            title: "Original strict task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );

        yield* TestClock.setTime(Date.parse(runIso));
        yield* sql`
          CREATE TEMP TRIGGER fail_recreated_id_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* service.runNow({ id: reusedId }).pipe(Effect.flip);
        yield* sql`DROP TRIGGER temp.fail_recreated_id_finish`;

        const receiptGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.receiptLookupGate = receiptGate;
        const recoveryDone = yield* Deferred.make<void>();
        const recoveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                Deferred.doneUnsafe(recoveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* (yield* Ref.get(harness.tick)).pipe(Effect.withTracer(recoveryTracer));
        yield* Deferred.await(receiptGate.started);

        // Delete the original task, recreate a non-strict task with the same id, and start Run now
        // at the exact same timestamp while stale recovery is paused at receipt lookup.
        yield* service.delete({ id: reusedId });
        const { task: replacement } = yield* service.upsert(
          yield* makeBaseTaskInput({
            id: reusedId,
            title: "Replacement non-strict task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: null,
          }),
        );
        expect(replacement.createdAt).toBe(runIso);

        const sendGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.sendGate = sendGate;
        const replacementRun = yield* Effect.forkChild(service.runNow({ id: reusedId }));
        yield* Deferred.await(sendGate.started);

        // Release stale recovery: it must not mark the replacement task succeeded.
        yield* Deferred.succeed(receiptGate.release, undefined);
        yield* Deferred.await(recoveryDone);

        const [afterStaleRecovery] = yield* sql<{
          created_at: string;
          last_run_status: string;
          last_run_at: string | null;
          run_count: number;
        }>`
          SELECT created_at, last_run_status, last_run_at, run_count
          FROM scheduled_tasks
          WHERE task_id = ${reusedId}
        `;
        expect(afterStaleRecovery).toEqual({
          created_at: runIso,
          last_run_status: "running",
          last_run_at: runIso,
          run_count: 0,
        });
        expect((yield* service.listRuns({ id: reusedId })).runs).toEqual([]);

        yield* Deferred.succeed(sendGate.release, undefined);
        const completed = yield* Fiber.join(replacementRun);
        expect(completed.task.lastRunStatus).toBe("succeeded");
        expect(completed.task.runCount).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "preserves nextRunAt during delayed regular manual strict recovery so a fixed-time slot is not skipped",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("TZ", "America/New_York");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const fixedDueMillis = Date.parse("2026-07-02T13:05:00.000Z"); // 09:05 EDT
      const fixedDueIso = DateTime.formatIso(DateTime.makeUnsafe(fixedDueMillis));
      const tomorrowFixedIso = DateTime.formatIso(
        DateTime.makeUnsafe(Date.parse("2026-07-03T13:05:00.000Z")),
      );
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        yield* TestClock.setTime(fixedDueMillis - 1_000); // 09:04:59 EDT
        const { task } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Regular manual strict run before 09:05 slot",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "fixed_time", timeOfDay: "09:05" },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(task.nextRunAt).toBe(fixedDueIso);

        yield* sql`
          CREATE TEMP TRIGGER fail_regular_manual_fixed_slot_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* service.runNow({ id: task.id }).pipe(Effect.flip);
        yield* sql`DROP TRIGGER temp.fail_regular_manual_fixed_slot_finish`;
        expect((yield* service.find(task.id))?.lastRunStatus).toBe("running");

        // Advance past the 09:05 slot before the first recovery poll runs.
        yield* TestClock.setTime(fixedDueMillis + 1_000); // 09:05:01 EDT
        const poll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(poll.started).toBe(true);

        const afterRecovery = yield* service.find(task.id);
        expect(afterRecovery?.lastRunStatus).toBe("succeeded");
        expect(afterRecovery?.runCount).toBe(1);
        expect(afterRecovery?.nextRunAt).toBe(fixedDueIso);

        // Next poll fires the 09:05 scheduled slot instead of skipping it to tomorrow.
        yield* waitForTaskRunSpan(yield* Ref.get(harness.tick));
        const afterScheduled = yield* service.findSettled(task.id);
        expect(afterScheduled?.lastRunStatus).toBe("succeeded");
        expect(afterScheduled?.runCount).toBe(2);
        expect(afterScheduled?.nextRunAt).toBe(tomorrowFixedIso);
        const runs = (yield* service.listRuns({ id: task.id })).runs;
        expect(runs.map((run) => run.trigger)).toEqual(["scheduled", "manual"]);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "does not bind a receipt thread during manual strict poll recovery if the thread moved to another project or was deleted",
  () =>
    Effect.gen(function* () {
      const otherProjectId = ProjectId.make("mcp:thread-moved-destination");
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Case 1: accepted thread moved A -> B before first binding; moveThreadTasks found no task.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:00:00.000Z"));
        const { task: movedThreadTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Thread moved before manual recovery binding",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        yield* service.runNow({ id: movedThreadTask.id }).pipe(Effect.flip);
        harness.controls.launchMode = "accept";

        const movedThreadId = ThreadId.make("thread:manual-launched-1");
        harness.threadProjects.set(movedThreadId, otherProjectId);
        yield* service.moveThreadTasks({
          projectId: otherProjectId,
          threadIds: [movedThreadId],
        });

        const movedPoll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(movedPoll.started).toBe(true);
        const recoveredMoved = yield* service.find(movedThreadTask.id);
        expect(recoveredMoved?.lastRunStatus).toBe("succeeded");
        expect(recoveredMoved?.runCount).toBe(1);
        expect(recoveredMoved?.projectId).toBe(projectId);
        expect(recoveredMoved?.threadId).toBeNull();
        yield* service.delete({ id: movedThreadTask.id });

        // Case 2: accepted thread was deleted before first binding; complete without binding or deleting the task.
        yield* TestClock.setTime(Date.parse("2026-07-02T12:01:00.000Z"));
        const { task: deletedThreadTask } = yield* service.upsert(
          yield* makeBaseTaskInput({
            title: "Thread deleted before manual recovery binding",
            threadId: null,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        harness.controls.launchMode = "accept_then_fail";
        harness.controls.failReceiptAfterLaunch = true;
        yield* service.runNow({ id: deletedThreadTask.id }).pipe(Effect.flip);
        harness.controls.launchMode = "accept";

        harness.deletedThreads.add(ThreadId.make("thread:manual-launched-2"));

        const deletedPoll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(deletedPoll.started).toBe(true);
        const recoveredDeleted = yield* service.find(deletedThreadTask.id);
        expect(recoveredDeleted?.lastRunStatus).toBe("succeeded");
        expect(recoveredDeleted?.runCount).toBe(1);
        expect(recoveredDeleted?.threadId).toBeNull();
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "does not let a stale manual recovery complete a recreated strict task with the same id, createdAt, and start timestamp",
  () =>
    Effect.gen(function* () {
      const sameIso = "2026-07-02T12:00:00.000Z";
      const reusedId = ScheduledTaskId.make("task:manual-recovery-f15-same-created-at");
      const sql = yield* SqlClient.SqlClient;
      const baseReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const harness = yield* makeManualRecoveryHarness({ sql, baseReceipts });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        yield* TestClock.setTime(Date.parse(sameIso));
        const { task: original } = yield* service.upsert(
          yield* makeBaseTaskInput({
            id: reusedId,
            title: "Original strict task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(original.createdAt).toBe(sameIso);

        harness.controls.sendMode = "fail";
        yield* sql`
          CREATE TEMP TRIGGER fail_f15_finish
          BEFORE INSERT ON scheduled_task_runs
          BEGIN
            SELECT RAISE(ABORT, 'synthetic completion failure');
          END
        `;
        yield* service.runNow({ id: reusedId }).pipe(Effect.flip);
        yield* sql`DROP TRIGGER temp.fail_f15_finish`;
        harness.controls.sendMode = "accept";

        const receiptGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.receiptLookupGate = receiptGate;
        const recoveryDone = yield* Deferred.make<void>();
        const recoveryTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.recoverInterruptedTimer") {
                Deferred.doneUnsafe(recoveryDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* (yield* Ref.get(harness.tick)).pipe(Effect.withTracer(recoveryTracer));
        yield* Deferred.await(receiptGate.started);

        // Delete and recreate a strict task with the same id and same createdAt, then start a
        // manual run at the exact same timestamp while stale recovery is paused at receipt lookup.
        yield* service.delete({ id: reusedId });
        const { task: replacement } = yield* service.upsert(
          yield* makeBaseTaskInput({
            id: reusedId,
            title: "Replacement strict task",
            threadId: reportHolderId,
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 60_000 },
            modelRoute: { role: "orchestrator", strict: true },
          }),
        );
        expect(replacement.createdAt).toBe(sameIso);

        const sendGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        harness.controls.sendGate = sendGate;
        const replacementRun = yield* Effect.forkChild(service.runNow({ id: reusedId }));
        yield* Deferred.await(sendGate.started);

        // Release stale recovery: its run token does not match the replacement run, so it must
        // neither complete the replacement run nor leave a stale recovery entry behind.
        yield* Deferred.succeed(receiptGate.release, undefined);
        yield* Deferred.await(recoveryDone);

        const [afterStaleRecovery] = yield* sql<{
          created_at: string;
          last_run_status: string;
          last_run_at: string | null;
          run_count: number;
        }>`
          SELECT created_at, last_run_status, last_run_at, run_count
          FROM scheduled_tasks
          WHERE task_id = ${reusedId}
        `;
        expect(afterStaleRecovery).toEqual({
          created_at: sameIso,
          last_run_status: "running",
          last_run_at: sameIso,
          run_count: 0,
        });
        expect((yield* service.listRuns({ id: reusedId })).runs).toEqual([]);

        yield* Deferred.succeed(sendGate.release, undefined);
        const completed = yield* Fiber.join(replacementRun);
        expect(completed.task.lastRunStatus).toBe("succeeded");
        expect(completed.task.runCount).toBe(1);
        const { runs } = yield* service.listRuns({ id: reusedId });
        expect(runs).toHaveLength(1);
        expect(runs[0]?.status).toBe("succeeded");

        const followUpPoll = yield* runTickAndAwaitRecovery(yield* Ref.get(harness.tick));
        expect(followUpPoll.started).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);
