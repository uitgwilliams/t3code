import {
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { pullRequestWatchStoppedForTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const AgentUnwatchRun = Context.Reference<RunId | undefined>(
  "t3/orchestrationV2/AgentUnwatchRun",
  { defaultValue: () => undefined },
);

export const agentUnwatchItemPrefix = "turn-item:agent-unwatch:";
export const agentUnwatchItemId = (runId: RunId) =>
  TurnItemId.make(`${agentUnwatchItemPrefix}${runId}`);

export const stoppedPullRequestWatchItemId = (taskId: NodeId) =>
  TurnItemId.make(`turn-item:delegated-pr-watch-stopped:${taskId}`);

export const makeDelegatedTaskWatchStopped = <E>(
  getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, E>,
) =>
  Effect.fn("delegatedTaskWatchStopped")(function* (
    thread: OrchestrationV2AppThread,
    taskId: NodeId,
  ) {
    return (
      pullRequestWatchStoppedForTask(thread.pullRequests, taskId) ||
      (yield* getTurnItem({
        threadId: thread.id,
        itemId: stoppedPullRequestWatchItemId(taskId),
      })) !== null
    );
  });
