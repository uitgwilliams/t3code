// oxlint-disable effecttsgo/node-builtin-import -- sets up SQLite thread-history fixtures and checks query plans.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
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
      ({
        fileSystem,
        path,
        config,
        parent,
        cwd,
        drive,
        create,
        refused,
        saveSettings,
        unplug,
        branches,
      }) =>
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
          const policyPath = path.join(parent, "policy.json");
          yield* fileSystem.writeFileString(
            policyPath,
            JSON.stringify({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: { worktreesDirectory: { value: drive, locked: true } },
            }),
          );
          yield* saveSettings("{}");
          const policyDriver = yield* GitVcsDriver.make.pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
              ),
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

it.live(
  "refuses core removal and pruning of missing custom checkouts, including mounted/empty-marker roots, while removing present ones (B-1, B-2, F-11)",
  () =>
    run(({ fileSystem, path, driver, cwd, drive, create, refused, unplug, plugIn, registered }) =>
      Effect.gen(function* () {
        const missing = yield* create("part-b-missing");
        const mounted = yield* create("part-b-mounted");
        const present = yield* create("part-b-present");

        // Unplugged drive: missing folder and empty mount point both refuse remove and prune.
        yield* unplug();
        const removeMsg = yield* refused(
          driver.removeWorktree({ cwd, path: missing, force: true }),
        );
        assert.include(removeMsg, "git worktree prune");
        assert.notInclude(removeMsg, WORKTREE_ROOT_CONFIRM);
        const pruneMsg = yield* refused(
          driver.pruneWorktrees({ cwd, path: missing, branch: "part-b-missing" }),
        );
        assert.include(pruneMsg, "git worktree prune");
        assert.include(yield* registered, "refs/heads/part-b-missing");

        // Empty mount point with an empty marker file never authorizes forgetting (F-11).
        yield* fileSystem.makeDirectory(missing, { recursive: true });
        yield* fileSystem.writeFileString(path.join(drive, WORKTREE_ROOT_MARKER), "");
        yield* refused(driver.removeWorktree({ cwd, path: missing, force: true }));
        yield* refused(driver.pruneWorktrees({ cwd, path: missing, branch: "part-b-missing" }));
        assert.include(yield* registered, "refs/heads/part-b-missing");

        // Reconnect drive: deleting a checkout by hand under a mounted, marked custom root
        // still refuses forgetting (B-1 dropped marker evidence for forgetting).
        yield* fileSystem.remove(drive, { recursive: true });
        yield* plugIn();
        yield* fileSystem.remove(mounted, { recursive: true });
        yield* refused(driver.removeWorktree({ cwd, path: mounted, force: true }));
        yield* refused(driver.pruneWorktrees({ cwd, path: mounted, branch: "part-b-mounted" }));
        assert.include(yield* registered, "refs/heads/part-b-mounted");

        // Near miss: an ordinary present checkout under a custom folder is still removed.
        yield* driver.removeWorktree({ cwd, path: present, force: true });
        assert.isFalse(yield* fileSystem.exists(present));
        assert.notInclude(yield* registered, "refs/heads/part-b-present");
      }),
    ),
);

it.live(
  "refuses pruning and removal under policy-only roots, broken settings, corrupt records, nested roots, and repointed aliases (F-1, F-3)",
  () =>
    run(
      ({
        fileSystem,
        path,
        config,
        parent,
        cwd,
        drive,
        driver,
        create,
        refused,
        saveSettings,
        unplug,
        registered,
      }) =>
        Effect.gen(function* () {
          // Nested custom folder inside default + sibling default checkout.
          const nested = path.join(config.worktreesDir, "nested-custom");
          const nestedCheckout = yield* create("nested-branch", nested);
          const defaultCheckout = yield* create("default-branch", "");
          yield* unplug(nested);
          yield* fileSystem.remove(defaultCheckout, { recursive: true });

          // Nested custom checkout refuses both removeWorktree and pruneWorktrees (F-3).
          yield* refused(driver.removeWorktree({ cwd, path: nestedCheckout, force: true }));
          yield* refused(
            driver.pruneWorktrees({ cwd, path: nestedCheckout, branch: "nested-branch" }),
          );
          assert.include(yield* registered, "refs/heads/nested-branch");

          // Broken settings fail closed even for a default-folder checkout (F-1).
          yield* saveSettings('{ "worktreesDirectory": ');
          yield* refused(driver.removeWorktree({ cwd, path: defaultCheckout, force: true }));
          yield* refused(
            driver.pruneWorktrees({ cwd, path: defaultCheckout, branch: "default-branch" }),
          );
          assert.include(yield* registered, "refs/heads/default-branch");

          // With readable settings, near miss: missing checkout in the default folder IS forgotten.
          yield* saveSettings("{}");
          yield* driver.pruneWorktrees({ cwd, path: defaultCheckout, branch: "default-branch" });
          assert.notInclude(yield* registered, "refs/heads/default-branch");
          assert.include(yield* registered, "refs/heads/nested-branch");

          // Repointed symlink alias: old physical path stays protected even when marker moved (F-3).
          if (symlinksSupported) {
            const oldMount = path.join(config.worktreesDir, "old-mount");
            const newMount = path.join(parent, "new-mount");
            const alias = path.join(parent, "alias-root");
            yield* fileSystem.makeDirectory(oldMount, { recursive: true });
            yield* fileSystem.symlink(oldMount, alias);
            const viaAlias = yield* create("alias-branch", alias);
            const physical = path.join(oldMount, path.relative(alias, viaAlias));
            yield* fileSystem.rename(oldMount, newMount);
            yield* fileSystem.remove(alias);
            yield* fileSystem.symlink(newMount, alias);
            yield* refused(driver.removeWorktree({ cwd, path: physical, force: true }));
            yield* refused(driver.pruneWorktrees({ cwd, path: physical, branch: "alias-branch" }));
            assert.include(yield* registered, "refs/heads/alias-branch");
          }

          // Policy-only custom root refuses pruning when unplugged (F-1).
          const policyPath = path.join(parent, "policy-prune.json");
          yield* fileSystem.writeFileString(
            policyPath,
            JSON.stringify({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: { worktreesDirectory: { value: drive, locked: true } },
            }),
          );
          const policyDriver = yield* GitVcsDriver.make.pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
              ),
            ),
          );
          const policyCreated = yield* policyDriver.createWorktree(
            { cwd, path: null, refName: "main", newRefName: "policy-prune" },
            { worktreesDirectory: drive },
          );
          yield* unplug(drive);
          yield* refused(
            policyDriver.pruneWorktrees({
              cwd,
              path: policyCreated.worktree.path,
              branch: "policy-prune",
            }),
          );
          assert.include(yield* registered, "refs/heads/policy-prune");

          // Corrupt record file fails closed even for default-folder removal/prune (F-1).
          const default2 = yield* create("default-corrupt", "");
          yield* fileSystem.remove(default2, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(config.stateDir, "worktree-roots", "bad-record"),
            "{corrupt",
          );
          yield* refused(driver.removeWorktree({ cwd, path: default2, force: true }));
          yield* refused(driver.pruneWorktrees({ cwd, path: default2, branch: "default-corrupt" }));
          assert.include(yield* registered, "refs/heads/default-corrupt");
        }),
    ),
);

it.live(
  "keeps malformed gitdir backlinks, locked entries, and reappearing folders untouched during targeted prune (B-3, F-9, F-13)",
  () =>
    run(({ fileSystem, path, config, cwd, drive, driver, git, create, registered }) =>
      Effect.gen(function* () {
        // Seed one known custom root so mixed-root targeted pruning is active.
        yield* create("custom-present", drive);

        // Malformed gitdir backlink: admin directory must survive pruning (F-9).
        const badPath = path.join(config.worktreesDir, "repo", "bad-link");
        yield* git("worktree", "add", "--detach", badPath);
        const badGitFile = (yield* fileSystem.readFileString(path.join(badPath, ".git"))).trim();
        const badAdmin = path.resolve(badPath, badGitFile.slice("gitdir: ".length));
        yield* fileSystem.writeFileString(
          path.join(badAdmin, "gitdir"),
          `${path.join(badPath, "not-a-gitfile")}\n`,
        );
        yield* fileSystem.remove(badPath, { recursive: true });
        yield* driver.pruneWorktrees({ cwd, path: badPath });
        assert.isTrue(yield* fileSystem.exists(badAdmin));

        // Locked missing entry in default folder: prune refuses and keeps registration (B-4, F-9).
        const lockedPath = yield* create("locked-default", "");
        yield* git("worktree", "lock", "--reason", "keep-entry", lockedPath);
        yield* fileSystem.remove(lockedPath, { recursive: true });
        const lockFailure = yield* driver
          .pruneWorktrees({ cwd, path: lockedPath, branch: "locked-default" })
          .pipe(Effect.flip);
        assert.include(lockFailure.message, "locked");
        assert.include(yield* registered, "refs/heads/locked-default");

        // Folder reappears after the initial absence check, before git worktree remove (B-3, F-13).
        const reappearing = yield* create("reappearing", "");
        const parked = `${reappearing}-parked`;
        yield* fileSystem.rename(reappearing, parked);
        let existsChecks = 0;
        const reappearingDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            exists: (target) => {
              if (target === reappearing) {
                existsChecks++;
                if (existsChecks === 2) {
                  return fileSystem
                    .rename(parked, reappearing)
                    .pipe(Effect.andThen(fileSystem.exists(target)));
                }
              }
              return fileSystem.exists(target);
            },
          }),
        );
        yield* reappearingDriver.pruneWorktrees({
          cwd,
          path: reappearing,
          branch: "reappearing",
        });
        assert.isAtLeast(existsChecks, 2);
        assert.isTrue(yield* fileSystem.exists(path.join(reappearing, ".git")));
        assert.include(yield* registered, "refs/heads/reappearing");
      }),
    ),
);

it.live("preserves default-only prune behavior without touching the database (F-6)", () =>
  run(({ fileSystem, path, config, cwd, driver, create, registered }) =>
    Effect.gen(function* () {
      const target = yield* create("default-only-prune", "");
      yield* fileSystem.remove(target, { recursive: true });
      yield* driver.pruneWorktrees({ cwd, path: target, branch: "default-only-prune" });
      assert.notInclude(yield* registered, "refs/heads/default-only-prune");
      assert.isFalse(yield* fileSystem.exists(path.join(config.stateDir, "worktree-roots")));
      assert.isFalse(yield* fileSystem.exists(config.dbPath));
    }),
  ),
);
