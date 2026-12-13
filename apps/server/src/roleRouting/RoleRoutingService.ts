// oxlint-disable effecttsgo/node-builtin-import -- Native execFile and open flags enforce the router read boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  RoleRoutingScopeId,
  type RoleRoutingCapabilities,
  type RoleRoutingView,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  projectCatalog,
  projectHistory,
  projectLadders,
  projectSnapshot,
  record,
} from "./roleRoutingProjection.ts";
import { verifyRank } from "./roleRoutingRank.ts";

type Capabilities = typeof RoleRoutingCapabilities.Type;
type ReadCommand =
  | "capabilities"
  | "snapshot"
  | "history"
  | "history-probe"
  | "rank-receipt"
  | "catalog"
  | "ladders";
const commands: Record<ReadCommand, readonly [string, ...string[]]> = {
  capabilities: ["uit-roles", "capabilities", "--json"],
  snapshot: ["uit-roles", "show", "--json", "--read-only"],
  history: ["uit-roles", "history", "--json", "--limit", "100"],
  "history-probe": ["uit-roles", "history", "--json", "--limit", "1"],
  "rank-receipt": ["uit-roles", "history", "--json", "--scope", "rank", "--limit", "1"],
  catalog: ["uit-pick-model", "catalog", "--json"],
  ladders: ["uit-pick-model", "ladder", "--json"],
};

function runCommand(command: ReadCommand) {
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<unknown>((resolve, reject) => {
        const [file, ...args] = commands[command];
        NodeChildProcess.execFile(
          file,
          args,
          { signal, timeout: 2500, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
          (error, stdout) => {
            if (error) return reject(error);
            try {
              resolve(JSON.parse(stdout));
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

const validScopeId = Schema.is(RoleRoutingScopeId);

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
    readonly read: Effect.Effect<RoleRoutingView>;
  }
>()("t3/roleRouting/RoleRoutingService") {}

export const makeRoleRouting = Effect.fn("RoleRoutingService.make")(function* (
  home: string,
  readCommand: (command: ReadCommand) => Effect.Effect<unknown>,
) {
  const config = NodePath.join(home, ".config", "uit-agent");
  const state = NodePath.join(home, ".local", "state", "uit-agent");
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
    return verifyRank(raw, yield* readCommand("rank-receipt"), now / 1000);
  });
  const snapshotSupported = readCommand("capabilities").pipe(
    Effect.map((value) => {
      const { schema, capabilities } = record(value);
      return schema === 1 && Array.isArray(capabilities) && capabilities.includes("show-read-only");
    }),
  );
  const catalog = readCommand("catalog").pipe(Effect.map(projectCatalog));
  const capabilityProbe = Effect.gen(function* () {
    const [snapshotRead, history, catalogResult, boardMetadata, providerSwitches, rankMetadata] =
      yield* Effect.all(
        [
          snapshotSupported,
          readCommand("history-probe").pipe(Effect.map(projectHistory)),
          catalog,
          boards,
          providers,
          rankDirectory,
        ],
        { concurrency: "unbounded" },
      );
    return {
      read: snapshotRead || history !== null || catalogResult !== null,
      snapshotRead,
      historyRead: history !== null,
      boardDiscovery: boardMetadata !== null,
      providerSwitches: providerSwitches !== null,
      rankMetadata,
      quotaTelemetry: false,
    };
  });
  const capabilities = yield* Effect.cachedWithTTL(capabilityProbe, "1 minute");
  const snapshot = Effect.gen(function* (): Effect.fn.Return<RoleRoutingView["snapshot"]> {
    if (!(yield* snapshotSupported))
      return { status: "unavailable", reason: "router-gap-pure-read-only-show" };
    const [value, discovered] = yield* Effect.all([readCommand("snapshot"), boards], {
      concurrency: "unbounded",
    });
    return projectSnapshot(value, discovered);
  });
  const read = Effect.fn("RoleRoutingService.read")(function* () {
    const [active, history, models, ladders, providerSwitches, ranking] = yield* Effect.all(
      [
        snapshot,
        readCommand("history").pipe(Effect.map(projectHistory)),
        catalog,
        readCommand("ladders").pipe(Effect.map(projectLadders)),
        providers,
        rank(),
      ],
      { concurrency: "unbounded" },
    );
    return { snapshot: active, history, catalog: models, ladders, providerSwitches, rank: ranking };
  });
  return RoleRoutingService.of({ capabilities, read: Effect.suspend(read) });
});

export const layer = Layer.effect(
  RoleRoutingService,
  Effect.suspend(() => makeRoleRouting(NodeOS.homedir(), runCommand)),
);
