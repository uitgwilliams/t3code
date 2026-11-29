// @effect-diagnostics nodeBuiltinImport:off - The probe needs no-follow file opens and a bounded execFile timeout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AntigravityProfile } from "./antigravityAuthSupport.ts";

const MAX_OUTPUT = 4 * 1024 * 1024;
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 20_000;
const ENV_KEYS = ["PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR"];
const ACP_LOG = /^acp-server-(\d{8}_\d{6})-\d+\.log$/;

const UsageResponse = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  num_turns: Schema.Literal(0),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          buckets: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              window: Schema.String,
              remaining_fraction: Schema.Finite,
              reset_time: Schema.optional(Schema.String),
              disabled: Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      ),
    }),
  }),
});

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(UsageResponse));

export function parseAntigravityUsage(stdout: string) {
  const response = Option.getOrUndefined(decode(stdout));
  if (!response) return undefined;
  const windows = new Map<string, ServerProviderUsageLimits["windows"][number]>();
  let recognized = false;
  for (const group of response.command.data.groups) {
    for (const bucket of group.buckets) {
      const weekly = bucket.window === "weekly";
      if (!weekly && bucket.window !== "5h") continue;
      const family =
        bucket.id === `gemini-${bucket.window}`
          ? "Gemini"
          : bucket.id === `3p-${bucket.window}`
            ? "Claude and GPT"
            : null;
      if (!family) continue;
      recognized = true;
      if (bucket.disabled) continue;
      const reset = Date.parse(bucket.reset_time ?? "");
      windows.set(bucket.id, {
        id: bucket.id,
        kind: weekly ? "weekly" : "session",
        label: `${family} ${weekly ? "weekly" : "5h"}`,
        usedPercent: Math.max(0, Math.min(100, Math.round((1 - bucket.remaining_fraction) * 100))),
        windowDurationMins: weekly ? 10_080 : 300,
        ...(Number.isFinite(reset) && reset !== 0 ? { resetsAt: bucket.reset_time } : {}),
      });
    }
  }
  return recognized ? [...windows.values()] : undefined;
}

export function antigravityLogEmail(text: string): string | undefined {
  let email: string | undefined;
  for (const match of text.matchAll(/applyAuthResult: email=([^\s,<>@]+@[^\s,<>@]+)/g)) {
    email = match[1]?.toLowerCase();
  }
  return email;
}

async function readLogEmail(path: string) {
  if (!NodeFS.constants.O_NOFOLLOW) return undefined;
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return undefined;
    const buffer = Buffer.alloc(Math.min(MAX_OUTPUT, stat.size));
    const tailOffset = stat.size - buffer.length;
    const tail = await file.read(buffer, 0, buffer.length, tailOffset);
    const email = antigravityLogEmail(buffer.toString("utf8", 0, tail.bytesRead));
    if (email || tailOffset === 0) return email;
    const head = await file.read(buffer, 0, buffer.length, 0);
    const headText = buffer.toString("utf8", 0, head.bytesRead);
    return antigravityLogEmail(headText.slice(0, Math.max(0, headText.lastIndexOf("\n"))));
  } finally {
    await file.close();
  }
}

async function profileEmail(geminiHome: AntigravityProfile["geminiHome"]) {
  const acp = NodePath.join(geminiHome, "antigravity-acp");
  const log = NodePath.join(acp, "log");
  for (const directory of [geminiHome, acp, log]) {
    if (!(await NodeFSP.lstat(directory)).isDirectory()) return undefined;
  }
  const names = (await NodeFSP.readdir(log))
    .filter((name) => ACP_LOG.test(name))
    .sort()
    .reverse();
  const newest = names[0];
  // The suffix is a process ID. Starts in the same second cannot be ordered reliably.
  if (!newest || ACP_LOG.exec(newest)?.[1] === ACP_LOG.exec(names[1] ?? "")?.[1]) {
    return undefined;
  }
  return readLogEmail(NodePath.join(log, newest));
}

class UsageSampleError extends Schema.TaggedError<UsageSampleError>()("UsageSampleError", {}) {}

export function runCommand(
  executable: string,
  args: readonly string[],
  options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
) {
  return Effect.callback<{ stdout: string } | undefined>((resume) => {
    const child = NodeChildProcess.execFile(executable, args, options, (error, stdout) => {
      resume(Effect.succeed(error ? undefined : { stdout }));
    });
    // Wait for exit, not close: processes the CLI started can keep its output pipes open.
    // A failed spawn emits error instead of exit.
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    child.stdin?.end();
    return Effect.promise(() => {
      child.kill("SIGKILL");
      return exited;
    });
  });
}

export const makeAntigravityUsageProbe = Effect.fn("AntigravityUsageLimits.make")(function* (
  home: string,
  environment: NodeJS.ProcessEnv,
  run: typeof runCommand = runCommand,
) {
  const platform = yield* HostProcess.Platform;
  const gate = yield* Semaphore.make(1);
  const cache = new Map<
    string,
    { at: number; sample: Effect.Success<ReturnType<typeof sample>> }
  >();
  const env: NodeJS.ProcessEnv = { HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  for (const key of ENV_KEYS) {
    if (environment[key] !== undefined) env[key] = environment[key];
  }

  function sample(executable: string) {
    return Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-agy-usage-")),
        catch: () => new UsageSampleError(),
      }),
      (cwd) =>
        Effect.gen(function* () {
          const log = NodePath.join(cwd, "usage.log");
          yield* Effect.tryPromise({
            try: async () => {
              await (await NodeFSP.open(log, "wx", 0o600)).close();
            },
            catch: () => new UsageSampleError(),
          }).pipe(Effect.uninterruptible);
          const output = yield* run(
            executable,
            ["--log-file", log, "-p", "/usage", "--output-format", "json"],
            {
              cwd,
              env,
              encoding: "utf8",
              timeout: COMMAND_TIMEOUT_MS,
              killSignal: "SIGKILL",
              maxBuffer: MAX_OUTPUT,
            },
          );
          if (!output) return undefined;
          const windows = parseAntigravityUsage(output.stdout);
          if (!windows) return undefined;
          return {
            windows,
            email: yield* Effect.tryPromise({
              try: () => readLogEmail(log),
              catch: () => new UsageSampleError(),
            }).pipe(Effect.uninterruptible),
          };
        }),
      (cwd) =>
        Effect.tryPromise({
          try: () => NodeFSP.rm(cwd, { recursive: true, force: true }),
          catch: () => new UsageSampleError(),
        }),
    ).pipe(Effect.orElseSucceed(() => undefined));
  }

  return Effect.fn("AntigravityUsageLimits.probe")(function* (
    executable: string,
    geminiHome: string,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const unavailable = (message: string): ServerProviderUsageLimits => ({
      source: "agy-cli",
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
      windows: [],
      unavailable: { reason: "probeFailed", message },
    });
    if (platform === "win32") {
      return unavailable("Antigravity usage limits are not supported on Windows yet.");
    }
    const readProfile = Effect.promise(() => profileEmail(geminiHome).catch(() => undefined));
    const before = yield* readProfile;
    if (!before) return unavailable("Could not verify the Antigravity instance account.");
    const reading = yield* gate.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cached = cache.get(executable);
        if (cached && now - cached.at < REFRESH_INTERVAL_MS) return cached;
        const reading = { at: now, sample: yield* sample(executable) };
        cache.set(executable, reading);
        return reading;
      }),
    );
    if (!reading.sample) return unavailable("Could not read usage from the Antigravity CLI.");
    if (!reading.sample.email) return unavailable("Could not verify the Antigravity CLI account.");
    const after = yield* readProfile;
    if (!after || after !== before) {
      return unavailable("Could not verify the Antigravity instance account.");
    }
    if (after !== reading.sample.email) {
      return unavailable("Antigravity CLI is signed into a different account.");
    }
    return {
      source: "agy-cli",
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(reading.at)),
      windows: reading.sample.windows,
    } satisfies ServerProviderUsageLimits;
  });
});
