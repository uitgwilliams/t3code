import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  appendMonitorHistory,
  DEFAULT_SERVER_SETTINGS,
  type HostMonitorSample,
  ServerSettingsError,
  type MonitorAlertsState,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { Mutable } from "effect/Types";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CiSnapshotSource from "./CiSnapshotSource.ts";
import * as MonitorAlerts from "./MonitorAlerts.ts";
import type { MonitorAlertInputs } from "./monitorAlertRules.ts";

const DISK_ID = "diskSpace:local:/data";

/** A full disk, which alerts on the first check. */
const sample: HostMonitorSample = {
  version: 1,
  type: "sample",
  sampledAtMs: 0,
  intervalMs: 30_000,
  os: "linux",
  arch: "x64",
  cpuModel: null,
  uptimeSec: null,
  loadAvg: null,
  cpu: { utilization: null, packageTempC: null, clockMhz: null, throttled: null, cores: [] },
  memory: {
    totalBytes: 1000,
    usedBytes: 500,
    availableBytes: 500,
    cachedBytes: null,
    freeBytes: null,
    swapTotalBytes: null,
    swapUsedBytes: null,
  },
  pressure: { cpu: null, memory: null, io: null, darwinMemoryLevel: null },
  disks: [
    {
      mount: "/data",
      device: null,
      totalBytes: 1000,
      usedBytes: 990,
      freeBytes: 10,
      readBytesPerSec: null,
      writeBytesPerSec: null,
    },
  ],
  network: null,
  processes: null,
};

const ALL_OFF = {
  monitorAlerts: {
    jobWaiting: { enabled: false },
    machineUnreachable: { enabled: false },
    controllerFailure: { enabled: false },
    diskSpace: { enabled: false },
    temperature: { enabled: false },
    memoryPressure: { enabled: false },
    cpuPressure: { enabled: false },
  },
} satisfies ServerSettingsPatch;

const unconfigured: CiSnapshotSource.CiCurrentState = {
  state: "unconfigured",
  staleCause: null,
  receivedVersion: null,
  expectedVersion: null,
  snapshot: null,
  lastGoodAtMs: null,
  repoChecks: null,
};

const fixture = () => {
  const reads = { machine: 0, ci: 0 };
  const warnings: Array<unknown> = [];
  const machine: Mutable<Omit<MonitorAlertInputs["machine"], "id">> = {
    latest: sample,
    failed: false,
    recent: [],
  };
  const environment = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "monitor-alerts-" }),
    Layer.succeed(CiSnapshotSource.CiSnapshotSource, {
      subscribe: () => Stream.empty,
      current: () =>
        Effect.sync(() => {
          reads.ci += 1;
          return unconfigured;
        }),
    }),
    Logger.layer(
      [
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        }),
      ],
      { mergeWithExisting: false },
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const start = MonitorAlerts.make(() => {
    reads.machine += 1;
    return { id: "local", ...machine };
  });
  return { reads, warnings, machine, environment, start };
};

const open = Effect.fn("Fixture.openAlerts")(function* (alerts: Alerts) {
  const states = yield* Queue.unbounded<MonitorAlertsState>();
  yield* alerts.subscribeAlerts().pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  const until = Effect.fn("Fixture.untilAlerts")(function* (
    matches: (state: MonitorAlertsState) => boolean,
  ) {
    while (true) {
      const state = yield* Queue.take(states);
      if (matches(state)) return state;
    }
  });
  return { until };
});

/**
 * For tests that move the clock a long way. The fixed sample would turn into an unreachable
 * machine, whose state file write the test clock does not wait for.
 */
const reachableSettings = ServerSettings.layerTest({
  monitorAlerts: { machineUnreachable: { enabled: false } },
});

const isAnnounced = ({ active }: MonitorAlertsState) => active.length > 0;
/** Changes nothing, and answers only after a check in progress has finished and saved. */
const UNKNOWN_ID = "none";

type Alerts = Effect.Success<ReturnType<typeof fixture>["start"]>;
/** What a client that connects now sees first. */
const currentAlert = (alerts: Alerts) =>
  alerts.unsnoozeAlert(UNKNOWN_ID).pipe(
    Effect.andThen(alerts.subscribeAlerts().pipe(Stream.runHead)),
    Effect.map((state) => Option.getOrThrow(state).active[0]),
  );

const statePath = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join((yield* ServerConfig.ServerConfig).stateDir, "monitor-alerts.json");
});
const readSaved = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const saved = yield* fs.readFileString(yield* statePath);
  return JSON.parse(saved) as { alerts: ReadonlyArray<unknown> };
});

/** Reports each write of the state file as it lands, and can hold the next one on a stuck disk. */
const trackedSaves = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const started = yield* Queue.unbounded<void>();
  const landed = yield* Queue.unbounded<ReadonlyArray<unknown>>();
  let gate: Deferred.Deferred<void> | null = null;
  const tracked: FileSystem.FileSystem = {
    ...fs,
    rename: (from, to) =>
      Effect.gen(function* () {
        yield* Queue.offer(started, undefined);
        if (gate !== null) yield* Deferred.await(gate);
        yield* fs.rename(from, to);
        const saved = JSON.parse(yield* fs.readFileString(to)) as { alerts: Array<unknown> };
        yield* Queue.offer(landed, saved.alerts);
      }).pipe(Effect.uninterruptible),
  };
  const hold = Effect.sync(() => {
    const held = Deferred.makeUnsafe<void>();
    gate = held;
    return Effect.suspend(() => {
      gate = null;
      return Deferred.succeed(held, undefined);
    });
  });
  return { started, landed, hold, fs: tracked };
});

const withMemory = (someAvg10: number): HostMonitorSample => ({
  ...sample,
  pressure: { ...sample.pressure, memory: { someAvg10, fullAvg10: 0 } },
});

describe("monitor alerts", () => {
  it.effect("keeps an announced problem and its snooze across a restart", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const snoozedUntilMs = yield* Effect.gen(function* () {
        const alerts = yield* start;
        const client = yield* open(alerts);
        yield* client.until(isAnnounced);
        yield* alerts.snoozeAlert(DISK_ID);
        return (yield* currentAlert(alerts))?.snoozedUntilMs;
      }).pipe(Effect.scoped);
      expect(snoozedUntilMs).toBe(1000 + 60 * 60_000);

      yield* TestClock.adjust("30 seconds");
      const alerts = yield* start;
      const client = yield* open(alerts);
      const checked = yield* client.until(({ active }) => active[0]?.cantTell === false);
      expect(checked.active).toMatchObject([{ id: DISK_ID, announcedAtMs: 1000, snoozedUntilMs }]);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("starts with an unreadable state file, warns once and replaces it", () => {
    const { environment, start, warnings } = fixture();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* statePath, "{broken");
      const run = Effect.gen(function* () {
        const alerts = yield* start;
        const client = yield* open(alerts);
        yield* client.until(isAnnounced);
        yield* alerts.unsnoozeAlert(UNKNOWN_ID);
      }).pipe(Effect.scoped);
      yield* run;
      yield* run;
      expect(warnings).toHaveLength(1);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("shares a snooze with every client until it is undone or an hour passes", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      const alerts = yield* start;
      const first = yield* open(alerts);
      const second = yield* open(alerts);
      yield* first.until(isAnnounced);
      yield* second.until(isAnnounced);
      const snoozed = ({ active }: MonitorAlertsState) => active[0]?.snoozedUntilMs != null;
      const awake = ({ active }: MonitorAlertsState) => active[0]?.snoozedUntilMs === null;

      yield* alerts.snoozeAlert(DISK_ID);
      yield* first.until(snoozed);
      yield* second.until(snoozed);
      yield* alerts.unsnoozeAlert(DISK_ID);
      yield* first.until(awake);
      yield* second.until(awake);

      yield* alerts.snoozeAlert(DISK_ID);
      yield* TestClock.adjust("59 minutes");
      expect(yield* currentAlert(alerts)).toMatchObject({ snoozedUntilMs: 3_600_000 });
      yield* TestClock.adjust("1 minute");
      expect(yield* currentAlert(alerts)).toMatchObject({ snoozedUntilMs: null });
    }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
  });

  it.effect("checks once a minute, and does nothing at all with every rule off", () => {
    const { environment, start, reads } = fixture();
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const alerts = yield* start;
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      yield* alerts.unsnoozeAlert(UNKNOWN_ID);
      yield* TestClock.adjust("10 minutes");
      expect(reads).toEqual({ machine: 12, ci: 11 });

      yield* settings.updateSettings(ALL_OFF);
      yield* client.until(({ active, cantTell }) => active.length + cantTell.length === 0);
      yield* alerts.unsnoozeAlert(UNKNOWN_ID);
      yield* TestClock.adjust("10 minutes");
      expect(reads).toEqual({ machine: 12, ci: 11 });

      yield* settings.updateSettings({ monitorAlerts: DEFAULT_SERVER_SETTINGS.monitorAlerts });
      yield* client.until(isAnnounced);
    }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
  });

  it.effect("tells a caller that snoozes nothing about the alerts", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      const alerts = yield* start;
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      expect(yield* alerts.snoozeAlert(DISK_ID)).toBeUndefined();
      yield* client.until(({ active }) => active[0]?.snoozedUntilMs === 3_600_000);
      expect(yield* alerts.unsnoozeAlert(DISK_ID)).toBeUndefined();
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("has saved an alert by the time a client sees it", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const client = yield* open(yield* start);
      yield* client.until(isAnnounced);
      expect((yield* readSaved).alerts).toMatchObject([{ target: "/data", announcedAtMs: 1000 }]);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("shows an alert it cannot save, and saves its first time a minute later", () => {
    const { environment, start, warnings } = fixture();
    return Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const fs = yield* FileSystem.FileSystem;
      const file = yield* statePath;
      // A folder in the place of the file can be neither read nor replaced.
      yield* fs.makeDirectory(file, { recursive: true });
      const alerts = yield* start;
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      // The clock must not run ahead of the first minute check, whose save fails as well.
      yield* alerts.unsnoozeAlert(UNKNOWN_ID);
      expect(warnings).toHaveLength(2);
      yield* fs.remove(file, { recursive: true });
      yield* TestClock.adjust("1 minute");
      yield* alerts.unsnoozeAlert(UNKNOWN_ID);
      expect((yield* readSaved).alerts).toMatchObject([{ target: "/data", announcedAtMs: 1000 }]);
      expect(warnings).toHaveLength(2);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("shows an alert after 3 seconds of a stuck save, and saves the newest after it", () => {
    const { environment, start, machine, warnings } = fixture();
    return Effect.gen(function* () {
      const saves = yield* trackedSaves;
      const release = yield* saves.hold;
      const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      const client = yield* open(alerts);
      yield* Queue.take(saves.started);
      yield* TestClock.adjust("2999 millis");
      const early = yield* alerts.subscribeAlerts().pipe(Stream.runHead);
      expect(Option.getOrThrow(early).active).toEqual([]);
      yield* TestClock.adjust("1 millis");
      yield* client.until(isAnnounced);
      expect(warnings).toHaveLength(1);

      // From here the test clock stands still, so nothing can wait for the save again.
      const showsMemory = ({ active }: MonitorAlertsState) =>
        active.some(({ rule }) => rule === "memoryPressure");
      machine.latest = withMemory(99);
      yield* alerts.machineChanged;
      yield* client.until(showsMemory);
      machine.latest = withMemory(0);
      yield* alerts.machineChanged;
      yield* client.until((state) => !showsMemory(state));
      yield* alerts.snoozeAlert(DISK_ID);
      yield* client.until(({ active }) => active[0]?.snoozedUntilMs === 3_603_000);
      yield* alerts.unsnoozeAlert(DISK_ID);
      yield* client.until(({ active }) => active[0]?.snoozedUntilMs === null);
      yield* alerts.snoozeAlert(DISK_ID);
      expect(yield* Queue.size(saves.started)).toBe(0);

      yield* release;
      expect(yield* Queue.take(saves.landed)).toMatchObject([{ rule: "diskSpace" }]);
      const newest = [
        { rule: "diskSpace", announcedAtMs: 0, active: true, snoozedUntilMs: 3_603_000 },
        { rule: "memoryPressure", announcedAtMs: 3000, active: false },
      ];
      expect(yield* Queue.take(saves.landed)).toMatchObject(newest);
      expect((yield* readSaved).alerts).toMatchObject(newest);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("keeps two quick changes while it waits for a save", () => {
    const { environment, start, machine } = fixture();
    machine.latest = withMemory(0);
    return Effect.gen(function* () {
      const saves = yield* trackedSaves;
      const release = yield* saves.hold;
      const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      yield* Queue.take(saves.started);
      machine.latest = withMemory(99);
      yield* alerts.machineChanged;
      machine.latest = withMemory(0);
      yield* alerts.machineChanged;
      yield* release;
      expect(yield* Queue.take(saves.landed)).toMatchObject([{ rule: "diskSpace" }]);
      expect(yield* Queue.take(saves.landed)).toMatchObject([
        { rule: "diskSpace" },
        { rule: "memoryPressure", announcedAtMs: 0 },
      ]);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("follows a change of the rules during a stuck save", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const saves = yield* trackedSaves;
      const release = yield* saves.hold;
      const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      const client = yield* open(alerts);
      yield* Queue.take(saves.started);
      yield* TestClock.adjust("3 seconds");
      yield* client.until(isAnnounced);
      yield* settings.updateSettings({ monitorAlerts: { diskSpace: { enabled: false } } });
      yield* client.until(({ active }) => active.length === 0);
      yield* settings.updateSettings(ALL_OFF);
      yield* client.until(({ active, cantTell }) => active.length + cantTell.length === 0);
      yield* release;
      expect(yield* Queue.take(saves.landed)).toHaveLength(1);
      expect(yield* Queue.take(saves.landed)).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect.each(["before", "after"])("closes during a stuck save, %s it is given up", (when) => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      const saves = yield* trackedSaves;
      const release = yield* saves.hold;
      const scope = yield* Scope.make();
      const alerts = yield* start.pipe(
        Effect.provideService(FileSystem.FileSystem, saves.fs),
        Scope.provide(scope),
      );
      yield* Queue.take(saves.started);
      if (when === "after") {
        const client = yield* open(alerts);
        yield* TestClock.adjust("3 seconds");
        yield* client.until(isAnnounced);
      }
      const closed = yield* Scope.close(scope, Exit.void).pipe(
        Effect.timeoutOption("1 minute"),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 minute");
      expect(Option.isSome(yield* Fiber.join(closed))).toBe(true);
      yield* release;
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("checks each result of the collector without waiting for the minute", () => {
    const { environment, start, machine, reads } = fixture();
    machine.latest = null;
    return Effect.gen(function* () {
      const alerts = yield* start;
      const client = yield* open(alerts);
      yield* client.until(({ cantTell }) => cantTell.length > 0);
      machine.latest = sample;
      yield* alerts.machineChanged;
      yield* client.until(({ active }) => active[0]?.cantTell === false);
      machine.failed = true;
      yield* alerts.machineChanged;
      yield* client.until(({ active }) => active[0]?.cantTell === true);
      expect(reads.ci).toBe(1);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("clears with no view open, and still undoes a snooze after that", () => {
    const { environment, start, machine } = fixture();
    return Effect.gen(function* () {
      const saves = yield* trackedSaves;
      const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      yield* alerts.snoozeAlert(DISK_ID);
      const [disk] = sample.disks;
      for (let atMs = 30_000; atMs <= 11 * 60_000; atMs += 30_000) {
        yield* TestClock.adjust("30 seconds");
        const latest = { ...sample, sampledAtMs: atMs, disks: [{ ...disk!, freeBytes: 500 }] };
        machine.recent = appendMonitorHistory(
          { recent: machine.recent, minute: [] },
          latest,
        ).recent;
        machine.latest = latest;
        yield* alerts.machineChanged;
      }
      // Announced, snoozed, recovered, and clear for 10 minutes. The test clock can run ahead of
      // these saves, which are real file work.
      for (let save = 0; save < 3; save++) yield* Queue.take(saves.landed);
      expect(yield* Queue.take(saves.landed)).toMatchObject([
        { target: "/data", announcedAtMs: null, snoozedUntilMs: 3_600_000 },
      ]);
      yield* alerts.unsnoozeAlert(DISK_ID);
      expect(yield* Queue.take(saves.landed)).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
  });

  const failingSettings = (failures: number) => {
    const failedOnce = Deferred.makeUnsafe<void>();
    let reads = 0;
    const layer = Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.map(ServerSettings.ServerSettingsService, (settings) => ({
        ...settings,
        getSettings: Effect.suspend(() => {
          reads += 1;
          if (reads > failures) return settings.getSettings;
          Deferred.doneUnsafe(failedOnce, Effect.void);
          return Effect.fail(
            new ServerSettingsError({
              settingsPath: "settings.json",
              operation: "read-secret",
              cause: "example",
            }),
          );
        }),
      })),
    ).pipe(Layer.provide(ServerSettings.layerTest()));
    return { layer, failedOnce };
  };

  it.effect("reads settings again after a failed first read, and warns once", () => {
    const { environment, start, warnings, machine } = fixture();
    const { layer, failedOnce } = failingSettings(2);
    machine.latest = { ...sample, sampledAtMs: 120_000 };
    return Effect.gen(function* () {
      const client = yield* open(yield* start);
      yield* Deferred.await(failedOnce);
      // One more than the failures, because the first wait may start after the clock moved.
      for (let minute = 0; minute < 3; minute++) yield* TestClock.adjust("1 minute");
      yield* client.until(isAnnounced);
      // The clock may have run ahead of the save, which then warns as well.
      const aboutSettings = warnings.filter((warning) => String(warning).includes("settings"));
      expect(aboutSettings).toHaveLength(1);
    }).pipe(Effect.provide(Layer.merge(environment, layer)));
  });

  it.effect("uses a settings change while the first read keeps failing", () => {
    const { environment, start } = fixture();
    const { layer, failedOnce } = failingSettings(Infinity);
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const client = yield* open(yield* start);
      yield* Deferred.await(failedOnce);
      yield* settings.updateSettings({ monitorAlerts: { cpuPressure: { enabled: true } } });
      yield* client.until(isAnnounced);
    }).pipe(Effect.provide(Layer.merge(environment, layer)));
  });
});
