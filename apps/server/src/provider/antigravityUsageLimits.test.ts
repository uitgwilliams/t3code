// @effect-diagnostics nodeBuiltinImport:off - Real temporary files exercise no-follow opens.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  antigravityLogEmail,
  makeAntigravityUsageProbe,
  parseAntigravityUsage,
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

it("maps both model families, preserves disabled values and omits epoch resets", () => {
  const [weekly, short, thirdPartyWeekly, thirdPartyShort] = parseAntigravityUsage(
    JSON.stringify(sample),
  );
  expect(weekly).toMatchObject({
    id: "gemini-weekly",
    usedPercent: 100,
    windowDurationMins: 10080,
    resetsAt: "2026-12-03T12:48:47Z",
  });
  expect(short).toMatchObject({
    id: "gemini-5h",
    usedPercent: 0,
    disabled: true,
    windowDurationMins: 300,
  });
  expect(thirdPartyWeekly).toMatchObject({ id: "3p-weekly", usedPercent: 0 });
  expect(thirdPartyWeekly).not.toHaveProperty("resetsAt");
  expect(thirdPartyShort).toMatchObject({ id: "3p-5h", usedPercent: 12 });
});

it.each([{ status: "ERROR" }, { num_turns: 1 }, { command: { ...sample.command, name: "help" } }])(
  "rejects output that is not a successful zero-turn usage command (%j)",
  (override) =>
    expect(parseAntigravityUsage(JSON.stringify({ ...sample, ...override }))).toEqual([]),
);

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
      async (exe, args, options) => {
        expect(exe).toBe("/test/bin/agy");
        expect(args.slice(2)).toEqual(["-p", "/usage", "--output-format", "json"]);
        expect(options).toMatchObject({ timeout: 20_000, killSignal: "SIGKILL" });
        expect(options.env).toEqual({ HOME: root, PATH: "/test/bin" });
        const log = args[1]!;
        calls.push(log);
        await NodeFSP.writeFile(log, "applyAuthResult: email=one@example.test");
        return { stdout: JSON.stringify(sample) };
      },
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

it.effect("fails closed for timeouts, command failures and an unsigned CLI log", () =>
  Effect.gen(function* () {
    const root = yield* withFixtures;
    const home = yield* Effect.promise(() => profile(root, "profile", "one@example.test"));
    for (const failure of ["ETIMEDOUT", "ENOENT", "unsigned"]) {
      const probe = yield* makeAntigravityUsageProbe(root, {}, async () => {
        if (failure === "unsigned") return { stdout: JSON.stringify(sample) };
        throw Object.assign(new Error("One@Example.test"), { code: failure });
      });
      const reading = yield* probe("agy", home);
      expect(reading.windows).toEqual([]);
      expect(reading.unavailable?.reason).toBe("probeFailed");
      expect(JSON.stringify(reading)).not.toContain("@Example.test");
    }
  }),
);
