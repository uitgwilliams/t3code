import type {
  EnvironmentId as EnvironmentIdType,
  ThreadId as ThreadIdType,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import { parseThreadKey, threadKey } from "./entities.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

export function createEnvironmentThreadStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentThreads.EnvironmentThreads | R, E>,
) {
  const stateFamily = (read: "changes" | "confirmedChanges", label: string) =>
    Atom.family((key: string) => {
      const ref = parseThreadKey(key);
      return runtime
        .atom(
          Stream.unwrap(
            Effect.map(EnvironmentThreads.EnvironmentThreads, (threads) => threads[read](ref)),
          ),
          { initialValue: EMPTY_ENVIRONMENT_THREAD_STATE },
        )
        .pipe(Atom.setIdleTTL(0), Atom.withLabel(`${label}:${key}`));
    });
  const family = stateFamily("changes", "environment-thread-state");
  const confirmedFamily = stateFamily("confirmedChanges", "environment-thread-confirmed-state");

  return {
    stateAtom: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      family(threadKey({ environmentId, threadId })),
    /** For readers that must not show a state this subscription has not confirmed yet. */
    confirmedStateAtom: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      confirmedFamily(threadKey({ environmentId, threadId })),
  };
}

export { threadErrorText } from "./environmentThreads.ts";
export * as EnvironmentThreads from "./environmentThreads.ts";
export * as ThreadCommandQueue from "./threadCommandQueue.ts";
export * as ThreadShellUpdates from "./threadShellUpdates.ts";
export * from "./archivedThreads.ts";
export * from "./checkpointDiff.ts";
export * from "./deskPmQuestions.ts";
export * as BoundedThreadSnapshotLoader from "./boundedThreadSnapshotHttp.ts";
export * as ThreadHistoryController from "./threadHistoryController.ts";
export type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
export * from "./threadHistoryAutoLoad.ts";
export * from "./threadHistoryMerge.ts";
export * from "./threadSnapshotHttp.ts";
export * from "./composerPathSearch.ts";
export * from "./threadCommands.ts";
export * from "./threadFeedback.ts";
export * from "./threadDetail.ts";
export * from "./threadFamilies.ts";
export * from "./olderSettledThreads.ts";
export * from "./threadShell.ts";
export * from "./threadState.ts";
export * from "./threadTagFilter.ts";
export * from "./projectLead.ts";
export * from "./idleThreadPages.ts";
