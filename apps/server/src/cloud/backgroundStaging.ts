import { UPDATE_MIRROR_CHECK_INTERVAL_MS } from "@t3tools/contracts/server";
import type { StagedUpdate } from "@t3tools/contracts/stagedUpdate";
import type { ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import {
  cliReleaseChannelOf,
  crossesReleaseTrack,
  updateDownloadRetryDelayMs,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { forkParked } from "../serverActivation.ts";
import { isExactServiceVersion } from "./serviceProtocol.ts";

export function resolveServerSelfUpdateCapability(input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
}): ServerSelfUpdateCapability | null {
  if (input.desktopManaged) return "desktop-managed" as const;
  return input.launcherManaged ? ("boot-service" as const) : null;
}

function backgroundStageTarget(current: string, newest: string | undefined) {
  return newest !== undefined &&
    isExactServiceVersion(newest) &&
    cliReleaseChannelOf(current) !== "preview" &&
    cliReleaseChannelOf(current) === cliReleaseChannelOf(newest) &&
    !crossesReleaseTrack(current, newest) &&
    compareSemverVersions(newest, current) > 0
    ? newest
    : undefined;
}

export const startBackgroundStaging = Effect.fn("BackgroundStaging.start")(function* <
  E extends Error,
>(input: {
  readonly currentVersion: string;
  readonly state: SubscriptionRef.SubscriptionRef<StagedUpdate | undefined>;
  readonly enabled: Effect.Effect<boolean>;
  readonly recheck: Stream.Stream<void>;
  readonly newestVersion: Effect.Effect<string | undefined>;
  /** A version this machine's preflight turned down; only an explicit retry fetches it again. */
  readonly isRefused?: (version: string) => boolean;
  readonly prepare: (
    version: string,
    progress: (percent: number) => Effect.Effect<void>,
  ) => Effect.Effect<void, E>;
  readonly cancel: (version: string) => Effect.Effect<void>;
  readonly prune: (keep: string | undefined) => Effect.Effect<void>;
  readonly cached: (version: string) => Effect.Effect<boolean>;
}) {
  const scope = yield* Effect.scope;
  const mutex = yield* Semaphore.make(1);
  let attempt = 0;
  let pruneAt = 0;
  let job: { version: string; fiber: Fiber.Fiber<void, E> } | undefined;

  const start = Effect.fn("BackgroundStaging.prepare")(function* (version: string) {
    const previous = yield* SubscriptionRef.get(input.state);
    if (
      previous?.status === "downloading" &&
      job?.version === version &&
      job.fiber.pollUnsafe() === undefined
    )
      return job.fiber;
    if (job !== undefined && job.version !== version) yield* input.cancel(job.version);
    attempt = previous?.version === version ? attempt + 1 : 1;
    const currentAttempt = attempt;
    yield* SubscriptionRef.set(input.state, { version, status: "downloading" });

    const publish = (next: StagedUpdate | undefined) =>
      SubscriptionRef.update(input.state, (current) =>
        current?.version === version &&
        current.status === "downloading" &&
        attempt === currentAttempt
          ? next
          : current,
      );
    const fiber = yield* Effect.suspend(() =>
      input.prepare(version, (percent) => publish({ version, status: "downloading", percent })),
    ).pipe(
      Effect.tap(() => publish({ version, status: "ready" })),
      Effect.onInterrupt(() => publish(undefined)),
      Effect.onExit((exit) => (Exit.hasDies(exit) ? publish(undefined) : Effect.void)),
      Effect.tapError((error) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            publish({
              version,
              status: "failed",
              message: error.message,
              retryAt: DateTime.formatIso(
                DateTime.makeUnsafe(now + updateDownloadRetryDelayMs(currentAttempt)),
              ),
            }),
          ),
        ),
      ),
      Effect.forkIn(scope),
    );
    job = { version, fiber };
    return fiber;
  });

  const check = Effect.fn("BackgroundStaging.check")(function* () {
    const previous = yield* SubscriptionRef.get(input.state);
    if (!(yield* input.enabled)) {
      if (job !== undefined) yield* input.cancel(job.version);
      job = undefined;
      if (previous !== undefined) yield* SubscriptionRef.set(input.state, undefined);
      return;
    }
    const version = backgroundStageTarget(input.currentVersion, yield* input.newestVersion);
    const now = yield* Clock.currentTimeMillis;
    // Pruning shares the installer lock. Supersede first so a stalled download cannot hold up checks.
    if (now >= pruneAt && (job === undefined || job.fiber.pollUnsafe() !== undefined)) {
      pruneAt = now + 60 * 60_000;
      yield* input.prune(previous?.version ?? version);
    }
    if (
      version === undefined ||
      (previous !== undefined && compareSemverVersions(version, previous.version) < 0)
    )
      return;
    if (previous?.version === version) {
      if (previous.status === "downloading") return;
      if (previous.status === "ready" && (yield* input.cached(version))) return;
      if (previous.status === "failed" && input.isRefused?.(version) === true) return;
      if (previous.retryAt !== undefined && Date.parse(previous.retryAt) > now) return;
    }
    if (yield* input.enabled) yield* start(version);
  });

  yield* forkParked(
    Effect.all(
      [
        mutex
          .withPermit(check())
          .pipe(Effect.repeat(Schedule.spaced(UPDATE_MIRROR_CHECK_INTERVAL_MS))),
        input.recheck.pipe(Stream.runForEach(() => mutex.withPermit(check()))),
      ],
      { concurrency: "unbounded", discard: true },
    ),
  );

  return Effect.fn("BackgroundStaging.retry")(function* (version: string) {
    const fiber = yield* mutex.withPermit(
      Effect.gen(function* () {
        if (!(yield* input.enabled)) return undefined;
        const current = yield* SubscriptionRef.get(input.state);
        if (current?.version !== version || current.status !== "failed") return undefined;
        if (backgroundStageTarget(input.currentVersion, yield* input.newestVersion) !== version)
          return undefined;
        return yield* start(version);
      }),
    );
    if (fiber === undefined) return false;
    yield* Fiber.join(fiber);
    return true;
  });
});
