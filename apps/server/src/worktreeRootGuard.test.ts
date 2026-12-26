// oxlint-disable effecttsgo/node-builtin-import -- sets up SQLite thread-history fixtures, checkout cloner and checks query plans.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as CheckoutCloner from "./vcs/CheckoutCloner.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { makeWorktreeCheckoutCache } from "./vcs/worktreeCheckoutCache.ts";
import {
  makeWorktreeRootGuard,
  WORKTREE_ROOT_CONFIRM,
  WORKTREE_ROOT_MARKER,
} from "./worktreeRootGuard.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-root-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
);

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const parent = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-worktree-root-" }),
  );
  const cwd = path.join(parent, "repo");
  const drive = path.join(parent, "drive");
  const git = (...args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "worktree-root-test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* fileSystem.makeDirectory(cwd);
  yield* git("init", "-b", "main");
  yield* git("config", "user.email", "worktree-root@example.test");
  yield* git("config", "user.name", "Worktree root");
  yield* git("commit", "--allow-empty", "-m", "initial");

  const create = (
    branch: string,
    worktreesDirectory = drive,
    target: string | null = null,
    options?: GitVcsDriver.CreateWorktreeOptions,
  ) =>
    driver
      .createWorktree(
        { cwd, path: target, refName: "main", newRefName: branch },
        { worktreesDirectory, ...options },
      )
      .pipe(Effect.map((created) => created.worktree.path));
  const refused = <A, R>(effect: Effect.Effect<A, { readonly message: string }, R>) =>
    Effect.flip(effect).pipe(
      Effect.map((error) => {
        assert.include(error.message, "is not available");
        assert.include(error.message, "Settings → Worktrees");
        return error.message;
      }),
    );
  const saveSettings = (content: string) =>
    fileSystem
      .makeDirectory(path.dirname(config.settingsPath), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(config.settingsPath, content)));
  const unplug = (folder = drive) => fileSystem.rename(folder, `${folder}-unplugged`);
  const plugIn = (folder = drive) => fileSystem.rename(`${folder}-unplugged`, folder);
  const registered = git("worktree", "list", "--porcelain");
  const branches = git("branch", "--list", "--format=%(refname:short)").pipe(
    Effect.map((listed) => listed.split("\n")),
  );
  return {
    fileSystem,
    path,
    config,
    driver,
    parent,
    cwd,
    drive,
    git,
    create,
    refused,
    saveSettings,
    unplug,
    plugIn,
    registered,
    branches,
  };
});

const run = <A, E>(
  test: (
    context: Effect.Success<typeof fixture>,
  ) => Effect.Effect<A, E, Layer.Success<typeof layerTest> | Scope.Scope>,
) => fixture.pipe(Effect.flatMap(test), Effect.scoped, Effect.provide(layerTest));

it.live("refuses a worktrees folder that is missing or an empty mount point", () =>
  run(({ fileSystem, config, drive, create, refused, unplug, plugIn, branches, registered }) =>
    Effect.gen(function* () {
      const first = yield* create("first");
      assert.isTrue(yield* fileSystem.exists(first));

      yield* unplug();
      const missingMsg = yield* refused(create("second"));
      assert.include(missingMsg, WORKTREE_ROOT_CONFIRM);
      assert.isFalse(yield* fileSystem.exists(drive));
      assert.deepStrictEqual(yield* fileSystem.readDirectory(config.worktreesDir), []);
      assert.notInclude(yield* branches, "second");

      yield* fileSystem.makeDirectory(drive);
      yield* refused(create("second", drive, first));
      assert.deepStrictEqual(yield* fileSystem.readDirectory(drive), []);
      assert.notInclude(yield* branches, "second");
      assert.notInclude(yield* registered, "refs/heads/second");

      yield* fileSystem.remove(drive);
      yield* plugIn();
      yield* create("second");
    }),
  ),
);

it.live("default-only installs write no marker, no record, and touch no database", () =>
  run(({ fileSystem, path, config, create }) =>
    Effect.gen(function* () {
      const created = yield* create("default-only", "");
      assert.isTrue(yield* fileSystem.exists(created));
      assert.isFalse(
        yield* fileSystem.exists(path.join(config.worktreesDir, WORKTREE_ROOT_MARKER)),
      );
      assert.isFalse(yield* fileSystem.exists(path.join(config.stateDir, "worktree-roots")));
      assert.isFalse(yield* fileSystem.exists(config.dbPath));
    }),
  ),
);

it.live("adopts a folder used before the upgrade only while it still holds something", () =>
  run(({ fileSystem, path, config, drive, create, refused }) =>
    Effect.gen(function* () {
      const database = new NodeSqlite.DatabaseSync(config.dbPath);
      database.exec("CREATE TABLE orchestration_v2_projection_threads (payload_json TEXT)");
      database
        .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?)")
        .run(JSON.stringify({ worktreePath: path.join(drive, "a", "b") }));
      database.close();

      assert.include(yield* refused(create("upgraded")), "is missing");
      assert.isFalse(yield* fileSystem.exists(drive));
      yield* fileSystem.makeDirectory(drive);
      assert.include(yield* refused(create("upgraded")), "is empty");

      yield* fileSystem.makeDirectory(path.join(drive, "a"));
      yield* create("upgraded");
    }),
  ),
);

it.live.skipIf(!symlinksSupported)(
  "another alias of the same location never vouches for the target (A-1)",
  () =>
    run(({ fileSystem, path, parent, drive, create, refused, branches }) =>
      Effect.gen(function* () {
        const alias = path.join(parent, "alias");
        const alias2 = path.join(parent, "alias2");
        const moved = path.join(parent, "moved");
        yield* fileSystem.makeDirectory(drive);
        yield* fileSystem.symlink(drive, alias);
        yield* fileSystem.symlink(drive, alias2);
        const first = yield* create("first", alias);
        assert.isTrue(yield* fileSystem.exists(first));

        // Near miss: another alias pointing to the same mounted drive still works.
        const viaAlias2 = yield* create("same-drive", alias2);
        assert.isTrue(yield* fileSystem.exists(viaAlias2));

        // Remount the drive elsewhere and update the configured alias to follow it.
        yield* fileSystem.rename(drive, moved);
        yield* fileSystem.remove(alias);
        yield* fileSystem.symlink(moved, alias);

        // The old physical path and an alias still pointing there must be refused.
        yield* refused(create("old-physical", "", path.join(drive, "repo", "old-physical")));
        yield* refused(create("stale-alias", "", path.join(alias2, "repo", "stale-alias")));
        assert.isFalse(yield* fileSystem.exists(drive));
        assert.notInclude(yield* branches, "old-physical");
        assert.notInclude(yield* branches, "stale-alias");
      }),
    ),
);

it.live.skipIf(!symlinksSupported)("refuses a location that links to itself", () =>
  run(({ fileSystem, drive, create, refused }) =>
    Effect.gen(function* () {
      yield* fileSystem.symlink(drive, drive);
      yield* refused(create("first"));
    }),
  ),
);

it.live("checks the -2 collision path before creating a branch and rechecks before add (A-2)", () =>
  run(({ fileSystem, path, cwd, drive, create, refused, unplug, branches }) =>
    Effect.gen(function* () {
      const commonDir = yield* fileSystem.realPath(path.join(cwd, ".git"));
      const hash = NodeCrypto.createHash("sha256")
        .update(`${commonDir}\0collide`)
        .digest("hex")
        .slice(0, 16);
      const repoDir = path.join(drive, path.basename(cwd));
      const basePath = path.join(repoDir, `collide-${hash}`);
      const secondPath = `${basePath}-2`;

      // Base is occupied; -2 is a recorded nested custom folder whose drive is unplugged.
      yield* fileSystem.makeDirectory(basePath, { recursive: true });
      const guard = yield* makeWorktreeRootGuard;
      yield* guard.claim(drive, drive);
      yield* guard.claim(secondPath, secondPath);
      yield* unplug(secondPath);

      yield* refused(create("collide", drive));
      assert.isFalse(yield* fileSystem.exists(secondPath));
      assert.notInclude(yield* branches, "collide");

      // Drive lost after branch creation is caught right before git worktree add.
      yield* refused(
        create("lost-midway", drive, null, {
          progress: {
            onBranchCreated: () => unplug(drive).pipe(Effect.orDie),
          },
        }),
      );
      assert.isFalse(yield* fileSystem.exists(drive));
      assert.notInclude(yield* branches, "lost-midway");
    }),
  ),
);

it.live(
  "refuses an empty marker without adopting or overwriting it, and accepts the confirm file (A-3)",
  () =>
    run(({ fileSystem, path, config, drive, create, refused, branches }) =>
      Effect.gen(function* () {
        const marker = path.join(drive, WORKTREE_ROOT_MARKER);
        const confirm = path.join(drive, WORKTREE_ROOT_CONFIRM);
        yield* fileSystem.makeDirectory(drive);
        yield* fileSystem.writeFileString(marker, "");

        // Empty marker means another process is writing it: refuse with try-again, never overwrite.
        const emptyMsg = yield* refused(create("during-write"));
        assert.include(emptyMsg, "try again");
        assert.notInclude(emptyMsg, WORKTREE_ROOT_CONFIRM);
        assert.equal(yield* fileSystem.readFileString(marker), "");
        assert.notInclude(yield* branches, "during-write");
        assert.isFalse(yield* fileSystem.exists(path.join(config.stateDir, "worktree-roots")));

        // Even with a confirm file present, an empty marker is never overwritten.
        yield* fileSystem.writeFileString(confirm, "");
        assert.include(yield* refused(create("during-write-2")), "try again");
        assert.equal(yield* fileSystem.readFileString(marker), "");

        // Missing marker on a recorded root: refused, then accepted via empty confirm file.
        yield* fileSystem.remove(marker);
        yield* fileSystem.remove(confirm);
        yield* create("recorded");
        yield* fileSystem.remove(marker);
        assert.include(yield* refused(create("after-loss")), WORKTREE_ROOT_CONFIRM);
        yield* fileSystem.writeFileString(confirm, "");
        yield* create("after-loss");
        assert.isNotEmpty(yield* fileSystem.readFileString(marker));
        assert.isFalse(yield* fileSystem.exists(confirm));
      }),
    ),
);

it.live(
  "refuses another server's marker when thread history exists until confirmed (S-6, A-3)",
  () =>
    run(({ fileSystem, path, config, drive, create, refused, branches }) =>
      Effect.gen(function* () {
        const database = new NodeSqlite.DatabaseSync(config.dbPath);
        database.exec("CREATE TABLE orchestration_v2_projection_threads (payload_json TEXT)");
        database
          .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?)")
          .run(JSON.stringify({ worktreePath: path.join(drive, "a", "b") }));
        database.close();
        const marker = path.join(drive, WORKTREE_ROOT_MARKER);
        const confirm = path.join(drive, WORKTREE_ROOT_CONFIRM);
        yield* fileSystem.makeDirectory(drive);
        yield* fileSystem.writeFileString(marker, "another-server");

        const msg = yield* refused(create("mine"));
        assert.include(msg, "a different folder is in its place");
        assert.include(msg, WORKTREE_ROOT_CONFIRM);
        assert.equal(yield* fileSystem.readFileString(marker), "another-server");
        assert.notInclude(yield* branches, "mine");

        // Without thread history, two servers may share a folder directly.
        const shared = `${drive}-shared`;
        yield* fileSystem.makeDirectory(shared);
        yield* fileSystem.writeFileString(
          path.join(shared, WORKTREE_ROOT_MARKER),
          "another-server",
        );
        yield* create("shared", shared);

        // Separate confirm file adopts the existing foreign id without overwriting it.
        yield* fileSystem.writeFileString(confirm, "");
        yield* create("mine");
        assert.equal(yield* fileSystem.readFileString(marker), "another-server");
        assert.isFalse(yield* fileSystem.exists(confirm));
      }),
    ),
);

it.live("handles concurrent first use on hard-link and non-hard-link volumes (D-6, F-7)", () =>
  run(({ fileSystem, path, config, drive, refused }) =>
    Effect.gen(function* () {
      const marker = path.join(drive, WORKTREE_ROOT_MARKER);
      let directMarkerWrite = false;
      const hardLinkRace = yield* makeWorktreeRootGuard.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          writeFileString: (file, content, options) => {
            directMarkerWrite ||= file === marker;
            return fileSystem.writeFileString(file, content, options);
          },
          link: (from, to) =>
            fileSystem
              .writeFileString(marker, "winner-id")
              .pipe(Effect.andThen(fileSystem.link(from, to))),
        }),
      );
      yield* hardLinkRace.claim(path.join(drive, "first"), drive);
      assert.isFalse(directMarkerWrite);
      assert.equal(yield* fileSystem.readFileString(marker), "winner-id");

      // Volume without hard links: loser adopts a complete winner without overwriting it.
      const driveWx = `${drive}-wx`;
      const markerWx = path.join(driveWx, WORKTREE_ROOT_MARKER);
      const makeNoHardLinks = (raceEffect: Effect.Effect<void>) =>
        makeWorktreeRootGuard.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            link: (from) =>
              raceEffect.pipe(
                Effect.andThen(fileSystem.link(from, path.join(driveWx, "no-such-dir", "link"))),
              ),
          }),
        );
      const loserComplete = yield* makeNoHardLinks(
        fileSystem.writeFileString(markerWx, "wx-winner").pipe(Effect.orDie),
      );
      yield* loserComplete.claim(path.join(driveWx, "first"), driveWx);
      assert.equal(yield* fileSystem.readFileString(markerWx), "wx-winner");

      // Volume without hard links: if winner paused after creating 0-byte marker, loser refuses.
      const driveEmpty = `${drive}-wx-empty`;
      const markerEmpty = path.join(driveEmpty, WORKTREE_ROOT_MARKER);
      const loserMidWrite = yield* makeWorktreeRootGuard.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          link: (from) =>
            fileSystem
              .writeFileString(markerEmpty, "")
              .pipe(
                Effect.orDie,
                Effect.andThen(fileSystem.link(from, path.join(driveEmpty, "no-such-dir", "link"))),
              ),
        }),
      );
      assert.include(
        yield* refused(loserMidWrite.claim(path.join(driveEmpty, "first"), driveEmpty)),
        "try again",
      );
      assert.equal(yield* fileSystem.readFileString(markerEmpty), "");
      const records = yield* fileSystem.readDirectory(path.join(config.stateDir, "worktree-roots"));
      assert.lengthOf(records, 2);
    }),
  ),
);

it.live(
  "protects nested, policy-only, and recorded locations under unreadable settings or records (F-1, S-5)",
  () =>
    run(
      ({ fileSystem, path, config, cwd, drive, create, refused, saveSettings, unplug, branches }) =>
        Effect.gen(function* () {
          const nested = path.join(config.worktreesDir, "mounted");
          yield* create("first", nested);
          yield* unplug(nested);

          // Nested custom root refused even under default setting and broken settings JSON.
          yield* saveSettings('{ "worktreesDirectory": ');
          yield* refused(create("second", "", path.join(nested, "second")));
          assert.isFalse(yield* fileSystem.exists(nested));
          assert.notInclude(yield* branches, "second");

          // Near miss: the rest of the default folder still works when settings cannot be read.
          assert.isTrue(yield* fileSystem.exists(yield* create("default-ok", "")));

          // Policy-only root is enforced when unplugged.
          yield* saveSettings("{}");
          const policyDriver = yield* GitVcsDriver.make.pipe(
            Effect.provide(
              ManagedPolicy.layerTest({
                schemaVersion: 1,
                organization: "Example Corp",
                settings: { worktreesDirectory: { value: drive, locked: true } },
              }),
            ),
          );
          const made = yield* policyDriver.createWorktree(
            { cwd, path: null, refName: "main", newRefName: "policy-one" },
            { worktreesDirectory: drive },
          );
          assert.isTrue(yield* fileSystem.exists(made.worktree.path));
          yield* unplug(drive);
          yield* refused(
            policyDriver.createWorktree(
              {
                cwd,
                path: path.join(drive, "repo", "policy-two"),
                refName: "main",
                newRefName: "policy-two",
              },
              {},
            ),
          );

          // Corrupt record in recordsDir refuses everything, including default-folder creation.
          yield* fileSystem.writeFileString(
            path.join(config.stateDir, "worktree-roots", "corrupt-record"),
            "{not-json",
          );
          yield* refused(create("default-blocked", ""));
        }),
    ),
);

it.live("asks to try again while thread history is locked (D-7)", () =>
  run(({ config, create, refused }) =>
    Effect.gen(function* () {
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(config.dbPath)),
        (opened) => Effect.sync(() => opened.close()),
      );
      database.exec("CREATE TABLE orchestration_v2_projection_threads (payload_json TEXT)");
      database.exec("BEGIN EXCLUSIVE");
      assert.include(yield* refused(create("first")), "try again");
      database.exec("COMMIT");
      yield* create("first");
    }),
  ),
);

it.live("looks thread history up through its covering index (D-7)", () =>
  run(({ config }) =>
    Effect.gen(function* () {
      yield* Layer.build(SqlitePersistence.layerFromPath(config.dbPath));
      const database = new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true });
      try {
        const plan = database
          .prepare(
            `EXPLAIN QUERY PLAN SELECT 1 FROM orchestration_v2_projection_threads WHERE CASE WHEN json_valid(payload_json) THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/')) END >= ? AND CASE WHEN json_valid(payload_json) THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/')) END < ? LIMIT 1`,
          )
          .all("a/", "a0");
        assert.include(
          JSON.stringify(plan),
          "SEARCH orchestration_v2_projection_threads USING COVERING INDEX orchestration_v2_projection_threads_worktree_path_key_idx",
        );
      } finally {
        database.close();
      }
    }),
  ),
);

it.live("leaves removal and pruning behavior unchanged in Part A (A-5)", () =>
  run(({ driver, cwd, create, unplug, registered }) =>
    Effect.gen(function* () {
      const target = yield* create("part-a-remove");
      const pruned = yield* create("part-a-prune");
      yield* unplug();
      // Part A does not block removeWorktree or pruneWorktrees (deferred to Part B).
      yield* driver.removeWorktree({ cwd, path: target, force: true });
      yield* driver.pruneWorktrees({ cwd, path: pruned, branch: "part-a-prune" });
      const listed = yield* registered;
      assert.notInclude(listed, "refs/heads/part-a-remove");
      assert.notInclude(listed, "refs/heads/part-a-prune");
    }),
  ),
);

it.live(
  "refuses legacy adoption and confirmation when the folder is swapped before marker publication (F-2, R-1)",
  () =>
    run(({ fileSystem, path, config, drive, create, refused, branches }) =>
      Effect.gen(function* () {
        const database = new NodeSqlite.DatabaseSync(config.dbPath);
        database.exec("CREATE TABLE orchestration_v2_projection_threads (payload_json TEXT)");
        database
          .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?)")
          .run(JSON.stringify({ worktreePath: path.join(drive, "old", "wt") }));
        database.close();

        // Case A: legacy directory vanishes right before marker write / mkdir; guard must never recreate it.
        yield* fileSystem.makeDirectory(path.join(drive, "old"), { recursive: true });
        let swappedMissing = false;
        const swapOnWrite = (
          action: () => Effect.Effect<void, PlatformError.PlatformError>,
        ): FileSystem.FileSystem => ({
          ...fileSystem,
          makeDirectory: (target, options) =>
            (!swappedMissing && path.resolve(target) === path.resolve(drive)
              ? Effect.sync(() => {
                  swappedMissing = true;
                }).pipe(Effect.andThen(action()))
              : Effect.void
            ).pipe(Effect.andThen(fileSystem.makeDirectory(target, options))),
          writeFileString: (target, data, options) =>
            (!swappedMissing && path.resolve(path.dirname(target)) === path.resolve(drive)
              ? Effect.sync(() => {
                  swappedMissing = true;
                }).pipe(Effect.andThen(action()))
              : Effect.void
            ).pipe(Effect.andThen(fileSystem.writeFileString(target, data, options))),
        });
        const swapToMissing = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            swapOnWrite(() => fileSystem.rename(drive, `${drive}-gone`)),
          ),
        );
        yield* refused(swapToMissing.claim(path.join(drive, "repo", "a"), drive));
        assert.isTrue(swappedMissing);
        assert.isFalse(yield* fileSystem.exists(drive));
        assert.isFalse(yield* fileSystem.exists(path.join(config.stateDir, "worktree-roots")));

        // Case B: legacy directory is replaced by an empty directory before marker publication completes.
        yield* fileSystem.rename(`${drive}-gone`, drive);
        swappedMissing = false;
        const swapToReplacement = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            swapOnWrite(() =>
              fileSystem
                .rename(drive, `${drive}-orig`)
                .pipe(Effect.andThen(fileSystem.makeDirectory(drive))),
            ),
          ),
        );
        yield* refused(swapToReplacement.claim(path.join(drive, "repo", "b"), drive));
        assert.isTrue(swappedMissing);
        assert.isFalse(yield* fileSystem.exists(path.join(config.stateDir, "worktree-roots")));
        // Subsequent real Git driver invocation must still refuse and leave no branch.
        yield* refused(create("after-swap"));
        assert.notInclude(yield* branches, "after-swap");

        // Case C: confirmation file read on original folder, swapped before marker publish.
        yield* fileSystem.remove(drive, { recursive: true });
        yield* fileSystem.rename(`${drive}-orig`, drive);
        yield* create("recorded-first");
        yield* fileSystem.remove(path.join(drive, WORKTREE_ROOT_MARKER));
        const confirmFile = path.join(drive, WORKTREE_ROOT_CONFIRM);
        yield* fileSystem.writeFileString(confirmFile, "");
        swappedMissing = false;
        const swapAfterConfirm = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            swapOnWrite(() =>
              fileSystem
                .rename(drive, `${drive}-confirmed-orig`)
                .pipe(Effect.andThen(fileSystem.makeDirectory(drive))),
            ),
          ),
        );
        yield* refused(swapAfterConfirm.claim(path.join(drive, "repo", "c"), drive));
        assert.isTrue(swappedMissing);
        yield* refused(create("after-confirm-swap"));
        assert.notInclude(yield* branches, "after-confirm-swap");
      }),
    ),
);

it.live.skipIf(!symlinksSupported)(
  "refuses a descendant symlink pointing outside the marked location and refuses a symlinked marker (F-3, R-3)",
  () =>
    run(({ fileSystem, path, parent, cwd, drive, create, refused, branches }) =>
      Effect.gen(function* () {
        yield* create("initial-on-drive");
        const otherDisk = path.join(parent, "other-disk");
        const otherRepo = path.join(otherDisk, path.basename(cwd));
        yield* fileSystem.makeDirectory(otherRepo, { recursive: true });

        // Descendant symlink under marked drive pointing to another location.
        const driveRepo = path.join(drive, path.basename(cwd));
        yield* fileSystem.remove(driveRepo, { recursive: true });
        yield* fileSystem.symlink(otherRepo, driveRepo);

        yield* refused(create("detour-branch", drive));
        assert.notInclude(yield* branches, "detour-branch");
        assert.deepStrictEqual(yield* fileSystem.readDirectory(otherRepo), []);

        // Symlinked marker file on another custom root must be refused, never read through the link.
        const linkedMarkerDrive = path.join(parent, "linked-marker-drive");
        yield* fileSystem.makeDirectory(linkedMarkerDrive);
        yield* fileSystem.symlink(
          path.join(drive, WORKTREE_ROOT_MARKER),
          path.join(linkedMarkerDrive, WORKTREE_ROOT_MARKER),
        );
        yield* refused(create("symlink-marker-branch", linkedMarkerDrive));
        assert.notInclude(yield* branches, "symlink-marker-branch");
      }),
    ),
);

it.live(
  "rechecks location before checkout-cache parent mkdir and registration without falling back (F-4, R-2)",
  () =>
    run(({ fileSystem, path, config, cwd, drive, refused, unplug, branches }) =>
      Effect.gen(function* () {
        const cloner = (source: string, destination: string) =>
          Effect.try({
            try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
            catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
          });
        const baseDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(CheckoutCloner.CheckoutCloner, cloner),
        );
        const warmPath = (yield* baseDriver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "cache-seed" },
          { worktreesDirectory: drive, fastCheckout: false },
        )).worktree.path;
        const cache = (yield* makeWorktreeCheckoutCache({
          cacheDir: config.worktreeCheckoutCacheDir,
          execute: baseDriver.execute,
        }).pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, cloner)))!;
        yield* cache
          .build(warmPath, 0, "0")
          .pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, cloner));

        // Unplug the drive during cache bucket discovery, right before cache parent mkdir.
        let unpluggedBeforeMkdir = false;
        const cacheDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(CheckoutCloner.CheckoutCloner, cloner),
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            readDirectory: (target, options) =>
              fileSystem.readDirectory(target, options).pipe(
                Effect.tap(() =>
                  !unpluggedBeforeMkdir &&
                  path.resolve(target).startsWith(path.resolve(config.worktreeCheckoutCacheDir))
                    ? Effect.sync(() => {
                        unpluggedBeforeMkdir = true;
                      }).pipe(Effect.andThen(unplug()))
                    : Effect.void,
                ),
              ),
          }),
        );
        yield* refused(
          cacheDriver.createWorktree(
            { cwd, path: null, refName: "main", newRefName: "cache-unplugged" },
            { worktreesDirectory: drive, fastCheckout: true },
          ),
        );
        assert.isTrue(unpluggedBeforeMkdir);
        assert.isFalse(yield* fileSystem.exists(drive));
        assert.notInclude(yield* branches, "cache-unplugged");
      }),
    ),
);

it.live("rechecks location before stock git worktree add retry after delay (F-4, R-2)", () =>
  run(({ fileSystem, cwd, drive, create, refused, unplug, branches }) =>
    Effect.gen(function* () {
      yield* create("seed-for-retry");
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let worktreeAddCalls = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("worktree") &&
          command.args.includes("add") &&
          !command.args.includes("-h")
        ) {
          worktreeAddCalls += 1;
          if (worktreeAddCalls === 1) {
            return unplug().pipe(
              Effect.orDie,
              Effect.as({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: { [Symbol.toStringTag]: "Sink" } as never,
                stdout: Stream.empty,
                stderr: Stream.make(
                  new TextEncoder().encode(
                    "fatal: failed to read .git/worktrees/other/commondir: No such file or directory\n",
                  ),
                ),
                all: Stream.empty,
                getInputFd: () => ({ [Symbol.toStringTag]: "Sink" }) as never,
                getOutputFd: () => Stream.empty,
              } as unknown as ChildProcessSpawner.ChildProcessHandle),
            );
          }
        }
        return delegate.spawn(command);
      });
      const retryDriver = yield* GitVcsDriver.make.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* refused(
        retryDriver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "retry-unplugged" },
          { worktreesDirectory: drive },
        ),
      );
      assert.equal(worktreeAddCalls, 1);
      assert.isFalse(yield* fileSystem.exists(drive));
      assert.notInclude(yield* branches, "retry-unplugged");
    }),
  ),
);

it.live(
  "keeps a custom location differing only by letter case from default on macOS (F-5, R-4)",
  () =>
    run(({ fileSystem, path, config, parent, cwd, refused, unplug, branches }) =>
      Effect.gen(function* () {
        const lowerDefault = path.join(parent, "worktrees");
        const upperCustom = path.join(parent, "Worktrees");
        yield* fileSystem.makeDirectory(lowerDefault, { recursive: true });
        const darwinConfig = { ...config, worktreesDir: lowerDefault };
        const darwinDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(ServerConfig.ServerConfig, darwinConfig),
        );
        const created = yield* darwinDriver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "case-first" },
          { worktreesDirectory: upperCustom },
        );
        assert.isTrue(yield* fileSystem.exists(created.worktree.path));
        assert.isTrue(yield* fileSystem.exists(path.join(upperCustom, WORKTREE_ROOT_MARKER)));

        yield* unplug(upperCustom);
        yield* refused(
          darwinDriver.createWorktree(
            { cwd, path: null, refName: "main", newRefName: "case-second" },
            { worktreesDirectory: upperCustom },
          ),
        );
        assert.isFalse(yield* fileSystem.exists(upperCustom));
        assert.notInclude(yield* branches, "case-second");
      }),
    ),
);

it.live(
  "uses the running server's live managed policy under malformed settings without a second policy loader (F-9, R-8)",
  () =>
    run(({ fileSystem, path, config, parent, refused, saveSettings }) =>
      Effect.gen(function* () {
        const nested = path.join(config.worktreesDir, "managed-nested");
        const bogusPolicyPath = path.join(parent, "nonexistent-policy.json");
        yield* saveSettings('{ "worktreesDirectory": ');

        const liveLayer = ServerSettings.layer.pipe(
          Layer.provideMerge(
            ManagedPolicy.layerTest({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: { worktreesDirectory: { value: nested, locked: true } },
            }),
          ),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
        );
        const guard = yield* makeWorktreeRootGuard.pipe(
          Effect.provide(
            Layer.mergeAll(
              liveLayer,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { T3CODE_DEV_MANAGED_POLICY_PATH: bogusPolicyPath },
                }),
              ),
            ),
          ),
        );
        // Pre-marker, policy-only nested root with broken settings.json must refuse, not fall back to default.
        yield* refused(guard.claim(path.join(nested, "restore")));
        assert.isFalse(yield* fileSystem.exists(nested));
      }),
    ),
);

it.live("default-only worktree creation reads settings at most once (F-11, R-8)", () =>
  run(({ fileSystem, path, config, cwd, saveSettings }) =>
    Effect.gen(function* () {
      yield* saveSettings("{}");
      let settingsReads = 0;
      const countingDriver = yield* GitVcsDriver.make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (target, encoding) => {
            if (path.resolve(target) === path.resolve(config.settingsPath)) settingsReads += 1;
            return fileSystem.readFileString(target, encoding);
          },
        }),
      );
      const created = yield* countingDriver.createWorktree(
        { cwd, path: null, refName: "main", newRefName: "default-io" },
        { worktreesDirectory: "" },
      );
      assert.isTrue(yield* fileSystem.exists(created.worktree.path));
      assert.isAtMost(settingsReads, 1);
    }),
  ),
);

it.live(
  "removes an empty marker left by our own failed write and explains how to clear an abandoned one (F-12, R-9)",
  () =>
    run(({ fileSystem, path, drive, create, refused }) =>
      Effect.gen(function* () {
        const marker = path.join(drive, WORKTREE_ROOT_MARKER);
        yield* fileSystem.makeDirectory(drive);
        yield* fileSystem.writeFileString(marker, "");
        const emptyMsg = yield* refused(create("abandoned-empty"));
        assert.include(emptyMsg, "try again");
        assert.include(emptyMsg, WORKTREE_ROOT_MARKER);
        yield* fileSystem.remove(marker);

        // Simulate a volume without hard links where our wx fallback opens a 0-byte marker then fails.
        const failedGuard = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            link: (from) => fileSystem.link(from, path.join(drive, "no-such-dir", "link")),
            writeFileString: (target, content, options) => {
              if (path.resolve(target) === path.resolve(marker) && options?.flag === "wx") {
                return fileSystem.writeFileString(target, "").pipe(
                  Effect.andThen(
                    Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "writeFileString",
                        description: "ENOSPC",
                      }),
                    ),
                  ),
                );
              }
              return fileSystem.writeFileString(target, content, options);
            },
          }),
        );
        yield* refused(failedGuard.claim(path.join(drive, "repo", "x"), drive));
        assert.isFalse(yield* fileSystem.exists(marker));
      }),
    ),
);

it.live(
  "refuses if the folder or published marker changes between publish and record save, while concurrent first use succeeds (V-1, R-1)",
  () =>
    run(({ fileSystem, path, config, parent, drive, refused }) =>
      Effect.gen(function* () {
        const marker = path.join(drive, WORKTREE_ROOT_MARKER);
        const recordsDir = path.join(config.stateDir, "worktree-roots");

        // Case A: folder swapped with another folder carrying a foreign marker after publish and
        // after pre-read verification, right before readRegular reads the marker.
        let published = false;
        let swapped = false;
        const swapBeforeRead = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            link: (from, to) =>
              fileSystem.link(from, to).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (path.resolve(to) === path.resolve(marker)) published = true;
                  }),
                ),
              ),
            lstat: (target) =>
              (published && !swapped && path.resolve(target) === path.resolve(marker)
                ? Effect.sync(() => {
                    swapped = true;
                  }).pipe(
                    Effect.andThen(fileSystem.rename(drive, `${drive}-ours`)),
                    Effect.andThen(fileSystem.makeDirectory(drive)),
                    Effect.andThen(fileSystem.writeFileString(marker, "foreign-marker-id")),
                  )
                : Effect.void
              ).pipe(Effect.andThen(fileSystem.lstat(target))),
          }),
        );
        yield* refused(swapBeforeRead.claim(path.join(drive, "repo", "a"), drive));
        assert.isTrue(swapped);
        assert.isFalse(yield* fileSystem.exists(recordsDir));

        // Case B: same directory inode, but marker replaced after this call published its own id.
        const driveB = path.join(parent, "drive-replaced-marker");
        const markerB = path.join(driveB, WORKTREE_ROOT_MARKER);
        let publishedB = false;
        let replacedB = false;
        const replaceAfterPublish = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            link: (from, to) =>
              fileSystem.link(from, to).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (path.resolve(to) === path.resolve(markerB)) publishedB = true;
                  }),
                ),
              ),
            lstat: (target) =>
              (publishedB && !replacedB && path.resolve(target) === path.resolve(markerB)
                ? Effect.sync(() => {
                    replacedB = true;
                  }).pipe(
                    Effect.andThen(fileSystem.remove(markerB, { force: true })),
                    Effect.andThen(fileSystem.writeFileString(markerB, "unexpected-other-id")),
                  )
                : Effect.void
              ).pipe(Effect.andThen(fileSystem.lstat(target))),
          }),
        );
        yield* refused(replaceAfterPublish.claim(path.join(driveB, "repo", "b"), driveB));
        assert.isTrue(replacedB);
        assert.isFalse(yield* fileSystem.exists(recordsDir));

        // Near miss 1: two T3 processes racing to mark the same new folder both succeed.
        const sharedNew = path.join(parent, "drive-concurrent");
        const guard1 = yield* makeWorktreeRootGuard;
        const guard2 = yield* makeWorktreeRootGuard;
        yield* Effect.all(
          [
            guard1.claim(path.join(sharedNew, "repo", "p1"), sharedNew),
            guard2.claim(path.join(sharedNew, "repo", "p2"), sharedNew),
          ],
          { concurrency: "unbounded" },
        );
        assert.isNotEmpty(
          yield* fileSystem.readFileString(path.join(sharedNew, WORKTREE_ROOT_MARKER)),
        );

        // Near miss 2: ordinary first use still succeeds and records its marker.
        const fresh = path.join(parent, "drive-fresh");
        yield* guard1.claim(path.join(fresh, "repo", "ok"), fresh);
        assert.isNotEmpty(yield* fileSystem.readFileString(path.join(fresh, WORKTREE_ROOT_MARKER)));
      }),
    ),
);

it.live(
  "does not let a case-only custom root block or create folders on case-sensitive macOS while still handling case-insensitive volumes (V-2, R-4)",
  () =>
    run(({ fileSystem, path, config, parent, cwd, refused, saveSettings }) =>
      Effect.gen(function* () {
        const lowerDefault = path.join(parent, "worktrees");
        const upperCustom = path.join(parent, "Worktrees");
        const recordsDir = path.join(config.stateDir, "worktree-roots");
        yield* fileSystem.makeDirectory(lowerDefault, { recursive: true });
        yield* saveSettings(
          JSON.stringify({ worktreesDirectory: "", previousWorktreesDirectories: [upperCustom] }),
        );
        const darwinConfig = { ...config, worktreesDir: lowerDefault };
        const darwinDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(ServerConfig.ServerConfig, darwinConfig),
        );

        // Case-sensitive macOS: unused non-existent /p/Worktrees must not block or be created by default write.
        const def1 = yield* darwinDriver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "default-case-unused" },
          { worktreesDirectory: "" },
        );
        assert.isTrue(yield* fileSystem.exists(def1.worktree.path));
        assert.isFalse(yield* fileSystem.exists(upperCustom));
        assert.isFalse(yield* fileSystem.exists(recordsDir));

        // Once /p/Worktrees exists and is marked, switching back to default "" must still work.
        const cust1 = yield* darwinDriver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "custom-case-marked" },
          { worktreesDirectory: upperCustom },
        );
        assert.isTrue(yield* fileSystem.exists(cust1.worktree.path));
        const def2 = yield* darwinDriver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "default-after-marked-case" },
          { worktreesDirectory: "" },
        );
        assert.isTrue(yield* fileSystem.exists(def2.worktree.path));

        // Nothing is created before destination is known to belong there (neither default nor custom exists).
        const freshLower = path.join(parent, "uncreated-wt");
        const freshUpper = path.join(parent, "Uncreated-wt");
        const freshGuard = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(ServerConfig.ServerConfig, {
            ...config,
            worktreesDir: freshLower,
            stateDir: path.join(parent, "fresh-state"),
          }),
        );
        yield* refused(freshGuard.claim(path.join(freshLower, "repo", "wt"), "", [freshUpper]));
        assert.isFalse(yield* fileSystem.exists(freshUpper));
        assert.isFalse(
          yield* fileSystem.exists(path.join(parent, "fresh-state", "worktree-roots")),
        );

        // Near misses on a volume that ignores letter case:
        // map any casing of `ciRoot` onto one real directory so stat/realPath/reads share dev+ino.
        const ciBase = path.join(parent, "ci-vol");
        const ciCanonical = path.join(ciBase, "Worktrees");
        const ciLower = path.join(ciBase, "worktrees");
        yield* fileSystem.makeDirectory(ciBase, { recursive: true });
        const mapCi = (target: string) => {
          const resolved = path.resolve(target);
          const lowerPrefix = ciLower.toLowerCase();
          if (
            resolved.toLowerCase() === lowerPrefix ||
            resolved.toLowerCase().startsWith(`${lowerPrefix}${path.sep}`)
          ) {
            return `${ciCanonical}${resolved.slice(ciLower.length)}`;
          }
          return target;
        };
        const ciFs: FileSystem.FileSystem = {
          ...fileSystem,
          exists: (target) => fileSystem.exists(mapCi(target)),
          stat: (target) => fileSystem.stat(mapCi(target)),
          lstat: (target) => fileSystem.lstat(mapCi(target)),
          realPath: (target) => fileSystem.realPath(mapCi(target)),
          readDirectory: (target, options) => fileSystem.readDirectory(mapCi(target), options),
          readFileString: (target, encoding) => fileSystem.readFileString(mapCi(target), encoding),
          writeFileString: (target, data, options) =>
            fileSystem.writeFileString(mapCi(target), data, options),
          makeDirectory: (target, options) => fileSystem.makeDirectory(mapCi(target), options),
          link: (from, to) => fileSystem.link(mapCi(from), mapCi(to)),
          rename: (from, to) => fileSystem.rename(mapCi(from), mapCi(to)),
          remove: (target, options) => fileSystem.remove(mapCi(target), options),
        };
        const ciState = path.join(parent, "ci-state");
        const ciGuard = yield* makeWorktreeRootGuard.pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(FileSystem.FileSystem, ciFs),
          Effect.provideService(ServerConfig.ServerConfig, {
            ...config,
            stateDir: ciState,
            settingsPath: path.join(ciState, "settings.json"),
          }),
        );
        // Case-only spelling of the same mounted folder succeeds.
        yield* ciGuard.claim(path.join(ciCanonical, "repo", "a"), ciCanonical);
        yield* ciGuard.claim(path.join(ciLower, "repo", "b"), ciCanonical);

        // Missing drive with different case still refuses and creates nothing.
        yield* fileSystem.rename(ciCanonical, `${ciCanonical}-unplugged`);
        yield* refused(ciGuard.claim(path.join(ciLower, "repo", "c"), ""));
        assert.isFalse(yield* fileSystem.exists(ciCanonical));
        assert.isFalse(yield* fileSystem.exists(ciLower));
      }),
    ),
);

it.live(
  "rechecks location right before checkout-cache register when drive is lost after parent mkdir (V-5, R-2)",
  () =>
    run(({ fileSystem, path, config, cwd, drive, refused, unplug, branches }) =>
      Effect.gen(function* () {
        const cloner = (source: string, destination: string) =>
          Effect.try({
            try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
            catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
          });
        const baseDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(CheckoutCloner.CheckoutCloner, cloner),
        );
        const warmPath = (yield* baseDriver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "cache-seed-v5" },
          { worktreesDirectory: drive, fastCheckout: false },
        )).worktree.path;
        const cache = (yield* makeWorktreeCheckoutCache({
          cacheDir: config.worktreeCheckoutCacheDir,
          execute: baseDriver.execute,
        }).pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, cloner)))!;
        yield* cache
          .build(warmPath, 0, "0")
          .pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, cloner));

        const expectedParent = path.join(drive, path.basename(cwd));
        let unpluggedBeforeRegister = false;
        let registerCalls = 0;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("worktree") &&
            command.args.includes("add") &&
            command.args.includes("--no-checkout")
          ) {
            registerCalls += 1;
          }
          return delegate.spawn(command);
        });
        const cacheDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(CheckoutCloner.CheckoutCloner, cloner),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            stat: (target) =>
              fileSystem.stat(target).pipe(
                Effect.tap(() =>
                  !unpluggedBeforeRegister && path.resolve(target) === path.resolve(expectedParent)
                    ? Effect.sync(() => {
                        unpluggedBeforeRegister = true;
                      }).pipe(Effect.andThen(unplug()))
                    : Effect.void,
                ),
              ),
          }),
        );
        yield* refused(
          cacheDriver.createWorktree(
            { cwd, path: null, refName: "main", newRefName: "cache-lost-before-register" },
            { worktreesDirectory: drive, fastCheckout: true },
          ),
        );
        assert.isTrue(unpluggedBeforeRegister);
        assert.equal(registerCalls, 0);
        assert.isFalse(yield* fileSystem.exists(drive));
        assert.notInclude(yield* branches, "cache-lost-before-register");
      }),
    ),
);
