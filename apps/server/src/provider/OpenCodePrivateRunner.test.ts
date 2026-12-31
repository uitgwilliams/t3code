// oxlint-disable effecttsgo/node-builtin-import -- These tests use real Git, process identities, Unix sockets and file modes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import { it as effectIt } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it, vi } from "vite-plus/test";
import { startOpenCodePrivateProxy } from "../../../../packages/provider-opencode/src/server/OpenCodePrivateProxy.ts";
import * as Sandbox from "../../../../packages/provider-opencode/src/server/OpenCodePrivateSandbox.ts";
import { openCode267ToolsJson } from "../../../../packages/provider-opencode/src/server/OpenCodePrivateWire.ts";
import {
  OpenCodePrivateRunnerTestHooks,
  checkPrivateJobPrerequisites,
  recoverPrivateJobs,
  runPrivateJob,
} from "./OpenCodePrivateRunner.ts";

type Hooks = NonNullable<typeof OpenCodePrivateRunnerTestHooks.Service>;
type Job = Parameters<typeof runPrivateJob>[0];
const claim = "src/Figure.ts";
const other = "src/Layer.ts";
const prompt = "Update the figure";
const base = "export const figure = 1;\n";
const updated = "export const figure = 2;\n";
const policy = "1".repeat(64);
const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

async function fixture(resources: AsyncDisposableStack, hostRuntime = false) {
  const tmp = resources.use(
    await NodeFSP.mkdtempDisposable(NodePath.join(process.cwd(), ".job-run-")),
  );
  const runtime = hostRuntime
    ? `/run/user/${process.getuid?.()}`
    : resources.use(await NodeFSP.mkdtempDisposable("/tmp/job-")).path;
  const statePath = NodePath.join(tmp.path, "state");
  const checkout = NodePath.join(tmp.path, "checkout");
  const nameList = NodePath.join(tmp.path, "names");
  const stopPath = NodePath.join(tmp.path, "stop");
  for (const dir of [statePath, checkout, checkout + "/src"])
    await NodeFSP.mkdir(dir, { mode: 0o700 });
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Example", "-c", "user.email=example@example.invalid", ...args],
      {
        cwd: checkout,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        encoding: "utf8",
      },
    ).trim();
  git("init", "-q", "--template=", "--object-format=sha1");
  await NodeFSP.writeFile(checkout + "/" + claim, base);
  await NodeFSP.writeFile(checkout + "/" + other, "export const layer = 0;\n");
  await NodeFSP.writeFile(checkout + "/.gitignore", "src/Ignored.ts\n");
  git("add", ".");
  git("commit", "-qm", "Base");
  const baseCommit = git("rev-parse", "HEAD");
  await NodeFSP.writeFile(nameList, "Example Restricted Name\n", { mode: 0o600 });
  const events: string[] = [];
  let work = "";
  let listener = "";
  let switched = policy;
  const hooks: Hooks = {
    checkHost: () => Effect.sync(() => void events.push("preflight")),
    startProxy: (input) => {
      events.push("proxy");
      listener = input.socketPath;
      return startOpenCodePrivateProxy(input);
    },
    startSandbox: (input, register) =>
      Effect.gen(function* () {
        const child = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const proc = NodeChildProcess.spawn(
              process.execPath,
              ["-e", "process.stdin.resume()"],
              {
                stdio: ["pipe", "ignore", "ignore"],
              },
            );
            const exited = NodeEvents.EventEmitter.once(proc, "exit");
            return { proc, exited };
          }),
          ({ proc, exited }) =>
            Effect.promise(async () => {
              proc.stdin.end();
              await exited;
            }),
        );
        if (!register || !child.proc.pid || !input.checked)
          return yield* Effect.die("missing gate");
        yield* Effect.orDie(register(child.proc.pid));
        yield* Effect.promise(async () => {
          const jobId = NodePath.basename(input.jobDirectory).slice("t3-priv-".length);
          const record = JSON.parse(
            await NodeFSP.readFile(statePath + "/" + jobId + ".json", "utf8"),
          );
          expect(record.sandbox.pid).toBe(child.proc.pid);
          work = "/proc/self/fd/" + input.checked!.workFd;
          expect(await NodeFSP.readdir(work + "/src")).toEqual(["Figure.ts", "Layer.ts"]);
          expect(await NodeFSP.readFile(work + "/" + claim, "utf8")).toBe(base);
          expect(await NodeFSP.readFile(work + "/" + other, "utf8")).toBe(
            "export const layer = 0;\n",
          );
          for (const dir of ["home", "config", "data", "cache", "state", "temp"])
            expect((await NodeFSP.stat(input.jobDirectory + "/private/" + dir)).mode & 0o777).toBe(
              0o700,
            );
          events.push("registered");
        });
        return {
          ready: Effect.sync(() => void events.push("ready")),
          exited: Effect.promise(() => child.exited).pipe(Effect.asVoid),
          password: Redacted.make("example-control"),
          finish: Effect.promise(async () => {
            child.proc.stdin.end();
            await child.exited;
            events.push("finished");
          }),
        };
      }),
  };
  const input: Job = {
    statePath,
    checkout,
    nameList,
    stopPath,
    prompt,
    roots: ["src"],
    endings: [".ts"],
    pinnedBinary: { path: "/example/synthetic", sha256: "0".repeat(64) },
    admission: {
      admissionId: "example-admission",
      receiptKey: "example-receipt",
      threadId: ThreadId.make("example-child"),
      commandId: CommandId.make("example-command"),
      projectId: ProjectId.make("example-project"),
      callerThreadId: ThreadId.make("example-caller"),
      taskSha256: hash(prompt),
      baseCommit,
      selectionJson: "{}",
      requestedTargetSha256: "2".repeat(64),
      policySha256: policy,
      claims: [claim],
      expiresAt: "2090-01-01T00:00:00.000Z",
      createdAt: 0,
    },
    credential: Redacted.make("synthetic"),
    limits: {
      requests: 2,
      requestBytes: 32_768,
      replyBytes: 32_768,
      requestMs: 2_000,
      requestBodyMs: 500,
      headerBytes: 1024,
      connections: 2,
    },
    policyHash: async () => switched,
    client: () => ({
      createSession: async (title) => {
        expect(title).toBe("Private job");
        events.push("session");
        return "example-session";
      },
      prompt: async (session, text) => {
        expect({ session, text }).toEqual({ session: "example-session", text: prompt });
        events.push("prompt");
        await NodeFSP.writeFile(work + "/" + claim, updated);
      },
    }),
  };
  const run = (effect: ReturnType<typeof runPrivateJob>, patch?: Partial<Hooks>) =>
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Node child and TLS fixtures are driven from Promise-based test cases.
    Effect.runPromise(
      effect.pipe(
        Effect.provideService(HostProcess.Environment, { XDG_RUNTIME_DIR: runtime }),
        Effect.provideService(OpenCodePrivateRunnerTestHooks, { ...hooks, ...patch }),
      ),
    );
  const cleaned = async (completed = 0) => {
    if (!hostRuntime) expect(await NodeFSP.readdir(runtime)).toEqual([]);
    const records = await NodeFSP.readdir(statePath);
    expect(records).toHaveLength(completed);
    for (const record of records) {
      const job = JSON.parse(await NodeFSP.readFile(statePath + "/" + record, "utf8"));
      expect(job.state).toBe("done");
      await expect(NodeFSP.lstat(job.folder.path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  };
  const refuse = async (patch?: Partial<Job>, hookPatch?: Partial<Hooks>) => {
    await expect(run(runPrivateJob({ ...input, ...patch }), hookPatch)).rejects.toThrow(
      /^private-check-failed$/,
    );
    expect(await NodeFSP.readFile(checkout + "/" + claim, "utf8")).toBe(base);
    await cleaned();
  };
  return {
    input,
    events,
    runtime,
    git,
    run,
    cleaned,
    refuse,
    hooks,
    listener: () => listener,
    switchPolicy: () => {
      switched = "3".repeat(64);
    },
  };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("private job runner", () => {
  it.skipIf(
    !NodeFS.existsSync("/usr/bin/bwrap") || HostProcess.Architecture.defaultValue() !== "x64",
  )("runs a synthetic program in Bubblewrap against one local upstream request", async () => {
    await using resources = new AsyncDisposableStack();
    const f = await fixture(resources, true);
    const model = "deepseek-v4.1-flash";
    let requests = 0;
    const cert = await NodeFSP.readFile(
      new URL("../peer/fixtures/localhost-cert.pem", import.meta.url),
    );
    const key = await NodeFSP.readFile(
      new URL("../peer/fixtures/localhost-key.pem", import.meta.url),
    );
    const upstream = NodeHttps.createServer({ cert, key }, (request, response) => {
      request.resume().on("end", () => {
        requests++;
        const reply =
          [
            [{ role: "assistant" }, null],
            [{ content: "Done." }, null],
            [{}, "stop"],
          ]
            .map(
              ([delta, finish_reason]) =>
                "data: " +
                JSON.stringify({
                  id: "chatcmpl-example",
                  object: "chat.completion.chunk",
                  created: 1,
                  model,
                  choices: [{ index: 0, delta, finish_reason }],
                }) +
                "\n\n",
            )
            .join("") + "data: [DONE]\n\n";
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "content-length": Buffer.byteLength(reply),
        });
        response.end(reply);
      });
    });
    const listening = NodeEvents.EventEmitter.once(upstream, "listening");
    upstream.listen(0, "127.0.0.1");
    resources.defer(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    await listening;
    const port = (upstream.address() as NodeNet.AddressInfo).port;
    const native = NodeModule.createRequire(import.meta.url);
    const dns: { lookup: () => Promise<Array<{ family: number; address: string }>> } =
      native("node:dns/promises");
    const tcp: { connect: (options: NodeNet.TcpNetConnectOpts) => NodeNet.Socket } =
      native("node:net");
    const tls: { connect: (options: NodeTls.ConnectionOptions) => NodeTls.TLSSocket } =
      native("node:tls");
    const connect = tcp.connect;
    const connectTls = tls.connect;
    resources.defer(NodeModule.syncBuiltinESMExports);
    resources.use(vi.spyOn(dns, "lookup").mockResolvedValue([{ family: 4, address: "8.8.8.8" }]));
    resources.use(
      vi
        .spyOn(tcp, "connect")
        .mockImplementation((options) =>
          options.port === 443
            ? new NodeNet.Socket().connect({ host: "127.0.0.1", port })
            : connect(options),
        ),
    );
    resources.use(
      vi
        .spyOn(tls, "connect")
        .mockImplementation((options) =>
          connectTls({ ...options, ca: cert, servername: "localhost" }),
        ),
    );
    NodeModule.syncBuiltinESMExports();
    const body = JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      tools: JSON.parse(openCode267ToolsJson),
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 256_000,
      reasoning_effort: "low",
    });
    const program = `#!/usr/bin/python3 -IS
from http.server import BaseHTTPRequestHandler, HTTPServer
import http.client

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path == "/prompt":
            upstream = http.client.HTTPConnection("127.0.0.1", 19099)
            upstream.request("POST", "/v1/chat/completions", ${JSON.stringify(body)}, {"Content-Type": "application/json"})
            response = upstream.getresponse()
            assert response.status == 200 and b"Done." in response.read()
            with open("/workspace/${claim}", "w") as work:
                work.write(${JSON.stringify(updated)})
            upstream.close()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"fixture")

server = HTTPServer(("127.0.0.1", 19098), Handler)
print("server listening on http://127.0.0.1:19098", flush=True)
server.serve_forever()
`;
    const pin = f.input.checkout + "/synthetic-program";
    await NodeFSP.writeFile(pin, program, { mode: 0o500 });
    const client: Job["client"] = (socketPath) => {
      const post = (path: string, signal: AbortSignal) =>
        new Promise<string>((resolve, reject) => {
          const request = NodeHttp.request(
            { socketPath, path, signal, method: "POST" },
            (response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk: Buffer) => chunks.push(chunk));
              response.once("error", reject);
              response.once("end", () => resolve(Buffer.concat(chunks).toString()));
            },
          );
          request.once("error", reject);
          request.end();
        });
      return {
        createSession: (_title, signal) => post("/session", signal),
        prompt: async (session, _text, signal) => {
          expect(session).toBe("fixture");
          expect(await post("/prompt", signal)).toBe("fixture");
        },
      };
    };
    await expect(
      f.run(
        runPrivateJob({
          ...f.input,
          client,
          pinnedBinary: { path: pin, sha256: hash(program) },
        }),
        {
          checkHost: Sandbox.checkPrerequisites,
          startSandbox: Sandbox.start,
        },
      ),
    ).resolves.toBe("done");
    expect(requests).toBe(1);
    expect(await NodeFSP.readFile(f.input.checkout + "/" + claim, "utf8")).toBe(updated);
    await f.cleaned(1);
  });

  it("preflights without allocating and copies back one admitted session after exit", async () => {
    await using resources = new AsyncDisposableStack();
    const f = await fixture(resources);
    await f.run(checkPrivateJobPrerequisites(f.input).pipe(Effect.as("done" as const)));
    await f.cleaned();
    await NodeFSP.writeFile(f.input.checkout + "/src/Local.ts", "untracked");
    await NodeFSP.writeFile(f.input.checkout + "/src/Ignored.ts", "ignored");
    await NodeFSP.writeFile(f.input.checkout + "/src/Setup.ts", "setup output");
    await NodeFSP.writeFile(f.input.checkout + "/" + other, "tracked local change");
    f.git("add", other);
    f.git("commit", "-qm", "Different HEAD");
    f.git("-C", f.input.checkout + "/src", "init", "-q");
    const client: Job["client"] = (...args) => {
      const original = f.input.client(...args);
      return {
        ...original,
        prompt: async (...request) => {
          f.git("reset", "--soft", f.input.admission.baseCommit);
          await original.prompt(...request);
        },
      };
    };
    await expect(f.run(runPrivateJob({ ...f.input, client }))).resolves.toBe("done");
    expect(f.events).toEqual([
      "preflight",
      "preflight",
      "proxy",
      "registered",
      "ready",
      "session",
      "prompt",
      "finished",
    ]);
    expect(await NodeFSP.readFile(f.input.checkout + "/" + claim, "utf8")).toBe(updated);
    expect(await NodeFSP.readFile(f.input.checkout + "/" + other, "utf8")).toBe(
      "tracked local change",
    );
    await f.cleaned(1);
  });

  it.each(["extra", "missing", "bits", "changed", "swap"])(
    "refuses %s work contents before the sandbox can become ready",
    async (kind) => {
      await using resources = new AsyncDisposableStack();
      const f = await fixture(resources);
      await f.refuse(undefined, {
        startProxy: async (input) => {
          const work = NodePath.join(input.socketPath, "../../work");
          const file = work + "/" + claim;
          if (kind === "extra") await NodeFSP.writeFile(work + "/unexpected", "extra");
          if (kind === "missing") await NodeFSP.unlink(file);
          if (kind === "bits") await NodeFSP.chmod(file, 0o700);
          if (kind === "changed") await NodeFSP.writeFile(file, "changed");
          if (kind === "swap") {
            await NodeFSP.rename(work, work + "-moved");
            await NodeFSP.mkdir(work, { mode: 0o700 });
          }
          return f.hooks.startProxy(input);
        },
      });
      expect(f.events).not.toContain("ready");
      if (kind === "changed") {
        await expect(f.run(runPrivateJob(f.input))).resolves.toBe("done");
        await f.cleaned(1);
      }
    },
  );

  it.each([
    "missing",
    "link",
    "mode",
    "name-in-prompt",
    "name-in-path",
    "name-in-bytes",
    "empty",
    "large",
  ])("refuses a %s scanner or input before starting the proxy", async (kind) => {
    await using resources = new AsyncDisposableStack();
    const f = await fixture(resources);
    const names = f.input.nameList;
    if (kind === "missing") await NodeFSP.unlink(names);
    if (kind === "link") {
      await NodeFSP.rename(names, names + "-elsewhere");
      await NodeFSP.symlink(names + "-elsewhere", names);
    }
    if (kind === "mode") await NodeFSP.chmod(names, 0o644);
    if (kind === "name-in-path") await NodeFSP.writeFile(names, "fiGure.ts\n");
    if (kind === "name-in-bytes") await NodeFSP.writeFile(names, "ExpOrt Const Figure\n");
    const text =
      kind === "name-in-prompt"
        ? "EXAMPLE RESTRICTED NAME"
        : kind === "empty"
          ? ""
          : kind === "large"
            ? "x".repeat(65537)
            : prompt;
    await f.refuse({ prompt: text, admission: { ...f.input.admission, taskSha256: hash(text) } });
    expect(f.events).not.toContain("proxy");
  });

  it("scans large source text and rejects sensitive values", async () => {
    await using resources = new AsyncDisposableStack();
    const f = await fixture(resources);
    await expect(
      f.run(runPrivateJob(f.input), {
        startProxy: (input) => {
          expect(input.scanText("export const layer = 0;\n".repeat(4096))).toBe(true);
          for (const value of ["a", "a@b", "a@b.", "a@12."]) {
            expect(input.scanText(value)).toBe(true);
          }
          for (const value of [
            "Example+tag@EXAMPLE.invalid",
            "example@sub_domain..invalid",
            "alias@name@domain.invalid",
            "12345678-1234-1234-1234-123456789abc",
            "API key = 'synthetic-value'",
            ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" "),
          ]) {
            expect(input.scanText(value)).toBe(false);
          }
          return f.hooks.startProxy(input);
        },
      }),
    ).resolves.toBe("done");
    await f.cleaned(1);
  });

  it.each([
    "host",
    "stop-lookup",
    "stop-link",
    "stop-parent-link",
    "expiry",
    "expiry-format",
    "expiry-date",
    "policy-format",
    "export",
    "proxy",
    "session",
    "prompt",
    "policy",
    "stop-during-prompt",
    "proxy-refusal",
    "finish",
  ])("refuses without copy-back on %s failure", async (phase) => {
    await using resources = new AsyncDisposableStack();
    const f = await fixture(resources);
    const client: Job["client"] = (...args) => {
      const fake = f.input.client(...args);
      return {
        createSession: async (...args) => {
          if (phase === "session") throw Error("session refused");
          return fake.createSession(...args);
        },
        prompt: async (...args) => {
          await fake.prompt(...args);
          if (phase === "prompt") throw Error("prompt refused");
          if (phase === "policy") f.switchPolicy();
          if (phase === "stop-during-prompt")
            await NodeFSP.writeFile(f.input.stopPath, "", { mode: 0o600 });
          if (phase === "proxy-refusal") {
            await new Promise<void>((resolve, reject) => {
              const request = NodeHttp.get(
                { socketPath: f.listener(), path: "/refused" },
                (response) => {
                  response.resume();
                  response.on("end", resolve);
                },
              );
              request.on("error", reject);
            });
          }
        },
      };
    };
    if (phase === "stop-link") await NodeFSP.symlink("missing", f.input.stopPath);
    const stopParentLink = f.input.stopPath + "-parent";
    if (phase === "stop-parent-link") {
      await NodeFSP.symlink(NodePath.dirname(f.input.stopPath), stopParentLink, "dir");
    }
    await f.refuse(
      {
        client,
        ...(phase === "stop-parent-link"
          ? { stopPath: NodePath.join(stopParentLink, "stop") }
          : {}),
        ...(phase === "policy-format" ? { policyHash: async () => "" } : {}),
        ...(phase === "stop-lookup"
          ? {
              lookupStop: () => {
                throw Object.assign(Error(), { code: "EIO" });
              },
            }
          : {}),
        admission: {
          ...f.input.admission,
          ...(phase === "export" ? { baseCommit: "0".repeat(40) } : {}),
          ...(phase === "expiry" ? { expiresAt: "2000-01-01T00:00:00.000Z" } : {}),
          ...(phase === "expiry-format" ? { expiresAt: "2090-01-01" } : {}),
          ...(phase === "expiry-date" ? { expiresAt: "2090-02-30T00:00:00.000Z" } : {}),
          ...(phase === "policy-format" ? { policySha256: "" } : {}),
        },
      },
      {
        ...(phase === "host" ? { checkHost: () => Effect.die("host") } : {}),
        ...(phase === "proxy"
          ? {
              startProxy: async () => {
                throw Error("proxy");
              },
            }
          : {}),
        ...(phase === "finish"
          ? {
              startSandbox: (...args) =>
                f.hooks.startSandbox(...args).pipe(
                  Effect.map((sandbox) => ({
                    ...sandbox,
                    finish: Effect.die("unexpected exit"),
                  })),
                ),
            }
          : {}),
      },
    );
    expect(f.events).not.toContain("finished");
  });

  effectIt.effect.each(["readiness", "overall"] as const)(
    "cleans up without copy-back after the %s timeout",
    (phase) =>
      Effect.gen(function* () {
        const resources = yield* Effect.acquireRelease(
          Effect.sync(() => new AsyncDisposableStack()),
          (resources) => Effect.promise(() => resources.disposeAsync()),
        );
        const f = yield* Effect.promise(() => fixture(resources));
        const stalled = yield* Deferred.make<void>();
        const hang = Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never));
        const job = yield* runPrivateJob(f.input).pipe(
          Effect.provideService(HostProcess.Environment, { XDG_RUNTIME_DIR: f.runtime }),
          Effect.provideService(OpenCodePrivateRunnerTestHooks, {
            ...f.hooks,
            startSandbox: (...args) =>
              f.hooks.startSandbox(...args).pipe(
                Effect.map((sandbox) => ({
                  ...sandbox,
                  ...(phase === "readiness" ? { ready: hang } : { finish: hang }),
                })),
              ),
          }),
          Effect.forkScoped,
        );
        yield* Deferred.await(stalled);
        yield* TestClock.adjust(phase === "readiness" ? "8 seconds" : "120 seconds");
        expect((yield* Fiber.join(job).pipe(Effect.flip)).reason).toBe("private-check-failed");
        expect(f.events.includes("prompt")).toBe(phase === "overall");
        expect(
          yield* Effect.promise(() => NodeFSP.readFile(f.input.checkout + "/" + claim, "utf8")),
        ).toBe(base);
        yield* Effect.promise(() => f.cleaned());
      }).pipe(Effect.scoped),
  );

  it("blocks a second run on the same checkout while a different checkout runs", async () => {
    await using resources = new AsyncDisposableStack();
    const f = await fixture(resources);
    const other = await fixture(resources);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const first = f.run(
      runPrivateJob({
        ...f.input,
        client: (...args) => {
          const client = f.input.client(...args);
          return {
            ...client,
            prompt: async (...args) => {
              started.resolve();
              await finish.promise;
              await client.prompt(...args);
            },
          };
        },
      }),
    );
    try {
      await Promise.race([started.promise, first]);
      await expect(f.run(runPrivateJob(f.input))).resolves.toBe("blocked");
      await expect(other.run(runPrivateJob(other.input))).resolves.toBe("done");
    } finally {
      finish.resolve();
      await first;
    }
    await f.run(recoverPrivateJobs(f.input.statePath).pipe(Effect.as("done" as const)));
    await f.cleaned(1);
    await other.cleaned(1);
  });

  it.each(["exported", "registered", "copying"])(
    "recovers a supervisor killed at %s",
    async (phase) => {
      await using resources = new AsyncDisposableStack();
      const f = await fixture(resources);
      const store = new URL(
        "../../../../packages/provider-opencode/src/server/OpenCodePrivateJobFolder.ts",
        import.meta.url,
      ).href;
      const worker = NodeChildProcess.spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import { spawn } from "node:child_process";
      import { writeFile } from "node:fs/promises";
      const { runPromise } = await import(${JSON.stringify(import.meta.resolve("effect/Effect"))});
      const { privateJobStore } = await import(${JSON.stringify(store)});
      const [state, checkout, phase] = process.argv.slice(1);
      const jobs = privateJobStore(state);
      const job = await runPromise(jobs.create(checkout));
      await writeFile(job.path + "/work/output.ts", "synthetic change");
      let sandbox;
      try {
        if (phase !== "exported") {
          sandbox = spawn("/usr/bin/python3", ["-IS", "-c", "import signal; signal.pause()"], { stdio: "ignore" });
          await runPromise(jobs.registerSandbox(job.jobId, sandbox.pid));
        }
        if (phase === "copying") await runPromise(jobs.transition(job.jobId, "copying"));
        process.stdout.write("ready");
        process.stdin.resume();
      } catch (error) {
        sandbox?.kill("SIGKILL");
        throw error;
      }
    `,
          f.input.statePath,
          f.input.checkout,
          phase,
        ],
        {
          env: { ...process.env, XDG_RUNTIME_DIR: f.runtime },
          stdio: ["pipe", "pipe", "inherit"],
        },
      );
      const exited = NodeEvents.EventEmitter.once(worker, "exit");
      resources.defer(async () => {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
        await exited;
        await f.run(recoverPrivateJobs(f.input.statePath).pipe(Effect.as("done" as const)));
      });
      await Promise.race([
        NodeEvents.EventEmitter.once(worker.stdout, "data"),
        exited.then(() => {
          throw Error("fixture exited before its checkpoint");
        }),
      ]);
      worker.kill("SIGKILL");
      await exited;
      await f.run(recoverPrivateJobs(f.input.statePath).pipe(Effect.as("done" as const)));
      await f.cleaned();
      expect(await NodeFSP.readFile(f.input.checkout + "/" + claim, "utf8")).toBe(base);
    },
  );
});
