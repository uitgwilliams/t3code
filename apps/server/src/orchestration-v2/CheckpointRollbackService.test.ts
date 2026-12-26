import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeWorktreeRootGuard } from "../worktreeRootGuard.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  makeCheckpoint,
  makeCheckpointScope,
  makeRollbackAdapter,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
const DRIVER = ProviderDriverKind.make("codex");
const threadId = ThreadId.make("rollback-location");
const projectId = ProjectId.make("rollback-project");
const providerThreadId = ProviderThreadId.make("rollback-provider");
const providerSessionId = ProviderSessionId.make("rollback-session");
const instanceId = ProviderInstanceId.make("rollback-instance");
const checkpointId = CheckpointId.make("rollback-checkpoint");
const scopeId = CheckpointScopeId.make("rollback-scope");
const branch = "feature";

const makeRollbackLayer = (options: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly worktreesDirectory: string;
}) => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const serverConfigLayer = Layer.succeed(ServerConfig.ServerConfig, options.config);
  const vcsProcessLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const vcsLayer = Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(vcsProcessLayer));
  const gitDriverLayer = GitVcsDriver.layer.pipe(
    Layer.provide(serverConfigLayer),
    Layer.provide(NodeServices.layer),
  );
  const workflowLayer = GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(vcsLayer),
    Layer.provide(gitDriverLayer),
    Layer.provide(NodeServices.layer),
  );
  const checkpointStoreLayer = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(vcsLayer),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  const checkpointsLayer = Layer.fresh(CheckpointService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        NodeServices.layer,
        checkpointStoreLayer,
        workspaceFoldersTestLayer(),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-rollback-location" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeRollbackAdapter({ instanceId, driver: DRIVER }),
    ]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [instanceId]: { driver: DRIVER, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(NodeServices.layer));

  return Layer.mergeAll(
    NodeServices.layer,
    vcsProcessLayer,
    projectStoreLayer,
    runtimeLayer,
    checkpointsLayer,
    Layer.fresh(CheckpointRollbackService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          serverConfigLayer,
          ServerSettings.layerTest({ worktreesDirectory: options.worktreesDirectory }),
          ThreadCommandExecutor.layer,
          IdAllocator.layer,
          layerNoTaskFolders,
          workflowLayer,
          projectStoreLayer,
          runtimeLayer,
          checkpointsLayer,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

const seedThread = (workspaceRoot: string, worktreePath: string) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const modelSelection = { instanceId, model: "test" };
    const nodeId = NodeId.make("rollback-node-0");
    const scope = makeCheckpointScope(threadId, scopeId, NOW, {
      nodeId,
      providerThreadId,
      cwd: worktreePath,
    });
    yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
    const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make("seed:project"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(NOW),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Restore Project",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(NOW),
        updatedAt: DateTime.formatIso(NOW),
      },
    });
    yield* eventSink.write({
      events: [
        threadCreatedEvent(
          "seed:rollback:thread",
          makeThread(threadId, NOW, {
            projectId,
            providerInstanceId: instanceId,
            modelSelection,
            worktreePath,
            branch,
            activeProviderThreadId: providerThreadId,
          }),
        ),
        providerThreadUpdatedEvent(
          "seed:rollback:provider-thread",
          makeProviderThread(threadId, providerThreadId, NOW, {
            driver: DRIVER,
            providerInstanceId: instanceId,
            providerSessionId,
            nativeThreadRef: {
              driver: DRIVER,
              nativeId: "rollback-native-thread",
              strength: "strong",
            },
          }),
        ),
        checkpointScopeCreatedEvent("seed:rollback:scope", scope),
        checkpointCapturedEvent(
          "seed:rollback:checkpoint",
          makeCheckpoint(threadId, scopeId, 0, NOW, {
            id: checkpointId,
            nodeId,
            ref: baselineRef,
          }),
        ),
        runEvent(
          "seed:rollback:run",
          "run.created",
          makeRun(threadId, RunId.make("later-run"), NOW, {
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
          }),
        ),
      ],
    });
  });

it.effect("replaces nothing at a worktree's path while its location is missing (A-4)", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-rollback-location-" }),
    );
    const workspaceRoot = path.join(parent, "repo");
    const drive = path.join(parent, "drive");
    const worktreePath = path.join(drive, "repo", "feature");

    yield* Effect.gen(function* () {
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const git = (...args: ReadonlyArray<string>) =>
        vcsProcess.run({
          operation: "CheckpointRollbackService.test.git",
          command: "git",
          cwd: workspaceRoot,
          args,
        });
      yield* fs.makeDirectory(workspaceRoot);
      yield* git("init", "-b", "main");
      yield* git("config", "user.email", "rollback@example.test");
      yield* git("config", "user.name", "Rollback");
      yield* git("commit", "--allow-empty", "-m", "initial");
      yield* (yield* makeWorktreeRootGuard).claim(drive, drive);
      yield* git("worktree", "add", "-b", branch, worktreePath);
      yield* seedThread(workspaceRoot, worktreePath);
      yield* fs.rename(drive, `${drive}-unplugged`);
      const leftover = path.join(worktreePath, ".env.local");
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      yield* fs.writeFileString(leftover, "SECRET=1");

      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const refusal = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles: true })
        .pipe(Effect.flip);

      assert.include(String(refusal.cause), "is not available");
      assert.include(
        CheckpointRollbackService.rollbackFailureClientMessage(refusal),
        "Settings → Worktrees",
      );
      assert.equal(yield* fs.readFileString(leftover), "SECRET=1");
      assert.deepEqual(yield* fs.readDirectory(path.dirname(worktreePath)), ["feature"]);
      assert.include(
        (yield* git("worktree", "list", "--porcelain")).stdout,
        `branch refs/heads/${branch}`,
      );
    }).pipe(Effect.provide(makeRollbackLayer({ config, worktreesDirectory: drive })));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-rollback-location-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect.skipIf(!symlinksSupported)(
  "refuses rollback before setting aside a folder when a repointed alias holds the marker elsewhere (A-1, A-4)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-rollback-alias-" }),
      );
      const workspaceRoot = path.join(parent, "repo");
      const oldMount = path.join(config.worktreesDir, "mount-a");
      const alias = path.join(parent, "alias-wt");
      const movedMount = path.join(parent, "mount-b");
      const worktreePath = path.join(oldMount, "feature");

      yield* Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const git = (...args: ReadonlyArray<string>) =>
          vcsProcess.run({
            operation: "CheckpointRollbackService.test.alias",
            command: "git",
            cwd: workspaceRoot,
            args,
          });
        yield* fs.makeDirectory(workspaceRoot);
        yield* git("init", "-b", "main");
        yield* git("config", "user.email", "rollback@example.test");
        yield* git("config", "user.name", "Rollback");
        yield* git("commit", "--allow-empty", "-m", "initial");
        yield* fs.makeDirectory(oldMount, { recursive: true });
        yield* fs.symlink(oldMount, alias);
        yield* (yield* makeWorktreeRootGuard).claim(path.join(alias, "feature"), alias);
        yield* git("worktree", "add", "-b", branch, worktreePath);
        yield* seedThread(workspaceRoot, worktreePath);

        yield* fs.rename(oldMount, movedMount);
        yield* fs.remove(alias);
        yield* fs.symlink(movedMount, alias);
        const leftover = path.join(worktreePath, ".env.local");
        yield* fs.makeDirectory(worktreePath, { recursive: true });
        yield* fs.writeFileString(leftover, "SECRET=1");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const refusal = yield* service
          .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles: true })
          .pipe(Effect.flip);

        assert.include(String(refusal.cause), "is not available");
        assert.equal(yield* fs.readFileString(leftover), "SECRET=1");
        assert.deepEqual(yield* fs.readDirectory(path.dirname(worktreePath)), ["feature"]);
      }).pipe(Effect.provide(makeRollbackLayer({ config, worktreesDirectory: alias })));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-rollback-alias-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "refuses rollback restore when an old registration sits in a custom location until pruned (B-5, B-6)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-rollback-custom-stale-" }),
      );
      const workspaceRoot = path.join(parent, "repo");
      const drive = path.join(parent, "drive");
      const worktreePath = path.join(drive, "repo", "feature");

      yield* Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const git = (...args: ReadonlyArray<string>) =>
          vcsProcess.run({
            operation: "CheckpointRollbackService.test.stale",
            command: "git",
            cwd: workspaceRoot,
            args,
          });
        yield* fs.makeDirectory(workspaceRoot);
        yield* git("init", "-b", "main");
        yield* git("config", "user.email", "rollback@example.test");
        yield* git("config", "user.name", "Rollback");
        yield* git("commit", "--allow-empty", "-m", "initial");
        yield* (yield* makeWorktreeRootGuard).claim(drive, drive);
        yield* git("worktree", "add", "-b", branch, worktreePath);
        yield* seedThread(workspaceRoot, worktreePath);
        // Hand-delete the checkout while the custom drive is mounted and marked.
        yield* fs.remove(worktreePath, { recursive: true });

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const refusal = yield* service
          .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles: true })
          .pipe(Effect.flip);

        const clientMessage = CheckpointRollbackService.rollbackFailureClientMessage(refusal);
        assert.include(clientMessage, "Settings → Worktrees");
        assert.include(clientMessage, "git worktree prune");
        assert.include(
          (yield* git("worktree", "list", "--porcelain")).stdout,
          `branch refs/heads/${branch}`,
        );
      }).pipe(Effect.provide(makeRollbackLayer({ config, worktreesDirectory: drive })));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-rollback-custom-stale-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
