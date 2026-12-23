import {
  appendMonitorHistory,
  type HostMonitorSample,
  type MonitorHistory,
  type MonitorMachine,
  type MonitorsFeedEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import { subscribeBeforeSnapshotWithoutMutex } from "../utils/subscribeBeforeSnapshot.ts";
import { hostMonitorSamples } from "./HostMonitorStream.ts";

type FailureReason = NonNullable<MonitorMachine["reason"]>;

export class MonitorsService extends Context.Service<
  MonitorsService,
  { readonly subscribe: () => Stream.Stream<MonitorsFeedEvent> }
>()("t3/monitors/MonitorsService") {}

const make = Effect.gen(function* () {
  const binary = yield* ResourceMonitorBinary.ResourceMonitorBinary;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const changes = yield* PubSub.sliding<Omit<MonitorMachine, "label">>(1);
  const mutex = yield* Semaphore.make(1);
  const viewers = yield* SubscriptionRef.make(0);

  let latest: HostMonitorSample | null = null;
  let lastSampleAtMs: number | null = null;
  let history: MonitorHistory = { recent: [], minute: [] };
  let status: MonitorMachine["status"] = "starting";
  let reason: MonitorMachine["reason"] = null;

  const readMachine = Effect.map(Clock.currentTimeMillis, (now): Omit<MonitorMachine, "label"> => ({
    id: "local",
    status,
    reason,
    ageMs: lastSampleAtMs === null ? null : Math.max(0, now - lastSampleAtMs),
    latest,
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
          history = appendMonitorHistory(history, sample);
        }
        status = failure === null ? "live" : latest === null ? "unavailable" : "stale";
        reason = failure;
        yield* PubSub.publish(changes, yield* readMachine);
      }),
    );
  });

  const runAttempt = Effect.fn("MonitorsService.runAttempt")(function* (
    live: boolean,
    onStable: () => void,
  ) {
    const interval = live ? 2000 : 30_000;
    const executable = yield* binary.resolve.pipe(
      Effect.mapError(() => "binary-unavailable" as const),
    );
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          executable,
          ["--host-stream", "--interval-ms", String(interval), ...(live ? [] : ["--summary"])],
          {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "ignore",
            shell: false,
            forceKillAfter: Duration.seconds(2),
          },
        ),
      )
      .pipe(Effect.mapError(() => "spawn-failed" as const));

    let samples = 0;
    yield* hostMonitorSamples(
      child.stdout.pipe(Stream.mapError(() => "collector-exited" as const)),
    ).pipe(
      Stream.timeoutOrElse({
        duration: Duration.millis(2 * interval + 5000),
        orElse: () => Stream.fail("sample-timeout" as const),
      }),
      Stream.runForEach((sample) =>
        publish(sample, null).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (++samples === 2) onStable();
            }),
          ),
        ),
      ),
    );
    return yield* Effect.fail("collector-exited" as const);
  }, Effect.scoped);

  const collect = Effect.fn("MonitorsService.collect")(function* (live: boolean) {
    let delay = 1000;
    return yield* Effect.forever(
      Effect.catch(
        runAttempt(live, () => {
          delay = 1000;
        }),
        (failure) =>
          Effect.gen(function* () {
            yield* publish(null, failure);
            yield* Effect.sleep(Duration.millis(delay));
            delay = Math.min(delay * 2, 60_000);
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
      subscription.changes.pipe(
        Stream.map((machine): MonitorsFeedEvent => ({
          type: "update",
          machines: [{ ...machine, label }],
        })),
      ),
    );
  }, Stream.unwrap);

  return MonitorsService.of({ subscribe });
});

export const layer = Layer.effect(MonitorsService, make);
