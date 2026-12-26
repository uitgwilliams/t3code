import {
  MonitorAlertRule,
  type MonitorAlertSettings,
  MonitorAlertsState,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
/** Longer than a save that retries a locked file, which takes about two seconds. */
const SAVE_WAIT = Duration.seconds(3);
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
  const scope = yield* Effect.scope;

  /** Null while every rule is off or the settings are not known yet. */
  let activeRules: MonitorAlertSettings | null = null;
  let saving: Fiber.Fiber<void> | null = null;
  let warnedAboutSave = false;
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
  const state = yield* SubscriptionRef.make(monitorAlertsState(entries));

  const warnAboutSave = Effect.fn("MonitorAlerts.warnAboutSave")(function* (reason: string) {
    if (warnedAboutSave) return;
    warnedAboutSave = true;
    yield* Effect.logWarning("Monitor alerts could not be saved; trying again later", { reason });
  });

  const save = Effect.fn("MonitorAlerts.save")(
    function* (json: string) {
      yield* writeFileStringAtomically({ filePath, contents: json });
      savedJson = json;
      failedJson = null;
      warnedAboutSave = false;
    },
    (effect, json) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catch((error) => {
          failedJson = json;
          return warnAboutSave(error.reason._tag);
        }),
        Effect.ensuring(
          Effect.sync(() => {
            saving = null;
          }),
        ),
      ),
  );
  // Stuck file work ignores an interrupt, so nothing may wait for a save to end. Registered before
  // any other work of the scope, so that it runs last and no later save can start.
  yield* Effect.addFinalizer(() => Effect.sync(() => saving?.interruptUnsafe()));

  /**
   * Saves first, so a restart cannot announce again what a client has already seen. A save that
   * fails or hangs does not hide the problem: a full disk is one of the things to report.
   */
  const show: (retrySave: boolean) => Effect.Effect<void> = Effect.fn("MonitorAlerts.show")(
    function* (retrySave: boolean) {
      const shown = entries;
      const json = encodeEntries(shown);
      // One save at a time, so an older state never replaces a newer one.
      if (saving === null && json !== savedJson && (json !== failedJson || retrySave)) {
        const started = yield* Effect.forkDetach(save(json)).pipe(
          Effect.tap((fiber) =>
            Effect.sync(() => {
              saving = fiber;
            }),
          ),
          Effect.uninterruptible,
        );
        const ended = yield* Fiber.await(started).pipe(Effect.timeoutOption(SAVE_WAIT));
        if (Option.isNone(ended)) {
          yield* warnAboutSave("TimedOut");
          // Changes from now on are shown without a save, so the newest is saved after this one.
          yield* Fiber.await(started).pipe(
            Effect.andThen(Effect.suspend(() => show(false))),
            Effect.forkIn(scope),
          );
        }
      }
      const nextState = monitorAlertsState(shown);
      if (!isSameState(nextState, yield* SubscriptionRef.get(state))) {
        yield* SubscriptionRef.set(state, nextState);
      }
    },
    mutex.withPermits(1),
  );

  /** Never waits for a save. The returned fiber ends once clients can see the change. */
  const update = Effect.fn("MonitorAlerts.update")(function* (
    next: (current: MonitorAlertEntries, nowMs: number) => MonitorAlertEntries,
    retrySave = false,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    entries = next(entries, nowMs);
    return yield* Effect.forkIn(show(retrySave), scope);
  }, Effect.uninterruptible);

  const checkLevels = Effect.suspend(() => {
    const rules = activeRules;
    if (rules === null) return Effect.void;
    return update((current, nowMs) =>
      evaluateMachineLevels(readMachine(), rules, current, nowMs),
    ).pipe(Effect.asVoid);
  });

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
      }).pipe(Effect.flatMap(Fiber.join)),
    ),
    unsnoozeAlert: Effect.fn("MonitorAlerts.unsnoozeAlert")((id: string) =>
      update((current) => {
        const entry = current.get(id);
        return entry === undefined
          ? current
          : new Map(current).set(id, { ...entry, snoozedUntilMs: null });
      }).pipe(Effect.flatMap(Fiber.join)),
    ),
  };
});
