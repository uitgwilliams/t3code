<!-- Fork-local (G3): keep this file on upstream syncs; re-check section names when AGENTS.md headings change. -->

# T3 Code agent instructions

AGENTS.md is the full source of truth and wins on any conflict.

## Always follow

- Never `pkill -f`, `pgrep | kill`, or kill a PID found by matching a name, path, or worktree string. Kill only a PID captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
- Never start a server against `~/.t3/userdata`, open it read-write, or clean it up. Never start a server against a raw copy; use the sanitized dev database procedure in Dev servers and test data.
- Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev; dev is single-origin and Vite proxies the required routes.
- Do not run repo-wide checks (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked; CI owns the full suite.
- Never make a PR unless asked.
- Run `vp run check:changed` before you push.

## Read before acting

Read the named section of AGENTS.md:

| Before                                                                            | Section                         |
| --------------------------------------------------------------------------------- | ------------------------------- |
| Calling frontend work done                                                        | Hit every surface               |
| Installing dependencies, running dev servers, Metro or builds, or using test data | Dev servers and test data       |
| Testing or verifying changes, including UI                                        | Verifying                       |
| Changing model-facing text                                                        | Evals                           |
| Working on pull requests                                                          | Pull requests                   |
| Changing documentation                                                            | Documentation                   |
| Writing code                                                                      | Taste                           |
| Orienting in the codebase or choosing code and internal docs locations            | Where code lives; Documentation |
| Planning or keeping work artifacts                                                | Plans and work artifacts        |
