// @effect-diagnostics nodeBuiltinImport:off - SHA-256 builds an accepted router ranking fixture.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import { makeRoleRouting } from "./RoleRoutingService.ts";
import { projectHistory, projectSnapshot } from "./roleRoutingProjection.ts";
import { verifyRank } from "./roleRoutingRank.ts";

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

describe("RoleRoutingService", () => {
  it.effect("only reads a snapshot when the capability advertises the read-only CLI", () =>
    Effect.gen(function* () {
      for (const supported of [false, true]) {
        const calls: string[] = [];
        const result = yield* Effect.gen(function* () {
          const service = yield* makeRoleRouting("/missing-roles-fixtures", (command) =>
            Effect.sync(() => {
              calls.push(command);
              if (command === "capabilities")
                return { schema: 1, capabilities: supported ? ["show-read-only"] : [] };
              if (command === "snapshot") return "policy banner\n" + JSON.stringify(show);
              return null;
            }),
          );
          return yield* service.read;
        });
        expect(calls.includes("snapshot")).toBe(supported);
        expect(result.snapshot).toEqual({
          status: "unavailable",
          reason: supported ? "invalid-response" : "router-gap-pure-read-only-show",
        });
      }
    }),
  );

  it("reuses router hashes and projects the OpenCode variant", () => {
    const active = projectSnapshot(show, new Map([["project:inherited", "Inherited board"]]));
    expect(active).toMatchObject({
      status: "available",
      desk: { scope: "general", hashPrefix: "12345678" },
      scopes: [
        { id: "general", hashPrefix: "12345678" },
        { id: "project", hashPrefix: "12345678" },
        { id: board, hashPrefix: "abcdef01", rules: { opencode_mechanical: [{ variant: "low" }] } },
        { id: "project:inherited", source: "inherited-project", hashPrefix: "12345678" },
      ],
    });
  });

  it("returns only committed config history and counts changes without their values", () => {
    const row = {
      id: "audit-id",
      event: "prepare",
      scope: "general",
      file: "config",
      revision: 6,
      at: 1700000000,
      actor: "system",
      reason: "private",
      file_sha256: "private",
      diff: { from: null, to: { preset: "current", overrides: { worker: ["private"] } } },
    };
    expect(
      projectHistory({
        history: [row, { ...row, scope: "rank", file: "rank" }, { ...row, event: "abort" }],
      }),
    ).toEqual([
      {
        auditId: "audit-id",
        scope: "general",
        revision: 6,
        actorKind: "system",
        timestampEt: "Nov 14, 2023, 5:13:20 PM EST",
        operationSummary: "created",
        overrides: { added: 1, changed: 0, cleared: 0 },
      },
    ]);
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
});
