import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type { VcsProcess } from "../vcs/VcsProcess.ts";

const PUBLIC_OPENCODE_REPO_URL =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)uitgwilliams\/t3code(?:\.git)?$/;

const OPENCODE_PRIVATE_GIT_HOST = "github.com" as const;

const VALID_GIT_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const VALID_REPO_SLUG = /^[a-z0-9][a-z0-9._-]*\/(?!\.{1,2}$)[a-z0-9._-]+$/;

export function isValidOpenCodePrivateRepo(value: string): boolean {
  const parts = value.split("/");
  if (parts.length === 2) {
    return VALID_REPO_SLUG.test(value) && !value.endsWith(".git");
  }
  if (parts.length === 3) {
    const [host, owner, name] = parts;
    const slug = `${owner}/${name}`;
    return (
      host!.toLowerCase() === OPENCODE_PRIVATE_GIT_HOST &&
      VALID_REPO_SLUG.test(slug) &&
      !slug.endsWith(".git")
    );
  }
  return false;
}

export function qualifyOpenCodePrivateRepo(repo: string, host?: string): string | undefined {
  if (host !== undefined) {
    const normalizedHost = host.toLowerCase();
    const normalizedRepo = repo.toLowerCase();
    if (
      normalizedHost !== OPENCODE_PRIVATE_GIT_HOST ||
      !VALID_REPO_SLUG.test(normalizedRepo) ||
      normalizedRepo.endsWith(".git")
    )
      return undefined;
    return `${OPENCODE_PRIVATE_GIT_HOST}/${normalizedRepo}`;
  }
  if (!isValidOpenCodePrivateRepo(repo)) return undefined;
  const parts = repo.split("/");
  return parts.length === 3
    ? `${OPENCODE_PRIVATE_GIT_HOST}/${parts[1]}/${parts[2]}`
    : `${OPENCODE_PRIVATE_GIT_HOST}/${repo}`;
}

function parseRemoteIdentity(
  url: string,
): { readonly host: string; readonly repo: string } | undefined {
  const match =
    /^(?:git@([A-Za-z0-9.-]+):|(https|ssh):\/\/(?:[^/@?#\s]+@)?([A-Za-z0-9.-]+)(?::(\d+))?\/)([^/?#:\s]+)\/([^/?#:\s]+)$/.exec(
      url,
    );
  if (match === null) return undefined;
  const scheme = match[2];
  const port = match[4];
  if (
    port !== undefined &&
    !((scheme === "https" && port === "443") || (scheme === "ssh" && port === "22"))
  )
    return undefined;
  const host = (match[1] ?? match[3])!.toLowerCase();
  const repo = `${match[5]}/${match[6]!.replace(/\.git$/i, "")}`.toLowerCase();
  if (!VALID_GIT_HOST.test(host) || !VALID_REPO_SLUG.test(repo) || repo.endsWith(".git"))
    return undefined;
  return { host, repo };
}

const unknownRemote = { isPublic: false, host: undefined, repo: undefined } as const;

export const inspectOpenCodeProjectRemote = Effect.fn("OpenCodeProjectRemote.inspect")(function* (
  git: VcsProcess["Service"],
  cwd: string,
  options?: { readonly requireRoot?: boolean },
) {
  const home = yield* HostProcess.HomeDirectory;
  const run = (args: ReadonlyArray<string>, effective = false) =>
    git
      .run({
        operation: "OpenCodeProjectRemote.inspect",
        command: "git",
        cwd,
        args: ["-c", "core.fsmonitor=false", "-c", "core.commitGraph=false", ...args],
        env: {
          ...(effective
            ? {}
            : {
                GIT_CONFIG: undefined,
                GIT_CONFIG_COUNT: undefined,
                GIT_CONFIG_PARAMETERS: undefined,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "/dev/null",
              }),
          ...(options?.requireRoot ? { GIT_NAMESPACE: undefined } : {}),
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          HOME: home,
        },
        maxOutputBytes: 8192,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 &&
          !result.stdoutTruncated &&
          !result.stdoutInvalidUtf8 &&
          !result.stderrTruncated &&
          result.stderr === ""
            ? result.stdout
            : undefined,
        ),
        Effect.orElseSucceed(() => undefined),
      );

  const top = yield* run(["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
  if (!top?.startsWith("true\n") || !top.endsWith("\n")) return unknownRemote;
  if (options?.requireRoot && top !== "true\n\n") return unknownRemote;

  const [configured, fetch, push] = yield* Effect.all(
    [
      run(["config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url"]),
      run(["remote", "get-url", "--all", "origin"], true),
      run(["remote", "get-url", "--push", "--all", "origin"], true),
    ],
    { concurrency: 3 },
  );
  const raw = configured?.endsWith("\0") ? configured.slice(0, -1) : undefined;
  if (!raw || /[\0\r\n]/.test(raw) || fetch !== `${raw}\n` || push !== fetch) return unknownRemote;
  const identity = parseRemoteIdentity(raw);
  return {
    isPublic: PUBLIC_OPENCODE_REPO_URL.test(raw),
    host: identity?.host,
    repo: identity?.repo,
  };
});
