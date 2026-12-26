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
  run(({ fileSystem, path, parent, cwd, drive, git, refused, saveSettings, registered }) =>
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
      yield* refused(started.pruneWorktrees({ cwd, path: path.join(drive, "checkout") }));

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

it.live("forgets a missing checkout of a folder it never marked only once that is adopted", () =>
  run(({ fileSystem, path, driver, cwd, drive, git, create, refused, saveSettings, registered }) =>
    Effect.gen(function* () {
      const present = path.join(drive, "present");
      const missing = path.join(drive, "missing");
      yield* git("worktree", "add", "-b", "present", present);
      yield* git("worktree", "add", "-b", "missing", missing);
      yield* fileSystem.remove(missing, { recursive: true });
      yield* saveSettings(JSON.stringify({ worktreesDirectory: drive }));

      // A checkout that is there needs no other proof.
      yield* driver.removeWorktree({ cwd, path: present });
      assert.isFalse(yield* fileSystem.exists(present));
      yield* refused(driver.removeWorktree({ cwd, path: missing }));
      assert.include(yield* registered, "refs/heads/missing");

      yield* create("new");
      yield* driver.removeWorktree({ cwd, path: missing });
      assert.notInclude(yield* registered, "refs/heads/missing");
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

it.live("a marked location says nothing about a missing one inside it", () =>
  run(({ fileSystem, path, driver, cwd, drive, create, refused, unplug, registered }) =>
    Effect.gen(function* () {
      const nested = path.join(drive, "nested");
      const outer = yield* create("outer");
      const inner = yield* create("inner", nested);
      yield* unplug(nested);
      yield* fileSystem.remove(outer, { recursive: true });

      yield* refused(driver.removeWorktree({ cwd, path: inner }));
      yield* refused(driver.pruneWorktrees({ cwd, path: inner }));
      yield* driver.removeWorktree({ cwd, path: outer });

      const listed = yield* registered;
      assert.include(listed, "refs/heads/inner");
      assert.notInclude(listed, "refs/heads/outer");
    }),
  ),
);

it.live.skipIf(!symlinksSupported)(
  "keeps a registration when another path to its location now leads elsewhere",
  () =>
    run(({ fileSystem, path, driver, parent, cwd, drive, create, refused, registered }) =>
      Effect.gen(function* () {
        const alias = path.join(parent, "alias");
        const moved = path.join(parent, "moved");
        yield* fileSystem.makeDirectory(drive);
        yield* fileSystem.symlink(drive, alias);
        yield* create("mine", alias);
        const target = path.join(drive, path.relative(alias, yield* create("other", alias)));
        // The drive is mounted at a new place, and the alias follows it with the same marker.
        yield* fileSystem.rename(drive, moved);
        yield* fileSystem.remove(alias);
        yield* fileSystem.symlink(moved, alias);

        yield* refused(driver.removeWorktree({ cwd, path: target, force: true }));

        assert.include(yield* registered, "refs/heads/other");
        assert.isTrue(yield* fileSystem.exists(path.join(moved, path.relative(drive, target))));
      }),
    ),
);

it.live("keeps protecting recorded locations while the settings cannot be read", () =>
  run(({ fileSystem, path, config, driver, cwd, create, refused, saveSettings, unplug, ...rest }) =>
    Effect.gen(function* () {
      const nested = path.join(config.worktreesDir, "mounted");
      const target = yield* create("first", nested);
      yield* unplug(nested);
      yield* saveSettings('{ "worktreesDirectory": ');

      yield* refused(create("second", "", path.join(nested, "second")));
      yield* refused(driver.removeWorktree({ cwd, path: target, force: true }));

      assert.isFalse(yield* fileSystem.exists(nested));
      assert.notInclude(yield* rest.branches, "second");
      assert.include(yield* rest.registered, "refs/heads/first");
      // The rest of the default folder still works.
      assert.isTrue(yield* fileSystem.exists(yield* create("third", "")));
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

it.live("prune forgets only the worktree it is asked about once a location is known", () =>
  run(({ fileSystem, path, driver, cwd, git, create, refused, unplug, registered }) =>
    Effect.gen(function* () {
      const onDrive = yield* create("on-drive");
      const gone = yield* create("gone", "");
      const other = yield* create("other", "");
      const locked = yield* create("locked", "");
      const garbled = yield* create("garbled", "");
      yield* git("worktree", "lock", locked);
      const adminDir = (yield* fileSystem.readFileString(path.join(garbled, ".git")))
        .replace("gitdir:", "")
        .trim();
      yield* fileSystem.writeFileString(path.join(adminDir, "gitdir"), "not a worktree\n");
      yield* unplug();
      for (const folder of [gone, other, locked, garbled])
        yield* fileSystem.remove(folder, { recursive: true });

      yield* driver.pruneWorktrees({ cwd });
      const before = yield* registered;
      yield* refused(driver.pruneWorktrees({ cwd, path: onDrive }));
      yield* Effect.flip(driver.pruneWorktrees({ cwd, path: locked }));
      yield* driver.pruneWorktrees({ cwd, path: garbled }).pipe(Effect.ignore);
      assert.equal(yield* registered, before);
      assert.isTrue(yield* fileSystem.exists(adminDir));

      yield* driver.pruneWorktrees({ cwd, path: gone });
      const listed = yield* registered;
      assert.notInclude(listed, "refs/heads/gone");
      assert.include(listed, "refs/heads/other");
    }),
  ),
);

it.live.each([
  { state: "missing", restores: true },
  { state: "emptied", restores: true },
  { state: "locked", restores: false },
  { state: "checked out elsewhere", restores: false },
] as const)(
  "restores over the registration of a $state worktree: $restores",
  ({ state, restores }) =>
    run(({ fileSystem, driver, cwd, git, create, parent, path, registered }) =>
      Effect.gen(function* () {
        const target = yield* create("mine");
        yield* create("near");
        yield* fileSystem.remove(target, { recursive: true });
        if (state === "emptied") yield* fileSystem.makeDirectory(target);
        if (state === "locked") yield* git("worktree", "lock", target);
        if (state === "checked out elsewhere")
          yield* git("worktree", "add", "--force", path.join(parent, "elsewhere"), "mine");
        const restore = driver.createWorktree(
          { cwd, path: target, refName: "mine" },
          { replaceMissing: true },
        );

        yield* restores ? restore : Effect.flip(restore);

        assert.equal(yield* fileSystem.exists(path.join(target, ".git")), restores);
        assert.include(yield* registered, `worktree ${target}`);
        assert.include(yield* registered, "refs/heads/near");
      }),
    ),
);

it.live("prune forgets every deleted worktree while T3 only knows the default folder", () =>
  run(({ fileSystem, driver, cwd, create, registered }) =>
    Effect.gen(function* () {
      const gone = yield* create("gone", "");
      const emptied = yield* create("emptied", "");
      yield* create("present", "");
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

it.live("does not take another server's folder for the one its threads used", () =>
  run(({ fileSystem, path, config, drive, create, refused, branches }) =>
    Effect.gen(function* () {
      const database = new NodeSqlite.DatabaseSync(config.dbPath);
      database.exec("CREATE TABLE orchestration_v2_projection_threads (payload_json TEXT)");
      database
        .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?)")
        .run(JSON.stringify({ worktreePath: path.join(drive, "a", "b") }));
      database.close();
      const marker = path.join(drive, WORKTREE_ROOT_MARKER);
      yield* fileSystem.makeDirectory(drive);
      yield* fileSystem.writeFileString(marker, "another-server");

      assert.include(yield* refused(create("mine")), "a different folder is in its place");
      assert.equal(yield* fileSystem.readFileString(marker), "another-server");
      assert.notInclude(yield* branches, "mine");

      // Without a thread history there, two servers may share a folder.
      const shared = `${drive}-shared`;
      yield* fileSystem.makeDirectory(shared);
      yield* fileSystem.writeFileString(path.join(shared, WORKTREE_ROOT_MARKER), "another-server");
      yield* create("shared", shared);

      // The way out the message names.
      yield* fileSystem.writeFileString(marker, "");
      yield* create("mine");
    }),
  ),
);

it.live("does not replace another server's marker on a drive without hard links", () =>
  run(({ fileSystem, path, drive, refused }) =>
    Effect.gen(function* () {
      const marker = path.join(drive, WORKTREE_ROOT_MARKER);
      const noHardLinks = (first: Effect.Effect<void>) =>
        makeWorktreeRootGuard.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            link: (from) =>
              first.pipe(
                Effect.andThen(fileSystem.link(from, path.join(drive, "no-such-folder", "link"))),
              ),
          }),
        );
      const raced = yield* noHardLinks(
        fileSystem.writeFileString(marker, "another-server").pipe(Effect.orDie),
      );
      yield* refused(raced.claim(path.join(drive, "first"), drive));
      assert.equal(yield* fileSystem.readFileString(marker), "another-server");

      yield* fileSystem.remove(marker);
      const alone = yield* noHardLinks(Effect.void);
      yield* alone.claim(path.join(drive, "first"), drive);
      assert.isNotEmpty(yield* fileSystem.readFileString(marker));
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
      yield* create("default", "");
      assert.isEmpty(prepare.mock.calls);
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
