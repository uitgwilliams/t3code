// oxlint-disable effecttsgo/node-builtin-import -- Validate the Linux mount sources and the linked worktree before assembling Bubblewrap arguments.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { Permission } from "@opencode/client/effect";
import {
  OPENCODE_TRIAL_SANDBOX_OPTION,
  OpenCodeTrialSandboxMode,
  type ModelSelection,
} from "@t3tools/contracts";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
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
const SANDBOX_BINARY = "/opt/opencode";
const LAUNCH_FILE = `${SANDBOX_HOME}/.launch`;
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
): ReadonlyArray<Permission.Rule> {
  const writable = mode === "opencode-trial-rw-sandbox" && policy.interactionMode !== "plan";
  const shell = writable && policy.runtimeMode === "full-access";
  const edit = shell || (writable && policy.runtimeMode === "auto-accept-edits");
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

export interface TrialSandbox {
  readonly mode: OpenCodeTrialSandboxMode;
  readonly cwd: string;
  readonly command: string;
  readonly model: string;
  readonly argv: ReadonlyArray<string>;
  readonly checkInputs: (
    text: string,
    attachments: ReadonlyArray<string>,
  ) => Effect.Effect<void, TrialWorkspaceError>;
  readonly writeBack: Effect.Effect<void, TrialWorkspaceError>;
}

export interface TrialLaunch extends Pick<
  TrialSandbox,
  "mode" | "cwd" | "command" | "argv" | "model"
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

async function rejectNestedMounts(cwd: string): Promise<void> {
  const mountInfo = await NodeFSP.readFile("/proc/self/mountinfo", "utf8");
  for (const line of mountInfo.trimEnd().split("\n")) {
    const mountPoint = line
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      );
    if (mountPoint === undefined || inside(cwd, mountPoint) || mountPoint === cwd) {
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

function taskInputs(cwd: string, isOmitted: (relative: string) => boolean) {
  let admitted = false;
  return Effect.fn("OpenCodeTrialSandbox.checkInputs")(function* (
    text: string,
    attachments: ReadonlyArray<string>,
  ) {
    yield* Effect.try({
      try: () => {
        const claims = Array.from(text.matchAll(/^Lead claim:\s*(\{[^\r\n]*\})\s*$/gm));
        if (claims.length > 1 || (claims.length === 0 && !admitted))
          throw new Error("OpenCode trials require a single protected-work claim.");
        const claim = claims[0]?.[1] === undefined ? undefined : decodeClaim(claims[0][1]);
        if (
          claim &&
          (!/^[\w.-]+\/[\w.-]+$/.test(claim.repo) ||
            protectedRepos.has(claim.repo.split("/")[1]!.toLowerCase()))
        ) {
          throw new Error("OpenCode trials exclude protected repositories.");
        }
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
        admitted = true;
      },
      catch: (cause) =>
        new TrialWorkspaceError({
          detail:
            cause instanceof Error ? cause.message : "Could not screen OpenCode trial inputs.",
        }),
    });
  });
}

export const prepare = Effect.fn("OpenCodeTrialSandbox.prepare")(function* (input: {
  readonly mode: OpenCodeTrialSandboxMode;
  readonly cwd: string | null;
  readonly ownedWorktree: string | undefined;
  readonly worktreesRoot: string;
  readonly binaryPath: string;
  readonly model: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly extraProtectedPathGlobs: ReadonlyArray<string>;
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
  const executable = yield* resolveCommandPath(input.binaryPath, { env: input.environment });
  const cwd = input.cwd;
  const binary = yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.access(BWRAP, NodeFS.constants.X_OK);
      await NodeFSP.access(trialNetworkPython, NodeFS.constants.X_OK);
      if (executable === null) throw new Error("The OpenCode executable could not be resolved.");
      const binary = await NodeFSP.realpath(executable);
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
      return binary;
    },
    catch: (cause) =>
      new TrialSandboxError({
        detail: trialSetupErrorDetail(cause, "Could not prepare the OpenCode trial sandbox"),
      }),
  });
  const workspace = yield* prepareWorktree({
    cwd,
    protectedPath: (path) => protectedPath(path, input.extraProtectedPathGlobs),
    writable: input.mode === "opencode-trial-rw-sandbox",
  });
  return {
    mode: input.mode,
    cwd,
    command: BWRAP,
    model: input.model,
    checkInputs: taskInputs(cwd, workspace.isOmitted),
    writeBack: input.mode === "opencode-trial-rw-sandbox" ? workspace.writeBack : Effect.void,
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
