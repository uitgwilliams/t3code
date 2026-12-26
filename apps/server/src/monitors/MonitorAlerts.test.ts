import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type HostMonitorSample,
  type MonitorAlertsState,
  type MonitorsCiState,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CiSnapshotSource from "./CiSnapshotSource.ts";
import * as MonitorAlerts from "./MonitorAlerts.ts";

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

const unconfigured: MonitorsCiState = {
  state: "unconfigured",
  staleCause: null,
  receivedVersion: null,
  expectedVersion: null,
  snapshot: null,
  lastGoodAtMs: null,
};

const fixture = () => {
  const reads = { machine: 0, ci: 0 };
  const warnings: Array<unknown> = [];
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
    return { id: "local", latest: sample, recent: [] };
  });
  return { reads, warnings, environment, start };
};

const open = Effect.fn("Fixture.openAlerts")(function* (
  alerts: Effect.Success<ReturnType<typeof fixture>["start"]>,
) {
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

describe("monitor alerts", () => {
  it.effect("keeps an announced problem and its snooze across a restart", () => {
    const { environment, start } = fixture();
    return Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const snoozedUntilMs = yield* Effect.gen(function* () {
        const alerts = yield* start;
        const client = yield* open(alerts);
        yield* client.until(isAnnounced);
        return (yield* alerts.snoozeAlert(DISK_ID)).active[0]!.snoozedUntilMs;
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
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(path.join(stateDir, "monitor-alerts.json"), "{broken");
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
      expect((yield* alerts.snoozeAlert(UNKNOWN_ID)).active[0]?.snoozedUntilMs).toBe(3_600_000);
      yield* TestClock.adjust("1 minute");
      expect((yield* alerts.snoozeAlert(UNKNOWN_ID)).active[0]?.snoozedUntilMs).toBeNull();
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
      expect(reads).toEqual({ machine: 11, ci: 11 });

      yield* settings.updateSettings(ALL_OFF);
      yield* client.until(({ active, cantTell }) => active.length + cantTell.length === 0);
      yield* alerts.unsnoozeAlert(UNKNOWN_ID);
      yield* TestClock.adjust("10 minutes");
      expect(reads).toEqual({ machine: 11, ci: 11 });

      yield* settings.updateSettings({ monitorAlerts: DEFAULT_SERVER_SETTINGS.monitorAlerts });
      yield* client.until(isAnnounced);
    }).pipe(Effect.provide(Layer.merge(environment, reachableSettings)));
  });
});
