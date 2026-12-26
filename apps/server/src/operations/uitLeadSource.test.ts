import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Tests exercise real permissions and symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds fixture paths.
import * as NodePath from "node:path";

import * as OperationsSources from "./OperationsSources.ts";
import { decodeBoard, makeUitLeadSource, toKanbanBoard } from "./uitLeadSource.ts";

const environmentId = EnvironmentId.make("test");
const projectId = ProjectId.make("team");
const date = "2026-12-19T00:00:00Z";
const task = {
  id: "task",
  pickId: "pick",
  status: "future-status",
  repo: "owner/repo",
  branch: "work",
  provider: "codex",
  model: "model",
  effort: null,
  workerThreadId: null,
  runId: null,
  pr: null,
  createdAt: date,
  updatedAt: date,
  paths: [],
  handoff: "SENTINEL_HANDOFF",
};

it("projects nulls, unknown status, partial coverage and exact stale and disagreement facts", () => {
  const stale = {
    projectId,
    task: "task",
    pickId: "pick",
    workerThreadId: null,
    status: "running",
    reason: "lease_expired",
    disposition: "reconcile",
  };
  const leadDisagreement = { registry: "registered", projection: "projected" };
  const result = decodeBoard(
    JSON.stringify({
      active: true,
      projectId,
      tasks: {
        pick: { ...task, pr: "http://github.com/owner/repo/pull/1" },
        wrongKey: { ...task, pickId: "different" },
        bad: "SENTINEL_BAD_TASK",
      },
      stale: [
        { ...stale, note: "SENTINEL_STALE_NOTE" },
        { ...stale, projectId: "another-project" },
        { ...stale, disposition: "invalid" },
      ],
      leadDisagreement: { ...leadDisagreement, note: "SENTINEL_LEAD_NOTE" },
      scheduleHolderMissing: true,
      rotateLead: { rotate: true, reason: "SENTINEL_ROTATE_REASON" },
      notes: ["SENTINEL_BOARD_NOTE"],
      inputHandoffs: ["SENTINEL_INPUT"],
      link: "SENTINEL_LINK",
    }),
    environmentId,
    projectId,
  );
  expect(result).toMatchObject({
    active: true,
    skippedTasks: 2,
    skippedStale: 2,
    coverage: "partial",
    stale: [stale],
    leadDisagreement,
    scheduleHolderMissing: true,
    rotateLead: { rotate: true },
    claims: [{ status: "unknown", workerThreadId: null, runId: null, effort: null, pr: null }],
  });
  expect(JSON.stringify(result)).not.toContain("SENTINEL");
  expect(result && toKanbanBoard(result, environmentId)).toMatchObject({
    stale: [{ environmentId, owningProjectId: projectId, taskId: "task", pickId: "pick" }],
    claims: [{ model: "model", runId: null }],
  });
  if (result?.active)
    expect(toKanbanBoard(result, environmentId).claims[0]).not.toHaveProperty("effort");
  expect(decodeBoard("SENTINEL_INVALID_JSON", environmentId, projectId)).toBeNull();
  expect(
    decodeBoard(JSON.stringify({ active: false, projectId: "other" }), environmentId, projectId),
  ).toBeNull();
  expect(
    decodeBoard(JSON.stringify({ active: false, projectId }), environmentId, projectId),
  ).toEqual({ active: false });
  expect(
    decodeBoard(JSON.stringify({ active: true, projectId }), environmentId, projectId),
  ).toBeNull();
});

it("projects 1,100 tasks from a board greater than 1.5 MB", () => {
  const tasks = Object.fromEntries(
    Array.from({ length: 1100 }, (_, index) => [
      `pick-${index}`,
      { ...task, pickId: `pick-${index}`, notes: "x".repeat(1200) },
    ]),
  );
  const raw = JSON.stringify({
    active: true,
    projectId,
    tasks,
    stale: [],
    leadDisagreement: null,
    scheduleHolderMissing: false,
    rotateLead: { rotate: false },
  });
  expect(Buffer.byteLength(raw)).toBeGreaterThan(1_500_000);
  expect(decodeBoard(raw, environmentId, projectId)).toMatchObject({
    active: true,
    coverage: "covered",
    skippedTasks: 0,
    claims: { length: 1100 },
  });
});

const fixture = Effect.fn("test.leadFixture")(function* (projectIds = ["team"]) {
  const home = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "lead-reader-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const primaryUserdata = NodePath.join(home, "userdata");
  const binary = NodePath.join(home, "uit-lead");
  const registryDir = NodePath.join(home, ".config", "uit-agent");
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(primaryUserdata);
    await NodeFSP.mkdir(registryDir, { recursive: true });
    await NodeFSP.symlink(primaryUserdata, NodePath.join(home, "alias"));
    await NodeFSP.writeFile(
      NodePath.join(registryDir, "project-lead-pilot.json"),
      JSON.stringify({
        pilotProjects: {
          team: {
            shortName: "Team",
            memberProjects: [{ projectId: "member", repo: "SENTINEL_REPO" }],
          },
        },
      }),
    );
    await NodeFSP.writeFile(
      NodePath.join(registryDir, "project-leads.json"),
      JSON.stringify({
        leads: { team: { leadThreadId: "SENTINEL_LEAD" } },
      }),
    );
    await NodeFSP.writeFile(
      binary,
      `#!/usr/bin/python3
import json, os, sys
actual = dict(os.environ)
actual.pop("NODE_V8_COVERAGE", None)
assert actual == {"HOME": ${JSON.stringify(home)}, "USER": "fixture", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TZ": "UTC"}, actual
assert sys.argv[1:-1] == ["status", "--all", "--json", "--no-mark-seen", "--project"]
assert sys.argv[-1] in ${JSON.stringify(projectIds)}
with open(os.path.join(os.environ["HOME"], "launches"), "a") as launches:
    launches.write("called\\n")
print(json.dumps({"active": False, "projectId": sys.argv[-1]}))
`,
      { mode: 0o700 },
    );
  });
  return {
    enabled: true,
    home,
    user: "fixture",
    primaryUserdata,
    stateDir: NodePath.join(home, "alias"),
    binary,
    registryDir,
  };
});

it.live(
  "gates startup, checks binary and registry and executes fixed argv with an exact environment allowlist",
  () =>
    Effect.gen(function* () {
      const config = yield* fixture();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          for (const key of ["T3CODE_THREAD_ID", "GH_TOKEN", "ANTHROPIC_API_KEY"])
            vi.stubEnv(key, "SENTINEL_PARENT");
        }),
        () =>
          Effect.sync(() => {
            vi.unstubAllEnvs();
          }),
      );
      const source = yield* makeUitLeadSource(config);
      const runtime = (optIn: string) =>
        OperationsSources.layer(config).pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_OPERATIONS_HOST_SOURCES: optIn } }),
            ),
          ),
        );
      const lookup = Effect.gen(function* () {
        return (yield* OperationsSources.OperationsSources).readBoard;
      });
      const disabled = lookup.pipe(
        Effect.flatMap((readBoard) => readBoard(environmentId, projectId, true)),
        Effect.provide(runtime("0")),
      );
      const outside = yield* makeUitLeadSource({ ...config, stateDir: config.home });
      const missingState = yield* makeUitLeadSource({
        ...config,
        stateDir: NodePath.join(config.home, "missing-state-dir"),
      });
      expect(yield* disabled).toEqual({ kind: "not_configured" });
      expect(yield* outside.projects()).toEqual({ kind: "not_configured" });
      expect(yield* missingState.projects()).toEqual({
        kind: "failure",
        code: "invalid_registry",
      });
      const projects = yield* source.projects();
      expect(projects).toMatchObject({ kind: "registered" });
      if (projects.kind !== "registered") return yield* Effect.die("Missing fixture registry");
      expect([...projects.projects]).toEqual([["team", { projectId, shortName: "Team" }]]);
      expect([...projects.members]).toEqual([["member", { projectId, shortName: "Team" }]]);
      const launches = NodePath.join(config.home, "launches");
      yield* Effect.promise(() =>
        expect(NodeFSP.readFile(launches)).rejects.toMatchObject({ code: "ENOENT" }),
      );
      expect(
        yield* lookup.pipe(
          Effect.flatMap((readBoard) => readBoard(environmentId, projectId, true)),
          Effect.provide(runtime("1")),
        ),
      ).toMatchObject({ kind: "current", board: { active: false } });
      expect(yield* source.read(environmentId, ProjectId.make("--help"))).toEqual({
        kind: "failure",
        code: "unregistered_project",
      });
      expect(
        yield* lookup.pipe(
          Effect.flatMap((readBoard) => readBoard(environmentId, ProjectId.make("member"), true)),
          Effect.provide(runtime("1")),
        ),
      ).toMatchObject({ kind: "current", board: { active: false } });
      expect(yield* source.read(environmentId, ProjectId.make("unregistered"))).toEqual({
        kind: "failure",
        code: "unregistered_project",
      });
      const alias = NodePath.join(config.home, "binary-alias");
      yield* Effect.promise(() => NodeFSP.symlink(config.binary, alias));
      for (const binary of [
        alias,
        NodePath.relative(process.cwd(), config.binary),
        NodePath.join(config.home, "missing"),
      ]) {
        const alternate = yield* makeUitLeadSource({ ...config, binary });
        expect(yield* alternate.read(environmentId, projectId)).toEqual({
          kind: "failure",
          code: "untrusted_binary",
        });
      }
      {
        const uid = process.getuid?.();
        if (uid === undefined) return yield* Effect.die("Expected a POSIX uid");
        using _getuid = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
        expect(yield* source.read(environmentId, projectId)).toEqual({
          kind: "failure",
          code: "untrusted_binary",
        });
      }
      for (const mode of [0o720, 0o702]) {
        yield* Effect.promise(() => NodeFSP.chmod(config.binary, mode));
        expect(yield* source.read(environmentId, projectId)).toEqual({
          kind: "failure",
          code: "untrusted_binary",
        });
      }
      expect(yield* Effect.promise(() => NodeFSP.readFile(launches, "utf8"))).toBe(
        "called\ncalled\n",
      );
      const registry = NodePath.join(config.registryDir, "project-leads.json");
      yield* Effect.promise(() => NodeFSP.rm(registry));
      expect(yield* source.projects()).toEqual({ kind: "failure", code: "invalid_registry" });
      yield* Effect.promise(() => NodeFSP.writeFile(registry, "{invalid"));
      expect(yield* source.projects()).toEqual({ kind: "failure", code: "invalid_registry" });
      for (const contents of [
        JSON.stringify({ leads: { "--invalid": {} } }),
        JSON.stringify({ leads: { team: {} }, padding: "x".repeat(1_048_576) }),
      ]) {
        yield* Effect.promise(() => NodeFSP.writeFile(registry, contents));
        expect(yield* source.projects()).toEqual({ kind: "failure", code: "invalid_registry" });
      }
      yield* Effect.promise(async () => {
        const target = NodePath.join(config.registryDir, "valid-leads.json");
        await NodeFSP.writeFile(target, JSON.stringify({ leads: { team: {} } }));
        await NodeFSP.rm(registry);
        await NodeFSP.symlink(target, registry);
      });
      expect(yield* source.projects()).toEqual({ kind: "failure", code: "invalid_registry" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("unknown projects never replace a cached board or back off after registration", () =>
  Effect.gen(function* () {
    const config = yield* fixture(["team", "unknown-0"]);
    const run = Effect.gen(function* () {
      const { readBoard } = yield* OperationsSources.OperationsSources;
      const read = (id: string) => readBoard(environmentId, ProjectId.make(id), false);
      expect(yield* read("team")).toMatchObject({ kind: "current" });
      for (let index = 0; index < 16; index++) {
        expect(yield* read(`unknown-${index}`)).toMatchObject({
          kind: "unavailable",
          code: "unregistered_project",
        });
      }
      const leads = NodePath.join(config.registryDir, "project-leads.json");
      yield* Effect.promise(() => NodeFSP.rm(leads));
      expect(yield* read("team")).toMatchObject({ kind: "stale", code: "invalid_registry" });
      expect(yield* read("other")).toMatchObject({ kind: "unavailable", code: "invalid_registry" });
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          leads,
          JSON.stringify({
            leads: { team: {}, "unknown-0": {} },
          }),
        ),
      );
      expect(yield* read("unknown-0")).toMatchObject({ kind: "current" });
    });
    yield* run.pipe(
      Effect.provide(
        OperationsSources.layer(config).pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_OPERATIONS_HOST_SOURCES: "1" } }),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(TestClock.layer(), NodeServices.layer))),
);

it.live.each([
  ["stdout_limit", 'os.write(1, b"x" * (4 * 1024 * 1024 + 1))'],
  ["stderr_limit", 'os.write(2, b"SENTINEL_STDERR_SECRET" * 1024)'],
  ["timeout", ""],
  ["interrupt", ""],
  [
    "nonzero_exit",
    `os.write(1, b'{"active":false,"projectId":"team"}')
raise SystemExit(3)`,
  ],
  [
    "invalid_board",
    String.raw`os.write(1, b'{"active":false,"projectId":"team","ignored":"\xff"}')
raise SystemExit(0)`,
  ],
] as const)("reaps the real child on %s and keeps diagnostics redacted", ([reason, output]) =>
  Effect.gen(function* () {
    const config = yield* fixture();
    yield* Effect.promise(() =>
      NodeFSP.writeFile(
        config.binary,
        `#!/usr/bin/python3
import os, signal
${output}
${
  reason === "interrupt"
    ? `with os.fdopen(os.dup(1), "w") as ready:
    descendant = os.fork()
    if descendant == 0:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        ready.write(str(os.getpid()) + "\\n")
        ready.flush()
`
    : ""
}
while True:
    signal.pause()
`,
      ),
    );
    const platformSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const started = yield* Deferred.make<number>();
    const descendant = yield* Deferred.make<number>();
    const spawner = ChildProcessSpawner.make((command) =>
      platformSpawner.spawn(command).pipe(
        Effect.tap((child) => Deferred.succeed(started, child.pid)),
        Effect.map((child) =>
          reason === "interrupt"
            ? ChildProcessSpawner.makeHandle({
                ...child,
                stdout: child.stdout.pipe(
                  Stream.tap((bytes) =>
                    Deferred.succeed(descendant, Number(Buffer.from(bytes).toString().trim())),
                  ),
                ),
              })
            : child,
        ),
      ),
    );
    const source = yield* makeUitLeadSource(config).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const logs: unknown[] = [];
    const fiber = yield* source
      .read(environmentId, projectId)
      .pipe(
        Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.forkChild,
      );
    const pid = yield* Deferred.await(started);
    if (reason === "timeout") {
      yield* TestClock.adjust("4999 millis");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 millis");
    }
    if (reason === "interrupt") {
      const nestedPid = yield* Deferred.await(descendant);
      yield* Fiber.interrupt(fiber);
      const alive = yield* Effect.promise(async () => {
        const status = await NodeFSP.readFile(`/proc/${nestedPid}/status`, "utf8").catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return "";
            throw error;
          },
        );
        return /^State:\s+[^ZX]/m.test(status);
      });
      if (alive) process.kill(nestedPid, "SIGKILL");
      expect(alive).toBe(false);
    } else {
      expect(yield* Fiber.join(fiber)).toEqual({ kind: "failure", code: reason });
    }
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(JSON.stringify(logs)).not.toContain("SENTINEL");
    if (reason === "stderr_limit") expect(JSON.stringify(logs)).toContain("stderrBytes");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(TestClock.layer(), NodeServices.layer))),
);
