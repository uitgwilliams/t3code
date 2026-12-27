import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  appendMonitorHistory,
  type HostMonitorSample,
  type MonitorAlertsState,
} from "@t3tools/contracts/monitors";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CiSnapshotSource from "./CiSnapshotSource.ts";
import { parseCiSnapshot } from "./ciSnapshotParser.ts";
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
  controllerValidity: null,
  droppedJobRows: null,
  droppedControllerRows: null,
};

/** Closing does not wait for a save, which can add a file while its folder is being removed. */
const tolerantTempFolders = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs): FileSystem.FileSystem => ({
    ...fs,
    makeTempDirectoryScoped: (options) =>
      Effect.acquireRelease(fs.makeTempDirectory(options), (folder) =>
        fs.remove(folder, { recursive: true }).pipe(Effect.retry({ times: 5 }), Effect.orDie),
      ),
  })),
);

const storage = ServerConfig.layerTest(process.cwd(), { prefix: "monitor-alerts-" }).pipe(
  Layer.provide(tolerantTempFolders),
);

const fixture = () => {
  const reads = { machine: 0, ci: 0 };
  const warnings: Array<unknown> = [];
  const warned = Deferred.makeUnsafe<void>();
  const machine: Types.Mutable<Omit<MonitorAlertInputs["machine"], "id">> = {
    latest: sample,
    failed: false,
    recent: [],
  };
  const environment = Layer.mergeAll(
    storage,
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
          if (logLevel !== "Warn") return;
          warnings.push(message);
          Deferred.doneUnsafe(warned, Effect.void);
        }),
      ],
      { mergeWithExisting: false },
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const start = MonitorAlerts.make(() => {
    reads.machine += 1;
    return { id: "local", ...machine };
  });
  return { reads, warnings, warned, machine, environment, start };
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

/** For tests that move the clock so far that the fixed sample would mean an unreachable machine. */
const reachableSettings = ServerSettings.layerTest({
  monitorAlerts: { machineUnreachable: { enabled: false } },
});

const isAnnounced = ({ active }: MonitorAlertsState) => active.length > 0;

type Alerts = Effect.Success<ReturnType<typeof fixture>["start"]>;
/** What a client that connects now sees first. */
const currentAlerts = (alerts: Alerts) =>
  alerts.subscribeAlerts().pipe(
    Stream.runHead,
    Effect.map((state) => Option.getOrThrow(state).active),
  );

const writeStateFile = Effect.fn("Fixture.writeStateFile")(function* (
  number: number,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  yield* fs.writeFileString(path.join(stateDir, `monitor-alerts-${number}.json`), contents);
});

interface SavedAlert {
  readonly rule: string;
  readonly announcedAtMs: number | null;
  readonly active: boolean;
  readonly snoozedUntilMs: number | null;
}

/** Reports each write of a state file as it lands. It can hold writes on a stuck disk or fail them. */
const trackedSaves = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const started = yield* Queue.unbounded<void>();
  const landed = yield* Queue.unbounded<ReadonlyArray<SavedAlert>>();
  const disk = { full: false };
  let gate: Deferred.Deferred<void> | null = null;
  const tracked: FileSystem.FileSystem = {
    ...fs,
    rename: (from, to) =>
      Effect.gen(function* () {
        yield* Queue.offer(started, undefined);
        if (gate !== null) yield* Deferred.await(gate);
        // A missing source fails like a full disk.
        yield* fs.rename(disk.full ? `${from}.missing` : from, to);
        const saved = JSON.parse(yield* fs.readFileString(to)) as { alerts: Array<SavedAlert> };
        yield* Queue.offer(landed, saved.alerts);
      }).pipe(Effect.uninterruptible),
  };
  /** Holds every write from now on. The answer releases them, unless they are held again. */
  const hold = Effect.sync(() => {
    const held = Deferred.makeUnsafe<void>();
    gate = held;
    return Effect.suspend(() => {
      if (gate === held) gate = null;
      return Deferred.succeed(held, undefined);
    });
  });
  /** Quick changes can share one write, so tests wait for contents and do not count writes. */
  const untilLanded = Effect.fn("Fixture.untilLanded")(function* (
    matches: (saved: ReadonlyArray<SavedAlert>) => boolean,
  ) {
    while (true) {
      const saved = yield* Queue.take(landed);
      if (matches(saved)) return saved;
    }
  });
  return { started, landed, untilLanded, hold, disk, fs: tracked };
});

const hasRule =
  (rule: string) =>
  (alerts: ReadonlyArray<{ readonly rule: string }>): boolean =>
    alerts.some((alert) => alert.rule === rule);
const isSnoozed = (alerts: ReadonlyArray<SavedAlert>) =>
  alerts.some(({ snoozedUntilMs }) => snoozedUntilMs !== null);

const savedDisk = {
  rule: "diskSpace",
  machineId: "local",
  target: "/data",
  active: true,
  announcedAtMs: 1_000,
  snoozedUntilMs: null,
};

const healthyDisk = (sampledAtMs: number): HostMonitorSample => ({
  ...sample,
  sampledAtMs,
  disks: sample.disks.map((disk) => ({ ...disk, freeBytes: 500 })),
});

const withMemory = (someAvg10: number): HostMonitorSample => ({
  ...sample,
  pressure: { ...sample.pressure, memory: { someAvg10, fullAvg10: 0 } },
});

describe("monitor alerts", () => {
  it.effect("keeps an ongoing announcement, snooze, and undo across restarts", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      const saves = yield* trackedSaves;
      const tracked = start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      yield* TestClock.setTime(1_000);
      yield* Effect.gen(function* () {
        const alerts = yield* tracked;
        yield* (yield* open(alerts)).until(isAnnounced);
        yield* alerts.snoozeAlert(DISK_ID);
        yield* saves.untilLanded(isSnoozed);
      }).pipe(Effect.scoped);

      if ((yield* HostProcess.Platform) !== "win32") {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        expect((yield* fs.stat(path.join(stateDir, "monitor-alerts-1.json"))).mode & 0o777).toBe(
          0o600,
        );
      }

      yield* TestClock.adjust("30 seconds");
      yield* Effect.gen(function* () {
        const alerts = yield* tracked;
        const shown = yield* (yield* open(alerts)).until(isAnnounced);
        expect(shown.active).toMatchObject([{ announcedAtMs: 1_000, snoozedUntilMs: 3_601_000 }]);
        yield* alerts.unsnoozeAlert(DISK_ID);
        yield* saves.untilLanded((saved) => hasRule("diskSpace")(saved) && !isSnoozed(saved));
      }).pipe(Effect.scoped);
      const shown = yield* (yield* open(yield* start)).until(isAnnounced);
      expect(shown.active).toMatchObject([{ announcedAtMs: 1_000, snoozedUntilMs: null }]);
    }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
  });

  it.effect.each([false, true])(
    "announces a new failure after the last save, previous alert active = %s",
    (active) => {
      const { environment, start, machine } = fixture();
      return Effect.gen(function* () {
        // Inactive: the recovery was saved but the ten healthy minutes that followed were lost.
        // Active: the server stopped before saving the recovery itself.
        yield* writeStateFile(
          1,
          JSON.stringify({ version: 1, alerts: [{ ...savedDisk, active }] }),
        );
        yield* TestClock.setTime(661_000);
        machine.latest = active ? healthyDisk(661_000) : { ...sample, sampledAtMs: 661_000 };
        const alerts = yield* start;
        const client = yield* open(alerts);
        if (active) {
          // Wait for a known machine reading so the update below follows the restart's clear.
          yield* client.until(({ cantTell }) =>
            cantTell.some(({ rule }) => rule === "temperature"),
          );
          expect(yield* currentAlerts(alerts)).toEqual([]);
          yield* TestClock.adjust("30 seconds");
          machine.latest = { ...sample, sampledAtMs: 691_000 };
          yield* alerts.machineChanged;
        }
        const shown = yield* client.until(isAnnounced);
        expect(shown.active).toMatchObject([{ announcedAtMs: active ? 691_000 : 661_000 }]);
      }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
    },
  );

  it.effect.each(["truncated", "newer"])("starts empty with a %s newest file", (kind) => {
    const { environment, start, warnings } = fixture();
    return Effect.gen(function* () {
      yield* writeStateFile(1, JSON.stringify({ version: 1, alerts: [savedDisk] }));
      yield* writeStateFile(
        2,
        kind === "truncated" ? '{"version":1,' : '{"version":2,"alerts":[]}',
      );
      yield* TestClock.setTime(2_000);
      const shown = yield* (yield* open(yield* start)).until(isAnnounced);
      expect(shown.active).toMatchObject([{ announcedAtMs: 2_000 }]);
      expect(warnings).toHaveLength(1);
    }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
  });

  it.effect("ignores an expired snooze, disabled rule, and removed machine after restart", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      yield* writeStateFile(
        1,
        JSON.stringify({
          version: 1,
          alerts: [
            { ...savedDisk, snoozedUntilMs: 2_000 },
            { ...savedDisk, machineId: "removed" },
            { ...savedDisk, target: null, rule: "cpuPressure" },
          ],
        }),
      );
      yield* TestClock.setTime(2_000);
      const shown = yield* (yield* open(yield* start)).until(isAnnounced);
      expect(shown.active).toMatchObject([
        { id: DISK_ID, announcedAtMs: 1_000, snoozedUntilMs: null },
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          environment,
          ServerSettings.layerTest({
            monitorAlerts: { cpuPressure: { enabled: false } },
          }),
        ),
      ),
    );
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
      expect(yield* currentAlerts(alerts)).toMatchObject([{ snoozedUntilMs: 3_600_000 }]);
      yield* TestClock.adjust("1 minute");
      expect(yield* currentAlerts(alerts)).toMatchObject([{ snoozedUntilMs: null }]);
    }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
  });

  it.effect("checks once a minute, and does nothing at all with every rule off", () => {
    const { environment, start, reads, machine } = fixture();
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const alerts = yield* start;
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      yield* TestClock.adjust("10 minutes");
      expect(reads).toEqual({ machine: 12, ci: 11 });

      yield* settings.updateSettings(ALL_OFF);
      yield* client.until(({ active, cantTell }) => active.length + cantTell.length === 0);
      yield* TestClock.adjust("10 minutes");
      expect(reads).toEqual({ machine: 12, ci: 11 });

      machine.latest = { ...sample, sampledAtMs: 20 * 60_000 };
      yield* settings.updateSettings({ monitorAlerts: DEFAULT_SERVER_SETTINGS.monitorAlerts });
      const reenabled = yield* client.until(({ active }) =>
        active.some((alert) => alert.id === DISK_ID && !alert.cantTell),
      );
      expect(reenabled.active).toMatchObject([
        { id: DISK_ID, announcedAtMs: 20 * 60_000, cantTell: false },
      ]);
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

  it.effect("shows an alert it cannot save, and saves its first time a minute later", () => {
    const { environment, start, warnings, warned } = fixture();
    return Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const saves = yield* trackedSaves;
      saves.disk.full = true;
      const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      yield* Deferred.await(warned);
      saves.disk.full = false;
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(saves.landed)).toMatchObject([
        { rule: "diskSpace", announcedAtMs: 1000 },
      ]);
      expect(warnings).toHaveLength(1);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("shows a short problem and its recovery as two updates during a stuck save", () => {
    const { environment, start, machine } = fixture();
    machine.latest = withMemory(0);
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const saves = yield* trackedSaves;
      const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      yield* saves.untilLanded(hasRule("diskSpace"));
      yield* Queue.take(saves.started);
      yield* TestClock.adjust("1500 millis");
      const release = yield* saves.hold;
      yield* alerts.snoozeAlert(DISK_ID).pipe(Effect.forkScoped);
      yield* Queue.take(saves.started);

      yield* TestClock.adjust("500 millis");
      machine.latest = { ...withMemory(99), sampledAtMs: 2000 };
      yield* alerts.machineChanged;
      yield* TestClock.adjust("2 seconds");
      machine.latest = { ...withMemory(0), sampledAtMs: 4000 };
      yield* alerts.machineChanged;
      yield* release;
      const saved = yield* saves.untilLanded(hasRule("memoryPressure"));
      expect(saved[1]).toMatchObject({ announcedAtMs: 2000, active: false });

      // No alerts mark the end of what the client saw.
      yield* settings.updateSettings(ALL_OFF);
      const seen: Array<ReadonlyArray<string>> = [];
      yield* client.until(({ active }) => {
        seen.push(active.map(({ rule }) => rule));
        return active.length === 0;
      });
      expect(seen).toEqual([["diskSpace"], ["diskSpace", "memoryPressure"], ["diskSpace"], []]);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("shows changes at once while one slow save follows another", () => {
    const { environment, start, machine } = fixture();
    machine.latest = withMemory(0);
    return Effect.gen(function* () {
      const saves = yield* trackedSaves;
      const releaseFirst = yield* saves.hold;
      const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      yield* Queue.take(saves.started);
      yield* TestClock.adjust("100 millis");
      machine.latest = withMemory(99);
      yield* alerts.machineChanged;
      expect(yield* currentAlerts(alerts)).toMatchObject([
        { rule: "diskSpace", announcedAtMs: 0 },
        { rule: "memoryPressure", announcedAtMs: 100 },
      ]);

      const releaseSecond = yield* saves.hold;
      yield* releaseFirst;
      expect(yield* Queue.take(saves.landed)).toMatchObject([{ rule: "diskSpace" }]);
      yield* Queue.take(saves.started);
      yield* alerts.snoozeAlert(DISK_ID);
      expect(yield* currentAlerts(alerts)).toMatchObject([
        { snoozedUntilMs: 3_600_100 },
        { rule: "memoryPressure" },
      ]);
      yield* alerts.unsnoozeAlert(DISK_ID);
      machine.latest = withMemory(0);
      yield* alerts.machineChanged;
      expect(yield* currentAlerts(alerts)).toMatchObject([{ snoozedUntilMs: null }]);
      expect(yield* Queue.size(saves.started)).toBe(0);

      yield* releaseSecond;
      expect(yield* Queue.take(saves.landed)).toMatchObject([{}, { active: true }]);
      expect(yield* Queue.take(saves.landed)).toMatchObject([
        { rule: "diskSpace", active: true, snoozedUntilMs: null },
        { rule: "memoryPressure", announcedAtMs: 100, active: false },
      ]);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect.each(["before", "after"])(
    "ignores a late save of a closed service that lands %s the next one saves",
    (order) => {
      const { environment, start } = fixture();
      return Effect.gen(function* () {
        const oldSaves = yield* trackedSaves;
        const oldScope = yield* Scope.make();
        const old = yield* start.pipe(
          Effect.provideService(FileSystem.FileSystem, oldSaves.fs),
          Scope.provide(oldScope),
        );
        yield* oldSaves.untilLanded(hasRule("diskSpace"));
        yield* Queue.take(oldSaves.started);
        const releaseOld = yield* oldSaves.hold;
        yield* old.snoozeAlert(DISK_ID).pipe(Effect.forkScoped);
        yield* Queue.take(oldSaves.started);
        yield* Scope.close(oldScope, Exit.void);

        yield* Effect.gen(function* () {
          const saves = yield* trackedSaves;
          const release = order === "before" ? yield* saves.hold : Effect.void;
          const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
          if (order === "before") {
            yield* releaseOld;
            expect(yield* oldSaves.untilLanded(isSnoozed)).toHaveLength(1);
            yield* release;
            yield* saves.untilLanded(hasRule("diskSpace"));
          } else {
            yield* (yield* open(alerts)).until(isAnnounced);
            yield* alerts.snoozeAlert(DISK_ID);
            yield* saves.untilLanded(isSnoozed);
            yield* alerts.unsnoozeAlert(DISK_ID);
            yield* saves.untilLanded((saved) => !isSnoozed(saved));
            yield* releaseOld;
            expect(yield* oldSaves.untilLanded(isSnoozed)).toHaveLength(1);
          }
        }).pipe(Effect.scoped);

        const shown = yield* (yield* open(yield* start)).until(isAnnounced);
        expect(shown.active).toMatchObject([
          { id: DISK_ID, announcedAtMs: 0, snoozedUntilMs: null },
        ]);
      }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
    },
  );

  it.effect("closes during a stuck save, and starts no other save after that", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      const saves = yield* trackedSaves;
      const release = yield* saves.hold;
      const scope = yield* Scope.make();
      const tracked = start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
      const alerts = yield* tracked.pipe(Scope.provide(scope));
      yield* Queue.take(saves.started);
      yield* alerts.snoozeAlert(DISK_ID);
      yield* Scope.close(scope, Exit.void);
      yield* alerts.snoozeAlert(DISK_ID);
      yield* release;
      expect(isSnoozed(yield* Queue.take(saves.landed))).toBe(false);
      // The next write is that of the next service, which knows nothing about the snooze.
      yield* tracked;
      expect(isSnoozed(yield* Queue.take(saves.landed))).toBe(false);
    }).pipe(Effect.provide(Layer.merge(environment, ServerSettings.layerTest())));
  });

  it.effect("follows a change of the rules", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const alerts = yield* start;
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      yield* settings.updateSettings({ monitorAlerts: { diskSpace: { enabled: false } } });
      yield* client.until(({ active }) => active.length === 0);
      yield* settings.updateSettings(ALL_OFF);
      yield* client.until(({ active, cantTell }) => active.length + cantTell.length === 0);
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
      const alerts = yield* start;
      const client = yield* open(alerts);
      yield* client.until(isAnnounced);
      yield* alerts.snoozeAlert(DISK_ID);
      yield* client.until(({ active }) => active[0]?.snoozedUntilMs === 3_600_000);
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
      yield* client.until(({ active }) => active.length === 0);
      yield* alerts.unsnoozeAlert("unknown");
      yield* alerts.unsnoozeAlert(DISK_ID);

      yield* TestClock.adjust("30 seconds");
      const again = { ...sample, sampledAtMs: 11 * 60_000 + 30_000 };
      machine.recent = appendMonitorHistory({ recent: machine.recent, minute: [] }, again).recent;
      machine.latest = again;
      yield* alerts.machineChanged;
      const announced = yield* client.until(isAnnounced);
      expect(announced.active).toMatchObject([
        { id: DISK_ID, announcedAtMs: 11 * 60_000 + 30_000, snoozedUntilMs: null },
      ]);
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
      expect(warnings).toHaveLength(1);
    }).pipe(Effect.provide(Layer.merge(environment, layer)));
  });

  it.effect(
    "restores controller alerts using fresh snapshot coverage and each row deadline",
    () => {
      const parsed = parseCiSnapshot(
        new TextEncoder().encode(
          JSON.stringify({
            version: 3,
            updated_at: 1000,
            pools: {
              bair: [
                {
                  host: "runner-a",
                  state: "failed",
                  measured_at: 1000,
                  occupancy_valid_until: 1300,
                  valid_until: 0,
                  last_successful_poll: null,
                },
                {
                  host: "removed-runner",
                  state: "failed",
                  measured_at: 1000,
                  occupancy_valid_until: 1300,
                },
              ],
            },
          }),
        ),
      );
      if (parsed.kind !== "ok") throw new Error(parsed.kind);
      let ciReads = 0;
      let restarted = false;
      const ciLayer = Layer.succeed(CiSnapshotSource.CiSnapshotSource, {
        subscribe: () => Stream.empty,
        current: () =>
          Effect.sync(() => {
            ciReads += 1;
            const snapshot = parsed.snapshot;
            const pools = snapshot.pools;
            const bair = pools?.bair;
            return {
              state: "ok" as const,
              staleCause: null,
              receivedVersion: null,
              expectedVersion: null,
              snapshot:
                restarted && pools && bair
                  ? {
                      ...snapshot,
                      updatedAtMs: 1_301_000,
                      pools: {
                        ...pools,
                        bair: { ...bair, total: 1, items: bair.items.slice(0, 1) },
                      },
                    }
                  : snapshot,
              lastGoodAtMs: 1_000_000,
              repoChecks: parsed.repoChecks,
              controllerValidity: restarted
                ? (parsed.controllerValidity?.slice(0, 1) ?? null)
                : parsed.controllerValidity,
              droppedJobRows: parsed.droppedJobRows,
              droppedControllerRows: parsed.droppedControllerRows,
            };
          }),
      });
      const onlyController = ServerSettings.layerTest({
        monitorAlerts: {
          jobWaiting: { enabled: false },
          machineUnreachable: { enabled: false },
          controllerFailure: { enabled: true },
          diskSpace: { enabled: false },
          temperature: { enabled: false },
          memoryPressure: { enabled: false },
          cpuPressure: { enabled: false },
        },
      });
      const start = MonitorAlerts.make(() => ({
        id: "local",
        latest: null,
        failed: false,
        recent: [],
      }));
      return Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const settings = yield* ServerSettings.ServerSettingsService;
        const saves = yield* trackedSaves;
        yield* Effect.gen(function* () {
          const alerts = yield* start.pipe(Effect.provideService(FileSystem.FileSystem, saves.fs));
          const announced = yield* (yield* open(alerts)).until(isAnnounced);
          expect(announced.active).toHaveLength(2);
          yield* saves.untilLanded((saved) => saved.length === 2);
        }).pipe(Effect.scoped);

        restarted = true;
        yield* TestClock.setTime(1_301_000);
        const client = yield* open(yield* start);
        const shown = yield* client.until(isAnnounced);
        expect(shown.active).toHaveLength(1);
        expect(shown.active[0]).toMatchObject({
          target: "runner-a",
          announcedAtMs: 1_000_000,
          cantTell: true,
        });
        expect(ciReads).toBe(2);

        yield* settings.updateSettings(ALL_OFF);
        yield* client.until(({ active, cantTell }) => active.length + cantTell.length === 0);
        yield* TestClock.adjust("5 minutes");
        expect(ciReads).toBe(2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(ciLayer, onlyController, storage).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    },
  );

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
