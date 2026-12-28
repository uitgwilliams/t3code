// oxlint-disable effecttsgo/node-builtin-import -- Validate the Linux mount sources and the linked worktree before assembling Bubblewrap arguments.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { Permission } from "@opencode/client/effect";
import {
  OPENCODE_TRIAL_SANDBOX_OPTION,
  OpenCodeTrialSandboxMode,
} from "@t3tools/contracts/providerPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { makeTestLimits } from "./OpenCodeTestLimits.ts";
import type { OpenCodeTrialBinary } from "./OpenCodeTrialConfig.ts";
import {
  trialGoBaseUrl,
  trialNetworkBootstrap,
  trialNetworkDirectory,
  trialNetworkPython,
} from "./OpenCodeTrialNetwork.ts";
import {
  prepareWorktree,
  trialGit,
  trialSetupErrorDetail,
  TrialWorkspaceError,
} from "./OpenCodeTrialWorktree.ts";

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_HOME = "/trial-home";
const TEST_BIN = "/opt/trial-bin";
const SANDBOX_BINARY = "/opt/opencode";
const LAUNCH_FILE = `${SANDBOX_HOME}/.launch`;
const PINNED_BINARY_COPY_CHUNK_BYTES = 1024 * 1024;
const NOFOLLOW_READ_FLAGS =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const isTrialMode = Schema.is(OpenCodeTrialSandboxMode);

const bootstrap = [
  `exec 3<${LAUNCH_FILE}`,
  "IFS= read -r OPENCODE_PASSWORD <&3",
  "exec 3<&-",
  `rm -- ${LAUNCH_FILE}`,
  'export OPENCODE_PASSWORD OPENCODE_SERVER_PASSWORD="$OPENCODE_PASSWORD"',
  'exec "$@"',
].join("\n");

export const trialSandboxOption = (selection: ModelSelection) =>
  selection.options?.find((option) => option.id === OPENCODE_TRIAL_SANDBOX_OPTION)?.value;

export function trialSandboxMode(selection: ModelSelection): OpenCodeTrialSandboxMode | undefined {
  const options = selection.options?.filter(
    (option) => option.id === OPENCODE_TRIAL_SANDBOX_OPTION,
  );
  const value = options?.[0]?.value;
  return options?.length === 1 && isTrialMode(value) ? value : undefined;
}

const protectedNames = [
  ".git",
  ".gitconfig",
  ".gitattributes",
  ".gitmodules",
  "gitconfig",
  "gitdir",
  "commondir",
  "config.worktree",
  ".github",
  ".opencode",
  ".claude",
  ".codex",
  ".agent",
  ".agents",
  ".gemini",
  ".ssh",
  ".gnupg",
  "uit-agent",
  ".t3",
  "opencode.json",
  "opencode.jsonc",
  "AGENTS.md",
  "CLAUDE.md",
  "instructions.md",
  "secrets-registry.md",
  "config-inventory.json",
  "hooks-policy.json",
  "policies",
  "hooks",
  ".githooks",
  ".git-hooks",
  ".husky",
  ".vite-hooks",
  "migration",
  "migrations",
  "systemd",
  "bair-ci",
  "codeowners",
  "dependabot.yml",
  "dependabot.yaml",
  "sudoers",
  "sudoers.d",
  "uit-safe-merge",
];

const protectedTrialGlobs = [
  ...protectedNames.flatMap((name) => [name, `${name}/*`, `*/${name}`, `*/${name}/*`]),
  "*scripts/root*",
  "*.env*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*credential*",
  "*secret*",
  "*token*",
  "*auth*",
];

export const trialSandboxInstructions =
  "Dependencies are not installed in this sandbox; do not install packages or run tests, typecheck, or builds, and state what checks should be run instead.";
export const trialTestInstructions =
  "Run one test file with t3-trial-test <file>. Treat a passing trial test as provisional. CI must verify the change. Do not install packages.";
export const missingClaimOnResume =
  "OpenCode write trials cannot be resumed without the original claim. Start a new trial thread.";

const claimRecord = Schema.fromJsonString(
  Schema.Struct({
    sessionId: Schema.String,
    messageId: MessageId,
    digest: Schema.String,
    tested: Schema.optionalKey(Schema.Boolean),
  }),
);
const encodeClaimRecord = Schema.encodeSync(claimRecord);
const decodeClaimRecord = Schema.decodeUnknownSync(claimRecord);
const claimDigest = (claim: string) => NodeCrypto.createHash("sha256").update(claim).digest("hex");
const claimLines = (text: string) =>
  Array.from(text.matchAll(/^Lead claim:\s*(\{[^\r\n]*\})\s*$/gm));

export function writeClaimMarker(stateDir: string, threadId: string) {
  const hash = NodeCrypto.createHash("sha256").update(threadId).digest("hex");
  const marker = NodePath.join(stateDir, `opencode-write-claim-${hash}`);
  return {
    status: Effect.promise(() =>
      NodeFSP.lstat(marker).then(
        (entry) => (entry.isFile() ? ("present" as const) : ("unreadable" as const)),
        (cause: NodeJS.ErrnoException) => (cause.code === "ENOENT" ? "absent" : "unreadable"),
      ),
    ),
    record: (admission?: {
      sessionId: string;
      messageId: MessageId;
      claim: string;
      tested?: true;
    }) =>
      Effect.tryPromise({
        try: async () => {
          await using directory = await NodeFSP.open(stateDir, NodeFS.constants.O_DIRECTORY);
          await using file = await NodeFSP.open(marker, "wx", 0o600);
          if (admission !== undefined) {
            const { claim, ...identity } = admission;
            await file.writeFile(encodeClaimRecord({ ...identity, digest: claimDigest(claim) }));
          }
          await file.sync();
          await directory.sync();
        },
        catch: () => new TrialWorkspaceError({ detail: missingClaimOnResume }),
      }),
    recover: Effect.fn("OpenCodeTrialSandbox.recoverClaim")(function* (
      sessionId: string,
      cwd: string | null,
      readMessage: (messageId: MessageId, tested: boolean) => Effect.Effect<string | undefined>,
    ) {
      const saved = yield* Effect.promise(async () => {
        try {
          // A later worktree exchange must never publish into server state.
          if (cwd === null || isAtOrInside(cwd, await NodeFSP.realpath(stateDir))) return undefined;
          await using file = await NodeFSP.open(marker, NOFOLLOW_READ_FLAGS);
          return (await file.stat()).isFile()
            ? decodeClaimRecord(await file.readFile("utf8"))
            : undefined;
        } catch {
          return undefined;
        }
      });
      if (saved?.sessionId !== sessionId) return undefined;
      const tested = saved.tested === true;
      const text = yield* readMessage(saved.messageId, tested);
      if (text === undefined) return undefined;
      const raw = claimLines(text)[0]?.[1];
      if (raw === undefined || claimDigest(raw) !== saved.digest) return undefined;
      const inputs = taskInputs("/", () => false, true);
      return yield* inputs.checkInputs(text, []).pipe(
        Effect.map(() => ({ claim: inputs.claim(), tested })),
        Effect.orElseSucceed(() => undefined),
      );
    }),
  };
}

export const trialResultsDirectory = (stateDir: string, sessionId: string) =>
  NodePath.join(
    stateDir,
    "opencode-trial-results",
    NodeCrypto.createHash("sha256").update(sessionId).digest("hex"),
  );

export const testTrialStarted = (stateDir: string, sessionId: string) =>
  Effect.promise(async () => {
    const directory = trialResultsDirectory(stateDir, sessionId);
    try {
      for (const job of await NodeFSP.readdir(directory)) {
        if (!job.startsWith("job-")) continue;
        if (
          await NodeFSP.access(NodePath.join(directory, job, "released")).then(
            () => true,
            (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
          )
        )
          return true;
      }
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code !== "ENOENT";
    }
  });

const packageManagerDenyResources = [
  "npm",
  "npx",
  "yarn",
  "pnpm",
  "corepack",
  "vp i",
  "vp install",
].flatMap((command) => [command, `${command} *`]);

export function permissionRules(
  mode: OpenCodeTrialSandboxMode,
  policy: Pick<ProviderAdapterRuntimePolicy, "runtimeMode" | "interactionMode">,
  readableSource: ReadonlyArray<string> = [],
  cwd?: string,
): ReadonlyArray<Permission.Rule> {
  const writable = mode === "opencode-trial-rw-sandbox" && policy.interactionMode !== "plan";
  const shell = writable && policy.runtimeMode === "full-access";
  const edit = shell || (writable && policy.runtimeMode === "auto-accept-edits");
  const paths =
    cwd !== undefined && /^\/[\w./+-]+(?![\s\S])/.test(cwd)
      ? readableSource.flatMap((path) => [path, NodePath.join(cwd, path)])
      : readableSource;
  const rule = (action: string, effect: Permission.Rule["effect"]): Permission.Rule => ({
    action,
    resource: "*",
    effect,
  });
  return [
    rule("*", "deny"),
    rule("read", "allow"),
    rule("glob", "allow"),
    rule("grep", "allow"),
    rule("shell", shell ? "allow" : "deny"),
    rule("bash", shell ? "allow" : "deny"),
    rule("edit", edit ? "allow" : "deny"),
    rule("task", "deny"),
    rule("subagent", "deny"),
    rule("webfetch", "deny"),
    rule("external_directory", "deny"),
    // Last matching rule wins; package-manager denies must follow the shell/bash allows.
    ...(shell
      ? packageManagerDenyResources.flatMap((resource): Permission.Rule[] => [
          { action: "shell", resource, effect: "deny" },
          { action: "bash", resource, effect: "deny" },
        ])
      : []),
    ...protectedTrialGlobs.flatMap((resource): Permission.Rule[] => [
      { action: "read", resource, effect: "deny" },
      { action: "edit", resource, effect: "deny" },
    ]),
    ...(mode === "opencode-trial-rw-sandbox"
      ? paths.flatMap((resource): Permission.Rule[] => [
          { action: "read", resource, effect: "allow" },
          { action: "edit", resource, effect: "deny" },
        ])
      : []),
  ];
}

const protectedBasenames = new Set(protectedNames.map((name) => name.toLowerCase()));

function matchesPathGlob(parts: ReadonlyArray<string>, glob: string): boolean {
  const matches = (part: string, pattern: string) =>
    NodePath.posix.matchesGlob(`x${part}`, `x${pattern.replace(/[{}()]/g, "\\$&")}`);
  if (!glob.includes("/")) return parts.some((part) => matches(part, glob));
  let offsets = new Set([0]);
  for (const pattern of glob.split("/")) {
    const next = new Set<number>();
    for (const offset of offsets) {
      if (pattern === "**") {
        for (let index = offset; index <= parts.length; index++) next.add(index);
      } else {
        const part = parts[offset];
        if (part !== undefined && matches(part, pattern)) next.add(offset + 1);
      }
    }
    offsets = next;
  }
  return offsets.size > 0;
}

function protectedPath(relative: string, extraGlobs: ReadonlyArray<string>): boolean {
  const parts = relative.split("/");
  if (
    parts.some((part) => {
      const name = part.toLowerCase();
      return (
        protectedBasenames.has(name) ||
        /\.env|\.(pem|key|p12|pfx)$|credential|secret|token|auth/.test(name)
      );
    }) ||
    /(?:^|\/)scripts\/root(?:\/|$)/i.test(relative)
  )
    return true;
  return extraGlobs.some((glob) =>
    matchesPathGlob(
      parts.map((part) => part.toLowerCase()),
      glob.toLowerCase(),
    ),
  );
}

interface TrialInputContext {
  readonly inlineContextLength?: number;
  readonly continuing: boolean;
  readonly recordClaim?: (claim: string) => Effect.Effect<void, TrialWorkspaceError>;
  readonly requireClaim?: boolean;
}

export interface TrialSandbox {
  readonly mode: OpenCodeTrialSandboxMode;
  readonly cwd: string;
  readonly command: string;
  readonly model: string;
  readonly argv: ReadonlyArray<string>;
  readonly readableSource?: ReadonlyArray<string>;
  readonly tests?: {
    readonly args: (base: ReadonlyArray<string>) => ReadonlyArray<string>;
    readonly limits: ReturnType<typeof makeTestLimits>;
    readonly mountpoints: ReadonlyArray<string>;
    disabled?: boolean;
    started?: ReturnType<ReturnType<typeof makeTestLimits>["finish"]>;
  };
  readonly checkInputs: (
    text: string,
    attachments: ReadonlyArray<string>,
    context?: TrialInputContext,
  ) => Effect.Effect<void, TrialWorkspaceError>;
  readonly claim?: () => TrialClaim | undefined;
  readonly writeBack: <E>(
    checkAdmission: Effect.Effect<void, E>,
  ) => Effect.Effect<void, TrialWorkspaceError | E>;
}

export interface TrialLaunch extends Pick<
  TrialSandbox,
  "mode" | "cwd" | "command" | "argv" | "model" | "tests"
> {
  readonly goCredential: Redacted.Redacted<string>;
}

class TrialSandboxError extends Schema.TaggedError<TrialSandboxError>()(
  "OpenCodeTrialSandboxError",
  {
    detail: Schema.String,
  },
) {
  override get message() {
    return this.detail;
  }
}

const inside = (root: string, candidate: string) => candidate.startsWith(`${root}/`);
const isAtOrInside = (root: string, candidate: string) =>
  root === "/" ? candidate.startsWith("/") : candidate === root || inside(root, candidate);
const isInsideNodeModules = (filePath: string) => filePath.split("/").includes("node_modules");

export interface MountInfoEntry {
  readonly mountId: string;
  readonly device: string;
  readonly mountRoot: string;
  readonly mountPoint: string;
}

export interface FilesystemLocation {
  readonly device: string;
  readonly path: string;
}

function decodeMountInfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

export function parseMountInfo(content: string): ReadonlyMap<string, MountInfoEntry> {
  const trimmed = content.trimEnd();
  if (trimmed === "") {
    throw new Error("Could not verify filesystem mount information.");
  }
  const entries = new Map<string, MountInfoEntry>();
  for (const line of trimmed.split("\n")) {
    const fields = line.split(" ");
    const mountId = fields[0];
    const device = fields[2];
    const rawMountRoot = fields[3];
    const rawMountPoint = fields[4];
    if (
      mountId === undefined ||
      !/^\d+$/.test(mountId) ||
      device === undefined ||
      !/^\d+:\d+$/.test(device) ||
      rawMountRoot === undefined ||
      rawMountRoot === "" ||
      rawMountPoint === undefined
    ) {
      throw new Error("Could not verify filesystem mount information.");
    }
    const mountRoot = decodeMountInfoPath(rawMountRoot);
    const mountPoint = decodeMountInfoPath(rawMountPoint);
    if (!mountPoint.startsWith("/")) {
      throw new Error("Could not verify filesystem mount information.");
    }
    entries.set(mountId, { mountId, device, mountRoot, mountPoint });
  }
  return entries;
}

export function parseMountIdFromFdInfo(fdInfo: string): string {
  const match = /^mnt_id:\s*(\d+)\s*$/m.exec(fdInfo);
  if (match?.[1] === undefined) {
    throw new Error("Could not verify the pinned OpenCode binary mount identity.");
  }
  return match[1];
}

function joinSuperblockPath(mountRoot: string, relative: string): string {
  const base = mountRoot === "/" ? "" : mountRoot.replace(/\/+$/, "");
  if (relative === "") return base === "" ? "/" : base;
  return `${base}/${relative}`;
}

export function resolveMountLocation(input: {
  readonly mountId: string;
  readonly fdPath: string;
  readonly mounts: ReadonlyMap<string, MountInfoEntry>;
}): FilesystemLocation {
  const entry = input.mounts.get(input.mountId);
  if (entry === undefined) {
    throw new Error("Could not verify the pinned OpenCode binary mount identity.");
  }
  if (!entry.mountRoot.startsWith("/") || !input.fdPath.startsWith("/")) {
    throw new Error("Could not verify the pinned OpenCode binary filesystem location.");
  }
  if (input.fdPath === entry.mountPoint) {
    return { device: entry.device, path: joinSuperblockPath(entry.mountRoot, "") };
  }
  if (entry.mountPoint === "/") {
    return {
      device: entry.device,
      path: joinSuperblockPath(entry.mountRoot, input.fdPath.slice(1)),
    };
  }
  if (inside(entry.mountPoint, input.fdPath)) {
    return {
      device: entry.device,
      path: joinSuperblockPath(entry.mountRoot, input.fdPath.slice(entry.mountPoint.length + 1)),
    };
  }
  throw new Error("Could not verify the pinned OpenCode binary filesystem location.");
}

const isSameOrInsideLocation = (
  container: FilesystemLocation,
  candidate: FilesystemLocation,
): boolean => container.device === candidate.device && isAtOrInside(container.path, candidate.path);

async function filesystemLocationForHandle(
  handle: NodeFSP.FileHandle,
  mounts: ReadonlyMap<string, MountInfoEntry>,
): Promise<FilesystemLocation> {
  const fdInfo = await NodeFSP.readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
  const mountId = parseMountIdFromFdInfo(fdInfo);
  // realpath fails closed if the open handle was unlinked; readlink gives the mount-namespace path.
  const openedRealPath = await NodeFSP.realpath(`/proc/self/fd/${handle.fd}`);
  const fdPath = await NodeFSP.readlink(`/proc/self/fd/${handle.fd}`);
  if (fdPath !== openedRealPath) {
    throw new Error("Could not verify the pinned OpenCode binary filesystem location.");
  }
  return resolveMountLocation({ mountId, fdPath, mounts });
}

async function writeAll(handle: NodeFSP.FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write while staging the pinned OpenCode binary.");
    }
    offset += bytesWritten;
  }
}

// Hash while copying into a private per-launch file so neither rename-over nor in-place
// writes to the configured path can alter the bytes Bubblewrap mounts and executes.
async function stagePinnedBinary(
  pinned: OpenCodeTrialBinary,
  stagingParent: string,
  worktreesRoot: string,
  suppliedWorktreesRoot: string,
): Promise<{ readonly directory: string; readonly path: string }> {
  const isInManagedWorktrees = (candidate: string) =>
    isAtOrInside(worktreesRoot, candidate) || isAtOrInside(suppliedWorktreesRoot, candidate);
  if (isInsideNodeModules(pinned.path)) {
    throw new Error("The pinned OpenCode binary must not be inside node_modules.");
  }
  if (isInManagedWorktrees(pinned.path)) {
    throw new Error(
      "The pinned OpenCode binary must not reside inside the managed worktrees directory.",
    );
  }
  const resolvedParent = await NodeFSP.realpath(NodePath.dirname(pinned.path));
  if (isInsideNodeModules(resolvedParent)) {
    throw new Error("The pinned OpenCode binary must not resolve inside node_modules.");
  }
  if (isInManagedWorktrees(resolvedParent)) {
    throw new Error(
      "The pinned OpenCode binary must not reside inside the managed worktrees directory.",
    );
  }
  const resolved = await NodeFSP.realpath(pinned.path);
  if (isInsideNodeModules(resolved)) {
    throw new Error("The pinned OpenCode binary must not resolve inside node_modules.");
  }
  if (isInManagedWorktrees(resolved)) {
    throw new Error(
      "The pinned OpenCode binary must not reside inside the managed worktrees directory.",
    );
  }
  await using source = await NodeFSP.open(resolved, NOFOLLOW_READ_FLAGS);
  const openedPath = await NodeFSP.realpath(`/proc/self/fd/${source.fd}`);
  if (isInsideNodeModules(openedPath)) {
    throw new Error("The pinned OpenCode binary must not resolve inside node_modules.");
  }
  if (isInManagedWorktrees(openedPath)) {
    throw new Error(
      "The pinned OpenCode binary must not reside inside the managed worktrees directory.",
    );
  }
  const info = await source.stat({ bigint: true });
  if (!info.isFile()) {
    throw new Error("The pinned OpenCode binary must be a regular file.");
  }
  const directoryOpenFlags = NOFOLLOW_READ_FLAGS | NodeFS.constants.O_DIRECTORY;
  await using sourceParent = await NodeFSP.open(resolvedParent, directoryOpenFlags);
  await using rootHandle = await NodeFSP.open(worktreesRoot, directoryOpenFlags);
  await using projectHandle = await NodeFSP.open(stagingParent, directoryOpenFlags);
  const mounts = parseMountInfo(await NodeFSP.readFile("/proc/self/mountinfo", "utf8"));
  const pinLocation = await filesystemLocationForHandle(source, mounts);
  const pinParentLocation = await filesystemLocationForHandle(sourceParent, mounts);
  const rootLocation = await filesystemLocationForHandle(rootHandle, mounts);
  const projectLocation = await filesystemLocationForHandle(projectHandle, mounts);
  const protectedLocations: Array<FilesystemLocation> = [rootLocation, projectLocation];
  for (const entry of mounts.values()) {
    if (isAtOrInside(worktreesRoot, entry.mountPoint)) {
      if (!entry.mountRoot.startsWith("/")) {
        throw new Error("Could not verify the pinned OpenCode binary filesystem location.");
      }
      protectedLocations.push({ device: entry.device, path: entry.mountRoot });
    }
  }
  if (
    protectedLocations.some(
      (location) =>
        isSameOrInsideLocation(location, pinLocation) ||
        isSameOrInsideLocation(location, pinParentLocation),
    )
  ) {
    throw new Error(
      "The pinned OpenCode binary must not reside inside the managed worktrees directory.",
    );
  }

  const directory = await NodeFSP.mkdtemp(NodePath.join(stagingParent, ".opencode-trial-bin-"));
  const stagedPath = NodePath.join(directory, "opencode");
  try {
    {
      await using destination = await NodeFSP.open(
        stagedPath,
        NodeFS.constants.O_WRONLY |
          NodeFS.constants.O_CREAT |
          NodeFS.constants.O_EXCL |
          NodeFS.constants.O_NOFOLLOW,
        0o600,
      );
      const hash = NodeCrypto.createHash("sha256");
      const buffer = Buffer.allocUnsafe(PINNED_BINARY_COPY_CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await writeAll(destination, chunk);
      }
      if (hash.digest("hex") !== pinned.sha256) {
        throw new Error("The pinned OpenCode binary SHA-256 does not match the configured hash.");
      }
      await destination.chmod(0o500);
    }
    return { directory, path: stagedPath };
  } catch (cause) {
    await NodeFSP.rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

async function rejectNestedMounts(cwd: string): Promise<void> {
  const mounts = parseMountInfo(await NodeFSP.readFile("/proc/self/mountinfo", "utf8"));
  for (const entry of mounts.values()) {
    if (isAtOrInside(cwd, entry.mountPoint)) {
      throw new Error("The trial worktree must contain no mount points.");
    }
  }
}

const protectedRepos = new Set(["uit-router", "uit-gwserver-setup", "uit-mac-setup"]);
const leadClaim = Schema.Struct({
  repo: Schema.String,
  paths: Schema.NonEmptyArray(Schema.String),
});
const decodeClaim = Schema.decodeUnknownSync(Schema.fromJsonString(leadClaim));
export interface TrialClaim {
  readonly repo: string;
  readonly paths: ReadonlySet<string>;
}

async function checkRepository(cwd: string): Promise<void> {
  const env = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const root = (await trialGit(cwd, ["rev-parse", "--show-toplevel"], { env })).stdout.trimEnd();
  if (root !== cwd) throw new Error("The trial cwd must be a linked Git worktree.");
  const { stdout: remotes } = await trialGit(
    cwd,
    ["config", "--local", "--no-includes", "--get-regexp", "^remote\\..*\\.url$"],
    { env },
  );
  for (const remote of remotes.trim().split("\n")) {
    const url = remote.slice(remote.indexOf(" ") + 1).split(/[?#]/)[0] ?? "";
    const name = url
      .replace(/\/+$/, "")
      .split(/[:/]/)
      .at(-1)
      ?.toLowerCase()
      .replace(/\.git$/, "");
    if (name !== undefined && protectedRepos.has(name))
      throw new Error("OpenCode trials exclude protected repositories.");
  }
}

function taskInputs(
  cwd: string,
  isOmitted: (relative: string) => boolean,
  writable: boolean,
  priorClaim?: TrialClaim,
) {
  let admitted = priorClaim;
  const checkInputs = Effect.fn("OpenCodeTrialSandbox.checkInputs")(function* (
    text: string,
    attachments: ReadonlyArray<string>,
    context?: TrialInputContext,
  ) {
    const screenedClaim = yield* Effect.try({
      try: () => {
        if (writable && context?.continuing && admitted === undefined)
          throw new Error(missingClaimOnResume);
        const message = writable ? text.slice(context?.inlineContextLength) : text;
        const claims = claimLines(message);
        if (
          claims.length > 1 ||
          (claims.length === 0 && (admitted === undefined || context?.requireClaim)) ||
          (writable && Array.from(message.matchAll(/^Lead claim:/gm)).length !== claims.length)
        )
          throw new Error("OpenCode trials require a single protected-work claim.");
        const rawClaim = claims[0]?.[1];
        const claim = rawClaim === undefined ? undefined : decodeClaim(rawClaim);
        if (
          claim &&
          (!/^[\w.-]+\/[\w.-]+$/.test(claim.repo) ||
            protectedRepos.has(claim.repo.split("/")[1]!.toLowerCase()))
        ) {
          throw new Error("OpenCode trials exclude protected repositories.");
        }
        const paths = new Set<string>();
        for (const entry of claim?.paths ?? []) {
          const [path, relative] = entry.split(":");
          const candidate = relative ?? path ?? "";
          if (
            (relative !== undefined && entry !== `${claim!.repo}:${relative}`) ||
            candidate.split("/").some((part) => part === "" || part === "." || part === "..") ||
            /[*?\x5b\x5d\\]/.test(candidate) ||
            isOmitted(candidate)
          ) {
            throw new Error("The trial claim touches a protected, omitted, or invalid path.");
          }
          paths.add(candidate);
        }
        if (
          writable &&
          claim &&
          admitted &&
          (admitted.repo !== claim.repo ||
            admitted.paths.size !== paths.size ||
            ![...admitted.paths].every((path) => paths.has(path)))
        ) {
          throw new Error("OpenCode write trials cannot change the admitted claim.");
        }
        const mentions = text.match(/[\w.~/*?\x5b\x5d-]+/g) ?? [];
        for (const mention of [...mentions.filter((entry) => /[./]/.test(entry)), ...attachments]) {
          const path = mention.replace(/^(?:\.\/|~\/)+/, "").replace(/[.?]+$/, "");
          const relative = NodePath.relative(cwd, NodePath.resolve(cwd, path));
          if (
            path &&
            (isOmitted(path.replace(/^\/+/, "")) ||
              (relative && !relative.startsWith("../") && relative !== ".." && isOmitted(relative)))
          ) {
            throw new Error("OpenCode trial inputs touch a protected or omitted path.");
          }
        }
        return claim && rawClaim !== undefined && admitted === undefined
          ? { claim: { repo: claim.repo, paths }, rawClaim }
          : undefined;
      },
      catch: (cause) =>
        new TrialWorkspaceError({
          detail:
            cause instanceof Error ? cause.message : "Could not screen OpenCode trial inputs.",
        }),
    });
    if (screenedClaim !== undefined) {
      if (writable && context?.recordClaim !== undefined)
        yield* context.recordClaim(screenedClaim.rawClaim);
      admitted = screenedClaim.claim;
    }
  });
  return { checkInputs, claim: () => admitted };
}

export const prepare = Effect.fn("OpenCodeTrialSandbox.prepare")(function* (input: {
  readonly mode: OpenCodeTrialSandboxMode;
  readonly cwd: string | null;
  readonly ownedWorktree: string | undefined;
  readonly worktreesRoot: string;
  readonly binaryPath: string;
  readonly pinnedBinary?: OpenCodeTrialBinary;
  readonly model: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly extraProtectedPathGlobs: ReadonlyArray<string>;
  readonly readTestSupport?: ProviderHost["Service"]["readOpenCodeTestSupport"];
  readonly resultsDirectory?: string;
  readonly priorClaim?: TrialClaim;
}) {
  if ((yield* HostProcess.Platform) !== "linux" || input.cwd === null) {
    return yield* new TrialSandboxError({
      detail: "OpenCode trials require a Linux task worktree.",
    });
  }
  if (input.ownedWorktree !== input.cwd) {
    return yield* new TrialSandboxError({
      detail: "OpenCode trials require the delegate task's own worktree.",
    });
  }
  const executable =
    input.pinnedBinary === undefined
      ? yield* resolveCommandPath(input.binaryPath, { env: input.environment })
      : null;
  const cwd = input.cwd;
  const validated = yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.access(BWRAP, NodeFS.constants.X_OK);
      await NodeFSP.access(trialNetworkPython, NodeFS.constants.X_OK);
      const root = await NodeFSP.realpath(input.worktreesRoot);
      const realCwd = await NodeFSP.realpath(cwd);
      const top = `/${realCwd.split("/")[1]}`;
      if (
        cwd !== realCwd ||
        !inside(root, cwd) ||
        NodePath.relative(root, cwd).split("/").length !== 2 ||
        [
          "/dev",
          "/etc",
          "/proc",
          "/sys",
          "/usr",
          "/bin",
          "/sbin",
          "/lib",
          "/lib64",
          "/opt",
          SANDBOX_HOME,
          trialNetworkDirectory,
        ].includes(top)
      ) {
        throw new Error("The trial cwd is not a managed task worktree.");
      }
      const git = await NodeFSP.lstat(NodePath.join(cwd, ".git"));
      if (!git.isFile() || git.nlink !== 1) {
        throw new Error("The trial cwd must be a linked Git worktree.");
      }
      if (protectedRepos.has(NodePath.basename(NodePath.dirname(cwd)).toLowerCase())) {
        throw new Error("OpenCode trials exclude protected repositories.");
      }
      await checkRepository(cwd);
      await rejectNestedMounts(cwd);
      if (input.pinnedBinary !== undefined) {
        return { worktreesRoot: root, unpinnedBinary: undefined };
      }
      if (executable === null) throw new Error("The OpenCode executable could not be resolved.");
      return { worktreesRoot: root, unpinnedBinary: await NodeFSP.realpath(executable) };
    },
    catch: (cause) =>
      new TrialSandboxError({
        detail: trialSetupErrorDetail(cause, "Could not prepare the OpenCode trial sandbox"),
      }),
  });
  const suppliedWorktreesRoot = NodePath.resolve(input.worktreesRoot);
  const writable = input.mode === "opencode-trial-rw-sandbox";
  const readTests = writable ? input.readTestSupport : undefined;
  const sourceCandidate = (path: string) =>
    protectedPath(path, []) &&
    !input.extraProtectedPathGlobs.some((glob) =>
      matchesPathGlob(path.toLowerCase().split("/"), glob.toLowerCase()),
    );
  const image =
    readTests === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const commit = yield* Effect.tryPromise({
            try: () => trialGit(cwd, ["rev-parse", "--verify", "HEAD"]),
            catch: () => "start-commit-unavailable" as const,
          });
          return yield* readTests({
            cwd,
            startCommit: commit.stdout.trim(),
            worktreesRoot: suppliedWorktreesRoot,
            sourceCandidate,
          });
        }).pipe(
          Effect.catch((reason) =>
            Effect.logWarning("OpenCode test support is off.", { reason }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
  const stagedBinary =
    input.pinnedBinary === undefined
      ? undefined
      : yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              stagePinnedBinary(
                input.pinnedBinary!,
                NodePath.dirname(cwd),
                validated.worktreesRoot,
                suppliedWorktreesRoot,
              ),
            catch: (cause) =>
              new TrialSandboxError({
                detail: trialSetupErrorDetail(
                  cause,
                  "Could not prepare the pinned OpenCode binary",
                ),
              }),
          }),
          (staged) =>
            Effect.promise(() =>
              NodeFSP.rm(staged.directory, { recursive: true, force: true }).catch(() => undefined),
            ),
        );
  const binary = stagedBinary?.path ?? validated.unpinnedBinary!;
  const workspace = yield* prepareWorktree({
    cwd,
    protectedPath: (path) => protectedPath(path, input.extraProtectedPathGlobs),
    writable,
    sources: image?.sources,
  }).pipe(
    Effect.onError(() =>
      stagedBinary === undefined
        ? Effect.void
        : Effect.promise(() =>
            NodeFSP.rm(stagedBinary.directory, { recursive: true, force: true }).catch(
              () => undefined,
            ),
          ),
    ),
  );
  const results = input.resultsDirectory;
  if (workspace.sourceMountsFailed)
    yield* Effect.logWarning("OpenCode source reads are off.", { reason: "mount-preparation" });
  let missingCache: string | undefined;
  const tests: TrialSandbox["tests"] =
    image?.node === undefined || results === undefined
      ? undefined
      : yield* Effect.tryPromise({
          try: async () => {
            await NodeFSP.mkdir(results, { recursive: true, mode: 0o700 });
            const directory = await NodeFSP.mkdtemp(NodePath.join(results, "job-"));
            const limits = makeTestLimits(directory);
            const helper = NodePath.join(NodePath.dirname(workspace.directory), "trial-test");
            const tmpfsBytes = "67108864";
            const tmpfs = (target: string) => ["--size", tmpfsBytes, "--tmpfs", target];
            const args = [
              "--ro-bind",
              image.node,
              `${TEST_BIN}/node`,
              "--ro-bind",
              helper,
              `${TEST_BIN}/t3-trial-test`,
              "--setenv",
              "PATH",
              `${TEST_BIN}:/usr/bin:/bin`,
              ...tmpfs(`${SANDBOX_HOME}/.local/share/vitest`),
            ];
            // The trusted service user publishes immutable images. Node and the trees mount by checked path.
            for (const { source, target } of image.nodeModules) {
              const relativeParent = NodePath.dirname(target);
              if (workspace.isOmitted(relativeParent)) throw new Error();
              const parent = NodePath.join(workspace.directory, relativeParent);
              if (!(await NodeFSP.lstat(parent)).isDirectory()) throw new Error();
              const destination = NodePath.join(cwd, target);
              args.push("--ro-bind", source, destination);
              const caches =
                target === "node_modules"
                  ? [".vite", ".vite-temp", ".vitest-cache"]
                  : ["apps/server/node_modules", "apps/web/node_modules"].includes(target)
                    ? [".vite-temp"]
                    : [];
              for (const name of caches) {
                const cache = NodePath.join(source, name);
                if (!(await NodeFSP.lstat(cache).catch(() => undefined))?.isDirectory()) {
                  missingCache = NodePath.join(target, name);
                  throw new Error("Missing OpenCode test cache directory.");
                }
                args.push(...tmpfs(NodePath.join(destination, name)));
              }
            }
            await NodeFSP.writeFile(NodePath.join(directory, "test-limits.py"), limits.supervisor, {
              mode: 0o600,
            });
            await NodeFSP.writeFile(
              helper,
              '#!/bin/sh\n[ "$#" = 1 ] && [ -f "$1" ] || exit 2\ncase "$1" in -*) exit 2;; esac\nexec timeout -k 5s 10m ./node_modules/.bin/vp test run --cache=false "$(realpath -- "$1")"\n',
              { mode: 0o500 },
            );
            return {
              args: (base: ReadonlyArray<string>) => [
                ...base.flatMap((arg, i) =>
                  arg === "--tmpfs" && base[i + 1] === "/tmp" ? ["--size", tmpfsBytes, arg] : [arg],
                ),
                ...args,
              ],
              limits,
              mountpoints: image.nodeModules.map(({ target }) => target),
            };
          },
          catch: () => ({ reason: "mount-preparation", missingCache }),
        }).pipe(
          Effect.catch((failure) =>
            Effect.logWarning("OpenCode test support is off.", failure).pipe(Effect.as(undefined)),
          ),
        );
  if (input.priorClaim && [...input.priorClaim.paths].some(workspace.isOmitted)) {
    return yield* new TrialSandboxError({ detail: missingClaimOnResume });
  }
  const { checkInputs, claim } = taskInputs(cwd, workspace.isOmitted, writable, input.priorClaim);
  return {
    mode: input.mode,
    cwd,
    command: BWRAP,
    model: input.model,
    checkInputs,
    claim,
    readableSource: workspace.readableSource,
    ...(tests === undefined ? {} : { tests }),
    writeBack: writable
      ? (check) =>
          Effect.suspend(() =>
            workspace.writeBack(
              check,
              tests?.started === undefined ? undefined : tests.mountpoints,
              claim()?.paths,
            ),
          )
      : () => Effect.void,
    argv: [
      // Preserve the private network namespace when adopting changes to the bench mounts.
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--cap-drop",
      "ALL",
      "--new-session",
      "--die-with-parent",
      "--proc",
      "/proc",
      "--remount-ro",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--tmpfs",
      SANDBOX_HOME,
      "--ro-bind",
      "/usr",
      "/usr",
      "--tmpfs",
      "/usr/local",
      "--remount-ro",
      "/usr/local",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
      "--ro-bind",
      binary,
      SANDBOX_BINARY,
      input.mode === "opencode-trial-ro" ? "--ro-bind" : "--bind",
      workspace.directory,
      cwd,
      ...workspace.sourceMounts.flatMap((path) => [
        "--ro-bind",
        NodePath.join(workspace.directory, path),
        NodePath.join(cwd, path),
      ]),
      "--perms",
      "0600",
      "--file",
      "0",
      LAUNCH_FILE,
      "--clearenv",
      ...Object.entries(trialEnvironment(input.model)).flatMap(([key, value]) => [
        "--setenv",
        key,
        value,
      ]),
      "--chdir",
      cwd,
    ],
  } satisfies TrialSandbox;
});

function trialEnvironment(model: string): Record<string, string> {
  return {
    HOME: SANDBOX_HOME,
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TMPDIR: "/tmp",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      instructions: [],
      plugin: [],
      mcp: {},
      update: "disable",
      enabled_providers: ["opencode-go"],
      providers: {
        "opencode-go": {
          settings: { baseURL: trialGoBaseUrl, apiKey: "trial-proxy", encoding: "none" },
        },
      },
      model,
      small_model: model,
    }),
  };
}

export const trialServerArgs = (
  sandbox: TrialSandbox["argv"],
  networkDirectory: string,
  args: ReadonlyArray<string>,
) => [
  ...sandbox,
  "--bind",
  networkDirectory,
  trialNetworkDirectory,
  "--remount-ro",
  "/",
  "--",
  "/bin/sh",
  "-ec",
  bootstrap,
  "opencode-trial",
  trialNetworkPython,
  "-IS",
  "-c",
  trialNetworkBootstrap,
  SANDBOX_BINARY,
  ...args,
];

export const launchInput = (serverPassword: string): Uint8Array =>
  new TextEncoder().encode(`${serverPassword}\n`);
