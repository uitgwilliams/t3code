import { IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ScheduledTask,
  ScheduledTaskModelRoute,
  ScheduledTaskModelRouteHoldReason,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { currentFixedTimeSlot, isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";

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
  slotAt: Schema.optional(IsoDateTime),
  trigger: Schema.optional(Schema.Literals(["scheduled", "manual", "webhook"])),
  cancelled: Schema.optional(Schema.Boolean),
  reason: Schema.optional(ScheduledTaskModelRouteHoldReason),
});
export type HeldRouteDiagnostics = typeof HeldRouteDiagnostics.Type;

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
  holdRetryAt: Schema.optional(IsoDateTime),
  holdAttempts: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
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

export function timerScheduleStillEligible(input: {
  readonly schedule: ScheduledTask["schedule"];
  readonly dueAt: string;
  readonly slotAt: string;
  readonly holdRetryAt?: string | undefined;
  readonly now: DateTime.Zoned;
}): boolean {
  const { schedule, dueAt, slotAt, holdRetryAt, now } = input;
  if (schedule.type === "webhook") return false;
  const slotMillis = Date.parse(slotAt);
  const dueMillis = Date.parse(dueAt);
  const nowMillis = DateTime.toEpochMillis(now);
  const holdRetryMillis = holdRetryAt === undefined ? null : Date.parse(holdRetryAt);
  if (
    !Number.isFinite(slotMillis) ||
    !Number.isFinite(dueMillis) ||
    (holdRetryMillis === null
      ? slotMillis < dueMillis || slotMillis > nowMillis
      : !Number.isFinite(holdRetryMillis) ||
        holdRetryMillis !== dueMillis ||
        slotMillis > holdRetryMillis ||
        holdRetryMillis > nowMillis)
  ) {
    return false;
  }

  if (holdRetryMillis !== null) {
    if (schedule.type !== "fixed_time") return true;
    const slotZoned = DateTime.setZone(DateTime.makeUnsafe(slotMillis), now.zone);
    const matchedSlot = currentFixedTimeSlot(schedule, slotZoned);
    if (matchedSlot === null || DateTime.toEpochMillis(matchedSlot) !== slotMillis) {
      return false;
    }
    const nextSlot = nextScheduledRunAt(schedule, slotZoned);
    return nextSlot === null || DateTime.toEpochMillis(nextSlot) > nowMillis;
  }
  if (schedule.type !== "fixed_time") {
    return slotMillis === dueMillis;
  }
  const currentSlot = currentFixedTimeSlot(schedule, now);
  return currentSlot !== null && DateTime.toEpochMillis(currentSlot) === slotMillis;
}

export function resolveScheduledTimerSlot(input: {
  readonly schedule: ScheduledTask["schedule"];
  readonly dueAt: DateTime.Zoned;
  readonly now: DateTime.Zoned;
  readonly hold: HeldRouteDiagnostics | null;
}):
  | { readonly kind: "run"; readonly slot: DateTime.DateTime }
  | { readonly kind: "missed" }
  | { readonly kind: "not_due" } {
  const { schedule, dueAt, now, hold } = input;
  if (DateTime.toEpochMillis(dueAt) > DateTime.toEpochMillis(now)) {
    return { kind: "not_due" };
  }
  const dueAtIso = DateTime.formatIso(DateTime.toUtc(dueAt));
  if (
    hold !== null &&
    hold.cancelled !== true &&
    hold.trigger !== "manual" &&
    hold.retryAt === dueAtIso
  ) {
    const holdSlotAt = hold.slotAt ?? dueAtIso;
    if (
      timerScheduleStillEligible({
        schedule,
        dueAt: dueAtIso,
        slotAt: holdSlotAt,
        holdRetryAt: hold.retryAt,
        now,
      })
    ) {
      return { kind: "run", slot: dueAt };
    }
  }
  if (schedule.type !== "fixed_time") {
    return timerScheduleStillEligible({
      schedule,
      dueAt: dueAtIso,
      slotAt: dueAtIso,
      now,
    })
      ? { kind: "run", slot: dueAt }
      : { kind: "missed" };
  }
  const candidateSlot = currentFixedTimeSlot(schedule, now);
  if (candidateSlot === null) return { kind: "missed" };
  const candidateIso = DateTime.formatIso(DateTime.toUtc(candidateSlot));
  return timerScheduleStillEligible({
    schedule,
    dueAt: dueAtIso,
    slotAt: candidateIso,
    now,
  })
    ? { kind: "run", slot: candidateSlot }
    : { kind: "missed" };
}

export function timerStillEligible(
  task: ScheduledTask,
  route: ScheduledTaskModelRoute,
  attempt: TimerAttempt,
  now: DateTime.Zoned,
  effectiveTaskRoute: ScheduledTaskModelRoute | null = task.modelRoute ?? null,
): boolean {
  if (
    route.strict !== true ||
    !task.enabled ||
    effectiveTaskRoute?.strict !== true ||
    effectiveTaskRoute.role !== route.role ||
    effectiveTaskRoute.class !== route.class ||
    task.threadId === null ||
    task.threadId !== attempt.threadId ||
    task.projectId !== attempt.projectId ||
    task.nextRunAt !== attempt.dueAt ||
    !isSameSchedule(task.schedule, attempt.schedule)
  ) {
    return false;
  }

  return timerScheduleStillEligible({
    schedule: task.schedule,
    dueAt: attempt.dueAt,
    slotAt: attempt.slotAt,
    holdRetryAt: attempt.holdRetryAt,
    now,
  });
}
