import { comparePosition, rowPosition } from "../viewBudget.ts";
import type { kanbanProjection } from "./kanbanProjection.ts";

const recentWindow = 2 * 60 * 60 * 1_000;

type Worker = ReturnType<typeof kanbanProjection>["workers"][number];
export const workerPosition = (worker: Worker) =>
  rowPosition(worker.lastActivityAt, JSON.stringify([worker.environmentId, worker.threadId]));

export function workerDropAt(worker: Worker): number {
  return worker.activeRunId !== null || worker.isRunlessNative
    ? Infinity
    : Date.parse(worker.lastActivityAt) + recentWindow + 1;
}

export function workersProjection(board: ReturnType<typeof kanbanProjection>, now: number) {
  return board.workers
    .filter((worker) => now < workerDropAt(worker))
    .toSorted((left, right) => comparePosition(workerPosition(left), workerPosition(right)));
}
