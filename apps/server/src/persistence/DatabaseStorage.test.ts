import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as StepRetentionExpiry from "../orchestration-v2/StepRetentionExpiry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

const storageLayer = (file: boolean, settings = ServerSettings.layerTest()) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(settings),
    Layer.provideMerge(file ? Sqlite.layerConfig : Sqlite.layerMemory),
    Layer.provideMerge(testConfig),
    Layer.provide(NodeServices.layer),
  );

it.effect.each(["includeSettledSubagents", "includeStructuredCuResults"] as const)(
  "stops an in-flight expiry pass when a settings patch omits %s",
  (optIn) =>
    Effect.gen(function* () {
      const toolOutputRetention = {
        projectId: ProjectId.make("retention-project"),
        dynamicToolNames: [],
      };
      const started = yield* Deferred.make<() => boolean>();
      const interrupted = yield* Deferred.make<boolean>();
      const expiry = vi
        .spyOn(StepRetentionExpiry, "expireOldToolOutput")
        .mockImplementation((_sql, _sink, _options, enabled) =>
          Deferred.succeed(started, enabled).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, enabled())),
          ),
        );
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* TestClock.adjust("1 minute");
        const enabled = yield* Deferred.await(started);
        assert.isTrue(enabled());
        const patched = yield* settings.updateSettings({ toolOutputRetention });
        assert.deepStrictEqual(patched.toolOutputRetention, toolOutputRetention);
        yield* TestClock.adjust(0);
        assert.isTrue(yield* Deferred.isDone(interrupted));
        assert.isFalse(yield* Deferred.await(interrupted));
      }).pipe(
        Effect.provide(
          storageLayer(
            false,
            ServerSettings.layerTest({
              toolOutputRetention: { ...toolOutputRetention, [optIn]: true },
            }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => expiry.mockRestore())),
      );
    }),
);

it.effect("returns only excess freed pages online without losing data", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(69 * 1024 * 1024))`;
    yield* sql`DROP TABLE discarded`;
    const initial = yield* freePages;
    assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(8)`, 8);
    const before = yield* freePages;
    assert.equal(initial - before, 8);
    assert.isAbove(before, 1024);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const clock = yield* Clock.Clock;
    let reclaimTime = 0n;
    const reclaim = storage.reclaim.pipe(
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.provideService(Clock.Clock, {
        ...clock,
        monotonicTimeNanos: Effect.sync(() => reclaimTime),
      }),
    );
    const withTransaction = sql.withTransaction;
    const rollback = vi
      .spyOn(sql, "withTransaction")
      .mockImplementationOnce(<A, E, R>(operation: Effect.Effect<A, E, R>) =>
        withTransaction(
          operation.pipe(
            Effect.andThen(
              new SqlError.SqlError({
                reason: new SqlError.UnknownError({ cause: "fixture rollback after vacuum" }),
              }),
            ),
          ),
        ),
      );
    yield* reclaim.pipe(Effect.ensuring(Effect.sync(() => rollback.mockRestore())));
    assert.equal(yield* freePages, before);
    assert.equal(spans.shift()?.attributes.get("db.reclaimed_pages"), 0);

    yield* reclaim;
    assert.equal(before - (yield* freePages), 1024);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), 1024);
    reclaimTime = 59_000_000_000n;
    yield* reclaim;
    assert.equal(before - (yield* freePages), 1024);
    assert.equal(spans[1]?.attributes.get("db.reclaimed_pages"), 0);
    reclaimTime = 60_000_000_000n;
    yield* reclaim;
    const [layout] = yield* sql<{ page_size: number }>`PRAGMA page_size`;
    const reserve = (64 * 1024 ** 2) / layout!.page_size;
    assert.equal(yield* freePages, reserve);
    assert.equal(spans[2]?.attributes.get("db.reclaimed_pages"), before - 1024 - reserve);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(Effect.provide(storageLayer(false))),
);

it.effect("leaves reusable pages below the freelist reserve on disk", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(1048576))`;
    yield* sql`DROP TABLE discarded`;
    const before = yield* freePages;
    assert.isAbove(before, 0);
    yield* storage.reclaim;
    assert.equal(yield* freePages, before);
  }).pipe(Effect.provide(storageLayer(true))),
);

// NONE is a database from before automatic shrinking, which the repair converts.
const reclaimLayer = (
  restart: Effect.Effect<void> | null,
  autoVacuum: "NONE" | "FULL" | "INCREMENTAL" = "NONE",
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.succeed(DatabaseStorage.ServerRestart, restart)),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`PRAGMA auto_vacuum = ${autoVacuum}`);
          yield* sql`VACUUM`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerConfig)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
      const replied = yield* Deferred.make<void>();

      const server = Effect.gen(function* () {
        const request = Effect.flatMap(
          DatabaseStorage.DatabaseStorage,
          (storage) => storage.requestReclaim,
        );
        const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
        assert.equal(unsupervised._tag, "DatabaseReclaimError");
        for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
          const refused = yield* request.pipe(
            Effect.flip,
            Effect.provide(reclaimLayer(restart, autoVacuum)),
          );
          assert.include(refused.reason, "shrinks on its own");
        }
        yield* fs.writeFileString(failure, "an earlier failure");
        return yield* Effect.gen(function* () {
          const storage = yield* DatabaseStorage.DatabaseStorage;
          const shownFailure = storage.status.pipe(
            Stream.filter((status) => status !== null),
            Stream.runHead,
            Effect.map((status) => Option.getOrThrow(status)?.reclaimFailure),
          );
          assert.equal(yield* shownFailure, "an earlier failure");
          yield* storage.requestReclaim;
          assert.isUndefined(yield* shownFailure);
          yield* Deferred.succeed(replied, undefined);
          return yield* Effect.never;
        }).pipe(Effect.provide(reclaimLayer(restart)));
      });
      const run = yield* DatabaseMaintenance.withReclaimOnExit(config, server).pipe(
        Effect.forkChild,
      );
      yield* Effect.raceFirst(Deferred.await(replied), Fiber.join(run));
      assert.isFalse(yield* fs.exists(failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Fiber.join(run);
      assert.isTrue(yield* Deferred.isDone(restarted));
      const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
      assert.equal((yield* maintenance.inspect(config.dbPath)).autoVacuum, 2);
    }).pipe(
      Effect.provide(
        Layer.merge(testConfig, DatabaseMaintenance.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
