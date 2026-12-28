# OpenCode

Run OpenCode **1.14.19+** or **OpenCode 2.0.18+** in T3 Code. Install and authenticate OpenCode on the server machine, then enable it in **Settings → Providers** (see [provider setup](./install.md#providers)).

## OpenCode 1.x vs. 2.x

T3 Code detects your installed version automatically. OpenCode 1.x has **Limited support**.

- OpenCode 2 ships as a separate package (`@opencode/cli`, e.g. `npm install -g @opencode/cli`). T3 Code's update button upgrades your installed package without switching 1.x to 2.x.
- When you steer an active turn in OpenCode 2, T3 asks OpenCode to move blocking shell commands and eligible Code Mode scripts to the background. OpenCode can then read your message while the work continues. Queuing a message leaves the work in the foreground.
- Do not run 1.x and 2.x side by side on the same machine—OpenCode 2 converts the shared database on first run. Existing 1.x threads continue on 2.x.

## Local or external server

- **Managed local server** (default): Leave **Server URL** empty. Uses your configured password, `OPENCODE_SERVER_PASSWORD`, or a generated password.
- **External server**: Set **Server URL** and password in provider settings (does not forward local `OPENCODE_SERVER_PASSWORD`).
- **Updating a local service**: When **Server URL** points to a local OpenCode background service (using its exact host/port—`127.0.0.1` for `0.0.0.0`, `[::1]` for `[::]`, not `localhost`), T3 Code upgrades the CLI and restarts the service (interrupting active turns; configure service env vars with `opencode service set env <name> <value>`). Other external servers must be restarted manually.

## Offline tests in write trials

Test support is off by default. On Linux, an administrator can enable it with a prepared dependency image that matches the trial's starting lockfile. The service account is trusted to keep the verified Node binary and dependency paths unchanged until they are mounted read-only.

Each test-enabled round has a two-hour limit, 4 GiB of memory, no swap, two CPUs and 512 tasks. Run one test file with `t3-trial-test <file>`. The helper's ten-minute timeout is a convenience. A blocked operation can look like an ordinary command failure, and a passing test still needs CI verification. Repeat the original claim to start another round while T3 Code still has proof that the previous round finished and copied its changes back. A Stop, cancellation, limit or safety failure, refused copy-back, missing result, restart, or failed start of a later round ends the trial. Start a new thread in those cases. If T3 Code crashes, the current job can continue until its own limit, for up to two hours, and its changes are never copied back.

For a write trial without test support, repeat the original claim in the first message after idle release or a T3 Code restart. T3 Code must be able to verify the original admitted message in that thread and confirm that every run from that message onward finished cleanly. Pressing Stop while the thread is already idle is fine if there is no work left to stop. If Stop ends background work, a process survives cancellation, a run is interrupted, cancelled, fails, fails to start, is refused, or cannot be verified, start a new trial thread. This includes runs whose changes could not be copied back and runs interrupted by a restart.

Once a session accepts its opening message, later messages in that session, including `/compact`, can omit the claim. Any claim they include must match the original. T3 Code can wake a live session for background work without a claim. An automatic wake cannot reopen a released trial.

To enable read-only access to protected source files in write trials, set `sourceRead` to `true` in `~/.config/uit-agent/opencode-test-support.json` on the server. Set `publicSourceRepo` to `owner/repo` for a public GitHub repository with an HTTPS origin. T3 Code relies on you to confirm that the repository is public. The file also requires `schema` set to `1`, a `testSupport` boolean, a `dependencyPath` string, and a `dependencySha256` string of 64 lowercase hex digits. Set `testSupport` to `false` for source reads alone.

Each session checks the checkout's origin, its local record of the remote main branch, and whether each file matches the starting revision byte for byte. Only eligible tracked `.ts`, `.tsx`, `.js`, `.mjs`, and `.cjs` files can open. Dotfiles, files in dot directories, and key, certificate, and data file types stay hidden. Extra path exclusions still apply. Source reads are off by default, and trials cannot claim or change the exposed files.

## Compaction, approvals, and catalog refresh

- **Compaction**: Send `/compact` manually, or configure `compaction` (`auto`, `buffer`, `keep.tokens`) in `opencode.json` on OpenCode 2.
- **Background compaction**: Turn on **Settings → Labs → Background compaction** to prepare a summary before the context fills up. Preparing a summary uses tokens even if you never need it.
  - On OpenCode 1.x, T3 Code prepares the summary in a copy of the session.
  - On OpenCode 2.3.1+, OpenCode prepares the summary itself. The switch takes effect the next time T3 Code starts the OpenCode server. It leaves running sessions alone and respects `compaction.background: false` and `compaction.auto: false`. If you set **Server URL**, configure background compaction on that server instead.
    - If T3 Code can't parse `OPENCODE_CONFIG_CONTENT`, for example because it contains an unquoted `{env:CONFIG}` substitution, it passes the value to OpenCode unchanged. Background compaction can stay on even with Labs off. To disable it, set `compaction.background` to `false` in OpenCode's configuration.
  - On OpenCode 2.1.4 through 2.3.0, only OpenCode's experimental `background_compaction` flag controls this feature. Earlier 2.x versions lack it. Upgrade to 2.3.1 or later to use the Labs switch.
- **Approvals**: Follows [permission modes](./permission-modes.md); **Auto** behaves like **Supervised**. Reading `.env` / `.env.local` asks for approval in restricted modes (`.env.example` is allowed). **Allow for workspace** applies across all OpenCode sessions sharing that workspace—use **Allow once** on shared servers.
- **Refreshing provider status**: After upgrading OpenCode outside T3 Code or changing credentials or config, select **Refresh provider status** (web/desktop) or **Refresh providers** (mobile). This lets T3 Code detect the new version and settings. Local helper caches clear after 30 seconds of inactivity. External servers may need a restart. Project-specific models in `opencode.json` load when opening that project's model picker.
