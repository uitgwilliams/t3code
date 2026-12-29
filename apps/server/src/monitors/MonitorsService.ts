import {
  appendMonitorHistoryPoint,
  appendMonitorRecentPoint,
  type HostMonitorSample,
  type MonitorAlertsState,
  type MonitorHistory,
  monitorHistoryPoint,
  type MonitorMachine,
  type MonitorsFeedEvent,
} from "@t3tools/contracts/monitors";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import { subscribeBeforeSnapshotWithoutMutex } from "../utils/subscribeBeforeSnapshot.ts";
import * as CiSnapshotSource from "./CiSnapshotSource.ts";
import { hostMonitorSamples } from "./HostMonitorStream.ts";
import * as MonitorAlerts from "./MonitorAlerts.ts";

type FailureReason = NonNullable<MonitorMachine["reason"]>;
type AttemptFailure = {
  readonly reason: FailureReason;
  readonly atMs?: number;
  readonly exit?: ChildProcessSpawner.ExitStatus | undefined;
  readonly stderr?: string;
};

const MACHINE_ID = "local";
const STABLE_MS = 60_000;
const AGE_TICK_MS = 5000;
const LOG_INTERVAL_MS = 10 * 60_000;
const STDERR_BYTES = 2048;
const ANSI_CSI = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const decodeUtf8 = new TextDecoder("utf-8");

function tailUtf8(bytes: Uint8Array, trimmed: boolean): Uint8Array {
  let start = Math.max(0, bytes.length - STDERR_BYTES);
  if (trimmed || start > 0) while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start);
}

function formatStderr(bytes: Uint8Array, trimmed: boolean): string {
  const clean = decodeUtf8
    .decode(tailUtf8(bytes, trimmed))
    .replace(ANSI_CSI, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();
  const encoded = Buffer.from(clean, "utf8");
  return encoded.length <= STDERR_BYTES ? clean : decodeUtf8.decode(tailUtf8(encoded, true));
}

export class MonitorsService extends Context.Service<
  MonitorsService,
  {
    readonly subscribe: () => Stream.Stream<MonitorsFeedEvent>;
    /** Unlike `subscribe`, this does not count as an open view, so it starts no 2 s samples. */
    readonly subscribeAlerts: () => Stream.Stream<MonitorAlertsState>;
    /** Hides one problem from every client for an hour. An unknown id changes nothing. */
    readonly snoozeAlert: (id: string) => Effect.Effect<void>;
    readonly unsnoozeAlert: (id: string) => Effect.Effect<void>;
  }
>()("t3/monitors/MonitorsService") {}

const make = Effect.gen(function* () {
  const binary = yield* ResourceMonitorBinary.ResourceMonitorBinary;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const ci = yield* CiSnapshotSource.CiSnapshotSource;
  const changes = yield* PubSub.sliding<Omit<MonitorMachine, "label">>(1);
  const mutex = yield* Semaphore.make(1);
  const viewers = yield* SubscriptionRef.make(0);

  let latest: HostMonitorSample | null = null;
  let lastSampleAtMs: number | null = null;
  let history: MonitorHistory = { recent: [], minute: [] };
  let recentSinceFailure: MonitorHistory["recent"] = [];
  let status: MonitorMachine["status"] = "starting";
  let reason: MonitorMachine["reason"] = null;
  let delay = 1000;
  let attempts = 0;
  let nextRetryAtMs: number | null = null;
  let logState: {
    reason: FailureReason;
    atMs: number;
    skipped: number;
    recovered: boolean;
  } | null = null;

  const readMachine = Effect.map(Clock.currentTimeMillis, (now): Omit<MonitorMachine, "label"> => ({
    id: MACHINE_ID,
    status,
    reason,
    ageMs: lastSampleAtMs === null ? null : Math.max(0, now - lastSampleAtMs),
    latest,
  }));

  const { machineChanged, ...alerts } = yield* MonitorAlerts.make(() => ({
    id: MACHINE_ID,
    latest,
    failed: reason !== null,
    recent: recentSinceFailure,
  }));

  const publish = Effect.fn("MonitorsService.publish")(function* (
    sample: HostMonitorSample | null,
    failure: FailureReason | null,
  ) {
    yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        if (sample !== null) {
          latest = sample;
          lastSampleAtMs = yield* Clock.currentTimeMillis;
          const point = monitorHistoryPoint(sample);
          history = appendMonitorHistoryPoint(history, point);
          recentSinceFailure = appendMonitorRecentPoint(recentSinceFailure, point);
        }
        if (failure !== null) recentSinceFailure = [];
        status = failure === null ? "live" : latest === null ? "unavailable" : "stale";
        reason = failure;
        yield* PubSub.publish(changes, yield* readMachine);
        yield* machineChanged;
      }),
    );
  });

  // Untraced: per-tick backoff sleep runs inside MonitorsService.collect.
  const waitUntil = Effect.fnUntraced(function* (deadline: number) {
    while (true) {
      const remaining = deadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return;
      yield* Effect.sleep(Duration.millis(Math.min(remaining, AGE_TICK_MS)));
      if (remaining <= AGE_TICK_MS) return;
      if (lastSampleAtMs !== null && (yield* SubscriptionRef.get(viewers)) > 0) {
        yield* mutex.withPermits(1)(Effect.flatMap(readMachine, (m) => PubSub.publish(changes, m)));
      }
    }
  });

  const runAttempt = Effect.fn("MonitorsService.runAttempt")(function* (live: boolean) {
    const interval = live ? 2000 : 30_000;
    const executable = yield* binary.resolve.pipe(
      Effect.mapError((): AttemptFailure => ({ reason: "binary-unavailable" })),
    );
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          executable,
          ["--host-stream", "--interval-ms", String(interval), ...(live ? [] : ["--summary"])],
          {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            shell: false,
            forceKillAfter: Duration.seconds(2),
          },
        ),
      )
      .pipe(Effect.mapError((): AttemptFailure => ({ reason: "spawn-failed" })));

    let tail: Uint8Array = Buffer.alloc(0);
    let trimmed = false;
    const stderrFiber = yield* child.stderr.pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          trimmed ||= tail.length + chunk.length > STDERR_BYTES;
          const merged = chunk.length >= STDERR_BYTES ? chunk : Buffer.concat([tail, chunk]);
          tail =
            merged.length >= STDERR_BYTES
              ? Uint8Array.from(merged.subarray(-STDERR_BYTES))
              : merged;
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    let firstSampleAtMs: number | null = null;
    const failureReason = yield* hostMonitorSamples(
      child.stdout.pipe(Stream.mapError(() => "collector-exited" as const)),
    ).pipe(
      Stream.timeoutOrElse({
        duration: Duration.millis(2 * interval + 5000),
        orElse: () => Stream.fail("sample-timeout" as const),
      }),
      Stream.runForEach((sample) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          firstSampleAtMs ??= now;
          if (now - firstSampleAtMs >= STABLE_MS) [delay, attempts] = [1000, 0];
          if (logState && !logState.recovered) {
            logState.recovered = true;
            yield* Effect.logInfo("Monitors collector recovered", { attempts });
          }
          yield* publish(sample, null);
        }),
      ),
      Effect.as<FailureReason>("collector-exited"),
      Effect.catch((next) => Effect.succeed<FailureReason>(next)),
    );

    let exit: ChildProcessSpawner.ExitStatus | undefined;
    if (
      failureReason === "collector-exited" ||
      !(yield* Effect.orElseSucceed(child.isRunning, () => true))
    ) {
      yield* Effect.all(
        [
          Effect.orElseSucceed(child.exitStatus, () => undefined).pipe(
            Effect.tap((exitStatus) =>
              Effect.sync(() => {
                exit = exitStatus;
              }),
            ),
          ),
          Fiber.await(stderrFiber),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.timeoutOption(Duration.seconds(1)));
    }
    const atMs = yield* Clock.currentTimeMillis;
    return yield* Effect.fail<AttemptFailure>({
      reason: failureReason,
      atMs,
      exit,
      stderr: formatStderr(tail, trimmed),
    });
  }, Effect.scoped);

  const collect = Effect.fn("MonitorsService.collect")(function* (live: boolean) {
    if (!live && nextRetryAtMs !== null) yield* waitUntil(nextRetryAtMs);
    nextRetryAtMs = null;
    return yield* Effect.forever(
      Effect.catch(runAttempt(live), (failure) =>
        Effect.gen(function* () {
          attempts += 1;
          const waitMs = delay;
          delay = Math.min(delay * 2, STABLE_MS);
          const atMs = failure.atMs ?? (yield* Clock.currentTimeMillis);
          nextRetryAtMs = atMs + waitMs;
          if (logState?.reason === failure.reason && atMs - logState.atMs < LOG_INTERVAL_MS) {
            logState.skipped += 1;
          } else {
            const skipped = logState?.skipped ?? 0;
            logState = { reason: failure.reason, atMs, skipped: 0, recovered: false };
            yield* Effect.logWarning("Monitors collector failed", {
              reason: failure.reason,
              ...(failure.exit?._tag === "Exited" ? { exitCode: Number(failure.exit.code) } : {}),
              ...(failure.exit?._tag === "Signaled" ? { signal: failure.exit.signal } : {}),
              attempt: attempts,
              nextWaitMs: waitMs,
              ...(failure.stderr ? { stderr: failure.stderr } : {}),
              ...(skipped > 0 ? { skipped } : {}),
            });
          }
          yield* publish(null, failure.reason);
          yield* waitUntil(nextRetryAtMs);
          nextRetryAtMs = null;
        }),
      ),
    );
  });

  yield* Stream.concat(
    Stream.make(false),
    SubscriptionRef.changes(viewers).pipe(
      Stream.map((count) => count > 0),
      Stream.changes,
      Stream.switchMap((live) =>
        Stream.fromEffect(
          live ? Effect.succeed(true) : Effect.delay(Effect.succeed(false), "5 seconds"),
        ),
      ),
    ),
  ).pipe(
    Stream.changes,
    Stream.switchMap((live) => Stream.fromEffect(collect(live))),
    Stream.runDrain,
    Effect.forkScoped,
  );

  const subscribe = Effect.fn("MonitorsService.subscribe")(function* () {
    yield* Effect.acquireRelease(
      SubscriptionRef.update(viewers, (count) => count + 1),
      () => SubscriptionRef.update(viewers, (count) => count - 1),
    );
    const { label } = yield* environment.getDescriptor;
    const subscription = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const subscription = yield* subscribeBeforeSnapshotWithoutMutex(changes, readMachine);
        return { ...subscription, history };
      }),
    );
    return Stream.concat(
      Stream.succeed<MonitorsFeedEvent>({
        type: "snapshot",
        machines: [{ ...subscription.latest, label, history: subscription.history }],
      }),
      Stream.merge(
        subscription.changes.pipe(
          Stream.map((machine): MonitorsFeedEvent => ({
            type: "update",
            machines: [{ ...machine, label }],
          })),
        ),
        ci.subscribe().pipe(Stream.map((state): MonitorsFeedEvent => ({ type: "ci", ci: state }))),
      ),
    );
  }, Stream.unwrap);

  return MonitorsService.of({ subscribe, ...alerts });
});

export const layer = Layer.effect(MonitorsService, make);
