// oxlint-disable effecttsgo/node-builtin-import -- Snapshot reads require O_NOFOLLOW and O_NONBLOCK open flags.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  MONITORS_CI_EXPECTED_VERSION,
  type MonitorsCiSnapshot,
  type MonitorsCiState,
  type MonitorsCiStatus,
} from "@t3tools/contracts/monitorsCi";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { DirectoryWatchBackend } from "../watchDirectoryReplacements.ts";
import {
  parseCiSnapshot,
  type CiControllerRowValidity,
  type CiRepoChecks,
} from "./ciSnapshotParser.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const FALLBACK_MS = 30_000;
const READ_TIMEOUT_MS = 10_000;
const MAX_OUTSTANDING_READS = 2;
const STALE_AGE_MS = 180_000;
const STALE_FUTURE_MS = 60_000;

interface ActiveRead {
  readonly startedAtMs: number;
  readonly watchGen: number;
  abandoned: boolean;
  readonly done: Promise<CiFileReadResult>;
}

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

const applyHoldFreshness = (snapshot: MonitorsCiSnapshot, nowMs: number): MonitorsCiSnapshot => {
  const bair = snapshot.pools?.bair;
  if (!snapshot.pools || !bair) return snapshot;
  let changed = false;
  const items = bair.items.map((h) => {
    if (
      isActiveHold(h.slotHolds.status, h.slotHolds.updatedAtMs) &&
      isStaleTs(h.slotHolds.updatedAtMs, nowMs)
    ) {
      changed = true;
      return { ...h, slotHolds: { ...h.slotHolds, status: "stale" as const } };
    }
    return h;
  });
  return changed
    ? { ...snapshot, pools: { ...snapshot.pools, bair: { ...bair, items } } }
    : snapshot;
};

export const snapshotStaleCause = (snapshot: MonitorsCiSnapshot, nowMs: number) =>
  snapshot.updatedAtMs - nowMs > STALE_FUTURE_MS
    ? ("future" as const)
    : nowMs - snapshot.updatedAtMs > STALE_AGE_MS
      ? ("age" as const)
      : snapshot.pollFailed === true
        ? ("poll_failed" as const)
        : null;

const evaluateFreshness = (
  snapshot: MonitorsCiSnapshot,
  nowMs: number,
  lastGoodAtMs: number,
): MonitorsCiState => {
  const staleCause = snapshotStaleCause(snapshot, nowMs);
  return emptyState(staleCause === null ? "ok" : "stale", {
    staleCause,
    snapshot: applyHoldFreshness(snapshot, nowMs),
    lastGoodAtMs,
  });
};

const nextCheckDelayMs = (
  snapshot: MonitorsCiSnapshot | null,
  nowMs: number,
  checkSnapshotFreshness: boolean,
) => {
  if (snapshot === null) return FALLBACK_MS;
  let wait = FALLBACK_MS;
  const consider = (ts: number) => {
    if (ts - nowMs > STALE_FUTURE_MS) wait = Math.min(wait, ts - STALE_FUTURE_MS - nowMs + 1);
    else if (nowMs - ts <= STALE_AGE_MS) wait = Math.min(wait, ts + STALE_AGE_MS - nowMs + 1);
  };
  if (checkSnapshotFreshness) consider(snapshot.updatedAtMs);
  for (const h of snapshot.pools?.bair?.items ?? []) {
    if (isActiveHold(h.slotHolds.status, h.slotHolds.updatedAtMs))
      consider(h.slotHolds.updatedAtMs);
  }
  return Math.max(100, Math.min(FALLBACK_MS, wait));
};

/** Repository checks, controller validity, and per-kind dropped counts stay on the server for alert rules. */
export interface CiCurrentState extends MonitorsCiState {
  readonly repoChecks: CiRepoChecks | null;
  readonly controllerValidity: ReadonlyArray<CiControllerRowValidity> | null;
  readonly droppedJobRows: number | null;
  readonly droppedControllerRows: number | null;
}

export class CiSnapshotSource extends Context.Service<
  CiSnapshotSource,
  {
    readonly subscribe: () => Stream.Stream<MonitorsCiState>;
    /** What an open view already has, judged again now, or else one read. Starts no watcher. */
    readonly current: () => Effect.Effect<CiCurrentState>;
  }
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
    const unconfigured = emptyState("unconfigured");
    return CiSnapshotSource.of({
      subscribe: () => Stream.succeed(unconfigured),
      current: Effect.fn("CiSnapshotSource.current")(() =>
        Effect.succeed({
          ...unconfigured,
          repoChecks: null,
          controllerValidity: null,
          droppedJobRows: null,
          droppedControllerRows: null,
        }),
      ),
    });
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
  let lastFailure: {
    readonly state: "parse_error" | "unsupported_version";
    readonly ver?: {
      readonly receivedVersion: number;
      readonly expectedVersion: typeof MONITORS_CI_EXPECTED_VERSION;
    };
  } | null = null;
  let lastGood: {
    readonly snapshot: MonitorsCiSnapshot;
    readonly repoChecks: CiRepoChecks | null;
    readonly controllerValidity: ReadonlyArray<CiControllerRowValidity> | null;
    readonly droppedJobRows: number | null;
    readonly droppedControllerRows: number | null;
    readonly atMs: number;
  } | null = null;
  let watchGen = 0;
  let activeWatchGen: number | null = null;
  let pendingRetryGen: number | null = null;
  let activeSlotWake: Queue.Queue<void> | null = null;
  let currentRead: ActiveRead | null = null;
  let outstandingReads = 0;

  const publish = (myGen: number, next: MonitorsCiState) => {
    const json = JSON.stringify(next);
    return mutex.withPermits(1)(
      Effect.suspend(() => {
        if (activeWatchGen !== myGen || json === publishedJson) return Effect.void;
        published = next;
        publishedJson = json;
        return PubSub.publish(changes, next);
      }),
    );
  };

  const startRead = (myGen: number, nowMs: number): ActiveRead => {
    outstandingReads += 1;
    if (pendingRetryGen === myGen) pendingRetryGen = null;
    let rawPromise: Promise<CiFileReadResult>;
    try {
      rawPromise = Promise.resolve(readFile(rawPath));
    } catch {
      rawPromise = Promise.resolve({ kind: "read_error" } as const);
    }
    const finishRead = () => {
      outstandingReads -= 1;
      if (currentRead === read) currentRead = null;
      if (
        outstandingReads < MAX_OUTSTANDING_READS &&
        pendingRetryGen !== null &&
        pendingRetryGen === activeWatchGen &&
        activeSlotWake !== null
      ) {
        pendingRetryGen = null;
        Queue.offerUnsafe(activeSlotWake, undefined);
      }
    };
    const read: ActiveRead = {
      startedAtMs: nowMs,
      watchGen: myGen,
      abandoned: false,
      done: rawPromise.then(
        (result) => {
          finishRead();
          return result;
        },
        () => {
          finishRead();
          return { kind: "read_error" } as const;
        },
      ),
    };
    currentRead = read;
    return read;
  };

  const runRead = Effect.fn("CiSnapshotSource.runRead")(function* (
    myGen: number,
  ): Effect.fn.Return<CiFileReadResult> {
    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      if (currentRead !== null) {
        const existing = currentRead;
        const remaining = READ_TIMEOUT_MS - (nowMs - existing.startedAtMs);
        if (remaining <= 0) {
          existing.abandoned = true;
          currentRead = null;
          if (existing.watchGen === myGen) return { kind: "read_error" };
          continue;
        }
        const waited = yield* Effect.promise(() => existing.done).pipe(
          Effect.timeoutOption(Duration.millis(remaining)),
        );
        if (Option.isNone(waited)) {
          existing.abandoned = true;
          if (currentRead === existing) currentRead = null;
          if (existing.watchGen === myGen) return { kind: "read_error" };
          continue;
        }
        if (existing.abandoned || existing.watchGen !== myGen) continue;
        return waited.value;
      }
      if (outstandingReads >= MAX_OUTSTANDING_READS) {
        if (activeWatchGen === myGen) pendingRetryGen = myGen;
        return { kind: "read_error" };
      }
      startRead(myGen, nowMs);
    }
  });

  const refresh = Effect.fn("CiSnapshotSource.refresh")(function* (myGen: number) {
    const result = yield* runRead(myGen);
    if (activeWatchGen !== myGen) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const kept = lastGood
      ? { snapshot: applyHoldFreshness(lastGood.snapshot, nowMs), lastGoodAtMs: lastGood.atMs }
      : {};
    if (result.kind !== "ok") {
      lastRaw = null;
      lastParseOk = false;
      lastFailure = null;
      return yield* publish(myGen, emptyState(result.kind, kept));
    }
    if (lastRaw !== null && Buffer.compare(lastRaw, result.bytes) === 0) {
      if (lastParseOk && lastGood) {
        yield* publish(myGen, evaluateFreshness(lastGood.snapshot, nowMs, lastGood.atMs));
      } else if (lastFailure && lastGood) {
        yield* publish(myGen, emptyState(lastFailure.state, { ...kept, ...lastFailure.ver }));
      }
      return;
    }
    const parsed = parseCiSnapshot(result.bytes);
    lastRaw = result.bytes;
    lastParseOk = parsed.kind === "ok";
    if (parsed.kind === "ok") {
      lastFailure = null;
      lastGood = {
        snapshot: parsed.snapshot,
        repoChecks: parsed.repoChecks,
        controllerValidity: parsed.controllerValidity,
        droppedJobRows: parsed.droppedJobRows,
        droppedControllerRows: parsed.droppedControllerRows,
        atMs: nowMs,
      };
      return yield* publish(myGen, evaluateFreshness(parsed.snapshot, nowMs, nowMs));
    }
    const ver =
      parsed.kind === "unsupported_version"
        ? { receivedVersion: parsed.received, expectedVersion: MONITORS_CI_EXPECTED_VERSION }
        : undefined;
    lastFailure = { state: parsed.kind, ...(ver ? { ver } : {}) };
    yield* publish(myGen, emptyState(parsed.kind, { ...kept, ...ver }));
  }, refreshMutex.withPermits(1));

  const watchLoop = Effect.fn("CiSnapshotSource.watchLoop")(function* () {
    const myGen = ++watchGen;
    const triggers = yield* Queue.sliding<void>(1);
    const slotWake = yield* Queue.sliding<void>(1);
    activeWatchGen = myGen;
    activeSlotWake = slotWake;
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
          if (activeWatchGen === myGen) {
            activeWatchGen = null;
            activeSlotWake = null;
          }
          if (pendingRetryGen === myGen) pendingRetryGen = null;
          closeWatcher();
          published = publishedJson = lastRaw = null;
          lastParseOk = false;
          lastFailure = null;
        }),
      ),
    );
    ensureWatcher();
    yield* refresh(myGen);
    yield* Stream.fromQueue(slotWake).pipe(
      Stream.runForEach(() => refresh(myGen)),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(triggers).pipe(
      Stream.debounce("200 millis"),
      Stream.runForEach(() => refresh(myGen)),
      Effect.forkScoped,
    );
    while (true) {
      const snap = lastGood ? lastGood.snapshot : null;
      yield* Effect.sleep(
        Duration.millis(nextCheckDelayMs(snap, yield* Clock.currentTimeMillis, lastParseOk)),
      );
      ensureWatcher();
      yield* refresh(myGen);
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

  const current = Effect.fn("CiSnapshotSource.current")(
    function* (): Effect.fn.Return<CiCurrentState> {
      if (published === null) {
        const result = yield* runRead(watchGen);
        if (result.kind !== "ok") {
          return {
            ...emptyState(result.kind),
            repoChecks: null,
            controllerValidity: null,
            droppedJobRows: null,
            droppedControllerRows: null,
          };
        }
        const parsed = parseCiSnapshot(result.bytes);
        if (parsed.kind !== "ok") {
          return {
            ...emptyState(parsed.kind),
            repoChecks: null,
            controllerValidity: null,
            droppedJobRows: null,
            droppedControllerRows: null,
          };
        }
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          ...evaluateFreshness(parsed.snapshot, nowMs, nowMs),
          repoChecks: parsed.repoChecks,
          controllerValidity: parsed.controllerValidity,
          droppedJobRows: parsed.droppedJobRows,
          droppedControllerRows: parsed.droppedControllerRows,
        };
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (lastGood === null || (published.state !== "ok" && published.state !== "stale")) {
        return {
          ...published,
          repoChecks: null,
          controllerValidity: null,
          droppedJobRows: null,
          droppedControllerRows: null,
        };
      }
      return {
        ...evaluateFreshness(lastGood.snapshot, nowMs, lastGood.atMs),
        repoChecks: lastGood.repoChecks,
        controllerValidity: lastGood.controllerValidity,
        droppedJobRows: lastGood.droppedJobRows,
        droppedControllerRows: lastGood.droppedControllerRows,
      };
    },
  );

  return CiSnapshotSource.of({ subscribe, current });
});

export const layer = Layer.effect(CiSnapshotSource, make);
