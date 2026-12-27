// oxlint-disable effecttsgo/node-builtin-import -- Tests create symlinks, FIFOs, and atomic renames directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { MonitorsFeedEvent } from "@t3tools/contracts/monitors";
import type { MonitorsCiState } from "@t3tools/contracts/monitorsCi";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { DirectoryWatchBackend } from "../watchDirectoryReplacements.ts";
import * as CiSnapshot from "./CiSnapshotSource.ts";

const SNAPSHOT_ENV = "T3CODE_MONITORS_CI_SNAPSHOT_PATH";
const encodeFeed = Schema.encodeUnknownEffect(MonitorsFeedEvent);

let tmpSeq = 0;
const writeAtomic = async (filePath: string, content: string | Buffer) => {
  const tmp = `${filePath}.tmp-${++tmpSeq}`;
  await NodeFSP.writeFile(tmp, content);
  await NodeFSP.rename(tmp, filePath);
};

const validPayload = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 3,
    updated_at: 1000,
    poll_failed: false,
    errors: [],
    api_requests: { acct_a: 12, acct_b: 8 },
    unknown_top_key: "ignored",
    ...overrides,
  });

const envLayer = (value?: string) =>
  CiSnapshot.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: value === undefined ? {} : { [SNAPSHOT_ENV]: value } }),
      ),
    ),
  );

/** Real bounded file reads with a deterministic watch backend and a read-completion barrier for TestClock tests. */
const deterministicEnvLayer = Effect.fn("Fixture.deterministicCiEnv")(function* (filePath: string) {
  const readsDone = yield* Queue.unbounded<void>();
  const layer = envLayer(filePath).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CiSnapshot.CiSnapshotReader, async (p) => {
          const result = await CiSnapshot.readBoundedSnapshotFile(p);
          Queue.offerUnsafe(readsDone, undefined);
          return result;
        }),
        Layer.succeed(DirectoryWatchBackend, {
          watch: () => ({ on: () => {}, close: () => {} }),
          statIdentity: () => "1:1",
          realPath: (p) => Effect.succeed(p),
        }),
      ),
    ),
  );
  return { layer, readsDone };
});

const openViewer = Effect.fn("Fixture.openCiViewer")(function* (
  source: CiSnapshot.CiSnapshotSource["Service"],
) {
  const events = yield* Queue.unbounded<MonitorsCiState>();
  const fiber = yield* source.subscribe().pipe(
    Stream.runForEach((state) => Queue.offer(events, state)),
    Effect.forkScoped,
  );
  return { events, fiber };
});

describe("readBoundedSnapshotFile", () => {
  it.effect("rejects relative paths, missing files, symlinks, directories, FIFOs, and >2 MiB", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-read-" });
      const target = NodePath.join(dir, "snapshot.json");
      yield* Effect.promise(() => NodeFSP.writeFile(target, validPayload()));

      expect(
        yield* Effect.promise(() => CiSnapshot.readBoundedSnapshotFile("relative.json")),
      ).toEqual({ kind: "read_error" });
      expect(
        yield* Effect.promise(() =>
          CiSnapshot.readBoundedSnapshotFile(NodePath.join(dir, "missing.json")),
        ),
      ).toEqual({ kind: "missing" });
      expect(yield* Effect.promise(() => CiSnapshot.readBoundedSnapshotFile(dir))).toEqual({
        kind: "read_error",
      });

      const link = NodePath.join(dir, "link.json");
      yield* Effect.promise(() => NodeFSP.symlink(target, link));
      expect(yield* Effect.promise(() => CiSnapshot.readBoundedSnapshotFile(link))).toEqual({
        kind: "read_error",
      });

      const dangling = NodePath.join(dir, "dangling.json");
      yield* Effect.promise(() => NodeFSP.symlink(NodePath.join(dir, "nope.json"), dangling));
      expect(yield* Effect.promise(() => CiSnapshot.readBoundedSnapshotFile(dangling))).toEqual({
        kind: "read_error",
      });

      const big = NodePath.join(dir, "big.json");
      yield* Effect.promise(() => NodeFSP.writeFile(big, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20)));
      expect(yield* Effect.promise(() => CiSnapshot.readBoundedSnapshotFile(big))).toEqual({
        kind: "read_error",
      });

      if ((yield* HostProcess.Platform) !== "win32") {
        const fifo = NodePath.join(dir, "pipe.json");
        NodeChildProcess.execFileSync("mkfifo", [fifo]);
        expect(yield* Effect.promise(() => CiSnapshot.readBoundedSnapshotFile(fifo))).toEqual({
          kind: "read_error",
        });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("enforces 2 MiB on bytes read even when stat.size lies and always closes the fd", () =>
    Effect.gen(function* () {
      let closed = false;
      let reads = 0;
      const fakeOpen = (async () =>
        ({
          stat: async () => ({ isFile: () => true, size: 16 }),
          read: async (buf: Buffer) => {
            reads += 1;
            const n = Math.min(buf.length, 64);
            buf.fill(0x61, 0, n);
            return { bytesRead: reads <= 20 ? n : 0, buffer: buf };
          },
          close: async () => {
            closed = true;
          },
        }) as unknown as NodeFSP.FileHandle) as typeof NodeFSP.open;

      const result = yield* Effect.promise(() =>
        CiSnapshot.readBoundedSnapshotFile("/synthetic/snapshot.json", 512, fakeOpen),
      );
      expect(result).toEqual({ kind: "read_error" });
      expect(closed).toBe(true);
    }),
  );
});

it.effect("reads once for a caller that is not watching", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-current-" });
    const filePath = NodePath.join(dir, "snapshot.json");
    yield* Effect.promise(() => writeAtomic(filePath, validPayload()));
    const { layer, readsDone } = yield* deterministicEnvLayer(filePath);
    yield* Effect.gen(function* () {
      const source = yield* CiSnapshot.CiSnapshotSource;
      yield* TestClock.setTime(1_000_000);
      expect(yield* source.current()).toMatchObject({ state: "ok" });
      yield* Queue.take(readsDone);
      yield* TestClock.adjust("2 minutes");
      expect(yield* Queue.size(readsDone)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** Each entry answers one read, in order. */
const scriptedReads = (...answers: ReadonlyArray<Promise<CiSnapshot.CiFileReadResult>>) => {
  const reads = { started: 0 };
  const firstRead = Promise.withResolvers<void>();
  const layer = envLayer("/example/snapshot.json").pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CiSnapshot.CiSnapshotReader, () => {
          firstRead.resolve();
          return answers[reads.started++]!;
        }),
        Layer.succeed(DirectoryWatchBackend, {
          watch: () => ({ on: () => {}, close: () => {} }),
          statIdentity: () => "1:1",
          realPath: (p) => Effect.succeed(p),
        }),
      ),
    ),
  );
  return { reads, firstRead: firstRead.promise, layer };
};
const payloadRead = (overrides?: Record<string, unknown>) =>
  ({ kind: "ok", bytes: Buffer.from(validPayload(overrides), "utf8") }) as const;
const hangingRead = () => new Promise<never>(() => {});

describe("one-time CI reads", () => {
  it.effect("gives up a hanging read, and starts a new one at the next check", () => {
    const { reads, layer } = scriptedReads(hangingRead(), Promise.resolve(payloadRead()));
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const source = yield* CiSnapshot.CiSnapshotSource;
      const hanging = yield* source.current().pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(hanging)).toMatchObject({ state: "read_error" });
      expect(yield* source.current()).toMatchObject({ state: "ok" });
      expect(reads.started).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("starts no third read while two are stuck", () => {
    const { reads, layer } = scriptedReads(hangingRead(), hangingRead());
    return Effect.gen(function* () {
      const source = yield* CiSnapshot.CiSnapshotSource;
      for (let check = 0; check < 3; check++) {
        const waiting = yield* source.current().pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(waiting)).toMatchObject({ state: "read_error" });
      }
      expect(reads.started).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shares one read between two callers and an open view", () => {
    const gate = Promise.withResolvers<CiSnapshot.CiFileReadResult>();
    const { reads, firstRead, layer } = scriptedReads(gate.promise);
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const source = yield* CiSnapshot.CiSnapshotSource;
      const viewer = yield* openViewer(source);
      yield* Effect.promise(() => firstRead);
      const callers = yield* Effect.all([source.current(), source.current()], {
        concurrency: "unbounded",
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      gate.resolve(payloadRead());
      expect(yield* Fiber.join(callers)).toMatchObject([{ state: "ok" }, { state: "ok" }]);
      expect((yield* Queue.take(viewer.events)).state).toBe("ok");
      expect(reads.started).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("judges the age of an open view's snapshot at the time of the call", () => {
    const { layer } = scriptedReads(
      Promise.resolve(
        payloadRead({
          active_repos: ["example/app"],
          repo_checked_at: { "example/app": 990 },
          pools: {
            bair: [
              {
                host: "runner-a",
                state: "idle",
                measured_at: 1000,
                occupancy_valid_until: 1300,
                valid_until: 1200,
                last_successful_poll: 600,
              },
              "bad-controller",
            ],
          },
          recent: ["bad"],
          jobs: [{ id: 1, repo: "example/app", status: "in_progress" }, "bad-job"],
        }),
      ),
      hangingRead(),
    );
    return Effect.gen(function* () {
      // 145 s old. It turns stale while the read after 30 s hangs.
      yield* TestClock.setTime(1_145_000);
      const source = yield* CiSnapshot.CiSnapshotSource;
      const viewer = yield* openViewer(source);
      const shown = yield* Queue.take(viewer.events);
      expect(shown).not.toHaveProperty("repoChecks");
      expect(shown).not.toHaveProperty("droppedJobRows");
      expect(shown).not.toHaveProperty("droppedControllerRows");
      expect(shown).not.toHaveProperty("controllerValidity");
      expect(JSON.stringify(shown)).not.toContain("validUntil");
      expect(JSON.stringify(shown)).not.toContain("occupancy_valid_until");
      const fresh = yield* source.current();
      expect(fresh).toMatchObject({ state: "ok", droppedJobRows: 1, droppedControllerRows: 1 });
      expect(fresh.repoChecks).toEqual({
        atMs: new Map([["example/app", 990_000]]),
        complete: true,
      });
      expect(fresh.controllerValidity).toEqual([
        { occupancyValidUntilMs: 1_300_000, validUntilMs: 1_200_000, measuredAtMs: 1_000_000 },
      ]);
      yield* TestClock.adjust("36 seconds");
      expect(yield* source.current()).toMatchObject({
        state: "stale",
        staleCause: "age",
        droppedJobRows: 1,
        droppedControllerRows: 1,
      });
      expect(yield* Queue.size(viewer.events)).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("carries droppedJobRows on direct, failed, and unconfigured reads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { layer } = scriptedReads(
        Promise.resolve(
          payloadRead({
            recent: ["bad"],
            jobs: ["bad-job"],
            pools: { bair: ["bad-controller"] },
          }),
        ),
        Promise.resolve({ kind: "ok", bytes: Buffer.from("{corrupt", "utf8") }),
        Promise.resolve({ kind: "read_error" }),
      );
      yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        expect(yield* source.current()).toMatchObject({
          state: "ok",
          droppedJobRows: 1,
          droppedControllerRows: 1,
        });
        expect(yield* source.current()).toMatchObject({
          state: "parse_error",
          repoChecks: null,
          droppedJobRows: null,
          droppedControllerRows: null,
        });
        expect(yield* source.current()).toMatchObject({
          state: "read_error",
          repoChecks: null,
          droppedJobRows: null,
          droppedControllerRows: null,
        });
      }).pipe(Effect.provide(layer));

      const unconfigured = yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        return yield* source.current();
      }).pipe(Effect.provide(envLayer()));
      expect(unconfigured).toMatchObject({
        state: "unconfigured",
        repoChecks: null,
        droppedJobRows: null,
        droppedControllerRows: null,
      });

      const failedView = scriptedReads(
        Promise.resolve(payloadRead({ jobs: [] })),
        Promise.resolve({ kind: "ok", bytes: Buffer.from("{corrupt", "utf8") }),
      );
      yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        const viewer = yield* openViewer(source);
        expect((yield* Queue.take(viewer.events)).state).toBe("ok");
        expect(yield* source.current()).toMatchObject({
          state: "ok",
          droppedJobRows: 0,
          droppedControllerRows: 0,
        });
        yield* TestClock.adjust("30 seconds");
        expect((yield* Queue.take(viewer.events)).state).toBe("parse_error");
        expect(yield* source.current()).toMatchObject({
          state: "parse_error",
          repoChecks: null,
          droppedJobRows: null,
          droppedControllerRows: null,
        });
      }).pipe(Effect.provide(failedView.layer));
    }),
  );
});

describe("CiSnapshotSource", () => {
  it.effect("returns unconfigured when unset or relative, logging once without the path", () =>
    Effect.gen(function* () {
      const logs: string[] = [];
      const capture = Logger.layer(
        [Logger.make(({ message }) => void logs.push(JSON.stringify(message)))],
        { mergeWithExisting: false },
      );
      let reads = 0;
      const reader = Layer.succeed(CiSnapshot.CiSnapshotReader, async () => {
        reads += 1;
        return { kind: "missing" };
      });

      const unsetState = yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        const viewer = yield* openViewer(source);
        return yield* Queue.take(viewer.events);
      }).pipe(Effect.provide(envLayer().pipe(Layer.provide(Layer.merge(reader, capture)))));
      expect(unsetState).toMatchObject({
        state: "unconfigured",
        snapshot: null,
        lastGoodAtMs: null,
      });
      expect(logs).toHaveLength(0);
      expect(reads).toBe(0);

      const relPath = "secret-relative-dir/snapshot.json";
      const relState = yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        const viewer = yield* openViewer(source);
        return yield* Queue.take(viewer.events);
      }).pipe(Effect.provide(envLayer(relPath).pipe(Layer.provide(Layer.merge(reader, capture)))));
      expect(relState).toMatchObject({ state: "unconfigured", snapshot: null });
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain(relPath);
      expect(reads).toBe(0);
    }),
  );

  it.effect(
    "decodes v3 header, ignores unknown keys, drops account/error details, keeps Part 2 null",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-header-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() =>
          writeAtomic(
            file,
            validPayload({
              updated_at: 1000,
              errors: ["raw secret error text"],
              api_requests: { acct_one: 15, acct_two: 27 },
              pools: { bair: [] },
              jobs: [],
            }),
          ),
        );
        const state = yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const viewer = yield* openViewer(source);
          return yield* Queue.take(viewer.events);
        }).pipe(Effect.provide(envLayer(file)));

        expect(state).toEqual({
          state: "ok",
          staleCause: null,
          receivedVersion: null,
          expectedVersion: null,
          lastGoodAtMs: 1_000_000,
          snapshot: {
            version: 3,
            updatedAtMs: 1_000_000,
            pollFailed: false,
            errorCount: 1,
            apiRequestsTotal: 42,
            limits: null,
            history: null,
            pools: { linux: null, win: null, g3: null, bair: { items: [], total: 0 } },
            jobs: { items: [], total: 0 },
            recent: null,
            droppedRows: 0,
          },
        });
        const serialized = JSON.stringify(state);
        expect(serialized).not.toContain("raw secret error text");
        expect(serialized).not.toContain("acct_one");
        expect(serialized).not.toContain(file);

        // Any invalid entry yields null; an empty object yields 0.
        const readApiTotal = (api_requests: unknown) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              writeAtomic(file, validPayload({ updated_at: 1000, api_requests })),
            );
            const source = yield* CiSnapshot.CiSnapshotSource;
            const viewer = yield* openViewer(source);
            return (yield* Queue.take(viewer.events)).snapshot?.apiRequestsTotal;
          }).pipe(Effect.provide(envLayer(file)));

        expect(yield* readApiTotal({ acct_one: 15, bad: "nope" })).toBeNull();
        expect(yield* readApiTotal({ acct_one: 15, neg: -1 })).toBeNull();
        expect(yield* readApiTotal({})).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports stale by age, poll_failed, and future time, and turns stale quietly", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-stale-" });
      const file = NodePath.join(dir, "snapshot.json");
      const { layer, readsDone } = yield* deterministicEnvLayer(file);

      // Poll failed while fresh.
      yield* Effect.promise(() =>
        writeAtomic(file, validPayload({ updated_at: 1000, poll_failed: true })),
      );
      yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        const viewer = yield* openViewer(source);
        yield* Queue.take(readsDone);
        const first = yield* Queue.take(viewer.events);
        expect(first).toMatchObject({ state: "stale", staleCause: "poll_failed" });

        // Future timestamp (> 60 s ahead at t=1030s).
        yield* Effect.promise(() =>
          writeAtomic(file, validPayload({ updated_at: 1091, poll_failed: false })),
        );
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(readsDone);
        const future = yield* Queue.take(viewer.events);
        expect(future).toMatchObject({
          state: "stale",
          staleCause: "future",
          snapshot: { updatedAtMs: 1_091_000 },
        });

        // Fresh snapshot at t=1060s that sits quiet past 180 s turns stale by itself.
        // At t=1030s, nextCheckDelayMs for 1091 is 1001 ms (t=1031.001s), so 2 s wakes one refresh.
        yield* Effect.promise(() =>
          writeAtomic(file, validPayload({ updated_at: 1060, poll_failed: false })),
        );
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(readsDone);
        const fresh = yield* Queue.take(viewer.events);
        expect(fresh).toMatchObject({
          state: "ok",
          staleCause: null,
          snapshot: { updatedAtMs: 1_060_000 },
        });

        // Advance to t=1239s (179 s after updated_at=1060) in 30 s fallback steps, awaiting each read.
        for (const step of [
          "30 seconds",
          "30 seconds",
          "30 seconds",
          "30 seconds",
          "30 seconds",
          "30 seconds",
          "27 seconds",
        ] as const) {
          yield* TestClock.adjust(step);
          if (step !== "27 seconds") yield* Queue.take(readsDone);
        }
        expect(yield* Queue.size(viewer.events)).toBe(0);

        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(readsDone);
        const aged = yield* Queue.take(viewer.events);
        expect(aged).toMatchObject({
          state: "stale",
          staleCause: "age",
          snapshot: { updatedAtMs: 1_060_000 },
        });

        // Host slot_holds turns stale when its own updated_at ages past 180 s while snapshot stays ok.
        yield* Effect.promise(() =>
          writeAtomic(
            file,
            validPayload({
              updated_at: 1271,
              poll_failed: false,
              pools: {
                bair: [
                  {
                    host: "host-a",
                    slot_holds: { version: 1, updated_at: 1092, holds: [{ code: "cooldown" }] },
                  },
                ],
              },
            }),
          ),
        );
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(readsDone);
        const freshHold = yield* Queue.take(viewer.events);
        expect(freshHold.state).toBe("ok");
        expect(freshHold.snapshot?.pools?.bair?.items[0]?.slotHolds.status).toBe("reported");
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(readsDone);
        const staleHold = yield* Queue.take(viewer.events);
        expect(staleHold.state).toBe("ok");
        expect(staleHold.snapshot?.pools?.bair?.items[0]?.slotHolds.status).toBe("stale");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retains last good snapshot across parse_error, unsupported_version, and missing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-lastgood-" });
      const file = NodePath.join(dir, "snapshot.json");
      const { layer, readsDone } = yield* deterministicEnvLayer(file);
      yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

      yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        const viewer = yield* openViewer(source);
        yield* Queue.take(readsDone);
        const ok = yield* Queue.take(viewer.events);
        expect(ok.state).toBe("ok");
        const goodSnap = ok.snapshot;

        // Corrupt JSON keeps last good data and stays parse_error on unchanged fallback.
        yield* Effect.promise(() => writeAtomic(file, "{corrupt"));
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(readsDone);
        const bad = yield* Queue.take(viewer.events);
        expect(bad).toMatchObject({
          state: "parse_error",
          snapshot: goodSnap,
          lastGoodAtMs: 1_000_000,
        });
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(readsDone);
        expect(yield* Queue.size(viewer.events)).toBe(0);

        // Version 4 reports received/expected and keeps last good data.
        yield* Effect.promise(() =>
          writeAtomic(file, JSON.stringify({ version: 4, updated_at: 1060 })),
        );
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(readsDone);
        const v4 = yield* Queue.take(viewer.events);
        expect(v4).toMatchObject({
          state: "unsupported_version",
          receivedVersion: 4,
          expectedVersion: 3,
          snapshot: goodSnap,
          lastGoodAtMs: 1_000_000,
        });

        // Deleted file reports missing and keeps last good data.
        yield* Effect.promise(() => NodeFSP.unlink(file));
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(readsDone);
        const missing = yield* Queue.take(viewer.events);
        expect(missing).toMatchObject({
          state: "missing",
          snapshot: goodSnap,
          lastGoodAtMs: 1_000_000,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "updates on atomic rename with 200 ms debounce, ignores unchanged content, recovers missing/replaced dir",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ci-watch-" });
        const subDir = NodePath.join(root, "sub");
        const file = NodePath.join(subDir, "snapshot.json");
        let listener: ((event: string, filename: string | null) => void) | null = null;
        let watchOpens = 0;
        const fakeWatch = Layer.succeed(DirectoryWatchBackend, {
          watch: (dir, cb) => {
            watchOpens += 1;
            listener = cb;
            const real = NodeFS.watch(dir, () => {});
            return {
              on: (e, h) => real.on(e, h),
              close: () => {
                listener = null;
                real.close();
              },
            };
          },
          statIdentity: (dir) => {
            try {
              const s = NodeFS.statSync(dir, { bigint: true });
              return `${s.dev}:${s.ino}`;
            } catch {
              return null;
            }
          },
          realPath: (p) => Effect.succeed(p),
        });

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const viewer = yield* openViewer(source);
          // Directory does not exist yet -> missing, 0 watches opened.
          expect((yield* Queue.take(viewer.events)).state).toBe("missing");
          expect(watchOpens).toBe(0);

          // Create directory and file -> recovers on 30 s fallback and opens watcher.
          yield* Effect.promise(() => NodeFSP.mkdir(subDir));
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1030 })));
          yield* TestClock.adjust("30 seconds");
          const recovered = yield* Queue.take(viewer.events);
          expect(recovered).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_030_000 } });
          expect(watchOpens).toBe(1);

          // Atomic rename fires watcher -> waits 200 ms debounce, coalescing rapid bursts.
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1031 })));
          listener?.("rename", "snapshot.json");
          yield* TestClock.adjust("100 millis");
          expect(yield* Queue.size(viewer.events)).toBe(0);
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1032 })));
          listener?.("rename", "snapshot.json");
          yield* TestClock.adjust("199 millis");
          expect(yield* Queue.size(viewer.events)).toBe(0);
          yield* TestClock.adjust("1 millis");
          const renamed = yield* Queue.take(viewer.events);
          expect(renamed.snapshot?.updatedAtMs).toBe(1_032_000);

          // Unchanged content sends nothing.
          listener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          expect(yield* Queue.size(viewer.events)).toBe(0);

          // Replaced parent directory recovers on 30 s fallback with a fresh watcher.
          const altDir = NodePath.join(root, "sub-new");
          yield* Effect.promise(() => NodeFSP.mkdir(altDir));
          yield* Effect.promise(() =>
            writeAtomic(NodePath.join(altDir, "snapshot.json"), validPayload({ updated_at: 1062 })),
          );
          yield* Effect.promise(() => NodeFSP.rm(subDir, { recursive: true, force: true }));
          yield* Effect.promise(() => NodeFSP.rename(altDir, subDir));
          yield* TestClock.adjust("30 seconds");
          const afterDirSwap = yield* Queue.take(viewer.events);
          expect(afterDirSwap.snapshot?.updatedAtMs).toBe(1_062_000);
          expect(watchOpens).toBe(2);
        }).pipe(Effect.provide(envLayer(file).pipe(Layer.provide(fakeWatch))));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does zero work with zero viewers, shares one watch/read across viewers, stops 5 s after last leaves",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        let reads = 0;
        let watches = 0;
        let closes = 0;
        const payload = Buffer.from(validPayload({ updated_at: 1000 }), "utf8");
        const testLayer = envLayer("/synthetic/dir/snapshot.json").pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CiSnapshot.CiSnapshotReader, async () => {
                reads += 1;
                return { kind: "ok", bytes: payload };
              }),
              Layer.succeed(DirectoryWatchBackend, {
                watch: () => {
                  watches += 1;
                  return {
                    on: () => {},
                    close: () => {
                      closes += 1;
                    },
                  };
                },
                statIdentity: () => "1:1",
                realPath: (p) => Effect.succeed(p),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          // 0 viewers: zero reads, zero watches even after 60 s.
          yield* TestClock.adjust("60 seconds");
          expect(reads).toBe(0);
          expect(watches).toBe(0);

          // 0 -> 1: one read, one watch.
          const v1 = yield* openViewer(source);
          expect((yield* Queue.take(v1.events)).state).toBe("ok");
          expect(reads).toBe(1);
          expect(watches).toBe(1);

          // 1 -> 2: second viewer gets cached state promptly, no extra read or watch.
          const v2 = yield* openViewer(source);
          expect((yield* Queue.take(v2.events)).state).toBe("ok");
          expect(reads).toBe(1);
          expect(watches).toBe(1);

          // 2 -> 1 -> 0: watcher lingers for 5 s, remount at 4 s reuses it.
          yield* Fiber.interrupt(v1.fiber);
          yield* Fiber.interrupt(v2.fiber);
          yield* TestClock.adjust("4 seconds");
          expect(closes).toBe(0);
          const v3 = yield* openViewer(source);
          expect((yield* Queue.take(v3.events)).state).toBe("ok");
          expect(watches).toBe(1);
          expect(closes).toBe(0);

          // Interrupt last viewer and pass 5 s: watcher closes and no more reads happen.
          yield* Fiber.interrupt(v3.fiber);
          yield* TestClock.adjust("5 seconds");
          expect(closes).toBe(1);
          const readsAtStop = reads;
          yield* TestClock.adjust("60 seconds");
          expect(reads).toBe(readsAtStop);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("does not block subscribe while initial file read is pending", () =>
    Effect.gen(function* () {
      const gate = Promise.withResolvers<void>();
      const testLayer = envLayer("/synthetic/dir/snapshot.json").pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(CiSnapshot.CiSnapshotReader, async () => {
              await gate.promise;
              return { kind: "missing" };
            }),
            Layer.succeed(DirectoryWatchBackend, {
              watch: () => ({ on: () => {}, close: () => {} }),
              statIdentity: () => "1:1",
              realPath: (p) => Effect.succeed(p),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const source = yield* CiSnapshot.CiSnapshotSource;
        const viewer = yield* openViewer(source);
        expect(yield* Queue.size(viewer.events)).toBe(0);
        gate.resolve();
        expect((yield* Queue.take(viewer.events)).state).toBe("missing");
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "F-1: waits for an in-progress read (loop and change trigger) to close before stopping or starting another",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f1-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        let openFds = 0;
        let maxOpenFds = 0;
        let totalOpens = 0;
        let totalCloses = 0;
        let watchCloses = 0;
        let activeGate: PromiseWithResolvers<void> | null = null;
        let gateEntered: PromiseWithResolvers<void> | null = null;
        let watchListener: ((event: string, filename: string | null) => void) | null = null;

        const gatedOpen = (async (
          p: NodeFS.PathLike,
          flags?: number | string,
          mode?: NodeFS.Mode,
        ) => {
          const real = await NodeFSP.open(p, flags, mode);
          openFds += 1;
          totalOpens += 1;
          maxOpenFds = Math.max(maxOpenFds, openFds);
          const gate = activeGate;
          const entered = gateEntered;
          activeGate = null;
          gateEntered = null;
          let closed = false;
          return {
            stat: () => real.stat(),
            read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
              if (gate) {
                entered?.resolve();
                await gate.promise;
              }
              return real.read(buf, offset, length, position);
            },
            close: async () => {
              if (!closed) {
                closed = true;
                openFds -= 1;
                totalCloses += 1;
              }
              return real.close();
            },
          } as unknown as NodeFSP.FileHandle;
        }) as typeof NodeFSP.open;

        const testLayer = envLayer(file).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CiSnapshot.CiSnapshotReader, (p) =>
                CiSnapshot.readBoundedSnapshotFile(p, undefined, gatedOpen),
              ),
              Layer.succeed(DirectoryWatchBackend, {
                watch: (_, cb) => {
                  watchListener = cb;
                  return {
                    on: () => {},
                    close: () => {
                      watchCloses += 1;
                      watchListener = null;
                    },
                  };
                },
                statIdentity: () => "1:1",
                realPath: (p) => Effect.succeed(p),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;

          // Case 1: initial/loop refresh gated while viewer leaves, idle passes, and viewer returns.
          const gate1 = Promise.withResolvers<void>();
          const entered1 = Promise.withResolvers<void>();
          activeGate = gate1;
          gateEntered = entered1;
          const v1 = yield* openViewer(source);
          yield* Effect.promise(() => entered1.promise);
          expect(openFds).toBe(1);

          // Leaving viewer must not block on the in-progress read; idle stop closes the watcher at once.
          yield* Fiber.interrupt(v1.fiber);
          yield* TestClock.adjust("6 seconds");
          expect(watchCloses).toBe(1);

          // Returning viewer must not open a second read beside the first.
          const v2 = yield* openViewer(source);
          yield* TestClock.adjust("100 millis");
          expect(openFds).toBe(1);
          expect(maxOpenFds).toBe(1);
          expect(totalOpens).toBe(1);
          expect(yield* Queue.size(v2.events)).toBe(0);

          gate1.resolve();
          const state2 = yield* Queue.take(v2.events);
          expect(state2.state).toBe("ok");
          expect(watchCloses).toBe(1);
          expect(openFds).toBe(0);
          expect(maxOpenFds).toBe(1);
          expect(totalCloses).toBe(totalOpens);

          // Case 2: change-trigger refresh gated while viewer leaves, idle passes, and viewer returns.
          const gate2 = Promise.withResolvers<void>();
          const entered2 = Promise.withResolvers<void>();
          activeGate = gate2;
          gateEntered = entered2;
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1006 })));
          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          yield* Effect.promise(() => entered2.promise);
          expect(openFds).toBe(1);

          const opensBeforeLeave = totalOpens;
          yield* Fiber.interrupt(v2.fiber);
          yield* TestClock.adjust("6 seconds");
          expect(watchCloses).toBe(2);

          const v3 = yield* openViewer(source);
          yield* TestClock.adjust("100 millis");
          expect(openFds).toBe(1);
          expect(maxOpenFds).toBe(1);
          expect(totalOpens).toBe(opensBeforeLeave);

          gate2.resolve();
          const state3 = yield* Queue.take(v3.events);
          expect(state3).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_006_000 } });
          expect(watchCloses).toBe(2);
          expect(openFds).toBe(0);
          expect(maxOpenFds).toBe(1);
          expect(totalCloses).toBe(totalOpens);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-2: keeps lastGood across idle stop for missing, read_error, parse_error, and unsupported_version",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f2-" });
        const file = NodePath.join(dir, "snapshot.json");
        const { layer, readsDone } = yield* deterministicEnvLayer(file);
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const v1 = yield* openViewer(source);
          yield* Queue.take(readsDone);
          const first = yield* Queue.take(v1.events);
          expect(first.state).toBe("ok");
          const goodSnap = first.snapshot;
          yield* Fiber.interrupt(v1.fiber);
          yield* TestClock.adjust("6 seconds");

          const cases: ReadonlyArray<{
            readonly expected: MonitorsCiState["state"];
            readonly setup: () => Promise<void>;
            readonly extra?: Partial<MonitorsCiState>;
          }> = [
            { expected: "missing", setup: () => NodeFSP.rm(file, { force: true }) },
            {
              expected: "read_error",
              setup: async () => {
                await NodeFSP.rm(file, { force: true });
                await NodeFSP.symlink(NodePath.join(dir, "other.json"), file);
              },
            },
            {
              expected: "parse_error",
              setup: async () => {
                await NodeFSP.rm(file, { force: true });
                await writeAtomic(file, "{corrupt");
              },
            },
            {
              expected: "unsupported_version",
              setup: () => writeAtomic(file, JSON.stringify({ version: 4, updated_at: 1000 })),
              extra: { receivedVersion: 4, expectedVersion: 3 },
            },
          ];

          for (const testCase of cases) {
            yield* Effect.promise(testCase.setup);
            const viewer = yield* openViewer(source);
            yield* Queue.take(readsDone);
            const state = yield* Queue.take(viewer.events);
            expect(state).toMatchObject({
              state: testCase.expected,
              snapshot: goodSnap,
              lastGoodAtMs: 1_000_000,
              ...testCase.extra,
            });
            yield* encodeFeed({ type: "ci", ci: state });
            yield* Fiber.interrupt(viewer.fiber);
            yield* TestClock.adjust("6 seconds");
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-3: rejects non-finite or unsafe numbers after conversion and every emitted event encodes with MonitorsFeedEvent",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f3-" });
        const file = NodePath.join(dir, "snapshot.json");
        const { layer, readsDone } = yield* deterministicEnvLayer(file);
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const viewer = yield* openViewer(source);
          yield* Queue.take(readsDone);
          const ok = yield* Queue.take(viewer.events);
          expect(ok.state).toBe("ok");
          const goodSnap = ok.snapshot;
          yield* encodeFeed({ type: "ci", ci: ok });

          // updated_at = 1e308 overflows to Infinity on * 1000 -> parse_error with last good kept.
          yield* Effect.promise(() => writeAtomic(file, '{"version":3,"updated_at":1e308}'));
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(readsDone);
          const overflowTs = yield* Queue.take(viewer.events);
          expect(overflowTs).toMatchObject({
            state: "parse_error",
            snapshot: goodSnap,
            lastGoodAtMs: 1_000_000,
          });
          yield* encodeFeed({ type: "ci", ci: overflowTs });

          // The maximum JavaScript Date is valid. One second beyond it yields parse_error.
          const maxDateSec = 8.64e12;
          yield* Effect.promise(() =>
            writeAtomic(file, JSON.stringify({ version: 3, updated_at: maxDateSec })),
          );
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(readsDone);
          const boundaryOk = yield* Queue.take(viewer.events);
          expect(boundaryOk).toMatchObject({
            state: "stale",
            staleCause: "future",
            snapshot: { updatedAtMs: maxDateSec * 1000 },
          });
          yield* encodeFeed({ type: "ci", ci: boundaryOk });

          yield* Effect.promise(() =>
            writeAtomic(file, JSON.stringify({ version: 3, updated_at: maxDateSec + 1 })),
          );
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(readsDone);
          const boundaryOver = yield* Queue.take(viewer.events);
          expect(boundaryOver).toMatchObject({
            state: "parse_error",
            snapshot: boundaryOk.snapshot,
          });
          yield* encodeFeed({ type: "ci", ci: boundaryOver });

          // These invalid inputs keep the existing parse_error state, so no event is emitted.
          for (const raw of [
            JSON.stringify({ version: 3, updated_at: Math.floor(Number.MAX_SAFE_INTEGER / 1000) }),
            '{"version":1e308,"updated_at":1000}',
            '{"version":1e309,"updated_at":1000}',
          ]) {
            yield* Effect.promise(() => writeAtomic(file, raw));
            yield* TestClock.adjust("30 seconds");
            yield* Queue.take(readsDone);
            expect(yield* Queue.size(viewer.events)).toBe(0);
          }

          // api_requests sum exceeding MAX_SAFE_INTEGER becomes null and encodes cleanly.
          yield* Effect.promise(() =>
            writeAtomic(
              file,
              JSON.stringify({
                version: 3,
                updated_at: 1120,
                api_requests: { a: Number.MAX_SAFE_INTEGER, b: 1 },
              }),
            ),
          );
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(readsDone);
          const apiOverflow = yield* Queue.take(viewer.events);
          expect(apiOverflow).toMatchObject({
            state: "ok",
            snapshot: { apiRequestsTotal: null },
          });
          yield* encodeFeed({ type: "ci", ci: apiOverflow });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-5.1: service shutdown completes while a read is gated, closes watcher at once, and closes fd when gate opens",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f5-shutdown-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        const gate = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()));
        const entered = Promise.withResolvers<void>();
        const fdClosed = Promise.withResolvers<void>();
        let openFds = 0;
        let watchCloses = 0;

        const gatedOpen = (async (
          p: NodeFS.PathLike,
          flags?: number | string,
          mode?: NodeFS.Mode,
        ) => {
          const real = await NodeFSP.open(p, flags, mode);
          openFds += 1;
          let closed = false;
          return {
            stat: () => real.stat(),
            read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
              entered.resolve();
              await gate.promise;
              return real.read(buf, offset, length, position);
            },
            close: async () => {
              if (!closed) {
                closed = true;
                openFds -= 1;
                fdClosed.resolve();
              }
              return real.close();
            },
          } as unknown as NodeFSP.FileHandle;
        }) as typeof NodeFSP.open;

        const testLayer = envLayer(file).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CiSnapshot.CiSnapshotReader, (p) =>
                CiSnapshot.readBoundedSnapshotFile(p, undefined, gatedOpen),
              ),
              Layer.succeed(DirectoryWatchBackend, {
                watch: () => ({
                  on: () => {},
                  close: () => {
                    watchCloses += 1;
                  },
                }),
                statIdentity: () => "1:1",
                realPath: (p) => Effect.succeed(p),
              }),
            ),
          ),
        );

        const scope = yield* Scope.make();
        const services = yield* Layer.buildWithScope(testLayer, scope);
        const source = Context.get(services, CiSnapshot.CiSnapshotSource);
        const viewer = yield* openViewer(source);
        yield* Effect.promise(() => entered.promise);
        expect(openFds).toBe(1);

        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const pollExit = closeFiber.pollUnsafe();
        if (pollExit === undefined) {
          gate.resolve();
          yield* Fiber.await(closeFiber);
        }
        expect(pollExit).toBeDefined();
        expect(watchCloses).toBe(1);
        expect(openFds).toBe(1);

        gate.resolve();
        yield* Effect.promise(() => fdClosed.promise);
        expect(openFds).toBe(0);
        yield* Fiber.interrupt(viewer.fiber);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-5.2: returning viewer reads a healthy replacement after 10 s while the first read stays stuck",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f5-replace-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        const gate1 = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => gate1.resolve()));
        const entered1 = Promise.withResolvers<void>();
        const fd1Closed = Promise.withResolvers<void>();
        const fd2Closed = Promise.withResolvers<void>();
        let openFds = 0;
        let opens = 0;

        const gatedOpen = (async (
          p: NodeFS.PathLike,
          flags?: number | string,
          mode?: NodeFS.Mode,
        ) => {
          const myOpen = ++opens;
          const real = await NodeFSP.open(p, flags, mode);
          openFds += 1;
          let closed = false;
          return {
            stat: () => real.stat(),
            read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
              if (myOpen === 1) {
                entered1.resolve();
                await gate1.promise;
              }
              return real.read(buf, offset, length, position);
            },
            close: async () => {
              if (!closed) {
                closed = true;
                openFds -= 1;
                if (myOpen === 1) fd1Closed.resolve();
                if (myOpen === 2) fd2Closed.resolve();
              }
              return real.close();
            },
          } as unknown as NodeFSP.FileHandle;
        }) as typeof NodeFSP.open;

        const testLayer = envLayer(file).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CiSnapshot.CiSnapshotReader, (p) =>
                CiSnapshot.readBoundedSnapshotFile(p, undefined, gatedOpen),
              ),
              Layer.succeed(DirectoryWatchBackend, {
                watch: () => ({ on: () => {}, close: () => {} }),
                statIdentity: () => "1:1",
                realPath: (p) => Effect.succeed(p),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const v1 = yield* openViewer(source);
          yield* Effect.promise(() => entered1.promise);
          yield* Fiber.interrupt(v1.fiber);
          yield* TestClock.adjust("6 seconds");

          // Write a healthy replacement while read #1 is still stuck on the old inode.
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1020 })));
          const v2 = yield* openViewer(source);
          yield* TestClock.adjust("100 millis");
          yield* TestClock.adjust("100 millis");
          yield* TestClock.adjust("4 seconds");
          yield* TestClock.adjust("100 millis");

          // On ff2a699a, read #2 never starts while gate1 is held.
          if (opens < 2) {
            gate1.resolve();
          }
          expect(opens).toBe(2);
          yield* Effect.promise(() => fd2Closed.promise);
          const state2 = yield* Queue.take(v2.events);
          expect(state2).toMatchObject({
            state: "ok",
            snapshot: { updatedAtMs: 1_020_000 },
          });
          yield* encodeFeed({ type: "ci", ci: state2 });

          // Releasing the stuck first read closes its fd and publishes nothing stale.
          gate1.resolve();
          yield* Effect.promise(() => fd1Closed.promise);
          expect(openFds).toBe(0);
          expect(yield* Queue.size(v2.events)).toBe(0);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-5.3: caps stuck reads at 2 outstanding and ignores late abandoned read results",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f5-cap-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        const gate1 = Promise.withResolvers<void>();
        const gate2 = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            gate1.resolve();
            gate2.resolve();
          }),
        );
        const settled1 = Promise.withResolvers<void>();
        const settled2 = Promise.withResolvers<void>();
        const read4Done = Promise.withResolvers<void>();
        let watchListener: ((event: string, filename: string | null) => void) | null = null;
        let readCalls = 0;

        const testLayer = envLayer(file).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CiSnapshot.CiSnapshotReader, async (p) => {
                const n = ++readCalls;
                if (n === 2) {
                  await gate1.promise;
                  settled1.resolve();
                  return {
                    kind: "ok",
                    bytes: Buffer.from(validPayload({ updated_at: 1005 }), "utf8"),
                  };
                }
                if (n === 3) {
                  await gate2.promise;
                  settled2.resolve();
                  return {
                    kind: "ok",
                    bytes: Buffer.from(validPayload({ updated_at: 1006 }), "utf8"),
                  };
                }
                const res = await CiSnapshot.readBoundedSnapshotFile(p);
                if (n === 4) read4Done.resolve();
                return res;
              }),
              Layer.succeed(DirectoryWatchBackend, {
                watch: (_, cb) => {
                  watchListener = cb;
                  return {
                    on: () => {},
                    close: () => {
                      watchListener = null;
                    },
                  };
                },
                statIdentity: () => "1:1",
                realPath: (p) => Effect.succeed(p),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const viewer = yield* openViewer(source);
          const initial = yield* Queue.take(viewer.events);
          expect(initial).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_000_000 } });
          const goodSnap = initial.snapshot;

          // Stuck read #1 times out at 10 s -> read_error keeping lastGood.
          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          expect(readCalls).toBe(2);
          yield* TestClock.adjust("10 seconds");
          const err1 = yield* Queue.take(viewer.events);
          expect(err1).toMatchObject({
            state: "read_error",
            snapshot: goodSnap,
            lastGoodAtMs: 1_000_000,
          });
          yield* encodeFeed({ type: "ci", ci: err1 });

          // Stuck read #2 starts (2 outstanding) and times out at 10 s.
          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          expect(readCalls).toBe(3);
          yield* TestClock.adjust("10 seconds");

          // Write a healthy replacement and notify while saturated (no later notification will follow).
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1050 })));
          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          // Still capped at 2 outstanding stuck reads.
          expect(readCalls).toBe(3);

          // Settling abandoned read #1 ignores its 1005 result, frees a slot, and runs the pending refresh before fallback.
          gate1.resolve();
          yield* Effect.promise(() => settled1.promise);
          yield* TestClock.adjust("500 millis");
          expect(readCalls).toBe(4);
          yield* Effect.promise(() => read4Done.promise);
          const recovered = yield* Queue.take(viewer.events);
          expect(recovered).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_050_000 } });
          yield* encodeFeed({ type: "ci", ci: recovered });

          // Settling abandoned read #2 ignores its 1006 result and starts no extra read.
          gate2.resolve();
          yield* Effect.promise(() => settled2.promise);
          yield* TestClock.adjust("100 millis");
          expect(readCalls).toBe(4);
          expect(yield* Queue.size(viewer.events)).toBe(0);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-6.1: pending refresh does not fire, publish, or reopen a watch after the viewer leaves and slots free",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f6-leave-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        const gate1 = Promise.withResolvers<void>();
        const gate2 = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            gate1.resolve();
            gate2.resolve();
          }),
        );
        const settled1 = Promise.withResolvers<void>();
        const settled2 = Promise.withResolvers<void>();
        let watchListener: ((event: string, filename: string | null) => void) | null = null;
        let watchOpens = 0;
        let watchCloses = 0;
        let readCalls = 0;

        const testLayer = envLayer(file).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CiSnapshot.CiSnapshotReader, async (p) => {
                const n = ++readCalls;
                if (n === 2) {
                  await gate1.promise;
                  settled1.resolve();
                  return {
                    kind: "ok",
                    bytes: Buffer.from(validPayload({ updated_at: 1005 }), "utf8"),
                  };
                }
                if (n === 3) {
                  await gate2.promise;
                  settled2.resolve();
                  return {
                    kind: "ok",
                    bytes: Buffer.from(validPayload({ updated_at: 1006 }), "utf8"),
                  };
                }
                return CiSnapshot.readBoundedSnapshotFile(p);
              }),
              Layer.succeed(DirectoryWatchBackend, {
                watch: (_, cb) => {
                  watchOpens += 1;
                  watchListener = cb;
                  return {
                    on: () => {},
                    close: () => {
                      watchCloses += 1;
                      watchListener = null;
                    },
                  };
                },
                statIdentity: () => "1:1",
                realPath: (p) => Effect.succeed(p),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const v1 = yield* openViewer(source);
          expect((yield* Queue.take(v1.events)).state).toBe("ok");

          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          yield* TestClock.adjust("10 seconds");
          expect((yield* Queue.take(v1.events)).state).toBe("read_error");

          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          yield* TestClock.adjust("10 seconds");

          // Record a pending refresh while saturated, then let the viewer leave and idle-stop.
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1060 })));
          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          expect(readCalls).toBe(3);

          yield* Fiber.interrupt(v1.fiber);
          yield* TestClock.adjust("6 seconds");
          expect(watchOpens).toBe(1);
          expect(watchCloses).toBe(1);

          // Freeing both slots after idle-stop must start NO read, publish NO event, and keep watch closed.
          gate1.resolve();
          gate2.resolve();
          yield* Effect.promise(() => Promise.all([settled1.promise, settled2.promise]));
          yield* TestClock.adjust("500 millis");
          yield* TestClock.adjust("30 seconds");
          expect(readCalls).toBe(3);
          expect(watchOpens).toBe(1);
          expect(watchCloses).toBe(1);
          expect(yield* Queue.size(v1.events)).toBe(0);

          // A later viewer starts its own single initial read and receives the replacement cleanly.
          const v2 = yield* openViewer(source);
          const fresh = yield* Queue.take(v2.events);
          expect(fresh).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_060_000 } });
          expect(readCalls).toBe(4);
          expect(watchOpens).toBe(2);
          yield* encodeFeed({ type: "ci", ci: fresh });
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-6.2: when both stuck slots free at the same moment, exactly one pending refresh read runs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f6-both-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        const gate1 = Promise.withResolvers<void>();
        const gate2 = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            gate1.resolve();
            gate2.resolve();
          }),
        );
        const settled1 = Promise.withResolvers<void>();
        const settled2 = Promise.withResolvers<void>();
        const read4Done = Promise.withResolvers<void>();
        let watchListener: ((event: string, filename: string | null) => void) | null = null;
        let readCalls = 0;
        let liveReads = 0;
        let peakLiveReads = 0;

        const testLayer = envLayer(file).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CiSnapshot.CiSnapshotReader, async (p) => {
                const n = ++readCalls;
                peakLiveReads = Math.max(peakLiveReads, ++liveReads);
                try {
                  if (n === 2) {
                    await gate1.promise;
                    return {
                      kind: "ok",
                      bytes: Buffer.from(validPayload({ updated_at: 1005 }), "utf8"),
                    };
                  }
                  if (n === 3) {
                    await gate2.promise;
                    return {
                      kind: "ok",
                      bytes: Buffer.from(validPayload({ updated_at: 1006 }), "utf8"),
                    };
                  }
                  const res = await CiSnapshot.readBoundedSnapshotFile(p);
                  if (n === 4) read4Done.resolve();
                  return res;
                } finally {
                  liveReads -= 1;
                  if (n === 2) settled1.resolve();
                  if (n === 3) settled2.resolve();
                }
              }),
              Layer.succeed(DirectoryWatchBackend, {
                watch: (_, cb) => {
                  watchListener = cb;
                  return {
                    on: () => {},
                    close: () => {
                      watchListener = null;
                    },
                  };
                },
                statIdentity: () => "1:1",
                realPath: (p) => Effect.succeed(p),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const viewer = yield* openViewer(source);
          expect((yield* Queue.take(viewer.events)).state).toBe("ok");

          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          yield* TestClock.adjust("10 seconds");
          expect((yield* Queue.take(viewer.events)).state).toBe("read_error");

          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          yield* TestClock.adjust("10 seconds");

          // Replacement arrives at cap; no further notification will be sent.
          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1080 })));
          watchListener?.("rename", "snapshot.json");
          yield* TestClock.adjust("200 millis");
          expect(readCalls).toBe(3);

          // Free both slots at the exact same moment.
          gate2.resolve();
          gate1.resolve();
          yield* Effect.promise(() => Promise.all([settled1.promise, settled2.promise]));
          yield* TestClock.adjust("500 millis");
          expect(readCalls).toBe(4);
          yield* Effect.promise(() => read4Done.promise);

          const recovered = yield* Queue.take(viewer.events);
          expect(recovered).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_080_000 } });
          yield* encodeFeed({ type: "ci", ci: recovered });

          // Advance well short of the 30 s fallback: still exactly one refresh read, peak <= 2.
          yield* TestClock.adjust("5 seconds");
          expect(readCalls).toBe(4);
          expect(peakLiveReads).toBeLessThanOrEqual(2);
          expect(liveReads).toBe(0);
          expect(yield* Queue.size(viewer.events)).toBe(0);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "F-5.4: delivers an atomic rename update from a real native file-watch notification before the 30 s fallback",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-f5-native-" });
        const file = NodePath.join(dir, "snapshot.json");
        yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1000 })));

        const nativeNotified = Promise.withResolvers<void>();
        const observedNativeWatch = Layer.succeed(DirectoryWatchBackend, {
          watch: (directory, listener) =>
            NodeFS.watch(directory, (event, filename) => {
              listener(event, filename);
              if (filename === null || filename === "snapshot.json") nativeNotified.resolve();
            }),
          statIdentity: (p) => {
            try {
              const info = NodeFS.statSync(p, { bigint: true });
              return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
            } catch {
              return null;
            }
          },
          realPath: (p) => Effect.succeed(p),
        });

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const viewer = yield* openViewer(source);
          const first = yield* Queue.take(viewer.events);
          expect(first).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_000_000 } });

          yield* Effect.promise(() => writeAtomic(file, validPayload({ updated_at: 1005 })));
          yield* Effect.promise(() => nativeNotified.promise);
          // Only advance the 200 ms debounce — never the 30 s fallback.
          yield* TestClock.adjust("200 millis");
          const updated = yield* Queue.take(viewer.events);
          expect(updated).toMatchObject({ state: "ok", snapshot: { updatedAtMs: 1_005_000 } });
        }).pipe(Effect.provide(envLayer(file).pipe(Layer.provide(observedNativeWatch))));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "D-2: preserves stale hold status across failure states and ages retained holds while reads keep failing",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ci-d2-holds-" });
        const file = NodePath.join(dir, "snapshot.json");
        const { layer, readsDone } = yield* deterministicEnvLayer(file);
        yield* Effect.promise(() =>
          writeAtomic(
            file,
            validPayload({
              updated_at: 1000,
              pools: {
                bair: [
                  {
                    host: "host-stale",
                    slot_holds: {
                      version: 1,
                      updated_at: 819,
                      scope: "host",
                      holds: [{ code: "cooldown" }],
                    },
                  },
                  {
                    host: "host-aging",
                    slot_holds: {
                      version: 1,
                      updated_at: 980,
                      scope: "host",
                      holds: [{ code: "rate_limit" }],
                    },
                  },
                ],
              },
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const source = yield* CiSnapshot.CiSnapshotSource;
          const viewer = yield* openViewer(source);
          yield* Queue.take(readsDone);
          const first = yield* Queue.take(viewer.events);
          expect(first.state).toBe("ok");
          expect(first.snapshot?.pools?.bair?.items.map((h) => h.slotHolds.status)).toEqual([
            "stale",
            "reported",
          ]);
          yield* encodeFeed({ type: "ci", ci: first });

          // Missing file must NOT revive host-stale from stale back to reported.
          yield* Effect.promise(() => NodeFSP.rm(file, { force: true }));
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(readsDone);
          const onMissing = yield* Queue.take(viewer.events);
          expect(onMissing.state).toBe("missing");
          expect(onMissing.snapshot?.pools?.bair?.items.map((h) => h.slotHolds.status)).toEqual([
            "stale",
            "reported",
          ]);
          yield* encodeFeed({ type: "ci", ci: onMissing });

          // While reads keep failing (parse_error), host-aging ages from reported to stale past 980 + 180 = 1160 s.
          yield* Effect.promise(() => writeAtomic(file, "{corrupt"));
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(readsDone);
          const onParseErr = yield* Queue.take(viewer.events);
          expect(onParseErr.state).toBe("parse_error");
          expect(onParseErr.snapshot?.pools?.bair?.items.map((h) => h.slotHolds.status)).toEqual([
            "stale",
            "reported",
          ]);
          yield* encodeFeed({ type: "ci", ci: onParseErr });

          // Advance from 1060 s past 1160 s while the file stays corrupt (step per 30 s check + exact stale wake).
          for (let i = 0; i < 3; i += 1) {
            yield* TestClock.adjust("30 seconds");
            yield* Queue.take(readsDone);
          }
          expect(yield* Queue.size(viewer.events)).toBe(0);
          yield* TestClock.adjust("11 seconds");
          yield* Queue.take(readsDone);
          const aged = yield* Queue.take(viewer.events);
          expect(aged.state).toBe("parse_error");
          expect(aged.snapshot?.pools?.bair?.items.map((h) => h.slotHolds.status)).toEqual([
            "stale",
            "stale",
          ]);
          yield* encodeFeed({ type: "ci", ci: aged });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
