import { it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { SwitchWriterId } from "@t3tools/contracts/switchFence";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, vi } from "vite-plus/test";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  gitWithOrigin,
  layerOpenCodeConfig,
  publicOpenCodeOrigin,
} from "../../testkit/OpenCodeProjectFixtures.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import * as SwitchFence from "./SwitchFence.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";

const enrolled = ProjectId.make("enrolled");
const outside = ProjectId.make("outside");
const selection = { instanceId: ProviderInstanceId.make("custom-chat"), model: "test-model" };
const ordinary = { instanceId: ProviderInstanceId.make("other-chat"), model: "test-model" };
const taskId = ScheduledTaskId.make("task");
const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
const user = { createdBy: "user", creationSource: "web" } as const;
const agent = { createdBy: "agent", creationSource: "mcp" } as const;
const refusal = "OpenCode is unavailable for this project.";

function fixture(initialProjects: ReadonlyArray<ProjectId> = [enrolled], hostConfig = true) {
  let projects = initialProjects;
  let driver: "opencode" | "codex" = "opencode";
  const privateFolders = new Set<string>();
  const git = gitWithOrigin((cwd) =>
    privateFolders.has(cwd) ? "https://github.com/example/private" : publicOpenCodeOrigin,
  );
  const run = vi.fn(git.run);
  const openSession = vi.fn<ProviderAdapter.ProviderAdapter["Service"]["openSession"]>(() =>
    Effect.die("Refused work must never open a provider session"),
  );
  const adapter = {
    instanceId: selection.instanceId,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession,
  } satisfies Omit<ProviderAdapter.ProviderAdapter["Service"], "driver">;
  const registry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
    get: (instanceId) =>
      Effect.sync(() => ({
        ...adapter,
        instanceId,
        driver: ProviderDriverKind.make(instanceId === selection.instanceId ? driver : "codex"),
      })),
    list: () => Effect.succeed([selection.instanceId, ordinary.instanceId]),
  });
  const host = layerOpenCodeConfig(Effect.sync(() => projects));
  const layerProjects = Layer.effectDiscard(
    ProjectStore.ProjectStoreV2.use((store) =>
      Effect.forEach([enrolled, outside], (projectId) =>
        store.apply({
          type: "project.created",
          eventId: EventId.make(`test-project:${projectId}`),
          sequence: 1,
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-01-01T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "Project",
            workspaceRoot: `/workspace/${projectId}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
      ),
    ),
  ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(SqlitePersistence.layerMemory));
  return {
    layer: Layer.mergeAll(
      ProviderReplayHarness.layerWithRegistry({ name: "opencode-enrollment" }, registry, {
        runEffectWorker: false,
        databaseLayer: SqlitePersistence.layerMemory,
        serverSettings: {
          providerInstances: {
            [selection.instanceId]: { driver: "opencode", enabled: true, config: {} },
          },
        },
      }).pipe(
        Layer.provide(ProjectStore.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(Layer.succeed(VcsProcess, { run })),
        Layer.provide(hostConfig ? host : Layer.empty),
      ),
      SwitchFence.layer.pipe(
        Layer.provide(ProjectionStore.layer),
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
      layerProjects,
    ),
    clearEnrollment: () => {
      projects = [];
    },
    repoint: (next: typeof driver) => {
      driver = next;
    },
    openSession,
    run,
    setPrivate: (cwd: string) => privateFolders.add(cwd),
  };
}

const create = (threadId: ThreadId, projectId: ProjectId, modelSelection = selection) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title: "Thread",
    modelSelection,
    branch: null,
    worktreePath: null,
    ...modes,
    ...user,
  }) as const;

const message = (threadId: ThreadId) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "Start work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...user,
  }) as const;

const expectRefusal = (command: OrchestrationV2ServerCommand) =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
    expect(error.message).toBe(refusal);
  });

const refusedTrials = [
  { mode: "opencode-trial-ro", projectId: outside },
  { mode: "opencode-trial-rw-sandbox", projectId: outside },
  { mode: "unrecognized", projectId: outside },
  { mode: "opencode-trial-rw-sandbox", projectId: enrolled },
] as const;
const trialSelection = (mode: string) => ({
  ...selection,
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: mode }],
});

it.effect.each(refusedTrials)("refuses $mode at commit in $projectId", ({ mode, projectId }) => {
  const { layer, openSession, run, setPrivate } = fixture();
  setPrivate(`/workspace/${projectId}`);
  return Effect.gen(function* () {
    yield* expectRefusal(create(ThreadId.make("refused-trial"), projectId, trialSelection(mode)));
    expect(openSession).not.toHaveBeenCalled();
    if (projectId === outside) expect(run).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(refusedTrials)(
  "refuses $mode at session open in $projectId",
  ({ mode, projectId }) => {
    const { layer, openSession, repoint, run, setPrivate } = fixture();
    setPrivate(`/workspace/${projectId}`);
    return Effect.gen(function* () {
      const threadId = ThreadId.make("refused-trial");
      const orchestrator = yield* OrchestratorV2;
      const trial = trialSelection(mode);
      repoint("codex");
      yield* orchestrator.dispatch(create(threadId, projectId, trial));
      repoint("opencode");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(directory, "missing");
      const manager = yield* ProviderSessionManagerV2;
      const error = yield* manager
        .open({
          threadId,
          providerSessionId: ProviderSessionId.make("refused-trial"),
          modelSelection: trial,
          runtimePolicy: { ...modes, cwd },
        })
        .pipe(Effect.flip);
      expect(error.message).toBe(refusal);
      expect(openSession).not.toHaveBeenCalled();
      if (projectId === outside) expect(run).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(NodeServices.layer))));
  },
);

it.effect.each([
  "app draft",
  "app launch",
  "t3_thread_launch",
  "create_threads",
  "schedule launch",
  "first-turn override",
] as const)("refuses %s on its destination project", (route) => {
  const { layer, openSession } = fixture();
  return Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const threadId = ThreadId.make("destination");
    const parentId = ThreadId.make("source");
    const initialMessage = {
      messageId: MessageId.make("first"),
      text: "Start work",
      attachments: [],
      workspaceStrategy: { type: "root" },
    } as const;
    const target = create(threadId, outside);
    if (route === "t3_thread_launch") {
      yield* orchestrator.dispatch(create(parentId, enrolled));
    }
    const command =
      route === "app draft"
        ? target
        : route === "t3_thread_launch"
          ? { ...target, ...agent, initialMessage: { ...initialMessage, senderThreadId: parentId } }
          : route === "create_threads"
            ? { ...target, ...agent, initialMessage }
            : route === "schedule launch"
              ? { ...target, initialMessage: { ...initialMessage, scheduledTaskId: taskId } }
              : route === "first-turn override"
                ? {
                    ...target,
                    modelSelection: ordinary,
                    initialMessage: { ...initialMessage, modelSelection: selection },
                  }
                : { ...target, initialMessage };
    yield* expectRefusal(command);
    expect(yield* (yield* ProjectionStoreV2).getThreadShell(threadId)).toBeNull();
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect("refuses delegated_task.request before recording a child", () => {
  const { layer, openSession } = fixture();
  return Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const store = yield* ProjectionStoreV2;
    const parentThreadId = ThreadId.make("parent");
    yield* orchestrator.dispatch(create(parentThreadId, outside, ordinary));
    yield* orchestrator.dispatch(message(parentThreadId));
    const parentRun = (yield* store.getThreadProjection(parentThreadId)).runs[0]!;
    yield* expectRefusal({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Start work",
      modelSelection: selection,
      ...agent,
      ...modes,
    });
    expect((yield* store.getThreadProjection(parentThreadId)).subagents).toEqual([]);
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(["thread.model-selection.set", "provider.switch"] as const)(
  "refuses %s to OpenCode on an existing thread",
  (type) => {
    const { layer, openSession } = fixture();
    return Effect.gen(function* () {
      const threadId = ThreadId.make("switch");
      yield* (yield* OrchestratorV2).dispatch(create(threadId, outside, ordinary));
      yield* expectRefusal({
        type,
        commandId: CommandId.make("switch-model"),
        threadId,
        modelSelection: selection,
      });
      expect((yield* (yield* ProjectionStoreV2).getThreadShell(threadId))?.modelSelection).toEqual(
        ordinary,
      );
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses a fenced switch with the fixed enrollment message", () => {
  const { layer, openSession } = fixture();
  return Effect.gen(function* () {
    const threadId = ThreadId.make("fenced-switch");
    const orchestrator = yield* OrchestratorV2;
    const fence = yield* SwitchFence.SwitchFence;
    yield* orchestrator.dispatch(create(threadId, outside, ordinary));
    for (const writerId of SwitchWriterId.literals) {
      yield* fence.recordAck({ writerId, generation: 0 });
    }
    const receipt = yield* orchestrator.applySwitch({
      requestId: "switch",
      threadId,
      expected: ordinary,
      target: selection,
      generation: 0,
    });
    expect(receipt).toMatchObject({
      state: "rejected",
      reason: "target_unavailable",
      detail: refusal,
    });
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(["follow-up", "steer", "queue", "bound schedule"] as const)(
  "refuses an inherited OpenCode selection for %s after enrollment is removed",
  (route) => {
    const { layer, openSession, clearEnrollment } = fixture([outside]);
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const store = yield* ProjectionStoreV2;
      const threadId = ThreadId.make("thread");
      yield* orchestrator.dispatch(create(threadId, outside));
      const first = message(threadId);
      const hasActive = route === "steer" || route === "queue";
      if (hasActive) yield* orchestrator.dispatch(first);
      const before = yield* store.getThreadProjection(threadId);
      clearEnrollment();
      yield* expectRefusal({
        ...first,
        commandId: CommandId.make("next"),
        messageId: MessageId.make("next"),
        dispatchMode:
          route === "steer"
            ? { type: "steer_active", targetRunId: before.runs[0]!.id }
            : route === "queue"
              ? { type: "queue_after_active" }
              : first.dispatchMode,
        ...(route === "bound schedule" ? { scheduledTaskId: taskId } : {}),
      });
      expect((yield* store.getThreadProjection(threadId)).messages).toEqual(before.messages);
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["codex", undefined] as const)(
  "refuses an instance repointed to OpenCode at run start with expected driver %s",
  (expectedDriver) => {
    const { layer, openSession, repoint } = fixture();
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const threadId = ThreadId.make("repoint");
      repoint("codex");
      yield* orchestrator.dispatch(create(threadId, outside));
      yield* orchestrator.dispatch(message(threadId));
      const projection = yield* (yield* ProjectionStoreV2).getThreadProjection(threadId);
      expect(projection.runs).toHaveLength(1);
      const providerSessionId = ProviderSessionId.make("repointed-session");

      repoint("opencode");
      const error = yield* (yield* ProviderSessionManagerV2)
        .open({
          threadId,
          providerSessionId,
          modelSelection: selection,
          ...(expectedDriver === undefined
            ? {}
            : { expectedDriver: ProviderDriverKind.make(expectedDriver) }),
          runtimePolicy: { ...modes, cwd: process.cwd() },
        })
        .pipe(Effect.flip);
      expect(error.message).toBe(refusal);
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["refused project", "enrolled project", "text only"] as const)(
  "checks queued edits in a %s case",
  (scenario) => {
    const { layer, clearEnrollment, openSession } = fixture();
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const store = yield* ProjectionStoreV2;
      const threadId = ThreadId.make("queued-edit");
      const projectId = scenario === "refused project" ? outside : enrolled;
      const textOnly = scenario === "text only";
      yield* orchestrator.dispatch(create(threadId, projectId, textOnly ? selection : ordinary));
      const first = message(threadId);
      yield* orchestrator.dispatch(first);
      const queuedMessageId = MessageId.make("queued-message");
      yield* orchestrator.dispatch({
        ...first,
        commandId: CommandId.make("queue-message"),
        messageId: queuedMessageId,
        dispatchMode: { type: "queue_after_active" },
      });
      const before = yield* store.getThreadProjection(threadId);
      const queued = before.runs.find((run) => run.userMessageId === queuedMessageId)!;
      expect(queued.status).toBe("queued");
      if (textOnly) clearEnrollment();
      const edit = {
        type: "queued-run.edit",
        commandId: CommandId.make("edit-queued-message"),
        threadId,
        runId: queued.id,
        text: "Edited message",
        ...(textOnly ? {} : { modelSelection: selection }),
      } as const;
      if (scenario === "refused project") {
        yield* expectRefusal(edit);
        const after = yield* store.getThreadProjection(threadId);
        expect(after.runs).toEqual(before.runs);
        expect(after.messages).toEqual(before.messages);
      } else {
        yield* orchestrator.dispatch(edit);
        const after = yield* store.getThreadProjection(threadId);
        expect(after.runs.find((run) => run.id === queued.id)).toEqual(
          textOnly
            ? queued
            : { ...queued, modelSelection: selection, providerInstanceId: selection.instanceId },
        );
        expect(after.messages.find((message) => message.id === queuedMessageId)?.text).toBe(
          edit.text,
        );
      }
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("checks the actual checkout again after an enrolled OpenCode run is committed", () => {
  const { layer, openSession, setPrivate } = fixture();
  return Effect.gen(function* () {
    const threadId = ThreadId.make("changed-repository");
    const orchestrator = yield* OrchestratorV2;
    yield* orchestrator.dispatch(create(threadId, enrolled));
    yield* orchestrator.dispatch(message(threadId));
    const cwd = process.cwd();
    setPrivate(cwd);
    const manager = yield* ProviderSessionManagerV2;
    const error = yield* manager
      .open({
        threadId,
        providerSessionId: ProviderSessionId.make("changed-repository"),
        modelSelection: selection,
        runtimePolicy: { ...modes, cwd },
      })
      .pipe(Effect.flip);
    expect(error.message).toBe(refusal);
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect.each(["opencode/free", "opencode-go/model"] as const)(
  "refuses %s in an enrolled project whose existing worktree is private",
  (model) => {
    const { layer, openSession, run, setPrivate } = fixture();
    const worktreePath = "/workspace/private-worktree";
    setPrivate(worktreePath);
    return Effect.gen(function* () {
      yield* expectRefusal({
        ...create(ThreadId.make("private-worktree"), enrolled, { ...selection, model }),
        worktreePath,
      });
      expect(
        run.mock.calls.flatMap(([input]) => (input.args.includes("rev-parse") ? [input.cwd] : [])),
      ).toEqual(["/workspace/enrolled", worktreePath]);
      expect(openSession).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses an ordinary launch with only private policy enrollment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(home, ".config", "uit-agent");
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(
      path.join(directory, "opencode-private.json"),
      JSON.stringify({
        schema: 1,
        enabled: true,
        expiresAt: "2027-02-28T05:00:00.000Z",
        retentionConfirmedThrough: "2027-02-28T05:00:00.000Z",
        trainingOffConfirmedThrough: "2027-02-28T05:00:00.000Z",
        repos: [
          {
            projectId: enrolled,
            repo: "example/app",
            expiresAt: "2027-02-28T05:00:00.000Z",
            roots: ["src"],
            endings: [".ts"],
          },
        ],
      }),
      { mode: 0o600 },
    );
    const { layer, openSession } = fixture([], false);
    yield* expectRefusal(create(ThreadId.make("only-private-policy"), enrolled)).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    expect(openSession).not.toHaveBeenCalled();
  }).pipe(Effect.provide(NodeServices.layer)),
);
