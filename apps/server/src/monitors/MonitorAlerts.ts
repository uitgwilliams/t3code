import {
  MonitorAlertRule,
  type MonitorAlertSettings,
  MonitorAlertsState,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CiSnapshotSource from "./CiSnapshotSource.ts";
import {
  evaluateMachineLevels,
  evaluateMonitorAlerts,
  monitorAlertsState,
  restoreMonitorAlerts,
  savedMonitorAlerts,
  type MonitorAlertEntries,
  type MonitorAlertInputs,
} from "./monitorAlertRules.ts";

const CHECK_INTERVAL = Duration.minutes(1);
const SNOOZE_MS = Duration.toMillis(Duration.hours(1));
const STATE_FILE = "monitor-alerts.json";

const SavedState = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    alerts: Schema.Array(
      Schema.Struct({
        rule: MonitorAlertRule,
        machineId: Schema.NullOr(Schema.String),
        target: Schema.NullOr(Schema.String),
        announcedAtMs: Schema.NullOr(Schema.Finite),
        active: Schema.Boolean,
        snoozedUntilMs: Schema.NullOr(Schema.Finite),
      }),
    ),
  }),
);
const decodeSavedState = Schema.decodeEffect(SavedState);
const encodeSavedState = Schema.encodeSync(SavedState);
const encodeEntries = (entries: MonitorAlertEntries) =>
  encodeSavedState({ version: 1, alerts: savedMonitorAlerts(entries) });

const isSameState = Schema.toEquivalence(MonitorAlertsState);
const NO_ALERTS: MonitorAlertEntries = new Map();

/** Checks the alert rules against what the monitors already collect. */
export const make = Effect.fn("MonitorAlerts.make")(function* (
  readMachine: () => MonitorAlertInputs["machine"],
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const ci = yield* CiSnapshotSource.CiSnapshotSource;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, STATE_FILE);
  const mutex = yield* Semaphore.make(1);

  let savedJson: string | null = null;
  let failedJson: string | null = null;
  let previousCheckAtMs: number | null = null;

  // An unreadable file must not stop the server. A problem that is still there is then announced
  // once more, which is allowed: hiding it would be worse. The next check replaces the file.
  let entries = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeSavedState),
    Effect.map(({ alerts }) => {
      const restored = restoreMonitorAlerts(alerts);
      savedJson = encodeEntries(restored);
      return restored;
    }),
    Effect.catch((error) => {
      if (error._tag === "PlatformError" && error.reason._tag === "NotFound") {
        savedJson = encodeEntries(NO_ALERTS);
        return Effect.succeed(NO_ALERTS);
      }
      return Effect.logWarning("Monitor alerts could not be read; starting without them", {
        reason: error._tag === "PlatformError" ? error.reason._tag : "invalid contents",
      }).pipe(Effect.as(NO_ALERTS));
    }),
  );
  // Bounded, because a save on a stuck disk holds up the checks.
  const machineResults = yield* PubSub.sliding<MonitorAlertInputs["machine"]>(128);
  const state = yield* SubscriptionRef.make(monitorAlertsState(entries));

  const save = Effect.fn("MonitorAlerts.save")(function* (retry: boolean) {
    const json = encodeEntries(entries);
    if (json === savedJson || (json === failedJson && !retry)) return;
    yield* writeFileStringAtomically({ filePath, contents: json }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.matchEffect({
        onSuccess: () =>
          Effect.sync(() => {
            savedJson = json;
            failedJson = null;
          }),
        onFailure: (error) => {
          const isRepeat = failedJson !== null;
          failedJson = json;
          if (isRepeat) return Effect.void;
          return Effect.logWarning("Monitor alerts could not be saved; retrying every minute", {
            reason: error.reason._tag,
          });
        },
      }),
    );
  });

  const update = Effect.fn("MonitorAlerts.update")(
    function* (
      next: (current: MonitorAlertEntries, nowMs: number) => MonitorAlertEntries,
      retrySave = false,
    ) {
      entries = next(entries, yield* Clock.currentTimeMillis);
      // Saved first, so a restart cannot announce again what a client has already seen. A failed
      // save does not hide the problem: a full disk is one of the things to report.
      yield* save(retrySave);
      const nextState = monitorAlertsState(entries);
      const currentState = yield* SubscriptionRef.get(state);
      if (!isSameState(nextState, currentState)) {
        yield* SubscriptionRef.set(state, nextState);
      }
    },
    Effect.uninterruptible,
    mutex.withPermits(1),
  );

  const check = Effect.fn("MonitorAlerts.check")(function* (rules: MonitorAlertSettings) {
    const usesCi = rules.jobWaiting.enabled || rules.controllerFailure.enabled;
    const ciState = usesCi ? yield* ci.current() : null;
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
    }, true);
  });

  const watch = Effect.fn("MonitorAlerts.watch")(function* (rules: MonitorAlertSettings) {
    if (!Object.values(rules).some(({ enabled }) => enabled)) {
      return yield* update(() => {
        previousCheckAtMs = null;
        return NO_ALERTS;
      });
    }
    const checkLevels = (machine: MonitorAlertInputs["machine"]) =>
      update((current, nowMs) => evaluateMachineLevels(machine, rules, current, nowMs));
    const results = yield* PubSub.subscribe(machineResults);
    yield* checkLevels(readMachine());
    yield* Effect.all(
      [
        check(rules).pipe(Effect.repeat(Schedule.spaced(CHECK_INTERVAL))),
        Stream.fromSubscription(results).pipe(Stream.runForEach(checkLevels)),
      ],
      { concurrency: "unbounded", discard: true },
    );
  }, Effect.scoped);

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
    /** Checks the collector's newest result, a sample or a failure. Never waits for the check. */
    machineChanged: Effect.suspend(() => PubSub.publish(machineResults, readMachine())),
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
