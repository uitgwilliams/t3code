import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { antigravityCompactionCandidate, idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Schedules separate compaction turns after eligible Claude and Antigravity runs. */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRun: OrchestrationV2Run) {
      let runId = completedRun.id;
      let attemptId = completedRun.activeAttemptId;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const driver = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver
          : thread.providerInstanceId;
        const antigravity = driver === "antigravity";
        const enabled = (selected: typeof thread) =>
          resolveProjectProviderInstanceEnabled(
            current,
            selected.projectId,
            selected.providerInstanceId,
          ) &&
          (antigravity ||
            resolveIdleCompaction(current, selected.providerInstanceId) === "beforeCacheExpires");
        if ((!antigravity && driver !== "claudeAgent") || !enabled(thread)) return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [runId],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: antigravity
              ? ["preparing", "starting", "running", "waiting", "queued", "rolled_back"]
              : ["preparing", "starting", "running", "rolled_back"],
            ...(antigravity
              ? {
                  includeLatestExecutedRun: true,
                  providerTurnAttemptIds: attemptId === null ? [] : [attemptId],
                }
              : { includeLatestRun: true, latestProviderTurnUsageOnly: true }),
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        if (
          records.thread.providerInstanceId !== thread.providerInstanceId ||
          !enabled(records.thread)
        )
          return;
        const latestRun = antigravity
          ? latestExecutedRun(records.runs)
          : records.runs
              .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
              .reduce<(typeof records.runs)[number] | undefined>(
                (latest, run) =>
                  latest === undefined || run.ordinal > latest.ordinal ? run : latest,
                undefined,
              );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          attemptId = latestRun.activeAttemptId;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const candidate = antigravity ? antigravityCompactionCandidate(records, nowMs) : null;
        if (antigravity) {
          if (candidate?.source.sourceRunId !== runId) return;
        } else {
          const window = idleCompactionWindow(records, nowMs);
          if (window?.runId !== runId) return;
          if (nowMs < window.startMs) {
            yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
            continue;
          }
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          ...(candidate === null
            ? { idleCompaction: "beforeCacheExpires" }
            : { idleCompaction: "contextThreshold", antigravityCompaction: candidate.source }),
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
