// oxlint-disable effecttsgo/node-builtin-import -- Pin private admission directories and spend receipts atomically with Linux no-follow descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { parseDeskJson } from "../desk/DeskJson.ts";
import { isValidOpenCodePrivateRepo, qualifyOpenCodePrivateRepo } from "./OpenCodeProjectRemote.ts";

export const OPENCODE_PRIVATE_SANDBOX_MODE = "opencode-private-rw-v1" as const;
export const hasOpenCodePrivateModeOption = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) =>
  options?.some(
    (o) => o.id === OPENCODE_TRIAL_SANDBOX_OPTION && o.value === OPENCODE_PRIVATE_SANDBOX_MODE,
  ) === true;
export const OPENCODE_PRIVATE_INSTANCE_ID = "opencode" as const;
export const OPENCODE_PRIVATE_MODEL = "opencode-go/deepseek-v4.1-flash" as const;
export const OPENCODE_PRIVATE_EFFORT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
export const OPENCODE_PRIVATE_COMMAND_PREFIX = "command:opencode-private:" as const;
export const OPENCODE_PRIVATE_ONE_TURN_ONLY = "private-one-turn-only" as const;

const OPENCODE_PRIVATE_THREAD_PREFIX = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make(OPENCODE_PRIVATE_COMMAND_PREFIX),
});

export const isOpenCodePrivateChildThread = (threadId: ThreadId): boolean =>
  threadId.startsWith(OPENCODE_PRIVATE_THREAD_PREFIX);

export const OpenCodePrivateRefusalReason = Schema.Literals([
  "private-off",
  "private-stopped",
  "receipt-missing",
  "receipt-reused",
  "receipt-malformed",
  "receipt-mismatch",
  "receipt-expired",
  "policy-changed",
  OPENCODE_PRIVATE_ONE_TURN_ONLY,
  "private-check-failed",
]);
export type OpenCodePrivateRefusalReason = typeof OpenCodePrivateRefusalReason.Type;

export class OpenCodePrivateRefusalError extends Schema.TaggedError<OpenCodePrivateRefusalError>()(
  "OpenCodePrivateRefusalError",
  { reason: OpenCodePrivateRefusalReason },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface OpenCodePrivateReceiptKeyInput {
  readonly environmentId: string;
  readonly callerThreadId: string;
  readonly clientRequestId: string;
}
export interface OpenCodePrivateSwitchOptions {
  readonly expectedPolicySha256?: string;
  readonly expiresAt?: string | number;
}
/**
 * Facts established by the caller before consuming a one-use admission receipt.
 * Resolving `repo` from the project's real Git remote and verifying that
 * `baseCommit` exists in the checkout remain the caller's responsibility.
 */
export interface OpenCodePrivateAdmissionFacts extends OpenCodePrivateReceiptKeyInput {
  readonly projectId: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly instanceId: string;
  readonly model: string;
  readonly level: string;
  readonly mode: string;
  readonly taskBytes: Uint8Array;
}

export interface OpenCodePrivateAdmissionTestHooks {
  readonly beforeLink?: () => Promise<void> | void;
  readonly afterLink?: () => Promise<void> | void;
  readonly afterUnlink?: () => Promise<void> | void;
  readonly afterRead?: (kind: "policy" | "receipt") => Promise<void> | void;
  readonly fileUidOverride?: (kind: "policy" | "receipt") => bigint | undefined;
}

export const OpenCodePrivateAdmissionTestHooks = Context.Reference<
  OpenCodePrivateAdmissionTestHooks | undefined
>("t3/provider/OpenCodePrivateAdmissionTestHooks", { defaultValue: () => undefined });
type TestHooks = OpenCodePrivateAdmissionTestHooks | undefined;

const MAX_BYTES = 64 * 1024;
const LAUNCH_MS = 120_000;
const MAX_LIFE_MS = 3 * 60 * 60 * 1000;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const STRICT_DIRS = new Set(["uit-agent", "opencode-private", "admissions", "used"]);
const STATE_PATH = [".local", "state", "uit-agent", "opencode-private"] as const;
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = NodeFS.constants;
const FILE_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const DIR_FLAGS = FILE_FLAGS | O_DIRECTORY;
const USED_LOOKUP = {
  exists: "receipt-reused",
  missing: "receipt-missing",
  error: "private-check-failed",
} as const;

const isKeyId = (v: string) => /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/.test(v);
const isPlainPath = (v: string) =>
  v.length > 0 &&
  v.isWellFormed() &&
  !v.startsWith("/") &&
  !v.includes("\\") &&
  !/\p{Cc}/u.test(v) &&
  v.split("/").every((p) => p !== "" && p !== "." && p !== "..");

function parseStrictUtcMs(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/.exec(value);
  if (!m) return undefined;
  const [yr, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [hh, mm, ss, ms] = [Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])];
  const leap = yr % 4 === 0 && (yr % 100 !== 0 || yr % 400 === 0);
  if (mo < 1 || mo > 12 || hh > 23 || mm > 59 || ss > 59) return undefined;
  if (d < 1 || d > (mo === 2 && leap ? 29 : MONTH_DAYS[mo - 1]!)) return undefined;
  const y = mo <= 2 ? yr - 1 : yr;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const days =
    era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
  return (((days * 24 + hh) * 60 + mm) * 60 + ss) * 1000 + ms;
}

const str = (fn: (v: string) => boolean) => Schema.String.check(Schema.makeFilter(fn));
const UtcDate = str((v) => parseStrictUtcMs(v) !== undefined);
const KeyId = str(isKeyId);
const ProjectId = str(
  (v) => v.length > 0 && v.trim() === v && !/\p{Cc}/u.test(v) && v.isWellFormed(),
);
const Repo = str(isValidOpenCodePrivateRepo);
const PlainPath = str(isPlainPath);
const Hex32 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/));
const Hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const FileEnding = str(
  (v) =>
    v.length >= 2 &&
    v.isWellFormed() &&
    !v.endsWith(".") &&
    !v.includes("..") &&
    /^\.[^\s/\\*?[\]\p{Cc}]+$/u.test(v),
);

const decodePolicy = Schema.decodeUnknownOption(
  Schema.Struct({
    schema: Schema.Literal(1),
    enabled: Schema.Boolean,
    expiresAt: UtcDate,
    retentionConfirmedThrough: UtcDate,
    trainingOffConfirmedThrough: UtcDate,
    repos: Schema.NonEmptyArray(
      Schema.Struct({
        projectId: ProjectId,
        repo: Repo,
        expiresAt: UtcDate,
        roots: Schema.NonEmptyArray(PlainPath),
        endings: Schema.NonEmptyArray(FileEnding),
      }),
    ),
  }),
);
const decodeReceipt = Schema.decodeUnknownOption(
  Schema.Struct({
    schema: Schema.Literal("uit.opencode.private-admission.v1"),
    admissionId: Hex32,
    pickId: Hex32,
    issuedAt: UtcDate,
    launchBy: UtcDate,
    expiresAt: UtcDate,
    environmentId: KeyId,
    projectId: ProjectId,
    callerThreadId: KeyId,
    clientRequestId: KeyId,
    repo: Repo,
    baseCommit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
    category: Schema.Literals(["routine", "documentation", "test-gen"]),
    instanceId: Schema.Literal(OPENCODE_PRIVATE_INSTANCE_ID),
    model: Schema.Literal(OPENCODE_PRIVATE_MODEL),
    effort: Schema.String.check(Schema.isPattern(OPENCODE_PRIVATE_EFFORT_PATTERN)),
    sandboxMode: Schema.Literal(OPENCODE_PRIVATE_SANDBOX_MODE),
    claims: Schema.Array(PlainPath).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    taskSha256: Hex64,
    policySha256: Hex64,
  }),
);

const refuse = (reason: OpenCodePrivateRefusalReason) =>
  new OpenCodePrivateRefusalError({ reason });
const sha256Hex = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");
export const openCodePrivateTaskSha256 = (task: string): string =>
  sha256Hex(new TextEncoder().encode(task));
const errCode = (e: unknown) =>
  e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined;
const fdChild = (dir: NodeFSP.FileHandle, name: string) => `/proc/self/fd/${dir.fd}/${name}`;
const isUnique = (items: ReadonlyArray<string>) => new Set(items).size === items.length;
const hasOwnProto = (v: unknown): boolean =>
  typeof v === "object" &&
  v !== null &&
  (Object.hasOwn(v, "__proto__") || (Array.isArray(v) && v.some(hasOwnProto)));

function decodeStrict<A>(
  bytes: Uint8Array,
  decode: (u: unknown, o: { onExcessProperty: "error" }) => Option.Option<A>,
) {
  try {
    const raw = parseDeskJson(bytes);
    if (hasOwnProto(raw) || hasOwnProto(raw.repos)) return undefined;
    return Option.getOrUndefined(decode(raw, { onExcessProperty: "error" }));
  } catch {
    return undefined;
  }
}

function parsePolicy(bytes: Uint8Array, nowMs: number) {
  const p = decodeStrict(bytes, decodePolicy);
  if (!p || !p.enabled) return undefined;
  const dates = [p.expiresAt, p.retentionConfirmedThrough, p.trainingOffConfirmedThrough];
  const ok =
    dates.every((d) => parseStrictUtcMs(d)! > nowMs) &&
    isUnique(p.repos.map((r) => r.projectId)) &&
    isUnique(p.repos.map((r) => qualifyOpenCodePrivateRepo(r.repo) ?? r.repo)) &&
    p.repos.every(
      (r) => parseStrictUtcMs(r.expiresAt)! > nowMs && isUnique(r.roots) && isUnique(r.endings),
    );
  return ok ? { ...p, enabled: true as const } : undefined;
}

function parseReceipt(bytes: Uint8Array) {
  const r = decodeStrict(bytes, decodeReceipt);
  if (!r) return undefined;
  const [issued, launch, exp] = [
    parseStrictUtcMs(r.issuedAt)!,
    parseStrictUtcMs(r.launchBy)!,
    parseStrictUtcMs(r.expiresAt)!,
  ];
  const sorted = r.claims.every(
    (c, i) =>
      i === 0 || Buffer.compare(Buffer.from(r.claims[i - 1]!, "utf8"), Buffer.from(c, "utf8")) < 0,
  );
  return launch === issued + LAUNCH_MS && exp > launch && exp <= issued + MAX_LIFE_MS && sorted
    ? r
    : undefined;
}

type PinnedDir = {
  readonly path: string;
  readonly info: NodeFS.BigIntStats;
  readonly strict: boolean;
};
type PinnedChain = {
  readonly handle: NodeFSP.FileHandle;
  readonly path: string;
  readonly pinned: ReadonlyArray<PinnedDir>;
};

const dirOk = (i: NodeFS.BigIntStats, uid: bigint, strict: boolean) =>
  i.isDirectory() &&
  i.uid === uid &&
  (strict ? (i.mode & 0o7777n) === 0o700n : (i.mode & 0o022n) === 0n);
const fileSig = (s: NodeFS.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const sameFile = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats, bUid: bigint, uid: bigint) =>
  b.isFile() &&
  bUid === uid &&
  b.nlink === 1n &&
  (b.mode & 0o7777n) === 0o600n &&
  fileSig(a) === fileSig(b);
const entryState = (path: string) =>
  NodeFSP.lstat(path, { bigint: true }).then(
    () => "exists" as const,
    (e) => (errCode(e) === "ENOENT" ? ("missing" as const) : ("error" as const)),
  );

async function pin(
  stack: AsyncDisposableStack,
  start: string | PinnedChain,
  segments: ReadonlyArray<string>,
  uid: bigint,
): Promise<PinnedChain | "missing" | "unsafe"> {
  if (typeof start === "string" && (!start.startsWith("/") || start.includes("\0")))
    return "unsafe";
  const pinned: Array<PinnedDir> = typeof start === "string" ? [] : [...start.pinned];
  let current = typeof start === "string" ? undefined : start.handle;
  let path = typeof start === "string" ? start : start.path;
  for (const name of typeof start === "string" ? [start, ...segments] : segments) {
    const isRoot = current === undefined;
    if (!isRoot) path = NodePath.join(path, name);
    let handle: NodeFSP.FileHandle;
    try {
      handle = await NodeFSP.open(isRoot ? path : fdChild(current!, name), DIR_FLAGS);
    } catch (e) {
      return !isRoot && errCode(e) === "ENOENT"
        ? (await dirsIntact(pinned, uid))
          ? "missing"
          : "unsafe"
        : "unsafe";
    }
    stack.use(handle);
    const strict = !isRoot && STRICT_DIRS.has(name);
    const info = await handle.stat({ bigint: true }).catch(() => undefined);
    if (!info || !dirOk(info, uid, strict)) return "unsafe";
    pinned.push({ path, info, strict });
    current = handle;
  }
  return { handle: current!, path, pinned };
}

async function dirsIntact(pinned: ReadonlyArray<PinnedDir>, uid: bigint) {
  for (const e of pinned) {
    const c = await NodeFSP.lstat(e.path, { bigint: true }).catch(() => undefined);
    if (!c || !dirOk(c, uid, e.strict) || c.dev !== e.info.dev || c.ino !== e.info.ino)
      return false;
  }
  return true;
}

type ExpectedFileId = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly isFile: boolean;
};

async function readSafeFile(
  chain: PinnedChain,
  name: string,
  uid: bigint,
  kind: "policy" | "receipt",
  hooks: TestHooks,
  expectedId?: ExpectedFileId,
) {
  let opened: NodeFSP.FileHandle;
  try {
    opened = await NodeFSP.open(fdChild(chain.handle, name), FILE_FLAGS);
  } catch (e) {
    const code = errCode(e);
    if (code === "ENOENT") return "missing";
    if (code === "ELOOP") return expectedId?.isFile ? "changed" : "unsafe";
    return "io";
  }
  try {
    await using file = opened;
    const uidOf = (s: NodeFS.BigIntStats) => hooks?.fileUidOverride?.(kind) ?? s.uid;
    const before = await file.stat({ bigint: true });
    if (expectedId && (before.dev !== expectedId.dev || before.ino !== expectedId.ino))
      return "changed";
    if (!before.isFile()) return "unsafe";
    if (uidOf(before) !== uid) return "bad-owner";
    if ((before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n) return "unsafe";
    if (before.size > BigInt(MAX_BYTES)) return "oversize";
    const buf = Buffer.allocUnsafe(MAX_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await file.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_BYTES) return BigInt(offset) !== before.size ? "changed" : "oversize";
    await hooks?.afterRead?.(kind);
    const after = await file.stat({ bigint: true });
    const visible = await NodeFSP.lstat(NodePath.join(chain.path, name), { bigint: true });
    const ok =
      BigInt(offset) === before.size &&
      (await dirsIntact(chain.pinned, uid)) &&
      sameFile(before, after, uidOf(after), uid) &&
      sameFile(after, visible, uidOf(visible), uid);
    return ok ? buf.subarray(0, offset) : "changed";
  } catch {
    return "io";
  }
}

async function stopState(chain: PinnedChain, uid: bigint) {
  const s = await entryState(fdChild(chain.handle, "STOP"));
  if (s === "exists") return "private-stopped" as const;
  return s === "error" || !(await dirsIntact(chain.pinned, uid))
    ? ("private-check-failed" as const)
    : ("clear" as const);
}

async function checkStopOnDisk(
  home: string,
  uid: bigint,
  expectedState?: PinnedChain,
): Promise<"clear" | "private-stopped" | "private-check-failed"> {
  try {
    await using stack = new AsyncDisposableStack();
    const state = await pin(stack, home, STATE_PATH, uid);
    if (state === "unsafe") return "private-check-failed";
    if (state === "missing") return expectedState ? "private-check-failed" : "clear";
    const stop = await stopState(state, uid);
    if (stop !== "clear") return stop;
    if (
      expectedState &&
      (state.pinned.length !== expectedState.pinned.length ||
        state.pinned.some(
          (e, i) =>
            e.info.dev !== expectedState.pinned[i]!.info.dev ||
            e.info.ino !== expectedState.pinned[i]!.info.ino,
        ))
    ) {
      return "private-check-failed";
    }
    return "clear";
  } catch {
    return "private-check-failed";
  }
}

async function readPolicyOnDisk(
  home: string,
  uid: bigint,
  hooks: TestHooks,
): Promise<Uint8Array | OpenCodePrivateRefusalReason> {
  try {
    await using stack = new AsyncDisposableStack();
    const cfg = await pin(stack, home, [".config", "uit-agent"], uid);
    if (typeof cfg === "string") return cfg === "missing" ? "private-off" : "private-check-failed";
    const file = await readSafeFile(cfg, "opencode-private.json", uid, "policy", hooks);
    return typeof file === "string"
      ? file === "missing" || file === "oversize"
        ? "private-off"
        : "private-check-failed"
      : file;
  } catch {
    return "private-check-failed";
  }
}

async function readSwitchOnDisk(
  home: string,
  uid: bigint,
  hooks: TestHooks,
  expired: boolean,
): Promise<Uint8Array | OpenCodePrivateRefusalReason> {
  const firstStop = await checkStopOnDisk(home, uid);
  if (firstStop !== "clear") return firstStop;
  if (expired) return "receipt-expired";
  const policy = await readPolicyOnDisk(home, uid, hooks);
  const secondStop = await checkStopOnDisk(home, uid);
  if (secondStop !== "clear") return secondStop;
  return policy;
}

async function spendAndReadReceipt(
  home: string,
  uid: bigint,
  key: string,
  hooks: TestHooks,
): Promise<Uint8Array | OpenCodePrivateRefusalReason> {
  try {
    await using stack = new AsyncDisposableStack();
    const state = await pin(stack, home, STATE_PATH, uid);
    if (typeof state === "string")
      return state === "missing" ? "receipt-missing" : "private-check-failed";
    const stop = await stopState(state, uid);
    if (stop !== "clear") return stop;

    const file = `${key}.json`;
    const admissions = await pin(stack, state, ["admissions"], uid);
    const used = await pin(stack, state, ["used"], uid);
    if (admissions === "unsafe" || used === "unsafe") return "private-check-failed";
    if (admissions === "missing")
      return used === "missing"
        ? "receipt-missing"
        : USED_LOOKUP[await entryState(fdChild(used.handle, file))];
    if (used === "missing")
      return (await entryState(fdChild(admissions.handle, file))) === "missing"
        ? "receipt-missing"
        : "private-check-failed";
    if (admissions.pinned.at(-1)!.info.dev !== used.pinned.at(-1)!.info.dev)
      return "private-check-failed";

    const allDirs = [...admissions.pinned, used.pinned.at(-1)!];
    const waitingPath = fdChild(admissions.handle, file);
    const usedPath = fdChild(used.handle, file);
    await hooks?.beforeLink?.();
    const preLinkStop = await checkStopOnDisk(home, uid, state);
    if (preLinkStop !== "clear") return preLinkStop;
    if (!(await dirsIntact(allDirs, uid))) return "private-check-failed";
    let waitingInfo: NodeFS.BigIntStats;
    try {
      waitingInfo = await NodeFSP.lstat(waitingPath, { bigint: true });
    } catch (e) {
      return errCode(e) === "ENOENT"
        ? USED_LOOKUP[await entryState(usedPath)]
        : "private-check-failed";
    }
    try {
      await NodeFSP.link(waitingPath, usedPath);
    } catch (e) {
      const code = errCode(e);
      if (code === "EEXIST") return "receipt-reused";
      if (code === "ENOENT") return USED_LOOKUP[await entryState(usedPath)];
      if (
        code === "EPERM" &&
        (await NodeFSP.lstat(waitingPath, { bigint: true }).then(
          (i) => i.isDirectory(),
          () => false,
        ))
      ) {
        return "receipt-malformed";
      }
      return "private-check-failed";
    }

    // After link succeeds, every subsequent failure leaves the used entry spent.
    let result: Uint8Array | OpenCodePrivateRefusalReason;
    try {
      await hooks?.afterLink?.();
      await NodeFSP.unlink(waitingPath);
      await hooks?.afterUnlink?.();
      await admissions.handle.sync();
      await used.handle.sync();
      if (!(await dirsIntact(allDirs, uid))) {
        result = "private-check-failed";
      } else {
        const read = await readSafeFile(used, file, uid, "receipt", hooks, {
          dev: waitingInfo.dev,
          ino: waitingInfo.ino,
          isFile: waitingInfo.isFile(),
        });
        if (typeof read === "string") {
          result =
            read === "unsafe" || read === "oversize" ? "receipt-malformed" : "private-check-failed";
        } else {
          result = (await dirsIntact(admissions.pinned, uid)) ? read : "private-check-failed";
        }
      }
    } catch {
      result = "private-check-failed";
    }
    const finalStop = await checkStopOnDisk(home, uid, state);
    if (finalStop !== "clear") return finalStop;
    return result;
  } catch {
    return "private-check-failed";
  }
}

export const deriveOpenCodePrivateReceiptKey = Effect.fn("OpenCodePrivateAdmission.deriveKey")(
  function* (input: OpenCodePrivateReceiptKeyInput) {
    if (
      !isKeyId(input.environmentId) ||
      !isKeyId(input.callerThreadId) ||
      !isKeyId(input.clientRequestId)
    ) {
      return yield* refuse("private-check-failed");
    }
    return sha256Hex(
      `["${input.environmentId}","${input.callerThreadId}","${input.clientRequestId}"]`,
    );
  },
);

export const readOpenCodePrivateSwitch = Effect.fn("OpenCodePrivateAdmission.readSwitch")(
  function* (options?: OpenCodePrivateSwitchOptions) {
    const uid = yield* HostProcess.UserId;
    if ((yield* HostProcess.Platform) !== "linux" || uid === undefined)
      return yield* refuse("private-check-failed");
    const home = yield* HostProcess.HomeDirectory;
    const hooks = yield* OpenCodePrivateAdmissionTestHooks;
    const nowMs = yield* Clock.currentTimeMillis;

    let exp: number | undefined;
    if (options?.expiresAt !== undefined) {
      exp =
        typeof options.expiresAt === "number"
          ? Number.isFinite(options.expiresAt)
            ? options.expiresAt
            : undefined
          : parseStrictUtcMs(options.expiresAt);
      if (exp === undefined) return yield* refuse("private-check-failed");
    }
    const raw = yield* Effect.tryPromise({
      try: () => readSwitchOnDisk(home, BigInt(uid), hooks, exp !== undefined && nowMs >= exp),
      catch: () => refuse("private-check-failed"),
    });
    if (typeof raw === "string") return yield* refuse(raw);
    const afterMs = yield* Clock.currentTimeMillis;
    if (exp !== undefined && afterMs >= exp) return yield* refuse("receipt-expired");
    const policy = parsePolicy(raw, afterMs);
    if (!policy) return yield* refuse("private-off");
    const policySha256 = sha256Hex(raw);
    if (
      options?.expectedPolicySha256 !== undefined &&
      policySha256 !== options.expectedPolicySha256
    ) {
      return yield* refuse("policy-changed");
    }
    return { policy, policySha256 };
  },
);

const MATCHED_FIELDS = [
  "environmentId",
  "projectId",
  "callerThreadId",
  "clientRequestId",
  "baseCommit",
  "instanceId",
  "model",
] as const;

export const consumeOpenCodePrivateReceipt = Effect.fn("OpenCodePrivateAdmission.consume")(
  function* (facts: OpenCodePrivateAdmissionFacts) {
    const active = yield* readOpenCodePrivateSwitch();
    const key = yield* deriveOpenCodePrivateReceiptKey(facts);
    const uid = yield* HostProcess.UserId;
    if (uid === undefined) return yield* refuse("private-check-failed");
    const home = yield* HostProcess.HomeDirectory;
    const hooks = yield* OpenCodePrivateAdmissionTestHooks;

    const raw = yield* Effect.tryPromise({
      try: () => spendAndReadReceipt(home, BigInt(uid), key, hooks),
      catch: () => refuse("private-check-failed"),
    });
    if (typeof raw === "string") return yield* refuse(raw);
    const receipt = parseReceipt(raw);
    if (!receipt) return yield* refuse("receipt-malformed");
    if (receipt.policySha256 !== active.policySha256) return yield* refuse("policy-changed");

    const policyRepo = active.policy.repos.find((e) => e.projectId === receipt.projectId);
    const actualRepo = qualifyOpenCodePrivateRepo(facts.repo);
    const expectedRepo = qualifyOpenCodePrivateRepo(receipt.repo);
    if (
      !policyRepo ||
      policyRepo.repo !== receipt.repo ||
      actualRepo === undefined ||
      expectedRepo === undefined ||
      actualRepo !== expectedRepo ||
      MATCHED_FIELDS.some((field) => receipt[field] !== facts[field]) ||
      receipt.effort !== facts.level ||
      receipt.sandboxMode !== facts.mode ||
      receipt.taskSha256 !== sha256Hex(facts.taskBytes)
    ) {
      return yield* refuse("receipt-mismatch");
    }
    const [issuedMs, launchMs, expMs] = [
      parseStrictUtcMs(receipt.issuedAt)!,
      parseStrictUtcMs(receipt.launchBy)!,
      parseStrictUtcMs(receipt.expiresAt)!,
    ];
    const cap = Math.min(
      parseStrictUtcMs(active.policy.expiresAt)!,
      parseStrictUtcMs(active.policy.retentionConfirmedThrough)!,
      parseStrictUtcMs(active.policy.trainingOffConfirmedThrough)!,
      parseStrictUtcMs(policyRepo.expiresAt)!,
    );
    if (expMs > cap) return yield* refuse("receipt-malformed");
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs < issuedMs || nowMs >= launchMs || nowMs >= expMs)
      return yield* refuse("receipt-expired");
    return { key, receipt, policy: active.policy, policyRepo, policySha256: active.policySha256 };
  },
);
