// oxlint-disable effecttsgo/node-builtin-import -- The mount plan needs Linux lstat and opendir without following worktree symlinks.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { Permission } from "@opencode/client/effect";
import {
  OPENCODE_TRIAL_SANDBOX_OPTION,
  OpenCodeTrialSandboxMode,
  type ModelSelection,
} from "@t3tools/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_HOME = "/trial-home";
const SANDBOX_BINARY = "/opt/opencode";
const LAUNCH_FILE = `${SANDBOX_HOME}/.launch`;
const isTrialMode = Schema.is(OpenCodeTrialSandboxMode);

const bootstrap = [
  `exec 3<${LAUNCH_FILE}`,
  "IFS= read -r OPENCODE_PASSWORD <&3",
  "IFS= read -r auth <&3",
  "exec 3<&-",
  `rm -- ${LAUNCH_FILE}`,
  "umask 077",
  'mkdir -p "$HOME/.local/share/opencode"',
  'printf "%s" "$auth" > "$HOME/.local/share/opencode/auth.json"',
  'export OPENCODE_PASSWORD OPENCODE_SERVER_PASSWORD="$OPENCODE_PASSWORD"',
  `exec ${SANDBOX_BINARY} "$@"`,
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
  ".github",
  ".opencode",
  ".claude",
  ".codex",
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
  "migration",
  "migrations",
  "systemd",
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

export function permissionRules(
  mode: OpenCodeTrialSandboxMode,
  policy: Pick<ProviderAdapterV2RuntimePolicy, "runtimeMode" | "interactionMode">,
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
    rule("external_directory", "deny"),
    ...protectedTrialGlobs.flatMap((resource): Permission.Rule[] => [
      { action: "read", resource, effect: "deny" },
      { action: "edit", resource, effect: "deny" },
    ]),
  ];
}

const protectedBasenames = new Set(protectedNames.map((name) => name.toLowerCase()));

function protectedPath(relative: string): boolean {
  const name = NodePath.basename(relative).toLowerCase();
  return (
    protectedBasenames.has(name) ||
    /\.env|\.(pem|key|p12|pfx)$|credential|secret|token|auth/.test(name) ||
    relative.toLowerCase().split("/").slice(-2).join("/") === "scripts/root"
  );
}

export interface TrialSandbox {
  readonly mode: OpenCodeTrialSandboxMode;
  readonly cwd: string;
  readonly command: string;
  readonly argv: ReadonlyArray<string>;
}

export interface TrialLaunch extends TrialSandbox {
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

async function worktreeMasks(cwd: string, directory: string, masks: string[]): Promise<void> {
  const entries = await NodeFSP.opendir(directory);
  for await (const entry of entries) {
    const file = NodePath.join(directory, entry.name);
    const info = await NodeFSP.lstat(file);
    if (protectedPath(NodePath.relative(cwd, file))) {
      if (info.isDirectory()) {
        masks.push("--tmpfs", file, "--remount-ro", file);
      } else if (info.isFile() && info.nlink === 1) {
        masks.push("--ro-bind", "/dev/null", file);
      } else {
        throw new Error("A protected path cannot be masked safely.");
      }
      continue;
    }
    if (info.isDirectory()) {
      await worktreeMasks(cwd, file, masks);
    } else if (!(info.isFile() && info.nlink === 1) && !info.isSymbolicLink()) {
      throw new Error("The trial worktree contains a hard link or special file.");
    }
  }
}

export const prepare = Effect.fn("OpenCodeTrialSandbox.prepare")(function* (input: {
  readonly mode: OpenCodeTrialSandboxMode;
  readonly cwd: string | null;
  readonly worktreesRoot: string;
  readonly binaryPath: string;
  readonly model: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  if ((yield* HostProcess.Platform) !== "linux" || input.cwd === null) {
    return yield* new TrialSandboxError({
      detail: "OpenCode trials require a Linux task worktree.",
    });
  }
  const executable = yield* resolveCommandPath(input.binaryPath, { env: input.environment });
  const cwd = input.cwd;
  return yield* Effect.tryPromise({
    try: async (): Promise<TrialSandbox> => {
      await NodeFSP.access(BWRAP, NodeFS.constants.X_OK);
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
        ].includes(top)
      ) {
        throw new Error("The trial cwd is not a managed task worktree.");
      }
      const git = await NodeFSP.lstat(NodePath.join(cwd, ".git"));
      if (!git.isFile() || git.nlink !== 1) {
        throw new Error("The trial cwd must be a linked Git worktree.");
      }
      await rejectNestedMounts(cwd);
      const masks: string[] = [];
      await worktreeMasks(cwd, cwd, masks);
      return {
        mode: input.mode,
        cwd,
        command: BWRAP,
        argv: [
          // Keep namespace and toolchain flags aligned with uit-router's bench/opencode/bench.py.
          "--unshare-all",
          "--unshare-user",
          "--disable-userns",
          "--share-net",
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
          "/etc/ssl/certs/ca-certificates.crt",
          "/etc/ssl/certs/ca-certificates.crt",
          "--ro-bind",
          "/etc/resolv.conf",
          "/etc/resolv.conf",
          "--ro-bind",
          "/etc/nsswitch.conf",
          "/etc/nsswitch.conf",
          "--ro-bind",
          binary,
          SANDBOX_BINARY,
          input.mode === "opencode-trial-ro" ? "--ro-bind" : "--bind",
          cwd,
          cwd,
          ...masks,
          "--perms",
          "0600",
          "--file",
          "0",
          LAUNCH_FILE,
          "--remount-ro",
          "/",
          "--clearenv",
          ...Object.entries(trialEnvironment(input.model)).flatMap(([key, value]) => [
            "--setenv",
            key,
            value,
          ]),
          "--chdir",
          cwd,
          "--",
          "/bin/sh",
          "-ec",
          bootstrap,
          "opencode-trial",
        ],
      };
    },
    catch: (cause) =>
      new TrialSandboxError({
        detail: `OpenCode trial sandbox setup refused: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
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
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      instructions: [],
      plugin: [],
      mcp: {},
      enabled_providers: ["opencode-go"],
      model,
      small_model: model,
    }),
  };
}

export function launchInput(goKey: string, serverPassword: string): Uint8Array {
  const auth = JSON.stringify({ "opencode-go": { type: "api", key: goKey } });
  return new TextEncoder().encode(`${serverPassword}\n${auth}\n`);
}
