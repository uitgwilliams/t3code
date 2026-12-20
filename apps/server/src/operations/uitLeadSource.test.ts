import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import { ChildProcessSpawner } from "effect/process";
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
      tasks: { pick: task, bad: "SENTINEL_BAD_TASK" },
      stale: [{ ...stale, note: "SENTINEL_STALE_NOTE" }],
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
    skippedTasks: 1,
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

const fixture = Effect.fn("test.leadFixture")(function* () {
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
import os, sys
actual = dict(os.environ)
assert actual == {"HOME": ${JSON.stringify(home)}, "USER": "fixture", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TZ": "UTC"}, actual
assert sys.argv[1:] == ["status", "--all", "--json", "--no-mark-seen", "--project", "team"]
with open(os.path.join(os.environ["HOME"], "launches"), "a") as launches:
    launches.write("called\\n")
print('{"active":false,"projectId":"team"}')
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
  "gates startup, checks binary and registry and executes fixed argv with five variables",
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
      expect(yield* disabled).toEqual({ kind: "not_configured" });
      expect(yield* outside.projects()).toEqual({ kind: "not_configured" });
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
      for (const binary of [alias, "uit-lead", NodePath.join(config.home, "missing")]) {
        const alternate = yield* makeUitLeadSource({ ...config, binary });
        expect(yield* alternate.read(environmentId, projectId)).toEqual({
          kind: "failure",
          code: "untrusted_binary",
        });
      }
      yield* Effect.promise(() => NodeFSP.chmod(config.binary, 0o720));
      expect(yield* source.read(environmentId, projectId)).toEqual({
        kind: "failure",
        code: "untrusted_binary",
      });
      expect(yield* Effect.promise(() => NodeFSP.readFile(launches, "utf8"))).toBe(
        "called\ncalled\n",
      );
      const registry = NodePath.join(config.registryDir, "project-leads.json");
      yield* Effect.promise(() => NodeFSP.rm(registry));
      expect(yield* source.projects()).toEqual({ kind: "failure", code: "invalid_registry" });
      yield* Effect.promise(() => NodeFSP.writeFile(registry, "{invalid"));
      expect(yield* source.projects()).toEqual({ kind: "failure", code: "invalid_registry" });
      yield* Effect.promise(() => NodeFSP.writeFile(registry, " ".repeat(1_048_577)));
      expect(yield* source.projects()).toEqual({ kind: "failure", code: "invalid_registry" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  ["stdout_limit", 'os.write(1, b"x" * (4 * 1024 * 1024 + 1))'],
  ["stderr_limit", 'os.write(2, b"SENTINEL_STDERR_SECRET" * 1024)'],
  ["timeout", ""],
  ["interrupt", ""],
] as const)("reaps the real child on %s and keeps diagnostics redacted", ([reason, output]) =>
  Effect.gen(function* () {
    const config = yield* fixture();
    yield* Effect.promise(() =>
      NodeFSP.writeFile(
        config.binary,
        `#!/usr/bin/python3
import os, signal
${output}
while True:
    signal.pause()
`,
      ),
    );
    const platformSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const started = yield* Deferred.make<number>();
    const spawner = ChildProcessSpawner.make((command) =>
      platformSpawner
        .spawn(command)
        .pipe(Effect.tap((child) => Deferred.succeed(started, child.pid))),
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
      yield* Fiber.interrupt(fiber);
    } else {
      expect(yield* Fiber.join(fiber)).toEqual({ kind: "failure", code: reason });
    }
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(JSON.stringify(logs)).not.toContain("SENTINEL");
    if (reason === "stderr_limit") expect(JSON.stringify(logs)).toContain("stderrBytes");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(TestClock.layer(), NodeServices.layer))),
);
