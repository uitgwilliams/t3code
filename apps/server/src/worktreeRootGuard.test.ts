import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { makeWorktreeRootGuard, WORKTREE_ROOT_MARKER } from "./worktreeRootGuard.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-root-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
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

  const create = (branch: string, worktreesDirectory = drive, target: string | null = null) =>
    driver
      .createWorktree(
        { cwd, path: target, refName: "main", newRefName: branch },
        { worktreesDirectory },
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
  run(({ fileSystem, drive, create, refused, unplug, plugIn, branches }) =>
    Effect.gen(function* () {
      // First use makes the folder.
      const first = yield* create("first");
      assert.isTrue(yield* fileSystem.exists(first));

      yield* unplug();
      yield* refused(create("second"));
      assert.isFalse(yield* fileSystem.exists(drive));
      yield* fileSystem.makeDirectory(drive);
      // Restoring a worktree names its path, and is refused the same way.
      yield* refused(create("second", drive, first));
      assert.deepStrictEqual(yield* fileSystem.readDirectory(drive), []);
      assert.notInclude(yield* branches, "second");

      yield* fileSystem.remove(drive);
      yield* plugIn();
      yield* create("second");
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

it.live.each([
  "a location only the policy sets",
  "settings that cannot be read",
  "a folder T3 never marked",
  "a folder another server marked",
] as const)("prune keeps worktrees that are missing from %s", (reason) =>
  run(({ fileSystem, path, parent, cwd, drive, git, saveSettings, registered }) =>
    Effect.gen(function* () {
      yield* git("worktree", "add", "-b", "kept-entry", path.join(drive, "checkout"));
      yield* fileSystem.remove(drive, { recursive: true });
      const policyPath = path.join(parent, "policy.json");
      if (reason === "a location only the policy sets") {
        yield* fileSystem.writeFileString(
          policyPath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: { worktreesDirectory: { value: drive, locked: true } },
          }),
        );
      } else if (reason === "settings that cannot be read") {
        yield* saveSettings('{ "worktreesDirectory": ');
      } else {
        yield* saveSettings(JSON.stringify({ worktreesDirectory: drive }));
        yield* fileSystem.makeDirectory(drive);
        yield* fileSystem.writeFileString(
          path.join(drive, reason === "a folder T3 never marked" ? "stray" : WORKTREE_ROOT_MARKER),
          "another-server",
        );
      }

      // The policy is read when the server starts.
      const started = yield* GitVcsDriver.make.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env:
                reason === "a location only the policy sets"
                  ? { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath }
                  : {},
            }),
          ),
        ),
      );
      yield* started.pruneWorktrees({ cwd });

      assert.include(yield* registered, "kept-entry");
    }),
  ),
);

it.live("keeps the registration when removing from a location that is not there", () =>
  run(({ fileSystem, driver, cwd, create, refused, unplug, plugIn, registered }) =>
    Effect.gen(function* () {
      const target = yield* create("mine");
      yield* unplug();

      yield* refused(driver.removeWorktree({ cwd, path: target, force: true }));
      assert.include(yield* registered, "refs/heads/mine");

      yield* plugIn();
      yield* driver.removeWorktree({ cwd, path: target, force: true });
      assert.isFalse(yield* fileSystem.exists(target));
      assert.notInclude(yield* registered, "refs/heads/mine");
    }),
  ),
);

it.live("removes nothing from a folder it never marked until a new worktree adopts it", () =>
  run(({ fileSystem, path, driver, cwd, drive, git, create, refused, saveSettings }) =>
    Effect.gen(function* () {
      const target = path.join(drive, "old");
      yield* git("worktree", "add", "-b", "old", target);
      yield* saveSettings(JSON.stringify({ worktreesDirectory: drive }));

      yield* refused(driver.removeWorktree({ cwd, path: target, force: true }));
      assert.isTrue(yield* fileSystem.exists(target));

      yield* create("new");
      yield* driver.removeWorktree({ cwd, path: target, force: true });
      assert.isFalse(yield* fileSystem.exists(target));
    }),
  ),
);

it.live("refuses a missing location inside the default folder", () =>
  run(({ fileSystem, path, config, create, refused, unplug, branches }) =>
    Effect.gen(function* () {
      const nested = path.join(config.worktreesDir, "mounted");
      yield* create("first", nested);
      yield* unplug(nested);

      yield* refused(create("second", nested));

      assert.isFalse(yield* fileSystem.exists(nested));
      assert.notInclude(yield* branches, "second");
    }),
  ),
);

it.live("prune keeps worktrees of a missing location inside one that is there", () =>
  run(({ fileSystem, path, driver, cwd, drive, create, saveSettings, unplug, registered }) =>
    Effect.gen(function* () {
      const nested = path.join(drive, "nested");
      const outer = yield* create("outer");
      yield* create("inner", nested);
      yield* saveSettings(JSON.stringify({ previousWorktreesDirectories: [drive, nested] }));
      yield* unplug(nested);
      yield* fileSystem.remove(outer, { recursive: true });

      yield* driver.pruneWorktrees({ cwd });

      const listed = yield* registered;
      assert.include(listed, "refs/heads/inner");
      assert.notInclude(listed, "refs/heads/outer");
    }),
  ),
);

it.live.skipIf(!symlinksSupported)("knows a missing location by another path to it", () =>
  run(({ fileSystem, path, parent, drive, create, refused, unplug, branches }) =>
    Effect.gen(function* () {
      const alias = path.join(parent, "alias");
      const root = path.join(drive, "worktrees");
      yield* fileSystem.makeDirectory(drive);
      yield* fileSystem.symlink(drive, alias);
      yield* create("first", path.join(alias, "worktrees"));
      yield* unplug(root);

      yield* refused(create("second", root));

      assert.isFalse(yield* fileSystem.exists(root));
      assert.notInclude(yield* branches, "second");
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

it.live("prune forgets only the default folder's worktrees while a location is missing", () =>
  run(({ fileSystem, driver, cwd, git, create, unplug, registered }) =>
    Effect.gen(function* () {
      yield* create("on-drive");
      const gone = yield* create("gone", "");
      const locked = yield* create("locked", "");
      yield* git("worktree", "lock", locked);
      yield* unplug();
      yield* fileSystem.remove(gone, { recursive: true });
      yield* fileSystem.remove(locked, { recursive: true });

      yield* driver.pruneWorktrees({ cwd });

      const listed = yield* registered;
      assert.include(listed, "refs/heads/on-drive");
      assert.include(listed, "refs/heads/locked");
      assert.notInclude(listed, "refs/heads/gone");
      // Restoring the worktree at its old path works again.
      yield* driver.createWorktree({ cwd, path: gone, refName: "gone" });
      assert.isTrue(yield* fileSystem.exists(gone));
    }),
  ),
);

it.live.each(["custom", "default"] as const)(
  "prune forgets a deleted worktree of a %s folder that is there",
  (folder) =>
    run(({ fileSystem, driver, cwd, drive, create, registered }) =>
      Effect.gen(function* () {
        const directory = folder === "custom" ? drive : "";
        const gone = yield* create("gone", directory);
        const emptied = yield* create("emptied", directory);
        yield* create("present", directory);
        yield* fileSystem.remove(gone, { recursive: true });
        yield* fileSystem.remove(emptied, { recursive: true });
        yield* fileSystem.makeDirectory(emptied);

        yield* driver.pruneWorktrees({ cwd });

        const listed = yield* registered;
        assert.notInclude(listed, "refs/heads/gone");
        assert.notInclude(listed, "refs/heads/emptied");
        assert.include(listed, "refs/heads/present");
      }),
    ),
);

it.live("adopts the marker another server places first", () =>
  run(({ fileSystem, path, drive }) =>
    Effect.gen(function* () {
      const marker = path.join(drive, WORKTREE_ROOT_MARKER);
      let halfWritten = false;
      const guard = yield* makeWorktreeRootGuard.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          writeFileString: (file, content, options) => {
            halfWritten ||= file === marker;
            return fileSystem.writeFileString(file, content, options);
          },
          link: (from, to) =>
            fileSystem
              .writeFileString(marker, "another-server")
              .pipe(Effect.andThen(fileSystem.link(from, to))),
        }),
      );

      yield* guard.claim(path.join(drive, "first"), drive);
      yield* guard.claim(path.join(drive, "second"), drive);

      assert.isFalse(halfWritten);
      assert.equal(yield* fileSystem.readFileString(marker), "another-server");
      assert.deepStrictEqual(yield* fileSystem.readDirectory(drive), [WORKTREE_ROOT_MARKER]);
    }),
  ),
);

it.live("asks to try again while another process holds the thread history", () =>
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

it.live("looks thread history up through its index", () =>
  run(({ config, create }) =>
    Effect.gen(function* () {
      yield* Layer.build(SqlitePersistence.layerFromPath(config.dbPath));
      const prepare = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* create("first");
      const lookup = prepare.mock.calls
        .map(([sql]) => sql)
        .find((sql) => sql.includes("orchestration_v2_projection_threads"));
      const database = new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true });
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all("a", "b");
      database.close();
      assert.include(
        JSON.stringify(plan),
        "SEARCH orchestration_v2_projection_threads USING COVERING INDEX orchestration_v2_projection_threads_worktree_path_key_idx",
      );
    }),
  ),
);
