import {
  IsoDateTime,
  ProjectId,
  ScheduledTask,
  ScheduledTaskModelRoute,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { currentFixedTimeSlot, isSameSchedule } from "./Schedule.ts";

const TimerAttempt = Schema.Struct({
  version: Schema.Literal(1),
  state: Schema.Literals(["initial", "used", "invalidated"]),
  dueAt: IsoDateTime,
  slotAt: IsoDateTime,
  projectId: ProjectId,
  threadId: Schema.NullOr(ThreadId),
  schedule: ScheduledTask.fields.schedule,
});
export type TimerAttempt = typeof TimerAttempt.Type;

const TimerRouteJson = Schema.fromJsonString(
  Schema.Struct({
    ...ScheduledTaskModelRoute.fields,
    _strictTimer: TimerAttempt,
  }),
);
export const decodeTimerRoute = Schema.decodeUnknownOption(TimerRouteJson);
export const encodeTimerRoute = Schema.encodeEffect(TimerRouteJson);

export function timerStillEligible(
  task: ScheduledTask,
  route: ScheduledTaskModelRoute,
  attempt: TimerAttempt,
  now: DateTime.Zoned,
): boolean {
  const slotMillis = Date.parse(attempt.slotAt);
  const dueMillis = Date.parse(attempt.dueAt);
  if (
    !Number.isFinite(slotMillis) ||
    !Number.isFinite(dueMillis) ||
    slotMillis < dueMillis ||
    route.strict !== true ||
    !task.enabled ||
    task.modelRoute?.strict !== true ||
    task.modelRoute.role !== route.role ||
    task.modelRoute.class !== route.class ||
    task.threadId === null ||
    task.threadId !== attempt.threadId ||
    task.projectId !== attempt.projectId ||
    task.nextRunAt !== attempt.dueAt ||
    !isSameSchedule(task.schedule, attempt.schedule) ||
    slotMillis > DateTime.toEpochMillis(now)
  ) {
    return false;
  }

  if (task.schedule.type !== "fixed_time") {
    return task.schedule.type !== "webhook" && slotMillis === dueMillis;
  }
  const currentSlot = currentFixedTimeSlot(task.schedule, now);
  return currentSlot !== null && DateTime.toEpochMillis(currentSlot) === slotMillis;
}
