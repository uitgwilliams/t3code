import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskUpsertInput,
  type ServerProvider,
  type ServerSettings as ServerSettingsData,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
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
const projectId = ProjectId.make("project:model-route");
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
}) {
  const launches: Array<
    Parameters<ThreadLaunchService.ThreadLaunchService["Service"]["launch"]>[0]
  > = [];
  const sends: Array<
    Parameters<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>[0]
  > = [];
  const layer = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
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
          getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
          sendToThread: (input) => {
            sends.push(input);
            return Effect.succeed({} as never);
          },
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      ),
    ),
    Layer.provide(SqlitePersistence.layerMemory),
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
      expect(arrayHarness.launches[0]?.modelSelection).toEqual(expectedResolved);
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
      expect(objectHarness.launches[0]?.modelSelection).toEqual(expectedResolved);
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

      expect(capturedArgvs).toHaveLength(2);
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
    name: "non-zero exit with truncated stderr",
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
    errorContains: "resolver exited with code 2:",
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

it.effect("falls back after the 20s resolver timeout without waiting on wall clock", () =>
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
        yield* makeBaseTaskInput({ modelRoute: { role: "worker" } }),
      );
      const fiber = yield* Effect.forkChild(service.runNow({ id: task.id }));
      yield* Deferred.await(spawned);
      yield* TestClock.adjust("20 seconds");
      const ran = yield* Fiber.join(fiber);

      expect(harness.launches).toHaveLength(1);
      expect(harness.launches[0]?.modelSelection).toEqual(storedSelection);
      expect(ran.task.resolvedModelSelection).toBeNull();
      expect(ran.task.modelRouteFallback).toBe(true);
      expect(ran.task.modelRouteError).toBe("resolver timed out after 20s");
    }).pipe(Effect.provide(harness.layer));
  }),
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

it.live(
  "runs a routed bound task on the resolved model without changing the thread's saved model",
  () =>
    Effect.gen(function* () {
      const makeStubAdapter = (instanceId: ProviderInstanceId, driver: string) =>
        ({
          instanceId,
          driver: ProviderDriverKind.make(driver),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("Tests here do not start provider turns"),
        }) as ProviderAdapter.ProviderAdapterV2["Service"];

      const layerDatabase = SqlitePersistence.layerMemory;
      const settingsLayer = ServerSettings.layerTest({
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
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provideMerge(layerThreads),
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            NodeServices.layer,
            Scheduler.layer,
            ManagedPolicy.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(defaultProviders),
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

        const threadId = ThreadId.make("thread:bound-route");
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
            threadId,
            threadMode: "continue",
            modelRoute: { role: "worker", class: "hard" },
          }),
        );

        const ran = yield* schedules.runNow({ id: task.id });
        expect(ran.task.lastRunStatus).toBe("succeeded");
        expect(ran.task.resolvedModelSelection).toEqual({
          instanceId: codexInstanceId,
          model: "gpt-6-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        });
        expect(ran.task.modelRouteFallback).toBe(false);
        expect(ran.task.modelRouteError).toBeNull();

        const afterRoute = yield* threads.getThreadRecords(threadId, ["runs"]);
        expect(afterRoute.runs).toHaveLength(1);
        expect(afterRoute.runs[0]?.modelSelection).toEqual({
          instanceId: codexInstanceId,
          model: "gpt-6-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        });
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
      }).pipe(Effect.provide(layer));
    }),
);
