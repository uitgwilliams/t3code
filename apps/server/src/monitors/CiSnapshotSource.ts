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
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { DirectoryWatchBackend } from "../watchDirectoryReplacements.ts";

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

const decodeVersion = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.Int }));
const decodeHeader = Schema.decodeUnknownOption(
  Schema.Struct({
    updated_at: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    poll_failed: Schema.optionalKey(Schema.Unknown),
    errors: Schema.optionalKey(Schema.Unknown),
    api_requests: Schema.optionalKey(Schema.Unknown),
  }),
);

function parseCiSnapshotHeader(bytes: Uint8Array) {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { kind: "parse_error" } as const;
  }
  const ver = decodeVersion(raw);
  if (Option.isNone(ver)) return { kind: "parse_error" } as const;
  if (ver.value.version !== MONITORS_CI_EXPECTED_VERSION) {
    return { kind: "unsupported_version", received: ver.value.version } as const;
  }
  const hdr = decodeHeader(raw);
  if (Option.isNone(hdr)) return { kind: "parse_error" } as const;
  const updatedAtMs = Math.round(hdr.value.updated_at * 1000);
  if (!Number.isSafeInteger(updatedAtMs)) return { kind: "parse_error" } as const;
  const apiRaw = hdr.value.api_requests;
  let apiRequestsTotal: number | null = null;
  if (typeof apiRaw === "object" && apiRaw !== null && !Array.isArray(apiRaw)) {
    const entries = Object.values(apiRaw);
    if (
      entries.every((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0)
    ) {
      const sum = entries.reduce((a, b) => a + b, 0);
      apiRequestsTotal = Number.isSafeInteger(sum) ? sum : null;
    }
  }
  return {
    kind: "ok",
    snapshot: {
      version: MONITORS_CI_EXPECTED_VERSION,
      updatedAtMs,
      pollFailed: typeof hdr.value.poll_failed === "boolean" ? hdr.value.poll_failed : null,
      errorCount: Array.isArray(hdr.value.errors) ? hdr.value.errors.length : null,
      apiRequestsTotal,
      limits: null,
      history: null,
      pools: null,
      jobs: null,
      recent: null,
      droppedRows: null,
    } satisfies MonitorsCiSnapshot,
  } as const;
}

const evaluateFreshness = (
  snapshot: MonitorsCiSnapshot,
  nowMs: number,
  lastGoodAtMs: number,
): MonitorsCiState => {
  const staleCause =
    snapshot.updatedAtMs - nowMs > STALE_FUTURE_MS
      ? ("future" as const)
      : nowMs - snapshot.updatedAtMs > STALE_AGE_MS
        ? ("age" as const)
        : snapshot.pollFailed === true
          ? ("poll_failed" as const)
          : null;
  return emptyState(staleCause === null ? "ok" : "stale", { staleCause, snapshot, lastGoodAtMs });
};

const nextCheckDelayMs = (snapshot: MonitorsCiSnapshot | null, nowMs: number) => {
  if (snapshot === null) return FALLBACK_MS;
  const ts = snapshot.updatedAtMs;
  const until =
    ts - nowMs > STALE_FUTURE_MS
      ? ts - STALE_FUTURE_MS - nowMs + 1
      : nowMs - ts <= STALE_AGE_MS
        ? ts + STALE_AGE_MS - nowMs + 1
        : FALLBACK_MS;
  return Math.max(100, Math.min(FALLBACK_MS, until));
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
    const kept = lastGood ? { snapshot: lastGood.snapshot, lastGoodAtMs: lastGood.atMs } : {};
    if (result.kind !== "ok") {
      lastRaw = null;
      lastParseOk = false;
      return yield* publish(myGen, emptyState(result.kind, kept));
    }
    if (lastRaw !== null && Buffer.compare(lastRaw, result.bytes) === 0) {
      if (lastParseOk && lastGood) {
        yield* publish(myGen, evaluateFreshness(lastGood.snapshot, nowMs, lastGood.atMs));
      }
      return;
    }
    const parsed = parseCiSnapshotHeader(result.bytes);
    lastRaw = result.bytes;
    lastParseOk = parsed.kind === "ok";
    if (parsed.kind === "ok") {
      lastGood = { snapshot: parsed.snapshot, atMs: nowMs };
      return yield* publish(myGen, evaluateFreshness(parsed.snapshot, nowMs, nowMs));
    }
    const ver =
      parsed.kind === "unsupported_version"
        ? { receivedVersion: parsed.received, expectedVersion: MONITORS_CI_EXPECTED_VERSION }
        : {};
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
      const snap = lastParseOk && lastGood ? lastGood.snapshot : null;
      yield* Effect.sleep(Duration.millis(nextCheckDelayMs(snap, yield* Clock.currentTimeMillis)));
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

  return CiSnapshotSource.of({ subscribe });
});

export const layer = Layer.effect(CiSnapshotSource, make);
