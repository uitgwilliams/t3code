// @effect-diagnostics nodeBuiltinImport:off - Real temporary files exercise no-follow opens.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as TestClock from "effect/testing/TestClock";

import {
  antigravityLogEmail,
  makeAntigravityUsageProbe,
  parseAntigravityUsage,
  runCommand,
} from "./antigravityUsageLimits.ts";

const sample = {
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-03T12:48:47Z",
            },
            { id: "gemini-5h", window: "5h", remaining_fraction: 1, disabled: true },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            { id: "3p-5h", window: "5h", remaining_fraction: 0.876 },
          ],
        },
      ],
    },
  },
};

it("maps both model families, omits disabled buckets and omits epoch resets", () => {
  const windows = parseAntigravityUsage(JSON.stringify(sample))!;
  expect(windows.map((window) => window.id)).toEqual(["gemini-weekly", "3p-weekly", "3p-5h"]);
  const [weekly, thirdPartyWeekly, thirdPartyShort] = windows;
  expect(weekly).toMatchObject({
    id: "gemini-weekly",
    usedPercent: 100,
    windowDurationMins: 10080,
    resetsAt: "2026-12-03T12:48:47Z",
  });
  expect(thirdPartyWeekly).toMatchObject({ id: "3p-weekly", usedPercent: 0 });
  expect(thirdPartyWeekly).not.toHaveProperty("resetsAt");
  expect(thirdPartyShort).toMatchObject({ id: "3p-5h", usedPercent: 12 });
});

it.each([{ status: "ERROR" }, { num_turns: 1 }, { command: { ...sample.command, name: "help" } }])(
  "rejects output that is not a successful zero-turn usage command (%j)",
  (override) =>
    expect(parseAntigravityUsage(JSON.stringify({ ...sample, ...override }))).toBeUndefined(),
);

it("rejects output with no window it recognizes so the probe reports it as unreadable", () => {
  const renamed = structuredClone(sample);
  for (const group of renamed.command.data.groups) {
    for (const bucket of group.buckets) bucket.window = bucket.window === "5h" ? "short" : "long";
  }
  expect(parseAntigravityUsage(JSON.stringify(renamed))).toBeUndefined();
});

it("takes the last account from an authentication log and normalizes case", () => {
  expect(
    antigravityLogEmail(
      "applyAuthResult: email=old@example.test\napplyAuthResult: email=New@EXAMPLE.TEST,",
    ),
  ).toBe("new@example.test");
  expect(antigravityLogEmail("email=unrelated@example.test")).toBeUndefined();
});

const withFixtures = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-test-agy-usage-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { force: true, recursive: true })),
);

async function profile(root: string, name: string, account?: string) {
  const home = NodePath.join(root, name);
  const logDir = NodePath.join(home, "antigravity-acp", "log");
  await NodeFSP.mkdir(logDir, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(logDir, "acp-server-20261129_120000-1.log"),
    "applyAuthResult: email=old@example.test",
  );
  const latest = NodePath.join(logDir, "acp-server-20261129_120001-2.log");
  if (account) await NodeFSP.writeFile(latest, `applyAuthResult: email=${account}`);
  else await NodeFSP.symlink("acp-server-20261129_120000-1.log", latest);
  return home;
}

it.effect("shares one invocation across profiles and publishes only matching account limits", () =>
  Effect.gen(function* () {
    const root = yield* withFixtures;
    const [match, mismatch, unknown] = yield* Effect.promise(() =>
      Promise.all([
        profile(root, "match", "One@Example.test"),
        profile(root, "mismatch", "two@example.test"),
        profile(root, "unknown"),
      ]),
    );
    const calls: string[] = [];
    const probe = yield* makeAntigravityUsageProbe(
      root,
      { PATH: "/test/bin", GEMINI_HOME: match, GOOGLE_API_KEY: "test" },
      (exe, args, options) =>
        Effect.promise(async () => {
          expect(exe).toBe("/test/bin/agy");
          expect(args.slice(2)).toEqual(["-p", "/usage", "--output-format", "json"]);
          expect(options).toMatchObject({ timeout: 20_000, killSignal: "SIGKILL" });
          expect(options.env).toEqual({
            HOME: root,
            PATH: "/test/bin",
            AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          });
          const log = args[1]!;
          calls.push(log);
          await NodeFSP.writeFile(log, "applyAuthResult: email=one@example.test");
          return { stdout: JSON.stringify(sample) };
        }),
    );
    const [matched, rejected, unverified] = yield* Effect.forEach(
      [match, mismatch, unknown],
      (home) => probe("/test/bin/agy", home),
      { concurrency: "unbounded" },
    );
    expect(matched).toMatchObject({
      source: "agy-cli",
      windows: parseAntigravityUsage(JSON.stringify(sample)),
    });
    expect(matched).not.toHaveProperty("credentialFingerprint");
    expect(rejected).toMatchObject({
      windows: [],
      unavailable: { message: "Antigravity CLI is signed into a different account." },
    });
    expect(unverified).toMatchObject({
      windows: [],
      unavailable: { message: "Could not verify the Antigravity instance account." },
    });
    expect(JSON.stringify([matched, rejected, unverified])).not.toContain("@example.test");
    expect(calls).toHaveLength(1);
    yield* Effect.promise(async () => {
      await expect(NodeFSP.writeFile(calls[0]!, "")).rejects.toMatchObject({ code: "ENOENT" });
    });
    yield* TestClock.adjust("5 minutes");
    yield* probe("/test/bin/agy", match);
    expect(calls).toHaveLength(2);
  }),
);

it.effect("fails closed when a command fails or lacks an account", () =>
  Effect.gen(function* () {
    const root = yield* withFixtures;
    const home = yield* Effect.promise(() => profile(root, "profile", "one@example.test"));
    for (const failure of ["failed", "unsigned"]) {
      const probe = yield* makeAntigravityUsageProbe(root, {}, () =>
        failure === "unsigned"
          ? Effect.succeed({ stdout: JSON.stringify(sample) })
          : Effect.undefined,
      );
      const reading = yield* probe("agy", home);
      expect(reading.windows).toEqual([]);
      expect(reading.unavailable?.reason).toBe("probeFailed");
      expect(JSON.stringify(reading)).not.toContain("@Example.test");
    }
  }),
);

it.effect("uses the head of a long ACP log when the tail has no account", () =>
  Effect.gen(function* () {
    const root = yield* withFixtures;
    const home = yield* Effect.promise(() => profile(root, "profile", "one@example.test"));
    const log = NodePath.join(home, "antigravity-acp", "log", "acp-server-20261129_120001-2.log");
    yield* Effect.promise(() => NodeFSP.appendFile(log, "\n" + "x".repeat(4 * 1024 * 1024)));
    const probe = yield* makeAntigravityUsageProbe(root, {}, (_exe, args) =>
      Effect.promise(async () => {
        await NodeFSP.writeFile(args[1]!, "applyAuthResult: email=one@example.test");
        return { stdout: JSON.stringify(sample) };
      }),
    );
    expect((yield* probe("agy", home)).windows).toEqual(
      parseAntigravityUsage(JSON.stringify(sample)),
    );
    yield* Effect.promise(() =>
      NodeFSP.appendFile(log, "\napplyAuthResult: email=two@example.test"),
    );
    expect((yield* probe("agy", home)).unavailable?.message).toBe(
      "Antigravity CLI is signed into a different account.",
    );
  }),
);

it.effect("caches samples separately for different executable paths", () =>
  Effect.gen(function* () {
    const root = yield* withFixtures;
    const home = yield* Effect.promise(() => profile(root, "profile", "one@example.test"));
    const calls: string[] = [];
    const probe = yield* makeAntigravityUsageProbe(root, {}, (executable, args) =>
      Effect.promise(async () => {
        calls.push(executable);
        await NodeFSP.writeFile(args[1]!, "applyAuthResult: email=one@example.test");
        return { stdout: JSON.stringify(sample) };
      }),
    );
    for (const executable of ["/first/agy", "/second/agy", "/first/agy", "/second/agy"]) {
      expect((yield* probe(executable, home)).unavailable).toBeUndefined();
    }
    expect(calls).toEqual(["/first/agy", "/second/agy"]);
  }),
);

it.effect("clears a running probe and removes its temporary directory", () =>
  Effect.gen(function* () {
    const root = yield* withFixtures;
    const home = yield* Effect.promise(() => profile(root, "profile", "one@example.test"));
    const running = yield* Deferred.make<string>();
    const probe = yield* makeAntigravityUsageProbe(root, {}, (_exe, args) =>
      Deferred.succeed(running, args[1]!).pipe(Effect.andThen(Effect.never)),
    );
    const handle = yield* FiberHandle.make();
    yield* FiberHandle.run(handle, probe("agy", home));
    const log = yield* Deferred.await(running);
    yield* FiberHandle.clear(handle);
    yield* Effect.promise(async () => {
      await expect(NodeFSP.stat(log)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }),
);

it.effect("reports Windows usage as unavailable without invoking the CLI", () =>
  Effect.gen(function* () {
    const probe = yield* makeAntigravityUsageProbe("/unused", {}, () =>
      Effect.die("Unexpected command on Windows"),
    ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
    const limits = yield* probe("agy", "/unused");
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable?.message).toBe(
      "Antigravity usage limits are not supported on Windows yet.",
    );
  }),
);

// The fixture needs POSIX fifos, and the probe itself is not supported on Windows.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "interrupting a probe does not wait for processes the CLI left running",
  () =>
    Effect.gen(function* () {
      const root = yield* withFixtures;
      const ready = NodePath.join(root, "ready");
      NodeChildProcess.execFileSync("mkfifo", [ready]);
      // Holding ready open read-write keeps the script's write from blocking or being lost,
      // and lets cleanup unblock a pending read by writing to it.
      const handle = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.open(ready, "r+")),
        (handle) => Effect.promise(() => handle.write("\n").then(() => handle.close())),
      );
      // The background sleep holds the CLI's output pipes open after the CLI exits. It is
      // killed by pid below; its own duration only bounds a run cancelled before that.
      // No execFile timeout: one would close those pipes and let a close-based wait finish.
      const script = 'sleep 300 & echo "$!" > "$1"; exec sleep 30';
      const fiber = yield* Effect.forkChild(
        runCommand("/bin/sh", ["-c", script, "sh", ready], { encoding: "utf8" }),
      );
      const { buffer, bytesRead } = yield* Effect.promise(() =>
        handle.read(Buffer.alloc(32), 0, 32, null),
      );
      const holder = Number(buffer.subarray(0, bytesRead).toString().trim());
      // Guard against 0 or negatives, which would signal a whole process group.
      expect(Number.isInteger(holder) && holder > 1).toBe(true);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(holder, "SIGKILL");
          } catch {}
        }),
      );
      yield* Fiber.interrupt(fiber);
    }),
);
