import * as FileSystem from "effect/FileSystem";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Path from "effect/Path";
import {
  MonitorConfig,
  MonitorError,
  type MonitorFrame,
  type MonitorHost,
  type MonitorOptions,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ServerConfig } from "../config.ts";
import {
  assertAliases,
  cpuDelta,
  nextHost,
  readQueue,
  sampleHost,
  sshAliases,
} from "./sampling.ts";

export class SystemMonitor extends Context.Service<
  SystemMonitor,
  {
    readonly frames: (details: boolean) => Stream.Stream<MonitorFrame | null>;
    readonly options: (owner: boolean) => Stream.Stream<typeof MonitorOptions.Type>;
    readonly save: (config: MonitorConfig, owner: boolean) => Effect.Effect<void, MonitorError>;
  }
>()("t3/systemMonitor/SystemMonitor") {}

const ConfigFile = Schema.fromJsonString(MonitorConfig);
const decodeConfig = Schema.decodeUnknownEffect(ConfigFile);
const encodeConfig = Schema.encodeEffect(ConfigFile);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const hostname = yield* HostProcess.Hostname;
  const file = path.join((yield* ServerConfig).stateDir, "system-monitor.json");
  const defaults: MonitorConfig = { enabled: false, hosts: [{ alias: null, name: hostname }] };
  const current = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeConfig),
    Effect.orElseSucceed(() => defaults),
  );
  const config = yield* SubscriptionRef.make(current);
  const lock = yield* Semaphore.make(1);
  const aliases = fs.readFileString(path.join(home, ".ssh/config")).pipe(
    Effect.map(sshAliases),
    Effect.orElseSucceed(() => [] as string[]),
  );
  const cache = new Map<
    string | null,
    { host: MonitorHost; ticks: readonly number[] | undefined }
  >();
  const frames = yield* SubscriptionRef.changes(config).pipe(
    Stream.switchMap((settings) => {
      for (const key of cache.keys())
        if (!settings.hosts.some((h) => h.alias === key)) cache.delete(key);
      if (!settings.enabled || settings.hosts.length === 0) return Stream.make(null);
      const poll = Effect.gen(function* () {
        const allowed = yield* aliases;
        const timestamp = (yield* Clock.currentTimeMillis) / 1000;
        const [hosts, queue] = yield* Effect.promise((signal) =>
          Promise.all([
            Promise.all(
              settings.hosts.map(async (choice) => {
                const old = cache.get(choice.alias);
                const raw = await sampleHost(choice.alias, allowed, signal).catch(() => null);
                const cpu = raw ? (raw.cpu ?? cpuDelta(old?.ticks, raw.total, raw.idle)) : null;
                const host = nextHost(
                  choice,
                  old?.host,
                  raw
                    ? {
                        os: raw.os,
                        uptime: raw.uptime,
                        memTotal: raw.memTotal,
                        memUsed: raw.memUsed,
                        diskFree: raw.diskFree,
                        diskTotal: raw.diskTotal,
                        cpu,
                      }
                    : null,
                  timestamp,
                );
                if (!signal.aborted)
                  cache.set(choice.alias, { host, ticks: raw ? [raw.total, raw.idle] : undefined });
                return host;
              }),
            ),
            readQueue(path.join(home, ".cache/uit-ci-queue/snapshot.json")),
          ]),
        );
        const updated = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const jobs = queue?.jobs ?? [];
        const running = jobs.filter((job) => job.status === "in_progress");
        const over = running.filter(
          (job) => job.estimate !== null && job.estimate > 0 && updated - job.since > job.estimate,
        ).length;
        return {
          updated,
          hosts,
          queue,
          counts: { running: running.length, queued: jobs.length - running.length, over },
        };
      });
      return Stream.fromEffectSchedule(poll, Schedule.spaced("5 seconds"));
    }),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  const options = (owner: boolean) =>
    SubscriptionRef.changes(config).pipe(
      Stream.mapEffect((value) =>
        Effect.map(owner ? aliases : Effect.succeed([]), (available) => ({
          config: value,
          hostname,
          aliases: available,
          owner,
        })),
      ),
    );
  const save = Effect.fn("SystemMonitor.save")(function* (value: MonitorConfig, owner: boolean) {
    if (!owner)
      return yield* new MonitorError({
        message: "Only an environment owner can configure monitoring.",
      });
    yield* lock.withPermit(
      Effect.gen(function* () {
        // Aliases already saved stay allowed so a retired one can still be removed; sampling rechecks.
        const saved = (yield* SubscriptionRef.get(config)).hosts.flatMap((h) => h.alias ?? []);
        const allowed = [...(yield* aliases), ...saved];
        yield* Effect.try({
          try: () => assertAliases(value.hosts, allowed),
          catch: () => new MonitorError({ message: "Invalid monitor host selection." }),
        });
        const content = yield* encodeConfig(value);
        yield* fs.writeFileString(file + ".tmp", content, { mode: 0o600 });
        yield* fs.rename(file + ".tmp", file);
        yield* SubscriptionRef.set(config, value);
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "MonitorError"
            ? error
            : new MonitorError({ message: "Could not persist system monitor settings." }),
        ),
        Effect.uninterruptible,
      ),
    );
  });
  return SystemMonitor.of({
    frames: (details) =>
      details
        ? frames
        : frames.pipe(
            Stream.map(
              (frame) =>
                frame && {
                  ...frame,
                  hosts: frame.hosts.map((host) => ({ ...host, history: [] })),
                  queue: frame.queue && { updated_at: frame.queue.updated_at, jobs: [] },
                },
            ),
          ),
    options,
    save,
  });
});
export const layer = Layer.effect(SystemMonitor, make);
