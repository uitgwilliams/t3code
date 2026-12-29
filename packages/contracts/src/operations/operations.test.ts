import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { expect, it } from "vite-plus/test";

import {
  ExecutionEnvironmentCapabilities,
  ExecutionEnvironmentDescriptor,
} from "../environment.ts";
import { OperationsSourceId, OperationsSubscribeInput, OperationsViewInput } from "./common.ts";
import { OperationsStreamEvent, OperationsViewResult } from "./m1.ts";

const decodeLegacyDescriptor = Schema.decodeUnknownSync(
  Schema.Struct({
    ...ExecutionEnvironmentDescriptor.fields,
    capabilities: Schema.Struct(
      Struct.omit(ExecutionEnvironmentCapabilities.fields, ["operations"]),
    ),
  }),
);
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeViewInput = Schema.decodeUnknownSync(OperationsViewInput);
const decodeViewResult = Schema.decodeUnknownSync(OperationsViewResult);

it("keeps the source roster closed and environment advertisements additive", () => {
  expect(OperationsSourceId.literals).toEqual([
    "t3_projections",
    "t3_linked_prs",
    "uit_lead_boards",
    "github_actions_ci",
    "router_feed",
    "merge_gate",
    "release_receipts",
    "t3_provider_quota",
  ]);
  const oldWireValue = {
    environmentId: "fixture",
    label: "Fixture",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.1.0",
    capabilities: { repositoryIdentity: false },
  };
  const newWireValue = {
    ...oldWireValue,
    capabilities: {
      ...oldWireValue.capabilities,
      operations: {
        read: true,
        views: ["overview", "future-view"],
        hostSourcesConfigured: false,
        hostSourcesAvailable: [],
        feed: true,
      },
    },
  };
  expect(decodeLegacyDescriptor(newWireValue)).toEqual(oldWireValue);
  expect(decodeDescriptor(oldWireValue)).toEqual(oldWireValue);
  expect(decodeDescriptor(newWireValue).capabilities.operations?.views).toEqual(["overview"]);
  expect(decodeDescriptor(newWireValue).capabilities.operations?.feed).toBe(true);
  const withoutFeed = {
    ...oldWireValue,
    capabilities: {
      ...oldWireValue.capabilities,
      operations: {
        read: true,
        views: ["overview"],
        hostSourcesConfigured: false,
        hostSourcesAvailable: [],
      },
    },
  };
  expect(decodeDescriptor(withoutFeed).capabilities.operations?.feed).toBeUndefined();
});

it("keeps subscribe updates additive and update frames minimal", () => {
  const decodeSub = Schema.decodeUnknownSync(OperationsSubscribeInput);
  const decodeEvent = Schema.decodeUnknownSync(OperationsStreamEvent);
  const encodeEvent = Schema.encodeSync(OperationsStreamEvent);
  expect(decodeSub({})).toEqual({});
  expect(decodeSub({ updates: true })).toEqual({ updates: true });
  expect(decodeSub({ updates: false })).toEqual({ updates: false });

  const update = decodeEvent({ _tag: "update", revision: 1_797_000_000_001 });
  expect(update).toEqual({ _tag: "update", revision: 1_797_000_000_001 });
  expect(Object.keys(encodeEvent(update)).sort()).toEqual(["_tag", "revision"]);
});

it("decodes legacy view requests and replies alongside a bounded optional cursor", () => {
  expect(decodeViewInput({ view: "workers" })).toEqual({ view: "workers" });
  expect(decodeViewInput({ view: "workers", cursor: "abc" })).toEqual({
    view: "workers",
    cursor: "abc",
  });
  expect(() => decodeViewInput({ view: "workers", cursor: "x".repeat(1025) })).toThrow();
  const legacy = {
    _tag: "workers",
    revision: 1,
    sources: [],
    totalCount: 0,
    nextCursor: null,
    truncated: false,
    items: [],
  };
  expect(decodeViewResult(legacy)).toEqual(legacy);
});
