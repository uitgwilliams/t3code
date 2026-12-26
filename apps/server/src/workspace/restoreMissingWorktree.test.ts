import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts";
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

it.effect("leaves what is at a thread's worktree path while its location is missing", () =>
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

    yield* fs.remove(drive, { recursive: true });
    yield* fs.rename(`${drive}-unplugged`, drive);
    yield* fs.remove(worktreePath, { recursive: true });
    yield* restoreThread;
    assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
  }).pipe(Effect.provide(layerTest)),
);
