// oxlint-disable effecttsgo/node-builtin-import -- Exercises Linux exchanges and crashes against real temporary Git worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import {
  privateCheckoutStatus,
  recoverPrivateWriteBack,
  writeBackPrivateOpenCode,
} from "./OpenCodePrivateWriteBack.ts";

const jobId = "12".repeat(16);
const hour = 3_600_000;
const epoch = 100 * hour;
const paths = ["first.ts", "src/nested/second.ts", "src/unclaimed.ts"] as const;
const gitEnv = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const enabled =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeChildProcess.spawnSync("/usr/bin/mv", ["--help"], { encoding: "utf8" }).stdout?.includes(
    "--exchange",
  );

function git(checkout: string, ...args: string[]) {
  return NodeChildProcess.execFileSync("/usr/bin/git", args, {
    cwd: checkout,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function temp() {
  const root = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "write-back-"),
  );
  return { root, [Symbol.dispose]: () => NodeFS.rmSync(root, { force: true, recursive: true }) };
}

function scenario(root: string, filePaths: ReadonlyArray<string> = paths) {
  const checkout = NodePath.join(root, "checkout");
  const work = NodePath.join(root, "work");
  NodeFS.mkdirSync(checkout);
  NodeFS.mkdirSync(work, { mode: 0o700 });
  git(checkout, "init", "-q");
  const write = (directory: string, path: string, content: string) => {
    const target = NodePath.join(directory, path);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content, { mode: 0o600 });
  };
  const exported = filePaths.map((path, index) => {
    write(checkout, path, `base ${index}`);
    const claimed = index < 2;
    write(work, path, claimed ? `job ${index}` : `base ${index}`);
    return {
      path,
      objectId: git(checkout, "hash-object", "--no-filters", path),
      sha256: NodeCrypto.createHash("sha256").update(`base ${index}`).digest("hex"),
      claimed,
    };
  });
  git(checkout, "add", ".");
  git(
    checkout,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=example@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  return {
    input: { jobId, checkout, work, baseCommit: git(checkout, "rev-parse", "HEAD"), exported },
    checkout,
    work,
    stage: NodePath.join(checkout, ".git", `t3-priv-${jobId}`),
    file: (index: number) => NodePath.join(checkout, filePaths[index]!),
    output: (index: number) => NodePath.join(work, filePaths[index]!),
  };
}

type Scenario = ReturnType<typeof scenario>;
const read = (path: string) => NodeFS.readFileSync(path, "utf8");
const hostBytes = (s: Scenario) => paths.map((_, index) => read(s.file(index)));
const base = ["base 0", "base 1", "base 2"];
const updated = ["job 0", "job 1", "base 2"];
const write = (s: Scenario, stillAllowed = () => Effect.succeed(true)) =>
  writeBackPrivateOpenCode({ ...s.input, stillAllowed });
const recover = (s: Scenario) => recoverPrivateWriteBack(s.input);
const status = (s: Scenario) => privateCheckoutStatus(s.checkout);
const fdCount = () => NodeFS.readdirSync("/proc/self/fd").length;

const expectRefusal = (effect: ReturnType<typeof write>) =>
  Effect.map(Effect.result(effect), (result) => {
    expect(result._tag === "Failure" ? result.failure.message : "accepted").toBe(
      "private-check-failed",
    );
  });

const statusProbe = `
const { runPromise } = await import(process.argv[2]);
const { privateCheckoutStatus } = await import(process.argv[1]);
console.log(await runPromise(privateCheckoutStatus(process.argv[3])));
`;

const childCode = `
import fs from "node:fs";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { input, stage, action, stop, time } = JSON.parse(fs.readFileSync(0, "utf8"));
const { runPromise, succeed } = await import(process.argv[2]);
const { privateCheckoutStatus, recoverPrivateWriteBack, writeBackPrivateOpenCode } = await import(process.argv[1]);
const host = input.checkout;
const first = host + "/first.ts";
const parent = host + "/src/nested";
const { execFileSync, spawnSync } = cp;
const { fstatSync, lstatSync, readFileSync, renameSync } = fs;
let steps = 0;
let exchanges = 0;
let flushedPending = false;
let displacedInode;
let peerStatus;
let skipSynced = false;
const synced = new Set();
const after = () => {
  if (++steps === stop) process.kill(process.pid, "SIGKILL");
};
if (time !== undefined) Date.now = () => time;
for (const name of ["mkdirSync", "fsyncSync", "renameSync", "unlinkSync", "rmdirSync"]) {
  const run = fs[name];
  fs[name] = (...args) => {
    const result = run(...args);
    if (name === "fsyncSync" && action === "recover-sync-skip") {
      synced.add(fs.readlinkSync("/proc/self/fd/" + args[0]));
    }
    if (name === "fsyncSync" && fs.readlinkSync("/proc/self/fd/" + args[0]) === stage &&
        fs.existsSync(stage + "/journal") && JSON.parse(readFileSync(stage + "/journal", "utf8")).state === "pending") {
      flushedPending = true;
    }
    after();
    return result;
  };
}
fs.renameSync = (from, to) => {
  renameSync(from, to);
  after();
  if (action === "commit-uncertain" && to.endsWith("/journal") &&
      JSON.parse(readFileSync(to, "utf8")).state === "retained") {
    throw new Error("commit sync failed");
  }
};
fs.readFileSync = (path, ...rest) => {
  if (action === "file-mount" && typeof path === "string" && path.startsWith("/proc/self/fdinfo/") &&
      fs.readlinkSync(path.replace("fdinfo", "fd")) === parent + "/second.ts") return "mnt_id: 99999999\\n";
  return readFileSync(path, ...rest);
};
fs.fstatSync = (fd, options) => {
  const stat = fstatSync(fd, options);
  if (action === "wrong-owner" && options?.bigint && fs.readlinkSync("/proc/self/fd/" + fd) === input.work + "/first.ts") {
    stat.uid += 1n;
  }
  return stat;
};
fs.lstatSync = (path, options) => {
  const stat = lstatSync(path, options);
  if (action.startsWith("read-race-") && options?.bigint && typeof path === "string" &&
      path.endsWith("/first.ts") && fs.realpathSync(path) === input.work + "/first.ts") {
    stat[action.slice("read-race-".length)] += 1n;
  }
  return stat;
};
cp.execFileSync = (exe, args, options) => {
  if (action === "git-config" && exe === "/usr/bin/git" && !args.includes("core.commitGraph=false"))
    throw new Error("commit graph enabled");
  return execFileSync(exe, args, options);
};
cp.spawnSync = (exe, args, options) => {
  if (exe === "/usr/bin/flock") {
    if (action === "write-shared" || action === "recover-shared" || action === "write-lock-timeout") {
      const held = fs.openSync(stage, "r");
      try {
        const stdio = ["ignore", "ignore", "ignore", held];
        if (spawnSync(exe, ["-s", "-n", "3"], { stdio }).status !== 0)
          throw new Error("test did not acquire the shared lock");
        if (action === "write-lock-timeout" || args.includes("-n")) return spawnSync(exe, args, options);
        // Hold the competing lock for part of the real flock timeout.
        const release = cp.spawn(process.execPath, ["-e",
          "setTimeout(() => process.exitCode = require('node:child_process').spawnSync('/usr/bin/flock', ['-u', '3'], {stdio: ['ignore', 'ignore', 'ignore', 3]}).status, 200)"
        ], { stdio });
        release.unref();
        return spawnSync(exe, args, options);
      } finally {
        fs.closeSync(held);
      }
    }
    const result = spawnSync(exe, args, options);
    if (result.status === 0 && action === "status-overlap") {
      const other = spawnSync(process.execPath, ["--input-type=module", "-e",
        ${JSON.stringify(statusProbe)}, ...process.argv.slice(1, 3), host
      ], { encoding: "utf8", timeout: 5000 });
      if (other.status !== 0) throw new Error("second status process failed");
      peerStatus = other.stdout.trim();
    }
    if (result.status === 0 && action.endsWith("-stage-disappears")) fs.rmdirSync(stage);
    if (result.status === 0 && action === "write-stage-replaced") {
      fs.renameSync(stage, stage + "-aside");
      fs.mkdirSync(stage, { mode: 0o700 });
    }
    return result;
  }
  if (exe !== "/usr/bin/mv") return spawnSync(exe, args, options);
  exchanges++;
  if (action === "recover-sync-skip" && exchanges === 1)
    skipSynced = synced.has(stage) && synced.has(parent);
  if (action.startsWith("rollback-") && exchanges === 2) {
    fs.writeFileSync(parent + "/second.ts", "new edit");
  }
  if (action.startsWith("rollback-") && exchanges === 4) {
    fs.unlinkSync(first);
    if (action === "rollback-oversize") fs.writeFileSync(first, Buffer.alloc(300 * 1024));
    if (action === "rollback-symlink") fs.symlinkSync(host + "/src/unclaimed.ts", first);
    if (action === "rollback-directory") fs.mkdirSync(first);
    if (action === "rollback-hardlink") fs.linkSync(host + "/src/unclaimed.ts", first);
    displacedInode = lstatSync(first, { bigint: true }).ino.toString();
  }
  if (action === "journal-order" && !flushedPending) throw new Error("exchange before journal flush");
  if (exchanges === 1 && action === "name") {
    fs.writeFileSync(host + "/incoming", "other edit");
    fs.renameSync(host + "/incoming", first);
  }
  if (exchanges === 1 && action === "symlink") {
    fs.unlinkSync(first);
    fs.symlinkSync(host + "/src/unclaimed.ts", first);
  }
  if (exchanges === 2 && action === "parent") {
    fs.renameSync(parent, host + "/aside");
    fs.mkdirSync(parent);
    fs.writeFileSync(parent + "/second.ts", "replacement");
  }
  const result = spawnSync(exe, args, options);
  after();
  if (action === "stop-first-exchange") process.kill(process.pid, "SIGKILL");
  if (exchanges === 1 && action === "blocked-rollback") {
    fs.writeFileSync(first, "edited checkout");
    fs.writeFileSync(stage + "/0", "edited original");
  }
  if (exchanges === 2 && action === "early-edit") fs.writeFileSync(stage + "/0", "editor");
  return result;
};
syncBuiltinESMExports();
try {
  if (action === "write-restrictive-umask") process.umask(0o777);
  const outcome = action.startsWith("status-") ? await runPromise(privateCheckoutStatus(host)) :
    action.startsWith("recover") ? await runPromise(recoverPrivateWriteBack(input)) :
    await runPromise(writeBackPrivateOpenCode({ ...input, stillAllowed: () => succeed(true) }));
  console.log(JSON.stringify({ steps, exchanges, outcome, peerStatus, skipSynced }));
} catch (error) {
  console.log(JSON.stringify({ steps, exchanges, error: error.message, displacedInode }));
}
`;

function child(s: Scenario, action: string, stop = 0, time = epoch) {
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      childCode,
      new URL("./OpenCodePrivateWriteBack.ts", import.meta.url).href,
      NodeModule.createRequire(import.meta.url).resolve("effect/Effect"),
    ],
    {
      input: JSON.stringify({ input: s.input, stage: s.stage, action, stop, time }),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  if (result.signal === "SIGKILL") return "killed";
  expect(result.error ?? result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as {
    steps: number;
    exchanges: number;
    outcome?: string;
    error?: string;
    displacedInode?: string;
  };
}

describe.skipIf(!enabled)("private OpenCode copy-back", () => {
  it.effect("refuses invalid directory descriptors before staging", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      for (const work of [-1, 0, 1, 2, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
        yield* expectRefusal(
          writeBackPrivateOpenCode({ ...s.input, work, stillAllowed: () => Effect.succeed(true) }),
        );
      }
      expect(NodeFS.existsSync(s.stage)).toBe(false);
      expect(hostBytes(s)).toEqual(["base 0", "base 1", "base 2"]);
    }),
  );

  it.effect("copies back from the pinned directory after its former path is replaced", () =>
    Effect.gen(function* () {
      using fixture = temp();
      using cleanup = new DisposableStack();
      const s = scenario(fixture.root);
      const work = NodeFS.openSync(s.work, NodeFS.constants.O_DIRECTORY);
      cleanup.defer(() => NodeFS.closeSync(work));
      NodeFS.renameSync(s.work, s.work + "-moved");
      NodeFS.mkdirSync(s.work);
      yield* expectRefusal(write(s));
      yield* writeBackPrivateOpenCode({
        ...s.input,
        work,
        stillAllowed: () => Effect.succeed(true),
      });
      expect(hostBytes(s)).toEqual(updated);
      expect(NodeFS.fstatSync(work).isDirectory()).toBe(true);
    }),
  );

  it.effect(
    "applies several nested claims in a linked worktree, keeps host mode, and hides the retained files from Git status",
    () =>
      Effect.gen(function* () {
        using fixture = temp();
        const original = scenario(fixture.root);
        const checkout = NodePath.join(fixture.root, "linked");
        git(
          original.checkout,
          "worktree",
          "add",
          "-q",
          "--detach",
          checkout,
          original.input.baseCommit,
        );
        const linked = {
          ...original,
          checkout,
          input: { ...original.input, checkout },
          stage: NodePath.join(
            git(checkout, "rev-parse", "--absolute-git-dir"),
            `t3-priv-${jobId}`,
          ),
          file: (index: number) => NodePath.join(checkout, paths[index]!),
        };
        NodeFS.chmodSync(linked.file(0), 0o751);
        NodeFS.chmodSync(linked.output(0), 0o644);
        const before = NodeFS.statSync(linked.file(0));
        yield* write(linked);
        expect(hostBytes(linked)).toEqual(updated);
        expect(NodeFS.statSync(linked.file(0)).mode & 0o777).toBe(0o751);
        expect(NodeFS.statSync(NodePath.join(linked.stage, "0")).ino).toBe(before.ino);
        expect(
          git(checkout, "status", "--porcelain=v1", "--untracked-files=all")
            .split("\n")
            .map((line) => line.trim()),
        ).toEqual(["M first.ts", "M src/nested/second.ts"]);
        expect(yield* status(linked)).toBe("clear");
      }),
  );

  const refusals: ReadonlyArray<readonly [string, (s: Scenario) => void]> = [
    ["edited unclaimed bytes", (s) => NodeFS.writeFileSync(s.output(2), "other")],
    ["edited unclaimed mode", (s) => NodeFS.chmodSync(s.output(2), 0o644)],
    ["added file", (s) => NodeFS.writeFileSync(NodePath.join(s.work, "added"), "other")],
    ["added empty directory", (s) => NodeFS.mkdirSync(NodePath.join(s.work, "added"))],
    ["removed claim", (s) => NodeFS.unlinkSync(s.output(0))],
    [
      "renamed unclaimed file",
      (s) => NodeFS.renameSync(s.output(2), NodePath.join(s.work, "unused")),
    ],
    ["invalid UTF-8", (s) => NodeFS.writeFileSync(s.output(0), Buffer.from([0xff]))],
    ["NUL byte", (s) => NodeFS.writeFileSync(s.output(0), "\0")],
    ["oversize output", (s) => NodeFS.writeFileSync(s.output(0), "a".repeat(256 * 1024 + 1))],
    ["linked output", (s) => NodeFS.linkSync(s.output(0), NodePath.join(s.checkout, "hardlink"))],
    ["linked host file", (s) => NodeFS.linkSync(s.file(0), NodePath.join(s.checkout, "hardlink"))],
    [
      "symlink output",
      (s) => {
        NodeFS.unlinkSync(s.output(0));
        NodeFS.symlinkSync(s.file(0), s.output(0));
      },
    ],
    [
      "symlink output parent",
      (s) => {
        const parent = NodePath.dirname(s.output(1));
        const outside = NodePath.join(s.checkout, "outside");
        NodeFS.renameSync(parent, outside);
        NodeFS.symlinkSync(outside, parent);
      },
    ],
    [
      "FIFO output",
      (s) => {
        NodeFS.unlinkSync(s.output(0));
        NodeChildProcess.execFileSync("/usr/bin/mkfifo", [s.output(0)]);
      },
    ],
    ["changed host bytes", (s) => NodeFS.writeFileSync(s.file(0), "user")],
    [
      "moved HEAD",
      (s) => {
        git(
          s.checkout,
          "-c",
          "user.name=Example",
          "-c",
          "user.email=example@example.invalid",
          "commit",
          "--allow-empty",
          "-qm",
          "moved",
        );
      },
    ],
  ];

  it.effect.each(refusals.map(([name, damage]) => ({ name, damage })))(
    "refuses $name without changing the checkout or reporting a path",
    ({ damage }) =>
      Effect.gen(function* () {
        using fixture = temp();
        const s = scenario(fixture.root);
        damage(s);
        const before = hostBytes(s);
        yield* expectRefusal(write(s));
        expect(hostBytes(s)).toEqual(before);
        expect(NodeFS.existsSync(s.stage)).toBe(false);
        expect(yield* status(s)).toBe("clear");
      }),
  );

  it.effect.each(["unsafe path", "bad claim flag", "wrong objectId", "wrong base digest"])(
    "refuses %s in the manifest",
    (kind) =>
      Effect.gen(function* () {
        using fixture = temp();
        const s = scenario(fixture.root);
        const entry = s.input.exported[0]!;
        if (kind === "unsafe path") Reflect.set(entry, "path", "../first.ts");
        if (kind === "bad claim flag") Reflect.set(entry, "claimed", "true");
        if (kind === "wrong objectId") entry.objectId = "f".repeat(40);
        if (kind === "wrong base digest") entry.sha256 = "f".repeat(64);
        yield* expectRefusal(write(s));
        expect(hostBytes(s)).toEqual(base);
        expect(NodeFS.existsSync(s.stage)).toBe(false);
      }),
  );

  it.effect("refuses a hidden path even when present in the base and export", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      for (const root of [s.checkout, s.work])
        NodeFS.renameSync(NodePath.join(root, "first.ts"), NodePath.join(root, ".first.ts"));
      git(s.checkout, "add", "-A");
      git(
        s.checkout,
        "-c",
        "user.name=Example",
        "-c",
        "user.email=example@example.invalid",
        "commit",
        "-qm",
        "rename",
      );
      s.input.baseCommit = git(s.checkout, "rev-parse", "HEAD");
      Reflect.set(s.input.exported[0]!, "path", ".first.ts");
      yield* expectRefusal(write(s));
      expect(read(NodePath.join(s.checkout, ".first.ts"))).toBe("base 0");
    }),
  );

  it.effect(
    "refuses changes to the host and manifest that agree but disagree with the Git tree",
    () =>
      Effect.gen(function* () {
        using fixture = temp();
        const s = scenario(fixture.root);
        const bytes = "alternative";
        NodeFS.writeFileSync(s.file(0), bytes);
        s.input.exported[0]!.objectId = git(s.checkout, "hash-object", "first.ts");
        s.input.exported[0]!.sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        yield* expectRefusal(write(s));
        expect(hostBytes(s)).toEqual([bytes, "base 1", "base 2"]);
      }),
  );

  it.effect.each(["false", "truthy", "throw", "die", "interrupt"])(
    "cleans a staged transaction on last-moment policy result %s",
    (kind) =>
      Effect.gen(function* () {
        using fixture = temp();
        const s = scenario(fixture.root);
        const before = fdCount();
        yield* expectRefusal(
          write(s, () => {
            expect(JSON.parse(read(NodePath.join(s.stage, "journal"))).state).toBe("pending");
            expect(hostBytes(s)).toEqual(base);
            if (kind === "throw") throw new Error(s.checkout);
            if (kind === "die") return Effect.die(s.checkout);
            if (kind === "interrupt") return Effect.interrupt;
            return Effect.succeed(kind === "truthy" ? JSON.parse("1") : false);
          }),
        );
        expect(hostBytes(s)).toEqual(base);
        expect(NodeFS.existsSync(s.stage)).toBe(false);
        expect(yield* status(s)).toBe("clear");
        expect(yield* recover(s)).toBe("clear");
        expect(fdCount()).toBe(before);
      }),
  );

  it.effect("closes descriptors on a malformed export", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      NodeFS.unlinkSync(s.output(0));
      const before = fdCount();
      yield* expectRefusal(write(s));
      expect(yield* status(s)).toBe("clear");
      expect(yield* recover(s)).toBe("clear");
      expect(fdCount()).toBe(before);
    }),
  );

  it.effect("closes descriptors and unlocks the stage after undoing a concurrent edit", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      yield* TestClock.setTime(epoch);
      const before = fdCount();
      yield* expectRefusal(
        write(s, () =>
          Effect.sync(() => {
            NodeFS.writeFileSync(s.file(1), "editor");
            return true;
          }),
        ),
      );
      expect(hostBytes(s)).toEqual(["base 0", "editor", "base 2"]);
      const afterUndo = yield* status(s);
      yield* TestClock.setTime(epoch + 24 * hour);
      const afterRecovery = yield* recover(s);
      expect({ afterUndo, afterRecovery, fds: fdCount() }).toEqual({
        afterUndo: "clear",
        afterRecovery: "clear",
        fds: before,
      });
    }),
  );

  it.effect("lock: two separate status processes can read the same stage", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      yield* write(s);
      expect(child(s, "status-overlap")).toMatchObject({ outcome: "clear", peerStatus: "clear" });
    }),
  );

  it("lock: copy-back and recovery wait for a shared reader", () => {
    using fixture = temp();
    const s = scenario(fixture.root);
    expect(child(s, "write-shared")).toMatchObject({ exchanges: 2 });
    expect(hostBytes(s)).toEqual(updated);
    expect(child(s, "recover-shared", 0, epoch + 24 * hour)).toMatchObject({ outcome: "clear" });
    expect(NodeFS.existsSync(s.stage)).toBe(false);
  });

  it.effect("lock: an exclusive holder blocks status and keeps recovery from pruning", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      yield* TestClock.setTime(epoch);
      yield* write(s);
      using handles = new DisposableStack();
      const fd = NodeFS.openSync(s.stage, "r");
      handles.defer(() => NodeFS.closeSync(fd));
      expect(
        NodeChildProcess.spawnSync("/usr/bin/flock", ["-x", "-n", "3"], {
          stdio: ["ignore", "ignore", "ignore", fd],
        }).status,
      ).toBe(0);
      yield* TestClock.setTime(epoch + 24 * hour);
      expect(yield* status(s)).toBe("blocked");
      expect(yield* recover(s)).toBe("keep");
      handles.dispose();
      expect(yield* recover(s)).toBe("clear");
    }),
  );

  it("lock: timing out removes the new empty stage", () => {
    using fixture = temp();
    const s = scenario(fixture.root);
    expect(child(s, "write-lock-timeout")).toMatchObject({
      error: "private-check-failed",
      exchanges: 0,
    });
    expect(NodeFS.existsSync(s.stage)).toBe(false);
    expect(hostBytes(s)).toEqual(base);
  });

  it.each(["status", "recover"])(
    "lock: %s handles a stage removed as it acquires the lock",
    (action) => {
      using fixture = temp();
      const s = scenario(fixture.root);
      NodeFS.mkdirSync(s.stage, { mode: 0o700 });
      expect(child(s, action + "-stage-disappears")).toMatchObject({ outcome: "clear" });
    },
  );

  it("lock: keeps a replacement directory when stage creation fails", () => {
    using fixture = temp();
    const s = scenario(fixture.root);
    expect(child(s, "write-stage-replaced")).toMatchObject({
      error: "private-check-failed",
      exchanges: 0,
    });
    expect(NodeFS.readdirSync(s.stage)).toEqual([]);
    expect(NodeFS.readdirSync(s.stage + "-aside")).toEqual([]);
    expect(hostBytes(s)).toEqual(base);
  });

  it.effect.each(["oversize", "symlink", "directory", "hardlink"])(
    "puts a concurrent %s back at its original inode during undo",
    (kind) =>
      Effect.gen(function* () {
        using fixture = temp();
        const s = scenario(fixture.root);
        const result = child(s, "rollback-" + kind);
        expect(result).toMatchObject({ error: "private-check-failed", exchanges: 5 });
        expect(NodeFS.lstatSync(s.file(0), { bigint: true }).ino.toString()).toBe(
          typeof result === "object" ? result.displacedInode : undefined,
        );
        expect(read(s.file(1))).toBe("new edit");
        expect(yield* status(s)).toBe("blocked");
        expect(yield* recover(s)).toBe("keep");
      }),
  );

  it("flushes both directories when recovery skips an entry already undone", () => {
    using fixture = temp();
    const s = scenario(fixture.root);
    expect(child(s, "stop-first-exchange")).toBe("killed");
    expect(child(s, "recover-sync-skip")).toMatchObject({ exchanges: 1, skipSynced: true });
    expect(hostBytes(s)).toEqual(base);
  });

  it.effect.each(["setgid", "restrictive umask"])("creates a 0700 stage with %s", (kind) =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      if (kind === "setgid") {
        NodeFS.chmodSync(NodePath.join(s.checkout, ".git"), 0o2755);
        yield* write(s);
      } else {
        expect(child(s, "write-restrictive-umask")).toMatchObject({ exchanges: 2 });
      }
      expect(NodeFS.statSync(s.stage).mode & 0o7777).toBe(0o700);
      expect(hostBytes(s)).toEqual(updated);
      expect(yield* status(s)).toBe("clear");
    }),
  );

  it.effect.each([
    ["Src/a.ts", "src/b.ts"],
    ["Src", "src/a.ts"],
    ["ß.ts", "ss.ts"],
    ["σ.ts", "ς.ts"],
    ["µ.ts", "μ.ts"],
    ["a\u009bb.ts", "other.ts"],
  ] as const)("refuses folded or control-character paths %j and %j", ([first, second]) =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root, [first, second, "src/nested/unclaimed.ts"]);
      yield* expectRefusal(write(s));
      expect(read(s.file(0))).toBe("base 0");
      expect(read(s.file(1))).toBe("base 1");
      expect(NodeFS.existsSync(s.stage)).toBe(false);
    }),
  );

  it.effect("accepts distinct nested names with a shared directory prefix", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root, ["Src/a.ts", "Src/nested/b.ts", "Src/nested/c.ts"]);
      yield* write(s);
      expect(hostBytes(s)).toEqual(updated);
      expect(yield* status(s)).toBe("clear");
    }),
  );

  it.effect("blocks a stage with a numbered slot outside its journal", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      yield* write(s);
      NodeFS.writeFileSync(NodePath.join(s.stage, "2"), "unexpected");
      expect(yield* status(s)).toBe("blocked");
    }),
  );

  it.each(["size", "mode", "nlink", "mtimeNs"])(
    "refuses when %s changes during a read",
    (field) => {
      using fixture = temp();
      const s = scenario(fixture.root);
      expect(child(s, "read-race-" + field)).toMatchObject({
        error: "private-check-failed",
        exchanges: 0,
      });
      expect(hostBytes(s)).toEqual(base);
    },
  );

  it("disables the repository commit graph in every Git query", () => {
    using fixture = temp();
    const s = scenario(fixture.root);
    expect(child(s, "git-config")).toMatchObject({ exchanges: 2 });
    expect(hostBytes(s)).toEqual(updated);
  });

  it.each(["name", "symlink", "parent", "early-edit", "file-mount", "wrong-owner"])(
    "preserves user bytes for %s at exchange time",
    (action) => {
      using fixture = temp();
      const s = scenario(fixture.root);
      const result = child(s, action);
      expect(result).toMatchObject({ error: "private-check-failed" });
      if (action === "symlink") {
        expect(NodeFS.readlinkSync(s.file(0))).toBe(s.file(2));
      } else if (action === "parent") {
        expect(read(NodePath.join(s.checkout, "aside/second.ts"))).toBe("base 1");
        expect(hostBytes(s)).toEqual(["base 0", "replacement", "base 2"]);
      } else if (action === "name") {
        expect(result).toMatchObject({ exchanges: 2 });
        expect(hostBytes(s)).toEqual(["other edit", "base 1", "base 2"]);
      } else if (action === "early-edit") {
        expect(hostBytes(s)).toEqual(["editor", "base 1", "base 2"]);
      } else {
        expect(hostBytes(s)).toEqual(base);
        expect(NodeFS.existsSync(s.stage)).toBe(false);
      }
    },
  );

  it("flushes the pending journal before touching the checkout", () => {
    using fixture = temp();
    const s = scenario(fixture.root);
    expect(child(s, "journal-order")).toMatchObject({ exchanges: 2 });
    expect(hostBytes(s)).toEqual(updated);
  });

  it.effect(
    "keeps the committed bytes when journal submission reports failure after publishing",
    () =>
      Effect.gen(function* () {
        using fixture = temp();
        const s = scenario(fixture.root);
        expect(child(s, "commit-uncertain")).toMatchObject({ error: "private-check-failed" });
        expect(hostBytes(s)).toEqual(updated);
        expect(yield* recover(s)).toBe("keep");
        expect(yield* status(s)).toBe("clear");
      }),
  );

  it.effect("blocks ambiguous rollback and preserves both edits", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      expect(child(s, "blocked-rollback")).toMatchObject({
        error: "private-check-failed",
        exchanges: 1,
      });
      expect(child(s, "recover")).toMatchObject({ outcome: "keep", exchanges: 0 });
      expect(yield* status(s)).toBe("blocked");
      expect(hostBytes(s)).toEqual(["edited checkout", "base 1", "base 2"]);
      expect(read(NodePath.join(s.stage, "0"))).toBe("edited original");
    }),
  );

  it.effect.skipIf(!NodeFS.existsSync("/dev/shm"))(
    "refuses a Git folder on a different mount before exchanging any claim",
    () =>
      Effect.gen(function* () {
        using fixture = temp();
        const s = scenario(fixture.root);
        const separate = NodeFS.mkdtempSync("/dev/shm/private-write-back-");
        try {
          const marker = NodePath.join(s.checkout, ".git");
          NodeFS.cpSync(marker, separate, { recursive: true });
          NodeFS.rmSync(marker, { recursive: true });
          NodeFS.writeFileSync(marker, `gitdir: ${separate}\n`);
          expect(git(s.checkout, "rev-parse", "--absolute-git-dir")).toBe(separate);
          yield* expectRefusal(write(s));
          expect(hostBytes(s)).toEqual(base);
          expect(NodeFS.existsSync(NodePath.join(separate, `t3-priv-${jobId}`))).toBe(false);
          expect(yield* status(s)).toBe("clear");
        } finally {
          NodeFS.rmSync(separate, { recursive: true });
        }
      }),
  );

  it.effect("reports a late editor save and keeps every displaced file even after 24 hours", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      const editor = NodeFS.openSync(s.file(1), "r+");
      try {
        const original = NodeFS.fstatSync(editor).ino;
        yield* write(s);
        expect(yield* recover(s)).toBe("keep");
        NodeFS.writeSync(editor, "editor");
        NodeFS.fsyncSync(editor);
        expect(NodeFS.statSync(NodePath.join(s.stage, "1")).ino).toBe(original);
        expect(read(NodePath.join(s.stage, "1"))).toBe("editor");
        expect(yield* status(s)).toBe("late-edit");
        yield* TestClock.setTime(epoch + 25 * hour);
        expect(yield* recover(s)).toBe("keep");
        expect(yield* status(s)).toBe("late-edit");
        expect(NodeFS.existsSync(NodePath.join(s.stage, "0"))).toBe(true);
        expect(read(NodePath.join(s.stage, "0"))).toBe("base 0");
        expect(hostBytes(s)).toEqual(updated);
      } finally {
        NodeFS.closeSync(editor);
      }
    }),
  );

  it.effect("retains unchanged files until exactly 24 hours and handles a future timestamp", () =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      const committed = epoch;
      yield* TestClock.setTime(committed);
      yield* write(s);
      for (const time of [committed - hour, committed + 24 * hour - 1]) {
        yield* TestClock.setTime(time);
        expect(yield* recover(s)).toBe("keep");
        expect(NodeFS.existsSync(NodePath.join(s.stage, "0"))).toBe(true);
      }
      yield* TestClock.setTime(committed + 24 * hour);
      expect(yield* recover(s)).toBe("clear");
      expect(yield* recover(s)).toBe("clear");
      expect(NodeFS.existsSync(s.stage)).toBe(false);
    }),
  );

  it.effect.each(["slot", "host"])("distinguishes a missing %s from a missing Git folder", (kind) =>
    Effect.gen(function* () {
      using fixture = temp();
      const s = scenario(fixture.root);
      expect(child(s, "stop-first-exchange")).toBe("killed");
      expect(read(s.file(0))).toBe("job 0");
      NodeFS.unlinkSync(kind === "slot" ? NodePath.join(s.stage, "0") : s.file(0));
      expect(yield* recover(s)).toBe("keep");
      expect(yield* status(s)).toBe("blocked");
      NodeFS.rmSync(NodePath.join(s.checkout, ".git"), { recursive: true });
      expect(yield* recover(s)).toBe("clear");
      expect(yield* status(s)).toBe("clear");
    }),
  );

  it.effect("recovers after each copy-back mutation, including immediate loss of the writer", () =>
    Effect.gen(function* () {
      for (let stop = 1; stop <= 50; stop++) {
        using fixture = temp();
        const s = scenario(fixture.root);
        const result = child(s, "write", stop);
        if (result !== "killed") {
          expect(result).not.toHaveProperty("error");
          expect(stop).toBe(result.steps + 1);
          expect(yield* status(s)).toBe("clear");
          return;
        }
        yield* recover(s);
        const outcome = hostBytes(s);
        expect(outcome).toEqual(outcome[0] === "base 0" ? base : updated);
        expect(yield* status(s)).toBe("clear");
        yield* recover(s);
        expect(hostBytes(s)).toEqual(outcome);
      }
      throw new Error("copy-back fault sweep did not reach completion");
    }),
  );

  it.effect.each(["undo", "prune"])("resumes recovery after each %s mutation", (action) =>
    Effect.gen(function* () {
      for (let stop = 1; stop <= 40; stop++) {
        using fixture = temp();
        const s = scenario(fixture.root);
        const future = epoch + 25 * hour;
        yield* TestClock.setTime(epoch);
        if (action === "undo") {
          const result = child(s, "write", 16);
          expect(result).toBe("killed");
          expect(JSON.parse(read(NodePath.join(s.stage, "journal"))).state).toBe("pending");
          expect(read(s.file(0))).toBe("job 0");
        } else {
          yield* write(s);
        }
        const result = child(s, "recover", stop, future);
        yield* TestClock.setTime(future);
        const expected = action === "undo" ? base : updated;
        if (result !== "killed") {
          expect(stop).toBe(result.steps + 1);
          expect(yield* status(s)).toBe("clear");
          expect(hostBytes(s)).toEqual(expected);
          return;
        }
        yield* recover(s);
        expect(yield* status(s)).toBe("clear");
        expect(hostBytes(s)).toEqual(expected);
      }
      throw new Error("recovery fault sweep did not reach completion");
    }),
  );
});
