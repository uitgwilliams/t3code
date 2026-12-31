// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise real Linux descriptors, processes, and file modes.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import { afterEach, beforeEach, describe, expect, vi } from "vite-plus/test";

import { privateJobStore, type PrivateJobReconcile } from "./OpenCodePrivateJobFolder.ts";

type Identity = { pid: number; bootId: string; startTime: string };
type RecordOnDisk = {
  version: number;
  jobId: string;
  state: string;
  checkout: string;
  supervisor: Identity;
  folder?: { path: string; device: string; inode: string; birth: string };
  sandbox?: Identity;
};
const moduleUrl = new URL("./OpenCodePrivateJobFolder.ts", import.meta.url).href;
const clear: PrivateJobReconcile = () => Effect.succeed("clear");
const keep: PrivateJobReconcile = () => Effect.succeed("keep");
const run = Effect.runPromise;
const missing = (path: string) =>
  expect(NodeFSP.lstat(path)).rejects.toMatchObject({ code: "ENOENT" });

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("private OpenCode jobs", () => {
  let scratch: string;
  let state: string;
  let runtime: string;
  let checkout: string;
  let store: ReturnType<typeof privateJobStore>;
  const children = new Set<NodeChildProcess.ChildProcess>();

  beforeEach(async () => {
    scratch = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".private-job-test-"));
    state = NodePath.join(scratch, "state");
    runtime = NodePath.join(scratch, "runtime");
    checkout = NodePath.join(scratch, "example-checkout");
    await NodeFSP.mkdir(state, { mode: 0o700 });
    await NodeFSP.mkdir(runtime, { mode: 0o700 });
    vi.stubEnv("XDG_RUNTIME_DIR", runtime);
    store = privateJobStore(state);
  });

  afterEach(async () => {
    await Promise.all([...children].map(killChild));
    vi.unstubAllEnvs();
    await NodeFSP.rm(scratch, { force: true, recursive: true });
  });

  const recordPath = (id: string) => NodePath.join(state, `${id}.json`);
  const read = async (id: string): Promise<RecordOnDisk> =>
    JSON.parse(await NodeFSP.readFile(recordPath(id), "utf8"));
  const write = (record: RecordOnDisk) =>
    NodeFSP.writeFile(recordPath(record.jobId), JSON.stringify(record), { mode: 0o600 });
  const create = () => run(store.create(checkout));
  const makeDead = async (jobId: string) => {
    const record = await read(jobId);
    record.supervisor.startTime = "0";
    await write(record);
    return record;
  };
  const recover = (reconcile = clear) => run(store.recover(reconcile));
  const sandbox = async () => {
    const child = NodeChildProcess.spawn("/usr/bin/sleep", ["60"], { stdio: "ignore" });
    children.add(child);
    await NodeEvents.EventEmitter.once(child, "spawn");
    return child;
  };
  async function killChild(child: NodeChildProcess.ChildProcess) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    children.delete(child);
  }

  function launch(script: string, id = "") {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import fs from "node:fs/promises";
      import processes from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const { Effect } = await import(${JSON.stringify(import.meta.resolve("effect"))});
      const [state, checkout, id] = process.argv.slice(1);
      const load = async () => {
        syncBuiltinESMExports();
        const { privateJobStore } = await import(${JSON.stringify(moduleUrl)});
        return privateJobStore(state);
      };
      const checkpoint = async (text = "checkpoint") => {
        process.stdout.write(text);
        await new Promise(() => process.stdin.resume());
      };
      ${script}
    `,
        state,
        checkout,
        id,
      ],
      { stdio: ["pipe", "pipe", "pipe"], env: process.env },
    );
    children.add(child);
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (message: string) => {
      output += message;
    });
    child.stderr.setEncoding("utf8").on("data", (message: string) => {
      errors += message;
    });
    const exit = NodeEvents.EventEmitter.once(child, "close") as Promise<
      [number | null, NodeJS.Signals | null]
    >;
    const completed = async () => {
      const [code, signal] = await exit;
      expect({ code, signal, errors }).toEqual({ code: 0, signal: null, errors: "" });
      return output;
    };
    const atCheckpoint = async () => {
      const [message] = await Promise.race([
        output ? Promise.resolve([output]) : NodeEvents.EventEmitter.once(child.stdout, "data"),
        exit.then(() => {
          throw new Error(errors || "Child did not reach checkpoint");
        }),
      ]);
      expect(String(message)).toBe("checkpoint");
    };
    return { child, completed, atCheckpoint };
  }

  it("checks prerequisites and creates only a neutral 0700 layout and a 0600 record", async () => {
    await run(store.checkPrerequisites());
    const { jobId, path } = await create();
    expect(jobId).toMatch(/^[a-f0-9]{32}$/);
    expect(path).toBe(NodePath.join(runtime, `t3-priv-${jobId}`));
    expect((await NodeFSP.readdir(path)).sort()).toEqual(["private", "sockets", "work"]);
    for (const dir of [
      state,
      path,
      ...["private", "sockets", "work"].map((name) => NodePath.join(path, name)),
    ])
      expect((await NodeFSP.stat(dir)).mode & 0o7777).toBe(0o700);
    expect(await NodeFSP.readdir(state)).toEqual([`${jobId}.json`]);
    expect((await NodeFSP.stat(recordPath(jobId))).mode & 0o7777).toBe(0o600);
    expect(await read(jobId)).toMatchObject({
      jobId,
      checkout,
      state: "running",
      supervisor: { pid: process.pid },
    });
    expect(await read(jobId)).not.toHaveProperty("sandbox");
  });

  it.each(["link", "missing", "mode"] as const)(
    "refuses a %s runtime without a path in the error",
    async (kind) => {
      if (kind === "mode") await NodeFSP.chmod(runtime, 0o755);
      else {
        await NodeFSP.rmdir(runtime);
        if (kind === "link") await NodeFSP.symlink(state, runtime);
      }
      await expect(create()).rejects.toThrow(/^refused$/);
      await expect(run(store.checkPrerequisites())).rejects.toThrow(/^refused$/);
      expect(await NodeFSP.readdir(state)).toEqual([]);
    },
  );

  it("refuses state inside the runtime and refuses volatile state", async () => {
    const nested = await NodeFSP.mkdtemp(NodePath.join(runtime, "state-"));
    await expect(run(privateJobStore(nested).checkPrerequisites())).rejects.toThrow(/^refused$/);
    const volatile = await NodeFSP.mkdtemp("/dev/shm/private-job-test-");
    try {
      await expect(run(privateJobStore(volatile).checkPrerequisites())).rejects.toThrow(
        /^refused$/,
      );
    } finally {
      await NodeFSP.rmdir(volatile);
    }
  });

  it("refuses a runtime owned by another user", async () => {
    const worker = launch(`
      const open = fs.open;
      fs.open = async (path, ...args) => {
        const handle = await open(path, ...args);
        if (path === process.env.XDG_RUNTIME_DIR) {
          const stat = await handle.stat();
          stat.uid += 1;
          handle.stat = async () => stat;
        }
        return handle;
      };
      const store = await load();
      await assert.rejects(Effect.runPromise(store.checkPrerequisites()), /refused$/);
    `);
    await worker.completed();
    expect(await NodeFSP.readdir(state)).toEqual([]);
  });

  const states = ["running", "copying", "done", "failed"] as const;
  const allowed = new Set(["running:copying", "running:failed", "copying:done", "copying:failed"]);
  it.each(states.flatMap((from) => states.map((to) => [from, to] as const)))(
    "transition %s to %s",
    async (from, to) => {
      const { jobId } = await create();
      const original = await read(jobId);
      original.state = from;
      await write(original);
      const transition = run(store.transition(jobId, to));
      if (allowed.has(`${from}:${to}`)) {
        await transition;
        expect((await read(jobId)).state).toBe(to);
      } else {
        await expect(transition).rejects.toThrow(/^refused$/);
        expect(await read(jobId)).toEqual(original);
      }
    },
  );

  it("rejects copying by a different process, even when the recorded supervisor is alive", async () => {
    const { jobId } = await create();
    const worker = launch(
      `
      const store = await load();
      await assert.rejects(Effect.runPromise(store.transition(id, "copying")), /refused$/);
    `,
      jobId,
    );
    await worker.completed();
    expect((await read(jobId)).state).toBe("running");
  });

  it("unlinks a job symlink without following it", async () => {
    const job = await create();
    await NodeFSP.mkdir(checkout);
    await NodeFSP.writeFile(NodePath.join(checkout, "sentinel"), "untouched");
    await NodeFSP.symlink(checkout, NodePath.join(job.path, "work", "link"));
    await run(store.finish(job.jobId, clear));
    await missing(job.path);
    await missing(recordPath(job.jobId));
    expect(await NodeFSP.readFile(NodePath.join(checkout, "sentinel"), "utf8")).toBe("untouched");
  });

  it("wipes restrictive directories and leaves the other hard link intact", async () => {
    const job = await create();
    const sentinel = NodePath.join(scratch, "sentinel");
    await NodeFSP.writeFile(sentinel, "untouched", { mode: 0o600 });
    const work = NodePath.join(job.path, "work");
    const nested = NodePath.join(work, "nested");
    await NodeFSP.mkdir(nested);
    await NodeFSP.link(sentinel, NodePath.join(nested, "link"));
    await NodeFSP.chmod(nested, 0o000);
    await NodeFSP.chmod(work, 0o500);
    await run(store.finish(job.jobId, clear));
    await missing(job.path);
    expect(await NodeFSP.readFile(sentinel, "utf8")).toBe("untouched");
    expect((await NodeFSP.stat(sentinel)).mode & 0o7777).toBe(0o600);
    expect((await NodeFSP.stat(sentinel)).nlink).toBe(1);
  });

  it("keeps a replacement folder and the corresponding record", async () => {
    const job = await create();
    await makeDead(job.jobId);
    await NodeFSP.rename(job.path, `${job.path}.moved`);
    await NodeFSP.mkdir(job.path, { mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(job.path, "sentinel"), "untouched");
    await recover();
    expect(await NodeFSP.readFile(NodePath.join(job.path, "sentinel"), "utf8")).toBe("untouched");
    expect((await read(job.jobId)).state).toBe("failed");
  });

  it("does not authorize cleanup from a record symlink", async () => {
    const job = await create();
    await makeDead(job.jobId);
    const contents = NodePath.join(scratch, "outside-record");
    await NodeFSP.rename(recordPath(job.jobId), contents);
    await NodeFSP.symlink(contents, recordPath(job.jobId));
    const reconcile = vi.fn(clear);
    await recover(reconcile);
    expect(reconcile).not.toHaveBeenCalled();
    expect((await NodeFSP.stat(job.path)).isDirectory()).toBe(true);
    expect((await NodeFSP.lstat(recordPath(job.jobId))).isSymbolicLink()).toBe(true);
  });

  it("refuses to descend into a foreign mount even when the device is the same", async () => {
    const job = await create();
    await makeDead(job.jobId);
    const sentinel = NodePath.join(job.path, "work", "sentinel");
    await NodeFSP.writeFile(sentinel, "untouched");
    const worker = launch(
      `
      const readFile = fs.readFile;
      fs.readFile = async (path, ...args) => {
        const contents = await readFile(path, ...args);
        if (typeof path !== "string" || !path.startsWith("/proc/self/fdinfo/")) return contents;
        const target = await fs.readlink("/proc/self/fd/" + path.split("/").at(-1));
        return target.endsWith("/work") ? contents.replace(/mnt_id:\\s*\\d+/, "mnt_id: 4294967294") : contents;
      };
      const store = await load();
      await Effect.runPromise(store.recover(() => Effect.succeed("clear")));
    `,
      job.jobId,
    );
    await worker.completed();
    expect(await NodeFSP.readFile(sentinel, "utf8")).toBe("untouched");
    expect((await read(job.jobId)).state).toBe("failed");
  });

  it("marks failed before signalling the exact sandbox and reaps it before reconcile", async () => {
    const job = await create();
    const child = await sandbox();
    await run(store.registerSandbox(job.jobId, child.pid!));
    await expect(run(store.registerSandbox(job.jobId, child.pid!))).rejects.toThrow(/^refused$/);
    await makeDead(job.jobId);
    const exited = NodeEvents.EventEmitter.once(child, "exit");
    const calls: string[] = [];
    await recover((record) =>
      Effect.promise(async () => {
        calls.push(record.jobId);
        expect(record.checkout).toBe(checkout);
        expect((await read(job.jobId)).state).toBe("failed");
        await exited;
        expect(() => process.kill(child.pid!, 0)).toThrow();
        expect((await NodeFSP.stat(job.path)).isDirectory()).toBe(true);
        return "clear" as const;
      }),
    );
    expect(calls).toEqual([job.jobId]);
    expect(child.signalCode).toBe("SIGKILL");
    await missing(job.path);
    await missing(recordPath(job.jobId));
  });

  it.each(["startTime", "bootId"] as const)(
    "never signals a sandbox whose %s differs",
    async (field) => {
      const job = await create();
      const child = await sandbox();
      await run(store.registerSandbox(job.jobId, child.pid!));
      const record = await makeDead(job.jobId);
      const identity = record.sandbox!;
      if (field === "bootId") record.supervisor.bootId = "00000000-0000-0000-0000-000000000000";
      record.sandbox = {
        ...identity,
        [field]: field === "bootId" ? record.supervisor.bootId : "0",
      };
      await write(record);
      await recover();
      expect(() => process.kill(child.pid!, 0)).not.toThrow();
      await missing(recordPath(job.jobId));
    },
  );

  it("defers without reconciling or wiping when the stop helper times out", async () => {
    const job = await create();
    const child = await sandbox();
    await run(store.registerSandbox(job.jobId, child.pid!));
    await makeDead(job.jobId);
    const worker = launch(`
      const spawn = processes.spawn;
      processes.spawn = (program, args, ...options) =>
        program === "/usr/bin/python3" ? spawn("/usr/bin/sleep", ["60"], ...options) : spawn(program, args, ...options);
      const store = await load();
      await Effect.runPromise(store.recover(() => Effect.die("unexpected")));
    `);
    expect(await worker.completed()).toContain("deferred");
    expect((await read(job.jobId)).state).toBe("failed");
    expect((await NodeFSP.stat(job.path)).isDirectory()).toBe(true);
    expect(() => process.kill(child.pid!, 0)).not.toThrow();
    await recover();
    await missing(job.path);
  });

  it("recovers when a supervisor disappears during the proc stat read", async () => {
    const job = await create();
    const worker = launch(`
      const readFile = fs.readFile;
      fs.readFile = async (path, ...args) => {
        if (path === "/proc/${process.pid}/stat")
          throw Object.assign(new Error("process exited"), { code: "ESRCH" });
        return readFile(path, ...args);
      };
      const store = await load();
      await Effect.runPromise(store.recover(() => Effect.succeed("clear")));
    `);
    expect(await worker.completed()).toBe("");
    await missing(job.path);
    await missing(recordPath(job.jobId));
  });

  it.each(states)("never touches a live supervisor's %s record", async (state) => {
    const job = await create();
    const original = await read(job.jobId);
    original.state = state;
    await write(original);
    const reconcile = vi.fn(clear);
    await recover(reconcile);
    expect(reconcile).not.toHaveBeenCalled();
    expect(await read(job.jobId)).toEqual(original);
    expect((await NodeFSP.stat(job.path)).isDirectory()).toBe(true);
  });

  it.each(["done", "failed"] as const)(
    "reconciles a %s record without changing its state",
    async (terminal) => {
      const job = await create();
      if (terminal === "done") await run(store.transition(job.jobId, "copying"));
      await run(store.transition(job.jobId, terminal));
      await makeDead(job.jobId);
      const seen: string[] = [];
      await recover(() =>
        Effect.promise(async () => {
          seen.push((await read(job.jobId)).state);
          return "clear" as const;
        }),
      );
      expect(seen).toEqual([terminal]);
      await missing(recordPath(job.jobId));
    },
  );

  const retainingCallbacks: ReadonlyArray<[string, PrivateJobReconcile]> = [
    ["keep", keep],
    ["defect", () => Effect.die(new Error("private checkout"))],
    ["interruption", () => Effect.interrupt],
  ];
  it.each(retainingCallbacks)(
    "wipes but retains the record on reconcile %s",
    async (_, reconcile) => {
      const job = await create();
      await makeDead(job.jobId);
      await recover(reconcile);
      await missing(job.path);
      expect((await read(job.jobId)).state).toBe("failed");
      const retry = vi.fn(clear);
      await recover(retry);
      expect(retry).not.toHaveBeenCalled();
      expect((await read(job.jobId)).supervisor.pid).toBe(process.pid);
    },
  );

  it.effect(
    "wipes but retains the record when the recovery fiber is interrupted in reconcile",
    () =>
      Effect.gen(function* () {
        const job = yield* store.create(checkout);
        yield* Effect.promise(() => makeDead(job.jobId));
        const reached = Promise.withResolvers<void>();
        const recovery = yield* store
          .recover(() => Effect.sync(reached.resolve).pipe(Effect.andThen(Effect.never)))
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => reached.promise);
        yield* Fiber.interrupt(recovery);
        yield* Effect.promise(async () => missing(job.path));
        expect((yield* Effect.promise(() => read(job.jobId))).state).toBe("failed");
        yield* store.finish(job.jobId, clear);
        yield* Effect.promise(() => missing(recordPath(job.jobId)));
      }),
  );

  it("preserves malformed, unknown, invalid UTF-8 and wrong-mode records while processing a good one", async () => {
    const malformed = await create();
    const unknown = await create();
    const invalidUtf8 = await create();
    const duplicate = await create();
    const wrongMode = await create();
    const good = await create();
    for (const job of [malformed, unknown, invalidUtf8, duplicate, wrongMode, good])
      await makeDead(job.jobId);
    await NodeFSP.writeFile(recordPath(malformed.jobId), "{broken");
    await NodeFSP.writeFile(
      recordPath(unknown.jobId),
      JSON.stringify({ ...(await read(unknown.jobId)), version: 2 }),
    );
    const raw = await NodeFSP.readFile(recordPath(invalidUtf8.jobId));
    raw[raw.indexOf("example-checkout")] = 0xff;
    await NodeFSP.writeFile(recordPath(invalidUtf8.jobId), raw);
    const canonical = await NodeFSP.readFile(recordPath(duplicate.jobId), "utf8");
    await NodeFSP.writeFile(
      recordPath(duplicate.jobId),
      `{"state":"running",${canonical.slice(1)}`,
    );
    await NodeFSP.chmod(recordPath(wrongMode.jobId), 0o644);
    const warnings: unknown[] = [];
    const messages = Logger.layer([Logger.make(({ message }) => warnings.push(message))], {
      mergeWithExisting: false,
    });
    await run(store.recover(clear).pipe(Effect.provide(messages)));
    expect(warnings).toEqual(Array.from({ length: 5 }, () => ["invalid"]));
    for (const job of [malformed, unknown, invalidUtf8, duplicate, wrongMode]) {
      expect((await NodeFSP.stat(job.path)).isDirectory()).toBe(true);
      expect((await NodeFSP.stat(recordPath(job.jobId))).isFile()).toBe(true);
    }
    await missing(recordPath(good.jobId));
  });

  it("removes only safe pending files", async () => {
    const good = NodePath.join(state, `.${"1".repeat(32)}.pending`);
    const link = NodePath.join(state, `.${"2".repeat(32)}.pending`);
    const hardLink = NodePath.join(state, `.${"3".repeat(32)}.pending`);
    const malformedName = NodePath.join(state, ".other.pending");
    await NodeFSP.writeFile(good, "truncated");
    await NodeFSP.writeFile(malformedName, "untouched");
    await NodeFSP.link(malformedName, hardLink);
    await NodeFSP.symlink(malformedName, link);
    await recover();
    await missing(good);
    expect((await NodeFSP.lstat(link)).isSymbolicLink()).toBe(true);
    expect((await NodeFSP.stat(hardLink)).nlink).toBe(2);
  });

  it.each(["extra field", "unknown state", "creating", "invalid name", "hard link", "wrong owner"])(
    "keeps a record with %s",
    async (kind) => {
      const job = await create();
      const record = await makeDead(job.jobId);
      let path = recordPath(job.jobId);
      if (kind === "extra field")
        await NodeFSP.writeFile(path, JSON.stringify({ ...record, extra: true }));
      if (kind === "unknown state") await write({ ...record, state: "unknown" });
      if (kind === "creating") {
        const { folder: _, ...fields } = record;
        await write({ ...fields, state: "creating" });
      }
      if (kind === "invalid name") {
        const invalid = NodePath.join(state, "invalid.json");
        await NodeFSP.rename(path, invalid);
        path = invalid;
      }
      if (kind === "hard link") await NodeFSP.link(path, NodePath.join(scratch, "record"));
      const worker = launch(`
        const open = fs.open;
        fs.open = async (path, ...args) => {
          const handle = await open(path, ...args);
          if (${kind === "wrong owner"} && path.endsWith(".json")) {
            const stat = await handle.stat();
            stat.uid += 1;
            handle.stat = async () => stat;
          }
          return handle;
        };
        const store = await load();
        await Effect.runPromise(store.recover(() => Effect.die("unexpected reconcile")));
      `);
      expect(await worker.completed()).toMatch(/WARN.*invalid/);
      expect((await NodeFSP.stat(path)).isFile()).toBe(true);
      expect((await NodeFSP.stat(job.path)).isDirectory()).toBe(true);
    },
  );

  const fixedId = "a".repeat(32);
  const fixedRandomId = `
    const { default: crypto } = await import("node:crypto");
    crypto.randomBytes = () => Buffer.from(id, "hex");
  `;

  it.each(["empty", "with subfolders"])(
    "preserves an existing job directory that is %s",
    async (layout) => {
      const entry = NodePath.join(runtime, `t3-priv-${fixedId}`);
      await NodeFSP.mkdir(entry);
      const expected = layout === "empty" ? [] : ["private", "sockets", "work"];
      for (const name of expected) await NodeFSP.mkdir(NodePath.join(entry, name));
      const worker = launch(
        `
      ${fixedRandomId}
      const store = await load();
      await assert.rejects(Effect.runPromise(store.create(checkout)), /refused$/);
    `,
        fixedId,
      );
      await worker.completed();
      expect(await NodeFSP.readdir(state)).toEqual([]);
      const reconcile = vi.fn(clear);
      await recover(reconcile);
      expect(reconcile).not.toHaveBeenCalled();
      expect((await NodeFSP.readdir(entry)).sort()).toEqual(expected);
    },
  );

  it.each(["crash", "collision"])(
    "preserves a competing folder during an allocation %s",
    async (end) => {
      const worker = launch(
        `
      ${fixedRandomId}
      const crash = ${end === "crash"};
      const mkdir = fs.mkdir;
      fs.mkdir = async (path, ...args) => {
        if (path.endsWith("/.t3-priv-" + id + ".allocating")) {
          if (crash) await checkpoint();
          await mkdir(path.slice(0, path.lastIndexOf("/")) + "/t3-priv-" + id, { mode: 0o700 });
        }
        return mkdir(path, ...args);
      };
      const store = await load();
      const creating = Effect.runPromise(store.create(checkout));
      if (crash) await creating;
      else await assert.rejects(creating, /refused$/);
    `,
        fixedId,
      );
      const entry = NodePath.join(runtime, `t3-priv-${fixedId}`);
      if (end === "crash") {
        await worker.atCheckpoint();
        await NodeFSP.mkdir(entry);
        await killChild(worker.child);
      } else await worker.completed();
      await recover();
      expect(await NodeFSP.readdir(entry)).toEqual([]);
      expect(await NodeFSP.readdir(state)).toEqual([]);
    },
  );

  it.each(["pending", "draft", "identity", "layout", "running"])(
    "handles SIGKILL during allocation at %s",
    async (phase) => {
      const worker = launch(`
        const phase = ${JSON.stringify(phase)};
        const mkdir = fs.mkdir;
        fs.mkdir = async (path, ...args) => {
          await mkdir(path, ...args);
          if (phase === "draft" && path.endsWith(".allocating")) await checkpoint();
          if (phase === "layout" && path.endsWith("/sockets")) await checkpoint();
        };
        const rename = fs.rename;
        fs.rename = async (from, to) => {
          if (phase === "pending") await checkpoint();
          const { state, folder } = JSON.parse(await fs.readFile(from, "utf8"));
          await rename(from, to);
          if (phase === "identity" && folder.birth !== "0") await checkpoint();
          if (phase === "running" && state === "running") await checkpoint();
        };
        const store = await load();
        await Effect.runPromise(store.create(checkout));
      `);
      await worker.atCheckpoint();
      const files = await NodeFSP.readdir(state);
      if (phase === "pending")
        expect(files).toEqual([expect.stringMatching(/^\.[a-f0-9]{32}\.pending$/)]);
      else
        expect((await read(files[0]!.slice(0, -5))).state).toBe(
          phase === "running" ? "running" : "allocating",
        );
      const entries = await NodeFSP.readdir(runtime);
      expect(entries).toHaveLength(phase === "pending" ? 0 : 1);
      await killChild(worker.child);
      const reconcile = vi.fn(clear);
      const log = vi.fn();
      const logger = Logger.layer([Logger.make(log)], {
        mergeWithExisting: false,
      });
      await run(store.recover(reconcile).pipe(Effect.provide(logger)));
      expect(log).not.toHaveBeenCalled();
      expect(reconcile).toHaveBeenCalledTimes(phase === "running" ? 1 : 0);
      expect(await NodeFSP.readdir(runtime)).toEqual([]);
      expect(await NodeFSP.readdir(state)).toEqual([]);
      await run(store.finish((await create()).jobId, clear));
    },
  );

  it.each(["record", "identity", "layout"])(
    "cleans up allocation on an I/O error at %s",
    async (phase) => {
      const worker = launch(`
      const phase = ${JSON.stringify(phase)};
      const open = fs.open;
      let writes = 0;
      fs.open = async (path, ...args) => {
        if (typeof path === "string" && path.endsWith(".pending") && args[0] === "wx") {
          writes++;
          if ((writes === 1 && phase === "record") || (writes === 2 && phase === "identity"))
            throw Object.assign(new Error("record write"), { code: "EIO" });
        }
        return open(path, ...args);
      };
      const mkdir = fs.mkdir;
      fs.mkdir = async (path, ...args) => {
        if (phase === "layout" && path.endsWith("/sockets")) throw new Error("private path");
        return mkdir(path, ...args);
      };
      const store = await load();
      await assert.rejects(Effect.runPromise(store.create(checkout)), /refused$/);
    `);
      await worker.completed();
      expect(await NodeFSP.readdir(state)).toEqual([]);
      expect(await NodeFSP.readdir(runtime)).toEqual([]);
      await recover();
      expect(await NodeFSP.readdir(runtime)).toEqual([]);
    },
  );

  it.each(["same folder", "replacement"])(
    "preserves the running record when sync fails after rename with %s",
    async (kind) => {
      const worker = launch(
        `
        ${fixedRandomId}
        const open = fs.open;
        fs.open = async (path, ...args) => {
          const handle = await open(path, ...args);
          if (path !== state) return handle;
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            const record = JSON.parse(await fs.readFile(state + "/" + id + ".json", "utf8"));
            if (record.state !== "running") return sync();
            if (${kind === "replacement"}) {
              await fs.rename(record.folder.path, record.folder.path + ".moved");
              await fs.mkdir(record.folder.path);
            }
            throw new Error("sync failed");
          };
          return handle;
        };
        const store = await load();
        await assert.rejects(Effect.runPromise(store.create(checkout)), /refused$/);
      `,
        fixedId,
      );
      await worker.completed();
      const record = await read(fixedId);
      const entry = record.folder!.path;
      expect(record.state).toBe("running");
      expect((await NodeFSP.stat(entry)).isDirectory()).toBe(true);
      const reconcile = vi.fn(clear);
      await recover(reconcile);
      expect(reconcile).toHaveBeenCalledOnce();
      if (kind === "replacement") {
        expect(await NodeFSP.readdir(entry)).toEqual([]);
        expect((await read(fixedId)).state).toBe("failed");
      } else {
        await missing(entry);
        await missing(recordPath(fixedId));
      }
    },
  );

  it.each(["failed", "stopped", "reconciled", "wiped", "deleted"])(
    "resumes recovery after SIGKILL at %s",
    async (phase) => {
      const job = await create();
      const child = await sandbox();
      await run(store.registerSandbox(job.jobId, child.pid!));
      await makeDead(job.jobId);
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      const worker = launch(
        `
        const phase = ${JSON.stringify(phase)};
        const rmdir = fs.rmdir;
        fs.rmdir = async (...args) => {
          if (phase === "reconciled") await checkpoint();
          return rmdir(...args);
        };
        const open = fs.open;
        fs.open = async (path, ...args) => {
          const handle = await open(path, ...args);
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            await sync();
            if (path === process.env.XDG_RUNTIME_DIR && phase === "wiped") await checkpoint();
            if (path === state) {
              const exists = (await fs.readdir(state)).includes(id + ".json");
              if ((exists && phase === "failed") || (!exists && phase === "deleted")) await checkpoint();
            }
          };
          return handle;
        };
        const store = await load();
        await Effect.runPromise(store.recover(() => Effect.promise(async () => {
          if (phase === "stopped") await checkpoint();
          await fs.writeFile(checkout, "reconciled");
          return "clear";
        })));
      `,
        job.jobId,
      );
      await worker.atCheckpoint();
      if (phase !== "deleted") expect((await read(job.jobId)).state).toBe("failed");
      if (phase === "failed") expect(() => process.kill(child.pid!, 0)).not.toThrow();
      else {
        await exited;
        expect(() => process.kill(child.pid!, 0)).toThrow();
      }
      if (["reconciled", "wiped", "deleted"].includes(phase))
        expect(await NodeFSP.readFile(checkout, "utf8")).toBe("reconciled");
      if (phase === "wiped" || phase === "deleted") await missing(job.path);
      await killChild(worker.child);
      const reconcile = vi.fn(clear);
      await recover(reconcile);
      expect(reconcile).toHaveBeenCalledTimes(phase === "deleted" ? 0 : 1);
      await missing(job.path);
      await missing(recordPath(job.jobId));
    },
  );

  async function lockAvailable() {
    const contender = NodeChildProcess.spawn("/usr/bin/flock", ["-n", state, "/usr/bin/true"], {
      stdio: "ignore",
    });
    children.add(contender);
    expect(await NodeEvents.EventEmitter.once(contender, "exit")).toEqual([0, null]);
  }

  it.each(["finish", "recover"] as const)(
    "allows other jobs while %s reconciles",
    async (method) => {
      const first = await create();
      if (method === "recover") await makeDead(first.jobId);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let checkNested = false;
      let nestedFinished = false;
      const reconcile: PrivateJobReconcile = () =>
        Effect.promise(async () => {
          entered.resolve();
          await release.promise;
          if (!checkNested) return "keep" as const;
          const otherStore = privateJobStore(state);
          await expect(run(otherStore.finish(first.jobId, clear))).rejects.toThrow(/^refused$/);
          const second = await run(otherStore.create(checkout));
          const child = await sandbox();
          await run(otherStore.registerSandbox(second.jobId, child.pid!));
          await run(otherStore.transition(second.jobId, "copying"));
          await run(otherStore.transition(second.jobId, "done"));
          await run(otherStore.finish(second.jobId, clear));
          await missing(second.path);
          nestedFinished = true;
          return "clear" as const;
        });
      const cleanup =
        method === "finish" ? run(store.finish(first.jobId, reconcile)) : recover(reconcile);
      try {
        await Promise.race([
          entered.promise,
          cleanup.then(() => {
            throw new Error("Cleanup did not enter reconcile");
          }),
        ]);
        await lockAvailable();
        const second = await create();
        const child = await sandbox();
        await run(store.registerSandbox(second.jobId, child.pid!));
        await run(store.transition(second.jobId, "copying"));
        await run(store.finish(second.jobId, clear));
        await missing(second.path);
        checkNested = true;
      } finally {
        release.resolve();
        await cleanup;
      }
      expect(nestedFinished).toBe(true);
      await missing(first.path);
    },
  );

  const reportingRecovery = `
    const store = await load();
    await Effect.runPromise(store.recover(({ jobId }) => Effect.sync(() => {
      process.stdout.write(jobId);
      return "clear";
    })));
  `;

  it("lets two recovery processes reconcile each dead job exactly once", async () => {
    const jobs = [await create(), await create()];
    for (const job of jobs) await makeDead(job.jobId);
    const first = launch(`
      const store = await load();
      let first = true;
      await Effect.runPromise(store.recover(({ jobId }) => Effect.promise(async () => {
        if (first) {
          first = false;
          const released = new Promise(resolve => process.stdin.once("data", resolve));
          process.stdout.write("checkpoint");
          await released;
          process.stdin.pause();
        }
        process.stdout.write(jobId);
        return "clear";
      })));
    `);
    await first.atCheckpoint();
    try {
      await lockAvailable();
      const second = launch(reportingRecovery);
      const handled = await second.completed();
      expect(jobs.map((job) => job.jobId)).toContain(handled);
      first.child.stdin!.end("release");
      const other = jobs.find((job) => job.jobId !== handled)!;
      expect(await first.completed()).toBe("checkpoint" + other.jobId);
      for (const job of jobs) await missing(recordPath(job.jobId));
    } finally {
      await killChild(first.child);
    }
  });

  it("lets the next recovery take over a job when its claimer dies", async () => {
    const job = await create();
    await makeDead(job.jobId);
    const first = launch(`
      const store = await load();
      await Effect.runPromise(store.recover(() => Effect.promise(checkpoint)));
    `);
    await first.atCheckpoint();
    expect((await read(job.jobId)).supervisor.pid).toBe(first.child.pid);
    await lockAvailable();
    expect(await launch(reportingRecovery).completed()).toBe("");
    await killChild(first.child);
    expect(await launch(reportingRecovery).completed()).toBe(job.jobId);
    await missing(recordPath(job.jobId));
  });

  it.each(["earlier boot", "own pid"])(
    "claims a valid record with a sandbox from %s",
    async (kind) => {
      const job = await create();
      const identity = (await read(job.jobId)).supervisor;
      if (kind === "earlier boot") {
        const child = await sandbox();
        await run(store.registerSandbox(job.jobId, child.pid!));
      }
      const record = await makeDead(job.jobId);
      if (kind === "earlier boot")
        record.supervisor.bootId = "00000000-0000-0000-0000-000000000000";
      record.supervisor.pid = 2147483647;
      record.sandbox = { ...(record.sandbox ?? identity), bootId: record.supervisor.bootId };
      const { pid } = record.sandbox;
      await write(record);
      const reconcile = vi.fn(keep);
      await recover(reconcile);
      expect(reconcile).toHaveBeenCalledOnce();
      expect(await read(job.jobId)).toMatchObject({
        state: "failed",
        supervisor: { pid: process.pid },
      });
      expect(await read(job.jobId)).not.toHaveProperty("sandbox");
      expect(() => process.kill(pid, 0)).not.toThrow();
      await run(store.finish(job.jobId, clear));
      await missing(recordPath(job.jobId));
    },
  );
});
