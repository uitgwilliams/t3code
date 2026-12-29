import { OPERATIONS_FEED_SCHEMA, type OperationsFeed } from "@t3tools/contracts/operations/feed";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Tests exercise real permissions and symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds temp fixture paths.
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";

import { makeUitDeskFeedSource } from "./uitDeskFeedSource.ts";

const makeFeed = (complete = true): OperationsFeed => ({
  schema: OPERATIONS_FEED_SCHEMA,
  complete,
  contentHash: complete ? "hash-complete" : "hash-partial",
  sections: {
    "Needs you": [
      {
        id: "r1",
        project: "Sample",
        kind: "sample",
        summary: "SENTINEL_SUMMARY",
        link: "https://example.test/SENTINEL_LINK",
        openedAt: null,
        ageSeconds: null,
      },
    ],
    Running: [],
    Blocked: [],
    Finished: [],
  },
  sectionComplete: { "Needs you": true, Running: true, Blocked: complete, Finished: true },
  sectionUnavailable: {
    "Needs you": [],
    Running: [],
    Blocked: complete ? [] : ["s"],
    Finished: [],
  },
});

const fixture = Effect.fn("test.feedSourceFixture")(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "desk-feed-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
  const [primaryUserdata, binary, launches] = [
    NodePath.join(home, "userdata"),
    NodePath.join(home, "uit-desk"),
    NodePath.join(home, "launches"),
  ];
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(primaryUserdata);
    await NodeFSP.symlink(primaryUserdata, NodePath.join(home, "alias"));
  });
  const write = (body: string) =>
    Effect.promise(() =>
      NodeFSP.writeFile(
        binary,
        `#!/usr/bin/python3\nimport json, os, sys\nopen(${JSON.stringify(launches)}, "a").write("1\\n")\n${body}\n`,
        { mode: 0o700 },
      ),
    );
  return {
    enabled: true,
    home,
    user: "fixture",
    primaryUserdata,
    stateDir: NodePath.join(home, "alias"),
    binary,
    launches,
    write,
  };
});

it.live(
  "reads complete and partial feeds with exact argv, allowlisted env, and dropped extras",
  () =>
    Effect.gen(function* () {
      const cfg = yield* fixture();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          ["T3CODE_THREAD_ID", "GH_TOKEN", "ANTHROPIC_API_KEY"].forEach((k) =>
            vi.stubEnv(k, "SENTINEL"),
          ),
        ),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const [complete, partial] = [makeFeed(true), makeFeed(false)];
      // Node forwards parent NODE_V8_COVERAGE unless env owns it; Effect's spawner drops undefined keys.
      yield* cfg.write(`
env = dict(os.environ); env.pop("NODE_V8_COVERAGE", None)
assert env == {"HOME": ${JSON.stringify(cfg.home)}, "USER": "fixture", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TZ": "UTC", "PATH": "/usr/bin:/bin"}, env
assert sys.argv[1:] == ["feed", "--json"], sys.argv
print(${JSON.stringify(JSON.stringify({ ...complete, extraTopLevel: "SENTINEL_EXTRA" }))})`);
      const source = yield* makeUitDeskFeedSource(cfg);
      expect(yield* source.read()).toEqual({ kind: "feed", feed: complete });

      yield* cfg.write(`print(${JSON.stringify(JSON.stringify(partial))}); raise SystemExit(2)`);
      expect(yield* source.read()).toEqual({ kind: "feed", feed: partial });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  ["exit 2 empty", 'sys.stderr.write("SENTINEL_USAGE\\n"); raise SystemExit(2)', "not_available"],
  ["exit 2 whitespace", 'sys.stdout.write("  \\n"); raise SystemExit(2)', "read_failed"],
  [
    "other exit",
    `print(${JSON.stringify(JSON.stringify(makeFeed()))}); raise SystemExit(1)`,
    "read_failed",
  ],
  [
    "other schema",
    'print(json.dumps({"schema": "uit.desk.feed.v2", "note": "SENTINEL"}))',
    "unsupported_format",
  ],
  [
    "bad shape",
    'print(json.dumps({"schema": "uit.desk.feed.v1", "complete": "no"}))',
    "read_failed",
  ],
  ["bad json", 'print("{SENTINEL_BROKEN")', "read_failed"],
  ["invalid utf8", 'os.write(1, b\'{"schema":"uit.desk.feed.v1","x":"\\xff"}\')', "read_failed"],
  ["stdout > 1 MiB", 'os.write(1, b"x" * (1024 * 1024 + 1))', "read_failed"],
  ["stderr > 16 KiB", 'os.write(2, b"SENTINEL_STDERR" * 2048)', "read_failed"],
] as const)("maps $0 to $2 without leaking output to logs", ([_label, body, expected]) =>
  Effect.gen(function* () {
    const cfg = yield* fixture();
    yield* cfg.write(body);
    const logs: unknown[] = [];
    const result = yield* (yield* makeUitDeskFeedSource(cfg))
      .read()
      .pipe(
        Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
    expect(result).toEqual({ kind: "failed", reason: expected });
    expect(JSON.stringify(logs)).not.toContain("SENTINEL");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("returns not_available without spawning for opt-in, state folder, or binary checks", () =>
  Effect.gen(function* () {
    const cfg = yield* fixture();
    yield* cfg.write(`print(${JSON.stringify(JSON.stringify(makeFeed()))})`);
    const symlink = NodePath.join(cfg.home, "link");
    yield* Effect.promise(() => NodeFSP.symlink(cfg.binary, symlink));
    const denied = { kind: "failed", reason: "not_available" } as const;
    for (const override of [
      { ...cfg, enabled: false },
      { ...cfg, stateDir: cfg.home },
      { ...cfg, stateDir: NodePath.join(cfg.home, "missing") },
      { ...cfg, binary: NodePath.join(cfg.home, "missing-bin") },
      { ...cfg, binary: symlink },
      { ...cfg, binary: NodePath.relative(process.cwd(), cfg.binary) },
    ])
      expect(yield* (yield* makeUitDeskFeedSource(override)).read()).toEqual(denied);
    const source = yield* makeUitDeskFeedSource(cfg);
    for (const mode of [0o720, 0o702]) {
      yield* Effect.promise(() => NodeFSP.chmod(cfg.binary, mode));
      expect(yield* source.read()).toEqual(denied);
    }
    yield* Effect.promise(() => NodeFSP.chmod(cfg.binary, 0o700));
    const uid = process.getuid?.();
    if (uid === undefined) return yield* Effect.die("Expected POSIX uid");
    {
      using _uid = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      expect(yield* source.read()).toEqual(denied);
    }
    yield* Effect.promise(() =>
      expect(NodeFSP.readFile(cfg.launches)).rejects.toMatchObject({ code: "ENOENT" }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("kills the child process after the 25 second timeout", () =>
  Effect.gen(function* () {
    const cfg = yield* fixture();
    yield* cfg.write("import signal\nwhile True:\n    signal.pause()");
    const platformSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const started = yield* Deferred.make<number>();
    const spawner = ChildProcessSpawner.make((cmd) =>
      platformSpawner.spawn(cmd).pipe(Effect.tap((c) => Deferred.succeed(started, c.pid))),
    );
    const fiber = yield* (yield* makeUitDeskFeedSource(cfg).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ))
      .read()
      .pipe(Effect.forkChild);
    const pid = yield* Deferred.await(started);
    yield* TestClock.adjust("24999 millis");
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.join(fiber)).toEqual({ kind: "failed", reason: "read_failed" });
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(TestClock.layer(), NodeServices.layer))),
);
