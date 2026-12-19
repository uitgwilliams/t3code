# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. When cloning is unavailable,
   the launcher can copy the main file under a WAL read transaction while the server runs. It
   copies the WAL after shutdown and checks that SQLite sees the same page count and latest event
   as the stopped database. A failed check falls back to an offline copy. Never overwrite a
   published snapshot on retry. Files outside SQLite (such as attachments) are outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

## G3 fork migrations

Register fork-only schema changes in [G3Migrations](../../apps/server/src/persistence/G3Migrations.ts).
Its SQLite ledger runs after the upstream sequence and has its own increasing IDs. The launcher
uses the upstream sequence for compatibility checks.

G3 builds before the separate ledger recorded `ProjectLeadThread` as upstream `121`. G3 mirrors
that receipt and keeps the original so those builds can reopen an existing database during desktop
recovery. Fresh G3 databases carry only the fork receipt and should stay on builds that support it.

When a rebased build applies upstream's own `121`, it replaces the legacy receipt in the same
transaction as the upstream migration, after verifying the fork ledger has its copy. This also
applies to bounded runs. Pre-ledger G3 builds reject the new receipt during startup history
validation. Downgrading across that boundary requires restoring a database snapshot from before
the rebase. Desktop startup recovery checks the native database read-only and only offers a
reinstall past that boundary if the last successful launch recorded the same upstream receipts.
When recovery cannot verify the primary database, it offers the releases page instead.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
