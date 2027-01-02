// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise Linux filesystem modes, hard links, symlinks, and FIFOs directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import {
  consumeOpenCodePrivateReceipt,
  deriveOpenCodePrivateReceiptKey,
  isOpenCodePrivateChildThread,
  OPENCODE_PRIVATE_COMMAND_PREFIX,
  OPENCODE_PRIVATE_EFFORT_PATTERN,
  OPENCODE_PRIVATE_INSTANCE_ID,
  OPENCODE_PRIVATE_MODEL,
  OPENCODE_PRIVATE_SANDBOX_MODE,
  OpenCodePrivateAdmissionTestHooks,
  OpenCodePrivateRefusalError,
  OpenCodePrivateRefusalReason,
  readOpenCodePrivateSwitch,
  type OpenCodePrivateAdmissionFacts,
  type OpenCodePrivateRefusalReason as RefusalReason,
} from "./OpenCodePrivateAdmission.ts";
import { readOpenCodeTrialConfig } from "./OpenCodeTrialConfig.ts";

const VECTOR_KEY = "c7f7b3e9d58d927a0fb3a0ea4197afe7c8ee6262f89c5f266fc0311394f4ad47";
const VECTOR_TASK = new TextEncoder().encode("Rename the label.\n");
const VECTOR_TASK_SHA = "0f9dad047a311c01f25ee74ce3f3ab5fb72b1b872fc2ab423d7660d72a86e012";
const VECTOR_POLICY =
  '{"schema":1,"enabled":true,"expiresAt":"2027-02-28T05:00:00.000Z","retentionConfirmedThrough":"2027-02-28T05:00:00.000Z","trainingOffConfirmedThrough":"2027-02-28T05:00:00.000Z","repos":[{"projectId":"project-example","repo":"example/app","expiresAt":"2027-02-28T05:00:00.000Z","roots":["src"],"endings":[".ts",".tsx"]}]}';
const VECTOR_POLICY_SHA = "7d80d28d344b235ce01409f308aac464c8b2640d4f1b345585aff4381edc43b2";
const VECTOR_RECEIPT = `{
 "schema": "uit.opencode.private-admission.v1",
 "admissionId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
 "pickId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
 "issuedAt": "2027-02-01T15:00:00.000Z",
 "launchBy": "2027-02-01T15:02:00.000Z",
 "expiresAt": "2027-02-01T18:00:00.000Z",
 "environmentId": "env-example",
 "projectId": "project-example",
 "callerThreadId": "thread:example-caller",
 "clientRequestId": "private-example-1",
 "repo": "example/app",
 "baseCommit": "cccccccccccccccccccccccccccccccccccccccc",
 "category": "routine",
 "instanceId": "opencode",
 "model": "opencode-go/deepseek-v4.1-flash",
 "effort": "high",
 "sandboxMode": "opencode-private-rw-v1",
 "claims": [
  "src/Label.tsx",
  "src/label.ts"
 ],
 "taskSha256": "0f9dad047a311c01f25ee74ce3f3ab5fb72b1b872fc2ab423d7660d72a86e012",
 "policySha256": "7d80d28d344b235ce01409f308aac464c8b2640d4f1b345585aff4381edc43b2"
}`;
const BASE_MS = Date.parse("2027-02-01T15:01:00.000Z");
const BASE_RECEIPT = JSON.parse(VECTOR_RECEIPT) as Record<string, unknown>;
const BASE_POLICY = JSON.parse(VECTOR_POLICY) as Record<string, unknown>;
const BASE_REPO = (BASE_POLICY.repos as Array<Record<string, unknown>>)[0]!;
const repoOf = (over: Record<string, unknown> = {}) => ({ ...BASE_REPO, ...over });
const factsFor = (
  over: Partial<OpenCodePrivateAdmissionFacts> = {},
): OpenCodePrivateAdmissionFacts => ({
  environmentId: "env-example",
  projectId: "project-example",
  callerThreadId: "thread:example-caller",
  clientRequestId: "private-example-1",
  repo: "example/app",
  baseCommit: "cccccccccccccccccccccccccccccccccccccccc",
  instanceId: "opencode",
  model: "opencode-go/deepseek-v4.1-flash",
  level: "high",
  mode: OPENCODE_PRIVATE_SANDBOX_MODE,
  taskBytes: VECTOR_TASK,
  ...over,
});
const sha256 = (v: string | Uint8Array) => NodeCrypto.createHash("sha256").update(v).digest("hex");
const write600 = async (p: string, body: string | Uint8Array, mode = 0o600) => {
  await NodeFSP.writeFile(p, body);
  await NodeFSP.chmod(p, mode);
};
const writeSec = (p: string, body: string | Uint8Array, mode = 0o600) =>
  Effect.promise(() => write600(p, body, mode));
const chmod = (p: string, mode: number) => Effect.promise(() => NodeFSP.chmod(p, mode));
const exists = (p: string) =>
  Effect.promise(() =>
    NodeFSP.lstat(p).then(
      () => true,
      () => false,
    ),
  );
const expectRefusal = <A>(
  eff: Effect.Effect<A, OpenCodePrivateRefusalError>,
  expected: RefusalReason,
  label?: string,
) =>
  Effect.exit(eff).pipe(
    Effect.map((exit) => {
      if (!Exit.isFailure(exit)) throw new Error(label ?? "expected failure");
      assert.strictEqual(exit.cause.reasons.length, 1, label);
      const fail = exit.cause.reasons.find((r) => r._tag === "Fail");
      assert.isDefined(fail, label);
      assert.instanceOf(fail.error, OpenCodePrivateRefusalError, label);
      assert.strictEqual(fail.error.message, fail.error.reason, label);
      assert.strictEqual(fail.error.reason, expected, label);
      return fail.error;
    }),
  );

const replaceDir = async (dir: string, backup: string) => {
  await NodeFSP.rename(dir, backup);
  await NodeFSP.mkdir(dir, { mode: 0o700 });
  await NodeFSP.chmod(dir, 0o700);
};

const withCloseRejection = <A, E>(
  probePath: string,
  error: Error,
  failOn: number,
  run: (arm: () => void) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const proto = yield* Effect.promise(async () => {
      const h = await NodeFSP.open(probePath, "r");
      const p = Object.getPrototypeOf(h) as {
        [Symbol.asyncDispose]: (this: NodeFSP.FileHandle) => Promise<void>;
      };
      await h.close();
      return p;
    });
    const orig = proto[Symbol.asyncDispose];
    let armed = false;
    let seen = 0;
    let injected = false;
    proto[Symbol.asyncDispose] = async function () {
      if (armed && ++seen === failOn) {
        armed = false;
        injected = true;
        const origClose = this.close;
        this.close = async () => {
          await origClose.call(this);
          throw error;
        };
      }
      await orig.call(this);
    };
    const result = yield* run(() => {
      armed = true;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          proto[Symbol.asyncDispose] = orig;
        }),
      ),
    );
    assert.isTrue(injected, `expected close rejection on dispose #${failOn}`);
    return result;
  });

type Hooks = OpenCodePrivateAdmissionTestHooks;
const makeFixture = (prefix = "opencode-private-") =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix });
    const configDir = NodePath.join(home, ".config", "uit-agent");
    const stateDir = NodePath.join(home, ".local", "state", "uit-agent", "opencode-private");
    const admissionsDir = NodePath.join(stateDir, "admissions");
    const usedDir = NodePath.join(stateDir, "used");
    const policyFile = NodePath.join(configDir, "opencode-private.json");
    yield* Effect.promise(async () => {
      await NodeFSP.chmod(home, 0o750);
      for (const d of [configDir, admissionsDir, usedDir])
        await NodeFSP.mkdir(d, { recursive: true });
      for (const p of [".config", ".local", ".local/state"])
        await NodeFSP.chmod(NodePath.join(home, p), 0o755);
      for (const d of [configDir, NodePath.dirname(stateDir), stateDir, admissionsDir, usedDir])
        await NodeFSP.chmod(d, 0o700);
      await write600(policyFile, VECTOR_POLICY);
    });
    yield* TestClock.setTime(BASE_MS);
    const inHome = <A, E>(e: Effect.Effect<A, E>) =>
      e.pipe(Effect.provideService(HostProcess.HomeDirectory, home));
    const waiting = (k = VECTOR_KEY) => NodePath.join(admissionsDir, `${k}.json`);
    const used = (k = VECTOR_KEY) => NodePath.join(usedDir, `${k}.json`);
    const stage = (
      id: string,
      patch: Record<string, unknown> = {},
      fo: Partial<OpenCodePrivateAdmissionFacts> = {},
    ) =>
      Effect.gen(function* () {
        const facts = factsFor({ ...fo, clientRequestId: id });
        const key = yield* deriveOpenCodePrivateReceiptKey(facts);
        yield* writeSec(
          waiting(key),
          JSON.stringify({ ...BASE_RECEIPT, clientRequestId: id, ...patch }),
        );
        return { facts, key };
      });
    const consume = (facts: OpenCodePrivateAdmissionFacts, hooks?: Hooks) =>
      hooks
        ? inHome(consumeOpenCodePrivateReceipt(facts)).pipe(
            Effect.provideService(OpenCodePrivateAdmissionTestHooks, hooks),
          )
        : inHome(consumeOpenCodePrivateReceipt(facts));
    return {
      home,
      configDir,
      policyFile,
      stateDir,
      stopFile: NodePath.join(stateDir, "STOP"),
      admissionsDir,
      waiting,
      used,
      stage,
      inHome,
      consume,
      readSwitch: (opts?: Parameters<typeof readOpenCodePrivateSwitch>[0], hooks?: Hooks) =>
        hooks
          ? inHome(readOpenCodePrivateSwitch(opts)).pipe(
              Effect.provideService(OpenCodePrivateAdmissionTestHooks, hooks),
            )
          : inHome(readOpenCodePrivateSwitch(opts)),
    };
  });

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("OpenCodePrivateAdmission", () => {
  it.effect("matches the shared vector byte for byte, checks key ids, and spends once", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      yield* writeSec(fx.waiting(), VECTOR_RECEIPT);
      assert.strictEqual(yield* deriveOpenCodePrivateReceiptKey(factsFor()), VECTOR_KEY);
      assert.strictEqual(sha256(VECTOR_TASK), VECTOR_TASK_SHA);
      assert.notStrictEqual(
        yield* deriveOpenCodePrivateReceiptKey(
          factsFor({ clientRequestId: " private-example-1 " }),
        ),
        VECTOR_KEY,
      );
      for (const [environmentId, callerThreadId, clientRequestId] of [
        ["", "c", "r"],
        ["e", 'a"b', "r"],
        ["e", "c", "a\\b"],
        ["e\n", "c", "r"],
        ["e", "c\x7f", "r"],
        ["e", "c", "café"],
      ] as const) {
        yield* expectRefusal(
          deriveOpenCodePrivateReceiptKey({ environmentId, callerThreadId, clientRequestId }),
          "private-check-failed",
        );
      }
      const sw = yield* fx.readSwitch({
        expectedPolicySha256: VECTOR_POLICY_SHA,
        expiresAt: "2027-02-01T18:00:00.000Z",
      });
      assert.strictEqual(sw.policySha256, VECTOR_POLICY_SHA);
      const checked = yield* fx.consume(factsFor());
      assert.strictEqual(checked.key, VECTOR_KEY);
      assert.strictEqual(checked.policySha256, VECTOR_POLICY_SHA);
      assert.strictEqual(checked.receipt.admissionId, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      assert.deepStrictEqual(checked.receipt.claims, ["src/Label.tsx", "src/label.ts"]);
      assert.isFalse(yield* exists(fx.waiting()));
      assert.isTrue(yield* exists(fx.used()));
      yield* expectRefusal(fx.consume(factsFor()), "receipt-reused");
      assert.strictEqual(OPENCODE_PRIVATE_INSTANCE_ID, "opencode");
      assert.strictEqual(OPENCODE_PRIVATE_MODEL, "opencode-go/deepseek-v4.1-flash");
      assert.isTrue(OPENCODE_PRIVATE_EFFORT_PATTERN.test("high"));
      assert.isFalse(OPENCODE_PRIVATE_EFFORT_PATTERN.test("High"));
      assert.isFalse(OPENCODE_PRIVATE_EFFORT_PATTERN.test("-high"));
      assert.isTrue(
        isOpenCodePrivateChildThread(
          IdAllocator.derive.delegatedTaskThread({
            commandId: CommandId.make(
              `${OPENCODE_PRIVATE_COMMAND_PREFIX}delegate-task:${VECTOR_KEY}`,
            ),
          }),
        ),
      );
      assert.isFalse(
        isOpenCodePrivateChildThread(
          IdAllocator.derive.delegatedTaskThread({
            commandId: CommandId.make("command:mcp:s1:delegate-task:k1"),
          }),
        ),
      );
      assert.isFalse(isOpenCodePrivateChildThread(ThreadId.make("thread:example-caller")));
      assert.strictEqual(OpenCodePrivateRefusalReason.literals.length, 10);
      assert.include(OpenCodePrivateRefusalReason.literals, "private-one-turn-only");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses every invalid, mismatched, missing, extra, or duplicate receipt field", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      const M = "receipt-malformed" as const;
      const X = "receipt-mismatch" as const;
      const C = "policy-changed" as const;
      const c21 = Array.from({ length: 21 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
      type Patch = Record<string, unknown> | ((b: Record<string, unknown>) => string | Uint8Array);
      const dup = (b: Record<string, unknown>) =>
        JSON.stringify(b).replace('"effort":"high"', '"effort":"high","\\u0065ffort":"high"');
      const badClaims: ReadonlyArray<ReadonlyArray<string>> = [
        [],
        c21,
        ["/a.ts"],
        ["a/../b.ts"],
        ["./a.ts"],
        ["a//b.ts"],
        ["a\\b.ts"],
        ["a\nb.ts"],
        ["a.ts", "a.ts"],
        ["src/label.ts", "src/Label.tsx"],
      ];
      const rows: ReadonlyArray<
        readonly [string, Patch, RefusalReason, Partial<OpenCodePrivateAdmissionFacts>?]
      > = [
        ["schema", { schema: "uit.opencode.private-admission.v2" }, M],
        ["admissionId", { admissionId: "AAAA" }, M],
        ["pickId", { pickId: "Z".repeat(32) }, M],
        ["issuedAt", { issuedAt: "2027-02-29T15:00:00.000Z" }, M],
        ["launchBy", { launchBy: "2027-02-01T15:02:01.000Z" }, M],
        ["expiresAt-3h", { expiresAt: "2027-02-01T18:00:00.001Z" }, M],
        ["expiresAt-le", { expiresAt: "2027-02-01T15:02:00.000Z" }, M],
        ["environmentId", { environmentId: "env-other" }, X],
        ["projectId", { projectId: "project-other" }, X],
        ["callerThreadId", { callerThreadId: "thread:other" }, X],
        ["clientRequestId", { clientRequestId: "private-other" }, X],
        ["repo", { repo: "example/other" }, X],
        ["repo-gitlab", { repo: "gitlab.com/example/app" }, M],
        ["repo-custom-host", { repo: "git.example.com/example/app" }, M],
        ["baseCommit", { baseCommit: "d".repeat(40) }, X],
        ["category", { category: "mechanical" }, M],
        ["instanceId", { instanceId: "other" }, M],
        ["model", { model: "opencode-go/other" }, M],
        ["effort", { effort: "low" }, X],
        ["sandboxMode", { sandboxMode: "opencode-trial-rw-sandbox" }, M],
        ...badClaims.map((claims, i) => [`claims-${i}`, { claims }, M] as const),
        ["taskSha256", { taskSha256: "0".repeat(64) }, X],
        ["policySha256", { policySha256: "1".repeat(64) }, C],
        ["missing", ({ claims: _, ...rest }) => JSON.stringify(rest), M],
        ["extra", { extra: true }, M],
        ["dup", dup, M],
        ["trailing", (b) => `${JSON.stringify(b)} true`, M],
        ["bad-utf8", () => new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), M],
        ["facts-inst", {}, X, { instanceId: "other" }],
        ["facts-model", {}, X, { model: "opencode-go/other" }],
        ["facts-mode", {}, X, { mode: "opencode-trial-rw-sandbox" }],
        ["facts-host", {}, X, { repo: "evil.example/example/app" }],
        ["facts-gitlab", {}, X, { repo: "gitlab.com/example/app" }],
        ["policy-repo", { repo: "example/other" }, X, { repo: "example/other" }],
        ["no-project", { projectId: "project-other" }, X, { projectId: "project-other" }],
      ];
      for (const [i, [label, patch, expected, fo]] of rows.entries()) {
        const id = `r-${i}`;
        const facts = factsFor({ ...fo, clientRequestId: id });
        const key = yield* deriveOpenCodePrivateReceiptKey(facts);
        const base = { ...BASE_RECEIPT, clientRequestId: id };
        yield* writeSec(
          fx.waiting(key),
          typeof patch === "function" ? patch(base) : JSON.stringify({ ...base, ...patch }),
        );
        yield* expectRefusal(fx.consume(facts), expected, label);
        assert.isFalse(yield* exists(fx.waiting(key)), label);
        assert.isTrue(yield* exists(fx.used(key)), label);
      }
      // U+FF21 (UTF-8 ef bc a1, UTF-16 ff21) precedes U+1D400 (UTF-8 f0 9d 90 80, UTF-16 d835 dc00) in UTF-8 only.
      const [bmp, astral] = ["src/\uFF21.ts", "src/\u{1D400}.ts"];
      assert.isTrue(astral < bmp);
      assert.deepStrictEqual(
        (yield* fx.consume((yield* fx.stage("utf8-ok", { claims: [bmp, astral] })).facts)).receipt
          .claims,
        [bmp, astral],
      );
      yield* expectRefusal(
        fx.consume((yield* fx.stage("utf16-bad", { claims: [astral, bmp] })).facts),
        M,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("enforces exact clock boundaries for receipts and every policy date", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      yield* TestClock.setTime(Date.parse("2027-02-01T14:59:59.999Z"));
      yield* expectRefusal(fx.consume((yield* fx.stage("before")).facts), "receipt-expired");
      yield* TestClock.setTime(Date.parse("2027-02-01T15:00:00.000Z"));
      yield* fx.consume((yield* fx.stage("at-start")).facts);
      yield* TestClock.setTime(Date.parse("2027-02-01T15:02:00.000Z"));
      yield* expectRefusal(fx.consume((yield* fx.stage("at-launch")).facts), "receipt-expired");

      const opts = {
        expectedPolicySha256: VECTOR_POLICY_SHA,
        expiresAt: "2027-02-01T18:00:00.000Z",
      };
      yield* TestClock.setTime(Date.parse("2027-02-01T17:59:59.999Z"));
      yield* fx.readSwitch(opts);
      yield* TestClock.setTime(Date.parse("2027-02-01T18:00:00.000Z"));
      yield* expectRefusal(fx.readSwitch(opts), "receipt-expired");

      const cap = "2027-02-15T12:00:00.000Z";
      const capMs = Date.parse(cap);
      for (const patch of [
        { expiresAt: cap },
        { retentionConfirmedThrough: cap },
        { trainingOffConfirmedThrough: cap },
        { repos: [repoOf({ expiresAt: cap })] },
      ]) {
        yield* writeSec(fx.policyFile, JSON.stringify({ ...BASE_POLICY, ...patch }));
        yield* TestClock.setTime(capMs - 1);
        yield* fx.readSwitch();
        yield* TestClock.setTime(capMs);
        yield* expectRefusal(fx.readSwitch(), "private-off");
      }

      const tight = JSON.stringify({
        ...BASE_POLICY,
        repos: [repoOf({ expiresAt: "2027-02-01T17:00:00.000Z" })],
      });
      yield* writeSec(fx.policyFile, tight);
      yield* TestClock.setTime(BASE_MS);
      yield* expectRefusal(
        fx.consume((yield* fx.stage("over-cap", { policySha256: sha256(tight) })).facts),
        "receipt-malformed",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows one winner in a race and fails closed on crashes after link or remove", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      yield* writeSec(fx.waiting(), VECTOR_RECEIPT);

      let arrived = 0;
      let release!: () => void;
      const barrier = new Promise<void>((r) => {
        release = r;
      });
      const racer = Effect.exit(
        fx.consume(factsFor(), {
          beforeLink: async () => {
            if (++arrived === 2) release();
            await barrier;
          },
        }),
      );
      const exits = yield* Effect.all([racer, racer], { concurrency: 2 });
      assert.strictEqual(exits.filter(Exit.isSuccess).length, 1);
      const loser = exits.find(Exit.isFailure)?.cause.reasons.find((r) => r._tag === "Fail");
      assert.strictEqual(
        (loser?.error as OpenCodePrivateRefusalError | undefined)?.reason,
        "receipt-reused",
      );
      assert.isFalse(yield* exists(fx.waiting()));
      assert.isTrue(yield* exists(fx.used()));

      const boom = () => {
        throw new Error("boom");
      };
      for (const [id, hooks, kept] of [
        ["crash-link", { afterLink: boom }, true],
        ["crash-remove", { afterUnlink: boom }, false],
        ["unlink-fail", { afterLink: () => NodeFSP.chmod(fx.admissionsDir, 0o500) }, true],
      ] as const) {
        const { facts, key } = yield* fx.stage(id);
        yield* expectRefusal(fx.consume(facts, hooks), "private-check-failed", id).pipe(
          Effect.ensuring(chmod(fx.admissionsDir, 0o700)),
        );
        assert.strictEqual(yield* exists(fx.waiting(key)), kept, id);
        assert.isTrue(yield* exists(fx.used(key)), id);
        yield* expectRefusal(fx.consume(facts), "receipt-reused", id);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses unsafe filesystem entries, bad policies, STOP, and changed-while-reading",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture();
        yield* Effect.promise(() => NodeFSP.unlink(fx.policyFile));
        yield* expectRefusal(fx.readSwitch(), "private-off");
        for (const raw of [
          ...[
            { enabled: false },
            { schema: 2 },
            { extra: 1 },
            { repos: [] },
            { repos: [repoOf(), repoOf({ repo: "example/two" })] },
            { repos: [repoOf(), repoOf({ projectId: "p2" })] },
            { repos: [repoOf(), repoOf({ projectId: "p2", repo: "github.com/example/app" })] },
            { repos: [repoOf(), repoOf({ projectId: "p2", repo: "GitHub.COM/example/app" })] },
            { repos: [repoOf({ repo: "gitlab.com/example/app" })] },
            { repos: [repoOf({ repo: "git.example.com/example/app" })] },
            { repos: [repoOf({ roots: ["../src"] })] },
            { repos: [repoOf({ endings: ["ts"] })] },
          ].map((b) => JSON.stringify({ ...BASE_POLICY, ...b })),
          VECTOR_POLICY.replace('"schema":1', '"schema":1,"schema":1'),
        ]) {
          yield* writeSec(fx.policyFile, raw);
          yield* expectRefusal(fx.readSwitch(), "private-off");
        }

        yield* writeSec(fx.policyFile, VECTOR_POLICY);
        yield* writeSec(fx.stopFile, "");
        yield* expectRefusal(fx.consume(factsFor()), "private-stopped");
        yield* Effect.promise(() =>
          NodeFSP.unlink(fx.stopFile).then(() =>
            NodeFSP.symlink(NodePath.join(fx.home, "missing"), fx.stopFile),
          ),
        );
        yield* expectRefusal(fx.readSwitch(), "private-stopped");
        yield* Effect.promise(() => NodeFSP.unlink(fx.stopFile));
        yield* expectRefusal(
          fx.readSwitch({ expectedPolicySha256: "0".repeat(64) }),
          "policy-changed",
        );
        yield* expectRefusal(
          fx.consume(factsFor({ clientRequestId: "absent" })),
          "receipt-missing",
        );

        const attacks: ReadonlyArray<readonly [string, (t: string, s: string) => Promise<void>]> = [
          ["symlink", (t, s) => write600(s, VECTOR_RECEIPT).then(() => NodeFSP.symlink(s, t))],
          ["hard-link", (t, s) => write600(s, VECTOR_RECEIPT).then(() => NodeFSP.link(s, t))],
          ["wrong-mode", (t) => write600(t, VECTOR_RECEIPT, 0o644)],
          [
            "named-pipe",
            async (t) => {
              NodeChildProcess.execFileSync("mkfifo", ["-m", "0600", t]);
            },
          ],
          ["folder", (t) => NodeFSP.mkdir(t, { mode: 0o700 }).then(() => undefined)],
          ["oversize", (t) => write600(t, " ".repeat(65_537))],
        ];
        for (const [name, setup] of attacks) {
          const facts = factsFor({ clientRequestId: `atk-${name}` });
          const key = yield* deriveOpenCodePrivateReceiptKey(facts);
          yield* Effect.promise(() => setup(fx.waiting(key), NodePath.join(fx.home, `s-${name}`)));
          yield* expectRefusal(fx.consume(facts), "receipt-malformed", name);
        }

        const exactFacts = factsFor({ clientRequestId: "exact-64k" });
        const exactKey = yield* deriveOpenCodePrivateReceiptKey(exactFacts);
        const exactBody = JSON.stringify({ ...BASE_RECEIPT, clientRequestId: "exact-64k" });
        yield* writeSec(
          fx.waiting(exactKey),
          `${exactBody}${" ".repeat(65_536 - exactBody.length)}`,
        );
        yield* fx.consume(exactFacts);

        const uid = (yield* HostProcess.UserId) ?? 0;
        yield* expectRefusal(
          fx.readSwitch().pipe(Effect.provideService(HostProcess.UserId, uid + 1)),
          "private-check-failed",
        );
        const owner = yield* fx.stage("bad-owner");
        yield* expectRefusal(
          fx.consume(owner.facts, {
            fileUidOverride: (k) => (k === "receipt" ? BigInt(uid + 1) : undefined),
          }),
          "private-check-failed",
        );
        assert.isTrue(yield* exists(fx.used(owner.key)));

        const changed = yield* fx.stage("changed");
        yield* expectRefusal(
          fx.consume(changed.facts, {
            afterRead: async (k) => {
              if (k === "receipt") await NodeFSP.appendFile(fx.used(changed.key), " ");
            },
          }),
          "private-check-failed",
        );

        for (const [dir, bad, restore] of [
          [fx.configDir, 0o755, 0o700],
          [NodePath.join(fx.home, ".config"), 0o777, 0o755],
          [fx.stateDir, 0o000, 0o700],
        ] as const) {
          yield* chmod(dir, bad);
          yield* expectRefusal(fx.readSwitch(), "private-check-failed").pipe(
            Effect.ensuring(chmod(dir, restore)),
          );
        }
        yield* expectRefusal(
          fx.readSwitch().pipe(Effect.provideService(HostProcess.Platform, "darwin")),
          "private-check-failed",
        );
        yield* writeSec(fx.policyFile, " ".repeat(65_537));
        yield* expectRefusal(fx.readSwitch(), "private-off");
        yield* writeSec(fx.policyFile, VECTOR_POLICY);

        const stopWaiting = yield* fx.stage("valid-with-stop");
        yield* writeSec(fx.stopFile, "");
        yield* expectRefusal(fx.consume(stopWaiting.facts), "private-stopped", "valid-with-stop");
        assert.isTrue(yield* exists(fx.waiting(stopWaiting.key)), "stop-keeps-waiting");
        assert.isFalse(yield* exists(fx.used(stopWaiting.key)), "stop-no-used");
        yield* Effect.promise(() => NodeFSP.unlink(fx.stopFile));

        const badPolicyWaiting = yield* fx.stage("valid-with-bad-policy");
        yield* writeSec(fx.policyFile, '{"schema":1,"enabled":true,"extra":1}');
        yield* expectRefusal(
          fx.consume(badPolicyWaiting.facts),
          "private-off",
          "valid-with-bad-policy",
        );
        assert.isTrue(yield* exists(fx.waiting(badPolicyWaiting.key)), "bad-policy-keeps-waiting");
        assert.isFalse(yield* exists(fx.used(badPolicyWaiting.key)), "bad-policy-no-used");
        yield* writeSec(fx.policyFile, VECTOR_POLICY);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses when the clock passes expiresAt or a policy date during the policy read", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      const advanceDuringRead = (
        startMs: number,
        endMs: number,
        opts: Parameters<typeof readOpenCodePrivateSwitch>[0],
        expected: RefusalReason,
        label: string,
      ) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(startMs);
          let onHit!: () => void;
          const hit = new Promise<void>((r) => {
            onHit = r;
          });
          let release!: () => void;
          const gate = new Promise<void>((r) => {
            release = r;
          });
          const fiber = yield* Effect.forkChild(
            fx.readSwitch(opts, {
              afterRead: async () => {
                onHit();
                await gate;
              },
            }),
          );
          yield* Effect.promise(() => hit);
          yield* TestClock.setTime(endMs);
          release();
          yield* expectRefusal(Fiber.join(fiber), expected, label);
        });

      const receiptExp = "2027-02-01T18:00:00.000Z";
      const receiptExpMs = Date.parse(receiptExp);
      yield* advanceDuringRead(
        receiptExpMs - 1,
        receiptExpMs,
        { expectedPolicySha256: VECTOR_POLICY_SHA, expiresAt: receiptExp },
        "receipt-expired",
        "expiresAt-during-read",
      );

      yield* writeSec(fx.stopFile, "");
      yield* TestClock.setTime(receiptExpMs);
      yield* expectRefusal(
        fx.readSwitch({ expectedPolicySha256: VECTOR_POLICY_SHA, expiresAt: receiptExp }),
        "private-stopped",
        "stop-beats-entry-expiry",
      );
      yield* Effect.promise(() => NodeFSP.unlink(fx.stopFile));

      const policyExp = "2027-02-15T12:00:00.000Z";
      const policyExpMs = Date.parse(policyExp);
      yield* writeSec(
        fx.policyFile,
        JSON.stringify({ ...BASE_POLICY, repos: [repoOf({ expiresAt: policyExp })] }),
      );
      yield* advanceDuringRead(
        policyExpMs - 1,
        policyExpMs,
        undefined,
        "private-off",
        "policy-date-during-read",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses replaced admissions directories and swapped used receipt files", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();

      const before = yield* fx.stage("replace-dir-before");
      const movedBefore = NodePath.join(fx.home, "admissions-before");
      yield* expectRefusal(
        fx.consume(before.facts, {
          beforeLink: () => replaceDir(fx.admissionsDir, movedBefore),
        }),
        "private-check-failed",
        "admissions-replaced-before-link",
      );
      assert.isFalse(yield* exists(fx.used(before.key)), "before-link-not-spent");
      assert.isTrue(
        yield* exists(NodePath.join(movedBefore, `${before.key}.json`)),
        "before-link-waiting-intact",
      );

      const after = yield* fx.stage("replace-dir-after");
      const movedAfter = NodePath.join(fx.home, "admissions-after");
      yield* expectRefusal(
        fx.consume(after.facts, {
          afterLink: () => replaceDir(fx.admissionsDir, movedAfter),
        }),
        "private-check-failed",
        "admissions-replaced-after-link",
      );
      assert.isFalse(
        yield* exists(NodePath.join(movedAfter, `${after.key}.json`)),
        "after-link-unlinked-before-refusal",
      );
      assert.isTrue(yield* exists(fx.used(after.key)), "after-link-stays-spent");
      yield* expectRefusal(fx.consume(after.facts), "receipt-reused", "after-link-reused");

      const swapped = yield* fx.stage("swap-used");
      yield* expectRefusal(
        fx.consume(swapped.facts, {
          afterUnlink: async () => {
            const usedPath = fx.used(swapped.key);
            const bytes = await NodeFSP.readFile(usedPath);
            const replacement = NodePath.join(fx.home, "swap-used.tmp");
            await write600(replacement, bytes);
            await NodeFSP.rename(replacement, usedPath);
          },
        }),
        "private-check-failed",
        "used-swapped-same-bytes",
      );
      assert.isTrue(yield* exists(fx.used(swapped.key)), "swap-used-stays-spent");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "turns descriptor close rejections into redacted private-check-failed without swallowing interruption",
    () => {
      const logs: Array<string> = [];
      const logger = Logger.make((e) => {
        logs.push(Logger.formatJson.log(e));
      });
      return Effect.gen(function* () {
        const marker = "close-secret-7c41";
        const fx = yield* makeFixture(`${marker}-`);
        const closeErr = () =>
          Object.assign(new Error(`EIO: close failed ${marker} ${fx.home}`), {
            code: "EIO",
            syscall: "close",
            path: fx.policyFile,
            cause: new Error(`cause-${marker}`),
          });
        const assertRedacted = (err: OpenCodePrivateRefusalError, label: string) => {
          assert.deepStrictEqual(Object.keys(err).sort(), ["_tag", "reason"], label);
          const out = `${String(err)} ${JSON.stringify(err)} ${logs.join("\n")}`;
          assert.isFalse(
            out.includes(marker) ||
              out.includes(fx.home) ||
              out.includes("EIO") ||
              out.includes("opencode-private"),
            label,
          );
        };

        for (const [label, failOn] of [
          ["policy-file-close", 1],
          ["policy-dir-close", 2],
        ] as const) {
          const err = yield* withCloseRejection(fx.policyFile, closeErr(), failOn, (arm) =>
            expectRefusal(
              fx.readSwitch(undefined, {
                afterRead: (k) => {
                  if (k === "policy") arm();
                },
              }),
              "private-check-failed",
              label,
            ),
          );
          assertRedacted(err, label);
        }

        const staged = yield* fx.stage("close-spend");
        const spendErr = yield* withCloseRejection(fx.policyFile, closeErr(), 2, (arm) =>
          expectRefusal(
            fx.consume(staged.facts, {
              afterRead: (k) => {
                if (k === "receipt") arm();
              },
            }),
            "private-check-failed",
            "receipt-spend-close",
          ),
        );
        assertRedacted(spendErr, "receipt-spend-close");
        assert.isFalse(yield* exists(fx.waiting(staged.key)), "close-spend-unlinked");
        assert.isTrue(yield* exists(fx.used(staged.key)), "close-spend-stays-spent");

        let onHit!: () => void;
        const hit = new Promise<void>((r) => {
          onHit = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const fiber = yield* Effect.forkChild(
          fx.readSwitch(undefined, {
            afterRead: async () => {
              onHit();
              await gate;
            },
          }),
        );
        yield* Effect.promise(() => hit);
        yield* Fiber.interrupt(fiber).pipe(Effect.ensuring(Effect.sync(release)));
        const interrupted = yield* Effect.exit(Fiber.join(fiber));
        if (!Exit.isFailure(interrupted)) throw new Error("expected interruption");
        assert.isTrue(Cause.hasInterruptsOnly(interrupted.cause), "interrupted-only");
      }).pipe(
        Effect.provide(
          Layer.merge(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
        ),
      );
    },
  );

  it.effect("stop during policy read", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      yield* expectRefusal(
        fx.readSwitch(undefined, {
          afterRead: async (k) => {
            if (k === "policy") await write600(fx.stopFile, "");
          },
        }),
        "private-stopped",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stop during policy read from missing state dir", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      yield* Effect.promise(() => NodeFSP.rm(fx.stateDir, { recursive: true }));
      yield* expectRefusal(
        fx.readSwitch(undefined, {
          afterRead: async (k) => {
            if (k !== "policy") return;
            await NodeFSP.mkdir(fx.stateDir, { mode: 0o700 });
            await NodeFSP.chmod(fx.stateDir, 0o700);
            await write600(fx.stopFile, "");
          },
        }),
        "private-stopped",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stop during bad policy read", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      const createStop = {
        afterRead: async (k: "policy" | "receipt") => {
          if (k === "policy") await write600(fx.stopFile, "");
        },
      };
      yield* writeSec(fx.policyFile, '{"schema":1,"enabled":true,"extra":1}');
      yield* expectRefusal(fx.readSwitch(undefined, createStop), "private-stopped", "bad-policy");
      yield* Effect.promise(() => NodeFSP.unlink(fx.stopFile));

      yield* writeSec(
        fx.policyFile,
        JSON.stringify({ ...BASE_POLICY, expiresAt: "2027-02-01T15:01:00.000Z" }),
      );
      yield* expectRefusal(
        fx.readSwitch(undefined, createStop),
        "private-stopped",
        "expired-policy",
      );
      yield* Effect.promise(() => NodeFSP.unlink(fx.stopFile));

      yield* writeSec(fx.policyFile, VECTOR_POLICY);
      yield* expectRefusal(
        fx.readSwitch({ expectedPolicySha256: "0".repeat(64) }, createStop),
        "private-stopped",
        "changed-policy",
      );
      yield* Effect.promise(() => NodeFSP.unlink(fx.stopFile));

      yield* expectRefusal(
        fx.readSwitch(undefined, {
          afterRead: async (k) => {
            if (k !== "policy") return;
            await NodeFSP.appendFile(fx.policyFile, " ");
            await write600(fx.stopFile, "");
          },
        }),
        "private-stopped",
        "failed-policy-read",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("unsafe second stop check during policy read", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      yield* expectRefusal(
        fx.readSwitch(undefined, {
          afterRead: async (k) => {
            if (k === "policy") await NodeFSP.chmod(fx.stateDir, 0o000);
          },
        }),
        "private-check-failed",
      ).pipe(Effect.ensuring(chmod(fx.stateDir, 0o700)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stop before link leaves receipt unspent", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      const staged = yield* fx.stage("stop-before-link");
      yield* expectRefusal(
        fx.consume(staged.facts, {
          beforeLink: () => write600(fx.stopFile, ""),
        }),
        "private-stopped",
      );
      assert.isTrue(yield* exists(fx.waiting(staged.key)));
      assert.isFalse(yield* exists(fx.used(staged.key)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stop during receipt read keeps receipt spent", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture();
      const staged = yield* fx.stage("stop-during-receipt-read");
      yield* expectRefusal(
        fx.consume(staged.facts, {
          afterRead: async (k) => {
            if (k === "receipt") await write600(fx.stopFile, "");
          },
        }),
        "private-stopped",
      );
      assert.isFalse(yield* exists(fx.waiting(staged.key)));
      assert.isTrue(yield* exists(fx.used(staged.key)));
      yield* Effect.promise(() => NodeFSP.unlink(fx.stopFile));
      yield* expectRefusal(fx.consume(staged.facts), "receipt-reused");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "leaks no paths or values in refusals or logs and leaves the public path untouched",
    () => {
      const logs: Array<string> = [];
      const logger = Logger.make((e) => {
        logs.push(Logger.formatJson.log(e));
      });
      return Effect.gen(function* () {
        const marker = "secret-marker-9f31";
        const fx = yield* makeFixture(`${marker}-`);
        yield* writeSec(fx.waiting(), `{"bad":"${marker}"}`);

        const err = yield* expectRefusal(
          fx.consume(factsFor({ taskBytes: new TextEncoder().encode(`task ${marker}\n`) })),
          "receipt-malformed",
        );
        assert.deepStrictEqual(Object.keys(err).sort(), ["_tag", "reason"]);
        const out = `${String(err)} ${JSON.stringify(err)} ${logs.join("\n")}`;
        assert.isFalse(
          out.includes(marker) || out.includes(fx.home) || out.includes("opencode-private"),
        );

        yield* writeSec(NodePath.join(fx.configDir, "opencode-trials.json"), '{"schema":1}');
        yield* writeSec(fx.stopFile, "stop");
        const untouched = yield* fx.stage("public");
        const setModes = (p: number, s: number) =>
          Effect.promise(() =>
            Promise.all([NodeFSP.chmod(fx.policyFile, p), NodeFSP.chmod(fx.stateDir, s)]),
          );
        yield* setModes(0o000, 0o000);
        const pub = yield* fx
          .inHome(readOpenCodeTrialConfig())
          .pipe(Effect.ensuring(setModes(0o600, 0o700)));
        assert.deepStrictEqual(pub, { schema: 1 });
        assert.isTrue(yield* exists(fx.waiting(untouched.key)));
        assert.isFalse(yield* exists(fx.used(untouched.key)));
      }).pipe(
        Effect.provide(
          Layer.merge(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
        ),
      );
    },
  );
});
