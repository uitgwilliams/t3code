// oxlint-disable effecttsgo/node-builtin-import -- Snapshot reads require O_NOFOLLOW and O_NONBLOCK open flags.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  MONITORS_CI_EXPECTED_VERSION,
  type MonitorsCiSnapshot,
  type MonitorsCiState,
  type MonitorsCiStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { DirectoryWatchBackend } from "../watchDirectoryReplacements.ts";
import { parseCiSnapshot } from "./ciSnapshotParser.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const FALLBACK_MS = 30_000;
const STALE_AGE_MS = 180_000;
const STALE_FUTURE_MS = 60_000;

const emptyState = (
  state: MonitorsCiStatus,
  extra?: Partial<MonitorsCiState>,
): MonitorsCiState => ({
  state,
  staleCause: null,
  receivedVersion: null,
  expectedVersion: null,
  snapshot: null,
  lastGoodAtMs: null,
  ...extra,
});

export type CiFileReadResult =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" | "read_error" };

export async function readBoundedSnapshotFile(
  filePath: string,
  maxBytes = MAX_BYTES,
  openFile: typeof NodeFSP.open = NodeFSP.open,
): Promise<CiFileReadResult> {
  if (!NodePath.isAbsolute(filePath)) return { kind: "read_error" };
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  let file: NodeFSP.FileHandle;
  try {
    if (O_NOFOLLOW === undefined && (await NodeFSP.lstat(filePath)).isSymbolicLink()) {
      return { kind: "read_error" };
    }
    file = await openFile(filePath, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "read_error" };
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) return { kind: "read_error" };
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes + 1 - total));
      const { bytesRead } = await file.read(buf, 0, buf.length, null);
      if (bytesRead === 0) return { kind: "ok", bytes: Buffer.concat(chunks, total) };
      if ((total += bytesRead) > maxBytes) return { kind: "read_error" };
      chunks.push(buf.subarray(0, bytesRead));
    }
  } catch {
    return { kind: "read_error" };
  } finally {
    await file.close().catch(() => undefined);
  }
}

export const CiSnapshotReader = Context.Reference<(filePath: string) => Promise<CiFileReadResult>>(
  "t3/monitors/CiSnapshotReader",
  { defaultValue: () => (filePath) => readBoundedSnapshotFile(filePath) },
);

const isStaleTs = (tsMs: number, nowMs: number) =>
  tsMs - nowMs > STALE_FUTURE_MS || nowMs - tsMs > STALE_AGE_MS;

const isActiveHold = (status: string, updatedAtMs: number | null): updatedAtMs is number =>
  (status === "reported" || status === "no_reason") && updatedAtMs !== null;

const evaluateFreshness = (
  snapshot: MonitorsCiSnapshot,
  nowMs: number,
  lastGoodAtMs: number,
): MonitorsCiState => {
  const bair = snapshot.pools?.bair;
  const pools =
    snapshot.pools && bair
      ? {
          ...snapshot.pools,
          bair: {
            ...bair,
            items: bair.items.map((h) =>
              isActiveHold(h.slotHolds.status, h.slotHolds.updatedAtMs) &&
              isStaleTs(h.slotHolds.updatedAtMs, nowMs)
                ? { ...h, slotHolds: { ...h.slotHolds, status: "stale" as const } }
                : h,
            ),
          },
        }
      : snapshot.pools;
  const staleCause =
    snapshot.updatedAtMs - nowMs > STALE_FUTURE_MS
      ? ("future" as const)
      : nowMs - snapshot.updatedAtMs > STALE_AGE_MS
        ? ("age" as const)
        : snapshot.pollFailed === true
          ? ("poll_failed" as const)
          : null;
  return emptyState(staleCause === null ? "ok" : "stale", {
    staleCause,
    snapshot: pools === snapshot.pools ? snapshot : { ...snapshot, pools },
    lastGoodAtMs,
  });
};

const nextCheckDelayMs = (snapshot: MonitorsCiSnapshot | null, nowMs: number) => {
  if (snapshot === null) return FALLBACK_MS;
  let wait = FALLBACK_MS;
  const consider = (ts: number) => {
    if (ts - nowMs > STALE_FUTURE_MS) wait = Math.min(wait, ts - STALE_FUTURE_MS - nowMs + 1);
    else if (nowMs - ts <= STALE_AGE_MS) wait = Math.min(wait, ts + STALE_AGE_MS - nowMs + 1);
  };
  consider(snapshot.updatedAtMs);
  for (const h of snapshot.pools?.bair?.items ?? []) {
    if (isActiveHold(h.slotHolds.status, h.slotHolds.updatedAtMs))
      consider(h.slotHolds.updatedAtMs);
  }
  return Math.max(100, Math.min(FALLBACK_MS, wait));
};

export class CiSnapshotSource extends Context.Service<
  CiSnapshotSource,
  { readonly subscribe: () => Stream.Stream<MonitorsCiState> }
>()("t3/monitors/CiSnapshotSource") {}

const make = Effect.gen(function* () {
  const readFile = yield* CiSnapshotReader;
  const watchBackend = yield* DirectoryWatchBackend;
  const rawPath = (yield* Config.String("T3CODE_MONITORS_CI_SNAPSHOT_PATH").pipe(
    Config.withDefault(""),
  )).trim();
  if (rawPath.length === 0 || !NodePath.isAbsolute(rawPath)) {
    if (rawPath.length > 0) {
      yield* Effect.logWarning("Monitors CI snapshot path must be absolute; ignoring.");
    }
    return CiSnapshotSource.of({ subscribe: () => Stream.succeed(emptyState("unconfigured")) });
  }
  const parentDir = NodePath.dirname(rawPath);
  const fileName = NodePath.basename(rawPath);
  const changes = yield* PubSub.sliding<MonitorsCiState>(1);
  const mutex = yield* Semaphore.make(1);
  const refreshMutex = yield* Semaphore.make(1);
  const viewers = yield* SubscriptionRef.make(0);

  let published: MonitorsCiState | null = null;
  let publishedJson: string | null = null;
  let lastRaw: Uint8Array | null = null;
  let lastParseOk = false;
  let lastGood: { readonly snapshot: MonitorsCiSnapshot; readonly atMs: number } | null = null;

  const publish = (next: MonitorsCiState) => {
    const json = JSON.stringify(next);
    return mutex.withPermits(1)(
      Effect.suspend(() => {
        if (json === publishedJson) return Effect.void;
        published = next;
        publishedJson = json;
        return PubSub.publish(changes, next);
      }),
    );
  };

  const refresh = Effect.fn("CiSnapshotSource.refresh")(function* () {
    const result = yield* Effect.uninterruptible(Effect.promise(() => readFile(rawPath)));
    const nowMs = yield* Clock.currentTimeMillis;
    const kept = lastGood ? { snapshot: lastGood.snapshot, lastGoodAtMs: lastGood.atMs } : {};
    if (result.kind !== "ok") {
      lastRaw = null;
      lastParseOk = false;
      return yield* publish(emptyState(result.kind, kept));
    }
    if (lastRaw !== null && Buffer.compare(lastRaw, result.bytes) === 0) {
      if (lastParseOk && lastGood) {
        yield* publish(evaluateFreshness(lastGood.snapshot, nowMs, lastGood.atMs));
      }
      return;
    }
    const parsed = parseCiSnapshot(result.bytes);
    lastRaw = result.bytes;
    lastParseOk = parsed.kind === "ok";
    if (parsed.kind === "ok") {
      lastGood = { snapshot: parsed.snapshot, atMs: nowMs };
      return yield* publish(evaluateFreshness(parsed.snapshot, nowMs, nowMs));
    }
    const ver =
      parsed.kind === "unsupported_version"
        ? { receivedVersion: parsed.received, expectedVersion: MONITORS_CI_EXPECTED_VERSION }
        : {};
    yield* publish(emptyState(parsed.kind, { ...kept, ...ver }));
  }, refreshMutex.withPermits(1));

  const watchLoop = Effect.fn("CiSnapshotSource.watchLoop")(function* () {
    const triggers = yield* Queue.sliding<void>(1);
    let watcher: ReturnType<typeof watchBackend.watch> | null = null;
    let watchedDir: string | null = null;
    const closeWatcher = () => {
      watcher?.close();
      watcher = null;
    };
    const ensureWatcher = () => {
      const current = watchBackend.statIdentity(parentDir);
      if (watcher !== null && current === watchedDir) return;
      closeWatcher();
      watchedDir = current;
      if (current === null) return;
      try {
        const handle = watchBackend.watch(parentDir, (_, name) => {
          if (name === null || name === fileName) Queue.offerUnsafe(triggers, undefined);
        });
        handle.on("error", closeWatcher);
        handle.on("close", () => void (watcher === handle && (watcher = null)));
        watcher = handle;
      } catch {
        watcher = null;
      }
    };
    yield* Effect.addFinalizer(() =>
      mutex.withPermits(1)(
        Effect.sync(() => {
          closeWatcher();
          published = publishedJson = lastRaw = null;
          lastParseOk = false;
        }),
      ),
    );
    ensureWatcher();
    yield* refresh();
    yield* Stream.fromQueue(triggers).pipe(
      Stream.debounce("200 millis"),
      Stream.runForEach(() => refresh()),
      Effect.forkScoped,
    );
    while (true) {
      const snap = lastParseOk && lastGood ? lastGood.snapshot : null;
      yield* Effect.sleep(Duration.millis(nextCheckDelayMs(snap, yield* Clock.currentTimeMillis)));
      ensureWatcher();
      yield* refresh();
    }
  }, Effect.scoped);

  let active = false;
  yield* SubscriptionRef.changes(viewers).pipe(
    Stream.map((n) => n > 0),
    Stream.changes,
    Stream.switchMap((on) =>
      Stream.fromEffect(
        on || !active ? Effect.succeed(on) : Effect.delay(Effect.succeed(false), "5 seconds"),
      ),
    ),
    Stream.tap((on) =>
      mutex.withPermits(1)(
        Effect.sync(() => {
          active = on;
          if (!on) published = publishedJson = null;
        }),
      ),
    ),
    Stream.changes,
    Stream.switchMap((on) => (on ? Stream.fromEffect(watchLoop()) : Stream.empty)),
    Stream.runDrain,
    Effect.forkScoped,
  );

  const subscribe = Effect.fn("CiSnapshotSource.subscribe")(function* () {
    yield* Effect.acquireRelease(
      SubscriptionRef.update(viewers, (n) => n + 1),
      () => SubscriptionRef.update(viewers, (n) => n - 1),
    );
    const sub = yield* mutex.withPermits(1)(
      Effect.map(PubSub.subscribe(changes), (s) => ({ latest: published, s })),
    );
    const updates = Stream.fromSubscription(sub.s);
    return sub.latest === null ? updates : Stream.concat(Stream.succeed(sub.latest), updates);
  }, Stream.unwrap);

  return CiSnapshotSource.of({ subscribe });
});

export const layer = Layer.effect(CiSnapshotSource, make);
