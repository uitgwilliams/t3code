import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { DeskDispatchCommitGuard } from "../desk/DeskFence.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const stopRaceParentId = ThreadId.make("thread:delegated-stop-race-parent");

it.effect("a guarded Desk stop preserves delegated work and ordinary Stop reaches the child", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delegated-stop-race");
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
    }> = [];
    const terminal = (entry: (typeof turns)[number], status: "completed" | "interrupted") =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make(`provider-turn:${entry.turn.attemptId}`);
        yield* Queue.offer(entry.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: providerTurnId,
            providerThreadId: entry.turn.providerThread.id,
            nodeId: entry.turn.rootNodeId,
            runAttemptId: entry.turn.attemptId,
            nativeTurnRef: null,
            ordinal: entry.turn.providerTurnOrdinal,
            status,
            startedAt: now,
            completedAt: now,
          },
        });
        yield* Queue.offer(entry.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: entry.turn.providerThread.id,
          providerTurnId,
          runOrdinal: entry.turn.runOrdinal,
          status,
          failure: null,
          threadDisposition: "reusable",
        });
      });
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          return {
            instanceId,
            driver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: ClaudeProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: session.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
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
                turns.push({ turn, events });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: ({ providerTurnId }) =>
              Effect.gen(function* () {
                const entry = turns.find(
                  (candidate) =>
                    ProviderTurnId.make(`provider-turn:${candidate.turn.attemptId}`) ===
                    providerTurnId,
                );
                if (entry !== undefined) yield* terminal(entry, "interrupted");
              }),
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const databaseLayer = SqlitePersistence.layerMemory;
    const layerTest = ProviderReplayHarness.layerWithRegistry(
      { name: "delegated-stop-race" },
      ProviderAdapterRegistry.layerSingle(adapter),
      { databaseLayer, runEffectWorker: false },
    ).pipe(Layer.provideMerge(databaseLayer));

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: stopRaceParentId,
        projectId: ProjectId.make("project:delegated-stop-race"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: stopRaceParentId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate the work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);
      const parentRun = (yield* orchestrator.getThreadProjection(stopRaceParentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId: stopRaceParentId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* orchestrator.getThreadProjection(stopRaceParentId)).subagents[0]!;
      const childThreadId = task.childThreadId!;

      // The parent's own turn ends, so a completion wake would start it again.
      const parentCompleted = yield* watch(
        (event) =>
          event.threadId === stopRaceParentId &&
          event.type === "run.updated" &&
          event.payload.status === "completed",
      );
      const childRunning = yield* watch(
        (event) =>
          event.threadId === childThreadId &&
          event.type === "provider-turn.updated" &&
          event.payload.status === "running",
      );
      yield* terminal(
        turns.find((entry) => entry.turn.threadId === stopRaceParentId)!,
        "completed",
      );
      yield* worker.drain();
      yield* Fiber.join(parentCompleted);
      yield* Fiber.join(childRunning);
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(childRun.status, "running");

      // The user types a message in the child pane while delegated work is still active.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("child-follow-up"),
        threadId: childThreadId,
        messageId: MessageId.make("message:child-follow-up"),
        text: "Actually, do it this way",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const sql = yield* SqlClient.SqlClient;
      const childEffects = sql`
        SELECT * FROM orchestration_v2_effect_outbox WHERE thread_id = ${childThreadId}
        ORDER BY effect_id
      `;
      const beforeChild = yield* orchestrator.getThreadProjection(childThreadId);
      const beforeEffects = yield* childEffects;
      assert.deepEqual(
        beforeChild.runs.map((run) => run.status),
        ["running", "queued"],
      );
      const commandId = CommandId.make("guarded-parent-stop");
      const stop = { type: "thread.stop", commandId, threadId: stopRaceParentId } as const;
      yield* orchestrator
        .dispatch(stop)
        .pipe(Effect.provideService(DeskDispatchCommitGuard, { commandId, check: Effect.void }));
      yield* worker.drain();
      assert.deepEqual(yield* orchestrator.getThreadProjection(childThreadId), beforeChild);
      assert.deepEqual(yield* childEffects, beforeEffects);
      const childInterrupted = yield* watch(
        (event) =>
          event.threadId === childThreadId &&
          event.type === "run.updated" &&
          event.payload.status === "interrupted",
      );
      yield* orchestrator.dispatch({ ...stop, commandId: CommandId.make("ordinary-parent-stop") });
      yield* worker.drain();
      yield* Fiber.join(childInterrupted);

      const child = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        child.runs.map((run) => [run.ordinal, run.status, run.queueHeld ?? false]),
        [
          [1, "interrupted", false],
          [2, "queued", true],
        ],
      );
      const parent = yield* orchestrator.getThreadProjection(stopRaceParentId);
      const wakes = parent.messages.filter(
        (message) => message.delegatedCompletion?.taskIds.includes(task.id) === true,
      );
      // The user's message still waits to run in the child's checkout, so the task has not ended.
      assert.deepEqual(
        wakes.map((message) => message.text),
        [],
      );
      assert.notInclude(
        ["completed", "failed", "cancelled", "interrupted"],
        parent.subagents.find((row) => row.id === task.id)?.status,
      );

      // Discarding the held message leaves the stopped run as the task's result.
      const delegationInterrupted = yield* watch(
        (event) =>
          event.type === "subagent.updated" &&
          event.payload.id === task.id &&
          event.payload.status === "interrupted",
      );
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("child-discard"),
        threadId: childThreadId,
        runId: child.runs[1]!.id,
      });
      yield* worker.drain();
      yield* Fiber.join(delegationInterrupted);
      const settled = yield* orchestrator.getThreadProjection(stopRaceParentId);
      assert.equal(settled.subagents.find((row) => row.id === task.id)?.status, "interrupted");
    }).pipe(Effect.provide(layerTest));
  }),
);
