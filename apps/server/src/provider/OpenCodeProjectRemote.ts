import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type { VcsProcess } from "../vcs/VcsProcess.ts";

const PUBLIC_OPENCODE_REPO_URL =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)uitgwilliams\/t3code(?:\.git)?$/;

function parseRepositoryName(url: string): string | undefined {
  const match =
    /^(?:git@[A-Za-z0-9.-]+:|(?:https|ssh):\/\/(?:[^/@?#\s]+@)?[A-Za-z0-9.-]+(?::\d+)?\/)([^/?#:\s]+)\/([^/?#:\s]+)$/.exec(
      url,
    );
  if (match === null) return undefined;
  const repo = `${match[1]}/${match[2]!.replace(/\.git$/i, "")}`.toLowerCase();
  return /^[a-z0-9][a-z0-9._-]*\/(?!\.{1,2}$)[a-z0-9._-]+$/.test(repo) && !repo.endsWith(".git")
    ? repo
    : undefined;
}

const unknownRemote = { isPublic: false, repo: undefined } as const;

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
  return { isPublic: PUBLIC_OPENCODE_REPO_URL.test(raw), repo: parseRepositoryName(raw) };
});
