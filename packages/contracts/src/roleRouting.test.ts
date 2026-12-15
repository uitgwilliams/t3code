import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import {
  RoleRoutingCapabilities,
  RoleRoutingHistoryEntry,
  RoleRoutingInput,
  RoleRoutingLadder,
  RoleRoutingScope,
  RoleRoutingScopeId,
  RoleRoutingView,
} from "./roleRouting.ts";

// Pre-G1-read wire schema from main: omits providerAvailability/options and rejects Gemini or orchestrator-tier catalog entries.
const LegacyRoleRoutingCatalogEntry = Schema.Struct({
  provider: Schema.Literals(["codex", "claude"]),
  tier: Schema.Literals(["small", "mid", "main", "frontier", "neon"]),
  model: Schema.String,
  source: Schema.Literals(["live", "builtin", "unavailable"]),
});

const LegacyRoleRoutingView = Schema.Struct({
  snapshot: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: Schema.Literals(["router-gap-pure-read-only-show", "invalid-response"]),
    }),
    Schema.Struct({
      status: Schema.Literal("available"),
      revision: Schema.Int,
      handEdited: Schema.Boolean,
      invalid: Schema.Boolean,
      scopes: Schema.Array(RoleRoutingScope),
      desk: Schema.optionalKey(
        Schema.Struct({
          scope: RoleRoutingScopeId,
          hashPrefix: RoleRoutingScope.fields.hashPrefix,
        }),
      ),
    }),
  ]),
  history: Schema.NullOr(Schema.Array(RoleRoutingHistoryEntry)),
  catalog: Schema.NullOr(Schema.Array(LegacyRoleRoutingCatalogEntry)),
  ladders: Schema.NullOr(Schema.Array(RoleRoutingLadder)),
  providerSwitches: Schema.NullOr(Schema.Array(Schema.Literals(["codex", "claude"]))),
  rank: Schema.Union([
    Schema.Struct({ status: Schema.Literals(["unavailable", "absent"]) }),
    Schema.Struct({
      status: Schema.Literal("verified"),
      acceptedEt: Schema.String,
      expiresEt: Schema.String,
    }),
  ]),
});

const LegacyRoleRoutingInput = Schema.Struct({});

const encodeView = Schema.encodeSync(RoleRoutingView);
const decodeView = Schema.decodeUnknownSync(RoleRoutingView);
const decodeLegacyView = Schema.decodeUnknownSync(LegacyRoleRoutingView);
const decodeCapabilities = Schema.decodeSync(RoleRoutingCapabilities);
const decodeInput = Schema.decodeSync(RoleRoutingInput);
const decodeLegacyInput = Schema.decodeSync(LegacyRoleRoutingInput);
const viewExitJson = Schema.toCodecJson(Schema.Exit(RoleRoutingView, Schema.Never, Schema.Never));
const legacyExitJson = Schema.toCodecJson(
  Schema.Exit(LegacyRoleRoutingView, Schema.Never, Schema.Never),
);
const encodeViewExit = Schema.encodeSync(viewExitJson);
const decodeViewExit = Schema.decodeSync(viewExitJson);
const decodeLegacyViewExit = Schema.decodeSync(legacyExitJson);

const sampleScope: RoleRoutingScope = {
  id: "project",
  source: "project-default",
  preset: "current",
  hashPrefix: "12345678",
  inheritsCoordinator: false,
  rules: {
    orchestrator: { strategy: "role-table" },
    worker: { strategy: "role-table" },
    reviewer: { strategy: "author-keyed" },
    alternate_reviewer: { strategy: "author-keyed" },
    escalation: { strategy: "legacy-builder-keyed" },
    cu: [{ provider: "codex", model: "@cu", effort: null }],
  },
};

const fullView: RoleRoutingView = {
  snapshot: {
    status: "available",
    revision: 6,
    handEdited: false,
    invalid: false,
    scopes: [sampleScope],
    desk: { scope: "project", hashPrefix: "12345678" },
  },
  history: [],
  catalog: [
    {
      provider: "codex",
      tier: "main",
      model: "gpt-6.1-sol",
      source: "live",
      efforts: ["low", "medium", "high", "xhigh"],
    },
    { provider: "claude", tier: "mid", model: "claude-sonnet-5-5", source: "live" },
    {
      provider: "gemini",
      tier: "neon",
      model: "gemini-5-neon",
      source: "live",
      efforts: ["low", "medium", "high", "xhigh"],
    },
    {
      provider: "gemini",
      tier: "orchestrator",
      model: "gemini-pro-orchestrator-neon",
      source: "live",
      efforts: null,
    },
  ],
  providerAvailability: [
    { provider: "codex", availability: "available", availabilityNote: null },
    { provider: "claude", availability: "unavailable", availabilityNote: "off-in-routing" },
    { provider: "gemini", availability: "unknown", availabilityNote: "cached-quota-unavailable" },
  ],
  options: {
    scope: "project",
    roles: {
      orchestrator: {
        strategies: ["role-table", "neon-then-codex"],
        strategyRequirements: {
          "neon-then-codex":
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
        ],
      },
    },
  },
  ladders: [],
  providerSwitches: ["claude"],
  rank: { status: "absent" },
};

describe("RoleRoutingView mixed-version compatibility", () => {
  it("decodes responses from an older server that omits providerAvailability and options", () => {
    const olderServerWire = {
      snapshot: fullView.snapshot,
      history: [],
      catalog: [
        { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
        { provider: "claude", tier: "mid", model: "claude-sonnet-5-5", source: "builtin" },
      ],
      ladders: [],
      providerSwitches: [],
      rank: { status: "absent" as const },
    };

    const decoded = decodeView(olderServerWire);
    expect(decoded.providerAvailability).toBeNull();
    expect(decoded.options).toBeNull();
    expect(decoded.catalog).toEqual(olderServerWire.catalog);

    const exitDecoded = decodeViewExit({
      _tag: "Success",
      value: { ...olderServerWire, catalog: null },
    });
    expect(exitDecoded).toEqual(
      Exit.succeed({
        ...olderServerWire,
        catalog: null,
        providerAvailability: null,
        options: null,
      }),
    );

    expect(
      decodeCapabilities({
        read: true,
        snapshotRead: true,
        historyRead: true,
        boardDiscovery: true,
        providerSwitches: true,
        rankMetadata: false,
        quotaTelemetry: false,
      }),
    ).toMatchObject({ read: true, quotaTelemetry: false });
    expect(decodeInput({})).toEqual({});
    expect(() => decodeLegacyInput({ scope: "project" })).not.toThrow();
  });

  it("encodes Gemini catalog entries so an older client decodes cleanly and a newer client round-trips", () => {
    const wire = encodeView(fullView);
    const olderClientDecoded = decodeLegacyView(wire);
    expect(olderClientDecoded.catalog).toEqual([
      { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
      { provider: "claude", tier: "mid", model: "claude-sonnet-5-5", source: "live" },
    ]);
    expect(decodeView(wire)).toEqual(fullView);

    const exitWire = encodeViewExit(Exit.succeed(fullView));
    const olderExitDecoded = decodeLegacyViewExit(exitWire);
    expect(Exit.isSuccess(olderExitDecoded)).toBe(true);
    expect(decodeViewExit(exitWire)).toEqual(Exit.succeed(fullView));

    const geminiOnly: RoleRoutingView = {
      ...fullView,
      catalog: fullView.catalog!.filter((entry) => entry.provider === "gemini"),
    };
    const geminiOnlyWire = encodeView(geminiOnly);
    expect(decodeLegacyView(geminiOnlyWire).catalog).toEqual([]);
    expect(decodeView(geminiOnlyWire).catalog).toEqual(geminiOnly.catalog);

    const nullCatalog: RoleRoutingView = { ...fullView, catalog: null };
    const nullCatalogWire = encodeView(nullCatalog);
    expect(decodeLegacyView(nullCatalogWire).catalog).toBeNull();
    expect(decodeView(nullCatalogWire).catalog).toBeNull();
  });

  it("tolerantly decodes unknown future catalog providers and tiers without rejecting the view", () => {
    const futureWire = {
      snapshot: fullView.snapshot,
      history: [],
      catalog: [
        { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
        {
          provider: "gemini",
          tier: "orchestrator",
          model: "gemini-pro-orchestrator-neon",
          source: "live",
          efforts: null,
        },
        { provider: "future-provider", tier: "ultra", model: "future-1", source: "live" },
      ],
      extendedCatalog: [
        {
          provider: "gemini",
          tier: "neon",
          model: "gemini-5-neon",
          source: "live",
          efforts: ["low", "high"],
        },
        { provider: "gemini", tier: "future-tier", model: "gemini-6", source: "live" },
      ],
      providerAvailability: [
        { provider: "codex", availability: "available", availabilityNote: null },
        { provider: "future-provider", availability: "available", availabilityNote: null },
      ],
      ladders: [],
      providerSwitches: [],
      rank: { status: "absent" as const },
    };

    const decoded = decodeView(futureWire);
    const expectedCatalog = [
      { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
      {
        provider: "gemini",
        tier: "orchestrator",
        model: "gemini-pro-orchestrator-neon",
        source: "live",
        efforts: null,
      },
      {
        provider: "gemini",
        tier: "neon",
        model: "gemini-5-neon",
        source: "live",
        efforts: ["low", "high"],
      },
    ];
    expect(decoded.catalog).toEqual(expectedCatalog);
    expect(decoded.providerAvailability).toEqual([
      { provider: "codex", availability: "available", availabilityNote: null },
    ]);
    expect(decoded.options).toBeNull();

    const exitDecoded = decodeViewExit({
      _tag: "Success",
      value: futureWire,
    });
    expect(exitDecoded).toEqual(Exit.succeed(decoded));
  });
});
