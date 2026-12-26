import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeWorktreeRootGuard } from "../worktreeRootGuard.ts";
import * as LayoutCommandApprovals from "./LayoutCommandApprovals.ts";
import * as WorktreeRestore from "./restoreMissingWorktree.ts";
import * as TaskFolders from "./TaskFolders.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);
const layerRestore = WorktreeRestore.layerThreadWorktreeRestore.pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
  Layer.provideMerge(
    TaskFolders.layer.pipe(
      Layer.provide(
        Layer.mergeAll(TaskFolderStore.layer, ProjectionStore.layer, LayoutCommandApprovals.layer),
      ),
      Layer.provide(ManagedPolicy.layerTest()),
    ),
  ),
);

const layerTest = layerRestore.pipe(
  Layer.provideMerge(ProjectStore.layer),
  Layer.provideMerge(layerRealGit),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const registerProject = Effect.fn("WorktreeRestoreTest.registerProject")(function* (
  workspaceRoot: string,
) {
  const projectId = ProjectId.make(workspaceRoot);
  const projects = yield* ProjectStore.ProjectStoreV2;
  const at = "2026-03-24T00:00:00.000Z";
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    occurredAt: at,
    eventId: EventId.make(`project:${projectId}`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Workspace",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  return projectId;
});

it.effect("leaves leftovers and registration untouched while its location is missing (A-4)", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const workspaceRoot = path.join(baseDir, "project");
    const drive = path.join(baseDir, "drive");
    const worktreePath = path.join(drive, "project", "restore");
    const git = (...args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test.worktreeRestore", cwd: workspaceRoot, args });
    yield* fs.makeDirectory(workspaceRoot);
    yield* git("init", "-b", "main");
    yield* git("config", "user.name", "Test");
    yield* git("config", "user.email", "test@example.com");
    yield* git("commit", "--allow-empty", "-m", "base");
    const projectId = yield* registerProject(workspaceRoot);
    yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
      worktreesDirectory: drive,
    });
    yield* (yield* makeWorktreeRootGuard).claim(drive, drive);
    yield* git("worktree", "add", "-b", "feature/restore", worktreePath);
    yield* fs.rename(drive, `${drive}-unplugged`);
    // Only dependencies: a restore clears a folder like this before it checks out.
    const leftover = path.join(worktreePath, "node_modules", "left-pad");
    yield* fs.makeDirectory(leftover, { recursive: true });
    const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
    const restoreThread = restore.restore({
      id: ThreadId.make("restore"),
      projectId,
      worktreePath,
      branch: "feature/restore",
    });

    const refusal = yield* Effect.flip(restoreThread);

    assert.include(String(refusal.cause), "is not available");
    assert.isTrue(yield* fs.exists(leftover));
    assert.include((yield* git("worktree", "list", "--porcelain")).stdout, "feature/restore");

    yield* fs.remove(drive, { recursive: true });
    yield* fs.rename(`${drive}-unplugged`, drive);
    yield* fs.remove(worktreePath, { recursive: true });
    // B-5/B-6: a hand-deleted checkout in a custom folder keeps its old registration until pruned.
    const staleRefusal = yield* Effect.flip(restoreThread);
    assert.include(String(staleRefusal.cause), "git worktree prune");
    assert.include((yield* git("worktree", "list", "--porcelain")).stdout, "feature/restore");
    yield* git("worktree", "prune");
    yield* restoreThread;
    assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect.skipIf(!symlinksSupported)(
  "refuses before clearing leftovers when a repointed alias holds the marker elsewhere (A-1, A-4)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, worktreesDir } = yield* ServerConfig.ServerConfig;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const workspaceRoot = path.join(baseDir, "project");
      const oldMount = path.join(worktreesDir, "mount-a");
      const alias = path.join(baseDir, "alias-wt");
      const movedMount = path.join(baseDir, "mount-b");
      const worktreePath = path.join(oldMount, "restore");
      const git = (...args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.worktreeRestore.alias", cwd: workspaceRoot, args });
      yield* fs.makeDirectory(workspaceRoot);
      yield* git("init", "-b", "main");
      yield* git("config", "user.name", "Test");
      yield* git("config", "user.email", "test@example.com");
      yield* git("commit", "--allow-empty", "-m", "base");
      const projectId = yield* registerProject(workspaceRoot);

      // Drive mounted at worktreesDir/mount-a, configured via alias -> oldMount.
      yield* fs.makeDirectory(oldMount, { recursive: true });
      yield* fs.symlink(oldMount, alias);
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        worktreesDirectory: alias,
      });
      yield* (yield* makeWorktreeRootGuard).claim(path.join(alias, "restore"), alias);
      yield* git("worktree", "add", "-b", "feature/alias", worktreePath);

      // Move drive to mount-b and repoint alias -> mount-b; leave leftover at old physical path.
      yield* fs.rename(oldMount, movedMount);
      yield* fs.remove(alias);
      yield* fs.symlink(movedMount, alias);
      const leftover = path.join(worktreePath, "node_modules", "left-pad");
      yield* fs.makeDirectory(leftover, { recursive: true });

      const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
      const refusal = yield* restore
        .restore({
          id: ThreadId.make("restore-alias"),
          projectId,
          worktreePath,
          branch: "feature/alias",
        })
        .pipe(Effect.flip);

      assert.include(String(refusal.cause), "is not available");
      assert.isTrue(yield* fs.exists(leftover));
      assert.include((yield* git("worktree", "list", "--porcelain")).stdout, "feature/alias");
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect(
  "restores default worktrees in a mixed-root repo while keeping custom registrations and honoring an in-progress rebase (B-5, F-6, F-10)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, worktreesDir } = yield* ServerConfig.ServerConfig;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const workspaceRoot = path.join(baseDir, "project");
      const drive = path.join(baseDir, "custom-drive");
      const customPath = path.join(drive, "project", "custom");
      const defaultPath = path.join(worktreesDir, "project", "default-wt");
      const rebaseHolder = path.join(worktreesDir, "project", "rebase-holder");
      const rebaseTarget = path.join(worktreesDir, "project", "rebase-target");
      const git = (...args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.worktreeRestore.mixed", cwd: workspaceRoot, args });

      yield* fs.makeDirectory(workspaceRoot);
      yield* git("init", "-b", "main");
      yield* git("config", "user.name", "Test");
      yield* git("config", "user.email", "test@example.com");
      yield* fs.writeFileString(path.join(workspaceRoot, "file.txt"), "base\n");
      yield* git("add", "file.txt");
      yield* git("commit", "-m", "base");
      const projectId = yield* registerProject(workspaceRoot);
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        worktreesDirectory: drive,
      });
      yield* (yield* makeWorktreeRootGuard).claim(drive, drive);
      yield* git("worktree", "add", "-b", "feature/custom", customPath);
      yield* fs.rename(drive, `${drive}-unplugged`);

      // Mixed-root default restore: forgets only the default stale entry and recreates it.
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        worktreesDirectory: "",
      });
      yield* git("worktree", "add", "-b", "feature/default", defaultPath);
      yield* fs.remove(defaultPath, { recursive: true });
      const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
      yield* restore.restore({
        id: ThreadId.make("restore-default"),
        projectId,
        worktreePath: defaultPath,
        branch: "feature/default",
      });
      assert.isTrue(yield* fs.exists(path.join(defaultPath, ".git")));
      assert.include((yield* git("worktree", "list", "--porcelain")).stdout, "feature/custom");

      // Rebase in progress in another worktree: ordinary unforced add refuses (F-10, B-5).
      yield* git("worktree", "add", "-b", "feature/rebase", rebaseHolder);
      yield* fs.writeFileString(path.join(workspaceRoot, "file.txt"), "main-change\n");
      yield* git("commit", "-am", "main change");
      yield* fs.writeFileString(path.join(rebaseHolder, "file.txt"), "branch-change\n");
      yield* driver.execute({
        operation: "test.worktreeRestore.rebaseCommit",
        cwd: rebaseHolder,
        args: ["commit", "-am", "branch change"],
      });
      yield* driver.execute({
        operation: "test.worktreeRestore.rebaseStart",
        cwd: rebaseHolder,
        args: ["rebase", "main"],
        allowNonZeroExit: true,
      });
      // Give rebaseTarget a stale detached registration in the default folder before restoring.
      yield* git("worktree", "add", "--detach", rebaseTarget);
      yield* fs.remove(rebaseTarget, { recursive: true });
      yield* restore
        .restore({
          id: ThreadId.make("restore-rebase"),
          projectId,
          worktreePath: rebaseTarget,
          branch: "feature/rebase",
        })
        .pipe(Effect.flip);
      assert.isFalse(yield* fs.exists(rebaseTarget));
      assert.isTrue(yield* fs.exists(path.join(rebaseHolder, ".git")));
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);
