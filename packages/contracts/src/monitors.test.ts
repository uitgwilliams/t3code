import { assert, describe, expect, it } from "@effect/vitest";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";

import { MonitorAlertsState } from "./monitors.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const disk = { id: "disk", rule: "diskSpace", machineId: "host", target: "/" } as const;
const cpu = { id: "cpu", rule: "cpuPressure", machineId: "host", target: null } as const;
const activeFields = { value: 90, announcedAtMs: 100, cantTell: false, snoozedUntilMs: null };
const activeDisk = { ...disk, ...activeFields };
const activeCpu = { ...cpu, ...activeFields };
const futureAlert = { ...activeDisk, id: "future", rule: "futureRule" };
const decode = Schema.decodeUnknownSync(MonitorAlertsState);

describe("MonitorAlertsState", () => {
  it("skips an unknown active alert", () => {
    expect(decode({ active: [futureAlert, activeDisk], cantTell: [cpu] })).toEqual({
      active: [activeDisk],
      cantTell: [cpu],
    });
  });

  it("skips an unknown unavailable alert", () => {
    expect(decode({ active: [activeDisk], cantTell: [futureAlert, cpu] })).toEqual({
      active: [activeDisk],
      cantTell: [cpu],
    });
  });

  it("returns empty lists when all rules are unknown", () => {
    const unknownRule = { rule: "futureRule" };
    expect(decode({ active: [unknownRule], cantTell: [unknownRule] })).toEqual({
      active: [],
      cantTell: [],
    });
  });

  it.for([
    ["active", { ...activeDisk, value: "high" }],
    ["cantTell", { ...cpu, machineId: 1 }],
    ["active", { ...activeDisk, rule: 1 }],
    ["cantTell", { ...cpu, rule: 1 }],
    ["active", { id: disk.id, ...activeFields }],
    ["cantTell", { id: cpu.id }],
  ] as const)("rejects invalid entries in %s (%j)", ([list, entry]) => {
    expect(() => decode({ active: [], cantTell: [], [list]: [entry] })).toThrow();
  });

  it("round-trips known alerts through the JSON codec", () => {
    const state = { active: [activeDisk], cantTell: [cpu] };
    const codec = Schema.toCodecJson(MonitorAlertsState);
    const encoded = Schema.encodeSync(codec)(state);
    expect(encoded).toEqual(state);
    expect(Schema.decodeSync(codec)(encoded)).toEqual(state);
  });

  it("derives equivalence that distinguishes changed alerts", () => {
    const equivalent = Schema.toEquivalence(MonitorAlertsState);
    const state = { active: [activeDisk], cantTell: [cpu] };
    expect(equivalent(state, decode(state))).toBe(true);
    expect(equivalent(state, { ...state, active: [{ ...activeDisk, value: 91 }] })).toBe(false);
    expect(equivalent(state, { ...state, cantTell: [disk] })).toBe(false);
  });

  it("keeps known alerts in order through the RPC stream chunk codec", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.subscribeMonitorAlerts);
    assert(rpc && RpcSchema.isStreamSchema(rpc.successSchema));
    const schema = rpc.successSchema.success;
    assert(schema === MonitorAlertsState);
    const decodeChunk = Schema.decodeUnknownSync(Schema.toCodecJson(Schema.NonEmptyArray(schema)));
    expect(
      decodeChunk([
        { active: [activeCpu, futureAlert, activeDisk], cantTell: [disk, futureAlert, cpu] },
      ]),
    ).toEqual([{ active: [activeCpu, activeDisk], cantTell: [disk, cpu] }]);
  });
});
