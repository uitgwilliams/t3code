// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 builds an accepted router ranking fixture.
import * as NodeCrypto from "node:crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import { commandArgs, makeRoleRouting, type RoleRoutingCommand } from "./RoleRoutingService.ts";
import {
  projectCatalog,
  projectGaps,
  projectHistory,
  projectOptions,
  projectProviderAvailability,
  projectSnapshot,
  projectTarget,
  serializeDraftConfig,
} from "./roleRoutingProjection.ts";
import { verifyRank } from "./roleRoutingRank.ts";
import { RoleRoutingWriterIdentity } from "./roleRoutingAuthority.ts";

const rules = {
  orchestrator: { strategy: "role-table" },
  worker: { strategy: "role-table" },
  reviewer: { strategy: "author-keyed" },
  alternate_reviewer: { strategy: "author-keyed" },
  escalation: { strategy: "legacy-builder-keyed" },
  cu: [{ provider: "codex", model: "@cu", effort: null }],
};
const scope = {
  preset: "current",
  roles_sha256: "12345678".repeat(8),
  overrides: {},
  resolved: rules,
};
const board = "project:mcp:board";
const show = {
  schema: 1,
  host: "server",
  readOnly: true,
  revision: 6,
  scopes: {
    general: { ...scope, source: "general" },
    project: { ...scope, source: "project-default" },
    [board]: {
      ...scope,
      source: "explicit-board-snapshot",
      roles_sha256: "abcdef01".repeat(8),
      resolved: {
        ...rules,
        opencode_mechanical: [
          { provider: "opencode", model: "opencode-go/example", effort: "low" },
        ],
      },
    },
  },
  desk: { scope: "general", roles_sha256: scope.roles_sha256 },
};

const historyRow = {
  event: "prepare",
  scope: "general",
  file: "config",
  revision: 6,
  at: 1700000000,
  actor: "system",
  diff: { from: null, to: { preset: "current", overrides: {} } },
};

const presetInput = {
  scope: "general",
  preset: "current",
  expectRevision: 6,
  reason: "Fixture",
} as const;

const owner = Effect.provideService(RoleRoutingWriterIdentity, {
  sessionId: "owner",
  transportClass: "direct_local",
});

const catalogWithAvailability = {
  tiers: {
    codex: {
      small: "gpt-6-luna",
      mid: "gpt-6.1-terra",
      main: "gpt-6.1-sol",
      frontier: "gpt-6-astra",
    },
    claude: {
      small: "claude-haiku-5-5",
      mid: "claude-sonnet-5-5",
      main: "claude-opus-5-5",
      frontier: "claude-fable-5-1",
    },
    gemini: {
      small: "gemini-3.5-hydrogen",
      main: "gemini-5-neon",
      frontier: "gemini-5-neon",
      neon: "gemini-5-neon",
      orchestrator: "gemini-pro-orchestrator-neon",
    },
  },
  sources: {
    codex: "/home/gwilliams/.t3/codex.json",
    claude: "/home/gwilliams/.t3/claude.json",
    gemini: "/home/gwilliams/.t3/antigravity.json",
  },
  tier_efforts: {
    gemini: {
      small: ["low", "medium", "high"],
      main: ["low", "medium", "high", "xhigh"],
      frontier: ["low", "medium", "high", "xhigh"],
      neon: ["low", "medium", "high", "xhigh"],
      orchestrator: null,
    },
  },
  availability: {
    codex: { availability: "available", availabilityNote: null },
    claude: { availability: "unavailable", availabilityNote: "off-in-routing" },
    gemini: { availability: "unknown", availabilityNote: "cached-quota-unavailable" },
  },
};

const projectOptionsResponse = {
  schema: 1,
  host: "server",
  scope: "project",
  roles: {
    orchestrator: {
      strategies: [
        "role-table",
        "claude-then-neon",
        "neon-then-claude",
        "neon-then-codex",
        "codex-coordinator-recovery",
      ],
      strategyRequirements: {
        "neon-then-codex":
          "Requires the existing server coordinator policy and failover authorization.",
        "codex-coordinator-recovery":
          "Requires the existing server coordinator policy and failover authorization.",
      },
      targets: [
        {
          kind: "tier",
          provider: "gemini",
          model: "@orchestrator",
          resolvedModel: "gemini-pro-orchestrator-neon",
          tier: "orchestrator",
          label: "@orchestrator",
          offeredEfforts: null,
          defaultRange: null,
          availability: "unknown",
          availabilityNote: "cached-quota-unavailable",
        },
        {
          kind: "exact",
          provider: "claude",
          model: "claude-opus-5-5",
          resolvedModel: "claude-opus-5-5",
          tier: "main",
          label: "claude-opus-5-5",
          offeredEfforts: ["low", "medium", "high"],
          defaultRange: { min: "low", default: "medium", max: "high" },
          availability: "unavailable",
          availabilityNote: "off-in-routing",
        },
      ],
    },
    worker: {
      strategies: ["role-table", "codex-neon-claude-failover"],
      targets: [
        {
          kind: "tier",
          provider: "codex",
          model: "@main",
          resolvedModel: "gpt-6.1-sol",
          tier: "main",
          label: "@main",
          offeredEfforts: ["low", "medium", "high", "xhigh"],
          defaultRange: { min: "low", default: "medium", max: "xhigh" },
          availability: "unavailable",
          availabilityNote: "model-pool-full",
        },
        {
          kind: "exact",
          provider: "gemini",
          model: "gemini-5-neon",
          resolvedModel: "gemini-5-neon",
          tier: "neon",
          label: "Gemini 5 Neon",
          offeredEfforts: ["low", "medium", "high", "xhigh"],
          defaultRange: { min: "low", default: "medium", max: "xhigh" },
          availability: "available",
          availabilityNote: null,
        },
      ],
    },
    opencode_mechanical: {
      strategies: [],
      targets: [
        {
          kind: "exact",
          provider: "opencode",
          model: "opencode-go/kimi-k3.1-pro",
          resolvedModel: "opencode-go/kimi-k3.1-pro",
          tier: null,
          label: "opencode-go/kimi-k3.1-pro",
          offeredEfforts: ["low", "high", "max"],
          defaultRange: null,
          availability: "unknown",
          availabilityNote: "cached-quota-unavailable",
        },
      ],
    },
  },
};

describe("RoleRoutingService", () => {
  it.effect("maps Router exit 3 to a config revision conflict", () =>
    Effect.gen(function* () {
      const service = yield* makeRoleRouting(
        "/missing-roles-fixtures",
        () => Effect.succeed(null),
        async () => ({
          exitCode: 3,
          stdout: { error: "roles-revision-conflict", detail: "9" },
        }),
      );
      expect(yield* service.setPreset(presetInput).pipe(owner, Effect.flip)).toMatchObject({
        _tag: "RoleRoutingRevisionConflictError",
        currentRevision: 9,
      });
    }),
  );

  it.effect("maps Router exit 4 to a caller authorization error", () =>
    Effect.gen(function* () {
      const service = yield* makeRoleRouting(
        "/missing-roles-fixtures",
        () => Effect.succeed(null),
        async () => ({ exitCode: 4, stdout: { error: "caller_unauthorized" } }),
      );
      expect(yield* service.setPreset(presetInput).pipe(owner, Effect.flip)).toMatchObject({
        _tag: "RoleRoutingWriteError",
        code: "caller_unauthorized",
      });
    }),
  );

  it.effect("aborts the Router write at 10 seconds and reports it unavailable", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal>();
      const service = yield* makeRoleRouting(
        "/missing-roles-fixtures",
        () => Effect.succeed(null),
        (_command, _identity, signal) =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            Deferred.doneUnsafe(started, Effect.succeed(signal));
          }),
      );
      const writing = yield* service
        .setPreset(presetInput)
        .pipe(owner, Effect.flip, Effect.forkChild);
      const signal = yield* Deferred.await(started);
      yield* TestClock.adjust(9_999);
      expect(writing.pollUnsafe()).toBeUndefined();
      expect(signal.aborted).toBe(false);
      yield* TestClock.adjust(1);
      expect(writing.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(writing)).toMatchObject({
        _tag: "RoleRoutingWriteError",
        code: "roles-write-unavailable",
      });
      expect(signal.aborted).toBe(true);
    }),
  );

  it.effect("plans Undo against just the selected scope and restores inherited settings", () =>
    Effect.gen(function* () {
      const auditId = "1".repeat(32);
      const state = {
        revision: 6,
        liveRolesSha256: scope.roles_sha256,
        scopes: new Map([
          ["general", show.scopes.general],
          [board, show.scopes[board]],
        ]),
      };
      const service = yield* makeRoleRouting(
        "/missing-roles-fixtures",
        (command) =>
          Effect.sync(() => {
            expect(command).toEqual({
              kind: "plan-rollback",
              scope: board,
              auditId,
              expectRevision: 6,
              reason: "Undo fixture",
            });
            return {
              exitCode: 0,
              stdout: {
                rollback_of: auditId,
                rollback_scope: board,
                revision: 7,
                diff: { from: scope, to: null },
              },
            };
          }),
        async (command) => {
          expect(command).toMatchObject({
            operation: "rollback",
            scope: board,
            expect: 6,
            payload: { target_audit_id: auditId, before_scope_entry: null },
            args: [
              "rollback",
              "--json",
              "--scope",
              board,
              "--expect-revision",
              "6",
              "--reason=Undo fixture",
              "--to-audit-id",
              auditId,
            ],
          });
          state.scopes.delete(command.scope);
          state.revision++;
          return { exitCode: 0, stdout: { revision: state.revision } };
        },
      );
      const result = yield* service
        .rollback({ scope: board, auditId, expectRevision: 6, reason: "Undo fixture" })
        .pipe(
          Effect.provideService(RoleRoutingWriterIdentity, {
            sessionId: "owner",
            transportClass: "direct_tailscale",
          }),
        );
      expect(result.revision).toBe(7);
      expect(state.scopes.has(board)).toBe(false);
      expect(state.scopes.get("general")).toEqual(show.scopes.general);
      expect(state.liveRolesSha256).toBe(scope.roles_sha256);
    }),
  );

  it.effect("only reads a snapshot when the capability advertises the read-only CLI", () =>
    Effect.gen(function* () {
      for (const supported of [false, true]) {
        const calls: RoleRoutingCommand[] = [];
        const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
          Effect.sync(() => {
            calls.push(command);
            if (command.kind === "capabilities")
              return {
                exitCode: 0,
                stdout: { schema: 1, capabilities: supported ? ["show-read-only"] : [] },
              };
            if (command.kind === "snapshot")
              return { exitCode: 0, stdout: "policy banner\n" + JSON.stringify(show) };
            return null;
          }),
        );
        const result = yield* service.read({});
        expect(calls.some((call) => call.kind === "snapshot")).toBe(supported);
        expect(calls.some((call) => call.kind === "options")).toBe(false);
        expect(calls.find((call) => call.kind === "catalog")).toEqual({
          kind: "catalog",
          withAvailability: false,
        });
        expect(result.snapshot).toEqual({
          status: "unavailable",
          reason: supported ? "invalid-response" : "router-gap-pure-read-only-show",
        });
        expect(result.options).toBeNull();
        expect(result.providerAvailability).toBeNull();
      }
    }),
  );

  it.effect(
    "gates active bindings on the advertised capability and isolates binding failures",
    () =>
      Effect.gen(function* () {
        const binding = { roles_scope: board, roles_sha256: show.scopes[board].roles_sha256 };
        const bindings = { schema: 1, readOnly: true, bindings: [binding] };
        const calls: RoleRoutingCommand[] = [];
        const read = Effect.fn("RoleRoutingService.testReadBindings")(function* (
          advertised: boolean,
          output: { exitCode: number; stdout: unknown },
        ) {
          const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
            Effect.sync(() => {
              if (command.kind === "capabilities") {
                return {
                  exitCode: 0,
                  stdout: {
                    schema: 1,
                    capabilities: ["show-read-only", ...(advertised ? ["bindings-read-only"] : [])],
                  },
                };
              }
              if (command.kind === "snapshot") return { exitCode: 0, stdout: show };
              if (command.kind === "history")
                return { exitCode: 0, stdout: { history: [{ ...historyRow, id: "history-id" }] } };
              if (command.kind === "catalog")
                return { exitCode: 0, stdout: catalogWithAvailability };
              if (command.kind === "bindings") {
                calls.push(command);
                return output;
              }
              return null;
            }),
          );
          return yield* service.read({});
        });

        const valid = { exitCode: 0, stdout: bindings };
        const withoutBindings = yield* read(false, valid);
        expect(calls).toEqual([]);
        expect(withoutBindings).not.toHaveProperty("activeBindings");
        expect(withoutBindings).toMatchObject({
          snapshot: { status: "available", revision: 6 },
          history: [{ auditId: "history-id" }],
        });
        expect(withoutBindings.catalog).not.toBeNull();
        expect(yield* read(true, valid)).toEqual({
          ...withoutBindings,
          activeBindings: [{ scope: board, hashPrefix: "abcdef01" }],
        });
        expect(yield* read(true, { exitCode: 0, stdout: { ...bindings, bindings: [] } })).toEqual({
          ...withoutBindings,
          activeBindings: [],
        });
        for (const output of [
          { exitCode: 2, stdout: bindings },
          {
            exitCode: 0,
            stdout: { ...bindings, bindings: [binding, { ...binding, roles_sha256: "bad" }] },
          },
        ]) {
          expect(yield* read(true, output)).toEqual(withoutBindings);
        }
        expect(calls).toHaveLength(4);
      }),
  );

  it.effect(
    "merges the selected scope's latest history and uses it to decide what can be restored",
    () =>
      Effect.gen(function* () {
        const general = { ...historyRow, id: "1".repeat(32), revision: 2 };
        const previous = { ...historyRow, id: "2".repeat(32), scope: board, revision: 3 };
        const latest = { ...previous, id: "3".repeat(32), revision: 4 };
        const project = { ...historyRow, id: "4".repeat(32), scope: "project", revision: 5 };
        const nonRestorable = { ...latest, before_scope_entry: { invalid: true } };
        for (const { global, scoped, ids, lastAuditId } of [
          {
            global: [general, previous, project],
            scoped: latest,
            ids: [general.id, previous.id, latest.id, project.id],
            lastAuditId: latest.id,
          },
          {
            global: [general, previous, latest, project],
            scoped: latest,
            ids: [general.id, previous.id, latest.id, project.id],
            lastAuditId: latest.id,
          },
          {
            global: [general, previous, project],
            scoped: nonRestorable,
            ids: [general.id, previous.id, nonRestorable.id, project.id],
            lastAuditId: undefined,
          },
        ]) {
          const scopes: string[] = [];
          const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
            Effect.sync(() => {
              if (command.kind === "capabilities") {
                return {
                  exitCode: 0,
                  stdout: { schema: 1, capabilities: ["show-read-only", "plan"] },
                };
              }
              if (command.kind === "snapshot") return { exitCode: 0, stdout: show };
              if (command.kind === "history") return { exitCode: 0, stdout: { history: global } };
              if (command.kind === "scope-history") {
                scopes.push(command.scope);
                return { exitCode: 0, stdout: { history: [scoped] } };
              }
              return null;
            }),
          );
          const view = yield* service.read({ scope: board });
          expect(scopes).toEqual([board]);
          expect(view.history?.map(({ auditId }) => auditId)).toEqual(ids);
          expect(view.snapshot.status).toBe("available");
          if (view.snapshot.status !== "available") return;
          expect(view.snapshot.scopes.map(({ id, lastAuditId }) => [id, lastAuditId])).toEqual([
            ["general", general.id],
            ["project", project.id],
            [board, lastAuditId],
          ]);
        }
      }),
  );

  it.effect(
    "reads Gemini catalog tiers, cached availability, and scoped options when R1 is advertised",
    () =>
      Effect.gen(function* () {
        const calls: RoleRoutingCommand[] = [];
        const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
          Effect.sync(() => {
            calls.push(command);
            if (command.kind === "capabilities") {
              return {
                exitCode: 0,
                stdout: { schema: 1, capabilities: ["show-read-only", "catalog-options"] },
              };
            }
            if (command.kind === "snapshot") return { exitCode: 0, stdout: show };
            if (command.kind === "catalog") return { exitCode: 0, stdout: catalogWithAvailability };
            if (command.kind === "options" && command.scope === "project") {
              return { exitCode: 0, stdout: projectOptionsResponse };
            }
            return null;
          }),
        );
        const caps = yield* service.capabilities;
        expect(caps).toMatchObject({
          read: true,
          snapshotRead: true,
          quotaTelemetry: true,
          optionsRead: true,
          draftValidation: true,
        });

        const view = yield* service.read({ scope: "project" });
        expect(calls).toContainEqual({ kind: "catalog", withAvailability: true });
        expect(calls).toContainEqual({ kind: "options", scope: "project" });
        expect(view.catalog).toContainEqual({
          provider: "gemini",
          tier: "orchestrator",
          model: "gemini-pro-orchestrator-neon",
          source: "live",
          efforts: null,
        });
        expect(view.catalog).toContainEqual({
          provider: "gemini",
          tier: "neon",
          model: "gemini-5-neon",
          source: "live",
          efforts: ["low", "medium", "high", "xhigh"],
        });
        expect(view.providerAvailability).toEqual([
          { provider: "codex", availability: "available", availabilityNote: null },
          { provider: "claude", availability: "unavailable", availabilityNote: "off-in-routing" },
          {
            provider: "gemini",
            availability: "unknown",
            availabilityNote: "cached-quota-unavailable",
          },
        ]);
        expect(view.options?.scope).toBe("project");
        expect(view.options?.roles.orchestrator?.targets).toHaveLength(2);
        expect(
          view.options?.roles.orchestrator?.strategyRequirements?.["neon-then-codex"],
        ).toContain("coordinator policy");
        expect(view.options?.roles.opencode_mechanical?.targets[0]?.offeredEfforts).toEqual([
          "low",
          "high",
          "max",
        ]);
      }),
  );

  it.effect("falls back to general options when the requested scope is missing from snapshot", () =>
    Effect.gen(function* () {
      const requestedOptions: string[] = [];
      const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
        Effect.sync(() => {
          if (command.kind === "capabilities") {
            return {
              exitCode: 0,
              stdout: { schema: 1, capabilities: ["show-read-only", "catalog-options"] },
            };
          }
          if (command.kind === "snapshot") return { exitCode: 0, stdout: show };
          if (command.kind === "options") {
            requestedOptions.push(command.scope);
            return { exitCode: 0, stdout: { ...projectOptionsResponse, scope: command.scope } };
          }
          return null;
        }),
      );
      const view = yield* service.read({ scope: "project:missing-board" });
      expect(requestedOptions).toEqual(["general"]);
      expect(view.options?.scope).toBe("general");
    }),
  );

  it.effect(
    "validates read-only drafts via only uit-roles validate --draft --json without probing capabilities",
    () =>
      Effect.gen(function* () {
        const calls: RoleRoutingCommand[] = [];
        const payloads: string[] = [];
        const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
          Effect.sync(() => {
            calls.push(command);
            if (command.kind === "validate-draft") {
              payloads.push(command.payload);
              const parsed = JSON.parse(command.payload);
              const scopeEntry = parsed.scopes.project ?? parsed.scopes.general;
              if (scopeEntry.overrides.orchestrator?.[0]?.provider === "codex") {
                return {
                  exitCode: 2,
                  stdout: { error: "roles-codex-orchestrator", detail: "@main" },
                };
              }
              return { exitCode: 0, stdout: { valid: true } };
            }
            return null;
          }),
        );

        const valid = yield* service.validateDraft({
          scope: "general",
          preset: "current",
          overrides: {
            worker: [{ provider: "claude", model: "@mid", effort: null }],
            opencode_mechanical: [
              { provider: "opencode", model: "opencode-go/kimi-k3.1-pro", variant: "high" },
            ],
          },
        });
        expect(valid).toEqual({ status: "valid", errors: [] });
        expect(JSON.parse(payloads[0]!)).toEqual({
          schema: 1,
          revision: 0,
          scopes: {
            general: {
              preset: "current",
              overrides: {
                worker: [{ provider: "claude", model: "@mid", effort: null }],
                opencode_mechanical: [
                  { provider: "opencode", model: "opencode-go/kimi-k3.1-pro", effort: "high" },
                ],
              },
            },
          },
        });

        const invalid = yield* service.validateDraft({
          scope: "project",
          preset: "current",
          overrides: {
            orchestrator: [{ provider: "codex", model: "@main", effort: null }],
          },
        });
        expect(invalid).toEqual({
          status: "invalid",
          errors: [{ code: "roles-codex-orchestrator", detail: "@main" }],
        });
        expect(calls.map((call) => call.kind)).toEqual(["validate-draft", "validate-draft"]);
      }),
  );

  it.effect(
    "handles unsupported draft validation via cached getView capabilities or validate exit",
    () =>
      Effect.gen(function* () {
        const cachedCalls: RoleRoutingCommand[] = [];
        const cachedService = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
          Effect.sync(() => {
            cachedCalls.push(command);
            if (command.kind === "capabilities") {
              return { exitCode: 0, stdout: { schema: 1, capabilities: ["show-read-only"] } };
            }
            return null;
          }),
        );
        yield* cachedService.read({});
        const callsAfterRead = cachedCalls.length;
        const cachedResult = yield* cachedService.validateDraft({
          scope: "general",
          preset: "current",
          overrides: { worker: [{ provider: "claude", model: "@mid", effort: null }] },
        });
        expect(cachedResult).toEqual({
          status: "unavailable",
          reason: "router-gap-draft-validation",
        });
        expect(cachedCalls.slice(callsAfterRead)).toEqual([]);

        const directCalls: RoleRoutingCommand[] = [];
        const directService = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
          Effect.sync(() => {
            directCalls.push(command);
            if (command.kind === "validate-draft") {
              return {
                exitCode: 2,
                stdout: {
                  error: "roles-request-invalid",
                  detail: "unrecognized arguments: --draft",
                },
              };
            }
            return null;
          }),
        );
        const directResult = yield* directService.validateDraft({
          scope: "general",
          preset: "current",
          overrides: { worker: [{ provider: "claude", model: "@mid", effort: null }] },
        });
        expect(directResult).toEqual({
          status: "unavailable",
          reason: "router-gap-draft-validation",
        });
        const cachedDirectResult = yield* directService.validateDraft({
          scope: "general",
          preset: "current",
          overrides: { worker: [{ provider: "claude", model: "@mid", effort: null }] },
        });
        expect(cachedDirectResult).toEqual({
          status: "unavailable",
          reason: "router-gap-draft-validation",
        });
        expect(directCalls.map((call) => call.kind)).toEqual(["validate-draft"]);

        for (const badCapabilities of [
          null,
          { exitCode: 0, stdout: { schema: 1, capabilities: "invalid" } },
          { exitCode: 0, stdout: { schema: 2, capabilities: [] } },
        ] as const) {
          const probeCalls: RoleRoutingCommand[] = [];
          const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
            Effect.sync(() => {
              probeCalls.push(command);
              if (command.kind === "capabilities") return badCapabilities;
              if (command.kind === "validate-draft")
                return { exitCode: 0, stdout: { valid: true } };
              return null;
            }),
          );
          yield* service.read({});
          const result = yield* service.validateDraft({
            scope: "general",
            preset: "current",
            overrides: { worker: [{ provider: "claude", model: "@mid", effort: null }] },
          });
          expect(result).toEqual({ status: "valid", errors: [] });
          expect(probeCalls.some((call) => call.kind === "validate-draft")).toBe(true);
        }

        let validateAttempts = 0;
        const transientValidateService = yield* makeRoleRouting(
          "/missing-roles-fixtures",
          (command) =>
            Effect.sync(() => {
              if (command.kind !== "validate-draft") return null;
              validateAttempts += 1;
              return validateAttempts === 1 ? null : { exitCode: 0, stdout: { valid: true } };
            }),
        );
        expect(
          yield* transientValidateService.validateDraft({
            scope: "general",
            preset: "current",
            overrides: { worker: [{ provider: "claude", model: "@mid", effort: null }] },
          }),
        ).toEqual({ status: "unavailable", reason: "invalid-response" });
        expect(
          yield* transientValidateService.validateDraft({
            scope: "general",
            preset: "current",
            overrides: { worker: [{ provider: "claude", model: "@mid", effort: null }] },
          }),
        ).toEqual({ status: "valid", errors: [] });
        expect(validateAttempts).toBe(2);
      }),
  );

  it("degrades safely when Gemini cache is absent or options scope mismatches", () => {
    const emptyGemini = {
      tiers: { codex: { main: "gpt-6.1-sol" }, claude: { main: "claude-opus-5-5" }, gemini: {} },
      sources: { codex: "builtin", claude: "/tmp/claude.json", gemini: null },
      availability: {
        codex: { availability: "available", availabilityNote: null },
        claude: { availability: "available", availabilityNote: null },
        gemini: { availability: "unknown", availabilityNote: "catalog-unavailable" },
      },
    };
    expect(projectCatalog(emptyGemini)).toEqual([
      { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "builtin" },
      { provider: "claude", tier: "main", model: "claude-opus-5-5", source: "live" },
    ]);
    expect(projectProviderAvailability(emptyGemini)).toContainEqual({
      provider: "gemini",
      availability: "unknown",
      availabilityNote: "catalog-unavailable",
    });
    expect(projectOptions(projectOptionsResponse, "general")).toBeNull();
    expect(
      JSON.parse(
        serializeDraftConfig({
          scope: "project",
          preset: "neon-orch",
          overrides: { orchestrator: { strategy: "neon-then-codex" } },
        }),
      ),
    ).toEqual({
      schema: 1,
      revision: 0,
      scopes: {
        project: {
          preset: "neon-orch",
          overrides: { orchestrator: { strategy: "neon-then-codex" } },
        },
      },
    });
  });

  it("reuses Router hashes and projects explicit entries, inheritance, and the OpenCode variant", () => {
    const opencodeOverride = show.scopes[board].resolved.opencode_mechanical;
    const active = projectSnapshot(
      {
        ...show,
        scopes: {
          ...show.scopes,
          [board]: { ...show.scopes[board], overrides: { opencode_mechanical: opencodeOverride } },
          "project:router-inherited": { ...show.scopes.project, source: "inherited" },
        },
      },
      new Map([["project:discovered", "Discovered board"]]),
    );
    expect(active).toMatchObject({
      status: "available",
      desk: { scope: "general", hashPrefix: "12345678" },
      scopes: [
        {
          id: "general",
          hashPrefix: "12345678",
          explicitEntry: { preset: "current", overrides: {} },
        },
        { id: "project", hashPrefix: "12345678" },
        { id: board, hashPrefix: "abcdef01", rules: { opencode_mechanical: [{ variant: "low" }] } },
        { id: "project:router-inherited", source: "inherited-project", explicitEntry: null },
        { id: "project:discovered", source: "inherited-project", explicitEntry: null },
      ],
    });
    if (active.status !== "available") return;
    expect(active.scopes.find(({ id }) => id === board)?.explicitEntry).toEqual({
      preset: "current",
      overrides: {
        opencode_mechanical: [
          { provider: "opencode", model: "opencode-go/example", variant: "low" },
        ],
      },
    });
  });

  it("projects committed history with explicit restore entries, a diff fallback, and a redacted GUI actor", () => {
    const row = {
      ...historyRow,
      id: "audit-id",
      reason: "private",
      file_sha256: "private",
      diff: { from: null, to: { preset: "current", overrides: { worker: ["private"] } } },
    };
    const fallback = { ...historyRow, id: "a".repeat(32), scope: board };
    const explicit = {
      ...historyRow,
      id: "b".repeat(32),
      revision: 7,
      scope: board,
      actor: "g3-gui:private-session-id",
      diff: { from: scope, to: scope },
      before_scope_entry: { preset: "neon-orch", overrides: {} },
      after_scope_entry: null,
    };
    const history = projectHistory({
      history: [
        row,
        { ...row, scope: "rank", file: "rank" },
        { ...row, event: "abort" },
        fallback,
        explicit,
      ],
    });
    const defaults = {
      scope: "general",
      revision: 6,
      actorKind: "system",
      timestampEt: "Nov 14, 2023, 5:13:20 PM EST",
      operationSummary: "created",
      overrides: { added: 0, changed: 0, cleared: 0 },
    };
    expect(history).toEqual([
      {
        ...defaults,
        auditId: row.id,
        overrides: { added: 1, changed: 0, cleared: 0 },
      },
      {
        ...defaults,
        auditId: fallback.id,
        scope: board,
        restore: { before: null, after: { preset: "current", overrides: {} } },
      },
      {
        ...defaults,
        auditId: explicit.id,
        revision: explicit.revision,
        scope: board,
        actorKind: "gui",
        operationSummary: "updated",
        restore: { before: { preset: "neon-orch", overrides: {} }, after: null },
      },
    ]);
    expect(JSON.stringify(history)).not.toContain("private-session-id");
  });

  it("requires the private payload hash and committed rank receipt before showing rank metadata", () => {
    const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
    const raw =
      '{"acceptedAt":1700000000.0,"acceptedBy":"system","generatedAt":1699999999.0,"kinds":{},"sha256":"' +
      digest('{"generatedAt":1699999999.0,"kinds":{},"window":30}') +
      '","window":30}\n';
    const row = { event: "prepare", scope: "rank", file: "rank", file_sha256: digest(raw) };
    expect(verifyRank(raw, { history: [row] }, 1700000000)).toMatchObject({ status: "verified" });
    expect(verifyRank(raw, { history: [] }, 1700000000)).toEqual({ status: "unavailable" });
    expect(verifyRank(raw, { history: [row] }, 1700604801)).toEqual({ status: "unavailable" });
    const duplicate = raw.replace('"window":30', '"window":31,"window":30');
    expect(
      verifyRank(duplicate, { history: [{ ...row, file_sha256: digest(duplicate) }] }, 1700000000),
    ).toEqual({ status: "unavailable" });
  });

  const targetRouterFixture = {
    schema: 1,
    readOnly: true,
    status: "available",
    host: "server",
    chartVersion: 1,
    chartSha256: "abcdef01".repeat(8),
    updatedAt: "2026-12-14T16:13:00Z",
    invariants: ["Independent PR review excludes every authoring provider."],
    decisions: [
      {
        id: "d-2026-12-14-astra-neon-orch",
        decidedAt: "2026-12-14T16:13:00Z",
        decidedBy: "graham",
        channel: "desk-card",
        summary: "Astra primary, Neon backup across Desk, project PMs, and schedule holders.",
        supersedes: ["Staged Sol fallbacks"],
      },
    ],
    scopes: {
      desk: {
        label: "Desk",
        source: "target-desk",
        roles: {
          orchestrator: {
            decisionStatus: "decided",
            decisionId: "d-2026-12-14-astra-neon-orch",
            rule: [
              {
                provider: "codex",
                model: "gpt-6.3-astra",
                effort: { min: "medium", default: "medium", max: "medium" },
              },
              {
                provider: "gemini",
                model: "@neon",
                effort: { min: "high", default: "high", max: "high" },
              },
            ],
            failover: {
              triggerWeeklyPercent: 95,
              backupUntilExhausted: true,
              autoReturn: true,
              returnMarginPercent: 10,
              returnDwellSeconds: 300,
            },
            requiresGrant: "desk-astra-grant",
            summary: "Astra (gpt-6.3-astra @medium) primary, Neon backup.",
            blockerIds: [
              "orch-routing-change",
              "orch-codex-guard-exception",
              "orch-desk-grant-neon-fallback",
              "orch-live-canary",
              "orch-graham-activation-card",
            ],
            trialIds: ["trial-astra-orchestrator-canary"],
            notes: [],
          },
        },
      },
      project: {
        label: "Projects",
        source: "target-project-default",
        roles: {
          opencode_mechanical: {
            decisionStatus: "decided",
            decisionId: "d-2026-12-14-astra-neon-orch",
            rule: [
              { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "low" },
            ],
            summary: "DeepSeek Flash mechanical canary.",
            blockerIds: [],
            trialIds: [],
            notes: [],
          },
        },
      },
    },
    trials: [
      {
        id: "trial-astra-orchestrator-canary",
        subject: "astra",
        provider: "codex",
        model: "gpt-6.3-astra",
        effort: "medium",
        role: "orchestrator",
        scope: "desk",
        trialKind: "canary",
        decisionRule: {
          ruleId: "astra-orchestrator-canary-v1",
          summary: "Verified Desk, PM, and schedule-holder canaries plus bound approval.",
          requiresGrahamDecision: true,
          requiresReviewedPr: true,
        },
        ownerRepo: "tehss1/uit-router",
        refs: [{ repo: "tehss1/uit-router", kind: "pr", number: 349, label: "uit-router#349" }],
      },
    ],
    backlogItems: [
      {
        id: "backlog-kimi-three-author-hold",
        kind: "change",
        blockerKind: "engineering",
        backlog: true,
        ownerRepo: "tehss1/uit-router",
        role: "reviewer",
        text: "Harden all-3-authored PR gate hold before offering Kimi fallback.",
      },
    ],
    futureExtraField: "ignored",
  };

  // Complete transitive-closure fixture: all 5 Astra->Neon blockers referenced by
  // roleComparisons[0].blockerIds and orch-graham-activation-card.dependsOn are present.
  const completeGapsRouterFixture = {
    schema: 1,
    readOnly: true,
    status: "available",
    degraded: false,
    host: "server",
    evaluatedAt: "2026-12-14T16:15:00Z",
    scope: "project",
    liveRevision: 7,
    liveConfigStatus: "ok",
    chartVersion: 1,
    chartSha256: "abcdef01".repeat(8),
    summary: {
      matches: 0,
      gaps: 0,
      staged: 0,
      trialRoles: 0,
      blocked: 1,
      unknown: 0,
      activeTrials: 1,
      openItems: 5,
      needsGrahamCount: 1,
    },
    roleComparisons: [
      {
        id: "cmp:desk:orchestrator",
        scope: "desk",
        role: "orchestrator",
        status: "blocked",
        liveSummary: "role-table (current preset; Desk grant absent)",
        targetSummary: "Astra (gpt-6.3-astra @medium) primary, Neon backup.",
        decisionStatus: "decided",
        decisionId: "d-2026-12-14-astra-neon-orch",
        blockerIds: [
          "orch-routing-change",
          "orch-codex-guard-exception",
          "orch-desk-grant-neon-fallback",
          "orch-live-canary",
          "orch-graham-activation-card",
        ],
        trialIds: ["trial-astra-orchestrator-canary"],
        error: null,
      },
    ],
    items: [
      {
        id: "orch-routing-change",
        kind: "blocker",
        status: "blocked",
        text: "Reviewed routing and failover change for Astra @medium primary, Neon backup.",
        blockerKind: "engineering",
        backlog: false,
        ownerRepo: "tehss1/uit-router",
        scope: "project",
        role: "orchestrator",
        dependsOn: [],
        refs: [],
        deskCard: null,
        trialId: null,
        evidence: null,
      },
      {
        id: "orch-codex-guard-exception",
        kind: "blocker",
        status: "blocked",
        text: "Scoped codex-not-orchestrator guard exception for Astra @medium.",
        blockerKind: "engineering",
        backlog: false,
        ownerRepo: "tehss1/uit-router",
        scope: "project",
        role: "orchestrator",
        dependsOn: [],
        refs: [],
        deskCard: null,
        trialId: null,
        evidence: null,
      },
      {
        id: "orch-desk-grant-neon-fallback",
        kind: "blocker",
        status: "blocked",
        text: "Update Desk Astra grant/native path to bind Neon backup.",
        blockerKind: "engineering",
        backlog: false,
        ownerRepo: "tehss1/uit-router",
        scope: "desk",
        role: "orchestrator",
        dependsOn: [],
        refs: [{ repo: "tehss1/uit-router", kind: "pr", number: 349, label: "uit-router#349" }],
        deskCard: null,
        trialId: null,
        evidence: null,
      },
      {
        id: "orch-live-canary",
        kind: "trial",
        status: "blocked",
        text: "Verified live canary across Desk, PM, and schedule holder.",
        blockerKind: "trial-pending",
        backlog: false,
        ownerRepo: "tehss1/uit-router",
        scope: "project",
        role: "orchestrator",
        dependsOn: [
          "orch-routing-change",
          "orch-codex-guard-exception",
          "orch-desk-grant-neon-fallback",
        ],
        refs: [],
        deskCard: null,
        trialId: "trial-astra-orchestrator-canary",
        evidence: {
          status: "missing",
          routeMatchesTarget: false,
          activationCard: null,
          canary: {
            status: "absent",
            trialId: "trial-astra-orchestrator-canary",
            observed: 0,
            required: 3,
            verifiedReceipts: [],
          },
          reason: "no-bound-activation-card-or-canary",
        },
      },
      {
        id: "orch-graham-activation-card",
        kind: "blocker",
        status: "blocked",
        text: "Graham bound activation approval and verified canary evidence required.",
        blockerKind: "needs-graham-decision",
        backlog: false,
        ownerRepo: "tehss1/uit-gwserver-setup",
        scope: "project",
        role: "orchestrator",
        dependsOn: [
          "orch-routing-change",
          "orch-codex-guard-exception",
          "orch-desk-grant-neon-fallback",
          "orch-live-canary",
        ],
        refs: [],
        deskCard: {
          state: "none-open",
          itemId: null,
          deskThreadId: null,
          label: "Awaiting Desk card",
        },
        trialId: "trial-astra-orchestrator-canary",
        evidence: {
          status: "missing",
          routeMatchesTarget: false,
          activationCard: {
            status: "absent",
            auditId: null,
            actorKind: null,
            transportClass: null,
            opSha256Prefix: null,
            configRevision: null,
            approvedAt: null,
          },
          canary: {
            status: "absent",
            trialId: "trial-astra-orchestrator-canary",
            observed: 0,
            required: 3,
            verifiedReceipts: [],
          },
          reason: "no-bound-activation-card-or-canary",
        },
      },
    ],
    trials: [
      {
        id: "trial-astra-orchestrator-canary",
        subject: "astra",
        provider: "codex",
        model: "gpt-6.3-astra",
        effort: "medium",
        role: "orchestrator",
        scope: "desk",
        trialKind: "canary",
        status: "blocked",
        summary: "Desk Astra grant absent; 0/3 verified canaries.",
        evidence: {
          status: "ok",
          grantState: "absent",
          grantFallbackTarget: null,
          verifiedRuns: 0,
          catalogAdvertised: true,
          quotaState: "available",
          notes: [],
        },
        sampleSize: {
          observed: 0,
          required: 3,
          unit: "verified-canaries",
          breakdown: {
            desk: { observed: 0, required: 1 },
            projectPm: { observed: 0, required: 1 },
            scheduleHolder: { observed: 0, required: 1 },
          },
        },
        decisionRule: {
          ruleId: "astra-orchestrator-canary-v1",
          summary: "Verified Desk, PM, and schedule-holder canaries plus bound approval.",
          requiresGrahamDecision: true,
          requiresReviewedPr: true,
        },
        ownerRepo: "tehss1/uit-router",
        refs: [{ repo: "tehss1/uit-router", kind: "pr", number: 349, label: "uit-router#349" }],
      },
    ],
    sources: {
      "roles-config": { status: "ok", note: null },
      "target-chart": { status: "ok", note: null },
      "cached-quota": { status: "ok", note: null },
    },
  };

  it("builds fixed argv for target and gaps and rejects invalid scopes", () => {
    expect(commandArgs({ kind: "target" })).toEqual(["uit-roles", "target", "--json"]);
    expect(commandArgs({ kind: "gaps" })).toEqual(["uit-roles", "gaps", "--json"]);
    expect(commandArgs({ kind: "gaps", scope: "project" })).toEqual([
      "uit-roles",
      "gaps",
      "--scope",
      "project",
      "--json",
    ]);
    expect(commandArgs({ kind: "gaps", scope: "--bad-flag" })).toBeNull();
  });

  it.effect(
    "gates target and gaps on capabilities, keeps capability probes on a 60s TTL, and never caches catalog, availability, target, or gaps",
    () =>
      Effect.gen(function* () {
        let targetCalls = 0;
        let gapsCalls = 0;
        const serviceWithoutCaps = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
          Effect.sync(() => {
            if (command.kind === "capabilities") {
              return { exitCode: 0, stdout: { schema: 1, capabilities: ["show-read-only"] } };
            }
            if (command.kind === "snapshot") return { exitCode: 0, stdout: show };
            if (command.kind === "target") {
              targetCalls += 1;
              return { exitCode: 0, stdout: targetRouterFixture };
            }
            if (command.kind === "gaps") {
              gapsCalls += 1;
              return { exitCode: 0, stdout: completeGapsRouterFixture };
            }
            return null;
          }),
        );
        const gated = yield* serviceWithoutCaps.read({ include: ["target", "gaps"] });
        expect(targetCalls).toBe(0);
        expect(gapsCalls).toBe(0);
        expect(gated.snapshot.status).toBe("available");
        expect(gated.target).toEqual({ status: "unavailable", reason: "router-gap-target" });
        expect(gated.gaps).toEqual({ status: "unavailable", reason: "router-gap-gaps" });

        // Support probes (service.capabilities) keep a 60s TTL, while catalog, provider
        // availability, target, and gaps are read fresh on every request — including right
        // after a successful write without advancing the clock.
        let capabilityProbeCalls = 0;
        let catalogCalls = 0;
        let revision = 6;
        let codexAvailability: "available" | "unavailable" = "available";
        let codexFrontierModel = "gpt-6-astra";
        const freshService = yield* makeRoleRouting(
          "/missing-roles-fixtures",
          (command) =>
            Effect.sync(() => {
              if (command.kind === "capabilities") {
                capabilityProbeCalls += 1;
                return {
                  exitCode: 0,
                  stdout: {
                    schema: 1,
                    capabilities: ["show-read-only", "catalog-options", "plan", "target", "gaps"],
                  },
                };
              }
              if (command.kind === "snapshot") {
                return { exitCode: 0, stdout: { ...show, revision } };
              }
              if (command.kind === "catalog") {
                catalogCalls += 1;
                return {
                  exitCode: 0,
                  stdout: {
                    ...catalogWithAvailability,
                    tiers: {
                      ...catalogWithAvailability.tiers,
                      codex: {
                        ...catalogWithAvailability.tiers.codex,
                        frontier: codexFrontierModel,
                      },
                    },
                    availability: {
                      ...catalogWithAvailability.availability,
                      codex: {
                        availability: codexAvailability,
                        availabilityNote:
                          codexAvailability === "unavailable" ? "model-pool-full" : null,
                      },
                    },
                  },
                };
              }
              if (command.kind === "target") {
                targetCalls += 1;
                return { exitCode: 0, stdout: targetRouterFixture };
              }
              if (command.kind === "gaps") {
                gapsCalls += 1;
                return {
                  exitCode: 0,
                  stdout: { ...completeGapsRouterFixture, liveRevision: revision },
                };
              }
              return null;
            }),
          async () => {
            revision = 7;
            codexAvailability = "unavailable";
            codexFrontierModel = "gpt-6.1-astra";
            return { exitCode: 0, stdout: { revision: 7 } };
          },
        );

        // Capability probe stays cached for 60s
        yield* freshService.capabilities;
        yield* freshService.capabilities;
        expect(capabilityProbeCalls).toBe(1);
        expect(catalogCalls).toBe(1);

        // Consecutive reads without advancing the clock return fresh catalog and availability
        const firstRead = yield* freshService.read({});
        expect(
          firstRead.catalog?.find(
            (entry) => entry.provider === "codex" && entry.tier === "frontier",
          )?.model,
        ).toBe("gpt-6-astra");
        expect(
          firstRead.providerAvailability?.find((entry) => entry.provider === "codex")?.availability,
        ).toBe("available");

        codexAvailability = "unavailable";
        const secondRead = yield* freshService.read({});
        expect(catalogCalls).toBe(3);
        const secondCodexAvailability = secondRead.providerAvailability?.find(
          (entry) => entry.provider === "codex",
        );
        expect(secondCodexAvailability?.availability).toBe("unavailable");
        expect(secondCodexAvailability?.availabilityNote).toBe("model-pool-full");

        // Post-write read without advancing the clock returns fresh catalog, availability, and revision
        codexAvailability = "available";
        const writeResult = yield* freshService.setPreset(presetInput).pipe(owner);
        expect(writeResult).toEqual({ revision: 7 });
        const postWriteRead = yield* freshService.read({});
        expect(postWriteRead.snapshot.status).toBe("available");
        if (postWriteRead.snapshot.status === "available") {
          expect(postWriteRead.snapshot.revision).toBe(7);
        }
        expect(
          postWriteRead.catalog?.find(
            (entry) => entry.provider === "codex" && entry.tier === "frontier",
          )?.model,
        ).toBe("gpt-6.1-astra");
        expect(
          postWriteRead.providerAvailability?.find((entry) => entry.provider === "codex")
            ?.availability,
        ).toBe("unavailable");

        // Target and gaps are never cached
        yield* freshService.read({ include: ["target"] });
        yield* freshService.read({ include: ["target"] });
        expect(targetCalls).toBe(2);

        const gapsRead1 = yield* freshService.read({ include: ["gaps"] });
        const gapsRead2 = yield* freshService.read({ include: ["gaps"] });
        expect(gapsCalls).toBe(2);
        expect(gapsRead1.gaps?.status).toBe("available");
        expect(gapsRead2.gaps?.status).toBe("available");

        // Capability probe refreshes after 60s
        const probesBeforeExpiry = capabilityProbeCalls;
        yield* TestClock.adjust("60 seconds");
        yield* freshService.capabilities;
        expect(capabilityProbeCalls).toBe(probesBeforeExpiry + 1);
      }),
  );

  it("projects exit-0 unavailable envelopes, partial gaps, revision rules, ISO timestamps, and 200-char board scopes", () => {
    expect(
      projectTarget({
        exitCode: 0,
        stdout: {
          schema: 1,
          readOnly: true,
          status: "unavailable",
          error: "roles-target-unavailable",
          detail: "Canonical target chart is missing or failed validation.",
        },
      }),
    ).toEqual({
      status: "unavailable",
      reason: "roles-target-unavailable",
      detail: "Canonical target chart is missing or failed validation.",
    });
    expect(projectTarget(null)).toEqual({ status: "unavailable", reason: "command-failed" });
    expect(
      projectGaps({
        exitCode: 0,
        stdout: {
          schema: 1,
          readOnly: true,
          status: "unavailable",
          error: "roles-state-unreadable",
          detail: "Live config unreadable.",
        },
      }),
    ).toEqual({
      status: "unavailable",
      reason: "roles-state-unreadable",
      detail: "Live config unreadable.",
    });

    // All five Astra-to-Neon blockers remain wired from roleComparisons to items.
    const fullGaps = projectGaps({ exitCode: 0, stdout: completeGapsRouterFixture });
    expect(fullGaps.status).toBe("available");
    if (fullGaps.status === "available") {
      const itemIds = new Set(fullGaps.items.map((item) => item.id));
      for (const cmp of fullGaps.roleComparisons) {
        for (const blockerId of cmp.blockerIds) {
          expect(itemIds.has(blockerId)).toBe(true);
        }
      }
      expect(itemIds.size).toBe(5);
    }

    // Missing revision key is invalid, while explicit null stays allowed for unreadable revision.
    const { liveRevision: _omitted, ...withoutRevision } = completeGapsRouterFixture;
    expect(projectGaps({ exitCode: 0, stdout: withoutRevision })).toEqual({
      status: "unavailable",
      reason: "invalid-response",
    });
    const explicitNullRevision = projectGaps({
      exitCode: 0,
      stdout: { ...withoutRevision, liveRevision: null, liveConfigStatus: "unreadable" },
    });
    expect(explicitNullRevision.status).toBe("available");
    if (explicitNullRevision.status === "available") {
      expect(explicitNullRevision.liveRevision).toBeNull();
    }

    // Snake_case live_revision and explicit-offset ISO timestamps are accepted.
    const partial = projectGaps({
      exitCode: 0,
      stdout: {
        ...withoutRevision,
        status: "partial",
        degraded: true,
        evaluatedAt: "2026-12-14T11:15:00-05:00",
        live_revision: 9,
        sources: {
          ...completeGapsRouterFixture.sources,
          "cached-quota": { status: "unavailable", note: "stale" },
        },
      },
    });
    expect(partial.status).toBe("partial");
    if (partial.status === "partial") {
      expect(partial.degraded).toBe(true);
      expect(partial.liveRevision).toBe(9);
      expect(partial.evaluatedAtEt).toContain("Dec 14, 2026");
    }

    // Non-ISO timestamps and ISO timestamps without an explicit offset are rejected.
    expect(
      projectGaps({
        exitCode: 0,
        stdout: { ...completeGapsRouterFixture, evaluatedAt: "Dec 14, 2026" },
      }),
    ).toEqual({ status: "unavailable", reason: "invalid-response" });
    expect(
      projectGaps({
        exitCode: 0,
        stdout: { ...completeGapsRouterFixture, evaluatedAt: "2026-12-14T16:15:00" },
      }),
    ).toEqual({ status: "unavailable", reason: "invalid-response" });
    expect(
      projectTarget({
        exitCode: 0,
        stdout: { ...targetRouterFixture, updatedAt: "Dec 14, 2026" },
      }),
    ).toEqual({ status: "unavailable", reason: "invalid-response" });
    expect(
      projectTarget({
        exitCode: 0,
        stdout: { ...targetRouterFixture, updatedAt: "2026-12-14T16:13:00" },
      }),
    ).toEqual({ status: "unavailable", reason: "invalid-response" });

    // 200-character board scopes decode in both scoped and global Remaining responses.
    const longBoardScope = `project:${"b".repeat(200)}`;
    const longComparisonId = `cmp:${longBoardScope}:alternate_reviewer`;
    const scopedLong = projectGaps({
      exitCode: 0,
      stdout: {
        ...completeGapsRouterFixture,
        scope: longBoardScope,
        roleComparisons: [
          {
            ...completeGapsRouterFixture.roleComparisons[0]!,
            id: longComparisonId,
            scope: longBoardScope,
            role: "alternate_reviewer",
          },
        ],
        items: [
          {
            ...completeGapsRouterFixture.items[0]!,
            scope: longBoardScope,
          },
        ],
        trials: [
          {
            ...completeGapsRouterFixture.trials[0]!,
            scope: longBoardScope,
          },
        ],
      },
    });
    expect(scopedLong.status).toBe("available");
    if (scopedLong.status === "available") {
      expect(scopedLong.roleComparisons[0]?.id).toBe(longComparisonId);
      expect(scopedLong.roleComparisons[0]?.scope).toBe(longBoardScope);
    }

    const { scope: _scopeOmitted, ...globalWithoutScope } = completeGapsRouterFixture;
    const globalLong = projectGaps({
      exitCode: 0,
      stdout: {
        ...globalWithoutScope,
        roleComparisons: [
          completeGapsRouterFixture.roleComparisons[0]!,
          {
            ...completeGapsRouterFixture.roleComparisons[0]!,
            id: longComparisonId,
            scope: longBoardScope,
            role: "alternate_reviewer",
          },
        ],
      },
    });
    expect(globalLong.status).toBe("available");
    if (globalLong.status === "available") {
      expect(globalLong.roleComparisons[1]?.id).toBe(longComparisonId);
      expect(globalLong.roleComparisons[1]?.scope).toBe(longBoardScope);
    }
  });
});
