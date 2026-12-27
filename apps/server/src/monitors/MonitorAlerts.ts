import { MonitorAlertsState } from "@t3tools/contracts/monitors";
import type { MonitorAlertSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerSettings from "../serverSettings.ts";
import * as CiSnapshotSource from "./CiSnapshotSource.ts";
import {
  evaluateMachineLevels,
  evaluateMonitorAlerts,
  monitorAlertsState,
  type MonitorAlertEntries,
  type MonitorAlertInputs,
} from "./monitorAlertRules.ts";

const CHECK_INTERVAL = Duration.minutes(1);
const SNOOZE_MS = Duration.toMillis(Duration.hours(1));

const isSameState = Schema.toEquivalence(MonitorAlertsState);
const NO_ALERTS: MonitorAlertEntries = new Map();

/** Checks the alert rules against what the monitors already collect. */
export const make = Effect.fn("MonitorAlerts.make")(function* (
  readMachine: () => MonitorAlertInputs["machine"],
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const ci = yield* CiSnapshotSource.CiSnapshotSource;

  /** Null while every rule is off or the settings are not known yet. */
  let activeRules: MonitorAlertSettings | null = null;
  let previousCheckAtMs: number | null = null;
  let entries = NO_ALERTS;

  const state = yield* SubscriptionRef.make(monitorAlertsState(entries));

  /** Evaluates and shows a change in one step, so clients see changes in order. */
  const update = Effect.fn("MonitorAlerts.update")(function* (
    next: (current: MonitorAlertEntries, nowMs: number) => MonitorAlertEntries,
  ) {
    const clock = yield* Clock.Clock;
    yield* SubscriptionRef.updateSome(state, (shown) => {
      entries = next(entries, clock.currentTimeMillisUnsafe());
      const nextState = monitorAlertsState(entries);
      return isSameState(nextState, shown) ? Option.none() : Option.some(nextState);
    });
  }, Effect.uninterruptible);

  const checkLevels = Effect.suspend(() => {
    const rules = activeRules;
    if (rules === null) return Effect.void;
    return update((current, nowMs) => evaluateMachineLevels(readMachine(), rules, current, nowMs));
  });

  const check = Effect.fn("MonitorAlerts.check")(function* (rules: MonitorAlertSettings) {
    const ciState =
      rules.jobWaiting.enabled || rules.controllerFailure.enabled ? yield* ci.current() : null;
    yield* update((current, nowMs) => {
      const next = evaluateMonitorAlerts(
        { machine: readMachine(), ci: ciState },
        rules,
        current,
        previousCheckAtMs,
        nowMs,
      );
      previousCheckAtMs = nowMs;
      return next;
    });
  });

  const watch = Effect.fn("MonitorAlerts.watch")(function* (rules: MonitorAlertSettings) {
    if (!Object.values(rules).some(({ enabled }) => enabled)) {
      activeRules = null;
      previousCheckAtMs = null;
      yield* update(() => NO_ALERTS);
      return;
    }
    activeRules = rules;
    yield* checkLevels;
    yield* check(rules).pipe(Effect.repeat(Schedule.spaced(CHECK_INTERVAL)));
  });

  let settingsFailed = false;
  const firstSettings = settings.getSettings.pipe(
    Effect.tapError((error) => {
      if (settingsFailed) return Effect.void;
      settingsFailed = true;
      return Effect.logWarning("Monitor alerts wait for settings that could not be read", {
        error,
      });
    }),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- alerts must come back once settings can be read; a settings change or the service's scope ends it
    Effect.retry(Schedule.spaced(CHECK_INTERVAL)),
  );
  yield* Effect.gen(function* () {
    const changes = yield* settings.subscribeChanges;
    yield* Stream.concat(Stream.succeed(null), changes).pipe(
      // A change replaces a first read that is still being retried.
      Stream.switchMap((changed) =>
        changed === null ? Stream.fromEffect(firstSettings) : Stream.succeed(changed),
      ),
      Stream.map(({ monitorAlerts }) => monitorAlerts),
      Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      Stream.switchMap((rules) => Stream.fromEffect(watch(rules))),
      Stream.runDrain,
    );
  }).pipe(Effect.ignore({ log: true }), Effect.forkScoped);

  return {
    /** Checks the collector's newest result, a sample or a failure. */
    machineChanged: checkLevels,
    subscribeAlerts: (): Stream.Stream<MonitorAlertsState> => SubscriptionRef.changes(state),
    snoozeAlert: Effect.fn("MonitorAlerts.snoozeAlert")((id: string) =>
      update((current, nowMs) => {
        const entry = current.get(id);
        if (entry === undefined || entry.announcedAtMs === null) return current;
        return new Map(current).set(id, { ...entry, snoozedUntilMs: nowMs + SNOOZE_MS });
      }),
    ),
    unsnoozeAlert: Effect.fn("MonitorAlerts.unsnoozeAlert")((id: string) =>
      update((current) => {
        const entry = current.get(id);
        return entry === undefined
          ? current
          : new Map(current).set(id, { ...entry, snoozedUntilMs: null });
      }),
    ),
  };
});
