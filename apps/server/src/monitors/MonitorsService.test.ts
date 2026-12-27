import {
  appendMonitorHistory,
  type HostMonitorSample,
  type MonitorAlertsState,
  type MonitorHistory,
  type MonitorsFeedEvent,
} from "@t3tools/contracts/monitors";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MonitorsCiState } from "@t3tools/contracts/monitorsCi";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CiSnapshotSource from "./CiSnapshotSource.ts";
import { hostMonitorSamples } from "./HostMonitorStream.ts";
import * as Monitors from "./MonitorsService.ts";

type MachineEvent = Exclude<MonitorsFeedEvent, { type: "ci" }>;

const alertsLayer = Layer.merge(
  ServerSettings.layerTest(),
  ServerConfig.layerTest(process.cwd(), { prefix: "monitors-service-" }),
);

const sample: HostMonitorSample = {
  version: 1,
  type: "sample",
  sampledAtMs: 1000,
  intervalMs: 2000,
  os: "linux",
  arch: "x64",
  cpuModel: null,
  uptimeSec: null,
  loadAvg: null,
  cpu: { utilization: null, packageTempC: null, clockMhz: null, throttled: null, cores: [] },
  memory: {
    totalBytes: 1024,
    usedBytes: 512,
    availableBytes: 512,
    cachedBytes: null,
    freeBytes: null,
    swapTotalBytes: null,
    swapUsedBytes: null,
  },
  pressure: { cpu: null, memory: null, io: null, darwinMemoryLevel: null },
  disks: [],
  network: null,
  processes: null,
};

const helper = Effect.fn("Fixture.hostMonitor")(function* (initialBehavior: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "host-monitor-" });
  const executable = path.join(folder, "monitor-fixture");
  const modeFile = path.join(folder, "mode");
  yield* fs.writeFileString(modeFile, initialBehavior);
  yield* fs.writeFileString(
    executable,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const interval = Number(args[2]);
const summary = args.includes("--summary");
if (args[0] !== "--host-stream" || args[1] !== "--interval-ms" ||
    interval !== (summary ? 30000 : 2000) || args.length !== (summary ? 4 : 3)) process.exit(3);
const behavior = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (behavior === "old") {
  process.stderr.write("unrecognized option --host-stream\\n", () => process.exit(2));
} else if (behavior === "old-noisy") {
  const payload = Buffer.concat([
    Buffer.from("HEAD_DROPPED "),
    Buffer.from("🔥".repeat(520), "utf8"),
    Buffer.from("x\\x1b[31mwarn\\x1b[0m\\tline1\\r\\nline2\\x00\\x07\\x7f\\u0085TAIL_OK\\n", "utf8"),
  ]);
  process.stderr.write(payload, () => process.exit(2));
} else {
  const sample = ${JSON.stringify(sample)};
  sample.intervalMs = interval;
  sample.uptimeSec = process.pid;
  sample.processes = summary ? null : [
    { pid: process.pid, name: "example", user: null, threads: null, cpuPercent: null, rssBytes: null, argv: ["private"] },
  ];
  let lastTs = 0;
  const emit = (done) => {
    lastTs = Math.max(Date.now(), lastTs + 1);
    sample.sampledAtMs = lastTs;
    process.stdout.write(JSON.stringify(sample) + "\\n", done);
  };
  if (behavior === "bad") process.stdout.write("{broken\\n");
  if (behavior === "version") process.stdout.write('{"version":2}\\n');
  if (behavior === "crash") emit(() => process.exit(4));
  if (behavior === "flap") emit(() => emit(() => emit(() => process.exit(4))));
  if (behavior === "pressure-then-crash") {
    sample.pressure = { ...sample.pressure, memory: { someAvg10: 99, fullAvg10: 0 } };
    process.stdout.write(JSON.stringify(sample) + "\\n", () => process.exit(4));
  }
  // "hot 40000 100000 exit" is a hot sample at each time. The one at 160000 also has high memory.
  if (behavior.startsWith("hot ")) {
    sample.cpu = { ...sample.cpu, packageTempC: 95 };
    for (const word of behavior.split(" ").slice(1)) {
      if (word === "exit") return process.stdout.write("", () => process.exit(4));
      sample.sampledAtMs = Number(word);
      if (word === "160000") {
        sample.pressure = { ...sample.pressure, memory: { someAvg10: 99, fullAvg10: 0 } };
      }
      process.stdout.write(JSON.stringify(sample) + "\\n");
    }
    setInterval(() => {}, 60000);
  }
  if (behavior === "quiet") {
    emit();
    setInterval(() => {}, 60000);
  }
  if (behavior === "close-stdout") {
    setInterval(() => {}, 60000);
    process.stderr.write("still-running-stderr\\n", () =>
      emit(() => {
        fs.closeSync(1);
      }),
    );
  }
  if (behavior === "orphan-stderr") {
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    sample.uptimeSec = child.pid;
    process.stderr.write("orphan-stderr-held\\n", () => emit(() => process.exit(0)));
  }
  if (behavior === "noisy") {
    const writeFlood = (done) => {
      const chunk = Buffer.alloc(16 * 1024, 0x7a);
      let left = 32;
      const step = () => {
        if (left === 0) return done();
        left -= 1;
        if (process.stderr.write(chunk)) step();
        else process.stderr.once("drain", step);
      };
      step();
    };
    writeFlood(() =>
      emit(() =>
        writeFlood(() => {
          const tail = Buffer.concat([Buffer.alloc(2100, 0xff), Buffer.from("endless-tail-ok\\n")]);
          process.stderr.write(tail, () => emit(() => process.exit(5)));
        }),
      ),
    );
  }
  if (behavior === "steady") {
    emit();
    setInterval(emit, 25);
  }
}
`,
    { mode: 0o700 },
  );
  const launches = yield* Queue.unbounded<void>();
  const stdoutEnds = yield* Queue.unbounded<void>();
  const exits = yield* Queue.unbounded<void>();
  const summaryPids = yield* Queue.unbounded<number>();
  const summarySamples = yield* Queue.unbounded<void>();
  const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const observedSpawner = ChildProcessSpawner.make((command) => {
    const isLive = command._tag === "StandardCommand" && !command.args.includes("--summary");
    return Effect.map(realSpawner.spawn(command), (handle) => {
      if (!isLive) {
        Queue.offerUnsafe(summaryPids, Number(handle.pid));
        return ChildProcessSpawner.makeHandle({
          ...handle,
          stdout: handle.stdout.pipe(
            Stream.tap(() => Queue.offer(summarySamples, undefined).pipe(Effect.asVoid)),
          ),
        });
      }
      return ChildProcessSpawner.makeHandle({
        ...handle,
        stdout: handle.stdout.pipe(
          Stream.ensuring(Queue.offer(stdoutEnds, undefined).pipe(Effect.asVoid)),
        ),
        exitStatus: handle.exitStatus.pipe(Effect.tap(() => Queue.offer(exits, undefined))),
      });
    });
  });
  return {
    launches,
    stdoutEnds,
    exits,
    summaryPids,
    summarySamples,
    setMode: (next: string) => fs.writeFileString(modeFile, next),
    layer: Monitors.layer.pipe(
      Layer.provide(alertsLayer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
          Layer.succeed(ResourceMonitorBinary.ResourceMonitorBinary, {
            resolve: Queue.offer(launches, undefined).pipe(Effect.as(executable)),
          }),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("test-environment")),
            getDescriptor: Effect.succeed<
              Effect.Success<ServerEnvironment.ServerEnvironment["Service"]["getDescriptor"]>
            >({
              environmentId: EnvironmentId.make("test-environment"),
              label: "Test environment",
              serverVersion: "1.0.0",
              orchestrationProtocolVersion: 1,
              capabilities: { repositoryIdentity: true },
              platform: { os: "linux", arch: "x64" },
            }),
          }),
          CiSnapshotSource.layer.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
          ),
        ),
      ),
    ),
  };
});

const openViewer = Effect.fn("Fixture.openViewer")(function* (
  service: Monitors.MonitorsService["Service"],
) {
  const events = yield* Queue.unbounded<MachineEvent>();
  const ciEvents = yield* Queue.unbounded<MonitorsCiState>();
  const fiber = yield* service.subscribe().pipe(
    Stream.runForEach((event) =>
      event.type === "ci" ? Queue.offer(ciEvents, event.ci) : Queue.offer(events, event),
    ),
    Effect.forkScoped,
  );
  return { fiber, events, ciEvents };
});

const nextEvent = Effect.fn("Fixture.nextMonitorEvent")(function* (
  events: Queue.Dequeue<MachineEvent>,
  matches: (event: MachineEvent) => boolean,
) {
  while (true) {
    const event = yield* Queue.take(events);
    if (matches(event)) return event;
  }
});

describe("host monitor collector", () => {
  it.effect("does not start the 2 s samples for a client that only follows alerts", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const fake = yield* helper("steady");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        yield* Queue.take(fake.launches);
        yield* service.subscribeAlerts().pipe(Stream.runHead);
        yield* Queue.take(fake.summarySamples);
        // Short of the collector's own sample timeout, which would also relaunch it.
        yield* TestClock.adjust("10 seconds");
        // A live collector would have been a second launch.
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* openViewer(service);
        yield* Queue.take(fake.launches);
      }).pipe(Effect.provide(fake.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("shares one helper, keeps it across quick remounts, and returns to summary", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const fake = yield* helper("steady");
      const childPid = yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        yield* Queue.take(fake.launches);
        const first = yield* openViewer(service);
        expect((yield* Queue.take(first.events)).type).toBe("snapshot");
        const live = yield* nextEvent(
          first.events,
          (event) => event.machines[0]?.latest?.intervalMs === 2000,
        );
        const pid = live.machines[0]!.latest!.uptimeSec!;
        expect(live.machines[0]).toMatchObject({
          id: "local",
          label: "Test environment",
          status: "live",
          reason: null,
          latest: { cpu: { utilization: null }, processes: [{ pid, name: "example" }] },
        });
        expect(live.machines[0]!.latest!.processes![0]).not.toHaveProperty("argv");
        yield* Queue.take(fake.launches);

        const second = yield* openViewer(service);
        const initial = yield* Queue.take(second.events);
        expect(initial).toMatchObject({
          type: "snapshot",
          machines: [{ latest: { uptimeSec: pid }, history: { recent: expect.any(Array) } }],
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const pull = yield* Stream.toPull(
              service
                .subscribe()
                .pipe(Stream.filter((event): event is MachineEvent => event.type !== "ci")),
            );
            expect((yield* pull)[0].type).toBe("snapshot");
            const recent = yield* nextEvent(
              first.events,
              (event) =>
                (event.machines[0]?.latest?.sampledAtMs ?? 0) >=
                live.machines[0]!.latest!.sampledAtMs + 50,
            );
            expect((yield* pull)[0].machines[0]!.latest!.sampledAtMs).toBeGreaterThanOrEqual(
              recent.machines[0]!.latest!.sampledAtMs,
            );
          }),
        );
        yield* Fiber.interrupt(first.fiber);
        yield* Fiber.interrupt(second.fiber);
        yield* TestClock.adjust("4 seconds");

        const remount = yield* openViewer(service);
        expect((yield* Queue.take(remount.events)).machines[0]!.latest!.uptimeSec).toBe(pid);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* Fiber.interrupt(remount.fiber);

        yield* TestClock.adjust("5 seconds");
        yield* Queue.take(fake.launches);
        expect(() => process.kill(pid, 0)).toThrow();

        const afterIdle = Option.getOrThrow(yield* service.subscribe().pipe(Stream.runHead));
        expect(
          afterIdle.type === "snapshot" && afterIdle.machines[0]!.history.recent.length,
        ).toBeGreaterThan(0);
        const viewer = yield* openViewer(service);
        const final = yield* nextEvent(viewer.events, (event) => {
          const latest = event.machines[0]?.latest;
          return latest?.intervalMs === 2000 && latest.uptimeSec !== pid;
        });
        return final.machines[0]!.latest!.uptimeSec!;
      }).pipe(Effect.provide(fake.layer));
      expect(() => process.kill(childPid, 0)).toThrow();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { behavior: "bad", status: "unavailable", reason: "invalid-sample" },
    { behavior: "version", status: "unavailable", reason: "unsupported-version" },
    { behavior: "crash", status: "stale", reason: "collector-exited" },
    { behavior: "old", status: "unavailable", reason: "collector-exited" },
  ])("reports $behavior and retries after backoff", ({ behavior, reason, status }, ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const fake = yield* helper(behavior);
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);
        const failure = yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason !== null,
        );
        expect(failure.machines[0]).toMatchObject({ status, reason });
        if (behavior === "crash") {
          expect(failure.machines[0]).toMatchObject({
            ageMs: 0,
            latest: { cpu: { utilization: null } },
          });
        } else {
          expect(failure.machines[0]).toMatchObject({ ageMs: null, latest: null });
        }
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(fake.launches);
        yield* nextEvent(viewer.events, (event) => event.machines[0]?.reason === reason);
        yield* TestClock.adjust("1999 millis");
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(fake.launches);
      }).pipe(Effect.provide(fake.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps doubling backoff when a collector dies within 60 s of its first sample", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const fake = yield* helper("flap");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);
        for (const waitMs of [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]) {
          yield* nextEvent(
            viewer.events,
            (event) =>
              event.machines[0]?.reason === "collector-exited" && event.machines[0]?.ageMs === 0,
          );
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust(`${waitMs - 1} millis`);
          expect(yield* Queue.size(fake.launches)).toBe(0);
          yield* TestClock.adjust("1 millis");
          yield* Queue.take(fake.launches);
        }
      }).pipe(Effect.provide(fake.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resets backoff to 1 s after a collector keeps sending for 60 s", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const capture = Logger.layer(
        [Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }))],
        { mergeWithExisting: false },
      );
      const fake = yield* helper("steady");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);

        // Two quick deaths push backoff to 1 s, then 2 s (next would be 4 s).
        const firstLive = yield* nextEvent(
          viewer.events,
          (event) =>
            event.machines[0]?.status === "live" && event.machines[0]?.latest?.intervalMs === 2000,
        );
        process.kill(firstLive.machines[0]!.latest!.uptimeSec!, "SIGTERM");
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("1 second");
        yield* Queue.take(fake.launches);

        const secondLive = yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.status === "live",
        );
        process.kill(secondLive.machines[0]!.latest!.uptimeSec!, "SIGTERM");
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(fake.launches);

        // Keep sending across 60 s of test time, then kill with a signal.
        const thirdLive = yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.status === "live",
        );
        const steadyPid = thirdLive.machines[0]!.latest!.uptimeSec!;
        for (let step = 0; step < 12; step++) {
          yield* TestClock.adjust("5 seconds");
          yield* nextEvent(viewer.events, (event) => event.machines[0]?.status === "live");
        }
        process.kill(steadyPid, "SIGKILL");
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        yield* Queue.clear(fake.launches);

        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(fake.launches);

        const signalWarn = logs.find(
          (entry) =>
            entry.level === "Warn" &&
            Array.isArray(entry.message) &&
            typeof entry.message[1] === "object" &&
            entry.message[1] !== null &&
            (entry.message[1] as { readonly signal?: unknown }).signal === "SIGTERM",
        );
        expect(signalWarn).toBeDefined();
      }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves backoff across mode switches while steady switches remain immediate",
    (ctx) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32")
          return ctx.skip("The fake helper uses a shebang.");
        const warnQueue = yield* Queue.unbounded<unknown>();
        const capture = Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") Queue.offerUnsafe(warnQueue, message);
            }),
          ],
          { mergeWithExisting: false },
        );
        const fake = yield* helper("old");
        yield* Effect.gen(function* () {
          const service = yield* Monitors.MonitorsService;
          const viewer = yield* openViewer(service);
          yield* Queue.take(viewer.events);
          // Push backoff through 1 s, 2 s, 4 s into an 8 s wait.
          for (const waitMs of [1000, 2000, 4000]) {
            yield* nextEvent(
              viewer.events,
              (event) => event.machines[0]?.reason === "collector-exited",
            );
            yield* Queue.clear(fake.launches);
            yield* TestClock.adjust(`${waitMs} millis`);
            yield* Queue.take(fake.launches);
          }
          yield* nextEvent(
            viewer.events,
            (event) => event.machines[0]?.reason === "collector-exited",
          );
          yield* Queue.clear(fake.launches);

          // Closing the panel switches to summary mode after 5 s while 3 s remain; no early launch or 1 s reset.
          yield* Fiber.interrupt(viewer.fiber);
          yield* fake.setMode("bad");
          yield* TestClock.adjust("5 seconds");
          expect(yield* Queue.size(fake.launches)).toBe(0);
          yield* TestClock.adjust("2999 millis");
          expect(yield* Queue.size(fake.launches)).toBe(0);
          yield* TestClock.adjust("1 millis");
          yield* Queue.take(fake.launches);

          // Summary mode fails with changed reason ("bad"), logging a warning and entering a 16 s wait.
          yield* Queue.clear(warnQueue);
          yield* Queue.take(warnQueue);
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust("1 second");
          expect(yield* Queue.size(fake.launches)).toBe(0);

          // Opening the panel may trigger one immediate try, and on failure continues with 32 s (not 1 s).
          const reopened = yield* openViewer(service);
          yield* Queue.take(reopened.events);
          yield* Queue.take(fake.launches);
          yield* nextEvent(
            reopened.events,
            (event) => event.machines[0]?.reason === "invalid-sample",
          );
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust("31999 millis");
          expect(yield* Queue.size(fake.launches)).toBe(0);
          yield* TestClock.adjust("1 millis");
          yield* Queue.take(fake.launches);
        }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "republishes growing ageMs every 5 s while down with a viewer, not while live or without viewers",
    (ctx) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32")
          return ctx.skip("The fake helper uses a shebang.");
        const fake = yield* helper("crash");
        yield* Effect.gen(function* () {
          const service = yield* Monitors.MonitorsService;
          const viewer = yield* openViewer(service);
          yield* Queue.take(viewer.events);
          // Advance past 1 s, 2 s, 4 s, 8 s waits into the 16 s wait.
          for (const waitMs of [1000, 2000, 4000, 8000]) {
            yield* nextEvent(
              viewer.events,
              (event) =>
                event.machines[0]?.reason === "collector-exited" && event.machines[0]?.ageMs === 0,
            );
            yield* Queue.clear(fake.launches);
            yield* TestClock.adjust(`${waitMs} millis`);
            yield* Queue.take(fake.launches);
          }
          const down = yield* nextEvent(
            viewer.events,
            (event) =>
              event.machines[0]?.reason === "collector-exited" && event.machines[0]?.ageMs === 0,
          );
          expect(down.machines[0]).toMatchObject({
            status: "stale",
            reason: "collector-exited",
            ageMs: 0,
          });
          yield* Queue.clear(fake.launches);
          yield* Queue.clear(viewer.events);

          for (const expectedAgeMs of [5000, 10_000, 15_000]) {
            yield* TestClock.adjust("5 seconds");
            const tick = yield* Queue.take(viewer.events);
            expect(tick.machines[0]).toMatchObject({
              status: "stale",
              reason: "collector-exited",
              ageMs: expectedAgeMs,
            });
          }
          expect(yield* Queue.size(fake.launches)).toBe(0);

          // Disconnect viewer: no republish traffic while down with no viewers.
          yield* Fiber.interrupt(viewer.fiber);
          yield* TestClock.adjust("1 second");
          yield* Queue.take(fake.launches);

          // While live (quiet collector), 6 s passes without any 5 s age republish.
          yield* fake.setMode("quiet");
          const liveViewer = yield* openViewer(service);
          yield* Queue.take(liveViewer.events);
          const live = yield* nextEvent(
            liveViewer.events,
            (event) => event.machines[0]?.status === "live",
          );
          const quietPid = live.machines[0]!.latest!.uptimeSec!;
          yield* Queue.clear(liveViewer.events);
          yield* TestClock.adjust("6 seconds");
          process.kill(quietPid, "SIGTERM");
          const afterKill = yield* Queue.take(liveViewer.events);
          expect(afterKill.machines[0]).toMatchObject({
            status: "stale",
            reason: "collector-exited",
          });
        }).pipe(Effect.provide(fake.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("logs bounded sanitized failure warnings and rate-limits repeated reasons", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const capture = Logger.layer(
        [Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }))],
        { mergeWithExisting: false },
      );
      const fake = yield* helper("old-noisy");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );

        const warnings = () =>
          logs
            .filter((entry) => entry.level === "Warn")
            .map((entry) => (Array.isArray(entry.message) ? entry.message[1] : undefined)) as Array<
            Record<string, unknown>
          >;

        expect(warnings()).toHaveLength(1);
        const first = warnings()[0]!;
        expect(first).toMatchObject({
          reason: "collector-exited",
          exitCode: 2,
          attempt: 1,
          nextWaitMs: 1000,
        });
        const stderr = String(first.stderr ?? "");
        expect(Buffer.byteLength(stderr, "utf8")).toBeLessThanOrEqual(2048);
        expect(Buffer.from(stderr, "utf8").toString("utf8")).toBe(stderr);
        expect(stderr).not.toMatch(/\p{Cc}/u);
        expect(stderr).not.toContain("\ufffd");
        expect(stderr).not.toContain("HEAD_DROPPED");
        expect(stderr).toContain("warn");
        expect(stderr).toContain("TAIL_OK");

        // Repeated failures with the same reason within 10 min are skipped.
        for (const waitMs of [1000, 2000]) {
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust(`${waitMs} millis`);
          yield* Queue.take(fake.launches);
          yield* nextEvent(
            viewer.events,
            (event) => event.machines[0]?.reason === "collector-exited",
          );
        }
        expect(warnings()).toHaveLength(1);

        // A changed reason logs immediately with the skipped count.
        yield* fake.setMode("bad");
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("4 seconds");
        yield* Queue.take(fake.launches);
        yield* nextEvent(viewer.events, (event) => event.machines[0]?.reason === "invalid-sample");
        expect(warnings()).toHaveLength(2);
        expect(warnings()[1]).toMatchObject({
          reason: "invalid-sample",
          attempt: 4,
          nextWaitMs: 8000,
          skipped: 2,
        });

        // Repeated invalid-sample logs again only once 10 minutes have elapsed.
        let elapsed = 0;
        let nextWait = 8000;
        while (elapsed < 600_000) {
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust(`${nextWait} millis`);
          yield* Queue.take(fake.launches);
          yield* nextEvent(
            viewer.events,
            (event) => event.machines[0]?.reason === "invalid-sample",
          );
          elapsed += nextWait;
          nextWait = Math.min(nextWait * 2, 60_000);
          if (elapsed < 600_000) {
            expect(warnings()).toHaveLength(2);
          }
        }
        expect(warnings()).toHaveLength(3);
        expect(warnings()[2]).toMatchObject({
          reason: "invalid-sample",
          nextWaitMs: 60_000,
        });
        expect(Number(warnings()[2]!.skipped)).toBeGreaterThan(0);
      }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drains endless stderr with bounded memory while samples keep flowing", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const capture = Logger.layer(
        [Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }))],
        { mergeWithExisting: false },
      );
      const fake = yield* helper("noisy");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        const snapshot = Option.getOrThrow(yield* service.subscribe().pipe(Stream.runHead));
        expect(
          snapshot.type === "snapshot" && snapshot.machines[0]!.history.recent.length,
        ).toBeGreaterThanOrEqual(2);
        const warn = logs.find((entry) => entry.level === "Warn");
        expect(warn).toBeDefined();
        const details = (warn!.message as ReadonlyArray<Record<string, unknown>>)[1]!;
        const stderr = String(details.stderr ?? "");
        expect(details).toMatchObject({ reason: "collector-exited", exitCode: 5 });
        expect(Buffer.byteLength(stderr, "utf8")).toBeLessThanOrEqual(2048);
        expect(Buffer.from(stderr, "utf8").toString("utf8")).toBe(stderr);
        expect(stderr).not.toMatch(/\p{Cc}/u);
        expect(stderr).toContain("endless-tail-ok");
      }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("logs one info line on recovery after a logged failure and none per sample", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const capture = Logger.layer(
        [Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }))],
        { mergeWithExisting: false },
      );
      const fake = yield* helper("old");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(logs.filter((entry) => entry.level === "Warn")).toHaveLength(1);
        expect(logs.filter((entry) => entry.level === "Info")).toHaveLength(0);

        yield* fake.setMode("steady");
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("1 second");
        yield* Queue.take(fake.launches);
        for (let count = 0; count < 5; count++) {
          yield* nextEvent(viewer.events, (event) => event.machines[0]?.status === "live");
        }
        expect(logs.filter((entry) => entry.level === "Info")).toHaveLength(1);
        expect(logs.filter((entry) => entry.level === "Warn")).toHaveLength(1);
      }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("bounds the exit wait when stdout closes while the collector is still running", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const capture = Logger.layer(
        [Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }))],
        { mergeWithExisting: false },
      );
      const fake = yield* helper("close-stdout");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);
        const live = yield* nextEvent(
          viewer.events,
          (event) =>
            event.machines[0]?.status === "live" && event.machines[0]?.latest?.intervalMs === 2000,
        );
        const stuckPid = live.machines[0]!.latest!.uptimeSec!;
        yield* Queue.clear(fake.launches);
        yield* Queue.take(fake.stdoutEnds);

        yield* TestClock.adjust("1 second");
        const failure = yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(failure.machines[0]).toMatchObject({
          status: "stale",
          reason: "collector-exited",
        });
        expect(() => process.kill(stuckPid, 0)).toThrow();
        const warn = logs.find((entry) => entry.level === "Warn");
        expect(warn).toBeDefined();
        expect((warn!.message as ReadonlyArray<Record<string, unknown>>)[1]).toMatchObject({
          reason: "collector-exited",
          attempt: 1,
          nextWaitMs: 1000,
          stderr: "still-running-stderr",
        });

        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(fake.launches);
      }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("bounds the exit wait when the collector exits but stderr never closes", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const capture = Logger.layer(
        [Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }))],
        { mergeWithExisting: false },
      );
      const fake = yield* helper("orphan-stderr");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);
        const live = yield* nextEvent(
          viewer.events,
          (event) =>
            event.machines[0]?.status === "live" && event.machines[0]?.latest?.intervalMs === 2000,
        );
        const grandchildPid = live.machines[0]!.latest!.uptimeSec!;
        yield* Queue.clear(fake.launches);
        yield* Queue.take(fake.stdoutEnds);
        yield* Queue.take(fake.exits);

        yield* TestClock.adjust("1 second");
        const failure = yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(failure.machines[0]).toMatchObject({
          status: "stale",
          reason: "collector-exited",
        });
        expect(() => process.kill(grandchildPid, 0)).toThrow();
        const warn = logs.find((entry) => entry.level === "Warn");
        expect(warn).toBeDefined();
        expect((warn!.message as ReadonlyArray<Record<string, unknown>>)[1]).toMatchObject({
          reason: "collector-exited",
          exitCode: 0,
          attempt: 1,
          nextWaitMs: 1000,
          stderr: "orphan-stderr-held",
        });

        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(fake.launches);
      }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scopes the 60 s stability clock to a single collector process across mode switches",
    (ctx) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32")
          return ctx.skip("The fake helper uses a shebang.");
        const warnQueue = yield* Queue.unbounded<Record<string, unknown>>();
        const capture = Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn" && Array.isArray(message) && message[1]) {
                Queue.offerUnsafe(warnQueue, message[1] as Record<string, unknown>);
              }
            }),
          ],
          { mergeWithExisting: false },
        );
        const fake = yield* helper("bad");
        yield* Effect.gen(function* () {
          const service = yield* Monitors.MonitorsService;
          const viewer = yield* openViewer(service);
          yield* Queue.take(viewer.events);

          // Two immediate failures push backoff to 4 s.
          yield* nextEvent(
            viewer.events,
            (event) => event.machines[0]?.reason === "invalid-sample",
          );
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust("1 second");
          yield* Queue.take(fake.launches);
          yield* nextEvent(
            viewer.events,
            (event) => event.machines[0]?.reason === "invalid-sample",
          );
          yield* fake.setMode("steady");
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust("2 seconds");
          yield* Queue.take(fake.launches);

          // Live collector runs healthy for 50 s + 5 s linger (55 s total, < 60 s), then switches to summary.
          yield* nextEvent(
            viewer.events,
            (event) =>
              event.machines[0]?.status === "live" &&
              event.machines[0]?.latest?.intervalMs === 2000,
          );
          for (let step = 0; step < 10; step++) {
            yield* TestClock.adjust("5 seconds");
            yield* nextEvent(viewer.events, (event) => event.machines[0]?.status === "live");
          }
          yield* Queue.clear(fake.launches);
          yield* Queue.clear(fake.summaryPids);
          yield* Queue.clear(fake.summarySamples);
          yield* Fiber.interrupt(viewer.fiber);
          yield* TestClock.adjust("5 seconds");
          yield* Queue.take(fake.launches);
          const summaryPid = yield* Queue.take(fake.summaryPids);

          // Replacement summary collector runs 6 s (61 s combined, 6 s of its own), then dies: wait stays 4 s.
          yield* Queue.take(fake.summarySamples);
          yield* TestClock.adjust("6 seconds");
          yield* Queue.clear(fake.summarySamples);
          yield* Queue.take(fake.summarySamples);
          yield* Queue.take(fake.summarySamples);
          yield* Queue.clear(warnQueue);
          yield* Queue.clear(fake.launches);
          process.kill(summaryPid, "SIGTERM");
          const warnAfterShortSummary = yield* Queue.take(warnQueue);
          expect(warnAfterShortSummary).toMatchObject({
            reason: "collector-exited",
            nextWaitMs: 4000,
          });
          yield* TestClock.adjust("3999 millis");
          expect(yield* Queue.size(fake.launches)).toBe(0);
          yield* TestClock.adjust("1 millis");
          yield* Queue.take(fake.launches);

          // A single process healthy for 60 s in live mode resets backoff to 1 s even after switching modes.
          const reopened = yield* openViewer(service);
          yield* Queue.take(reopened.events);
          yield* nextEvent(
            reopened.events,
            (event) =>
              event.machines[0]?.status === "live" &&
              event.machines[0]?.latest?.intervalMs === 2000,
          );
          for (let step = 0; step < 12; step++) {
            yield* TestClock.adjust("5 seconds");
            yield* nextEvent(reopened.events, (event) => event.machines[0]?.status === "live");
          }
          yield* fake.setMode("bad");
          yield* Queue.clear(warnQueue);
          yield* Queue.clear(fake.launches);
          yield* Fiber.interrupt(reopened.fiber);
          yield* TestClock.adjust("5 seconds");
          yield* Queue.take(fake.launches);
          const warnAfterSteadySwitch = yield* Queue.take(warnQueue);
          expect(warnAfterSteadySwitch).toMatchObject({
            reason: "invalid-sample",
            attempt: 1,
            nextWaitMs: 1000,
          });
          yield* Queue.clear(fake.launches);
          yield* TestClock.adjust("999 millis");
          expect(yield* Queue.size(fake.launches)).toBe(0);
          yield* TestClock.adjust("1 millis");
          yield* Queue.take(fake.launches);
        }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps failure warning rate limit and skipped count across a healthy minute", (ctx) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32")
        return ctx.skip("The fake helper uses a shebang.");
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const capture = Logger.layer(
        [Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }))],
        { mergeWithExisting: false },
      );
      const warnings = () =>
        logs
          .filter((entry) => entry.level === "Warn")
          .map((entry) => (Array.isArray(entry.message) ? entry.message[1] : undefined)) as Array<
          Record<string, unknown>
        >;
      const infos = () => logs.filter((entry) => entry.level === "Info");
      const fake = yield* helper("old");
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        yield* Queue.take(viewer.events);

        // Failure 1 at t=0 logs warning #1; failure 2 at t=1 s is suppressed (skipped=1).
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(warnings()).toHaveLength(1);
        expect(infos()).toHaveLength(0);
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("1 second");
        yield* Queue.take(fake.launches);
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(warnings()).toHaveLength(1);

        // Recover and stay healthy for 60 s (t=3 s..63 s): one info log, none per sample.
        yield* fake.setMode("steady");
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(fake.launches);
        const steadyLive = yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.status === "live",
        );
        const steadyPid = steadyLive.machines[0]!.latest!.uptimeSec!;
        expect(infos()).toHaveLength(1);
        for (let step = 0; step < 12; step++) {
          yield* TestClock.adjust("5 seconds");
          yield* nextEvent(viewer.events, (event) => event.machines[0]?.status === "live");
        }
        expect(infos()).toHaveLength(1);

        // Same reason at t=63 s after a healthy minute: backoff resets to 1 s, warning stays suppressed (skipped=2).
        yield* Queue.clear(fake.launches);
        process.kill(steadyPid, "SIGTERM");
        yield* nextEvent(
          viewer.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(warnings()).toHaveLength(1);
        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(fake.launches)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(fake.launches);

        // Recovery after a suppressed failure does not log another info line.
        for (let count = 0; count < 3; count++) {
          yield* nextEvent(viewer.events, (event) => event.machines[0]?.status === "live");
        }
        expect(infos()).toHaveLength(1);

        // Switch to summary mode (t=69 s) and advance cleanly to t=599 s (1 s under 10 min).
        yield* Queue.clear(fake.launches);
        yield* Queue.clear(fake.summarySamples);
        yield* Fiber.interrupt(viewer.fiber);
        yield* TestClock.adjust("5 seconds");
        yield* Queue.take(fake.launches);
        yield* Queue.take(fake.summarySamples);
        for (const step of [
          "60 seconds",
          "60 seconds",
          "60 seconds",
          "60 seconds",
          "60 seconds",
          "60 seconds",
          "60 seconds",
          "60 seconds",
          "50 seconds",
        ] as const) {
          yield* TestClock.adjust(step);
          yield* Queue.clear(fake.summarySamples);
          yield* Queue.take(fake.summarySamples);
          yield* Queue.take(fake.summarySamples);
        }

        // Failure at t=599 s (just under 10 min) is still suppressed (skipped=3).
        yield* fake.setMode("old");
        yield* Queue.clear(fake.launches);
        const reopened = yield* openViewer(service);
        yield* Queue.take(reopened.events);
        yield* Queue.take(fake.launches);
        yield* nextEvent(
          reopened.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(warnings()).toHaveLength(1);

        // Failure at t=600 s (10 min elapsed) logs warning #2 with all 3 skipped failures.
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("1 second");
        yield* Queue.take(fake.launches);
        yield* nextEvent(
          reopened.events,
          (event) => event.machines[0]?.reason === "collector-exited",
        );
        expect(warnings()).toHaveLength(2);
        expect(warnings()[1]).toMatchObject({
          reason: "collector-exited",
          exitCode: 2,
          attempt: 2,
          nextWaitMs: 2000,
          skipped: 3,
        });

        // Changed reason warns immediately; recovering after that logged warning emits info #2 only once.
        yield* fake.setMode("bad");
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(fake.launches);
        yield* nextEvent(
          reopened.events,
          (event) => event.machines[0]?.reason === "invalid-sample",
        );
        expect(warnings()).toHaveLength(3);
        expect(warnings()[2]).toMatchObject({
          reason: "invalid-sample",
          attempt: 3,
          nextWaitMs: 4000,
        });

        yield* fake.setMode("steady");
        yield* Queue.clear(fake.launches);
        yield* TestClock.adjust("4 seconds");
        yield* Queue.take(fake.launches);
        for (let count = 0; count < 3; count++) {
          yield* nextEvent(reopened.events, (event) => event.machines[0]?.status === "live");
        }
        expect(infos()).toHaveLength(2);
      }).pipe(Effect.provide(fake.layer.pipe(Layer.provideMerge(capture))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.effect("decodes split UTF-8 and rejects a line above the byte limit without a newline", () =>
  Effect.gen(function* () {
    const bytes = Buffer.from(JSON.stringify({ ...sample, cpuModel: "Example 𝒙" }) + "\n");
    const cut = bytes.indexOf(Buffer.from("𝒙")) + 1;
    const decoded = yield* hostMonitorSamples(
      Stream.make(bytes.subarray(0, cut), bytes.subarray(cut)),
    ).pipe(Stream.runCollect);
    expect(decoded).toEqual([{ ...sample, cpuModel: "Example 𝒙" }]);
    const prefix = Buffer.alloc(64 * 1024);
    expect(
      yield* hostMonitorSamples(Stream.make(prefix, Buffer.from("a"))).pipe(
        Stream.runDrain,
        Effect.flip,
      ),
    ).toBe("invalid-sample");
  }),
);

it("keeps bounded scalar history at both resolutions", () => {
  let history: MonitorHistory = { recent: [], minute: [] };
  const peak = {
    ...sample,
    cpu: { ...sample.cpu, cores: [{ id: 1, utilization: 0.5, tempC: null, clockMhz: null }] },
  };
  for (let index = 0; index < 65 * 30; index++) {
    history = appendMonitorHistory(history, { ...peak, sampledAtMs: index * 2000 });
  }
  const latest = (65 * 30 - 1) * 2000;
  expect(history.recent.map(({ sampledAtMs }) => sampledAtMs)).toEqual(
    Array.from({ length: 450 }, (_, index) => latest - (449 - index) * 2000),
  );
  expect(history.minute.map(({ sampledAtMs }) => sampledAtMs)).toEqual(
    Array.from({ length: 60 }, (_, index) => latest - (59 - index) * 60_000),
  );
  expect(Object.values(history.recent[0]!)).toEqual(expect.arrayContaining([null, 512, 1024]));
  expect(
    Object.values(history.recent[0]!).every((value) => value === null || typeof value === "number"),
  ).toBe(true);
  history = appendMonitorHistory(history, { ...sample, sampledAtMs: latest + 60 * 60_000 });
  expect(history.minute).toHaveLength(1);
  expect(history.recent).toHaveLength(1);
});

it.effect("checks alerts on each sample and each failure of the collector", () =>
  Effect.gen(function* () {
    const fixture = yield* helper("pressure-then-crash");
    yield* Effect.gen(function* () {
      const service = yield* Monitors.MonitorsService;
      const states = yield* Queue.unbounded<MonitorAlertsState>();
      yield* service.subscribeAlerts().pipe(
        Stream.runForEach((state) => Queue.offer(states, state)),
        Effect.forkScoped,
      );
      // The test clock stands still, so no minute passes between the sample and the failure.
      while (true) {
        const { active } = yield* Queue.take(states);
        if (active.length === 0 || !active[0]!.cantTell) continue;
        expect(active).toMatchObject([{ rule: "memoryPressure", value: 99 }]);
        break;
      }
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  ["a failure between them", ["hot 40000 100000 exit", "hot 160000"], ["memoryPressure"]],
  ["no failure", ["hot 40000 100000 160000"], ["memoryPressure", "temperature"]],
] as const)("counts two hot minutes of samples with %s", ([, [first, next], expected]) =>
  Effect.gen(function* () {
    // The samples are at most 90 s old and 60 s ahead at this time.
    yield* TestClock.setTime(120_000);
    const fixture = yield* helper(first);
    yield* Effect.gen(function* () {
      const service = yield* Monitors.MonitorsService;
      const states = yield* Queue.unbounded<MonitorAlertsState>();
      yield* service.subscribeAlerts().pipe(
        Stream.runForEach((state) => Queue.offer(states, state)),
        Effect.forkScoped,
      );
      const until = Effect.fnUntraced(function* (matches: (state: MonitorAlertsState) => boolean) {
        while (true) {
          const state = yield* Queue.take(states);
          if (matches(state)) return state;
        }
      });
      const knowsHeat = ({ cantTell }: MonitorAlertsState) =>
        cantTell.every(({ rule }) => rule !== "temperature");
      if (next !== undefined) {
        yield* until(({ cantTell }) => cantTell.length > 0);
        yield* until(knowsHeat);
        yield* fixture.setMode(next);
        yield* until((state) => !knowsHeat(state));
        yield* TestClock.adjust("1 second");
      }
      const { active } = yield* until((state) => state.active.length > 0);
      expect(active.map(({ rule }) => rule)).toEqual(expected);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "merges CI stream without blocking or reordering machine snapshots and releases on interrupt",
  () =>
    Effect.gen(function* () {
      const ciGate = yield* Deferred.make<void>();
      let ciViewers = 0;
      const ciState: MonitorsCiState = {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: {
          version: 3,
          updatedAtMs: 1000,
          pollFailed: false,
          errorCount: 0,
          apiRequestsTotal: 5,
          limits: null,
          history: null,
          pools: null,
          jobs: null,
          recent: null,
          droppedRows: null,
        },
        lastGoodAtMs: 1000,
      };
      const ciLayer = Layer.succeed(CiSnapshotSource.CiSnapshotSource, {
        subscribe: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  ciViewers += 1;
                }),
                () =>
                  Effect.sync(() => {
                    ciViewers -= 1;
                  }),
              );
              return Stream.fromEffect(Deferred.await(ciGate).pipe(Effect.as(ciState)));
            }),
          ),
        current: () =>
          Effect.succeed({
            ...ciState,
            repoChecks: null,
            controllerValidity: null,
            droppedJobRows: null,
            droppedControllerRows: null,
          }),
      });
      const stuckBinary = Layer.succeed(ResourceMonitorBinary.ResourceMonitorBinary, {
        resolve: Effect.never,
      });
      const testEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("test-environment")),
        getDescriptor: Effect.succeed<
          Effect.Success<ServerEnvironment.ServerEnvironment["Service"]["getDescriptor"]>
        >({
          environmentId: EnvironmentId.make("test-environment"),
          label: "Test environment",
          serverVersion: "1.0.0",
          orchestrationProtocolVersion: 1,
          capabilities: { repositoryIdentity: true },
          platform: { os: "linux", arch: "x64" },
        }),
      });
      const layer = Monitors.layer.pipe(
        Layer.provide(Layer.mergeAll(stuckBinary, testEnv, ciLayer, alertsLayer)),
      );
      yield* Effect.gen(function* () {
        const service = yield* Monitors.MonitorsService;
        const viewer = yield* openViewer(service);
        // Machine snapshot arrives immediately even while CI is blocked on ciGate.
        const first = yield* Queue.take(viewer.events);
        expect(first.type).toBe("snapshot");
        expect(yield* Queue.size(viewer.ciEvents)).toBe(0);
        // CI arrives promptly even while the machine binary resolver is stuck forever.
        yield* Deferred.succeed(ciGate, undefined);
        expect(yield* Queue.take(viewer.ciEvents)).toEqual(ciState);
        expect(ciViewers).toBe(1);
        // Interrupting the viewer releases the CI subscription cleanly.
        yield* Fiber.interrupt(viewer.fiber);
        expect(ciViewers).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
