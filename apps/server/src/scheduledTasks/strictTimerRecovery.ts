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

const COORDINATOR_HOLD_INITIAL_BACKOFF_MS = 5 * 60_000;
const COORDINATOR_HOLD_MAX_BACKOFF_MS = 30 * 60_000;

export function coordinatorHoldBackoffMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 10);
  return Math.min(
    COORDINATOR_HOLD_MAX_BACKOFF_MS,
    COORDINATOR_HOLD_INITIAL_BACKOFF_MS * 2 ** exponent,
  );
}

const HeldRouteDiagnostics = Schema.Struct({
  version: Schema.Literal(1),
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  retryAt: IsoDateTime,
  code: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
  stderr: Schema.NullOr(Schema.String),
});

const HeldRouteJson = Schema.fromJsonString(
  Schema.Struct({
    ...ScheduledTaskModelRoute.fields,
    _hold: HeldRouteDiagnostics,
  }),
);
export const decodeHeldRoute = Schema.decodeUnknownOption(HeldRouteJson);
export const encodeHeldRoute = Schema.encodeEffect(HeldRouteJson);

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
  effectiveTaskRoute: ScheduledTaskModelRoute | null = task.modelRoute ?? null,
): boolean {
  const slotMillis = Date.parse(attempt.slotAt);
  const dueMillis = Date.parse(attempt.dueAt);
  if (
    !Number.isFinite(slotMillis) ||
    !Number.isFinite(dueMillis) ||
    slotMillis < dueMillis ||
    route.strict !== true ||
    !task.enabled ||
    effectiveTaskRoute?.strict !== true ||
    effectiveTaskRoute.role !== route.role ||
    effectiveTaskRoute.class !== route.class ||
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
