import { MonitorAlertRule, MonitorAlertsState } from "@t3tools/contracts/monitors";
import type { MonitorAlertSettings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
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

const STATE_FILE = /^monitor-alerts-(\d{1,15})\.json$/;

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
const encodeEntries = (entries: MonitorAlertEntries) =>
  JSON.stringify({ version: 1, alerts: savedMonitorAlerts(entries) });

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

  /** Null while every rule is off or the settings are not known yet. */
  let activeRules: MonitorAlertSettings | null = null;
  let previousCheckAtMs: number | null = null;
  let entries = NO_ALERTS;

  let ownFile: string | null = null;
  let olderFiles: Array<string> = [];
  let savedJson: string | null = null;
  let failedJson: string | null = null;
  let warnedAboutSave = false;

  const fileOf = (number: number) => path.join(stateDir, `monitor-alerts-${number}.json`);
  const fileNumbers = fs.readDirectory(stateDir).pipe(
    Effect.map((names) =>
      names
        .map((name) => Number(STATE_FILE.exec(name)?.[1]))
        .filter((number) => number > 0)
        .toSorted((left, right) => right - left),
    ),
  );

  // Empty reservations can be skipped. A corrupt newest save starts empty instead of rolling back.
  yield* Effect.gen(function* () {
    const numbers = yield* fileNumbers;
    if (numbers.length === 0) savedJson = encodeEntries(NO_ALERTS);
    for (const number of numbers) {
      const contents = yield* fs.readFileString(fileOf(number));
      if (contents === "") continue;
      const { alerts } = yield* decodeSavedState(contents);
      entries = restoreMonitorAlerts(alerts, readMachine().id, yield* Clock.currentTimeMillis);
      return;
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Monitor alerts could not be read; starting without them", {
        reason: error._tag === "PlatformError" ? error.reason._tag : "invalid contents",
      }),
    ),
  );
  const state = yield* SubscriptionRef.make(monitorAlertsState(NO_ALERTS));

  // Each service claims its own number. A late write can only replace its own file.
  const claimFile = Effect.gen(function* () {
    const numbers = yield* fileNumbers;
    const file = fileOf((numbers[0] ?? 0) + 1);
    yield* fs.writeFileString(file, "", { flag: "wx", mode: 0o600 });
    olderFiles = numbers.map(fileOf);
    return file;
  }).pipe(
    Effect.retry({
      times: 3,
      while: (error) => error.reason._tag === "AlreadyExists",
    }),
  );

  const save = Effect.fn("MonitorAlerts.save")(function* (json: string) {
    ownFile ??= yield* claimFile;
    yield* writeFileStringAtomically({ filePath: ownFile, contents: json });
    savedJson = json;
    failedJson = null;
    warnedAboutSave = false;
    for (const file of olderFiles.splice(0)) yield* Effect.ignore(fs.remove(file));
  });

  const saveRequests = yield* Queue.sliding<void>(1);
  // A filesystem write may survive interruption. Close signals the writer without joining it.
  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      yield* Queue.take(saveRequests);
      const json = encodeEntries(entries);
      if (json === savedJson || json === failedJson) return;
      yield* save(json).pipe(
        Effect.catch((error) => {
          failedJson = json;
          if (warnedAboutSave) return Effect.void;
          warnedAboutSave = true;
          return Effect.logWarning("Monitor alerts could not be saved; trying again later", {
            reason: error.reason._tag,
          });
        }),
      );
    }).pipe(Effect.forever, Effect.forkDetach),
    (writer) => Effect.sync(() => writer.interruptUnsafe()),
  );

  let checkedCi = false;
  /** Evaluates and shows a change in one step, so clients see changes in order. */
  const update = Effect.fn("MonitorAlerts.update")(function* (
    next: (current: MonitorAlertEntries, nowMs: number) => MonitorAlertEntries,
    retrySave = false,
  ) {
    const clock = yield* Clock.Clock;
    yield* SubscriptionRef.updateSome(state, (shown) => {
      entries = next(entries, clock.currentTimeMillisUnsafe());
      const nextState = monitorAlertsState(entries, checkedCi);
      return isSameState(nextState, shown) ? Option.none() : Option.some(nextState);
    });
    if (retrySave) failedJson = null;
    yield* Queue.offer(saveRequests, undefined);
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
      checkedCi = true;
      previousCheckAtMs = nowMs;
      return next;
    }, true);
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
