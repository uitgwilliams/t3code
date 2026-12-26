import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { RoleRoutingView } from "@t3tools/contracts/roleRouting";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";

import { layerRpcTestBase, layerUnusedRpcServices } from "../../testkit/WsRpcServices.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { layerWsRpc, WS_RPC_SERVER_OPTIONS } from "../ws.ts";
import {
  makeRoleRouting,
  RoleRoutingService,
  type RoleRoutingCommand,
} from "./RoleRoutingService.ts";

const decodeRoleRoutingView = Schema.decodeUnknownEffect(RoleRoutingView);

const roleRoutingGetViewRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.roleRoutingGetView
    > => tag !== WS_METHODS.roleRoutingGetView,
  ),
);

const rules = {
  orchestrator: { strategy: "role-table" },
  worker: { strategy: "role-table" },
  reviewer: { strategy: "author-keyed" },
  alternate_reviewer: { strategy: "author-keyed" },
  escalation: { strategy: "legacy-builder-keyed" },
  cu: [{ provider: "codex", model: "@cu", effort: null }],
};
const scopeFixture = {
  preset: "current",
  roles_sha256: "12345678".repeat(8),
  overrides: {},
  resolved: rules,
};
const showFixture = {
  schema: 1,
  host: "server",
  readOnly: true,
  revision: 7,
  scopes: {
    general: { ...scopeFixture, source: "general" },
    project: { ...scopeFixture, source: "project-default" },
  },
  desk: { scope: "general", roles_sha256: scopeFixture.roles_sha256 },
};
const catalogFixture = {
  schema: 1,
  readOnly: true,
  catalog: [
    {
      provider: "codex",
      model: "gpt-5.4",
      tier: "frontier",
      effort: { default: "high", min: "low", max: "xhigh" },
      availability: "available",
      availabilityNote: null,
    },
  ],
  providers: [{ provider: "codex", availability: "available", availabilityNote: null }],
};
const optionsFixture = {
  schema: 1,
  readOnly: true,
  scope: "project",
  roles: {
    orchestrator: {
      strategies: [{ id: "role-table" }],
      targets: [
        {
          provider: "gemini",
          tier: "orchestrator",
          resolvedModel: "gemini-pro-orchestrator-neon",
          availability: "available",
          availabilityNote: null,
          effort: null,
        },
      ],
    },
  },
};
const targetFixture = {
  schema: 1,
  readOnly: true,
  status: "available",
  chartVersion: 1,
  chartSha256: "abcdef01".repeat(8),
  updatedAt: "2026-12-14T16:13:00Z",
  invariants: ["Independent review stays mandatory."],
  decisions: [
    {
      id: "d-2026-12-14-general-most-room",
      decidedAt: "2026-12-14T16:13:00Z",
      decidedBy: "graham",
      channel: "t3-card",
      summary: "General uses the most-room Neon orchestrator.",
    },
  ],
  scopes: {
    project: {
      label: "Project default",
      source: "target-chart",
      roles: {
        opencode_mechanical: {
          decisionStatus: "decided",
          decisionId: "d-2026-12-14-general-most-room",
          rule: [{ provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "low" }],
          summary: "OpenCode mechanical job.",
          blockerIds: [],
          trialIds: [],
          notes: [],
        },
      },
    },
  },
  trials: [],
  backlogItems: [],
};
const gapsFixture = {
  schema: 1,
  readOnly: true,
  status: "available",
  degraded: false,
  evaluatedAt: "2026-12-14T16:15:00Z",
  liveRevision: 7,
  liveConfigStatus: "ok",
  chartVersion: 1,
  chartSha256: "abcdef01".repeat(8),
  scope: "project",
  summary: {
    matches: 1,
    gaps: 0,
    staged: 0,
    trialRoles: 0,
    blocked: 0,
    unknown: 0,
    activeTrials: 0,
    openItems: 0,
    needsGrahamCount: 0,
  },
  roleComparisons: [
    {
      id: "cmp:project:orchestrator",
      scope: "project",
      role: "orchestrator",
      status: "match",
      liveSummary: "role-table",
      targetSummary: "role-table",
      decisionStatus: "decided",
      decisionId: "d-2026-12-14-general-most-room",
      blockerIds: [],
      trialIds: [],
      error: null,
    },
  ],
  items: [],
  trials: [],
  sources: {
    "roles-config": { status: "ok", note: null },
    "target-chart": { status: "ok", note: null },
  },
};

const makeColdRoleRoutingClient = Effect.fn("test.makeColdRoleRoutingClient")(function* (
  scopes: ReadonlyArray<typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope>,
) {
  const calls: RoleRoutingCommand[] = [];
  const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
    Effect.sync(() => {
      calls.push(command);
      if (command.kind === "capabilities") {
        return {
          exitCode: 0,
          stdout: {
            schema: 1,
            capabilities: [
              "show-read-only",
              "catalog-options",
              "plan",
              "bindings-read-only",
              "target",
              "gaps",
            ],
          },
        };
      }
      if (command.kind === "snapshot") return { exitCode: 0, stdout: showFixture };
      if (command.kind === "catalog") return { exitCode: 0, stdout: catalogFixture };
      if (command.kind === "options")
        return { exitCode: 0, stdout: { ...optionsFixture, scope: command.scope } };
      if (command.kind === "bindings")
        return { exitCode: 0, stdout: { schema: 1, readOnly: true, bindings: [] } };
      if (command.kind === "target") return { exitCode: 0, stdout: targetFixture };
      if (command.kind === "gaps") return { exitCode: 0, stdout: gapsFixture };
      return null;
    }),
  );
  const services = Layer.mergeAll(
    layerUnusedRpcServices,
    Layer.succeed(RoleRoutingService, service),
  );
  const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
  const protocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(receive, write);
      const serialization = yield* RpcSerialization.RpcSerialization;
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => Queue.offer(responses, response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: serialization.codecFor,
      };
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));

  yield* RpcServer.make(roleRoutingGetViewRpcs, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("roles-rpc-fanout-test"),
          subject: "roles-rpc-fanout-test",
          method: "browser-session-cookie",
          scopes,
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );

  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  const callGetView = Effect.fn("test.callRoleRoutingGetViewWire")(function* (payload: unknown) {
    const id = String(nextRequestId++);
    yield* write(0, {
      _tag: "Request",
      id,
      tag: WS_METHODS.roleRoutingGetView,
      payload,
      headers: [],
    });
    const response = yield* Queue.take(responses);
    if (response._tag !== "Exit") {
      return yield* Effect.die(new Error(`Unexpected RPC response: ${response._tag}`));
    }
    if (response.exit._tag !== "Success") {
      return yield* Effect.fail(response.exit);
    }
    const wireJson = JSON.parse(JSON.stringify(response.exit.value)) as unknown;
    return yield* decodeRoleRoutingView(wireJson);
  });
  return { callGetView, calls };
});

describe("RoleRoutingService WS RPC dispatch", () => {
  it.effect(
    "skips catalog, options, and bindings on cold Target and Remaining requests through layerWsRpc wire serialization",
    () =>
      Effect.gen(function* () {
        // Cold Target request through registered layerWsRpc with read-only scope
        const targetHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationReadScope]);
        const targetView = yield* targetHarness.callGetView({
          scope: "project",
          include: ["target"],
        });
        expect(targetHarness.calls.some((call) => call.kind === "target")).toBe(true);
        expect(targetHarness.calls.some((call) => call.kind === "gaps")).toBe(false);
        expect(targetHarness.calls.some((call) => call.kind === "catalog")).toBe(false);
        expect(targetHarness.calls.some((call) => call.kind === "options")).toBe(false);
        expect(targetHarness.calls.some((call) => call.kind === "bindings")).toBe(false);
        expect(targetView.catalog).toBeNull();
        expect(targetView.options).toBeNull();
        expect(targetView.activeBindings).toBeUndefined();
        expect(targetView.gaps).toBeUndefined();
        expect(targetView.target?.status).toBe("available");
        if (targetView.target?.status === "available") {
          expect(targetView.target.chartSha256Prefix).toBe("abcdef01");
          expect(targetView.target.updatedAtEt).toContain("Dec 14, 2026");
          expect(targetView.target.scopes.project?.roles.opencode_mechanical?.rule).toEqual([
            { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", variant: "low" },
          ]);
        }

        // Cold Remaining (gaps) request through registered layerWsRpc with read-only scope
        const gapsHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationReadScope]);
        const gapsView = yield* gapsHarness.callGetView({
          scope: "project",
          include: ["gaps"],
        });
        expect(gapsHarness.calls).toContainEqual({ kind: "gaps", scope: "project" });
        expect(gapsHarness.calls.some((call) => call.kind === "target")).toBe(false);
        expect(gapsHarness.calls.some((call) => call.kind === "catalog")).toBe(false);
        expect(gapsHarness.calls.some((call) => call.kind === "options")).toBe(false);
        expect(gapsHarness.calls.some((call) => call.kind === "bindings")).toBe(false);
        expect(gapsView.catalog).toBeNull();
        expect(gapsView.options).toBeNull();
        expect(gapsView.activeBindings).toBeUndefined();
        expect(gapsView.target).toBeUndefined();
        expect(gapsView.gaps?.status).toBe("available");
        if (gapsView.gaps?.status === "available") {
          expect(gapsView.gaps.liveRevision).toBe(7);
        }

        // Cold Live request (no include) spawns catalog, options, and bindings, never target or gaps
        const liveHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationReadScope]);
        const liveView = yield* liveHarness.callGetView({
          scope: "project",
        });
        expect(liveHarness.calls.some((call) => call.kind === "target")).toBe(false);
        expect(liveHarness.calls.some((call) => call.kind === "gaps")).toBe(false);
        expect(liveHarness.calls.some((call) => call.kind === "catalog")).toBe(true);
        expect(liveHarness.calls.some((call) => call.kind === "options")).toBe(true);
        expect(liveHarness.calls.some((call) => call.kind === "bindings")).toBe(true);
        expect(liveView.target).toBeUndefined();
        expect(liveView.gaps).toBeUndefined();

        // Authorization runs through layerWsRpc: a session lacking read scope is rejected before spawning router commands
        const deniedHarness = yield* makeColdRoleRoutingClient([AuthOrchestrationOperateScope]);
        const deniedExit = yield* Effect.exit(
          deniedHarness.callGetView({
            scope: "project",
            include: ["gaps"],
          }),
        );
        expect(Exit.isFailure(deniedExit)).toBe(true);
        expect(deniedHarness.calls).toEqual([]);
      }).pipe(Effect.provide(layerRpcTestBase), Effect.scoped),
  );
});
