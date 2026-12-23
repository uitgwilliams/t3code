import {
  appendMonitorHistory,
  EnvironmentId,
  type HostMonitorSample,
  type MonitorHistory,
  type MonitorsFeedEvent,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import { hostMonitorSamples } from "./HostMonitorStream.ts";
import * as Monitors from "./MonitorsService.ts";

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

const helper = Effect.fn("Fixture.hostMonitor")(function* (behavior: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "host-monitor-" });
  const executable = path.join(folder, "monitor-fixture");
  yield* fs.writeFileString(
    executable,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const interval = Number(args[2]);
const summary = args.includes("--summary");
if (args[0] !== "--host-stream" || args[1] !== "--interval-ms" ||
    interval !== (summary ? 30000 : 2000) || args.length !== (summary ? 4 : 3)) process.exit(3);
const behavior = ${JSON.stringify(behavior)};
if (behavior === "old") {
  process.stderr.write("unrecognized option --host-stream\\n", () => process.exit(2));
} else {
  const sample = ${JSON.stringify(sample)};
  sample.intervalMs = interval;
  sample.uptimeSec = process.pid;
  sample.processes = summary ? null : [
    { pid: process.pid, name: "example", user: null, threads: null, cpuPercent: null, rssBytes: null, argv: ["private"] },
  ];
  const emit = (done) => {
    sample.sampledAtMs = Date.now();
    process.stdout.write(JSON.stringify(sample) + "\\n", done);
  };
  if (behavior === "bad") process.stdout.write("{broken\\n");
  if (behavior === "version") process.stdout.write('{"version":2}\\n');
  if (behavior === "crash") emit(() => process.exit(4));
  if (behavior === "steady") {
    emit();
    setInterval(emit, 25);
  }
}
`,
    { mode: 0o700 },
  );
  const launches = yield* Queue.unbounded<void>();
  return {
    launches,
    layer: Monitors.layer.pipe(
      Layer.provide(
        Layer.merge(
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
        ),
      ),
    ),
  };
});

const openViewer = Effect.fn("Fixture.openViewer")(function* (
  service: Monitors.MonitorsService["Service"],
) {
  const events = yield* Queue.unbounded<MonitorsFeedEvent>();
  const fiber = yield* service.subscribe().pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  return { fiber, events };
});

const nextEvent = Effect.fn("Fixture.nextMonitorEvent")(function* (
  events: Queue.Dequeue<MonitorsFeedEvent>,
  matches: (event: MonitorsFeedEvent) => boolean,
) {
  while (true) {
    const event = yield* Queue.take(events);
    if (matches(event)) return event;
  }
});

describe("host monitor collector", () => {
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
            const pull = yield* Stream.toPull(service.subscribe());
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
