import { ProjectId, RunId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Registry reads need nonblocking, no-follow open.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Executable integrity requires lstat ownership.
import * as NodeFSP from "node:fs/promises";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type { kanbanProjection } from "./projections/kanbanProjection.ts";

type KanbanBoard = NonNullable<Parameters<typeof kanbanProjection>[0]["board"]>;
type Claim = KanbanBoard["claims"][number];
type ObservedClaim = Omit<Claim, "model" | "effort"> & {
  readonly model: string | null;
  readonly effort: string | null;
};

const idPattern = /^[A-Za-z0-9][A-Za-z0-9:._%-]{0,199}$/;
const activeStatus = Schema.Literals(["claimed", "running", "needs-input"]);
const knownStatus = Schema.Union([activeStatus, Schema.Literals(["done", "released"])]);
const isKnownStatus = Schema.is(knownStatus);
const textOrNull = Schema.NullOr(Schema.String);
const taskSchema = Schema.Struct({
  id: Schema.String,
  pickId: Schema.String,
  status: Schema.String,
  repo: Schema.String,
  branch: Schema.String,
  provider: Schema.optionalKey(ProviderDriverKind),
  model: textOrNull,
  effort: textOrNull,
  workerThreadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(RunId),
  pr: Schema.NullOr(Schema.Union([Schema.String, Schema.Number])),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
});
const staleSchema = Schema.Struct({
  projectId: ProjectId,
  task: Schema.String,
  pickId: Schema.String,
  workerThreadId: Schema.NullOr(ThreadId),
  status: activeStatus,
  reason: Schema.String,
  disposition: Schema.Literals(["reconcile", "release-no-start"]),
});
const headerSchema = Schema.Struct({
  active: Schema.Literal(true),
  tasks: Schema.Record(Schema.String, Schema.Unknown),
  stale: Schema.Array(Schema.Unknown),
  leadDisagreement: Schema.NullOr(
    Schema.Struct({ registry: Schema.String, projection: Schema.String }),
  ),
  scheduleHolderMissing: Schema.Boolean,
  rotateLead: Schema.Struct({ rotate: Schema.Boolean }),
});

const decodeTask = Schema.decodeUnknownOption(taskSchema);
const decodeStale = Schema.decodeUnknownOption(staleSchema);
const decodeHeader = Schema.decodeUnknownOption(headerSchema);
const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function pullRequestRef(pr: typeof taskSchema.Type.pr) {
  if (typeof pr === "number") return Number.isSafeInteger(pr) && pr > 0 ? pr : null;
  if (pr === null || /^#?[1-9]\d*$/.test(pr)) return pr;
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(pr);
  if (!parsed || !parsed.link.repositoryUrl.startsWith("https://")) return null;
  return parsed.definition.changeRequestUrl({ ...parsed.link, webUrl: parsed.link.repositoryUrl });
}

export function decodeBoard(raw: string, environmentId: EnvironmentId, owningProjectId: ProjectId) {
  let value: Record<string, unknown> | null;
  try {
    value = object(JSON.parse(raw));
  } catch {
    return null;
  }
  if (value?.projectId !== owningProjectId) return null;
  if (value.active === false) return { active: false } as const;
  const header = decodeHeader(value);
  if (header._tag === "None") return null;
  const { tasks, stale, leadDisagreement, scheduleHolderMissing, rotateLead } = header.value;
  let skippedTasks = 0;
  let skippedStale = 0;
  const claims = Object.entries(tasks).flatMap(([key, row]): ObservedClaim[] => {
    const task = decodeTask(row);
    if (task._tag === "None" || task.value.pickId !== key) {
      skippedTasks++;
      return [];
    }
    const { id, status, pr, ...fields } = task.value;
    return [
      {
        ...fields,
        environmentId,
        owningProjectId,
        taskId: id,
        pr: pullRequestRef(pr),
        status: isKnownStatus(status) ? status : "unknown",
      },
    ];
  });
  const staleRows = stale.flatMap((row) => {
    const decoded = decodeStale(row);
    if (decoded._tag === "None" || decoded.value.projectId !== owningProjectId) {
      skippedStale++;
      return [];
    }
    return [decoded.value];
  });
  return {
    active: true,
    coverage: skippedTasks + skippedStale ? "partial" : "covered",
    claims,
    stale: staleRows,
    skippedTasks,
    skippedStale,
    leadDisagreement,
    scheduleHolderMissing,
    rotateLead,
  } as const;
}

type Board = NonNullable<ReturnType<typeof decodeBoard>>;

export function toKanbanBoard(board: Board, environmentId: EnvironmentId): KanbanBoard {
  if (!board.active) return { claims: [], stale: [] };
  return {
    claims: board.claims.map(({ model, effort, ...claim }) => ({
      ...claim,
      ...(model !== null && { model }),
      ...(effort !== null && { effort }),
    })),
    stale: board.stale.map(({ projectId, task, pickId }) => ({
      environmentId,
      owningProjectId: projectId,
      taskId: task,
      pickId,
    })),
  };
}

const registryLimit = 1024 * 1024;
async function readRegistry(path: string, key: string) {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > registryLimit) throw new Error();
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error();
    const registry = object(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset))),
    );
    const rows = object(registry?.[key]);
    if (!rows) throw new Error();
    return rows;
  } finally {
    await file.close();
  }
}

type Project = { readonly projectId: ProjectId; readonly shortName: string | null };
async function loadProjects(path: Path.Path, directory: string) {
  const [pilot, leads] = await Promise.all([
    readRegistry(path.join(directory, "project-lead-pilot.json"), "pilotProjects"),
    readRegistry(path.join(directory, "project-leads.json"), "leads"),
  ]);
  const projects = new Map<string, Project>();
  for (const rows of [pilot, leads]) {
    for (const [id, value] of Object.entries(rows)) {
      const row = object(value);
      if (!idPattern.test(id) || !row) throw new Error();
      const shortName = row.shortName ?? projects.get(id)?.shortName ?? null;
      if (
        shortName !== null &&
        (typeof shortName !== "string" ||
          shortName.length > 200 ||
          !shortName.trim() ||
          /[\x00-\x1f]/.test(shortName))
      )
        throw new Error();
      projects.set(id, { projectId: ProjectId.make(id), shortName });
    }
  }
  const members = new Map<string, Project>();
  for (const [id, value] of Object.entries(pilot)) {
    const entries = object(value)?.memberProjects;
    if (entries === undefined) continue;
    const project = projects.get(id);
    if (!Array.isArray(entries) || !project) throw new Error();
    for (const entry of entries) {
      const member = object(entry)?.projectId;
      if (
        typeof member !== "string" ||
        !idPattern.test(member) ||
        projects.has(member) ||
        members.has(member)
      )
        throw new Error();
      members.set(member, project);
    }
  }
  return { projects, members };
}

const notConfigured = { kind: "not_configured" } as const;
const failure = <Code extends string>(code: Code) => ({ kind: "failure", code }) as const;
const invalidRegistry = failure("invalid_registry");

export interface UitLeadConfig {
  readonly enabled: boolean;
  readonly stateDir: string;
  readonly primaryUserdata: string;
  readonly binary: string;
  readonly home: string;
  readonly user: string;
}

export const isStateInsidePrimaryUserdata = Effect.fn(
  "OperationsSources.isStateInsidePrimaryUserdata",
)(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  primaryUserdata: string,
) {
  const resolved = yield* Effect.all([fs.realPath(stateDir), fs.realPath(primaryUserdata)]).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (!resolved) return "missing" as const;
  const relative = path.relative(resolved[1], resolved[0]);
  return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)
    ? ("outside" as const)
    : ("inside" as const);
});

export const isTrustedHostBinary = Effect.fn("OperationsSources.isTrustedHostBinary")(function* (
  path: Path.Path,
  binary: string,
) {
  if (!path.isAbsolute(binary)) return false;
  return yield* Effect.tryPromise({
    try: async () => {
      const stat = await NodeFSP.lstat(binary);
      return stat.isFile() && stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
});

export const runBoundedHostCommand = Effect.fn("OperationsSources.runBoundedHostCommand")(
  function* (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    options: {
      readonly binary: string;
      readonly args: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string>>;
      readonly stdoutLimit: number;
      readonly stderrLimit: number;
      readonly timeout: Duration.Input;
      readonly logName: string;
    },
  ) {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let exitCode: number | null = null;
    return yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(options.binary, options.args, {
          shell: false,
          extendEnv: false,
          detached: true,
          killSignal: "SIGKILL",
          stdin: "ignore",
          env: options.env,
        }),
      );
      const [stdout] = yield* Effect.all(
        [
          collectUint8StreamText({
            stream: child.stdout.pipe(
              Stream.tap((chunk) =>
                (stdoutBytes += chunk.byteLength) > options.stdoutLimit
                  ? Effect.fail("stdout_limit" as const)
                  : Effect.void,
              ),
            ),
            maxBytes: options.stdoutLimit,
          }),
          child.stderr.pipe(
            Stream.tap((chunk) =>
              (stderrBytes += chunk.byteLength) > options.stderrLimit
                ? Effect.fail("stderr_limit" as const)
                : Effect.void,
            ),
            Stream.runDrain,
          ),
        ],
        { concurrency: "unbounded" },
      );
      exitCode = yield* child.exitCode;
      return { kind: "exited", exitCode, stdout, stdoutBytes, stderrBytes } as const;
    }).pipe(
      Effect.scoped,
      Effect.timeout(options.timeout),
      Effect.catch((error) =>
        Effect.succeed({
          kind: "error" as const,
          code:
            typeof error === "string"
              ? error
              : error._tag === "TimeoutError"
                ? ("timeout" as const)
                : ("process_error" as const),
          stdoutBytes,
          stderrBytes,
        }),
      ),
      Effect.catchDefect(() =>
        Effect.succeed({
          kind: "error" as const,
          code: "process_error" as const,
          stdoutBytes,
          stderrBytes,
        }),
      ),
      Effect.ensuring(
        Effect.suspend(() =>
          stderrBytes > 0 || (exitCode !== null && exitCode !== 0)
            ? Effect.logDebug(options.logName).pipe(
                Effect.annotateLogs({ exitCode, stdoutBytes, stderrBytes }),
              )
            : Effect.void,
        ),
      ),
    );
  },
);

export const makeUitLeadSource = Effect.fn("OperationsSources.makeUitLeadSource")(function* (
  config: UitLeadConfig,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const projects = Effect.fn("OperationsSources.projects")(function* () {
    if (!config.enabled) return notConfigured;
    const placement = yield* isStateInsidePrimaryUserdata(
      fs,
      path,
      config.stateDir,
      config.primaryUserdata,
    );
    if (placement === "missing") return invalidRegistry;
    if (placement === "outside") return notConfigured;
    return yield* Effect.tryPromise({
      try: () => loadProjects(path, path.join(config.home, ".config", "uit-agent")),
      catch: () => invalidRegistry,
    }).pipe(
      Effect.map((registry) => ({ kind: "registered", ...registry }) as const),
      Effect.orElseSucceed(() => invalidRegistry),
    );
  });

  const read = Effect.fn("OperationsSources.readUitLead")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const registry = yield* projects();
    if (registry.kind !== "registered") return registry;
    const project = registry.projects.get(projectId);
    if (!project) return failure("unregistered_project");
    if (!(yield* isTrustedHostBinary(path, config.binary))) return failure("untrusted_binary");

    const run = yield* runBoundedHostCommand(spawner, {
      binary: config.binary,
      args: ["status", "--all", "--json", "--no-mark-seen", "--project", project.projectId],
      env: {
        HOME: config.home,
        USER: config.user,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "UTC",
      },
      stdoutLimit: 4 * 1024 * 1024,
      stderrLimit: 16 * 1024,
      timeout: "5 seconds",
      logName: "uit-lead stderr",
    });
    if (run.kind === "error") return failure(run.code);
    if (run.exitCode !== 0) return failure("nonzero_exit");
    const board = run.stdout.invalidUtf8
      ? null
      : decodeBoard(run.stdout.text, environmentId, project.projectId);
    return board ? ({ kind: "success", board } as const) : failure("invalid_board");
  });

  return { projects, read };
});
