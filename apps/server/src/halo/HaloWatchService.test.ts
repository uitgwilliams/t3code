import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise real permission bits and symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Build paths inside the test fixture.
import * as NodePath from "node:path";

import * as HaloWatchService from "./HaloWatchService.ts";

const openUrl = "https://halo.example.test/watch";
const facts = {
  state: "no-list",
  checked_at: null,
  good_until: null,
  urgent_count: null,
  failures: 0,
};
const summary = { schema: "uit.halo.watch-summary.v1", ...facts, open_url: openUrl };
const rows = {
  schema: "uit.halo.watch-g3-rows.v1",
  ...facts,
  tickets_total: null,
  tickets: null,
  truncated: false,
};
const unavailable = { state: "unavailable", message: "Watch unavailable" };

const fixture = Effect.fn("HaloWatchService.testFixture")(function* (body: string) {
  const home = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.homedir(), ".t3-halo-watch-test-"))),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { force: true, recursive: true })),
  );
  const dir = NodePath.join(home, "libexec");
  const binary = NodePath.join(dir, "uit-halo-watch-g3");
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(dir);
    await NodeFSP.chmod(dir, 0o775);
    await NodeFSP.writeFile(binary, `#!/usr/bin/python3\nimport json, os, signal, sys\n${body}\n`, {
      mode: 0o700,
    });
  });
  return { binary, home, openUrl, dir };
});

const readSummary = Effect.gen(function* () {
  const service = yield* HaloWatchService.HaloWatchService;
  return yield* service.summary();
});

it.effect("leaves both Watch reads disabled without filesystem or subprocess services", () =>
  Effect.gen(function* () {
    const watch = yield* HaloWatchService.HaloWatchService;
    expect(yield* watch.summary()).toEqual({ state: "disabled" });
    expect(yield* watch.rows()).toEqual({ state: "disabled" });
  }).pipe(
    Effect.provide(
      HaloWatchService.layerHost.pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        Layer.provide(Path.layer),
        Layer.provide(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("Watch ran while disabled")),
          ),
        ),
      ),
    ),
  ),
);

it.live("uses only fixed args and environment, and coalesces reads by form", () =>
  Effect.gen(function* () {
    const config = yield* fixture(`
assert len(sys.argv) == 2 and sys.argv[1] in ('summary', 'rows')
parent_env = dict(os.environ)
parent_env.pop('NODE_V8_COVERAGE', None)
assert parent_env == dict(HOME=os.environ['HOME'], PATH='/usr/bin:/bin', LANG='C.UTF-8', LC_ALL='C.UTF-8', TZ='UTC')
assert os.read(0, 1) == b''
with open(os.path.join(os.environ['HOME'], 'launches'), 'a') as calls:
    print(sys.argv[1], file=calls)
print(${JSON.stringify(JSON.stringify(summary))} if sys.argv[1] == 'summary' else ${JSON.stringify(JSON.stringify(rows))})`);
    yield* Effect.gen(function* () {
      const watch = yield* HaloWatchService.HaloWatchService;
      const calls = yield* Effect.all(
        [watch.summary(), watch.rows(), watch.summary(), watch.rows()],
        { concurrency: "unbounded" },
      );
      expect(calls).toEqual([summary, rows, summary, rows]);
      const launches = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(config.home, "launches"), "utf8"),
      );
      expect(launches.trim().split("\n").sort()).toEqual(["rows", "summary"]);
    }).pipe(Effect.provide(HaloWatchService.layer(config)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  "binary symlink",
  "ancestor symlink",
  "group-writable binary",
  "world-writable ancestor",
  "missing binary",
])("refuses a %s", (kind) =>
  Effect.gen(function* () {
    const config = yield* fixture(`print(${JSON.stringify(JSON.stringify(summary))})`);
    const binary = yield* Effect.promise(async () => {
      if (kind === "binary symlink") {
        await NodeFSP.rename(config.binary, `${config.binary}.real`);
        await NodeFSP.symlink(`${config.binary}.real`, config.binary);
      } else if (kind === "ancestor symlink") {
        const alias = NodePath.join(config.home, "alias");
        await NodeFSP.symlink(config.dir, alias);
        return NodePath.join(alias, NodePath.basename(config.binary));
      } else if (kind === "group-writable binary") {
        await NodeFSP.chmod(config.binary, 0o770);
      } else if (kind === "world-writable ancestor") {
        await NodeFSP.chmod(config.dir, 0o777);
      } else {
        await NodeFSP.unlink(config.binary);
      }
      return config.binary;
    });
    expect(
      yield* readSummary.pipe(Effect.provide(HaloWatchService.layer({ ...config, binary }))),
    ).toEqual(unavailable);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  ["oversize stdout", "os.write(1, b'x' * (1024 * 1024 + 1))"],
  [
    "oversize stderr",
    `os.write(2, b'x' * (16 * 1024 + 1))\nprint(${JSON.stringify(JSON.stringify(summary))})`,
  ],
  [
    "nonzero exit with valid output",
    `print(${JSON.stringify(JSON.stringify(summary))})\nraise SystemExit(1)`,
  ],
  ["bad JSON", "print('{ private sentinel')"],
  ["invalid UTF-8", String.raw`os.write(1, b'\xff')`],
  [
    "unpinned origin",
    `print(${JSON.stringify(JSON.stringify({ ...summary, open_url: "https://other.example.test/watch" }))})`,
  ],
  [
    "unpinned route",
    `print(${JSON.stringify(JSON.stringify({ ...summary, open_url: "https://halo.example.test/queue" }))})`,
  ],
] as const)("fails closed for %s", ([, code]) =>
  Effect.gen(function* () {
    const config = yield* fixture(code);
    expect(yield* readSummary.pipe(Effect.provide(HaloWatchService.layer(config)))).toEqual(
      unavailable,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("times out and reaps a stalled exporter", () =>
  Effect.gen(function* () {
    const config = yield* fixture("while True: signal.pause()");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const started = yield* Deferred.make<number>();
    const observed = ChildProcessSpawner.make((command) =>
      spawner.spawn(command).pipe(Effect.tap((child) => Deferred.succeed(started, child.pid))),
    );
    const read = yield* readSummary.pipe(
      Effect.provide(HaloWatchService.layer(config)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observed),
      Effect.forkChild,
    );
    const pid = yield* Deferred.await(started);
    yield* TestClock.adjust("25 seconds");
    expect(yield* Fiber.join(read)).toEqual(unavailable);
    expect(() => process.kill(pid, 0)).toThrow();
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
);

it.live("refreshes at good_until before the minute TTL and labels expired results old", () =>
  Effect.gen(function* () {
    const fresh = {
      ...summary,
      state: "urgent",
      urgent_count: 1,
      checked_at: "1970-01-01T00:00:00+00:00",
      good_until: "1970-01-01T00:00:05+00:00",
    };
    const config = yield* fixture(`
with open(os.path.join(os.environ['HOME'], 'launches'), 'a') as calls:
    print(sys.argv[1], file=calls)
print(${JSON.stringify(JSON.stringify(fresh))})`);
    yield* Effect.gen(function* () {
      expect(yield* readSummary).toEqual(fresh);
      yield* TestClock.adjust("4 seconds");
      expect(yield* readSummary).toEqual(fresh);
      yield* TestClock.adjust("1 second");
      expect(yield* readSummary).toEqual({ ...fresh, state: "old" });
      expect(yield* readSummary).toEqual({ ...fresh, state: "old" });
    }).pipe(Effect.provide(HaloWatchService.layer(config)));
    const launches = yield* Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(config.home, "launches"), "utf8"),
    );
    expect(launches).toBe("summary\nsummary\n");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
);

it.live("retries a failed read after the coalescing window", () =>
  Effect.gen(function* () {
    const config = yield* fixture(`
marker = os.path.join(os.environ['HOME'], 'launched')
if not os.path.exists(marker):
    open(marker, 'w').close()
    raise SystemExit(1)
print(${JSON.stringify(JSON.stringify(summary))})`);
    yield* Effect.gen(function* () {
      expect(yield* readSummary).toEqual(unavailable);
      yield* TestClock.adjust("59 seconds");
      expect(yield* readSummary).toEqual(unavailable);
      yield* TestClock.adjust("1 second");
      expect(yield* readSummary).toEqual(summary);
    }).pipe(Effect.provide(HaloWatchService.layer(config)));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
);
