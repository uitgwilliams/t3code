import type { kanbanProjection } from "./kanbanProjection.ts";

const recentWindow = 2 * 60 * 60 * 1_000;

export function workersProjection(board: ReturnType<typeof kanbanProjection>, now: number) {
  return board.workers
    .filter(
      (worker) =>
        worker.activeRunId !== null ||
        worker.isRunlessNative ||
        Date.parse(worker.lastActivityAt) >= now - recentWindow,
    )
    .toSorted(
      (left, right) =>
        Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt) ||
        left.environmentId.localeCompare(right.environmentId) ||
        left.threadId.localeCompare(right.threadId),
    );
}
