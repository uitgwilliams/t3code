// @effect-diagnostics nodeBuiltinImport:off - SQLite must be opened with native read-only flags.
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

const DATABASE_NAMES = ["statev2.sqlite", "state.sqlite"] as const;
const SQLITE_SUFFIXES = ["", "-wal", "-shm", "-journal"];
const STATE_FILES = DATABASE_NAMES.flatMap((name) =>
  SQLITE_SUFFIXES.map((suffix) => name + suffix),
);
const SUPERVISOR_FILES = [
  "dev-runner-owner.txt",
  ...[
    "dev-runner.sqlite",
    "migrate-dev-db-lock.sqlite",
    "statev2.sqlite.migrate-dev-db-tmp",
  ].flatMap((name) => SQLITE_SUFFIXES.map((suffix) => name + suffix)),
];

export class DevRunnerUnsafeStateError extends Schema.TaggedError<DevRunnerUnsafeStateError>()(
  "DevRunnerUnsafeStateError",
  {
    path: Schema.String,
    findings: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const details = this.findings.map(({ category, count }) => `${category} (${count})`).join(", ");
    return `[dev-runner] Refusing backend startup on ${this.path}: ${details}. With dev stopped, run \`vp run migrate-dev-db\` or use a fresh isolated T3 home with Replay (dev). If you maintain a fixture copy, stop and sanitize it before starting dev.`;
  }
}

const ifMissing = <A>(effect: Effect.Effect<A, PlatformError.PlatformError>) =>
  effect.pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );

const unverifiedState = (path: string, cause: unknown) =>
  new DevRunnerUnsafeStateError({
    path,
    findings: [{ category: "state could not be inspected read-only", count: 1 }],
    cause,
  });

const inspectStateLocation = Effect.fn("dev-runner.inspectStateLocation")(
  function* (stateDir: string, sharedHome?: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveDir = path.join(
      sharedHome ?? path.join(yield* HostProcess.HomeDirectory, ".t3"),
      "userdata",
    );
    const platform = yield* HostProcess.Platform;
    const comparable = (file: string) => (platform === "linux" ? file : file.toLowerCase());
    const [statePath, livePath] = yield* Effect.all([
      ifMissing(fs.realPath(stateDir)),
      ifMissing(fs.realPath(liveDir)),
    ]);
    const resolveMissingDirectory = (dir: string) =>
      ifMissing(fs.realPath(path.dirname(dir))).pipe(
        Effect.map((parent) => path.join(parent ?? path.dirname(dir), path.basename(dir))),
      );
    const canonicalState = statePath ?? (yield* resolveMissingDirectory(stateDir));
    const canonicalLive = livePath ?? (yield* resolveMissingDirectory(liveDir));
    if (comparable(canonicalState) === comparable(canonicalLive)) {
      return yield* new DevRunnerUnsafeStateError({
        path: stateDir,
        findings: [{ category: "live T3 state directory", count: 1 }],
      });
    }

    const files = new Map<string, FileSystem.File.Info>();
    if (statePath === undefined) return files;

    const entries = new Set((yield* fs.readDirectory(statePath)).map(comparable));
    const stateFiles = [...STATE_FILES, ...SUPERVISOR_FILES].filter((name) =>
      entries.has(comparable(name)),
    );
    if (stateFiles.length === 0) return files;
    const identities = yield* Effect.forEach(STATE_FILES, (name) =>
      ifMissing(fs.stat(path.join(liveDir, name))),
    );
    const findings = [];
    for (const name of stateFiles) {
      const file = path.join(statePath, name);
      const info = yield* fs.stat(file);
      const canonicalFile = yield* fs.realPath(file);
      if (
        identities.some(
          (live) =>
            live !== undefined &&
            Option.isSome(live.ino) &&
            Option.isSome(info.ino) &&
            live.dev === info.dev &&
            live.ino.value === info.ino.value,
        ) ||
        STATE_FILES.some(
          (entry) => comparable(canonicalFile) === comparable(path.join(canonicalLive, entry)),
        )
      ) {
        findings.push({ category: `link to live T3 state: ${name}`, count: 1 });
      } else if (info.type !== "File" || comparable(canonicalFile) !== comparable(file)) {
        findings.push({ category: `linked or non-regular state file: ${name}`, count: 1 });
      }
      files.set(name, info);
    }
    if (findings.length > 0) {
      return yield* new DevRunnerUnsafeStateError({ path: stateDir, findings });
    }
    return files;
  },
  (effect, stateDir, _sharedHome?: string) =>
    effect.pipe(
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(unverifiedState(stateDir, cause)),
      }),
    ),
);

export const assertIsolatedDevState = (stateDir: string, sharedHome?: string) =>
  inspectStateLocation(stateDir, sharedHome).pipe(Effect.asVoid);

const RUNS = "orchestration_v2_projection_runs";
const THREADS = "orchestration_v2_projection_threads";
const SESSIONS = "orchestration_v2_projection_provider_sessions";
const BINDINGS = "orchestration_v2_projection_provider_session_bindings";
const RUNTIME = "provider_session_runtime";
const PROVIDER_THREADS = "orchestration_v2_projection_provider_threads";
const TURN_ITEMS = "orchestration_v2_projection_turn_items";
const SUBAGENTS = "orchestration_v2_projection_subagents";
const NODES = "orchestration_v2_projection_nodes";
const CONTEXT_TRANSFERS = "orchestration_v2_projection_context_transfers";
const TERMINAL_RUNS = "('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')";
const LIVE_SESSION = `provider IS NOT 'devReplay' AND (
  status NOT IN ('stopped', 'error')
  OR (status = 'error' AND json_array_length(payload_json, '$.extensionStatuses') > 0)
)`;

function findUnsafeRows(filename: string, legacy: boolean) {
  using db = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  db.exec("PRAGMA query_only = 1; PRAGMA trusted_schema = OFF; BEGIN");
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  const findings: Array<{ category: string; count: number }> = [];
  const count = (table: string, category: string, predicate = "1") => {
    if (!tables.has(table)) return;
    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM ${table} AS row WHERE ${predicate}`)
      .get();
    if (typeof row?.count !== "number") throw new Error("Could not count unsafe state rows");
    if (row.count > 0) findings.push({ category, count: row.count });
  };
  const liveRealThread = (threadId: string) =>
    tables.has(THREADS)
      ? `NOT EXISTS (SELECT 1 FROM ${THREADS} t
          WHERE t.thread_id = ${threadId} AND (t.default_provider = 'devReplay' OR t.deleted_at IS NOT NULL))`
      : "1";

  // Keep the startup markers aligned with ProjectionStore.getRecoveryThreadIds and resumableThreadIds.
  count(
    RUNS,
    "unfinished or resumable runs",
    `provider IS NOT 'devReplay' AND (
    status NOT IN ${TERMINAL_RUNS}
    OR (status = 'failed' AND ordinal = (
      SELECT MAX(latest.ordinal) FROM ${RUNS} latest WHERE latest.thread_id = row.thread_id
    ))
  )`,
  );
  count(
    RUNS,
    "pending delegated completion delivery",
    `
    json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
    AND ${liveRealThread("row.thread_id")}`,
  );
  count(THREADS, "limitRecovery", "json_extract(payload_json, '$.limitRecovery') IS NOT NULL");
  count(
    PROVIDER_THREADS,
    "provider threads with restart work",
    `
    provider IS NOT 'devReplay' AND (
      status = 'active' OR json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
    )`,
  );
  count(
    TURN_ITEMS,
    "pending startup turn items",
    `${liveRealThread("row.thread_id")} AND (
    (type = 'user_message' AND status = 'pending'
      AND json_extract(payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
      ${
        tables.has(RUNS)
          ? `AND EXISTS (SELECT 1 FROM ${RUNS} r WHERE r.run_id = row.run_id
        AND r.status IN ('completed', 'interrupted', 'failed', 'cancelled'))`
          : ""
      })
    OR (type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status IN ('pending', 'running', 'waiting')
      ${
        tables.has(RUNS)
          ? `AND NOT EXISTS (SELECT 1 FROM ${RUNS} r WHERE r.run_id = row.run_id
        AND r.status = 'rolled_back')`
          : ""
      })
  )`,
  );
  count(
    "orchestration_v2_projection_runtime_requests",
    "pending runtime requests",
    `
    status = 'pending' AND ${liveRealThread("row.thread_id")}`,
  );
  count(
    SUBAGENTS,
    "active native subagents",
    `
    origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
    AND ${liveRealThread("row.thread_id")}`,
  );
  if (tables.has(NODES)) {
    count(
      SUBAGENTS,
      "detached subagent root nodes",
      `${liveRealThread("row.child_thread_id")} AND EXISTS (
        SELECT 1 FROM ${NODES} node WHERE node.thread_id = row.child_thread_id
          AND node.status IN ('pending', 'starting', 'running', 'waiting')
          AND node.run_id IS NULL AND node.kind = 'root_turn'
      )`,
    );
  }
  if (tables.has(RUNS) && tables.has(CONTEXT_TRANSFERS)) {
    count(
      THREADS,
      "pending subagent results",
      `
      json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
      AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
      AND ${liveRealThread("json_extract(row.payload_json, '$.lineage.parentThreadId')")}
      AND (deleted_at IS NULL ${
        tables.has(SUBAGENTS)
          ? `OR EXISTS (
        SELECT 1 FROM ${SUBAGENTS} task WHERE task.child_thread_id = row.thread_id
          AND task.origin = 'app_owned' AND task.status IN ('idle', 'pending', 'running', 'waiting')
          AND ${liveRealThread("task.thread_id")}
      )`
          : ""
      })
      AND (
        (SELECT status FROM ${RUNS} r WHERE r.thread_id = row.thread_id
          AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
          ORDER BY ordinal DESC LIMIT 1) IN ${TERMINAL_RUNS}
        AND NOT EXISTS (SELECT 1 FROM ${CONTEXT_TRANSFERS} transfer
          WHERE transfer.source_thread_id = row.thread_id AND transfer.type = 'subagent_result'
            AND transfer.target_thread_id = json_extract(row.payload_json, '$.lineage.parentThreadId'))
        ${
          tables.has(SUBAGENTS)
            ? `OR EXISTS (
          SELECT 1 FROM ${RUNS} r JOIN ${SUBAGENTS} task
            ON task.subagent_id = json_extract(r.payload_json, '$.delegatedTaskId')
          WHERE r.thread_id = row.thread_id AND r.status IN ${TERMINAL_RUNS}
            AND task.child_thread_id = row.thread_id
            AND task.origin = 'app_owned' AND json_extract(task.payload_json, '$.result') IS NULL
        )`
            : ""
        }
      )`,
    );
  }

  count(
    "orchestration_v2_effect_outbox",
    "pending or running effect outbox entries",
    "status IN ('pending', 'running')",
  );
  count(
    "orchestration_v2_thread_launch_workflows",
    "unfinished thread launch workflows",
    "status NOT IN ('completed', 'failed', 'cancelled')",
  );
  const runtimeInstanceColumn = db
    .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'provider_instance_id'")
    .get(RUNTIME);
  count(
    RUNTIME,
    "non-Replay provider runtime sessions",
    runtimeInstanceColumn
      ? "COALESCE(provider_instance_id, provider_name) IS NOT 'devReplay'"
      : "provider_name IS NOT 'devReplay'",
  );
  count(SESSIONS, "live non-Replay provider sessions", LIVE_SESSION);
  count(
    BINDINGS,
    "live or unresolved provider session bindings",
    tables.has(SESSIONS)
      ? `NOT EXISTS (SELECT 1 FROM ${SESSIONS} s WHERE s.provider_session_id = row.provider_session_id)
       OR EXISTS (SELECT 1 FROM ${SESSIONS} s WHERE s.provider_session_id = row.provider_session_id
         AND (${LIVE_SESSION}))`
      : "1",
  );

  count("scheduled_tasks", "enabled scheduled tasks", "enabled = 1");
  count(
    "scheduled_task_webhook_pending",
    "queued scheduled task webhooks",
    "state IN ('pending', 'dispatching', 'running')",
  );
  count(
    THREADS,
    "threads with active PR watches",
    `EXISTS (
    SELECT 1 FROM json_each(row.payload_json, '$.pullRequests') AS pr
    WHERE json_extract(pr.value, '$.watch') IS NOT NULL)`,
  );
  count("peer_environment_links", "peer environment links");
  count(
    "projection_projects",
    "projects with runOnSettle scripts",
    `EXISTS (
    SELECT 1 FROM json_each(row.scripts_json) AS script
    WHERE json_extract(script.value, '$.runOnSettle') = 1)`,
  );

  if (legacy) {
    count(
      "projection_turns",
      "unfinished V1 turns",
      "state NOT IN ('completed', 'interrupted', 'error', 'failed', 'cancelled')",
    );
    count(
      "projection_thread_sessions",
      "live V1 provider sessions",
      `
      provider_name IS NOT 'devReplay' AND (
        active_turn_id IS NOT NULL OR status NOT IN ('stopped', 'error', 'closed')
      )`,
    );
  }
  return findings;
}

export const assertSafeDevState = Effect.fn("dev-runner.assertSafeDevState")(
  function* (stateDir: string, sharedHome?: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const before = yield* inspectStateLocation(stateDir, sharedHome);
    const name = DATABASE_NAMES.find((name) => before.has(name));
    for (const database of DATABASE_NAMES) {
      if (database === "state.sqlite" && name === "statev2.sqlite") continue;
      if (
        before.has(`${database}-journal`) ||
        (!before.has(database) && (before.has(`${database}-wal`) || before.has(`${database}-shm`)))
      ) {
        return yield* new DevRunnerUnsafeStateError({
          path: path.join(stateDir, database),
          findings: [{ category: "rollback journal or orphaned SQLite sidecars", count: 1 }],
        });
      }
    }
    if (name === undefined) return;

    const databasePath = path.join(stateDir, name);
    let filename: string;
    if (before.has(`${name}-wal`)) {
      // A read-only SQLite handle can still update -shm. Rebuild it next to a private copy.
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-state-" });
      filename = path.join(scratch, name);
      yield* fs.copyFile(databasePath, filename);
      yield* fs.copyFile(`${databasePath}-wal`, `${filename}-wal`);
    } else {
      // Immutable mode avoids even creating sidecars on a checkpointed WAL database.
      filename = `${(yield* path.toFileUrl(databasePath)).href}?mode=ro&immutable=1`;
    }
    const findings = yield* Effect.try({
      try: () => findUnsafeRows(filename, name === "state.sqlite"),
      catch: (cause) => unverifiedState(databasePath, cause),
    });
    const after = yield* inspectStateLocation(stateDir, sharedHome);
    for (const file of STATE_FILES) {
      const original = before.get(file);
      const current = after.get(file);
      if (
        original?.dev !== current?.dev ||
        Option.getOrUndefined(original?.ino ?? Option.none()) !==
          Option.getOrUndefined(current?.ino ?? Option.none()) ||
        original?.size !== current?.size ||
        Option.getOrUndefined(original?.mtime ?? Option.none())?.getTime() !==
          Option.getOrUndefined(current?.mtime ?? Option.none())?.getTime()
      ) {
        return yield* new DevRunnerUnsafeStateError({
          path: databasePath,
          findings: [{ category: "SQLite state changed during inspection", count: 1 }],
        });
      }
    }
    if (findings.length > 0) {
      return yield* new DevRunnerUnsafeStateError({ path: databasePath, findings });
    }
  },
  (effect, stateDir, _sharedHome?: string) =>
    effect.pipe(
      Effect.scoped,
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(unverifiedState(stateDir, cause)),
        BadArgument: (cause) => Effect.fail(unverifiedState(stateDir, cause)),
      }),
    ),
);
