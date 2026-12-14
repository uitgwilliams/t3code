// oxlint-disable effecttsgo/node-builtin-import -- Native execFile and open flags enforce the router read boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  RoleRoutingScopeId,
  type RoleRoutingSetRoleInput,
  type RoleRoutingSetPresetInput,
  type RoleRoutingResetScopeInput,
  type RoleRoutingRollbackInput,
  type RoleRoutingWriteResult,
  RoleRoutingWriteError,
  RoleRoutingRevisionConflictError,
  type RoleRoutingCapabilities,
  type RoleRoutingInput,
  type RoleRoutingValidateDraftInput,
  type RoleRoutingValidateDraftResult,
  type RoleRoutingView,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  projectBindings,
  projectCatalog,
  projectGaps,
  projectHistory,
  projectLadders,
  projectOptions,
  projectProviderAvailability,
  projectSnapshot,
  projectTarget,
  projectValidateDraft,
  record,
  routerRule,
  serializeDraftConfig,
} from "./roleRoutingProjection.ts";
import { verifyRank } from "./roleRoutingRank.ts";
import {
  createRoleRoutingWriter,
  RoleRoutingWriterIdentity,
  runRouterWithStdin,
  type RoleRoutingWriteCommand,
  type RoleRoutingCommandOutput,
} from "./roleRoutingAuthority.ts";

type Capabilities = RoleRoutingCapabilities;
export type RoleRoutingCommand =
  | { readonly kind: "capabilities" }
  | { readonly kind: "snapshot" }
  | { readonly kind: "history" }
  | { readonly kind: "history-probe" }
  | { readonly kind: "scope-history"; readonly scope: string }
  | { readonly kind: "bindings" }
  | ({ readonly kind: "plan-rollback" } & RoleRoutingRollbackInput)
  | { readonly kind: "rank-receipt" }
  | { readonly kind: "catalog"; readonly withAvailability: boolean }
  | { readonly kind: "ladders" }
  | { readonly kind: "options"; readonly scope: string }
  | { readonly kind: "validate-draft"; readonly payload: string }
  | { readonly kind: "target" }
  | { readonly kind: "gaps"; readonly scope?: string };

const DRAFT_CONFIG_LIMIT_BYTES = 16 * 1024;
const COMMAND_TIMEOUT_MS = 2500;
const CAPABILITIES_CACHE_TTL_MS = 60_000;
const validScopeId = Schema.is(RoleRoutingScopeId);

const rollbackArgs = ({ scope, expectRevision, reason, auditId }: RoleRoutingRollbackInput) =>
  [
    "--json",
    "--scope",
    scope,
    "--expect-revision",
    String(expectRevision),
    "--reason=" + reason,
    "--to-audit-id",
    auditId,
  ] as const;

function writeError(output: RoleRoutingCommandOutput | null) {
  const error = record(output?.stdout).error;
  return new RoleRoutingWriteError({
    code:
      typeof error === "string" && /^[a-zA-Z0-9][\w-]{0,63}$/.test(error)
        ? error
        : "roles-write-unavailable",
  });
}

function revisionConflict(output: RoleRoutingCommandOutput) {
  const detail = record(output.stdout).detail;
  const revision = typeof detail === "string" && /^\d+$/.test(detail) ? Number(detail) : null;
  return new RoleRoutingRevisionConflictError({
    currentRevision: Number.isSafeInteger(revision) ? revision : null,
  });
}

export function commandArgs(command: RoleRoutingCommand): readonly [string, ...string[]] | null {
  switch (command.kind) {
    case "capabilities":
      return ["uit-roles", "capabilities", "--json"];
    case "snapshot":
      return ["uit-roles", "show", "--json", "--read-only"];
    case "history":
      return ["uit-roles", "history", "--json", "--limit", "100"];
    case "history-probe":
      return ["uit-roles", "history", "--json", "--limit", "1"];
    case "scope-history":
      return ["uit-roles", "history", "--json", "--scope", command.scope, "--limit", "1"];
    case "bindings":
      return ["uit-roles", "bindings", "--read-only", "--json"];
    case "plan-rollback":
      return ["uit-roles", "plan", "rollback", ...rollbackArgs(command)];
    case "rank-receipt":
      return ["uit-roles", "history", "--json", "--scope", "rank", "--limit", "1"];
    case "catalog":
      return command.withAvailability
        ? ["uit-pick-model", "catalog", "--with-availability", "--json"]
        : ["uit-pick-model", "catalog", "--json"];
    case "ladders":
      return ["uit-pick-model", "ladder", "--json"];
    case "options":
      return validScopeId(command.scope)
        ? ["uit-roles", "options", "--scope", command.scope, "--json"]
        : null;
    case "validate-draft":
      return ["uit-roles", "validate", "--draft", "--json"];
    case "target":
      return ["uit-roles", "target", "--json"];
    case "gaps":
      return command.scope !== undefined
        ? validScopeId(command.scope)
          ? ["uit-roles", "gaps", "--scope", command.scope, "--json"]
          : null
        : ["uit-roles", "gaps", "--json"];
  }
}

function runCommand(command: RoleRoutingCommand): Effect.Effect<RoleRoutingCommandOutput | null> {
  const spec = commandArgs(command);
  if (spec === null) return Effect.succeed(null);
  const [file, ...args] = spec;
  if (command.kind === "validate-draft" || command.kind === "plan-rollback") {
    return Effect.tryPromise({
      try: (signal) =>
        runRouterWithStdin(
          file,
          args,
          command.kind === "validate-draft" ? command.payload : "",
          signal,
        ),
      catch: () => null,
    }).pipe(
      Effect.timeoutOption(`${COMMAND_TIMEOUT_MS} millis`),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
  }
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<RoleRoutingCommandOutput | null>((resolve, reject) => {
        NodeChildProcess.execFile(
          file,
          args,
          { signal, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
          (error, stdout) => {
            if (error) return reject(error);
            try {
              resolve({ exitCode: 0, stdout: JSON.parse(stdout) });
            } catch (cause) {
              reject(cause);
            }
          },
        );
      }),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));
}

function readFile(path: string, maxBytes: number, privateFile = false) {
  return Effect.tryPromise({
    try: async () => {
      if (!NodeFS.constants.O_NOFOLLOW || !NodeFS.constants.O_NONBLOCK) return null;
      if (privateFile) {
        for (
          let ancestor = NodePath.dirname(path);
          ancestor !== NodePath.dirname(ancestor);
          ancestor = NodePath.dirname(ancestor)
        ) {
          if (!(await NodeFSP.lstat(ancestor)).isDirectory()) return null;
        }
      }
      const handle = await NodeFSP.open(
        path,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (
          !stat.isFile() ||
          stat.size > maxBytes ||
          (privateFile && ((stat.mode & 0o7777) !== 0o600 || stat.uid !== process.getuid?.()))
        )
          return null;
        const bytes = Buffer.alloc(maxBytes + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0)
            return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
              bytes.subarray(0, offset),
            );
          offset += bytesRead;
        }
        return null;
      } finally {
        await handle.close();
      }
    },
    catch: (error) =>
      record(error).code === "ENOENT" ? ("missing" as const) : ("unavailable" as const),
  }).pipe(Effect.catch((error) => Effect.succeed(error === "missing" ? undefined : null)));
}

function parse(raw: string | null | undefined): unknown {
  try {
    return raw == null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

function boardNames(raw: unknown) {
  const { schema, leads } = record(raw);
  if (schema !== 1 || leads === null || typeof leads !== "object" || Array.isArray(leads))
    return null;
  const boards = new Map<string, string>();
  for (const [id, value] of Object.entries(leads)) {
    const scope = "project:" + id;
    const name = record(value).shortName;
    if (!validScopeId(scope)) continue;
    boards.set(
      scope,
      typeof name === "string" && /^[\p{L}\p{N} ._-]{1,80}$/u.test(name) ? name : scope,
    );
  }
  return boards;
}

function switches(raw: unknown) {
  const { schema, off } = record(raw);
  if (
    schema !== 1 ||
    !Array.isArray(off) ||
    !off.every((item: unknown) => typeof item === "string")
  )
    return null;
  return (["codex", "claude"] as const).filter((provider) => off.includes(provider));
}

export class RoleRoutingService extends Context.Service<
  RoleRoutingService,
  {
    readonly capabilities: Effect.Effect<Capabilities>;
    readonly read: (input: RoleRoutingInput) => Effect.Effect<RoleRoutingView>;
    readonly setRole: (
      input: RoleRoutingSetRoleInput,
    ) => Effect.Effect<
      RoleRoutingWriteResult,
      RoleRoutingWriteError | RoleRoutingRevisionConflictError
    >;
    readonly setPreset: (
      input: RoleRoutingSetPresetInput,
    ) => Effect.Effect<
      RoleRoutingWriteResult,
      RoleRoutingWriteError | RoleRoutingRevisionConflictError
    >;
    readonly resetScope: (
      input: RoleRoutingResetScopeInput,
    ) => Effect.Effect<
      RoleRoutingWriteResult,
      RoleRoutingWriteError | RoleRoutingRevisionConflictError
    >;
    readonly rollback: (
      input: RoleRoutingRollbackInput,
    ) => Effect.Effect<
      RoleRoutingWriteResult,
      RoleRoutingWriteError | RoleRoutingRevisionConflictError
    >;
    readonly validateDraft: (
      input: RoleRoutingValidateDraftInput,
    ) => Effect.Effect<RoleRoutingValidateDraftResult>;
  }
>()("t3/roleRouting/RoleRoutingService") {}

export const makeRoleRouting = Effect.fn("RoleRoutingService.make")(function* (
  home: string,
  readCommand: (command: RoleRoutingCommand) => Effect.Effect<RoleRoutingCommandOutput | null>,
  writeCommand?: ReturnType<typeof createRoleRoutingWriter>,
) {
  const config = NodePath.join(home, ".config", "uit-agent");
  const state = NodePath.join(home, ".local", "state", "uit-agent");
  const runJson = (command: RoleRoutingCommand) =>
    readCommand(command).pipe(
      Effect.map((output) => (output !== null && output.exitCode === 0 ? output.stdout : null)),
    );
  const boards = readFile(NodePath.join(config, "project-leads.json"), 256 * 1024).pipe(
    Effect.map((raw) => boardNames(parse(raw))),
  );
  const providers = readFile(NodePath.join(config, "routing-providers.json"), 4096).pipe(
    Effect.map((raw) => switches(parse(raw))),
  );
  const rankPath = NodePath.join(state, "escalation-rank.json");
  const rankDirectory = Effect.tryPromise({
    try: async () => {
      for (
        let ancestor = state;
        ancestor !== NodePath.dirname(ancestor);
        ancestor = NodePath.dirname(ancestor)
      ) {
        if (!(await NodeFSP.lstat(ancestor)).isDirectory()) return false;
      }
      await NodeFSP.access(state, NodeFS.constants.R_OK | NodeFS.constants.X_OK);
      return true;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
  const rank = Effect.fn("RoleRoutingService.readRank")(function* (): Effect.fn.Return<
    RoleRoutingView["rank"]
  > {
    const raw = yield* readFile(rankPath, 256 * 1024, true);
    if (raw === undefined && (yield* rankDirectory)) return { status: "absent" };
    if (raw == null) return { status: "unavailable" };
    const now = yield* Clock.currentTimeMillis;
    return verifyRank(raw, yield* runJson({ kind: "rank-receipt" }), now / 1000);
  });
  let cachedCatalogOptions: { readonly supported: boolean; readonly expiresAt: number } | null =
    null;
  const readRouterCapabilities = Effect.gen(function* () {
    const value = yield* runJson({ kind: "capabilities" });
    const { schema, capabilities } = record(value);
    const list =
      schema === 1 &&
      Array.isArray(capabilities) &&
      capabilities.every((item: unknown): item is string => typeof item === "string")
        ? capabilities
        : null;
    const result = {
      snapshotRead: list?.includes("show-read-only") ?? false,
      catalogOptions: list?.includes("catalog-options") ?? false,
      plan: list?.includes("plan") ?? false,
      bindings: list?.includes("bindings-read-only") ?? false,
      targetRead: list?.includes("target") ?? false,
      gapsRead: list?.includes("gaps") ?? false,
    };
    if (list !== null) {
      const now = yield* Clock.currentTimeMillis;
      cachedCatalogOptions = {
        supported: result.catalogOptions,
        expiresAt: now + CAPABILITIES_CACHE_TTL_MS,
      };
    }
    return result;
  });
  const cachedCatalog = new Map<
    boolean,
    {
      readonly result: {
        readonly catalog: RoleRoutingView["catalog"];
        readonly providerAvailability: RoleRoutingView["providerAvailability"];
      };
      readonly expiresAt: number;
    }
  >();
  const readCatalog = Effect.fn("RoleRoutingService.readCatalog")(function* (
    withAvailability: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const hit = cachedCatalog.get(withAvailability);
    if (hit !== undefined && hit.expiresAt > now) {
      return hit.result;
    }
    const value = yield* runJson({ kind: "catalog", withAvailability });
    const result = {
      catalog: projectCatalog(value),
      providerAvailability: withAvailability ? projectProviderAvailability(value) : null,
    };
    if (result.catalog !== null) {
      cachedCatalog.set(withAvailability, {
        result,
        expiresAt: (yield* Clock.currentTimeMillis) + CAPABILITIES_CACHE_TTL_MS,
      });
    }
    return result;
  });
  const readOptions = (scope: string) =>
    runJson({ kind: "options", scope }).pipe(Effect.map((value) => projectOptions(value, scope)));
  const capabilityProbe = Effect.gen(function* () {
    const routerCaps = yield* readRouterCapabilities;
    const [history, catalogResult, boardMetadata, providerSwitches, rankMetadata] =
      yield* Effect.all(
        [
          runJson({ kind: "history-probe" }).pipe(Effect.map(projectHistory)),
          readCatalog(routerCaps.catalogOptions),
          boards,
          providers,
          rankDirectory,
        ],
        { concurrency: "unbounded" },
      );
    return {
      read:
        routerCaps.snapshotRead ||
        history !== null ||
        catalogResult.catalog !== null ||
        routerCaps.targetRead ||
        routerCaps.gapsRead,
      snapshotRead: routerCaps.snapshotRead,
      historyRead: history !== null,
      boardDiscovery: boardMetadata !== null,
      providerSwitches: providerSwitches !== null,
      rankMetadata,
      quotaTelemetry: routerCaps.catalogOptions && catalogResult.providerAvailability !== null,
      optionsRead: routerCaps.catalogOptions,
      draftValidation: routerCaps.catalogOptions,
      targetRead: routerCaps.targetRead,
      gapsRead: routerCaps.gapsRead,
    };
  });
  const capabilities = yield* Effect.cachedWithTTL(capabilityProbe, "1 minute");
  const readSnapshot = Effect.fn("RoleRoutingService.readSnapshot")(function* (
    snapshotRead: boolean,
  ): Effect.fn.Return<RoleRoutingView["snapshot"]> {
    if (!snapshotRead) {
      return { status: "unavailable", reason: "router-gap-pure-read-only-show" } as const;
    }
    const [value, discovered] = yield* Effect.all([runJson({ kind: "snapshot" }), boards], {
      concurrency: "unbounded",
    });
    return projectSnapshot(value, discovered);
  });
  const read = Effect.fn("RoleRoutingService.read")(function* (input: RoleRoutingInput) {
    const routerCaps = yield* readRouterCapabilities;
    const requestedScope = input.scope;
    const includeTarget = input.include?.includes("target") ?? false;
    const includeGaps = input.include?.includes("gaps") ?? false;
    // Target and Remaining requests must skip catalog, options, and bindings so they never
    // reach SQLite, journalctl, or pick-ledger locks.
    const skipLiveFanout = includeTarget || includeGaps;
    const prefetchGeneralOptions =
      !skipLiveFanout &&
      routerCaps.catalogOptions &&
      (requestedScope === undefined || requestedScope === "general");
    const [
      active,
      history,
      catalogResult,
      ladders,
      providerSwitches,
      ranking,
      generalOptions,
      bindings,
      target,
      gaps,
    ] = yield* Effect.all(
      [
        readSnapshot(routerCaps.snapshotRead),
        runJson({ kind: "history" }).pipe(Effect.map(projectHistory)),
        skipLiveFanout
          ? Effect.succeed({ catalog: null, providerAvailability: null })
          : readCatalog(routerCaps.catalogOptions),
        runJson({ kind: "ladders" }).pipe(Effect.map(projectLadders)),
        providers,
        rank(),
        prefetchGeneralOptions ? readOptions("general") : Effect.succeed(null),
        !skipLiveFanout && routerCaps.bindings
          ? runJson({ kind: "bindings" }).pipe(Effect.map(projectBindings))
          : Effect.undefined,
        !includeTarget
          ? Effect.undefined
          : !routerCaps.targetRead
            ? Effect.succeed({ status: "unavailable", reason: "router-gap-target" } as const)
            : readCommand({ kind: "target" }).pipe(Effect.map(projectTarget)),
        !includeGaps
          ? Effect.undefined
          : !routerCaps.gapsRead
            ? Effect.succeed({ status: "unavailable", reason: "router-gap-gaps" } as const)
            : readCommand({
                kind: "gaps",
                ...(requestedScope !== undefined ? { scope: requestedScope } : {}),
              }).pipe(Effect.map(projectGaps)),
      ],
      { concurrency: "unbounded" },
    );
    let options: RoleRoutingView["options"] = generalOptions;
    if (!skipLiveFanout && routerCaps.catalogOptions && !prefetchGeneralOptions) {
      const targetScope =
        active.status === "available"
          ? requestedScope && active.scopes.some((scope) => scope.id === requestedScope)
            ? requestedScope
            : "general"
          : (requestedScope ?? "general");
      options = yield* readOptions(targetScope);
      if (options === null && targetScope !== "general") {
        options = yield* readOptions("general");
      }
    }
    let snapshot = active;
    let allHistory = history;
    if (active.status === "available" && routerCaps.plan) {
      const lastByScope = new Map<string, string | undefined>();
      for (const row of history ?? []) {
        lastByScope.set(row.scope, row.restore ? row.auditId : undefined);
      }
      const selectedScope = active.scopes.find(({ id }) => id === requestedScope)?.id ?? "general";
      const latest = yield* runJson({ kind: "scope-history", scope: selectedScope }).pipe(
        Effect.map(projectHistory),
      );
      const row = latest?.at(-1);
      lastByScope.set(
        selectedScope,
        row?.scope === selectedScope && row.restore ? row.auditId : undefined,
      );
      if (
        row?.scope === selectedScope &&
        !history?.some(({ auditId }) => auditId === row.auditId)
      ) {
        allHistory = [row, ...(history ?? [])].toSorted((a, b) => a.revision - b.revision);
      }
      snapshot = {
        ...active,
        scopes: active.scopes.map((scope) => {
          const lastAuditId = lastByScope.get(scope.id);
          return lastAuditId ? { ...scope, lastAuditId } : scope;
        }),
      };
    }
    return {
      snapshot,
      history: allHistory,
      ...(routerCaps.plan ? { writeSupported: true as const } : {}),
      ...(bindings === undefined ? {} : { activeBindings: bindings }),
      catalog: catalogResult.catalog,
      providerAvailability: catalogResult.providerAvailability,
      options,
      ladders,
      providerSwitches,
      rank: ranking,
      ...(target === undefined ? {} : { target }),
      ...(gaps === undefined ? {} : { gaps }),
    };
  });
  const validateDraft = Effect.fn("RoleRoutingService.validateDraft")(function* (
    input: RoleRoutingValidateDraftInput,
  ): Effect.fn.Return<RoleRoutingValidateDraftResult> {
    const now = yield* Clock.currentTimeMillis;
    if (
      cachedCatalogOptions !== null &&
      cachedCatalogOptions.expiresAt > now &&
      !cachedCatalogOptions.supported
    ) {
      return { status: "unavailable", reason: "router-gap-draft-validation" };
    }
    const payload = serializeDraftConfig(input);
    if (Buffer.byteLength(payload, "utf8") > DRAFT_CONFIG_LIMIT_BYTES) {
      return {
        status: "invalid",
        errors: [{ code: "roles-request-invalid", detail: "draft exceeds size limit" }],
      };
    }
    const output = yield* readCommand({ kind: "validate-draft", payload });
    const result = projectValidateDraft(output);
    if (result.status === "unavailable" && result.reason === "router-gap-draft-validation") {
      cachedCatalogOptions = {
        supported: false,
        expiresAt: (yield* Clock.currentTimeMillis) + CAPABILITIES_CACHE_TTL_MS,
      };
    }
    return result;
  });
  const write = Effect.fn("RoleRoutingService.write")(function* (command: RoleRoutingWriteCommand) {
    const writer = yield* RoleRoutingWriterIdentity;
    if (writer === undefined) {
      return yield* new RoleRoutingWriteError({ code: "caller_unauthorized" });
    }
    if (writeCommand === undefined) {
      return yield* new RoleRoutingWriteError({ code: "roles-write-unavailable" });
    }
    const now = yield* Clock.currentTimeMillis;
    const output = yield* Effect.tryPromise({
      try: (signal) => writeCommand(command, writer, signal, now),
      catch: () => new RoleRoutingWriteError({ code: "roles-write-unavailable" }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(new RoleRoutingWriteError({ code: "roles-write-unavailable" })),
      }),
    );
    return output;
  });

  const writeConfig = Effect.fn("RoleRoutingService.writeConfig")(function* (
    command: RoleRoutingWriteCommand,
    expectRevision: number,
  ) {
    const output = yield* write(command);
    if (output?.exitCode === 3) return yield* revisionConflict(output);
    if (output?.exitCode !== 0) return yield* writeError(output);
    const { revision } = record(output.stdout);
    if (revision !== expectRevision + 1) {
      return yield* new RoleRoutingWriteError({ code: "roles-write-unavailable" });
    }
    return { revision };
  });

  const setRole = Effect.fn("RoleRoutingService.setRole")(function* (
    input: RoleRoutingSetRoleInput,
  ) {
    const rule = routerRule(input.role, input.rule);
    const { role, scope, expectRevision, reason } = input;
    return yield* writeConfig(
      {
        operation: "set",
        scope,
        expect: expectRevision,
        payload: { role, rule },
        args: ["set", "--json"],
        stdin: {
          role,
          scope,
          expectRevision,
          reason,
          ...(Array.isArray(rule) ? { targets: rule } : rule),
        },
      },
      expectRevision,
    );
  });

  const setPreset = Effect.fn("RoleRoutingService.setPreset")(function* (
    input: RoleRoutingSetPresetInput,
  ) {
    const { preset, scope, expectRevision } = input;
    return yield* writeConfig(
      {
        operation: "preset",
        scope,
        expect: expectRevision,
        payload: { preset },
        args: ["preset", "--json"],
        stdin: input,
      },
      expectRevision,
    );
  });

  const resetScope = Effect.fn("RoleRoutingService.resetScope")(function* (
    input: RoleRoutingResetScopeInput,
  ) {
    const { scope, expectRevision, reason } = input;
    return yield* writeConfig(
      {
        operation: "reset",
        scope,
        expect: expectRevision,
        payload: { reset: true },
        args: [
          "reset",
          "--json",
          "--scope",
          scope,
          "--expect-revision",
          String(expectRevision),
          "--reason=" + reason,
        ],
      },
      expectRevision,
    );
  });

  const rollback = Effect.fn("RoleRoutingService.rollback")(function* (
    input: RoleRoutingRollbackInput,
  ) {
    if ((yield* RoleRoutingWriterIdentity) === undefined) {
      return yield* new RoleRoutingWriteError({ code: "caller_unauthorized" });
    }
    const output = yield* readCommand({ kind: "plan-rollback", ...input });
    if (output?.exitCode === 3) return yield* revisionConflict(output);
    if (output?.exitCode !== 0) return yield* writeError(output);

    const plan = record(output.stdout);
    const diff = record(plan.diff);
    const { auditId, expectRevision, scope } = input;
    if (
      plan.rollback_of !== auditId ||
      plan.rollback_scope !== scope ||
      plan.revision !== expectRevision + 1 ||
      !Object.hasOwn(diff, "to")
    ) {
      return yield* new RoleRoutingWriteError({ code: "roles-rollback-evidence-missing" });
    }
    return yield* writeConfig(
      {
        operation: "rollback",
        scope,
        expect: expectRevision,
        payload: { target_audit_id: auditId, before_scope_entry: diff.to },
        args: ["rollback", ...rollbackArgs(input)],
      },
      expectRevision,
    );
  });

  return RoleRoutingService.of({
    capabilities,
    read,
    validateDraft,
    setRole,
    setPreset,
    resetScope,
    rollback,
  });
});

export const layer = Layer.effect(
  RoleRoutingService,
  Effect.suspend(() => makeRoleRouting(NodeOS.homedir(), runCommand, createRoleRoutingWriter())),
);
