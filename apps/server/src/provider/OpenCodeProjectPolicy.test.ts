import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { gitWithOrigin, publicOpenCodeOrigin } from "../../testkit/OpenCodeProjectFixtures.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { expect, vi } from "vite-plus/test";

import { makeOpenCodeProjectPolicy } from "./OpenCodeProjectPolicy.ts";
import {
  inspectOpenCodeProjectRemote,
  isValidOpenCodePrivateRepo,
  qualifyOpenCodePrivateRepo,
} from "./OpenCodeProjectRemote.ts";

const openCode = ProviderDriverKind.make("opencode");
const codex = ProviderDriverKind.make("codex");
const hostLayer = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));

const project = ProjectId.make("project-a");
const workspaceRoot = "/workspace/project";
const otherFolder = "/workspace/worktree";
const layerProjectAt = (root: string) =>
  Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      const at = "2026-01-01T00:00:00.000Z";
      yield* store.apply({
        aggregateKind: "project",
        aggregateId: project,
        sequence: 1,
        occurredAt: at,
        eventId: EventId.make("test-project"),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: project,
          title: "Project",
          workspaceRoot: root,
          scripts: [],
          defaultModelSelection: null,
          createdAt: at,
          updatedAt: at,
        },
      });
      return store;
    }),
  ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(SqlitePersistence.layerMemory));
const layerProject = layerProjectAt(workspaceRoot);
const config = {
  schema: 1,
  enabled: false,
  killSwitch: true,
  trialEpoch: "epoch",
  enrolledProjects: [project],
  allowGeneral: false,
  monthlyHeadroomStopPct: 10,
  peakWindowsEt: [],
  extraProtectedPathGlobs: [],
  arms: {},
};

const layerReader = (read: Effect.Effect<unknown>) =>
  Layer.effect(
    ProviderHost,
    Effect.map(ProviderHost, (host) => ({ ...host, readOpenCodeTrialConfig: read })),
  ).pipe(Layer.provide(hostLayer));

const publicGit = gitWithOrigin(() => publicOpenCodeOrigin);
const layerPublicGit = Layer.succeed(VcsProcess.VcsProcess, publicGit);

it.effect("ordinary enrollment is read fresh and malformed configs fail closed", () =>
  Effect.gen(function* () {
    const read = vi.fn<() => unknown>(() => config);
    const services = yield* Layer.build(
      Layer.mergeAll(layerReader(Effect.sync(read)), layerProject, layerPublicGit),
    );
    const { allowsProject: allowed } = yield* makeOpenCodeProjectPolicy().pipe(
      Effect.provide(services),
    );
    expect(yield* allowed(openCode, project, workspaceRoot)).toBe(true);
    for (const invalid of [
      null,
      {},
      { ...config, unexpected: true },
      { ...config, enrolledProjects: [] },
      { ...config, enrolledProjects: [project, project] },
      { ...config, extraProtectedPathGlobs: ["../*"] },
    ]) {
      read.mockReturnValueOnce(invalid);
      expect(yield* allowed(openCode, project, workspaceRoot)).toBe(false);
    }
    expect(yield* allowed(openCode, ProjectId.make("project-b"), workspaceRoot)).toBe(false);
    expect(yield* allowed(openCode, undefined, workspaceRoot)).toBe(false);
    expect(yield* allowed(codex, project, workspaceRoot)).toBe(true);
    expect(read).toHaveBeenCalledTimes(8);
  }),
);

it.effect("a host without a config reader refuses ordinary OpenCode", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(Layer.mergeAll(hostLayer, layerProject, layerPublicGit));
    const { allowsProject } = yield* makeOpenCodeProjectPolicy().pipe(Effect.provide(services));
    expect(yield* allowsProject(openCode, project, workspaceRoot)).toBe(false);
  }),
);

it.effect("requires Git and checks the project root and the actual folder fresh", () =>
  Effect.gen(function* () {
    const context = Layer.merge(layerReader(Effect.succeed(config)), layerProject);
    const missing = yield* makeOpenCodeProjectPolicy().pipe(
      Effect.provide(yield* Layer.build(context)),
    );
    expect(yield* missing.allowsProject(openCode, project, workspaceRoot)).toBe(false);
    expect(yield* missing.allowsScan(openCode, workspaceRoot)).toBe(false);

    const run = vi.fn(publicGit.run);
    const services = yield* Layer.build(
      Layer.merge(context, Layer.succeed(VcsProcess.VcsProcess, { run })),
    );
    const { allowsProject } = yield* makeOpenCodeProjectPolicy().pipe(Effect.provide(services));
    expect(yield* allowsProject(openCode, project, otherFolder)).toBe(true);
    expect(
      run.mock.calls.flatMap(([input]) => (input.args.includes("rev-parse") ? [input.cwd] : [])),
    ).toEqual([workspaceRoot, otherFolder]);
    const privateGit = gitWithOrigin(() => "https://github.com/example/private");
    run.mockImplementation(privateGit.run);
    expect(yield* allowsProject(openCode, project, otherFolder)).toBe(false);
    for (const result of [{ stdout: "" }, { stdoutTruncated: true }, { stderr: "unreadable" }]) {
      run.mockImplementation((input) =>
        publicGit
          .run(input)
          .pipe(
            Effect.map((output) =>
              input.cwd === otherFolder && input.args.includes("remote")
                ? { ...output, ...result }
                : output,
            ),
          ),
      );
      expect(yield* allowsProject(openCode, project, otherFolder)).toBe(false);
    }
  }),
);

it.effect("requires a single unchanged origin and accepts public linked worktrees", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const cwd = path.join(home, "repo");
    const worktree = path.join(home, "worktree");
    const git = yield* VcsProcess.VcsProcess;
    const write = (args: ReadonlyArray<string>) =>
      git.run({
        operation: "test.writeGitConfig",
        command: "git",
        cwd,
        args,
        env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
    const inspect = (folder = cwd, requireRoot = false) =>
      inspectOpenCodeProjectRemote(git, folder, { requireRoot }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    const services = yield* Layer.build(
      Layer.merge(layerReader(Effect.succeed(config)), layerProjectAt(cwd)),
    );
    const { allowsProject } = yield* makeOpenCodeProjectPolicy().pipe(Effect.provide(services));
    const allowed = (folder = cwd) =>
      allowsProject(openCode, project, folder).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    const accepted = { isPublic: true, host: "github.com", repo: "uitgwilliams/t3code" };
    const refused = { isPublic: false, host: undefined, repo: undefined };
    const other = "https://github.com/example/another-repo";

    yield* fs.makeDirectory(cwd);
    yield* write(["init", "--initial-branch=main"]);
    yield* write(["remote", "add", "upstream-ro", publicOpenCodeOrigin]);
    expect(yield* inspect()).toEqual(refused);
    expect(yield* allowed()).toBe(false);
    yield* write(["remote", "add", "origin", publicOpenCodeOrigin]);
    expect(yield* inspect()).toEqual(accepted);
    expect(yield* allowed()).toBe(true);

    for (const lookalike of [
      "https://github.com/UITgwilliams/t3code.git",
      "https://github.com/uitgwilliams/T3Code.git",
      "https://github.com/uitgwilliams-fork/t3code.git",
    ]) {
      yield* write(["remote", "set-url", "origin", lookalike]);
      expect(yield* allowed()).toBe(false);
    }
    yield* write(["remote", "set-url", "origin", publicOpenCodeOrigin]);

    yield* write(["config", "remote.origin.pushurl", other]);
    expect(yield* inspect()).toEqual(refused);
    expect(yield* allowed()).toBe(false);
    yield* write(["config", "--unset", "remote.origin.pushurl"]);
    yield* write(["config", "--add", "remote.origin.url", publicOpenCodeOrigin]);
    expect(yield* inspect()).toEqual(refused);
    expect(yield* allowed()).toBe(false);
    yield* write(["config", "--replace-all", "remote.origin.url", publicOpenCodeOrigin]);
    yield* write(["config", `url.${other}.insteadOf`, publicOpenCodeOrigin]);
    expect(yield* inspect()).toEqual(refused);
    expect(yield* allowed()).toBe(false);
    yield* write(["config", "--unset", `url.${other}.insteadOf`]);
    yield* write(["remote", "set-url", "origin", other]);
    expect(yield* inspect()).toEqual({
      isPublic: false,
      host: "github.com",
      repo: "example/another-repo",
    });
    yield* write(["remote", "set-url", "origin", "https://GitLab.COM/Example/Another-Repo.git"]);
    expect(yield* inspect()).toEqual({
      isPublic: false,
      host: "gitlab.com",
      repo: "example/another-repo",
    });
    yield* write(["remote", "set-url", "origin", "https://github.com:8443/example/another-repo"]);
    expect(yield* inspect()).toEqual(refused);
    yield* write(["remote", "set-url", "origin", publicOpenCodeOrigin]);

    yield* write([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "test",
    ]);
    yield* write(["worktree", "add", "--detach", worktree, "HEAD"]);
    expect(yield* inspect(worktree, true)).toEqual(accepted);
    expect(yield* allowed(worktree)).toBe(true);
    const subfolder = path.join(worktree, "subfolder");
    yield* fs.makeDirectory(subfolder);
    expect(yield* inspect(subfolder)).toEqual(accepted);
    expect(yield* inspect(subfolder, true)).toEqual(refused);
  }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it("restricts private OpenCode repo identities to github.com", () => {
  for (const valid of ["example/app", "github.com/example/app", "GitHub.COM/example/app"]) {
    expect(isValidOpenCodePrivateRepo(valid)).toBe(true);
    expect(qualifyOpenCodePrivateRepo(valid)).toBe("github.com/example/app");
  }
  expect(qualifyOpenCodePrivateRepo("Example/App", "GitHub.COM")).toBe("github.com/example/app");

  for (const invalid of [
    "gitlab.com/example/app",
    "git.example.com/example/app",
    "evil.example/example/app",
    "github.com.evil.example/example/app",
    "github.com/example/app.git",
  ]) {
    expect(isValidOpenCodePrivateRepo(invalid)).toBe(false);
    expect(qualifyOpenCodePrivateRepo(invalid)).toBeUndefined();
  }
  expect(qualifyOpenCodePrivateRepo("example/app", "gitlab.com")).toBeUndefined();
  expect(qualifyOpenCodePrivateRepo("example/app", "git.example.com")).toBeUndefined();
});
