import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import { parseRateTable, priceUsageWithCacheSavings } from "../../usage/usagePricing.ts";

import {
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const countResolutions = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  let count = 0;
  const tracer = Tracer.make({
    span: (options) => {
      if (options.name === "readAntigravityUsage.resolveCandidates") count += 1;
      return new Tracer.NativeSpan(options);
    },
  });
  return effect.pipe(
    Effect.withTracer(tracer),
    Effect.map((result) => ({ result, resolutions: count })),
  );
};

const records = (result: Pick<Effect.Success<ReturnType<typeof readAntigravityUsage>>, "files">) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            4,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-4-neon-h"),
                ...protoBytes(4, [...protoNumber(2, 20), ...protoText(11, "response-h")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
          ["gemini-4-neon-h", "gemini-4-neon"],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
        "gemini-4-neon": { input_cost_per_token: 2e-6, output_cost_per_token: 12e-6 },
      });
      const priced = records(result).map((record) => priceUsageWithCacheSavings(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(5).fill("modelPriced"),
      );
      for (const [index, expected] of [7.5e-6, 8.25e-6, 6e-6, 75e-6, 40e-6].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prices Antigravity Gemini -b variants and their unnamed model id at the base rate",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        yield* seedDatabase(path.join(dir, "neon-b.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            for (const [idx, name] of ["gemini-4-neon", "gemini-4-neon-b"].entries()) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                new Uint8Array(
                  protoBytes(1, [
                    ...protoText(19, name),
                    ...protoNumber(3, 1532),
                    ...protoBytes(4, [...protoNumber(2, 10), ...protoText(11, `named-${idx}`)]),
                  ]),
                ),
              ]);
            }
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              5,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, 1532),
                  ...protoNumber(2, 10),
                  ...protoText(11, "unnamed"),
                ]),
              ),
            ]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        assert.deepStrictEqual(
          records(result).map((record) => record.rateModel ?? record.model),
          ["gemini-4-neon", "gemini-4-neon", "gemini-4-neon"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        // Integer 1 must stay rejected as non-blob rather than colliding with the oversized sentinel.
        yield* seedDatabase(path.join(dir, "non-blob.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, 1]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [
          path.join(dir, "broken.db"),
          path.join(dir, "non-blob.db"),
        ]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists and reloads the Antigravity usage cache and serves fromMemory reads without disk I/O",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp1 = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const stamp2 = [...protoNumber(1, 1780500000), ...protoNumber(2, 0)];
        const usage1 = [...protoNumber(1, 1026), ...protoNumber(2, 50), ...protoText(11, "r-1")];
        const usage2 = [...protoNumber(1, 1026), ...protoNumber(2, 80), ...protoText(11, "r-2")];
        yield* seedDatabase(path.join(dir, "cached-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, usage1),
                  ...protoText(19, "Claude Opus 4.6"),
                  ...protoBytes(9, protoBytes(4, stamp1)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usage2), ...protoBytes(8, stamp2)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "empty-session.db"), (db) => createTables(db));

        // Equal-quality cross-file dedupe across nested dir `a/nested.db` vs sibling `a-db.db`:
        // disk walk visits `a/nested.db` before `a-db.db`, and cache reload must assign the same owner.
        const nestedDir = path.join(dir, "a");
        yield* fs.makeDirectory(nestedDir);
        const sharedUsageNested = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        const sharedUsageSibling = [
          ...protoNumber(1, 246),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        yield* seedDatabase(path.join(nestedDir, "nested.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageNested), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "a-db.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageSibling), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );

        const firstCache = makeAntigravityUsageCache();
        const first = yield* readAntigravityUsage(dir, 0, firstCache);
        assert.isTrue(firstCache.dirty);
        assert.strictEqual(records(first).length, 3);
        const diskShared = records(first).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(diskShared?.sessionId, "nested");
        assert.strictEqual(diskShared?.model, "claude-opus-4-6");

        const reloadCache = (source: ReturnType<typeof makeAntigravityUsageCache>) => {
          const next = makeAntigravityUsageCache();
          for (const [canonical, entry] of decodeAntigravityUsageCache(
            JSON.parse(encodeAntigravityUsageCache(source)),
          )) {
            next.databases.set(canonical, entry);
          }
          return next;
        };

        const encodedPayload = JSON.parse(encodeAntigravityUsageCache(firstCache)) as {
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        const reloadedCache = reloadCache(firstCache);

        const { result: fromMemoryFull, resolutions: provisionalFirst } = yield* countResolutions(
          readAntigravityUsageFromCache([dir], 0, reloadedCache),
        );
        assert.strictEqual(provisionalFirst, 1);
        assert.strictEqual(reloadedCache.resolved, undefined);
        assert.strictEqual(reloadedCache.lastScannedAtMs, 0);
        const cachedShared = records(fromMemoryFull).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(cachedShared?.sessionId, diskShared?.sessionId);
        assert.strictEqual(cachedShared?.model, diskShared?.model);
        assert.deepStrictEqual(
          records(fromMemoryFull).map((record) => [
            record.dedupeKey,
            record.totals.uncachedInputTokens,
          ]),
          [
            ["antigravity:11:r-shared", 30],
            ["antigravity:11:r-2", 80],
            ["antigravity:11:r-1", 50],
          ],
        );

        // Negative token counts in persisted cache entries are rejected rather than reused.
        const corruptedKey = path.join(dir, "cached-session.db");
        const corruptedRow = [...(encodedPayload.databases[corruptedKey]?.c?.[0] ?? [])];
        corruptedRow[3] = -50;
        const corruptedDecoded = decodeAntigravityUsageCache({
          ...encodedPayload,
          databases: {
            ...encodedPayload.databases,
            [corruptedKey]: { ...encodedPayload.databases[corruptedKey], c: [corruptedRow] },
          },
        });
        assert.isFalse(corruptedDecoded.has(corruptedKey));

        // Version 2 caches hold model-id maps learned before gemini-*-b priced at its base model.
        const staleModels = {
          ...encodedPayload.databases[corruptedKey],
          m: [[1532, null]],
        };
        assert.strictEqual(
          decodeAntigravityUsageCache({
            ...encodedPayload,
            version: 2,
            databases: { ...encodedPayload.databases, [corruptedKey]: staleModels },
          }).size,
          0,
        );

        const { result: fromMemoryWindowed, resolutions: provisionalSecond } =
          yield* countResolutions(
            readAntigravityUsageFromCache([dir], 1780400000000, reloadedCache),
          );
        assert.strictEqual(provisionalSecond, 0);
        assert.deepStrictEqual(
          records(fromMemoryWindowed).map((record) => record.dedupeKey),
          ["antigravity:11:r-2"],
        );

        // Provisional reads never publish a snapshot; the unchanged exact follow-up reuses their resolution.
        assert.strictEqual(reloadedCache.resolved, undefined);
        const { result: second, resolutions: exactFollowup } = yield* countResolutions(
          readAntigravityUsage(dir, 0, reloadedCache),
        );
        assert.strictEqual(exactFollowup, 0);
        assert.strictEqual(reloadedCache.provisional, undefined);
        assert.isFalse(reloadedCache.dirty);
        assert.deepStrictEqual(second.files, first.files);

        // Symlinked root alias reuses provisional records while reporting the alias root and paths.
        const aliasParent = yield* tempDir;
        const aliasDir = path.join(aliasParent, "alias-root");
        yield* fs.symlink(dir, aliasDir);
        const aliasCache = reloadCache(firstCache);
        yield* readAntigravityUsageFromCache([dir], 0, aliasCache);
        const { result: aliasExact, resolutions: aliasResolutions } = yield* countResolutions(
          readAntigravityUsage(aliasDir, 0, aliasCache),
        );
        assert.strictEqual(aliasResolutions, 0);
        assert.strictEqual(aliasCache.provisional, undefined);
        assert.deepStrictEqual(aliasExact.files, (yield* readAntigravityUsage(aliasDir, 0)).files);

        // Creating or removing an empty configured root updates cache.resolved.existingDirs on hit.
        const emptyRoot = path.join(dir, "extra-root");
        const missingExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...missingExtra.existingDirs], [dir]);
        yield* fs.makeDirectory(emptyRoot);
        const withExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...withExtra.existingDirs], [dir, emptyRoot]);
        assert.deepStrictEqual([...(reloadedCache.resolved?.existingDirs ?? [])], [dir, emptyRoot]);
        const cachedWithExtra = yield* readAntigravityUsageFromCache(
          [dir, emptyRoot],
          0,
          reloadedCache,
        );
        assert.deepStrictEqual([...cachedWithExtra.existingDirs], [dir, emptyRoot]);

        // Corrupting a previously cached database evicts its stale entry from cache.databases.
        yield* fs.writeFileString(path.join(dir, "cached-session.db"), "corrupted");
        const afterCorrupt = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.include(afterCorrupt.errors, path.join(dir, "cached-session.db"));
        assert.isFalse(reloadedCache.databases.has(path.join(dir, "cached-session.db")));

        // A database removed past retention between the provisional and exact reads forces a fresh resolution.
        const removedCache = reloadCache(reloadedCache);
        yield* readAntigravityUsageFromCache([dir, emptyRoot], 0, removedCache);
        yield* fs.remove(path.join(nestedDir, "nested.db"));
        const afterRemoval = yield* countResolutions(
          readAntigravityUsage(
            [dir, emptyRoot],
            1780400000000,
            removedCache,
            Number.MAX_SAFE_INTEGER,
          ),
        );
        assert.strictEqual(afterRemoval.resolutions, 1);
        assert.deepStrictEqual(
          afterRemoval.result.files,
          (yield* readAntigravityUsage([dir, emptyRoot], 1780400000000)).files,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "streams metadata in bounded turns with oversized blobs, nulls, reversed idx and mid-scan interruption",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const padding = protoBytes(2, Array(200 * 1024).fill(7));
        const usage = (key: string, tokens: number) =>
          protoBytes(4, [...protoNumber(2, tokens), ...protoText(11, key)]);
        const generation = (idx: number, key: string, large: boolean) =>
          new Uint8Array([...protoBytes(1, usage(key, 1000 + idx)), ...(large ? padding : [])]);
        const step = (idx: number, large: boolean) =>
          new Uint8Array([
            ...protoBytes(9, [...protoNumber(2, 10 + idx), ...protoText(11, `s-${idx}`)]),
            ...(large ? padding : []),
          ]);
        yield* seedDatabase(path.join(dir, "large.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("PRAGMA journal_mode=WAL");
            yield* createTables(db);
            // Reverse insertion order with two consecutive oversized blobs.
            for (const [position, idx] of Array.from(
              { length: 500 },
              (_, i) => 499 - i,
            ).entries()) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                generation(idx, `g-${idx}`, position === 40 || position === 41),
              ]);
            }
            for (let idx = 0; idx < 20; idx += 1) {
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                idx === 8 ? null : idx,
                idx >= 5 && idx <= 12 ? null : step(idx, idx === 15 || idx === 16),
              ]);
            }
            // Null steps still count toward the row limit even though they consume no blob bytes.
            yield* db.exec(`
              WITH RECURSIVE padding(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM padding WHERE i < 1800)
              INSERT INTO steps SELECT i+20, NULL FROM padding
            `);
          }),
        );
        // Interrupt mid-scan at the first yield and verify the scan stops cleanly without blocking subsequent reads.
        const yielded = yield* Deferred.make<void>();
        const interruptScheduler = new Scheduler.MixedScheduler("async", (task) => {
          Deferred.doneUnsafe(yielded, Effect.void);
          const timer = setImmediate(task);
          return () => clearImmediate(timer);
        });
        const fiber = yield* readAntigravityUsage(dir, 0).pipe(
          Effect.provideService(Scheduler.Scheduler, interruptScheduler),
          Effect.forkChild,
        );
        yield* Deferred.await(yielded);
        yield* Fiber.interrupt(fiber);
        assert.isTrue((yield* Fiber.await(fiber))._tag === "Failure");

        let turns = 0;
        const scheduler = new Scheduler.MixedScheduler("async", (task) => {
          turns += 1;
          const timer = setImmediate(task);
          return () => clearImmediate(timer);
        });
        const result = yield* readAntigravityUsage(dir, 0).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
        );
        assert.deepStrictEqual(result.errors, []);
        const steps = Array.from({ length: 20 }, (_, idx) => idx).filter(
          (idx) => idx < 5 || idx > 12,
        );
        const generations = Array.from({ length: 500 }, (_, idx) => `g-${idx}`);
        assert.deepStrictEqual(
          records(result).map((record) => record.dedupeKey),
          [
            ...steps.map((idx) => `antigravity:11:s-${idx}`),
            ...generations.map((key) => `antigravity:11:${key}`),
          ],
        );
        assert.strictEqual(records(result)[0]?.totals.uncachedInputTokens, 10);
        // Expect 24 yields. Removing either row cap loses seven, and yielding per row adds hundreds.
        assert.isAtLeast(turns, 22);
        assert.isBelow(turns, 32);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an empty WAL left by the reader's own read-only open keeps the cache valid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const file = path.join(dir, "wal-session.db");
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* db.exec("PRAGMA journal_mode=WAL");
          yield* createTables(db);
        }),
      );
      assert.isFalse(yield* fs.exists(`${file}-wal`));

      const cache = makeAntigravityUsageCache();
      yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual((yield* fs.stat(`${file}-wal`)).size, 0n);

      cache.dirty = false;
      yield* readAntigravityUsage(dir, 0, cache);
      assert.isFalse(cache.dirty);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a deleted database's cached usage in later reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const file = path.join(dir, "deleted-session.db");
      const stamp = protoNumber(1, 1780000000);
      const usage = [...protoNumber(2, 100), ...protoNumber(3, 40), ...protoText(11, "response-1")];
      const generation = protoBytes(1, [
        ...protoBytes(4, usage),
        ...protoText(19, "Gemini 3 Pro"),
        ...protoBytes(9, protoBytes(4, stamp)),
      ]);
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, new Uint8Array(generation)]);
        }),
      );

      const cache = makeAntigravityUsageCache();
      const before = records(yield* readAntigravityUsage(dir, 0, cache));
      assert.strictEqual(before.length, 1);

      yield* fs.remove(file);
      const after = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(after.errors, []);
      assert.deepStrictEqual(records(after), before);
      const reloaded = makeAntigravityUsageCache();
      for (const [canonical, entry] of decodeAntigravityUsageCache(
        JSON.parse(encodeAntigravityUsageCache(cache)),
      )) {
        reloaded.databases.set(canonical, entry);
      }
      assert.deepStrictEqual(
        records(yield* readAntigravityUsageFromCache([dir], 0, reloaded)),
        before,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "deduplicates exact repeats in one database while keeping near repeats and keyless duplicates",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoBytes(9, protoBytes(4, protoNumber(1, 1780000000)));
        const generation = (usage: number[], name = "Gemini 3 Pro") =>
          new Uint8Array(
            protoBytes(1, [...protoBytes(4, usage), ...protoText(19, name), ...stamp]),
          );
        const exactUsage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "exact"),
        ];
        const nearA = [...protoNumber(2, 50), ...protoNumber(3, 10), ...protoText(11, "near")];
        const nearB = [...protoNumber(2, 65), ...protoNumber(3, 10), ...protoText(11, "near")];
        const keyless = [...protoNumber(2, 12), ...protoNumber(3, 4)];
        yield* seedDatabase(path.join(dir, "repeats.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, generation(exactUsage)]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [1, generation(exactUsage)]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [2, generation(nearA)]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [3, generation(nearB)]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [4, generation(keyless)]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [5, generation(keyless)]);
          }),
        );
        const cache = makeAntigravityUsageCache();
        const result = yield* readAntigravityUsage(dir, 0, cache);
        assert.deepStrictEqual(result.errors, []);
        const candidates = [...cache.databases.values()][0]?.data?.candidates ?? [];
        assert.strictEqual(candidates.length, 5);
        const near = candidates.filter((candidate) => candidate.keys[0] === "antigravity:11:near");
        assert.strictEqual(near.length, 2);
        assert.strictEqual(near[0]!.keys, near[1]!.keys);
        const read = records(result);
        assert.strictEqual(read.length, 4);
        assert.deepStrictEqual(
          read.find((record) => record.dedupeKey === "antigravity:11:exact")?.totals,
          {
            uncachedInputTokens: 100,
            cachedInputTokens: 20,
            cacheCreationTokens: 5,
            outputTokens: 40,
            reasoningTokens: 10,
          },
        );
        assert.strictEqual(
          read.find((record) => record.dedupeKey === "antigravity:11:near")?.totals
            .uncachedInputTokens,
          65,
        );
        assert.strictEqual(
          read.filter((record) => record.totals.uncachedInputTokens === 12).length,
          2,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves cross-database key-bridge winner when an earlier key repeats", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* tempDir);
      const stamp = protoBytes(9, protoBytes(4, protoNumber(1, 1780000000)));
      const generation = (name: string, usage: number[]) =>
        new Uint8Array(protoBytes(1, [...protoBytes(4, usage), ...protoText(19, name), ...stamp]));
      const keyX = [...protoNumber(2, 30), ...protoText(12, "x")];
      const keyY = [...protoNumber(2, 30), ...protoText(7, "y")];
      const both = [...protoNumber(2, 30), ...protoText(12, "x"), ...protoText(7, "y")];
      yield* seedDatabase(path.join(dir, "a.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            generation("Claude Opus 4.6", keyX),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            1,
            generation("Gemini 3 Pro", keyY),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            2,
            generation("Claude Opus 4.6", keyX),
          ]);
        }),
      );
      yield* seedDatabase(path.join(dir, "b.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            generation("Claude Opus 4.6", both),
          ]);
        }),
      );
      const cache = makeAntigravityUsageCache();
      const result = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(result.errors, []);
      assert.strictEqual(cache.databases.get(path.join(dir, "a.db"))?.data?.candidates.length, 2);
      const read = records(result);
      assert.strictEqual(read.length, 1);
      assert.strictEqual(read[0]?.model, "claude-opus-4-6");
      assert.strictEqual(read[0]?.dedupeKey, "antigravity:12:x");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retains a deleted database whose later copy is inside the retention cutoff", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* tempDir);
      const fileA = path.join(dir, "a.db");
      const fileB = path.join(dir, "b.db");
      const usage = [...protoNumber(2, 15), ...protoText(11, "shared-cutoff")];
      const generation = (seconds: number) =>
        new Uint8Array(
          protoBytes(1, [
            ...protoBytes(4, usage),
            ...protoText(19, "Gemini 3 Pro"),
            ...protoBytes(9, protoBytes(4, protoNumber(1, seconds))),
          ]),
        );
      yield* seedDatabase(fileA, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, generation(1780000000)]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [1, generation(1780500000)]);
        }),
      );
      yield* seedDatabase(fileB, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, generation(1780500000)]);
        }),
      );
      const cutoffMs = 1780400000000;
      const cache = makeAntigravityUsageCache();
      assert.deepStrictEqual(
        records(yield* readAntigravityUsage(dir, cutoffMs, cache, cutoffMs)),
        [],
      );
      yield* fs.remove(fileA);
      const afterDelete = yield* readAntigravityUsage(dir, cutoffMs, cache, cutoffMs);
      assert.deepStrictEqual(afterDelete.errors, []);
      assert.isTrue(cache.databases.has(fileA));
      assert.deepStrictEqual(records(afterDelete), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "shrinks exact repeats in version 3 caches while preserving null keys, rank 5 models, keyless rows and v3 format",
    () =>
      Effect.gen(function* () {
        const root = "/tmp/v3-cache-root";
        const dbPath = `${root}/legacy.db`;
        const sharedKey = "antigravity:11:shared";
        const makeDoc = (rows: readonly (readonly unknown[])[]) => ({
          version: 3,
          strings: ["gemini-3-pro", "claude-opus-4-6", "session-v3"],
          databases: { [dbPath]: { f: "fp", m: [], c: rows } },
        });
        const cases = [
          {
            name: "null dedupe key with keys",
            rows: [[1780000000000, 0, 2, 10, 0, 0, 0, 0, null, 0, 4, 2, ["antigravity:11:x"]]],
            expectedCached: 1,
            expectedRecords: [{ model: "gemini-3-pro", dedupeKey: null as string | null }],
          },
          {
            name: "rank 5 model next to rank 4",
            rows: [
              [
                1780000000000,
                0,
                2,
                10,
                0,
                0,
                0,
                0,
                "antigravity:11:r",
                0,
                4,
                2,
                ["antigravity:11:r"],
              ],
              [
                1780000000000,
                1,
                2,
                10,
                0,
                0,
                0,
                0,
                "antigravity:11:r",
                0,
                5,
                2,
                ["antigravity:11:r"],
              ],
            ],
            expectedCached: 2,
            expectedRecords: [{ model: "claude-opus-4-6", dedupeKey: "antigravity:11:r" }],
          },
          {
            name: "identical keyless candidates both count",
            rows: [
              [1780000000000, 0, 2, 10, 0, 0, 0, 0, null, 0, 4, 2, []],
              [1780000000000, 0, 2, 10, 0, 0, 0, 0, null, 0, 4, 2, []],
            ],
            expectedCached: 2,
            expectedRecords: [
              { model: "gemini-3-pro", dedupeKey: null as string | null },
              { model: "gemini-3-pro", dedupeKey: null as string | null },
            ],
          },
        ];
        for (const testCase of cases) {
          const decoded = decodeAntigravityUsageCache(makeDoc(testCase.rows));
          const cache = makeAntigravityUsageCache();
          for (const [canonical, entry] of decoded) cache.databases.set(canonical, entry);
          assert.strictEqual(
            cache.databases.get(dbPath)?.data?.candidates.length,
            testCase.expectedCached,
            testCase.name,
          );
          const resolved = records(yield* readAntigravityUsageFromCache([root], 0, cache));
          assert.deepStrictEqual(
            resolved.map((record) => ({ model: record.model, dedupeKey: record.dedupeKey })),
            testCase.expectedRecords,
            testCase.name,
          );
        }

        const repeatDoc = makeDoc([
          [1780000000000, 0, 2, 100, 20, 5, 40, 10, sharedKey, 1016, 4, 2, [sharedKey]],
          [1780000000000, 0, 2, 100, 20, 5, 40, 10, sharedKey, 1016, 4, 2, [sharedKey]],
          [1780000001000, 0, 2, 120, 20, 5, 40, 10, sharedKey, 1016, 4, 2, [sharedKey]],
        ]);
        const shrunk = decodeAntigravityUsageCache(repeatDoc);
        const shrunkCandidates = shrunk.get(dbPath)?.data?.candidates ?? [];
        assert.strictEqual(shrunkCandidates.length, 2);
        assert.strictEqual(shrunkCandidates[0]!.keys, shrunkCandidates[1]!.keys);
        const cache = makeAntigravityUsageCache();
        for (const [canonical, entry] of shrunk) cache.databases.set(canonical, entry);
        const reencoded = JSON.parse(encodeAntigravityUsageCache(cache)) as {
          readonly version: number;
          readonly databases: Record<string, { readonly c?: readonly (readonly unknown[])[] }>;
        };
        assert.strictEqual(reencoded.version, 3);
        assert.strictEqual(reencoded.databases[dbPath]?.c?.length, 2);
        assert.strictEqual(reencoded.databases[dbPath]?.c?.[0]?.[8], sharedKey);
        assert.strictEqual(decodeAntigravityUsageCache({ ...repeatDoc, version: 2 }).size, 0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
